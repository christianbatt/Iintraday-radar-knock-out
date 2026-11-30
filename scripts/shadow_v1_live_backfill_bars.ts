/**
 * SHADOW V1-LIVE — allineamento di `bars.json` alle righe registrate e misura
 * della rigiocabilità.
 *
 * Il problema: `bars.json` si fermava al 25/11 mentre i registri arrivano al
 * 27/11, quindi 47 righe su 83 non erano rigiocabili (nessuna barra copriva la
 * loro sessione). Lo script scarica dalle stesse fonti del collector (Yahoo
 * Finance 5m) le barre mancanti per i ticker delle righe registrate, le fonde
 * nell'archivio con le funzioni del collector (nessun formato parallelo) e poi
 * misura, riga per riga, se il motore deterministico `evaluateShadowV1Live`
 * riproduce l'esito registrato.
 *
 * Nessun dato inventato:
 * - solo barre reali 5m chiuse, validate da `mergeBarsList` del collector;
 * - le righe non coperte restano dichiarate come non rigiocabili, con il motivo;
 * - nessuna riga viene riscritta o corretta: i registri sono in sola lettura.
 *
 * Riproducibile: l'archivio risultante dipende solo dalle risposte del feed; il
 * report ha un timestamp di misura e la definizione esplicita di "rigiocabile".
 *
 * Uso:
 *   npx tsx scripts/shadow_v1_live_backfill_bars.ts
 *   npx tsx scripts/shadow_v1_live_backfill_bars.ts --fetch=0   # solo misura
 *   npx tsx scripts/shadow_v1_live_backfill_bars.ts --to=2026-11-28
 */

import fs from 'node:fs';
import path from 'node:path';

import {
  barsForShadowV1Live,
  checkShadowV1LiveBarCoverage,
  fetchYahooMissingBarsForShadowV1Live,
  loadShadowV1LiveBarsFromDisk,
  recordBarsForShadowV1Live,
  saveShadowV1LiveBarsToDisk,
  SHADOW_V1_LIVE_BARS_PATH,
} from '../src/server/shadowV1LiveCollector';
import {
  evaluateShadowV1Live,
  type ShadowV1LiveBar,
} from '../src/knowledge/shadowV1Live';

const REGISTRIES = [
  { name: 'signals', file: 'artifacts/shadow_v1_live/signals.jsonl' },
  { name: 'near_miss', file: 'artifacts/shadow_v1_live/near_miss.jsonl' },
  { name: 'rejected', file: 'artifacts/shadow_v1_live/rejected.jsonl' },
] as const;

const REPORT_PATH = 'artifacts/audit/signals-replayability-2026-11-30.json';
const DEFAULT_BARS_PATH = path.join(process.cwd(), SHADOW_V1_LIVE_BARS_PATH);
const FETCH_DELAY_MS = 250;
const R_TOLERANCE = 0.05;

type Market = 'EU' | 'US';

interface RegistryRow {
  source: string;
  id: string;
  ticker: string;
  market: Market;
  direction: 'LONG' | 'SHORT';
  decidedAtMs: number;
  sessionCloseMs: number;
  status: string;
  r: number | null;
  entry: number;
  stop: number;
  target: number;
}

interface RowResult {
  file: string;
  id: string;
  ticker: string;
  sessionDate: string;
  status: string;
  replayStatus: string;
  replayR: number | null;
  coverage: string;
  replayable: boolean;
  /** Registro ancora non terminale ma il motore lo risolve (registro stantio, non dato mancante). */
  registryStale: boolean;
  reason: string | null;
}

interface Report {
  version: number;
  generatedAt: string;
  definition: string;
  fetch: { enabled: boolean; askedTickers: number; fetchedBars: number; failedTickers: string[] };
  bars: { entries: number; firstMs: number | null; lastMs: number | null };
  perFile: Record<
    string,
    {
      rows: number;
      replayable: number;
      registryStale: number;
      reasons: Record<string, number>;
    }
  >;
  total: { rows: number; replayable: number };
  rows: RowResult[];
}

