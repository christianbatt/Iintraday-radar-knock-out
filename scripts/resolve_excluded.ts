#!/usr/bin/env bun
/**
 * scripts/resolve_excluded.ts — Piano Master, Fase 1.1
 *
 * Job notturno (dopo la chiusura dei mercati) che risolve i setup esclusi
 * lasciati in `outcomeStatus = 'MONITORING'` usando le barre storiche in
 * `artifacts/bars`, e scrive l'esito in `shared_radar_state.json` (+ Firestore
 * se il progetto e' configurato).
 *
 * Regole di replay: `barrierR` di scripts/i3_barrier.ts, importato (non
 * ricopiato). Il job cammina le barre SUCCESSIVE al tocco del trigger:
 *   - target toccato  -> THEORETICAL_PROFIT
 *   - stop toccato    -> THEORETICAL_STOP
 *   - serie finita    -> THEORETICAL_EXPIRED (R = ultimo close)
 *   - trigger mai toccato -> THEORETICAL_EXPIRED (0R, nessun ingresso)
 *   - barre assenti/geometria invalida -> INSUFFICIENT_DATA
 *
 * Counterfactual per gate: se il record ha `blockedGate`, il replay misura
 * esattamente il trade che quel gate ha bloccato, quindi `counterfactualR`
 * prende lo stesso R e `gatePassed` dice se sarebbe stato un profitto.
 *
 * Idempotenza: tocca solo i record in MONITORING, quindi una seconda
 * esecuzione trova "0 record da risolvere" e non riscrive nulla.
 *
 * Limiti dichiarati:
 *   - stop e target toccati nella STESSA barra del trigger non sono contati
 *     (il replay parte dalla barra successiva: stessa convenzione di i3_barrier);
 *   - una barra che tocca stop e target insieme vale stop (pessimistico);
 *   - il job non interroga il feed live: usa solo barre su disco.
 *
 * Uso:
 *   npx tsx scripts/resolve_excluded.ts
 *   npx tsx scripts/resolve_excluded.ts --dry-run --verbose
 *   npx tsx scripts/resolve_excluded.ts --state=/tmp/state.json --limit=50
 */

import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { barrierR, loadBars, type Setup } from './i3_barrier';
import { loadSharedState, saveSharedState } from './nightly_learning';
import type { ExcludedOutcomeStatus, ExcludedSetupRecord } from '../src/types/radar';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_STATE_FILE = resolve(join(SCRIPT_DIR, '..', 'shared_radar_state.json'));
const ACCOUNT_CAPITAL = 10000;
const RISK_PER_TRADE = ACCOUNT_CAPITAL * 0.01;

// ---------------------------------------------------------------- argomenti

const ARGS = new Map<string, string>();
for (const arg of process.argv.slice(2)) {
  const match = arg.match(/^--([^=]+)(?:=(.*))?$/);
  if (match) ARGS.set(match[1], match[2] ?? 'true');
}

export interface ResolveOptions {
  statePath?: string;
  dryRun?: boolean;
  verbose?: boolean;
  limit?: number;
}

export interface ResolveSummary {
  monitoring: number;
  resolved: number;
  waitingBars: number;
  insufficient: number;
  failed: number;
  written: number;
  byStatus: Record<string, number>;
}

function emptySummary(monitoring = 0): ResolveSummary {
  return { monitoring, resolved: 0, waitingBars: 0, insufficient: 0, failed: 0, written: 0, byStatus: {} };
}

// ---------------------------------------------------------------- tipi

interface Resolution {
  outcomeStatus: ExcludedOutcomeStatus;
  rMultiple: number;
  currentPrice: number | null;
  note: string;
}

interface RunStats {
  monitoring: number;
  resolved: number;
  waitingBars: number;
  insufficient: number;
  failed: number;
  byStatus: Map<ExcludedOutcomeStatus, number>;
}

// ---------------------------------------------------------------- geometria

function resolveGeometry(record: ExcludedSetupRecord): { dir: 1 | -1 } | { error: string } {
  const { entryTrigger, stopLoss, target1 } = record;
  if (!(entryTrigger > 0) || !(stopLoss > 0) || !(target1 > 0)) {
    return { error: 'livelli non validi (entry/stop/target <= 0)' };
  }
  if (record.direction === 'LONG' && !(target1 > entryTrigger && entryTrigger > stopLoss)) {
    return { error: 'geometria LONG incoerente (target > entry > stop violato)' };
  }
  if (record.direction === 'SHORT' && !(target1 < entryTrigger && entryTrigger < stopLoss)) {
    return { error: 'geometria SHORT incoerente (target < entry < stop violato)' };
  }
  return { dir: record.direction === 'LONG' ? 1 : -1 };
}

/**
 * Prima barra in cui il prezzo tocca il trigger. `null` = trigger mai toccato.
 * Una barra con open/close invalido viene ignorata dal caricatore, non qui.
 */
