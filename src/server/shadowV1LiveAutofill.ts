/**
 * Raccolta barre SHADOW V1-LIVE su richiesta (PR autofill, passo 1).
 *
 * Oggi le barre entrano solo mentre il server è acceso e riceve scansioni:
 * quando il processo è giù (o Cloud Run scala a zero) l'archivio resta fermo e
 * nessuno recupera il buco. Questo modulo espone un endpoint one-shot che uno
 * scheduler esterno chiama: riempie le barre mancanti con il backfill Yahoo già
 * usato dal collector, le scrive con un solo flush e lascia un heartbeat.
 *
 * Regole:
 * - flag `SHADOW_V1_LIVE_AUTOFILL=1`, spento di default: a flag spento la route
 *   non viene registrata, non si legge e non si scrive nulla.
 * - un solo giro alla volta: la chiamata concorrente riceve 409.
 * - solo mercati nella finestra utile (`getActiveMarketsAt`): fuori sessione il
 *   giro risponde `closed` senza chiamare Yahoo.
 * - un ticker la cui ultima barra copre già l'ultima candela chiusa viene
 *   saltato (`skippedFresh`), così un tick ripetuto non consuma quota.
 * - le barre raccolte vanno nell'archivio durevole (Firestore, un documento per
 *   ticker) oltre che su `bars.json`: su Cloud Run il disco è effimero e il
 *   processo scala a zero, quindi un tick di un'istanza deve essere leggibile
 *   dal resolver di un'altra e sopravvivere ai riavvii. Il giro idrata prima di
 *   decidere la freschezza e scrive dopo l'unico flush, solo i ticker raccolti.
 * - non lancia mai: gli errori finiscono nel risultato e nell'heartbeat.
 */

import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_TRADE_REPUBLIC_UNDERLYINGS } from '../data/defaultUnderlyings';
import type { ShadowV1LiveBar } from '../knowledge/shadowV1Live';
import { loadRejectedRecords, SHADOW_V1_REJECTED_PATH } from './shadowV1LiveRejected';
import { loadNearMissRecords, SHADOW_V1_NEAR_MISS_PATH } from './shadowV1LiveNearMiss';
import { loadRecords, SHADOW_V1_LIVE_SIGNALS_PATH } from './shadowV1LiveStore';
import { getActiveMarketsAt, SHADOW_MARKET_SCAN_INTERVAL_MS } from './shadowMarketScheduler';
import type { SessionMarket } from '../utils/sessionClose';
import {
  barsForShadowV1Live,
  fetchYahooMissingBarsForShadowV1Live,
  getShadowV1LiveBarsEntry,
  isShadowV1LiveCollectEnabled,
  latestShadowV1LiveBarMs,
  recordBarsForShadowV1Live,
  saveShadowV1LiveBarsToDisk,
  SHADOW_V1_LIVE_BAR_MS,
  SHADOW_V1_LIVE_BARS_PATH,
  type Market,
} from './shadowV1LiveCollector';
import {
  hydrateShadowV1LiveBarsFromFirestore,
  ShadowV1LiveBarsSyncError,
  syncShadowV1LiveBarsToFirestore,
  type ActiveBarsCacheEntry,
} from './shadowFirestoreSync';

export const SHADOW_V1_LIVE_AUTOFILL_ENV = 'SHADOW_V1_LIVE_AUTOFILL';
export const SHADOW_V1_LIVE_AUTOFILL_PATH = '/api/shadow/v1-live/collect';
export const SHADOW_V1_LIVE_AUTOFILL_HEARTBEAT_PATH =
  'artifacts/shadow_v1_live/autofill_heartbeat.json';
/** Senza barre precedenti si chiedono le ultime ore, non l'intera storia. */
export const SHADOW_V1_LIVE_AUTOFILL_LOOKBACK_MS = 6 * 60 * 60 * 1000;
/**
 * Cadenza attesa dello scheduler esterno: la stessa dello scan passivo (10 min).
 * L'heartbeat è considerato fermo dopo due giri persi (20 min).
 */
export const SHADOW_V1_LIVE_AUTOFILL_CADENCE_MS = SHADOW_MARKET_SCAN_INTERVAL_MS;

/** Flag dell'autofill: solo il valore esatto `1`. */
export function isShadowV1LiveAutofillEnabled(
  env: Record<string, string | undefined> | undefined = process.env
): boolean {
  return (env?.[SHADOW_V1_LIVE_AUTOFILL_ENV] ?? '').trim() === '1';
}

export interface AutofillTarget {
  ticker: string;
  market: Market;
}

