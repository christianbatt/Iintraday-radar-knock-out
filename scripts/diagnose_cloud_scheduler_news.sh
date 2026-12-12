#!/usr/bin/env bash
# Diagnostica del job Cloud Scheduler del giro notizie, in sola lettura.
#
# Risponde a quattro domande, in ordine:
# 1. il job esiste ed è attivo? (stato ENABLED/PAUSED)
# 2. quando è partito l'ultimo tentativo e con quale codice?
# 3. schedule, uri e attemptDeadline sono quelli della definizione
#    `deploy/cloud-scheduler/news-refresh.json`?
# 4. la route di refresh risponde 401 senza chiave (cioè esiste e chiede
#    l'auth, quindi `NEWS_INGEST=1` è acceso)?
#
# Perché serve: il feed si riempie solo se il job chiama `POST
# /api/news/refresh` a ogni giro. Un job assente, un flag spento o una chiave
# rifiutata lasciano il feed fermo all'archivio già scritto, senza un errore
# visibile nell'app.
#
# Non legge il secret, non firma richieste, non esegue un giro e non consuma
# quota AI: l'unica chiamata di rete è la POST senza chiave, che è respinta
# prima di entrare nella route. Per il contenuto del giro c'è
# `scripts/diagnose_news_feed.sh`.
#
# Uso:
#   PROJECT_ID=... LOCATION=europe-west2 APP_URL=https://... \
#     ./scripts/diagnose_cloud_scheduler_news.sh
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
echo "job=$JOB_ID location=$LOCATION uri=$URI secret=$SECRET_NAME"
echo "per il contenuto dell'ultimo giro: APP_URL=$APP_URL ./scripts/diagnose_news_feed.sh"
