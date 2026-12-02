/**
 * Risoluzione periodica del ledger delle decisioni AI dentro il server
 * (progetto §11).
 *
 * Senza questo passo le righe restano aperte finché qualcuno non lancia
 * `npm run ai:decision-ledger -- --resolve`: il report vedrebbe solo decisioni
 * non risolte. Qui la stessa risoluzione gira su un timer, sulle barre 5m che il
 * server già scrive su disco.
 *
 * Regole:
 * - flag `AI_DECISION_LEDGER_RESOLVE=1`, spento di default: a flag spento non
 *   si registra nessun timer e non si tocca il disco.
 * - si risolvono il mese corrente e quello precedente: una riga scritta prima
 *   di mezzanotte UTC vive nel file del mese prima.
 * - prima di ogni giro si rilegge l'archivio durevole delle barre: su Cloud Run
 *   il disco è effimero, quindi un giro su un'istanza diversa da quella che ha
 *   raccolto le barre vedrebbe solo `bars.json` locale (spesso vuoto o vecchio).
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
import { hydrateShadowV1LiveBarsFromFirestore } from './shadowFirestoreSync';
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
  /** Decisioni ancora aperte dopo il giro (barre non ancora arrivate). */
  unresolved: number;
  error: string | null;
}

/** Mese corrente e precedente in UTC (`YYYY-MM`). */
export function ledgerMonthsToResolve(nowMs: number): [string, string] {
  const now = new Date(nowMs);
  const lastDayOfPreviousMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0));
  return [now.toISOString().slice(0, 7), lastDayOfPreviousMonth.toISOString().slice(0, 7)];
}

/**
 * Un giro di risoluzione sui file del ledger. Idempotente: le decisioni già
 * chiuse non producono nuovi eventi.
 */
export function resolveLedgerOnDisk(input: { rootDir: string; nowMs: number }): LedgerResolveResult {
  const months = ledgerMonthsToResolve(input.nowMs);
  const result: LedgerResolveResult = { months, events: 0, unresolved: 0, error: null };
  try {
    const decisions = months
      .map((month) => loadDecisionRecords(decisionLedgerPath(input.rootDir, month)).rows)
      .filter((rows) => rows.length > 0);
    // Nessuna riga da chiudere: non si legge nemmeno il file delle barre.
    if (decisions.length === 0) return result;

    const barsByTicker = loadShadowV1LiveBarsByTicker(
      path.join(input.rootDir, SHADOW_V1_LIVE_BARS_PATH)
    );
    const resolutionsPath = resolutionLedgerPath(input.rootDir);
    const resolutions = loadResolutions(resolutionsPath).rows;
    const events: ReturnType<typeof resolveLedger>['events'] = [];
    for (const rows of decisions) {
      const resolved = resolveLedger({
        decisions: rows,
        resolutions,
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
      result.unresolved += resolved.unresolved;
      events.push(...resolved.events);
    }
    if (events.length > 0) {
      result.events = appendResolutions(resolutionsPath, events);
    }
  } catch (err) {
    result.error = err instanceof Error ? err.message : String(err);
  }
  return result;
}

export interface AiDecisionLedgerResolverHandle {
  /** Esegue un giro adesso (usato dai test e da un trigger manuale). */
  runOnce(): Promise<LedgerResolveResult | null>;
  stop(): void;
}

/**
 * Registra il timer di risoluzione. Ritorna `null` a flag spento, prima di
 * qualsiasi lettura o scrittura. Un giro lento non si sovrappone al successivo.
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
  /**
   * Riporta in RAM/disco le barre durevoli prima del giro (default: Firestore).
   * Iniettabile nei test; senza adapter non fa I/O.
   */
  refreshBars?: (nowMs: number) => Promise<number>;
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
  const refreshBars =
    args.refreshBars ?? ((nowMs: number) => hydrateShadowV1LiveBarsFromFirestore(nowMs));

  const runOnce = async (): Promise<LedgerResolveResult | null> => {
    if (running) return null;
    running = true;
    try {
      const nowMs = now();
      // Le barre durevoli sono un extra: se la lettura fallisce il giro si fa
      // comunque sulle barre già presenti, invece di saltare la risoluzione.
      try {
        await refreshBars(nowMs);
      } catch (err) {
        console.warn(
          '[AI Decision Ledger] barre durevoli non lette:',
          err instanceof Error ? err.message : String(err)
        );
      }
      const result = resolveLedgerOnDisk({ rootDir: args.rootDir, nowMs });
      args.onRun?.(result);
      return result;
    } finally {
      running = false;
    }
  };

  const id = timers.setInterval(() => {
    void runOnce();
  }, intervalMs);
  return { runOnce, stop: () => timers.clearInterval(id) };
}
