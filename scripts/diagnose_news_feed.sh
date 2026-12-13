#!/usr/bin/env bash
# Diagnostica del feed notizie, in sola lettura.
#
# Risponde a quattro domande:
# 1. il giro notizie è partito e quando? Con `APP_URL` l'ora dell'ultimo giro
#    arriva da `GET /api/news/status` (archivio condiviso, uguale per tutte le
#    istanze); il file `artifacts/news/heartbeat.json` resta come dettaglio
#    locale, perché su Cloud Run vive sul disco di una sola istanza.
# 2. che cosa ha portato l'ultimo giro? (articoli, nuovi, confermati, classificati)
# 3. quante notizie per ticker ci sono nel feed, e quanto è fresca la più recente?
# 4. quanta quota oraria dell'AI ha consumato il job? (NEWS_LLM_MAX_CALLS_PER_HOUR)
#
# Non legge le fonti e non scrive nulla. La domanda 3 richiede `APP_URL`
# (facoltativo). La quota oraria arriva dallo stesso
# `GET /api/news/status` quando `APP_URL` c'è: quello è lo store condiviso, uguale
# per tutte le istanze. Senza `APP_URL` si legge il registro locale
# (`artifacts/ai_llm_budget.json`), che conta solo questa istanza, e lo dice.
#
# Uso:
#   ./scripts/diagnose_news_feed.sh
#   APP_URL=https://servizio.run.app ./scripts/diagnose_news_feed.sh
#   CADENCE_MIN=5  # cadenza attesa del job, default 5 minuti
#   NEWS_LLM_MAX_CALLS_PER_HOUR=12  # tetto orario, solo per la lettura locale
#
# Esce 0 anche quando qualcosa è rotto: l'output è il risultato.

set -uo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HEARTBEAT="${HEARTBEAT:-$ROOT_DIR/artifacts/news/heartbeat.json}"
BUDGET_FILE="${BUDGET_FILE:-$ROOT_DIR/artifacts/ai_llm_budget.json}"
JOB_BUDGET_KEY="news-refresh-job"
HOURLY_LIMIT="${NEWS_LLM_MAX_CALLS_PER_HOUR:-12}"
CADENCE_MIN="${CADENCE_MIN:-5}"
APP_URL="${APP_URL:-}"
PROBE_TIMEOUT="${PROBE_TIMEOUT:-30}"

# Una lettura sola di `/api/news/status`: serve all'ora dell'ultimo giro e alla
# quota oraria. Lo stato è in cache per pochi secondi lato server.
STATUS_JSON=""
if [ -n "$APP_URL" ]; then
  STATUS_JSON="$(curl -sS --max-time "$PROBE_TIMEOUT" "$APP_URL/api/news/status" 2>/dev/null || true)"
fi

echo "== Giro notizie =="
if [ -z "$APP_URL" ]; then
  echo "servizio: non interrogato (imposta APP_URL per l'ora dell'ultimo giro)"
elif [ -z "$STATUS_JSON" ]; then
  echo "servizio: nessuna risposta da $APP_URL/api/news/status"
else
  printf '%s' "$STATUS_JSON" | node -e '
    let raw = "";
    process.stdin.on("data", (chunk) => { raw += chunk; });
    process.stdin.on("end", () => {
      const cadence = Number(process.argv[1]) || 5;
      let body = null;
      try {
        body = JSON.parse(raw);
      } catch {
        body = null;
      }
      if (!body) {
        console.log("ultimo giro (servizio): risposta non JSON");
        return;
      }
      const run = body.lastRun && typeof body.lastRun === "object" ? body.lastRun : null;
      if (!run || typeof run.atMs !== "number") {
        console.log("ultimo giro (servizio): nessun giro registrato in archivio");
        return;
      }
      const ageMs = typeof run.ageMs === "number" ? run.ageMs : Math.max(0, Date.now() - run.atMs);
      const mins = Math.round(ageMs / 60000);
      const where = run.source === "store" ? "archivio condiviso" : "heartbeat della istanza";
      console.log("ultimo giro (servizio): " + new Date(run.atMs).toISOString() + " (" + mins + " min fa, " + where + ")");
      const staleMs = typeof run.staleMs === "number" ? run.staleMs : cadence * 3 * 60000;
      if (ageMs > staleMs) {
        console.log("  ATTENZIONE: giri del servizio FERMI da " + mins + " min (soglia " + Math.round(staleMs / 60000) + " min)");
      }
    });
  ' "$CADENCE_MIN"
