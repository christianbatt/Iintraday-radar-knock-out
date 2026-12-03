#!/usr/bin/env bash
# Diagnostica della raccolta barre Shadow V1-live, in un colpo solo.
#
# Risponde a cinque domande, in ordine:
# 1. il job Cloud Scheduler esiste (e quando/come è partito l'ultima volta)?
# 2. il secret c'è ed è leggibile?
# 3. la route di raccolta risponde 401 senza chiave (cioè esiste, flag acceso)?
# 4. la chiave del secret è accettata dal servizio?
# 5. quanto è vecchio l'heartbeat precedente e a che punto sono le barre?
#
# Una sola cosa ha effetti: la POST autenticata del punto 4, che esegue un giro
# reale (scarica le barre mancanti dei mercati aperti, aggiorna l'archivio e
# l'heartbeat). È il prezzo della prova della chiave: la route non ha una
# modalità dry. Con `SKIP_KEY=1` la prova si salta e la diagnostica resta in
# sola lettura.
#
# Uso:
#   PROJECT_ID=... LOCATION=europe-west2 APP_URL=https://... \
#     ./scripts/diagnose_cloud_scheduler_autofill.sh
#
# `LOCATION` è obbligatorio come nello script di creazione. Non stampa mai il
# valore della chiave: solo la lunghezza. Exit 0 anche quando qualcosa è rotto:
# l'output è il risultato, non il codice di uscita.

set -uo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# Definizione e parser arrivano da un solo posto: `scripts/lib/`.
. "$ROOT_DIR/scripts/lib/cloud_scheduler_definition.sh"
DEFINITION="${DEFINITION:-$(cloud_scheduler_definition_path "$ROOT_DIR")}"

: "${PROJECT_ID:?PROJECT_ID mancante}"
: "${LOCATION:?LOCATION mancante (la regione del servizio, es. europe-west2)}"
: "${APP_URL:?APP_URL mancante (es. https://servizio.run.app)}"
SECRET_NAME="${SECRET_NAME:-shadow-v1-live-api-key}"
PROBE_TIMEOUT="${PROBE_TIMEOUT:-180}"
SKIP_KEY="${SKIP_KEY:-0}"

if [ ! -f "$DEFINITION" ]; then
  echo "Definizione mancante: $DEFINITION" >&2
  exit 1
fi

JOB_ID="$(read_def_job_id)"
URI="$(read_def_uri)"
DEF_SCHEDULE="$(read_def schedule)"
DEF_DEADLINE="$(read_def attemptDeadline)"
DRIFT=0

# Durata in secondi (`180s`, `3m`, `1h`) per confrontare la deadline senza
# dipendere da come gcloud la scrive.
duration_to_seconds() {
  printf '%s' "${1:-0}" | awk '
    {
      v = $0; total = 0;
      while (match(v, /[0-9]+(\.[0-9]+)?[smh]/)) {
        tok = substr(v, RSTART, RLENGTH);
        num = tok + 0;
        unit = substr(tok, length(tok), 1);
        if (unit == "s") total += num;
        else if (unit == "m") total += num * 60;
        else total += num * 3600;
        v = substr(v, RSTART + RLENGTH);
      }
      printf "%d", total;
    }'
}

# Confronta un campo del job con la definizione e dice esplicitamente se diverge.
compare_field() {
  local label="$1" expected="$2" actual="$3"
  if [ "$actual" = "$expected" ]; then
    printf '  %s: %s (come la definizione)\n' "$label" "$actual"
  else
    DRIFT=1
    printf '  %s: %s — DIVERGE dalla definizione (%s)\n' "$label" "$actual" "$expected"
  fi
}

# POST e ritorna codice e body in HTTP_STATUS / HTTP_BODY.
http_post() {
  local url="$1" key="${2:-}" out
  local -a auth=()
  if [ -n "$key" ]; then
    auth=(-H "x-api-key: $key")
  fi
  out="$(curl -sS --max-time "$PROBE_TIMEOUT" -X POST ${auth[@]+"${auth[@]}"} -d '{}' \
    -w '\n__STATUS__%{http_code}' "$url" 2>/dev/null || true)"
  HTTP_STATUS="${out##*__STATUS__}"
  HTTP_BODY="${out%$'\n__STATUS__'*}"
}

print_round() {
  printf '%s' "$HTTP_BODY" | node -e '
    let raw = "";
    process.stdin.on("data", (d) => (raw += d));
    process.stdin.on("end", () => {
      const now = Number(process.argv[1]);
      let r;
      try {
        r = JSON.parse(raw);
      } catch {
        console.log("  risposta non JSON: " + raw.slice(0, 200));
        return;
      }
      const stamp = (ms) => {
        if (typeof ms !== "number" || !Number.isFinite(ms)) return "n/d";
        const mins = Math.round((now - ms) / 60000);
        return new Date(ms).toISOString() + " (" + mins + " min fa)";
      };
      const markets = Array.isArray(r.markets) ? r.markets.join(",") : "";
      console.log("  stato=" + (r.status ?? "n/d") + " mercati=" + (markets || "-"));
      console.log(
        "  ticker=" + (r.tickers ?? "n/d") +
        " scaricati=" + (r.fetched ?? "n/d") +
        " barre=" + (r.bars ?? "n/d") +
        " freschi=" + (r.skippedFresh ?? "n/d")
      );
      console.log(
        "  archivio: ripristinati=" + (r.restored ?? "n/d") +
        " scritti=" + (r.persisted ?? "n/d") +
        " falliti=" + (r.failed ?? "n/d")
      );
      if (r.error) console.log("  errore: " + r.error);
      if (Array.isArray(r.errors) && r.errors.length) {
        console.log("  dettagli: " + r.errors.join(" | ").slice(0, 400));
      }
      const heartbeat =
        typeof r.heartbeatAgeMs === "number"
          ? Math.round(r.heartbeatAgeMs / 60000) + " min fa"
          : "n/d (nessun heartbeat precedente)";
      console.log("  heartbeat precedente: " + heartbeat);
      if (typeof r.heartbeatAgeMs === "number" && r.heartbeatAgeMs > 20 * 60000) {
        // Cadenza 10 min: oltre 20 minuti sono due giri saltati.
        console.log(
          "  ATTENZIONE: heartbeat FERMO da " +
            Math.round(r.heartbeatAgeMs / 60000) +
            " min (oltre i 20 minuti: due giri saltati a cadenza 10 min)"
        );
      }
      console.log("  ultima barra: " + stamp(r.lastBarAtMs));
      if (typeof r.lastBarAtMs === "number") {
        // Soglia della verifica: le barre devono superare il 25 novembre 2026.
        const cutoff = Date.UTC(2026, 10, 25);
        console.log("  oltre il 25/11: " + (r.lastBarAtMs > cutoff ? "sì" : "NO"));
      }
    });
  ' "$(date +%s%3N)"
}