export type AutofillFetch = (
  ticker: string,
  market: Market,
  fromMs: number,
  toMs: number,
  nowMs: number
) => Promise<{ bars: readonly ShadowV1LiveBar[] } | null>;

export interface AutofillRunResult {
  status: 'ok' | 'closed' | 'failed';
  runAtMs: number;
  markets: SessionMarket[];
  /** Ticker nel perimetro dei mercati aperti. */
  tickers: number;
  /** Ticker per cui sono arrivate barre nuove. */
  fetched: number;
  bars: number;
  skippedFresh: number;
  /** Ticker riportati in RAM dall'archivio durevole prima del giro. */
  restored: number;
  /** Documenti scritti nell'archivio durevole per i ticker raccolti. */
  persisted: number;
  failed: number;
  errors: string[];
  error: string | null;
  /**
   * Età dell'heartbeat precedente all'inizio del giro, `null` se non c'era.
   * Diagnostica: dice se i giri si stavano susseguendo, non solo che l'ultimo
   * è andato bene.
   */
  heartbeatAgeMs: number | null;
  /** Barra più recente in archivio al termine del giro, `null` se è vuoto. */
  lastBarAtMs: number | null;
}

/**
 * Pantere: watchlist completa più i ticker presenti nei registri ma fuori
 * watchlist (sono quelli che il backfill manuale copriva e la scansione no).
 */
export function defaultAutofillTargets(rootDir: string): AutofillTarget[] {
  const targets = new Map<string, AutofillTarget>();
  const add = (ticker: unknown, market: unknown) => {
    if (typeof ticker !== 'string' || ticker.length === 0) return;
    if (market !== 'EU' && market !== 'US') return;
    targets.set(`${ticker}|${market}`, { ticker, market });
  };
  for (const underlying of DEFAULT_TRADE_REPUBLIC_UNDERLYINGS) {
    add(underlying.ticker, underlying.mercato);
  }
  const registries = [
    loadRecords(path.join(rootDir, SHADOW_V1_LIVE_SIGNALS_PATH)).records,
    loadNearMissRecords(path.join(rootDir, SHADOW_V1_NEAR_MISS_PATH)),
    loadRejectedRecords(path.join(rootDir, SHADOW_V1_REJECTED_PATH)),
  ];
  for (const rows of registries) {
    for (const row of rows) add(row.ticker, row.market);
  }
  return [...targets.values()].sort((a, b) =>
    `${a.ticker}|${a.market}`.localeCompare(`${b.ticker}|${b.market}`)
  );
}

function heartbeatPath(rootDir: string): string {
  return path.join(rootDir, SHADOW_V1_LIVE_AUTOFILL_HEARTBEAT_PATH);
}

function writeHeartbeat(rootDir: string, result: AutofillRunResult): void {
  try {
    const target = heartbeatPath(rootDir);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmp = `${target}.tmp`;
    fs.writeFileSync(
      tmp,
      `${JSON.stringify(
        {
          version: 1,
          runAtMs: result.runAtMs,
          runAt: new Date(result.runAtMs).toISOString(),
          status: result.status,
          markets: result.markets,
          tickers: result.tickers,
          fetched: result.fetched,
          bars: result.bars,
          skippedFresh: result.skippedFresh,
          restored: result.restored,
          persisted: result.persisted,
          failed: result.failed,
          errors: result.errors,
          error: result.error,
          heartbeatAgeMs: result.heartbeatAgeMs,
          lastBarAtMs: result.lastBarAtMs,
        },
        null,
        2
      )}\n`,
      'utf8'
    );
    fs.renameSync(tmp, target);
  } catch {
    // L'heartbeat è diagnostica: se non si scrive, il giro resta valido.
  }
}

export function loadShadowV1LiveAutofillHeartbeat(
  rootDir: string
): { runAtMs: number; status: string } | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(heartbeatPath(rootDir), 'utf8'));
    const record = parsed as { runAtMs?: unknown; status?: unknown };
    if (typeof record.runAtMs !== 'number' || !Number.isFinite(record.runAtMs)) return null;
    return { runAtMs: record.runAtMs, status: String(record.status ?? '') };
  } catch {
    return null;
  }
}

/**
 * Un giro one-shot: riempie le barre mancanti dei mercati aperti, un solo
 * flush, heartbeat sempre aggiornato.
 */