fi

echo "heartbeat locale (file di questa istanza):"
if [ ! -f "$HEARTBEAT" ]; then
  echo "heartbeat: ASSENTE ($HEARTBEAT)"
  echo "  il giro non è mai partito: servono NEWS_INGEST=1 sul servizio e il job"
  echo "  (scripts/create_cloud_scheduler_news.sh), poi una chiamata a POST /api/news/refresh."
else
  node -e '
    const fs = require("node:fs");
    const [file, cadenceRaw] = process.argv.slice(1);
    const cadence = Number(cadenceRaw) || 5;
    let beat = null;
    try {
      beat = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (err) {
      console.log("heartbeat: ILLEGGIBILE (" + err.message + ")");
      process.exit(0);
    }
    const now = Date.now();
    const runAt = typeof beat.runAtMs === "number" ? beat.runAtMs : 0;
    const ageMin = runAt > 0 ? Math.round((now - runAt) / 60000) : null;
    console.log("ultimo giro: " + (beat.runAt || "n/d") + " (stato " + (beat.status || "n/d") + ")");
    console.log("  ticker: " + (beat.tickers ?? "n/d") +
      " | articoli: " + (beat.fetched ?? "n/d") +
      " | nuovi: " + (beat.newItems ?? "n/d") +
      " | confermati: " + (beat.confirmed ?? "n/d") +
      " | classificati AI: " + (beat.classified ?? "n/d") +
      " | chiamate AI: " + (beat.llmCalls ?? "n/d") +
      " | falliti: " + (beat.failed ?? "n/d"));
    if (ageMin === null) {
      console.log("  età: n/d (heartbeat senza runAtMs)");
    } else if (ageMin > cadence * 3) {
      console.log("  ATTENZIONE: heartbeat FERMO da " + ageMin + " min (oltre " + cadence * 3 +
        " minuti: tre giri saltati a cadenza " + cadence + " min)");
    } else {
      console.log("  età: " + ageMin + " min (cadenza " + cadence + " min)");
    }
    const lastNewsAt = typeof beat.lastNewsAtMs === "number" ? beat.lastNewsAtMs : null;
    if (lastNewsAt === null) {
      console.log("ultima notizia: nessuna in archivio");
    } else {
      const newsAgeMin = Math.max(0, Math.round((now - lastNewsAt) / 60000));
      const label = newsAgeMin <= 15 ? "flash" : newsAgeMin <= 120 ? "fresca" : newsAgeMin <= 1440 ? "di oggi" : "VECCHIA";
      console.log("ultima notizia: " + new Date(lastNewsAt).toISOString() + " (" + newsAgeMin + " min, " + label + ")");
      if (newsAgeMin > 72 * 60) {
        console.log("  ATTENZIONE: nessuna notizia entro 72 ore: il feed legge le fonti ma non trova nulla per la watchlist");
      }
    }
    const errors = Array.isArray(beat.errors) ? beat.errors : [];
    for (const error of errors.slice(0, 8)) console.log("  errore: " + error);
  ' "$HEARTBEAT" "$CADENCE_MIN"
fi

# Stampa la quota: usata/tetto, restanti e quando si libera un posto.
print_hourly() {
  node -e '
    const [raw, limitRaw, source] = process.argv.slice(1);
    const limit = Number(limitRaw) || 12;
    let usage = null;
    try {
      usage = JSON.parse(raw);
      if (usage === null || typeof usage !== "object") usage = null;
    } catch {
      usage = null;
    }
    if (!usage) {
      console.log("quota oraria: non disponibile (" + source + ")");
      process.exit(0);
    }
    const used = Number(usage.used);
    const cap = Number(usage.limit) || limit;
    const remaining = Number.isFinite(Number(usage.remaining)) ? Number(usage.remaining) : Math.max(0, cap - used);
    const resets = typeof usage.resetsAtMs === "number" && Number.isFinite(usage.resetsAtMs)
      ? new Date(usage.resetsAtMs).toISOString().slice(11, 16) + " UTC"
      : null;
    const where = usage.source === "shared" ? "store condiviso, tutte le istanze" : source;
    console.log("quota oraria: " + (Number.isFinite(used) ? used : "n/d") + "/" + cap +
      " chiamate AI (" + (Number.isFinite(used) ? remaining : "n/d") + " restanti)" +
      (resets ? " | si libera un posto alle " + resets : "") +
      " | fonte: " + where);
    if (Number.isFinite(used) && Number.isFinite(remaining)) {
      if (remaining <= 0) {
        console.log("  ATTENZIONE: quota CHIUSA. Le notizie restano con etichetta deterministica fino al rientro.");
      } else if (remaining <= Math.max(1, Math.floor(cap / 4))) {
        console.log("  ATTENZIONE: quota quasi chiusa (" + remaining + " di " + cap + "): alza NEWS_LLM_MAX_CALLS_PER_HOUR o attendi il rientro.");
      }
    }
  ' "$1" "$HOURLY_LIMIT" "$2"
}

echo
echo "== Quota oraria dell'AI =="
if [ -z "$APP_URL" ]; then
  if [ ! -f "$BUDGET_FILE" ]; then
    echo "quota oraria: n/d (nessun registro locale in $BUDGET_FILE: imposta APP_URL per la quota condivisa)"
  else
    LOCAL_CALLS="$(node -e '
      const fs = require("node:fs");
      const [file, key] = process.argv.slice(1);
      try {
        const state = JSON.parse(fs.readFileSync(file, "utf8"));
        const calls = state && state.users && Array.isArray(state.users[key]) ? state.users[key] : [];
        const now = Date.now();
        const windowMs = typeof state.windowMs === "number" && state.windowMs > 0 ? state.windowMs : 3600000;
        const kept = calls.filter((ts) => typeof ts === "number" && ts > now - windowMs && ts <= now).sort((a, b) => a - b);
        console.log(JSON.stringify({ used: kept.length, resetsAtMs: kept.length > 0 ? kept[0] + windowMs : null }));
      } catch {
        console.log("null");
      }
    ' "$BUDGET_FILE" "$JOB_BUDGET_KEY")"
    print_hourly "$LOCAL_CALLS" "registro locale, solo questa istanza"
  fi
else
  STATUS="$STATUS_JSON"
  if [ -z "$STATUS" ]; then
    echo "quota oraria: nessuna risposta da $APP_URL/api/news/status"
  else
    HOURLY="$(printf '%s' "$STATUS" | node -e '
      let raw = "";
      process.stdin.on("data", (chunk) => { raw += chunk; });
      process.stdin.on("end", () => {
        try {
          const body = JSON.parse(raw);
          console.log(JSON.stringify(body && body.hourly ? body.hourly : null));
        } catch {
          console.log("null");
        }
      });
    ')"
    print_hourly "$HOURLY" "$APP_URL/api/news/status"
  fi
fi

echo
echo "== Feed servito dall'app =="
if [ -z "$APP_URL" ]; then
  echo "feed: non interrogato (imposta APP_URL per leggere /api/news/feed)"
else
  body="$(curl -sS --max-time "$PROBE_TIMEOUT" "$APP_URL/api/news/feed" 2>/dev/null || true)"
  if [ -z "$body" ]; then
    echo "feed: nessuna risposta da $APP_URL/api/news/feed"
  else
    printf '%s' "$body" | node -e '
      let raw = "";
      process.stdin.on("data", (chunk) => { raw += chunk; });
      process.stdin.on("end", () => {
        let feed = null;
        try {
          feed = JSON.parse(raw);
        } catch {
          console.log("feed: risposta non JSON");
          return;
        }
        const tickers = Array.isArray(feed?.tickers) ? feed.tickers : [];
        if (tickers.length === 0) {
          console.log("feed: vuoto (nessun ticker in archivio)");
          return;
        }
        let withNews = 0;
        for (const view of tickers) {
          const items = Array.isArray(view.items) ? view.items : [];
          if (items.length === 0) continue;
          withNews += 1;
          const newest = items[0];
          console.log(
            "  " + view.ticker + ": " + items.length + " notizie" +
            " (bullish " + (view.counts?.bullish ?? 0) +
            ", bearish " + (view.counts?.bearish ?? 0) +
            ", neutral " + (view.counts?.neutral ?? 0) + ")" +
            " | più recente: " + (newest.ageMinutes ?? "n/d") + " min fa" +
            " | confermate: " + (view.confirmationCounts?.confirmed ?? 0)
          );
        }
        console.log("feed: " + withNews + "/" + tickers.length + " ticker con almeno una notizia");
      });
    '
  fi
fi
