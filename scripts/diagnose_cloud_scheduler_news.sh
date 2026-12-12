#!/usr/bin/env bash
# Diagnostica del job Cloud Scheduler del giro notizie, in sola lettura.
#
# Risponde a cinque domande, in ordine:
# 1. il job esiste ed è attivo? (stato ENABLED/PAUSED)
# 2. quando è partito l'ultimo tentativo e con quale codice?
# 3. schedule, uri e attemptDeadline sono quelli della definizione
#    `deploy/cloud-scheduler/news-refresh.json`?
# 4. il secret `news-api-key` esiste, ha una versione non vuota e la sua
#    chiave compare fra i `VALID_API_KEYS` del servizio? Così una 401 si
#    spiega subito: chiave sbagliata, non flag spento.
# 5. `NEWS_INGEST` vale 1 sul servizio (a flag spento la route di refresh non
#    esiste: 404), e la route risponde 401 senza chiave?
#
# Perché serve: il feed si riempie solo se il job chiama `POST
# /api/news/refresh` a ogni giro. Un job assente, un flag spento o una chiave
# rifiutata lasciano il feed fermo all'archivio già scritto, senza un errore
# visibile nell'app.
#
# Resta in sola lettura: legge il secret solo per confrontare la chiave con la
# configurazione del servizio, e non ne stampa mai il valore (solo la lunghezza).
# Non firma richieste autenticate, non esegue un giro e non consuma quota AI:
# l'unica chiamata di rete è la POST senza chiave, che è respinta prima di
# entrare nella route. Per il contenuto del giro c'è
# `scripts/diagnose_news_feed.sh`.
#
# Uso:
#   PROJECT_ID=... LOCATION=europe-west2 APP_URL=https://... \
#     ./scripts/diagnose_cloud_scheduler_news.sh
#   SERVICE=nome-servizio ...   # se il nome non si ricava dalla URL
#
# `LOCATION` è obbligatorio come nello script di creazione: la regione deve
# essere quella del servizio, altrimenti si guarda un job in un'altra regione.
# Exit 0 anche quando qualcosa è rotto: l'output è il risultato, non il codice
# di uscita.

set -uo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# Definizione, parser e confronto del job arrivano da un solo posto: `scripts/lib/`.
. "$ROOT_DIR/scripts/lib/cloud_scheduler_definition.sh"
DEFINITION="${DEFINITION:-$ROOT_DIR/deploy/cloud-scheduler/news-refresh.json}"

: "${PROJECT_ID:?PROJECT_ID mancante}"
: "${LOCATION:?LOCATION mancante (la regione del servizio, es. europe-west2)}"
: "${APP_URL:?APP_URL mancante (es. https://servizio.run.app)}"
SECRET_NAME="${SECRET_NAME:-news-api-key}"
SERVICE="${SERVICE:-}"
PROBE_TIMEOUT="${PROBE_TIMEOUT:-180}"

if [ ! -f "$DEFINITION" ]; then
  echo "Definizione mancante: $DEFINITION" >&2
  exit 1
fi

JOB_ID="$(read_def_job_id)"
URI="$(read_def_uri)"
SCHEDULE="$(read_def schedule)"
TIME_ZONE="$(read_def timeZone)"

# Spiega il codice dell'ultimo tentativo: un numero da solo non dice cosa fare.
explain_code() {
  local code="${1:-}"
  case "$code" in
    '' | '0.0')
      echo "  esito: n/d (nessun tentativo registrato)"
      ;;
    0)
      echo "  esito: 0 = chiamata riuscita (2xx): il giro è stato eseguito"
      ;;
    401 | 403)
      echo "  esito: $code — CHIAVE RIFIUTATA: allinea il secret $SECRET_NAME a VALID_API_KEYS"
      ;;
    404)
      echo "  esito: 404 — ROUTE ASSENTE: manca NEWS_INGEST=1 sul servizio, o APP_URL punta altrove"
      ;;
    409)
      echo "  esito: 409 — giro già in corso al momento della chiamata: nessun problema"
      ;;
    429)
      echo "  esito: 429 — troppe richieste al servizio: controlla i limiti di Cloud Run"
      ;;
    5[0-9][0-9])
      echo "  esito: $code — il servizio ha risposto con errore: guarda i log Cloud Run e poi scripts/diagnose_news_feed.sh"
      ;;
    *)
      echo "  esito: $code (atteso 0 = successo)"
      ;;
  esac
}

