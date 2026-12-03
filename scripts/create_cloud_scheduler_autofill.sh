#!/usr/bin/env bash
# Crea (o aggiorna) il job Cloud Scheduler della raccolta barre Shadow V1-live.
#
# Nulla lo esegue automaticamente: né il deploy, né la CI, né l'avvio del
# server. Finché non lo si lancia, il job non esiste e nessuna chiamata
# raggiunge la route di raccolta: le barre restano ferme all'ultima raccolta
# (25 novembre), anche con l'archivio durevole attivo.
#
# Nome del job, schedule, uri, deadline, body e header stanno in un solo posto:
# `deploy/cloud-scheduler/shadow-v1-live-collect.json` (risorsa REST
# `projects.locations.jobs`). Questo script non li ripete: li legge da lì e
# sostituisce solo le parti d'ambiente (`${PROJECT_ID}`, `${LOCATION}`,
# `${APP_URL}`) e la chiave (`${SHADOW_V1_LIVE_API_KEY}`), che arriva da Secret
# Manager e non dal repository.
#
# Prerequisiti sul servizio: `SHADOW_V1_LIVE_AUTOFILL=1` (a flag spento la
# route non esiste: 404) e la chiave del secret presente anche in
# `VALID_API_KEYS`.
#
# Uso:
#   PROJECT_ID=... APP_URL=https://... ./scripts/create_cloud_scheduler_autofill.sh
#   DRY_RUN=1 ...   # stampa il comando senza leggere il secret né creare nulla
#
# Nota: il giro risponde 409 se una raccolta è ancora in corso. La cadenza
# scritta nella definizione è quella attesa dall'autofill
# (`SHADOW_V1_LIVE_AUTOFILL_CADENCE_MS`): non accorciarla, non creare due job
# sullo stesso endpoint.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEFINITION="${DEFINITION:-$ROOT_DIR/deploy/cloud-scheduler/shadow-v1-live-collect.json}"

: "${PROJECT_ID:?PROJECT_ID mancante}"
: "${APP_URL:?APP_URL mancante (es. https://servizio.run.app)}"
LOCATION="${LOCATION:-europe-west1}"
SECRET_NAME="${SECRET_NAME:-shadow-v1-live-api-key}"
DRY_RUN="${DRY_RUN:-0}"

if [ ! -f "$DEFINITION" ]; then
  echo "Definizione mancante: $DEFINITION" >&2
  exit 1
fi

# Legge un campo dalla definizione: unica fonte di nome/schedule/uri/deadline.
read_def() {
  node -e '
    const def = require(process.argv[1]);
    const value = process.argv[2]
      .split(".")
      .reduce((node, key) => (node == null ? undefined : node[key]), def);
    if (value === undefined || value === null) process.exit(1);
    process.stdout.write(String(value));
  ' "$DEFINITION" "$1"
}

JOB_ID="$(read_def name)"
JOB_ID="${JOB_ID##*/}"
SCHEDULE="$(read_def schedule)"
TIME_ZONE="$(read_def timeZone)"
URI_TEMPLATE="$(read_def httpTarget.uri)"
URI="${URI_TEMPLATE/\$\{APP_URL\}/${APP_URL%/}}"
BODY="$(read_def httpTarget.body)"
DEADLINE="$(read_def attemptDeadline)"
DESCRIPTION="$(read_def description)"

if [ "$DRY_RUN" = "1" ]; then
  API_KEY="<x-api-key dal secret>"
else
  API_KEY="$(gcloud secrets versions access latest --secret="$SECRET_NAME" --project="$PROJECT_ID")"
  if [ -z "$API_KEY" ]; then
    echo "Secret $SECRET_NAME vuoto: il job non verrebbe autenticato." >&2
    exit 1
  fi
fi

if gcloud scheduler jobs describe "$JOB_ID" --location="$LOCATION" --project="$PROJECT_ID" >/dev/null 2>&1; then
  VERB=update
else
  VERB=create
fi

ARGS=(
  scheduler jobs "$VERB" http "$JOB_ID"
  --project="$PROJECT_ID"
  --location="$LOCATION"
  --schedule="$SCHEDULE"
  --time-zone="$TIME_ZONE"
  --uri="$URI"
  --http-method=POST
  --headers="Content-Type=application/json,x-api-key=${API_KEY}"
  --message-body="$BODY"
  --attempt-deadline="$DEADLINE"
  --description="$DESCRIPTION"
)

if [ "$DRY_RUN" = "1" ]; then
  printf 'gcloud'
  for arg in "${ARGS[@]}"; do
    printf ' %q' "$arg"
  done
  printf '\n'
  exit 0
fi

gcloud "${ARGS[@]}"
echo "Job $JOB_ID $VERB in $LOCATION."
echo "Prima chiamata manuale: curl -sS -X POST -H \"x-api-key: ***\" \"$URI\""
