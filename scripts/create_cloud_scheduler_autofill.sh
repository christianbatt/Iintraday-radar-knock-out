#!/usr/bin/env bash
# Crea (o aggiorna) il job Cloud Scheduler della raccolta barre Shadow V1-live.
#
# Nulla lo esegue automaticamente: né il deploy, né la CI, né l'avvio del
# server. Finché non lo si lancia, il job non esiste e nessuna chiamata
# raggiunge la route di raccolta: le barre restano ferme all'ultima raccolta
# (25 novembre), anche con l'archivio durevole attivo.
#
# Nome del job, schedule, uri, header, retry, deadline, body e descrizione
# stanno in un solo posto: `deploy/cloud-scheduler/shadow-v1-live-collect.json`
# (risorsa REST `projects.locations.jobs`). Questo script non li ripete: li
# legge da lì, traduce i nomi dei campi nei flag di `gcloud` e sostituisce solo
# le parti d'ambiente (`${PROJECT_ID}`, `${LOCATION}`, `${APP_URL}`) e la chiave
# (`${SHADOW_V1_LIVE_API_KEY}`), che arriva da Secret Manager e non dal
# repository.
#
# Prerequisiti sul servizio: `SHADOW_V1_LIVE_AUTOFILL=1` (a flag spento la
# route non esiste: 404) e la chiave del secret presente anche in
# `VALID_API_KEYS`.
#
# Controlli preventivi, prima di creare il job: il secret esiste ed è leggibile
# e non vuoto, e la route risponde 401 a una POST senza chiave. Un flag spento
# (404), un URL sbagliato o un secret assente fermano lo script subito, invece
# di lasciare un job che fallisce ogni dieci minuti.
#
# Controllo facoltativo `VERIFY_KEY=1`: dopo aver letto il secret fa una POST
# autenticata alla route per vedere se la chiave è davvero accettata. Non è
# attivo di default perché quella chiamata **esegue un giro reale** (scarica le
# barre, scrive `bars.json`/archivio e l'heartbeat): serve come prova una volta,
# non a ogni creazione. Un 200 o un 409 (giro già in corso, quindi auth passata)
# significano chiave accettata; 401/403 la chiave è sbagliata e lo script si
# ferma; un 500 dice che la chiave è passata ma il giro è fallito. Un timeout
# (`curl` 28 o status 000) avvisa e prosegue: un giro lento non deve impedire la
# creazione, e il timeout non dice nulla sulla chiave.
#
# `LOCATION` è obbligatorio (regione del servizio): niente default, un job
# creato nella regione sbagliata non chiamerebbe mai il servizio giusto.
#
# Dopo aver creato o aggiornato il job, lo script lo rilegge e usa lo stesso
# confronto della diagnostica: `schedule`, `uri` e `attemptDeadline` devono
# essere quelli della definizione, altrimenti esce con errore.
#
# Uso:
#   PROJECT_ID=... LOCATION=europe-west2 APP_URL=https://... ./scripts/create_cloud_scheduler_autofill.sh
#   DRY_RUN=1 ...        # stampa il comando senza leggere il secret né creare nulla
#   SKIP_PREFLIGHT=1 ... # salta il controllo HTTP della route (offline)
#   VERIFY_KEY=1 ...     # prova la chiave con una POST autenticata (esegue un giro reale)
#
# Nota: il giro risponde 409 se una raccolta è ancora in corso. La cadenza
# scritta nella definizione è quella attesa dall'autofill
# (`SHADOW_V1_LIVE_AUTOFILL_CADENCE_MS`): non accorciarla, non creare due job
# sullo stesso endpoint.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# Definizione e parser arrivano da un solo posto: `scripts/lib/`.
. "$ROOT_DIR/scripts/lib/cloud_scheduler_definition.sh"
DEFINITION="${DEFINITION:-$(cloud_scheduler_definition_path "$ROOT_DIR")}"

: "${PROJECT_ID:?PROJECT_ID mancante}"
: "${LOCATION:?LOCATION mancante (la regione del servizio, es. europe-west2)}"
: "${APP_URL:?APP_URL mancante (es. https://servizio.run.app)}"
SECRET_NAME="${SECRET_NAME:-shadow-v1-live-api-key}"
DRY_RUN="${DRY_RUN:-0}"

