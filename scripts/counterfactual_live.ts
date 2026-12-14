#!/usr/bin/env bun
/**
 * scripts/counterfactual_live.ts — Piano Master, Fase 2.1
 *
 * Counterfactual sui dati LIVE: usa i setup esclusi gia' risolti dal job
 * notturno (Fase 1.1) e li raggruppa per gate, invece di rifare il replay
 * storico di `i3_barrier --counterfactual`.
 *
 * Fonte: `shared_radar_state.json` (o Firestore, tramite `loadSharedState`).
 * Un record entra solo se:
 *   - `outcomeStatus` non e' 'MONITORING' (l'esito e' noto);
 *   - ha un R valido: `counterfactualR` (Fase 1.2) oppure, per i record
 *     scritti prima, `theoreticalRMultiple`.
 *
 * Nota: il R non viene ricalcolato qui. `resolve_excluded.ts` lo ha gia'
 * misurato con `barrierR` sulle stesse barre: rifarlo darebbe lo stesso numero.
 *
 * Uso:
 *   npx tsx scripts/counterfactual_live.ts              (stampa la tabella)
 *   npx tsx scripts/counterfactual_live.ts --apply       (scrive il report)
 *   npx tsx scripts/counterfactual_live.ts --state=/tmp/state.json --verbose
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSharedState } from './nightly_learning';
import { loadBars } from './i3_barrier';
import { getExclusionCategory, getGateLabel } from '../src/config/setupLabels';
import type { ExcludedSetupRecord, TradeJournalEntry } from '../src/types/radar';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_STATE_FILE = path.resolve(path.join(SCRIPT_DIR, '..', 'shared_radar_state.json'));
export const LIVE_REPORT_FILE = path.resolve(
  path.join(SCRIPT_DIR, '..', 'artifacts', 'i3_barrier_counterfactual_live.json')
);

export interface CounterfactualGroup {
  key: string;
  label: string;
  /** Categoria scritta sul record (la piu' frequente nel gruppo). */
  category: string;
  /** Categoria dedotta dal mapping centrale per questo gate; `null` se il codice non e' mappato. */
  mappedCategory: string | null;
  n: number;
  profitable: number;
  losing: number;
  meanR: number;
  medianR: number;
  hitRate: number;
  sumR: number;
  /** meanR del gruppo meno meanR dei trade emessi; `null` senza trade emessi. */
  deltaVsEmitted: number | null;
}

export interface LiveCounterfactualReport {
  generatedAt: string;
  statePath: string;
  dryRun: boolean;
  source: {
    records: number;
    resolved: number;
    usable: number;
    skipped: number;
    withBars: number;
    counterfactualR: number;
    theoreticalRMultiple: number;
  };
  emitted: { n: number; meanR: number; hitRate: number };
  gates: CounterfactualGroup[];
  categories: CounterfactualGroup[];
}

export interface LiveCounterfactualOptions {
  statePath?: string;
  /** `true` = non scrive il report (default per la CLI). */
  dryRun?: boolean;
  verbose?: boolean;
}