echo "== Job Cloud Scheduler =="
if ! command -v gcloud >/dev/null 2>&1; then
  echo "gcloud: ASSENTE in questo ambiente: controlli sul job saltati"
  echo "  installa gcloud e rilancia, oppure leggi i campi da Cloud Console"
elif read_job_fields; then
  echo "job: esiste ($JOB_ID in $LOCATION, stato ${JOB_STATE:-n/d})"
  case "${JOB_STATE:-}" in
    ENABLED) ;;
    PAUSED | DISABLED)
      echo "  ATTENZIONE: il job è ${JOB_STATE}: non chiama il refresh finché non lo riattivi"
      echo "  riattivalo con: gcloud scheduler jobs resume $JOB_ID --location=$LOCATION --project=$PROJECT_ID"
      ;;
    *) echo "  ATTENZIONE: stato inatteso ${JOB_STATE:-n/d} (atteso ENABLED)" ;;
  esac
  compare_job_fields || {
    echo "  ATTENZIONE: il job non corrisponde alla definizione — rilancia scripts/create_cloud_scheduler_news.sh per allinearlo"
  }
  echo "  pianificazione: $SCHEDULE $TIME_ZONE (fuori da questa finestra il job non parte)"
  if [ -n "${JOB_TIME:-}" ]; then
    echo "  ultimo tentativo: $JOB_TIME"
  else
    echo "  ultimo tentativo: nessuno (il job non è mai partito: lancialo con 'gcloud scheduler jobs run')"
  fi
  explain_code "${JOB_CODE:-}"
else
  echo "job: NON esiste in $LOCATION ($PROJECT_ID)"
  echo "  crealo con scripts/create_cloud_scheduler_news.sh: finché manca, il feed non si aggiorna da solo"
fi

echo
echo "== Secret e VALID_API_KEYS =="
if ! command -v gcloud >/dev/null 2>&1; then
  echo "secret: non verificato (gcloud assente in questo ambiente)"
