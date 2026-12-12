#!/usr/bin/env bash
# Diagnostica completa del feed notizie, in sola lettura, con un solo comando.
#
# Esegue in ordine, senza modificare nulla:
# 1. `scripts/diagnose_cloud_scheduler_news.sh`: job Cloud Scheduler, deriva
#    dalla definizione, ultimo tentativo, secret, confronto della chiave con
#    `VALID_API_KEYS`, `NEWS_INGEST` e risposta 401 della route senza chiave.
# 2. `scripts/diagnose_news_feed.sh`: heartbeat, quota oraria dell'AI e
#    contenuto del feed per ticker.
#
# Serve a rispondere in un colpo solo alla domanda "perché il feed non si
# riempie": job assente, job fermo, flag spento, chiave sbagliata o archivio
# senza notizie. Alla fine stampa il primo passo da fare, in ordine di causa.
#
# Non legge fonti, non firma richieste autenticate, non esegue un giro e non
# consuma quota AI. Il valore del secret non viene mai stampato (gli script
# figli stampano solo la lunghezza).
#
# Uso:
#   PROJECT_ID=... LOCATION=europe-west2 APP_URL=https://... \
#     ./scripts/diagnose_news_all.sh
#   SERVICE=nome-servizio ...       # se il nome non si ricava dalla URL
#   CADENCE_MIN=5 ...               # cadenza attesa del giro, per l'heartbeat
#
# Esce 0 anche quando qualcosa è rotto: l'output è il risultato.

set -uo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

: "${PROJECT_ID:?PROJECT_ID mancante}"
: "${LOCATION:?LOCATION mancante (la regione del servizio, es. europe-west2)}"
: "${APP_URL:?APP_URL mancante (es. https://servizio.run.app)}"

JOB_SCRIPT="$ROOT_DIR/scripts/diagnose_cloud_scheduler_news.sh"
FEED_SCRIPT="$ROOT_DIR/scripts/diagnose_news_feed.sh"

for script in "$JOB_SCRIPT" "$FEED_SCRIPT"; do
  if [ ! -f "$script" ]; then
    echo "Script mancante: $script" >&2
    exit 1
  fi
done

# L'output dei figli viene catturato e ristampato: serve per il riepilogo
# finale e per non perdere nulla se uno dei due esce con errore.
# Variabili passate ai figli: con `env` e un array, così un valore vuoto o con
# spazi non viene scambiato per un comando (un `NAME=value` espanso non è
# un'assegnazione per bash).
JOB_ENV=(PROJECT_ID="$PROJECT_ID" LOCATION="$LOCATION" APP_URL="$APP_URL")
if [ -n "${SERVICE:-}" ]; then JOB_ENV+=(SERVICE="$SERVICE"); fi
FEED_ENV=(APP_URL="$APP_URL")
if [ -n "${CADENCE_MIN:-}" ]; then FEED_ENV+=(CADENCE_MIN="$CADENCE_MIN"); fi

echo "== 1/2 — Job, secret, chiave, flag =="
JOB_OUT="$(env "${JOB_ENV[@]}" "$JOB_SCRIPT" 2>&1)" || true
printf '%s\n' "$JOB_OUT"

echo
echo "== 2/2 — Feed e quota =="
FEED_OUT="$(env "${FEED_ENV[@]}" "$FEED_SCRIPT" 2>&1)" || true
printf '%s\n' "$FEED_OUT"

echo
echo "== Riepilogo: cosa fare adesso =="
echo "job=news-refresh location=$LOCATION uri=$APP_URL/api/news/refresh"

if printf '%s' "$JOB_OUT" | grep -q "gcloud: ASSENTE"; then
  echo "0. gcloud non è disponibile in questo ambiente: i controlli su job, secret e chiave sono saltati."
fi

if printf '%s' "$JOB_OUT" | grep -q "job: NON esiste"; then
  echo "1. il job non esiste: crealo con"
  echo "   PROJECT_ID=$PROJECT_ID LOCATION=$LOCATION APP_URL=$APP_URL ./scripts/create_cloud_scheduler_news.sh"
elif printf '%s' "$JOB_OUT" | grep -q "NEWS_INGEST: 1"; then
  : # flag acceso
elif printf '%s' "$JOB_OUT" | grep -q "NEWS_INGEST:"; then
  echo "1. NEWS_INGEST non vale 1: la route risponde 404. Accendilo con"
  echo "   gcloud run services update ${SERVICE:-NOME_SERVIZIO} --region=$LOCATION --project=$PROJECT_ID --update-env-vars=NEWS_INGEST=1"
fi

if printf '%s' "$JOB_OUT" | grep -qE "NON presente in VALID_API_KEYS|VALID_API_KEYS: ASSENTE|secret: ASSENTE|senza una versione leggibile"; then
  echo "2. la chiave non è allineata al servizio: aggiorna il secret news-api-key o aggiungi la sua chiave a VALID_API_KEYS, poi rilancia questo comando."
elif printf '%s' "$JOB_OUT" | grep -q "chiave del secret: ACCETTATA"; then
  echo "2. chiave allineata a VALID_API_KEYS."
fi

if printf '%s' "$JOB_OUT" | grep -q "DIVERGE dalla definizione"; then
  echo "3. il job diverge dalla definizione: allinealo con scripts/create_cloud_scheduler_news.sh."
fi

if ! printf '%s' "$JOB_OUT" | grep -q "job: NON esiste" \
  && ! printf '%s' "$JOB_OUT" | grep -q "DIVERGE" \
  && ! printf '%s' "$JOB_OUT" | grep -qE "NON presente in VALID_API_KEYS|VALID_API_KEYS: ASSENTE|secret: ASSENTE" \
  && printf '%s' "$JOB_OUT" | grep -q "NEWS_INGEST: 1"; then
  echo "4. job, flag e chiave risultano a posto: se il feed è vuoto, l'ultimo giro non ha trovato notizie nella finestra di 72 ore o non ha un archivio durevole (Firestore)."
fi

if printf '%s' "$FEED_OUT" | grep -qE "feed: (vuoto|0/)"; then
  echo "5. il feed servito è vuoto: guarda la sezione 2/2 per quota e heartbeat."
fi