function round(value: number, digits = 3): number {
  if (!Number.isFinite(value)) return NaN;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function mean(values: number[]): number {
  if (values.length === 0) return NaN;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function median(values: number[]): number {
  if (values.length === 0) return NaN;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

function hitRate(values: number[]): number {
  if (values.length === 0) return NaN;
  return values.filter((value) => value > 0).length / values.length;
}

/** R del record: `counterfactualR` se presente, altrimenti il R teorico misurato. */
function rOf(record: ExcludedSetupRecord): { r: number; source: 'counterfactualR' | 'theoreticalRMultiple' } | null {
  const counterfactual = record.counterfactualR;
  if (typeof counterfactual === 'number' && Number.isFinite(counterfactual)) {
    return { r: counterfactual, source: 'counterfactualR' };
  }
  const theoretical = record.theoreticalRMultiple;
  if (typeof theoretical === 'number' && Number.isFinite(theoretical)) {
    return { r: theoretical, source: 'theoreticalRMultiple' };
  }
  return null;
}

function buildGroups(
  entries: Array<{ key: string; label: string; category: string; r: number }>,
  emittedMeanR: number
): CounterfactualGroup[] {
  const byKey = new Map<string, { label: string; category: string; values: number[] }>();
  for (const entry of entries) {
    const current = byKey.get(entry.key) ?? { label: entry.label, category: entry.category, values: [] };
    current.values.push(entry.r);
    byKey.set(entry.key, current);
  }

  return Array.from(byKey.entries())
    .map(([key, group]) => ({
      key,
      label: group.label,
      category: group.category,
      mappedCategory: getExclusionCategory(key),
      n: group.values.length,
      profitable: group.values.filter((value) => value > 0).length,
      losing: group.values.filter((value) => value <= 0).length,
      meanR: round(mean(group.values), 3),
      medianR: round(median(group.values), 3),
      hitRate: round(hitRate(group.values) * 100, 1),
      sumR: round(group.values.reduce((sum, value) => sum + value, 0), 2),
      deltaVsEmitted: Number.isFinite(emittedMeanR) ? round(mean(group.values) - emittedMeanR, 3) : null,
    }))
    .sort((left, right) => right.n - left.n || left.key.localeCompare(right.key));
}

function emittedBaseline(trades: TradeJournalEntry[]): { n: number; meanR: number; hitRate: number } {
  const closed = trades.filter(
    (trade) =>
      trade.status !== 'OPEN' &&
      typeof trade.rMultiple === 'number' &&
      Number.isFinite(trade.rMultiple)
  );
  const values = closed.map((trade) => trade.rMultiple);
  return { n: values.length, meanR: round(mean(values), 3), hitRate: round(hitRate(values) * 100, 1) };
}

/** Calcola il report. Non scrive nulla: la scrittura e' in `writeLiveReport`. */
export async function computeLiveCounterfactual(
  options: LiveCounterfactualOptions = {}
): Promise<LiveCounterfactualReport> {
  const statePath = options.statePath ? path.resolve(options.statePath) : DEFAULT_STATE_FILE;
  const state = await loadSharedState(statePath);
  const records = state.excludedRecords ?? [];
  const resolved = records.filter((record) => record.outcomeStatus !== 'MONITORING');
  const emitted = emittedBaseline(state.journalEntries ?? []);

  const gateEntries: Array<{ key: string; label: string; category: string; r: number }> = [];
  const categoryEntries: Array<{ key: string; label: string; category: string; r: number }> = [];
  const source: LiveCounterfactualReport['source'] = {
    records: records.length,
    resolved: resolved.length,
    usable: 0,
    skipped: 0,
    withBars: 0,
    counterfactualR: 0,
    theoreticalRMultiple: 0,
  };

  for (const record of resolved) {
    const measured = rOf(record);
    if (!measured) {
      source.skipped++;
      continue;
    }
    source.usable++;
    source[measured.source]++;
    if (loadBars(record.ticker)) source.withBars++;

    const gate = record.blockedGate ?? 'SENZA_GATE';
    gateEntries.push({
      key: gate,
      label: record.blockedGateLabel ?? getGateLabel(gate) ?? (gate === 'SENZA_GATE' ? 'Nessun gate registrato' : gate),
      category: record.primaryReasonCategory,
      r: measured.r,
    });
    categoryEntries.push({
      key: record.primaryReasonCategory,
      label: record.primaryReasonCategory,
      category: record.primaryReasonCategory,
      r: measured.r,
    });
    if (options.verbose) {
      console.log(
        `  ${record.ticker} ${record.direction} ${record.sessionDate} [${gate}] ` +
          `${record.outcomeStatus} ${measured.r >= 0 ? '+' : ''}${round(measured.r, 2)}R (${measured.source})`
      );
    }
  }

  return {
    generatedAt: new Date().toISOString(),
    statePath,
    dryRun: options.dryRun === true,
    source,
    emitted,
    gates: buildGroups(gateEntries, emitted.meanR),
    categories: buildGroups(categoryEntries, emitted.meanR),
  };
}

export function writeLiveReport(report: LiveCounterfactualReport, outPath = LIVE_REPORT_FILE): string {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf8');
  return outPath;
}

function pad(value: string, width: number): string {
  return value.length >= width ? value : value + ' '.repeat(width - value.length);
}

function fmt(value: number, digits = 2): string {
  if (!Number.isFinite(value)) return 'n/a';
  return value.toFixed(digits);
}

export function printLiveReport(report: LiveCounterfactualReport): void {
  console.log('');
  console.log('=== COUNTERFACTUAL LIVE — esclusi risolti, per gate ===');
  console.log(
    `  record=${report.source.records} risolti=${report.source.resolved} usabili=${report.source.usable} ` +
      `scartati=${report.source.skipped} (con barre=${report.source.withBars})`
  );
  console.log(
    `  R da counterfactualR=${report.source.counterfactualR}, da theoreticalRMultiple=${report.source.theoreticalRMultiple}`
  );
  console.log(
    `  emessi: n=${report.emitted.n} meanR=${fmt(report.emitted.meanR)} hit=${fmt(report.emitted.hitRate, 1)}%`
  );
  console.log('');
  console.log(`  ${pad('gate', 8)} ${pad('n', 4)} ${pad('meanR_CF', 10)} ${pad('mediana', 9)} ${pad('hit%_CF', 8)} ${pad('delta_emessi', 13)} categoria`);
  for (const gate of report.gates) {
    const delta = gate.deltaVsEmitted === null ? 'n/a' : `${gate.deltaVsEmitted >= 0 ? '+' : ''}${fmt(gate.deltaVsEmitted)}`;
    console.log(
      `  ${pad(gate.key, 8)} ${pad(String(gate.n), 4)} ${pad(fmt(gate.meanR), 10)} ${pad(fmt(gate.medianR), 9)} ` +
        `${pad(fmt(gate.hitRate, 1), 8)} ${pad(delta, 13)} ${gate.category}`
    );
  }
  if (report.gates.length === 0) console.log('  nessun gate con R valido: il job notturno non ha ancora risolto esclusi.');
  console.log('');
}

const ARGS = new Map<string, string>();
for (const arg of process.argv.slice(2)) {
  const match = arg.match(/^--([^=]+)(?:=(.*))?$/);
  if (match) ARGS.set(match[1], match[2] ?? 'true');
}

/** Ingresso usato dalla pipeline (Fase 1.4, step 5). */
export async function runLiveCounterfactual(options: LiveCounterfactualOptions = {}): Promise<LiveCounterfactualReport> {
  const report = await computeLiveCounterfactual(options);
  printLiveReport(report);
  if (options.dryRun === true) {
    console.log('[Counterfactual Live] Dry-run: report non scritto.');
  } else {
    const file = writeLiveReport(report);
    console.log(`[Counterfactual Live] Report scritto in ${file}`);
  }
  return report;
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedPath === fileURLToPath(import.meta.url)) {
  const stateArg = ARGS.get('state');
  runLiveCounterfactual({
    dryRun: !ARGS.has('apply'),
    verbose: ARGS.has('verbose'),
    ...(stateArg ? { statePath: stateArg } : {}),
  }).catch((error: unknown) => {
    console.error('[Counterfactual Live] Errore fatale:', error);
    process.exitCode = 1;
  });
}