else
  KEY=""
  if gcloud secrets describe "$SECRET_NAME" --project="$PROJECT_ID" >/dev/null 2>&1; then
    KEY="$(gcloud secrets versions access latest --secret="$SECRET_NAME" --project="$PROJECT_ID" 2>/dev/null || true)"
    if [ -n "$KEY" ]; then
      echo "secret: presente e leggibile ($SECRET_NAME, ${#KEY} caratteri)"
    else
      echo "secret: presente ma senza una versione leggibile — il job non si autentica"
    fi
  else
    echo "secret: ASSENTE ($SECRET_NAME in $PROJECT_ID) — crealo, poi rilancia scripts/create_cloud_scheduler_news.sh"
  fi

  # Nome del servizio: quello indicato, altrimenti il primo che serve APP_URL.
  if [ -z "$SERVICE" ]; then
    HOST="${APP_URL#*://}"
    HOST="${HOST%%/*}"
    SERVICE="$(gcloud run services list --platform=managed --project="$PROJECT_ID" \
      --format='value(metadata.name,status.url)' 2>/dev/null \
      | awk -v host="$HOST" 'index($0, host) > 0 { print $1; exit }')"
  fi

  if [ -z "$SERVICE" ]; then
    echo "VALID_API_KEYS: non verificato (servizio non identificato: imposta SERVICE=nome-servizio)"
  else
    # Il confronto avviene in `node`: il valore della chiave passa in una
    # variabile d'ambiente, mai in un argomento o in un file, e non viene
    # stampato. Senza apostrofi nel codice, per non rompere le virgolette bash.
    gcloud run services describe "$SERVICE" --region="$LOCATION" --project="$PROJECT_ID" \
      --format=json 2>/dev/null \
      | NEWS_KEY="$KEY" SERVICE_NAME="$SERVICE" node -e '
        let raw = "";
        process.stdin.on("data", (chunk) => { raw += chunk; });
        process.stdin.on("end", () => {
          const service = process.env.SERVICE_NAME;
          const key = process.env.NEWS_KEY || "";
          let env = [];
          try {
            const doc = JSON.parse(raw);
            const containers = (doc && doc.spec && doc.spec.template && doc.spec.template.spec && doc.spec.template.spec.containers) || [];
            env = (containers[0] && containers[0].env) || [];
          } catch {
            console.log("NEWS_INGEST: non verificato (configurazione del servizio non leggibile)");
            console.log("VALID_API_KEYS: non verificato (configurazione del servizio non leggibile)");
            return;
          }
          // Flag del giro: a flag spento la route non esiste, quindi il 404 ha
          // questa causa e non serve dedurlo dalla risposta HTTP.
          const ingest = env.find((item) => item && item.name === "NEWS_INGEST");
          if (!ingest) {
            console.log("NEWS_INGEST: ASSENTE sul servizio " + service + " — la route /api/news/refresh risponde 404; impostalo a 1");
          } else if (typeof ingest.value !== "string") {
            console.log("NEWS_INGEST: arriva da un riferimento, valore non leggibile — verificalo nella console");
          } else if (ingest.value.trim() === "1") {
            console.log("NEWS_INGEST: 1 (giro attivo)");
          } else {
            console.log("NEWS_INGEST: " + (ingest.value.trim() || "vuoto") + " — spento: la route /api/news/refresh risponde 404; impostalo a 1");
          }
          const entry = env.find((item) => item && item.name === "VALID_API_KEYS");
          if (!entry) {
            console.log("VALID_API_KEYS: ASSENTE sul servizio " + service + " — ogni chiamata con chiave riceve 401");
            return;
          }
          if (typeof entry.value !== "string") {
            const ref = entry.valueFrom && entry.valueFrom.secretKeyRef && entry.valueFrom.secretKeyRef.name;
            console.log("VALID_API_KEYS: arriva dal secret " + (ref || "?") + ", confronto non eseguito");
            return;
          }
          const keys = entry.value.split(",").map((item) => item.trim()).filter((item) => item.length > 0);
          console.log("VALID_API_KEYS: " + keys.length + " chiavi sul servizio " + service);
          if (key.length === 0) {
            console.log("chiave del secret: non verificata (secret assente o vuoto)");
            return;
          }
          if (keys.indexOf(key) >= 0) {
            console.log("chiave del secret: ACCETTATA da VALID_API_KEYS (una 401 non viene dalla chiave)");
          } else {
            console.log("chiave del secret: NON presente in VALID_API_KEYS — causa della 401; allinea il secret al servizio o aggiungi la chiave");
          }
        });
      '
  fi
fi

echo
echo "== Route senza chiave =="
# `curl` stampa già `000` quando non c'è risposta: il `|| true` evita che si
# aggiunga un secondo codice ("000000"), e il vuoto vale 000.
STATUS="$(curl -sS -o /dev/null -w '%{http_code}' --max-time "$PROBE_TIMEOUT" \
  -X POST -H 'Content-Type: application/json' -d '{}' "$URI" 2>/dev/null || true)"
STATUS="${STATUS:-000}"
case "$STATUS" in
  401) echo "senza chiave: 401 (la route esiste e chiede l'auth)" ;;
  404) echo "senza chiave: 404 — manca NEWS_INGEST=1 sul servizio, oppure APP_URL non è il servizio giusto" ;;
  000) echo "senza chiave: nessuna risposta (rete, URL o servizio non raggiungibile)" ;;
  409) echo "senza chiave: 409 — giro già in corso (atteso 401: la route risponde prima dell'auth solo se è occupata)" ;;
  *) echo "senza chiave: $STATUS (atteso 401)" ;;
esac

echo
echo "== Riepilogo =="
echo "job=$JOB_ID location=$LOCATION uri=$URI secret=$SECRET_NAME servizio=${SERVICE:-n/d}"
echo "per il contenuto dell'ultimo giro: APP_URL=$APP_URL ./scripts/diagnose_news_feed.sh"
