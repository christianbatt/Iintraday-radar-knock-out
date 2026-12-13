#!/usr/bin/env bash
# Esegue i quattro passi del controllo notizie su un progetto reale e scrive
# tutto in un solo file di log.
#
# 1. crea o aggiorna il job `news-refresh` (scripts/create_cloud_scheduler_news.sh)
# 2. lancia un giro a mano (`gcloud scheduler jobs run`)
# 3. rilegge il job: stato, schedule, uri, deadline, ultimo tentativo, esito
# 4. esegue scripts/diagnose_news_all.sh (in sola lettura) con il riepilogo
#
# APP_URL non viene mai indovinata. O la passi, o passi `SERVICE` e lo script la
# ricava da `gcloud run services describe`. Senza nessuna delle due si ferma con
# un messaggio, invece di prendere il primo servizio della lista: il job
# punterebbe al servizio sbagliato e fallirebbe senza dire perché.
#
# Uso:
#   PROJECT_ID=... LOCATION=europe-west2 APP_URL=https://... ./scripts/run_news_check.sh
#   PROJECT_ID=... LOCATION=europe-west2 SERVICE=nome-servizio ./scripts/run_news_check.sh
#   LOG_FILE=/tmp/check.log ...      # altro log (default ./news_job_check.log)
#   RUN_WAIT_SECONDS=30 ...          # tetto di attesa dopo il giro (default 60)
#   POLL_SECONDS=5 ...                # ogni quanto rileggere (default 5)
#
# Il giro manuale è asincrono: `jobs run` risponde subito e il servizio lavora
# dopo. Per non rileggere il tentativo precedente, il passo 3 aspetta che
# `lastAttemptTime` cambi, fino a `RUN_WAIT_SECONDS` secondi. Se non cambia,
# lo dice: la lettura può essere quella del tentativo precedente.
#
# Esce 0 solo se i primi tre passi riescono; la diagnostica riporta e non
# fallisce, il suo output è il risultato. Il codice di uscita non è nel log.
set -uo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LOG_FILE="${LOG_FILE:-$PWD/news_job_check.log}"
RUN_WAIT_SECONDS="${RUN_WAIT_SECONDS:-60}"
POLL_SECONDS="${POLL_SECONDS:-5}"
PROJECT_ID="${PROJECT_ID:-}"
LOCATION="${LOCATION:-}"
APP_URL="${APP_URL:-}"
SERVICE="${SERVICE:-}"
SECRET_NAME="${SECRET_NAME:-news-api-key}"

say() { printf '%s\n' "$*"; }

# Ora dell'ultimo tentativo, senza errore: un gcloud che fallisce dà stringa
# vuota, non un'ora inventata.
job_attempt_time() {
  gcloud scheduler jobs describe news-refresh --location="$LOCATION" \
    --project="$PROJECT_ID" --format='value(lastAttemptTime)' 2>/dev/null || true
}

# Aspetta che l'ora dell'ultimo tentativo sia diversa da `before`, al massimo
# RUN_WAIT_SECONDS secondi. Senza questa attesa il passo 3 rilegge il giro di
# prima e ne mostra un esito vecchio, che sembra il risultato del giro nuovo.
wait_for_new_attempt() {
  local before="$1" start now seen elapsed
  start="$(date +%s)"
  while :; do
    seen="$(job_attempt_time)"
    seen="${seen%%$'\n'*}"
    now="$(date +%s)"
    elapsed=$(( now - start ))
    if [ -n "$seen" ] && [ "$seen" != "$before" ]; then
      say "nuovo tentativo registrato dopo ${elapsed}s: $seen"
      return 0
    fi
    if [ "$elapsed" -ge "$RUN_WAIT_SECONDS" ]; then
      say "ATTENZIONE: nessun nuovo tentativo entro ${RUN_WAIT_SECONDS}s (letto: ${seen:-nessuno})."
      say "  il passo 3 può mostrare ancora il tentativo precedente: guarda i log del servizio."
      return 1
    fi
    sleep "$POLL_SECONDS"
  done
}

# Fermata prima di toccare qualunque cosa: un messaggio dice cosa manca e come
# si ricava, senza mai un valore inventato.
stop() {
  say "STOP: $*" >&2
  return 2
}

