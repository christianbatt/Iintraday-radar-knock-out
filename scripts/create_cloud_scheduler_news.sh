#!/usr/bin/env bash
# Crea (o aggiorna) il job Cloud Scheduler del giro notizie.
#
# Nulla lo esegue automaticamente: né il deploy, né la CI, né l'avvio del
# server. Finché non lo si lancia il job non esiste e il feed resta quello che
# l'archivio contiene già.
#
# Nome, schedule, uri, header, deadline, body e descrizione stanno in un solo
# posto: `deploy/cloud-scheduler/news-refresh.json`. Questo script li legge da
# lì e sostituisce solo le parti d'ambiente (`${PROJECT_ID}`, `${LOCATION}`,
# `${APP_URL}`) e la chiave (`${NEWS_API_KEY}`), che arriva da Secret Manager e
# non dal repository.
#
# Prerequisiti sul servizio: `NEWS_INGEST=1` (a flag spento la route di refresh
# non esiste: 404) e la chiave del secret presente anche in `VALID_API_KEYS`.
#
# Controlli preventivi: il secret esiste, è leggibile e non è vuoto; la route
# del refresh risponde 401 a una POST senza chiave. Un 404 dice flag spento e
# ferma lo script, invece di lasciare un job che fallisce ogni cinque minuti.
#
# Dopo il create/update il job viene riletto e confrontato con la definizione
# (`schedule`, `uri`, `attemptDeadline`) con lo stesso codice della diagnostica.
#
# Uso:
#   PROJECT_ID=... LOCATION=europe-west2 APP_URL=https://... ./scripts/create_cloud_scheduler_news.sh
#   DRY_RUN=1 ...      # stampa cosa farebbe, senza leggere il secret
#   SKIP_PREFLIGHT=1 … # salta il controllo HTTP della route (offline)
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
. "$ROOT_DIR/scripts/lib/cloud_scheduler_definition.sh"
DEFINITION="${DEFINITION:-$ROOT_DIR/deploy/cloud-scheduler/news-refresh.json}"

: "${PROJECT_ID:?PROJECT_ID mancante}"
: "${LOCATION:?LOCATION mancante (la regione del servizio, es. europe-west2)}"
: "${APP_URL:?APP_URL mancante (es. https://servizio.run.app)}"
SECRET_NAME="${SECRET_NAME:-news-api-key}"
DRY_RUN="${DRY_RUN:-0}"
SKIP_PREFLIGHT="${SKIP_PREFLIGHT:-0}"

if [ ! -f "$DEFINITION" ]; then
  echo "Definizione mancante: $DEFINITION" >&2
  exit 1
fi

JOB_ID="$(read_def_job_id)" || { echo "Definizione senza 'name': $DEFINITION" >&2; exit 1; }
SCHEDULE="$(read_def schedule)"
TIME_ZONE="$(read_def timeZone)"
URI="$(read_def_uri)"
HTTP_METHOD="$(read_def httpTarget.httpMethod)"
BODY="$(read_def httpTarget.body)"
DEADLINE="$(read_def attemptDeadline)"
DESCRIPTION="$(read_def description)"
PROBE_TIMEOUT="${PROBE_TIMEOUT:-${DEADLINE%s}}"

echo "job: $JOB_ID ($SCHEDULE $TIME_ZONE, deadline $DEADLINE)"
echo "uri: $URI"

if [ "$DRY_RUN" = "1" ]; then
  echo "DRY_RUN=1: nessun secret letto, nessuna chiamata, nessun job creato."
  exit 0
fi

# 1. Secret leggibile e non vuoto.
API_KEY="$(gcloud secrets versions access latest --secret="$SECRET_NAME" --project="$PROJECT_ID" 2>/dev/null || true)"
if [ -z "$API_KEY" ]; then
  echo "Secret '$SECRET_NAME' assente, illeggibile o vuoto in $PROJECT_ID: crealo prima di creare il job." >&2
  exit 1
fi

# 2. La route deve esistere e chiedere l'auth.
if [ "$SKIP_PREFLIGHT" != "1" ]; then
  # `curl` stampa già `000` quando non c'è risposta: il `|| true` evita che si
  # aggiunga un secondo codice ("000000"), e il vuoto vale 000.
  status="$(curl -sS -o /dev/null -w '%{http_code}' --max-time "$PROBE_TIMEOUT" \
    -X POST -H 'Content-Type: application/json' -d '{}' "$URI" 2>/dev/null || true)"
  status="${status:-000}"
  case "$status" in
    401) echo "route: 401 senza chiave (esiste e chiede l'auth)" ;;
    404) echo "route: 404 — manca NEWS_INGEST=1 sul servizio: nessun job creato." >&2; exit 1 ;;
    000) echo "route: nessuna risposta (rete o URL). Usa SKIP_PREFLIGHT=1 se sei offline." >&2; exit 1 ;;
    *) echo "route: HTTP $status (atteso 401)" >&2; exit 1 ;;
  esac
fi

ARGS=(
  --location "$LOCATION"
  --project "$PROJECT_ID"
  --schedule "$SCHEDULE"
  --time-zone "$TIME_ZONE"
  --uri "$URI"
  --http-method "$HTTP_METHOD"
  --headers "Content-Type=application/json,x-api-key=${API_KEY}"
  --message-body "$BODY"
  --attempt-deadline "$DEADLINE"
  --description "$DESCRIPTION"
)

if gcloud scheduler jobs describe "$JOB_ID" --location="$LOCATION" --project="$PROJECT_ID" >/dev/null 2>&1; then
  VERB="aggiornato"
  gcloud scheduler jobs update http "$JOB_ID" "${ARGS[@]}"
else
  VERB="creato"
  gcloud scheduler jobs create http "$JOB_ID" "${ARGS[@]}"
fi
echo "job $JOB_ID $VERB"

# Rilettura: un job diverso dalla definizione è un errore, non un successo.
if ! read_job_fields; then
  echo "Job $JOB_ID creato ma non rileggibile: controlla con scripts/diagnose_news_feed.sh." >&2
  exit 1
fi
if ! compare_job_fields; then
  echo "Job $JOB_ID diverso dalla definizione: rilancia questo script o correggi $DEFINITION." >&2
  exit 1
fi
