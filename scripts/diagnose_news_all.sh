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
SECRET_NAME="${SECRET_NAME:-news-api-key}"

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

# Passi numerati nell'ordine in cui vanno fatti: il primo che compare è la
# causa più probabile. Ogni passo consuma un numero, così l'elenco resta
# leggibile anche quando ci sono più problemi.
STEP=0
next_step() {
  STEP=$((STEP + 1))
  printf '%s. %s\n' "$STEP" "$1"
}

if printf '%s' "$JOB_OUT" | grep -q "gcloud: ASSENTE"; then
  next_step "gcloud non è disponibile in questo ambiente: i controlli su job, secret e chiave sono saltati."
fi

if printf '%s' "$JOB_OUT" | grep -q "job: NON esiste"; then
  next_step "il job non esiste: crealo con PROJECT_ID=$PROJECT_ID LOCATION=$LOCATION APP_URL=$APP_URL ./scripts/create_cloud_scheduler_news.sh"
fi

# `NEWS_INGEST: 1 (giro attivo)` è l'unico valore acceso: senza il confronto
# esatto, "12" o "10" sarebbero scambiati per un flag attivo.
if printf '%s' "$JOB_OUT" | grep -qF "NEWS_INGEST: 1 (giro attivo)"; then
  : # flag acceso, nessun passo
elif printf '%s' "$JOB_OUT" | grep -qE "NEWS_INGEST: (ASSENTE|[0-9]+ — spento)"; then
  next_step "NEWS_INGEST non vale 1: la route risponde 404. Accendilo con gcloud run services update ${SERVICE:-NOME_SERVIZIO} --region=$LOCATION --project=$PROJECT_ID --update-env-vars=NEWS_INGEST=1"
fi

if printf '%s' "$JOB_OUT" | grep -qE "NON presente in VALID_API_KEYS|VALID_API_KEYS: ASSENTE|secret: ASSENTE|senza una versione leggibile"; then
  next_step "la chiave non è allineata al servizio: aggiorna il secret news-api-key o aggiungi la sua chiave a VALID_API_KEYS, poi rilancia questo comando."
fi

if printf '%s' "$JOB_OUT" | grep -q "DIVERGE dalla definizione"; then
  next_step "il job diverge dalla definizione: allinealo con scripts/create_cloud_scheduler_news.sh."
fi

# Ultimo tentativo fallito: 0 è l'unico esito buono, `n/d` non è un esito.
LAST_CODE="$(printf '%s' "$JOB_OUT" | grep -oE 'esito: [0-9]+' | head -1 | sed 's/^esito: //')"
if [ -n "$LAST_CODE" ] && [ "$LAST_CODE" != "0" ]; then
  next_step "l'ultimo tentativo del job è fallito (codice HTTP $LAST_CODE): guarda i log del servizio su Cloud Run, poi rilancia gcloud scheduler jobs run news-refresh --location=$LOCATION --project=$PROJECT_ID"
  if [ "$LAST_CODE" = "401" ] || [ "$LAST_CODE" = "403" ]; then
    next_step "con $LAST_CODE la causa probabile è la chiave: allinea il secret $SECRET_NAME a VALID_API_KEYS."
  elif [ "$LAST_CODE" = "404" ]; then
    next_step "con 404 la causa probabile è il flag: NEWS_INGEST non vale 1 o APP_URL punta a un altro servizio."
  fi
fi

if printf '%s' "$JOB_OUT" | grep -q "chiave del secret: ACCETTATA"; then
  echo "chiave allineata a VALID_API_KEYS."
fi

if [ "$STEP" -eq 0 ]; then
  next_step "job, flag e chiave risultano a posto: se il feed è vuoto, l'ultimo giro non ha trovato notizie nella finestra di 72 ore o non ha un archivio durevole (Firestore)."
fi

if printf '%s' "$FEED_OUT" | grep -qE "feed: (vuoto|0/)"; then
  next_step "il feed servito è vuoto: guarda la sezione 2/2 per quota e heartbeat."
fi

# Ultimo giro: prima il dato del servizio (`lastRun` da /api/news/status, uguale
# per tutte le istanze). Il file locale si guarda solo quando quel dato manca,
# perché su Cloud Run vive sul disco di una sola istanza.
if printf '%s' "$FEED_OUT" | grep -q "giri del servizio FERMI da"; then
  SERVICE_STOPPED_MIN="$(printf '%s' "$FEED_OUT" | grep -oE 'giri del servizio FERMI da [0-9]+ min' | head -1 | grep -oE '[0-9]+')"
  next_step "l'ultimo giro del servizio è fermo da ${SERVICE_STOPPED_MIN:-?} min: controlla i log di Cloud Run e rilancia gcloud scheduler jobs run news-refresh --location=$LOCATION --project=$PROJECT_ID"
elif ! printf '%s' "$FEED_OUT" | grep -qE "ultimo giro \(servizio\): [0-9]{4}-" \
  && printf '%s' "$FEED_OUT" | grep -q "heartbeat FERMO da"; then
  STOPPED_MIN="$(printf '%s' "$FEED_OUT" | grep -oE 'heartbeat FERMO da [0-9]+ min' | head -1 | grep -oE '[0-9]+')"
  next_step "l'ultimo giro registrato nell'heartbeat è fermo da ${STOPPED_MIN:-?} min: se il job è ENABLED con esito 0, il file riguarda un'altra istanza; altrimenti guarda i log del servizio e rilancia gcloud scheduler jobs run news-refresh --location=$LOCATION --project=$PROJECT_ID"
fi

# Quota AI del giro: chiusa o quasi chiusa. Le notizie non si perdono, restano
# con l'etichetta deterministica fino al rientro.
if printf '%s' "$FEED_OUT" | grep -q "quota CHIUSA"; then
  next_step "la quota oraria AI del giro è chiusa: le notizie restano con l'etichetta deterministica fino al rientro. Alza NEWS_LLM_MAX_CALLS_PER_HOUR o aspetta che la finestra si liberi."
elif printf '%s' "$FEED_OUT" | grep -q "quota quasi chiusa"; then
  next_step "la quota oraria AI del giro è quasi chiusa: alza NEWS_LLM_MAX_CALLS_PER_HOUR se prevedi altri giri con classificazione AI."
fi