if [ ! -f "$DEFINITION" ]; then
  echo "Definizione mancante: $DEFINITION" >&2
  exit 1
fi

JOB_ID="$(read_def_job_id)"
SCHEDULE="$(read_def schedule)"
TIME_ZONE="$(read_def timeZone)"
URI="$(read_def_uri)"
HTTP_METHOD="$(read_def httpTarget.httpMethod)"
BODY="$(read_def httpTarget.body)"
DEADLINE="$(read_def attemptDeadline)"
# Stesso budget del job: la prova della chiave non aspetta più della deadline.
PROBE_TIMEOUT="${DEADLINE%s}"
DESCRIPTION="$(read_def description)"

# Controlli preventivi: meglio scoprirli qui, una volta, che da un job che
# fallisce ogni dieci minuti. `SKIP_PREFLIGHT=1` salta il solo controllo HTTP
# (per stampare il comando offline); il secret si controlla comunque appena lo
# script lo legge, tranne in dry-run dove non viene letto affatto.
if [ "${SKIP_PREFLIGHT:-0}" != "1" ]; then
  if ! command -v curl >/dev/null 2>&1; then
    echo "curl non disponibile: serve per il controllo della route (oppure SKIP_PREFLIGHT=1)." >&2
    exit 1
  fi
  # Senza chiave la route deve rispondere 401. 404 = flag spento (la route non
  # esiste), 200/302 = URL o servizio diverso da quello del desk, 000 = niente
  # rete: in tutti e tre i casi il job sarebbe inutile o rotto.
  # `curl` stampa già `000` quando non c'è risposta: `|| true` evita di
  # aggiungere un secondo codice ("000000"), e il vuoto vale 000.
  ROUTE_STATUS="$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 \
    -X POST -d '{}' "$URI" || true)"
  ROUTE_STATUS="${ROUTE_STATUS:-000}"
  case "$ROUTE_STATUS" in
    401) ;;
    404)
      echo "La route $URI non esiste (404): manca SHADOW_V1_LIVE_AUTOFILL=1 sul servizio." >&2
      exit 1
      ;;
    000)
      echo "Nessuna risposta da $URI: rete, URL o servizio non raggiungibile." >&2
      exit 1
      ;;
    *)
      echo "Atteso 401 senza chiave da $URI, ricevuto $ROUTE_STATUS: controlla APP_URL e l'auth della route." >&2
      exit 1
      ;;
  esac
fi

if [ "$DRY_RUN" = "1" ]; then
  API_KEY="<x-api-key-dal-secret>"
else
  if ! gcloud secrets describe "$SECRET_NAME" --project="$PROJECT_ID" >/dev/null 2>&1; then
    echo "Secret $SECRET_NAME non trovato nel progetto $PROJECT_ID (o non leggibile)." >&2
    exit 1
  fi
  API_KEY="$(gcloud secrets versions access latest --secret="$SECRET_NAME" --project="$PROJECT_ID")"
  if [ -z "$API_KEY" ]; then
    echo "Secret $SECRET_NAME vuoto: il job non verrebbe autenticato." >&2
    exit 1
  fi
fi