echo "== Job Cloud Scheduler =="
if JOB_INFO="$(gcloud scheduler jobs describe "$JOB_ID" \
  --location="$LOCATION" --project="$PROJECT_ID" \
  --format='value(state,schedule,httpTarget.uri,attemptDeadline,lastAttemptTime,lastAttemptStatus)' 2>/dev/null)"; then
  JOB_STATE=""; JOB_SCHEDULE=""; JOB_URI=""; JOB_DEADLINE=""; JOB_TIME=""; JOB_STATUS=""
  IFS=$'\t' read -r JOB_STATE JOB_SCHEDULE JOB_URI JOB_DEADLINE JOB_TIME JOB_STATUS <<< "$JOB_INFO"
  echo "job: esiste (stato ${JOB_STATE:-n/d})"
  compare_field schedule "$DEF_SCHEDULE" "$JOB_SCHEDULE"
  compare_field uri "$URI" "$JOB_URI"
  if [ "$(duration_to_seconds "$DEF_DEADLINE")" = "$(duration_to_seconds "$JOB_DEADLINE")" ]; then
    printf '  attemptDeadline: %s (come la definizione)\n' "${JOB_DEADLINE:-n/d}"
  else
    DRIFT=1
    printf '  attemptDeadline: %s — DIVERGE dalla definizione (%s)\n' "${JOB_DEADLINE:-n/d}" "$DEF_DEADLINE"
  fi
  echo "  ultimo tentativo: ${JOB_TIME:-—} ${JOB_STATUS:-}"
  if [ "$DRIFT" = "1" ]; then
    echo "  ATTENZIONE: il job non corrisponde alla definizione — rilancia scripts/create_cloud_scheduler_autofill.sh per allinearlo"
  fi
else
  echo "job: NON esiste (crealo con scripts/create_cloud_scheduler_autofill.sh)"
fi

echo
echo "== Secret =="
KEY=""
if gcloud secrets describe "$SECRET_NAME" --project="$PROJECT_ID" >/dev/null 2>&1; then
  KEY="$(gcloud secrets versions access latest --secret="$SECRET_NAME" --project="$PROJECT_ID" 2>/dev/null || true)"
  if [ -n "$KEY" ]; then
    echo "secret: presente e leggibile (${#KEY} caratteri)"
  else
    echo "secret: presente ma senza una versione leggibile"
    KEY=""
  fi
else
  echo "secret: ASSENTE ($SECRET_NAME in $PROJECT_ID)"
fi

echo
echo "== Route senza chiave =="
http_post "$URI"
case "$HTTP_STATUS" in
  401) echo "senza chiave: 401 (la route esiste e chiede l'auth)" ;;
  404) echo "senza chiave: 404 — manca SHADOW_V1_LIVE_AUTOFILL=1 sul servizio" ;;
  000) echo "senza chiave: nessuna risposta (rete, URL o servizio non raggiungibile)" ;;
  *) echo "senza chiave: $HTTP_STATUS (atteso 401)" ;;
esac

echo
echo "== Chiave =="
if [ "$SKIP_KEY" = "1" ]; then
  echo "chiave: non provata (SKIP_KEY=1)"
elif [ -z "$KEY" ]; then
  echo "chiave: non provata (secret assente o vuoto)"
else
  http_post "$URI" "$KEY"
  case "$HTTP_STATUS" in
    200 | 409)
      echo "chiave: accettata ($HTTP_STATUS)"
      print_round
      ;;
    500)
      echo "chiave: accettata, ma il giro è fallito (500)"
      print_round
      ;;
    401 | 403)
      echo "chiave: RIFIUTATA ($HTTP_STATUS) — allinea il secret a VALID_API_KEYS"
      ;;
    404)
      echo "chiave: route assente (404) — manca SHADOW_V1_LIVE_AUTOFILL=1"
      ;;
    000)
      echo "chiave: nessuna risposta (timeout o servizio irraggiungibile)"
      ;;
    *)
      echo "chiave: risposta inattesa ($HTTP_STATUS)"
      print_round
      ;;
  esac
fi

echo
echo "== Riepilogo =="
echo "job=$JOB_ID location=$LOCATION uri=$URI secret=$SECRET_NAME"
echo "questo output basta per chiudere la verifica: job, secret, 401, chiave e ultima barra."