function findTriggerTs(record: ExcludedSetupRecord, dir: 1 | -1, entryTs: number, bars: NonNullable<ReturnType<typeof loadBars>>): number | null {
  for (const bar of bars) {
    if (bar.t <= entryTs) continue;
    const touched = dir > 0 ? bar.h >= record.entryTrigger : bar.l <= record.entryTrigger;
    if (touched) return bar.t;
  }
  return null;
}

function exitPriceAt(bars: NonNullable<ReturnType<typeof loadBars>>, ts: number | null): number | null {
  if (ts === null) return null;
  for (const bar of bars) {
    if (bar.t === ts) return bar.c;
  }
  return null;
}

function classify(record: ExcludedSetupRecord): Resolution | { wait: string } | { error: string } {
  const geometry = resolveGeometry(record);
  if ('error' in geometry) return { error: geometry.error };
  const { dir } = geometry;

  const entryTs = Date.parse(record.timestamp);
  if (!Number.isFinite(entryTs)) return { error: `timestamp non valido: '${record.timestamp}'` };

  const bars = loadBars(record.ticker);
  if (!bars) return { error: `nessun file barre per ${record.ticker} in artifacts/bars` };
  if (!bars.some((bar) => bar.t > entryTs)) {
    return { wait: `barre non ancora disponibili dopo ${record.timestamp}` };
  }

  const triggerTs = findTriggerTs(record, dir, entryTs, bars);
  if (triggerTs === null) {
    return {
      outcomeStatus: 'THEORETICAL_EXPIRED',
      rMultiple: 0,
      currentPrice: null,
      note: 'Trigger mai toccato nella sessione: nessun ingresso teorico (0.0R).',
    };
  }

  const setup: Setup = {
    raw: record,
    symbol: record.ticker,
    dir,
    entry: record.entryTrigger,
    stop: record.stopLoss,
    target: record.target1,
    entryTs: triggerTs,
    date: record.sessionDate,
    key: record.id,
    markR: null,
    barrierR: null,
    barrierExit: '',
    barrierBars: 0,
  };

  // Infinity = 'resolution': cammina fino a stop/T1 oppure alla fine della serie.
  const result = barrierR(setup, bars, Infinity, null);
  const currentPrice = exitPriceAt(bars, result.exitTs);
  const rMultiple = result.r === null ? 0 : Number(result.r.toFixed(2));
  const barsNote = `replay da barra successiva al trigger, ${result.nBars} barre`;

  if (result.exit === 'unresolved' || result.r === null) {
    return { error: `replay senza esito (${result.exit})` };
  }
  if (result.exit === 't1') {
    return {
      outcomeStatus: 'THEORETICAL_PROFIT',
      rMultiple,
      currentPrice,
      note: `Target 1 raggiunto (+${rMultiple}R). Esclusione che ha impedito un profitto. ${barsNote}.`,
    };
  }
  if (result.exit === 'stop' || result.exit === 'be') {
    return {
      outcomeStatus: 'THEORETICAL_STOP',
      rMultiple,
      currentPrice,
      note: `Stop loss raggiunto (${rMultiple}R). Il filtro ha evitato una perdita. ${barsNote}.`,
    };
  }
  return {
    outcomeStatus: 'THEORETICAL_EXPIRED',
    rMultiple,
    currentPrice,
    note: `Serie terminata senza stop ne Target 1 (${rMultiple}R all'ultimo close). ${barsNote}.`,
  };
}

// ---------------------------------------------------------------- main

function applyResolution(record: ExcludedSetupRecord, resolution: Resolution): ExcludedSetupRecord {
  // Il setup teorico viene emesso solo per un candidato escluso: il suo R e'
  // gia' il controfattuale "se questo gate non ci fosse".
  const counterfactual = record.blockedGate
    ? { counterfactualR: resolution.rMultiple, gatePassed: resolution.rMultiple > 0 }
    : {};
  return {
    ...record,
    outcomeStatus: resolution.outcomeStatus,
    theoreticalRMultiple: resolution.rMultiple,
    theoreticalPnlEur: Number((resolution.rMultiple * RISK_PER_TRADE).toFixed(2)),
    resolvedAt: new Date().toISOString(),
    notes: resolution.note,
    ...counterfactual,
    ...(resolution.currentPrice !== null ? { currentPrice: resolution.currentPrice } : {}),
  };
}

/**
 * Risolve i setup in MONITORING e scrive gli esiti. Funzione riusabile: la usa
 * sia la CLI sia scripts/nightly_pipeline.ts.
 */
