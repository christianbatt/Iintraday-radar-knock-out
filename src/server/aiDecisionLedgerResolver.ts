/**
 * Risoluzione periodica del ledger delle decisioni AI dentro il server
 * (progetto §11).
 *
 * Senza questo passo le righe restano aperte finché qualcuno non lancia
 * `npm run ai:decision-ledger -- --resolve`: il report vedrebbe solo decisioni
 * non risolte. Qui la stessa risoluzione gira su un timer, sulle stesse barre
 * 5m che il server già scrive su disco.
 *
 * Regole:
 * - flag `AI_DECISION_LEDGER_RESOLVE=1`, spento di default: a flag spento non
 *   si registra nessun timer e non si tocca il disco.
 * - si risolvono il mese corrente e quello precedente: una riga scritta prima
 *   di mezzanotte UTC vive nel file del mese prima.
 * - non lancia mai: un errore di I/O torna nel risultato e resta nei log.
 */

import path from 'node:path';
import {
  appendResolutions,
  decisionLedgerPath,
  loadDecisionRecords,
  loadResolutions,
  resolutionLedgerPath,
  resolveLedger,
} from './aiDecisionLedgerStore';
import { SHADOW_V1_LIVE_BARS_PATH } from './shadowV1LiveCollector';
import { loadShadowV1LiveBarsByTicker } from './aiTradeCostBars';

export const AI_DECISION_LEDGER_RESOLVE_ENV = 'AI_DECISION_LEDGER_RESOLVE';
/** Ogni 15 minuti: le barre 5m chiuse arrivano con lo stesso ordine di grandezza. */
export const AI_DECISION_LEDGER_RESOLVE_INTERVAL_MS = 15 * 60 * 1000;

export function isAiDecisionLedgerResolveEnabled(
  env: Record<string, string | undefined> | undefined = process.env
): boolean {
  return (env?.[AI_DECISION_LEDGER_RESOLVE_ENV] ?? '').trim() === '1';
}

export interface LedgerResolveResult {
  months: string[];
  /** Eventi di risoluzione nuovi accodati. */
  events: number;
  kept: number;
  unresolved: number;
  invalid: number;
  invalidDecisions: number;
  error: string | null;
}

/** Mese corrente e precedente in UTC (`YYYY-MM`). */
export function ledgerMonthsToResolve(nowMs: number): string[] {
  const current = new Date(nowMs);
  const previous = new Date(Date.UTC(current.getUTCFullYear(), current.getUTCMonth(), 0));
  const months = [current.toISOString().slice(0, 7), previous.toISOString().slice(0, 7)];
  return [...new Set(months)];
}

/**
 * Un giro di risoluzione sui file del ledger. Idempotente: le decisioni già
 * chiuse non producono nuovi eventi.
 */
export function resolveLedgerOnDisk(input: { rootDir: string; nowMs: number }): LedgerResolveResult {
  const result: LedgerResolveResult = {
    months: ledgerMonthsToResolve(input.nowMs),
    events: 0,
    kept: 0,
    unresolved: 0,
    invalid: 0,
    invalidDecisions: 0,
    error: null,
  };
  try {
    const barsByTicker = loadShadowV1LiveBarsByTicker(
      path.join(input.rootDir, SHADOW_V1_LIVE_BARS_PATH)
    );
    const resolutionsPath = resolutionLedgerPath(input.rootDir);
    const existing = loadResolutions(resolutionsPath).rows;
    const collected: ReturnType<typeof resolveLedger>['events'] = [];
    for (const month of result.months) {
      const load = loadDecisionRecords(decisionLedgerPath(input.rootDir, month));
      result.invalidDecisions += load.invalidRows;
      if (load.rows.length === 0) continue;
      const resolved = resolveLedger({
        decisions: load.rows,
        resolutions: [...existing, ...collected],
        barsFor: (ticker) =>
          (barsByTicker.get(ticker) ?? []).map((bar) => ({
            t: bar.t,
            o: bar.o,
            h: bar.h,
            l: bar.l,
            c: bar.c,
          })),
        nowMs: input.nowMs,
      });
      result.kept += resolved.kept;
      result.unresolved += resolved.unresolved;
      result.invalid += resolved.invalid;
      collected.push(...resolved.events);
    }
    if (collected.length > 0) {
      result.events = appendResolutions(resolutionsPath, collected);
    }
  } catch (err) {
    result.error = err instanceof Error ? err.message : String(err);
  }
  return result;
}

export interface AiDecisionLedgerResolverHandle {
  /** Esegue un giro adesso (usato dai test e da un trigger manuale). */
  runOnce(): LedgerResolveResult | null;
  stop(): void;
}

/**
 * Registra il timer di risoluzione. Ritorna `null` a flag spento: nessun timer,
 * nessuna lettura. Un giro lento non si sovrappone al successivo.
 */
export function registerAiDecisionLedgerResolver(args: {
  rootDir: string;
  env?: Record<string, string | undefined>;
  intervalMs?: number;
  now?: () => number;
  timers?: {
    setInterval: (fn: () => void, ms: number) => unknown;
    clearInterval: (id: unknown) => void;
  };
  onRun?: (result: LedgerResolveResult) => void;
}): AiDecisionLedgerResolverHandle | null {
  if (!isAiDecisionLedgerResolveEnabled(args.env)) return null;
  const now = args.now ?? (() => Date.now());
  const intervalMs = args.intervalMs ?? AI_DECISION_LEDGER_RESOLVE_INTERVAL_MS;
  const timers = args.timers ?? {
    setInterval: (fn: () => void, ms: number) => {
      const id = setInterval(fn, ms);
      // Un timer di manutenzione non tiene vivo il processo.
      if (typeof (id as { unref?: () => void }).unref === 'function') {
        (id as { unref: () => void }).unref();
      }
      return id;
    },
    clearInterval: (id: unknown) => {
      clearInterval(id as ReturnType<typeof setInterval>);
    },
  };

  let running = false;
  const runOnce = (): LedgerResolveResult | null => {
    if (running) return null;
    running = true;
    try {
      const result = resolveLedgerOnDisk({ rootDir: args.rootDir, nowMs: now() });
      args.onRun?.(result);
      return result;
    } finally {
      running = false;
    }
  };

  const id = timers.setInterval(runOnce, intervalMs);
  let stopped = false;
  return {
    runOnce,
    stop: () => {
      if (stopped) return;
      stopped = true;
      timers.clearInterval(id);
    },
  };
}