# Facoltativo: la chiave è accettata? La route di raccolta è l'unica che la usa
# e non ha una modalità dry, quindi questa prova esegue un giro vero. Per
# questo è opt-in (`VERIFY_KEY=1`) e non un passaggio automatico.
if [ "${VERIFY_KEY:-0}" = "1" ]; then
  if [ "$DRY_RUN" = "1" ]; then
    echo "VERIFY_KEY=1 ignorato in dry-run: senza leggere il secret non c'è una chiave da provare." >&2
  else
    KEY_CURL_EXIT=0
    KEY_STATUS="$(curl -s -o /dev/null -w '%{http_code}' --max-time "$PROBE_TIMEOUT" \
      -X POST -H "x-api-key: $API_KEY" -d '{}' "$URI")" || KEY_CURL_EXIT=$?
    if [ "$KEY_CURL_EXIT" = "28" ] || [ "$KEY_STATUS" = "000" ]; then
      # Giro lento o servizio irraggiungibile: il timeout non dice se la chiave
      # è buona, quindi non blocca la creazione. Lo dice l'heartbeat dopo.
      echo "Prova della chiave: nessuna risposta entro $DEADLINE (curl $KEY_CURL_EXIT, status $KEY_STATUS). Il job viene creato lo stesso: verifica il primo giro dall'heartbeat." >&2
      KEY_STATUS="timeout"
    fi
    case "$KEY_STATUS" in
      timeout) ;;
      200 | 409) ;;
      500)
        echo "Chiave accettata, ma il giro è fallito (500): controlla l'heartbeat e la risposta dell'endpoint." >&2
        ;;
      401 | 403)
        echo "La chiave del secret $SECRET_NAME è rifiutata dal servizio ($KEY_STATUS): allineala a VALID_API_KEYS." >&2
        exit 1
        ;;
      404)
        echo "La route $URI non esiste (404): manca SHADOW_V1_LIVE_AUTOFILL=1 sul servizio." >&2
        exit 1
        ;;

      *)
        echo "Risposta inattesa $KEY_STATUS dalla prova della chiave su $URI." >&2
        exit 1
        ;;
    esac
  fi
fi

# Header: dalla definizione, con il solo riferimento al secret risolto. La
# sostituzione usa una funzione, così `$&` o `$1` dentro la chiave restano
# letterali.
HEADERS="$(DEFINITION="$DEFINITION" API_KEY="$API_KEY" node -e '
  const def = require(process.env.DEFINITION);
  const headers = (def.httpTarget && def.httpTarget.headers) || {};
  const key = process.env.API_KEY;
  const pairs = Object.entries(headers).map(([name, value]) =>
    name + "=" + String(value).replace("${SHADOW_V1_LIVE_API_KEY}", () => key)
  );
  process.stdout.write(pairs.join(","));
')"

# Retry: i campi di `retryConfig` diventano i flag di `gcloud` con lo stesso
# nome tradotto, e solo quelli presenti nella definizione.
RETRY_ARGS=()
# `mapfile`: una riga per flag, e l'ultima riga senza newline non si perde.
mapfile -t RETRY_ARGS < <(DEFINITION="$DEFINITION" node -e '
  const def = require(process.env.DEFINITION);
  const retry = def.retryConfig || {};
  const flags = {
    retryCount: "--max-retry-attempts",
    minBackoff: "--min-backoff",
    maxBackoff: "--max-backoff",
    maxDoublings: "--max-doublings",
    maxRetryDuration: "--max-retry-duration",
  };
  const args = [];
  for (const [field, flag] of Object.entries(flags)) {
    if (retry[field] !== undefined && retry[field] !== null) {
      args.push(flag + "=" + retry[field]);
    }
  }
  process.stdout.write(args.join("\n"));
')

# Il job c'è già? Lo dice la stessa `read_job_fields` che serve dopo la
# creazione: un solo formato di campi, nessuna seconda `describe` a mano.
if read_job_fields >/dev/null 2>&1; then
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
  --http-method="$HTTP_METHOD"
  --headers="$HEADERS"
  --message-body="$BODY"
  --attempt-deadline="$DEADLINE"
  --description="$DESCRIPTION"
  ${RETRY_ARGS[@]+"${RETRY_ARGS[@]}"}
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

# Rilettura: lo stesso confronto della diagnostica, così uno scarto si vede qui
# e non al primo giro fermo.
read_job_fields || {
  echo "Job $JOB_ID $VERB, ma la rilettura non riesce: controlla con scripts/diagnose_cloud_scheduler_autofill.sh." >&2
  exit 1
}
compare_job_fields || {
  echo "ATTENZIONE: il job riletto non corrisponde alla definizione (righe sopra): allinealo o correggi la definizione." >&2
  exit 1
}
echo "Riletto dal vivo: schedule, uri e attemptDeadline come la definizione."
echo "Prima chiamata manuale: curl -sS -X POST -H \"x-api-key: ***\" \"$URI\""
