#!/usr/bin/env bash
# Diagnostica del feed notizie, in sola lettura.
#
# Risponde a tre domande:
# 1. il giro notizie è partito e quando? (heartbeat, età rispetto alla cadenza)
# 2. che cosa ha portato l'ultimo giro? (articoli, nuovi, confermati, classificati)
# 3. quante notizie per ticker ci sono nel feed, e quanto è fresca la più recente?
#
# Non legge le fonti e non scrive nulla. La domanda 3 richiede `APP_URL`
# (facoltativo): senza, resta il solo heartbeat.
#
# Uso:
#   ./scripts/diagnose_news_feed.sh
#   APP_URL=https://servizio.run.app ./scripts/diagnose_news_feed.sh
#   CADENCE_MIN=5  # cadenza attesa del job, default 5 minuti
#
# Esce 0 anche quando qualcosa è rotto: l'output è il risultato.

set -uo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HEARTBEAT="${HEARTBEAT:-$ROOT_DIR/artifacts/news/heartbeat.json}"
CADENCE_MIN="${CADENCE_MIN:-5}"
APP_URL="${APP_URL:-}"
PROBE_TIMEOUT="${PROBE_TIMEOUT:-30}"

echo "== Giro notizie =="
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