export async function runShadowV1LiveAutofill(input: {
  rootDir: string;
  nowMs: number;
  env?: Record<string, string | undefined>;
  targets?: readonly AutofillTarget[];
  fetchBars?: AutofillFetch;
  saveBars?: (barsPath: string) => void;
  /** Idratazione dell'archivio durevole (default: Firestore). */
  hydrateBars?: (nowMs: number) => Promise<number>;
  /** Scrittura dell'archivio durevole (default: Firestore). */
  persistBars?: (entries: readonly ActiveBarsCacheEntry[]) => Promise<number>;
}): Promise<AutofillRunResult> {
  const markets = getActiveMarketsAt(input.nowMs);
  const result: AutofillRunResult = {
    status: markets.length === 0 ? 'closed' : 'ok',
    runAtMs: input.nowMs,
    markets,
    tickers: 0,
    fetched: 0,
    bars: 0,
    skippedFresh: 0,
    restored: 0,
    persisted: 0,
    failed: 0,
    errors: [],
    error: null,
    heartbeatAgeMs: null,
    lastBarAtMs: null,
  };

  const previousHeartbeat = loadShadowV1LiveAutofillHeartbeat(input.rootDir);
  if (previousHeartbeat) {
    result.heartbeatAgeMs = Math.max(0, input.nowMs - previousHeartbeat.runAtMs);
  }

  if (markets.length === 0) {
    result.lastBarAtMs = latestShadowV1LiveBarMs();
    writeHeartbeat(input.rootDir, result);
    return result;
  }

  const env = input.env ?? process.env;
  // Con il collector spento nessuna barra può essere memorizzata: meglio dirlo
  // che rispondere "ok" avendo scartato tutto.
  if (!isShadowV1LiveCollectEnabled(env)) {
    result.status = 'failed';
    result.error = 'SHADOW_V1_LIVE_COLLECT disabilitato: nessuna barra può essere registrata';
    writeHeartbeat(input.rootDir, result);
    return result;
  }
  const fetchBars: AutofillFetch =
    input.fetchBars ??
    (async (ticker, market, fromMs, toMs, nowMs) =>
      fetchYahooMissingBarsForShadowV1Live(ticker, market, fromMs, toMs, nowMs));
  const saveBars = input.saveBars ?? saveShadowV1LiveBarsToDisk;
  const hydrateBars =
    input.hydrateBars ?? ((nowMs: number) => hydrateShadowV1LiveBarsFromFirestore(nowMs));
  const persistBars =
    input.persistBars ??
    ((entries: readonly ActiveBarsCacheEntry[]) => syncShadowV1LiveBarsToFirestore(entries));
  const activeSet = new Set<SessionMarket>(markets);
  // Barre raccolte da altre istanze: senza questa lettura il controllo di
  // freschezza ripartirebbe da zero e riscaricherebbe candele già archiviate.
  try {
    result.restored = await hydrateBars(input.nowMs);
  } catch (err) {
    result.errors.push(
      `archivio durevole (lettura): ${err instanceof Error ? err.message : String(err)}`
    );
  }
  const boundaryMs = Math.floor(input.nowMs / SHADOW_V1_LIVE_BAR_MS) * SHADOW_V1_LIVE_BAR_MS;
  const lastClosedBarMs = boundaryMs - SHADOW_V1_LIVE_BAR_MS;

  try {
    const targets = (input.targets ?? defaultAutofillTargets(input.rootDir)).filter((target) =>
      activeSet.has(target.market)
    );
    result.tickers = targets.length;
    const touched: AutofillTarget[] = [];

    for (const target of targets) {
      const lastBar = barsForShadowV1Live(target.ticker, target.market).at(-1);
      if (lastBar && lastBar.t >= lastClosedBarMs) {
        result.skippedFresh += 1;
        continue;
      }
      const fromMs =
        lastBar && lastBar.t > 0 ? lastBar.t + 1 : input.nowMs - SHADOW_V1_LIVE_AUTOFILL_LOOKBACK_MS;
      try {
        const fetched = await fetchBars(target.ticker, target.market, fromMs, input.nowMs, input.nowMs);
        if (!fetched || fetched.bars.length === 0) {
          result.failed += 1;
          continue;
        }
        recordBarsForShadowV1Live(target.ticker, target.market, fetched.bars, input.nowMs, env, {
          deferDiskSave: true,
        });
        result.fetched += 1;
        result.bars += fetched.bars.length;
        touched.push(target);
      } catch (err) {
        result.failed += 1;
        result.errors.push(
          `${target.ticker}|${target.market}: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    // Un solo flush per l'intero giro: niente scritture per ticker.
    if (result.bars > 0) {
      saveBars(path.join(input.rootDir, SHADOW_V1_LIVE_BARS_PATH));
    }

    // Archivio durevole: solo i ticker raccolti in questo giro (i freschi non
    // hanno nulla di nuovo da scrivere). Se non si scrive, il giro non è
    // durevole e va detto: è proprio ciò che mancava su Cloud Run.
    const entries = touched
      .map((target) => getShadowV1LiveBarsEntry(target.ticker, target.market))
      .filter((entry): entry is ActiveBarsCacheEntry => entry !== null);
    if (entries.length > 0) {
      try {
        result.persisted = await persistBars(entries);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        // Un fallimento reale dell'archivio deve leggersi nell'heartbeat: con
        // `persisted: 0` e nessun errore il giro sembrerebbe `ok`.
        result.persisted = err instanceof ShadowV1LiveBarsSyncError ? err.written : 0;
        result.errors.push(`archivio durevole (scrittura): ${message}`);
        result.status = 'failed';
        result.error = `archivio durevole non aggiornato: ${message}`;
      }
    }
  } catch (err) {
    result.status = 'failed';
    result.error = err instanceof Error ? err.message : String(err);
  }

  if (result.failed > 0 && result.fetched === 0) result.status = 'failed';
  result.lastBarAtMs = latestShadowV1LiveBarMs();
  writeHeartbeat(input.rootDir, result);
  return result;
}

interface MinimalRequest {
  headers?: Record<string, string | string[] | undefined>;
}

interface MinimalResponse {
  status: (code: number) => { json: (body: unknown) => void };
}

// Firma compatibile sia con express (`req, res, next`) sia con i test.
type Middleware = (...args: any[]) => void;

export interface AutofillRouteOptions {
  rootDir: string;
  env?: Record<string, string | undefined>;
  /** Middleware di autenticazione (in server.ts: `requireServerApiKey`). */
  authorize?: Middleware;
  now?: () => number;
  targets?: readonly AutofillTarget[];
  fetchBars?: AutofillFetch;
  saveBars?: (barsPath: string) => void;
  hydrateBars?: (nowMs: number) => Promise<number>;
  persistBars?: (entries: readonly ActiveBarsCacheEntry[]) => Promise<number>;
}

/**
 * Registra la route one-shot. A flag spento non registra nulla: l'endpoint non
 * esiste (404) e nessuna funzione tocca il disco.
 */
export function registerShadowV1LiveAutofillRoute(
  app: { post: (routePath: string, ...handlers: Middleware[]) => void },
  options: AutofillRouteOptions
): { enabled: boolean; runOnce: () => Promise<AutofillRunResult | null> } {
  if (!isShadowV1LiveAutofillEnabled(options.env)) {
    return { enabled: false, runOnce: async () => null };
  }
  const now = options.now ?? (() => Date.now());
  let inFlight: Promise<AutofillRunResult> | null = null;

  const handler = (_req: MinimalRequest, res: MinimalResponse) => {
    if (inFlight) {
      res.status(409).json({ status: 'busy', message: 'Raccolta già in corso' });
      return;
    }
    const run = runShadowV1LiveAutofill({
      rootDir: options.rootDir,
      nowMs: now(),
      env: options.env,
      ...(options.targets ? { targets: options.targets } : {}),
      ...(options.fetchBars ? { fetchBars: options.fetchBars } : {}),
      ...(options.saveBars ? { saveBars: options.saveBars } : {}),
      ...(options.hydrateBars ? { hydrateBars: options.hydrateBars } : {}),
      ...(options.persistBars ? { persistBars: options.persistBars } : {}),
    });
    inFlight = run;
    void run
      .then((result) => {
        res.status(result.status === 'failed' ? 500 : 200).json(result);
      })
      .catch((err: unknown) => {
        res.status(500).json({
          status: 'failed',
          error: err instanceof Error ? err.message : String(err),
        });
      })
      .finally(() => {
        inFlight = null;
      });
  };

  app.post(
    SHADOW_V1_LIVE_AUTOFILL_PATH,
    ...(options.authorize ? [options.authorize] : []),
    handler
  );
  return {
    enabled: true,
    runOnce: () =>
      runShadowV1LiveAutofill({
        rootDir: options.rootDir,
        nowMs: now(),
        env: options.env,
        ...(options.targets ? { targets: options.targets } : {}),
        ...(options.fetchBars ? { fetchBars: options.fetchBars } : {}),
        ...(options.saveBars ? { saveBars: options.saveBars } : {}),
        ...(options.hydrateBars ? { hydrateBars: options.hydrateBars } : {}),
        ...(options.persistBars ? { persistBars: options.persistBars } : {}),
      }),
  };
}