export async function resolveExcludedRecords(options: ResolveOptions = {}): Promise<ResolveSummary> {
  const statePath = options.statePath ? resolve(options.statePath) : DEFAULT_STATE_FILE;
  const dryRun = options.dryRun === true;
  const verbose = options.verbose === true;
  const limit = typeof options.limit === 'number' && options.limit > 0 ? Math.floor(options.limit) : Infinity;

  console.log(`[Resolve Excluded] Stato: ${statePath}${dryRun ? ' (dry-run)' : ''}`);
  if (!existsSync(statePath)) {
    console.log('[Resolve Excluded] File di stato assente: niente da risolvere.');
    return emptySummary();
  }

  const state = await loadSharedState(statePath);
  const records = state.excludedRecords ?? [];
  const monitoring = records.filter((record) => record.outcomeStatus === 'MONITORING');
  console.log(
    `[Resolve Excluded] Record totali: ${records.length}, in MONITORING: ${monitoring.length}` +
      (Number.isFinite(limit) ? `, limite per run: ${limit}` : '')
  );
  if (monitoring.length === 0) {
    console.log('[Resolve Excluded] 0 record in MONITORING da risolvere.');
    return emptySummary();
  }

  const stats: RunStats = {
    monitoring: monitoring.length,
    resolved: 0,
    waitingBars: 0,
    insufficient: 0,
    failed: 0,
    byStatus: new Map(),
  };
  const changed: ExcludedSetupRecord[] = [];

  for (const record of monitoring.slice(0, Number.isFinite(limit) ? limit : monitoring.length)) {
    const label = `${record.ticker} ${record.direction} ${record.sessionDate}`;
    try {
      const outcome = classify(record);
      if ('wait' in outcome) {
        stats.waitingBars++;
        if (verbose) console.log(`  ~ ${label}: in attesa (${outcome.wait})`);
        continue;
      }
      if ('error' in outcome) {
        stats.insufficient++;
        const insufficientRecord = applyResolution(record, {
          outcomeStatus: 'INSUFFICIENT_DATA',
          rMultiple: 0,
          currentPrice: null,
          note: `Impossibile risolvere: ${outcome.error}.`,
        });
        changed.push(insufficientRecord);
        console.log(`  ! ${label}: INSUFFICIENT_DATA (${outcome.error})`);
        continue;
      }
      const updated = applyResolution(record, outcome);
      changed.push(updated);
      stats.resolved++;
      stats.byStatus.set(outcome.outcomeStatus, (stats.byStatus.get(outcome.outcomeStatus) ?? 0) + 1);
      const gateNote = record.blockedGate ? ` [${record.blockedGate}]` : '';
      console.log(
        `  + ${label}${gateNote}: ${outcome.outcomeStatus} ` +
          `${outcome.rMultiple >= 0 ? '+' : ''}${outcome.rMultiple}R` +
          (record.blockedGate ? ` (controfattuale ${outcome.rMultiple > 0 ? 'vincente' : 'perdente'})` : '')
      );
    } catch (error) {
      stats.failed++;
      const message = error instanceof Error ? error.message : String(error);
      console.error(`  x ${label}: errore, record lasciato invariato (${message})`);
    }
  }

  let written = 0;
  if (dryRun) {
    console.log(`[Resolve Excluded] Dry-run: ${changed.length} record sarebbero scritti, nessuna scrittura eseguita.`);
  } else if (changed.length > 0) {
    const saved = await saveSharedState(changed, statePath);
    written = saved.disk;
    console.log(
      `[Resolve Excluded] Scritti ${saved.disk} record su disco, ${saved.firestore} su Firestore` +
        (saved.firestoreError ? ` (errore Firestore: ${saved.firestoreError})` : '') +
        '. Il client li riceve con GET /api/sync/state.'
    );
  } else {
    console.log('[Resolve Excluded] Nessun record risolto: nessuna scrittura.');
  }

  const byStatus = Array.from(stats.byStatus.entries())
    .map(([status, count]) => `${status}=${count}`)
    .join(', ');
  console.log(
    `[Resolve Excluded] Esito: risolti ${stats.resolved}` +
      (byStatus ? ` (${byStatus})` : '') +
      `, senza dati ${stats.insufficient}, in attesa di barre ${stats.waitingBars}, errori ${stats.failed}.`
  );

  return {
    monitoring: stats.monitoring,
    resolved: stats.resolved,
    waitingBars: stats.waitingBars,
    insufficient: stats.insufficient,
    failed: stats.failed,
    written,
    byStatus: Object.fromEntries(stats.byStatus),
  };
}

function cliOptions(): ResolveOptions {
  const stateArg = ARGS.get('state');
  const limitArg = Number(ARGS.get('limit') ?? '0');
  return {
    ...(stateArg ? { statePath: stateArg } : {}),
    dryRun: ARGS.has('dry-run'),
    verbose: ARGS.has('verbose'),
    ...(Number.isFinite(limitArg) && limitArg > 0 ? { limit: limitArg } : {}),
  };
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : '';
if (invokedPath === fileURLToPath(import.meta.url)) {
  resolveExcludedRecords(cliOptions())
    .then((summary) => {
      if (summary.failed > 0) process.exitCode = 1;
    })
    .catch((error: unknown) => {
      console.error('[Resolve Excluded] Errore fatale:', error);
      process.exitCode = 1;
    });
}
