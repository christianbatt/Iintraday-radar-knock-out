#!/usr/bin/env bun
/**
 * scripts/test_adx_outcome.ts — Task 3.2 (Sprint 3): esito per fascia ADX.
 *
 * Cosa misura: per ogni punto di decisione ricostruito dalle barre reali Yahoo
 * (stesso motore di scripts/baseline_sprint2.ts) prende l'ADX calcolato dalla
 * pipeline e l'esito R del setup emesso. Poi raggruppa per fascia ADX:
 *
 *   ADX >= 20  (passa con entrambe le soglie)
 *   16 <= ADX < 20 (passa solo con la soglia EU 16)
 *   ADX < 16 (bloccato anche con la soglia EU)
 *   UNKNOWN (ADX non disponibile)
 *
 * Regola di decisione scritta nel piano: se la fascia 16-20 con soglia 16 ha
 * winRate > 50% e avgR > 0, si tiene 16; altrimenti si alza a 20.
 * Se nella fascia non ci sono trade, la regola non e' valutabile: lo script
 * scrive "dati insufficienti" e nessun numero.
 *
 * Uso:
 *   npx tsx scripts/test_adx_outcome.ts
 *   npx tsx scripts/test_adx_outcome.ts --days=42 --step=5
 */
import { DEFAULT_TRADE_REPUBLIC_UNDERLYINGS } from '../src/data/defaultUnderlyings';
import {
  BASELINE_SYMBOLS,
  arg,
  buildDataset,
  hasFlag,
  loadSeries,
  runEngine,
  type Series,
  type TradeRow,
} from './baseline_sprint2';

const DAYS = Number(arg('days', '20'));
const STEP = Number(arg('step', '15'));
const REFRESH = hasFlag('refresh');
const ONLY = arg('symbols', '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
// --symbols=all usa tutto il paniere, come scripts/ablation.ts.
const SYMBOLS =
  ONLY.length === 0
    ? [...BASELINE_SYMBOLS]
    : ONLY.includes('all')
    ? DEFAULT_TRADE_REPUBLIC_UNDERLYINGS.map((u) => u.ticker)
    : ONLY;

type Bucket = '>=20' | '16-20' | '<16' | 'UNKNOWN';

function bucketOf(adx: number | null | undefined): Bucket {
  if (adx == null || !Number.isFinite(adx)) return 'UNKNOWN';
  if (adx >= 20) return '>=20';
  if (adx >= 16) return '16-20';
  return '<16';
}

const seriesBySymbol = new Map<string, Series>();
const errors: string[] = [];
for (const symbol of SYMBOLS) {
  try {
    seriesBySymbol.set(symbol, await loadSeries(symbol, REFRESH));
  } catch (error) {
    errors.push(`${symbol}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

const dataset = buildDataset(SYMBOLS, seriesBySymbol, DAYS, STEP);
const rows = runEngine(dataset);

const adxByPoint = new Map<string, number | null>();
for (const point of dataset.points) {
  adxByPoint.set(`${point.symbol}|${point.decisionTs}`, point.quote.setupIndicators?.adx?.value ?? null);
}

interface Aggregate {
  points: number;
  trades: number;
  wins: number;
  sumR: number;
}

const empty = (): Aggregate => ({ points: 0, trades: 0, wins: 0, sumR: 0 });
const stats = new Map<Bucket, Aggregate>();
for (const bucket of ['>=20', '16-20', '<16', 'UNKNOWN'] as const) stats.set(bucket, empty());

for (const point of dataset.points) {
  const bucket = bucketOf(adxByPoint.get(`${point.symbol}|${point.decisionTs}`));
  const entry = stats.get(bucket);
  if (entry !== undefined) entry.points += 1;
}

for (const row of rows) {
  if (!row.emitted || row.r == null) continue;
  const bucket = bucketOf(adxByPoint.get(`${row.symbol}|${row.decisionTs}`));
  const entry = stats.get(bucket);
  if (entry === undefined) continue;
  entry.trades += 1;
  entry.sumR += row.r;
  if (row.r > 0) entry.wins += 1;
}

const pct = (part: number, total: number): string => (total === 0 ? 'n/d' : `${((part / total) * 100).toFixed(1)}%`);

console.log(
  `ADX outcome | simboli ${SYMBOLS.length} | ${DAYS} sedute | passo ${STEP} min | punti ${dataset.points.length} | trade ${rows.filter((r: TradeRow) => r.emitted).length}`
);
if (dataset.missing.length > 0) console.log(`note dati: ${dataset.missing.join(' | ')}`);
if (errors.length > 0) console.log(`note rete: ${errors.join(' | ')}`);

console.log('\nFascia     Punti  Trade  WinRate  AvgR    SumR');
for (const bucket of ['>=20', '16-20', '<16', 'UNKNOWN'] as const) {
  const s = stats.get(bucket) ?? empty();
  const avgR = s.trades === 0 ? 'n/d' : (s.sumR / s.trades).toFixed(3);
  console.log(
    `${bucket.padEnd(10)} ${String(s.points).padStart(5)}  ${String(s.trades).padStart(5)}  ` +
      `${pct(s.wins, s.trades).padStart(7)}  ${avgR.padStart(6)}  ${s.trades === 0 ? 'n/d' : s.sumR.toFixed(2)}`
  );
}

const marginal = stats.get('16-20') ?? empty();
const above = stats.get('>=20') ?? empty();

function summarize(label: string, a: Aggregate): void {
  const avgR = a.trades === 0 ? 'n/d' : (a.sumR / a.trades).toFixed(3);
  console.log(
    `soglia ${label}: trade ${a.trades} | winRate ${pct(a.wins, a.trades)} | avgR ${avgR} | sumR ${a.trades === 0 ? 'n/d' : a.sumR.toFixed(2)}`
  );
}

console.log('');
summarize('20 (solo fascia >=20)', above);
summarize(
  '16 (fascia >=20 + 16-20)',
  {
    points: above.points + marginal.points,
    trades: above.trades + marginal.trades,
    wins: above.wins + marginal.wins,
    sumR: above.sumR + marginal.sumR,
  }
);

console.log('');
if (marginal.trades === 0) {
  console.log('Decisione: dati insufficienti. Nessun trade nella fascia 16-20, la regola del piano non e valutabile.');
} else {
  const winRate = marginal.wins / marginal.trades;
  const avgR = marginal.sumR / marginal.trades;
  const keep = winRate > 0.5 && avgR > 0;
  console.log(
    `Decisione: fascia 16-20 con ${marginal.trades} trade, winRate ${(winRate * 100).toFixed(1)}%, avgR ${avgR.toFixed(3)} -> ` +
      (keep ? 'MANTENERE ADX_MIN_TREND_EU = 16.' : 'ALZARE ADX_MIN_TREND_EU a 20.')
  );
}
