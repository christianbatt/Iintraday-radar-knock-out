#!/usr/bin/env bash
# Crea (o aggiorna) il job Cloud Scheduler della raccolta barre Shadow V1-live.
#
# Nulla lo esegue automaticamente: né il deploy, né la CI, né l'avvio del
# server. Finché non lo si lancia, il job non esiste e nessuna chiamata
# raggiunge `POST /api/shadow/v1-live/collect`: le barre restano ferme
# all'ultima raccolta (25 novembre), anche con l'archivio durevole attivo.
#
# Prerequisiti sul servizio:
# - `SHADOW_V1_LIVE_AUTOFILL=1` (a flag spento la route non esiste: 404).
# - la chiave del secret presente anche in `VALID_API_KEYS`.
#
# Uso:
#   PROJECT_ID=... APP_URL=https://... ./scripts/create_cloud_scheduler_autofill.sh
#   DRY_RUN=1 ...   # stampa il comando senza creare nulla (chiave oscurata)
#
# Nota: il giro risponde 409 se una raccolta è ancora in corso. La cadenza di
# 10 minuti è la stessa attesa dallo scheduler (`SHADOW_V1_LIVE_AUTOFILL_CADENCE_MS`):
# non accorciarla, non creare due job sullo stesso endpoint.
set -euo pipefail

: "${PROJECT_ID:?PROJECT_ID mancante}"
: "${APP_URL:?APP_URL mancante (es. https://servizio.run.app)}"
LOCATION="${LOCATION:-europe-west1}"
JOB_NAME="${JOB_NAME:-shadow-v1-live-collect}"
SECRET_NAME="${SECRET_NAME:-shadow-v1-live-api-key}"
SCHEDULE="${SCHEDULE:-*/10 * * * *}"
TIME_ZONE="${TIME_ZONE:-UTC}"
API_PATH="/api/shadow/v1-live/collect" # == SHADOW_V1_LIVE_AUTOFILL_PATH
DRY_RUN="${DRY_RUN:-0}"

API_KEY="$(gcloud secrets versions access latest --secret="$SECRET_NAME" --project="$PROJECT_ID")"
if [ -z "$API_KEY" ]; then
  echo "Secret $SECRET_NAME vuoto: il job non verrebbe autenticato." >&2
  exit 1
fi

if gcloud scheduler jobs describe "$JOB_NAME" --location="$LOCATION" --project="$PROJECT_ID" >/dev/null 2>&1; then
  VERB=update
else
  VERB=create
fi

ARGS=(
  scheduler jobs "$VERB" http "$JOB_NAME"
  --project="$PROJECT_ID"
  --location="$LOCATION"
  --schedule="$SCHEDULE"
  --time-zone="$TIME_ZONE"
  --uri="${APP_URL%/}${API_PATH}"
  --http-method=POST
  --headers="Content-Type=application/json,x-api-key=${API_KEY}"
  --message-body='{}'
  --attempt-deadline=180s
  --description="Raccolta on-demand delle barre Shadow V1-live (10 min)"
)

if [ "$DRY_RUN" = "1" ]; then
  printf 'gcloud'
  for arg in "${ARGS[@]}"; do
    printf ' %q' "${arg//"$API_KEY"/<x-api-key dal secret>}"
  done
  printf '\n'
  exit 0
fi

gcloud "${ARGS[@]}"
echo "Job $JOB_NAME $VERB in $LOCATION."
echo "Prima chiamata manuale: curl -sS -X POST -H \"x-api-key: ***\" \"${APP_URL%/}${API_PATH}\""