function argValue(name: string): string | null {
  const prefix = `--${name}=`;
  const hit = process.argv.find((arg) => arg.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : null;
}

function readJsonl(file: string): Array<Record<string, unknown>> {
  if (!fs.existsSync(file)) return [];
  const out: Array<Record<string, unknown>> = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const text = line.trim();
    if (!text) continue;
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        out.push(parsed as Record<string, unknown>);
      }
    } catch {
      // Riga corrotta: la saltiamo senza inventare nulla.
    }
  }
  return out;
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

/** Normalizza le due forme dei registri (signals vs near-miss/rejected). */
function toRow(source: string, raw: Record<string, unknown>): RegistryRow | null {
  const ticker = str(raw.ticker);
  const market = raw.market === 'EU' || raw.market === 'US' ? (raw.market as Market) : null;
  const direction = raw.direction === 'LONG' || raw.direction === 'SHORT' ? raw.direction : null;
  const decidedAtMs = num(raw.decidedAtMs);
  const sessionCloseMs = num(raw.sessionCloseMs);
  const status = str(raw.status);
  if (!ticker || !market || !direction || decidedAtMs === null || sessionCloseMs === null || !status) {
    return null;
  }
  const entry = num(raw.entry) ?? num(raw.entryLevel);
  const stop = num(raw.stop) ?? num(raw.stopLossLevel);
  const target = num(raw.target) ?? num(raw.target1Level);
  if (entry === null || stop === null || target === null) return null;
  const id = str(raw.id) ?? str(raw.key) ?? `${market}|${ticker}|${status}`;
  return {
    source,
    id,
    ticker,
    market,
    direction,
    decidedAtMs,
    sessionCloseMs,
    status,
    r: num(raw.r),
    entry,
    stop,
    target,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function barsWindowSummary(): { entries: number; firstMs: number | null; lastMs: number | null } {
  const raw = readBarsFile();
  const entries = raw?.entries ?? [];
  let firstMs: number | null = null;
  let lastMs: number | null = null;
  for (const entry of entries) {
    for (const bar of entry.bars ?? []) {
      const t = num((bar as { t?: unknown }).t);
      if (t === null) continue;
      firstMs = firstMs === null ? t : Math.min(firstMs, t);
      lastMs = lastMs === null ? t : Math.max(lastMs, t);
    }
  }
  return { entries: entries.length, firstMs, lastMs };
}

function readBarsFile(): { entries?: Array<{ ticker: string; market: Market; bars: ShadowV1LiveBar[] }> } | null {
  try {
    const text = fs.readFileSync(DEFAULT_BARS_PATH, 'utf8');
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object') return null;
    return parsed as { entries?: Array<{ ticker: string; market: Market; bars: ShadowV1LiveBar[] }> };
  } catch {
    return null;
  }
}

const TERMINAL_STATUSES = new Set(['TARGET', 'STOP', 'EXPIRED', 'NOT_FILLED']);

/**
 * Misura la rigiocabilità di una riga con il motore reale.
 *
 * `allowExchangeGaps` e' acceso solo per i ticker il cui backfill Yahoo copre
 * l'intera finestra ed e' autorevole: in quel caso i buchi sono candele 5m a
 * volume zero che l'exchange non pubblica (titoli illiquidi, aste), non dati
 * mancanti — la stessa tolleranza che il collector usa sui record reali.
 */
function measureRow(row: RegistryRow, allowExchangeGaps: boolean): RowResult {
  const bars = barsForShadowV1Live(row.ticker, row.market);
  const nowMs = Math.max(Date.now(), row.sessionCloseMs + 1);
  const sessionDate = new Date(row.decidedAtMs).toISOString().slice(0, 10);
  const hasSessionContextBar = bars.some(
    (bar) => new Date(bar.t).toISOString().slice(0, 10) === sessionDate
  );
  const coverage = checkShadowV1LiveBarCoverage({
    bars,
    decidedAtMs: row.decidedAtMs,
    sessionCloseMs: row.sessionCloseMs,
    nowMs,
    ...(allowExchangeGaps
      ? {
          allowExchangeGaps: true,
          authoritativeSession: nowMs > row.sessionCloseMs,
          hasSessionContextBar,
        }
      : {}),
  });

  let replayStatus = 'NOT_EVALUATED';
  let replayR: number | null = null;
  let reason: string | null = null;
  let registryStale = false;

  if (!coverage.ok) {
    reason = `coverage:${coverage.reason}`;
  } else {
    const res = evaluateShadowV1Live({
      setup: {
        candidate: { ticker: row.ticker },
        decision: 'TRADE',
        direction: row.direction,
        triggerLevel: row.entry,
        entryLevel: row.entry,
        stopLossLevel: row.stop,
        target1Level: row.target,
      },
      decidedAtMs: row.decidedAtMs,
      sessionCloseMs: row.sessionCloseMs,
      nowMs,
      bars,
      seenKeys: [],
    });
    replayStatus = res.status;
    replayR = res.r;
    if (!TERMINAL_STATUSES.has(row.status)) {
      // Il registro e' rimasto aperto (PENDING_FILL/OPEN): la riga e' rigiocabile
      // perche' i dati ci sono; se il motore la risolve, il registro e' stantio.
      registryStale = TERMINAL_STATUSES.has(res.status);
    } else if (res.status !== row.status) {
      reason = `status:${row.status}->${res.status}`;
    } else if (row.r !== null && res.r !== null && Math.abs(row.r - res.r) > R_TOLERANCE) {
      reason = `r:${row.r.toFixed(3)}->${res.r.toFixed(3)}`;
    }
  }

  return {
    file: row.source,
    id: row.id,
    ticker: row.ticker,
    sessionDate,
    status: row.status,
    replayStatus,
    replayR,
    coverage: coverage.ok ? 'ok' : coverage.reason,
    replayable: reason === null,
    registryStale,
    reason,
  };
}

async function main(): Promise<number> {
  const fetchEnabled = argValue('fetch') !== '0';
  const nowMs = Date.now();

  const rowsByFile: Record<string, RegistryRow[]> = {};
  const all: RegistryRow[] = [];
  for (const registry of REGISTRIES) {
    const rows = readJsonl(registry.file)
      .map((raw) => toRow(registry.name, raw))
      .filter((row): row is RegistryRow => row !== null);
    rowsByFile[registry.name] = rows;
    all.push(...rows);
  }

  // Finestra necessaria per ticker: dalla prima decisione alla chiusura dell'ultima sessione.
  const needed = new Map<string, { ticker: string; market: Market; fromMs: number; toMs: number }>();
  for (const row of all) {
    const key = `${row.ticker}|${row.market}`;
    const prev = needed.get(key);
    if (!prev) {
      needed.set(key, {
        ticker: row.ticker,
        market: row.market,
        fromMs: row.decidedAtMs,
        toMs: row.sessionCloseMs,
      });
    } else {
      prev.fromMs = Math.min(prev.fromMs, row.decidedAtMs);
      prev.toMs = Math.max(prev.toMs, row.sessionCloseMs);
    }
  }

  const fetched: string[] = [];
  const authoritative = new Set<string>();
  let fetchedBars = 0;
  const env = { ...process.env, SHADOW_V1_LIVE_COLLECT: '1' };
  const keyOf = (ticker: string, market: Market) => `${ticker}|${market}`;

  loadShadowV1LiveBarsFromDisk(DEFAULT_BARS_PATH, nowMs);

  if (fetchEnabled) {
    for (const need of [...needed.values()].sort((a, b) => a.ticker.localeCompare(b.ticker))) {
      const result = await fetchYahooMissingBarsForShadowV1Live(
        need.ticker,
        need.market,
        need.fromMs - 60 * 60 * 1000,
        need.toMs + 60 * 60 * 1000,
        nowMs
      );
      if (!result || result.bars.length === 0) {
        fetched.push(`${need.ticker}|${need.market}`);
        await sleep(FETCH_DELAY_MS);
        continue;
      }
      recordBarsForShadowV1Live(need.ticker, need.market, result.bars, nowMs, env);
      if (result.authoritative) authoritative.add(keyOf(need.ticker, need.market));
      fetchedBars += result.bars.length;
      await sleep(FETCH_DELAY_MS);
    }
    saveShadowV1LiveBarsToDisk(DEFAULT_BARS_PATH);
  }

  const results: RowResult[] = [];
  for (const registry of REGISTRIES) {
    for (const row of rowsByFile[registry.name] ?? []) {
      results.push(measureRow(row, authoritative.has(keyOf(row.ticker, row.market))));
    }
  }

  const perFile: Report['perFile'] = {};
  for (const registry of REGISTRIES) {
    const rows = results.filter((result) => result.file === registry.name);
    const reasons: Record<string, number> = {};
    for (const row of rows) {
      if (row.replayable) continue;
      const key = row.reason ?? 'unknown';
      reasons[key] = (reasons[key] ?? 0) + 1;
    }
    perFile[registry.name] = {
      rows: rows.length,
      replayable: rows.filter((row) => row.replayable).length,
      registryStale: rows.filter((row) => row.registryStale).length,
      reasons,
    };
  }

  const report: Report = {
    version: 1,
    generatedAt: new Date(nowMs).toISOString(),
    definition:
      'Riga rigiocabile: il motore evaluateShadowV1Live, alimentato con bars.json, puo\' valutarla sulla finestra decisione-chiusura sessione. Per un esito registrato terminale la copertura deve essere completa e lo stato riprodotto (|ΔR| <= 0.05); per una riga registrata ancora aperta basta la copertura, e un esito terminale prodotto dal motore viene dichiarato come registro stantio (registryStale), non come dato mancante. I buchi di candele a volume zero sono ammessi solo per i ticker con backfill Yahoo autorevole sull\'intera finestra. Nessuna riga viene corretta.',
    fetch: {
      enabled: fetchEnabled,
      askedTickers: needed.size,
      fetchedBars,
      failedTickers: fetched,
    },
    bars: barsWindowSummary(),
    perFile,
    total: {
      rows: results.length,
      replayable: results.filter((row) => row.replayable).length,
    },
    rows: results,
  };

  fs.mkdirSync(path.dirname(REPORT_PATH), { recursive: true });
  fs.writeFileSync(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  for (const registry of REGISTRIES) {
    const entry = perFile[registry.name];
    console.log(
      `${registry.name}: ${entry.replayable}/${entry.rows} rigiocabili, ` +
        `${entry.registryStale} con registro stantio` +
        (Object.keys(entry.reasons).length ? ` — motivi: ${JSON.stringify(entry.reasons)}` : '')
    );
  }
  console.log(
    `totale: ${report.total.replayable}/${report.total.rows}; barre ${report.bars.entries} ticker, ` +
      `da ${report.bars.firstMs ? new Date(report.bars.firstMs).toISOString() : '-'} ` +
      `a ${report.bars.lastMs ? new Date(report.bars.lastMs).toISOString() : '-'}`
  );
  if (report.fetch.failedTickers.length > 0) {
    console.log(`ticker senza barre dal feed: ${report.fetch.failedTickers.join(', ')}`);
  }
  console.log(`report: ${REPORT_PATH}`);
  return report.total.replayable === report.total.rows ? 0 : 1;
}

void main().then((code) => {
  process.exitCode = code;
});
