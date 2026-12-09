#!/usr/bin/env bash
# Diagnostica della raccolta barre Shadow V1-live, in un colpo solo.
#
# Risponde a cinque domande, in ordine:
# 1. il job Cloud Scheduler esiste, quando è partito l'ultimo tentativo e se
#    schedule, uri e attemptDeadline sono quelli della definizione JSON?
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
#
#   BAR_MAX_AGE_DAYS=7 ... # l'ultima barra deve essere entro N giorni (default 7)
#   CUTOFF_DATE=2026-11-25 ... # alternativa a data fissa: barra oltre quel giorno
#
# `LOCATION` è obbligatorio come nello script di creazione. Non stampa mai il
# valore della chiave: solo la lunghezza. Exit 0 anche quando qualcosa è rotto:
# l'output è il risultato, non il codice di uscita.

set -uo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# Definizione, parser e confronto del job arrivano da un solo posto: `scripts/lib/`.
. "$ROOT_DIR/scripts/lib/cloud_scheduler_definition.sh"
DEFINITION="${DEFINITION:-$(cloud_scheduler_definition_path "$ROOT_DIR")}"

: "${PROJECT_ID:?PROJECT_ID mancante}"
: "${LOCATION:?LOCATION mancante (la regione del servizio, es. europe-west2)}"
: "${APP_URL:?APP_URL mancante (es. https://servizio.run.app)}"
SECRET_NAME="${SECRET_NAME:-shadow-v1-live-api-key}"
PROBE_TIMEOUT="${PROBE_TIMEOUT:-180}"
SKIP_KEY="${SKIP_KEY:-0}"
# Soglia sull'ultima barra: finestra mobile `BAR_MAX_AGE_DAYS` giorni verso oggi,
# così il controllo non invecchia insieme al calendario. Con `CUTOFF_DATE`
# impostata si torna a una data fissa, per le verifiche puntuali.
BAR_MAX_AGE_DAYS="${BAR_MAX_AGE_DAYS:-7}"
CUTOFF_DATE="${CUTOFF_DATE:-}"

if [ ! -f "$DEFINITION" ]; then
  echo "Definizione mancante: $DEFINITION" >&2
  exit 1
fi

JOB_ID="$(read_def_job_id)"
URI="$(read_def_uri)"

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
      const cutoffDate = process.argv[2] || "";
      const maxAgeDays = process.argv[3] || "";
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
        // Data fissa se `CUTOFF_DATE` è impostata, altrimenti finestra mobile.
        if (cutoffDate) {
          const cutoff = Date.parse(cutoffDate + "T00:00:00Z");
          if (Number.isNaN(cutoff)) {
            console.log("  oltre il " + cutoffDate + ": data non valida (CUTOFF_DATE)");
          } else {
            console.log("  oltre il " + cutoffDate + ": " + (r.lastBarAtMs > cutoff ? "sì" : "NO"));
          }
        } else if (/^[1-9][0-9]*$/.test(maxAgeDays)) {
          const ageDays = Math.floor((now - r.lastBarAtMs) / 86400000);
          const age = ageDays === 1 ? "1 giorno fa" : ageDays + " giorni fa";
          console.log(
            "  ultima barra entro " + maxAgeDays + " giorni: " +
              (ageDays <= Number(maxAgeDays) ? "sì (" + age + ")" : "NO (" + age + ")")
          );
        } else {
          console.log("  entro " + maxAgeDays + " giorni: valore non valido (BAR_MAX_AGE_DAYS)");
        }
      }
    });
  ' "$(date +%s%3N)" "$CUTOFF_DATE" "$BAR_MAX_AGE_DAYS"
}

echo "== Job Cloud Scheduler =="
if read_job_fields; then
  echo "job: esiste (stato ${JOB_STATE:-n/d})"
  compare_job_fields || echo "  ATTENZIONE: il job non corrisponde alla definizione — rilancia scripts/create_cloud_scheduler_autofill.sh per allinearlo"
  echo "  ultimo tentativo: ${JOB_TIME:-—} (esito codice ${JOB_CODE:-n/d})"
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