run_check() {
  local failed=0 create_status=0 run_status=0 describe_status=0 before=""

  say "log: $LOG_FILE"
  say "progetto: ${PROJECT_ID:-n/d}  regione: ${LOCATION:-n/d}  url: ${APP_URL:-n/d}  servizio: ${SERVICE:-n/d}"

  if ! command -v gcloud >/dev/null 2>&1; then
    stop "gcloud non è installato o non è nel PATH: senza gcloud i quattro passi non si possono eseguire."
    return 2
  fi

  if ! [[ "$RUN_WAIT_SECONDS" =~ ^[0-9]+$ ]]; then
    say "RUN_WAIT_SECONDS non è un numero: uso 60." >&2
    RUN_WAIT_SECONDS=60
  fi
  if ! [[ "$POLL_SECONDS" =~ ^[1-9][0-9]*$ ]]; then
    say "POLL_SECONDS non è un numero positivo: uso 5." >&2
    POLL_SECONDS=5
  fi

  if [ -z "$PROJECT_ID" ]; then
    stop "PROJECT_ID mancante. Ricavalo con: gcloud config get-value project"
    return 2
  fi
  if [ -z "$LOCATION" ]; then
    stop "LOCATION mancante (la regione del servizio, es. europe-west2). Vedi: gcloud run services list --platform=managed"
    return 2
  fi

  # APP_URL: solo dalla variabile o da un SERVICE dichiarato. Mai un `head -1`
  # sulla lista dei servizi: sarebbe una scelta a caso.
  if [ -z "$APP_URL" ]; then
    if [ -z "$SERVICE" ]; then
      say "STOP: manca APP_URL e manca SERVICE: non indovino l'URL del servizio." >&2
      say "  passa APP_URL=https://... , oppure SERVICE=nome-servizio e lo ricavo io." >&2
      say "  i nomi dei servizi: gcloud run services list --platform=managed --project=$PROJECT_ID" >&2
      return 2
    fi
    say "APP_URL non impostata: la ricavo dal servizio $SERVICE."
    APP_URL="$(gcloud run services describe "$SERVICE" --region="$LOCATION" \
      --project="$PROJECT_ID" --format='value(status.url)' 2>/dev/null || true)"
    APP_URL="${APP_URL%%$'\n'*}"
    if [ -z "$APP_URL" ]; then
      stop "il servizio $SERVICE non ha restituito un URL in $LOCATION ($PROJECT_ID): controlla SERVICE e LOCATION."
      return 2
    fi
    say "APP_URL risolta: $APP_URL"
  fi
  APP_URL="${APP_URL%/}"

  say
  say "== 1/4 — crea o aggiorna il job news-refresh =="
  env PROJECT_ID="$PROJECT_ID" LOCATION="$LOCATION" APP_URL="$APP_URL" SECRET_NAME="$SECRET_NAME" \
    "$ROOT_DIR/scripts/create_cloud_scheduler_news.sh" || create_status=$?
  say "passo 1: exit $create_status"

  say
  say "== 2/4 — giro manuale =="
  if [ "$create_status" -ne 0 ]; then
    say "passo 2 saltato: il job non è stato creato o aggiornato (vedi passo 1)."
    failed=1
  else
    before="$(job_attempt_time)"
    before="${before%%$'\n'*}"
    say "ultimo tentativo prima del giro: ${before:-nessuno}"
    gcloud scheduler jobs run news-refresh --location="$LOCATION" --project="$PROJECT_ID" || run_status=$?
    say "passo 2: exit $run_status"
    [ "$run_status" -eq 0 ] || failed=1
    if [ "$run_status" -eq 0 ]; then
      say "attendo il nuovo tentativo, al massimo ${RUN_WAIT_SECONDS}s."
      wait_for_new_attempt "$before" || true
    fi
  fi

  say
  say "== 3/4 — stato del job =="
  local info="" state="" schedule="" uri="" deadline="" last_time="" last_code=""
  if ! info="$(gcloud scheduler jobs describe news-refresh --location="$LOCATION" \
    --project="$PROJECT_ID" \
    --format='value(state,schedule,httpTarget.uri,attemptDeadline,lastAttemptTime,status.code)' \
    2>/dev/null)"; then
    describe_status=1
    say "gcloud scheduler jobs describe è fallito: il job non esiste o non hai i permessi su $PROJECT_ID."
  else
    IFS=$'\t' read -r state schedule uri deadline last_time last_code <<< "$info"
    say "stato: ${state:-n/d}"
    say "schedule: ${schedule:-n/d}"
    say "uri: ${uri:-n/d}"
    say "attemptDeadline: ${deadline:-n/d}"
    say "ultimo tentativo: ${last_time:-nessuno}"
    say "esito ultimo tentativo: ${last_code:-n/d}"
    if [ -n "${last_code:-}" ] && [ "$last_code" != "0" ]; then
      say "  ATTENZIONE: l'ultimo tentativo non è riuscito. La diagnostica qui sotto dice la causa probabile."
    fi
    # L'ora è già stata attesa al passo 2: se qui è vecchia, il giro è lento o
    # non è partito davvero.
    say "  nota: se l'ora è quella di prima del giro, il tentativo nuovo non è stato registrato."
  fi
  say "passo 3: exit $describe_status"
  [ "$describe_status" -eq 0 ] || failed=1

  say
  say "== 4/4 — diagnostica completa (sola lettura) =="
  local diag_env=(PROJECT_ID="$PROJECT_ID" LOCATION="$LOCATION" APP_URL="$APP_URL" SECRET_NAME="$SECRET_NAME")
  if [ -n "$SERVICE" ]; then diag_env+=(SERVICE="$SERVICE"); fi
  if [ -n "${CADENCE_MIN:-}" ]; then diag_env+=(CADENCE_MIN="$CADENCE_MIN"); fi
  env "${diag_env[@]}" "$ROOT_DIR/scripts/diagnose_news_all.sh" || true
  say "passo 4: exit 0 (la diagnostica riporta, non fallisce)"

  say
  say "== Fine =="
  say "log completo: $LOG_FILE"
  if [ "$failed" -ne 0 ]; then
    say "esito: almeno un passo non è riuscito. Guarda il passo indicato qui sopra e il riepilogo della diagnostica."
  else
    say "esito: passi 1-3 riusciti. Il riepilogo della diagnostica dice se il feed ha notizie."
  fi
  return "$failed"
}

run_check 2>&1 | tee "$LOG_FILE"
exit "${PIPESTATUS[0]}"
