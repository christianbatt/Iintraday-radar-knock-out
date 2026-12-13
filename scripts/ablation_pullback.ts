#!/usr/bin/env bun
/**
 * scripts/ablation_pullback.ts — Sprint 5.1: pullback contro breakout.
 *
 * Cosa misura: la pipeline REALE (scripts/headless_pipeline.ts -> src/) sugli
 * stessi punti di decisione, con `PULLBACK_ENABLED` false (breakout, attuale)
 * e true (pullback a VWAP/EMA9). Nessun'altra variabile cambia.
 *
 * Ipotesi comuni (le stesse di scripts/baseline_sprint2.ts): 1% di capitale a
 * rischio per trade, equity composta, R realizzato su stop/T1 con orizzonte
 * 3600 s, nessun costo. Il replay non ha catalizzatore/news (W_NEWS = 0).
 *
 * Limite dichiarato: le barre passate al pullback sono le ultime 40 barre 5m
 * chiuse all'istante di decisione (warm-up incluso). Il pullback non ricade sul
 * breakout: quando il regime e' RANGE il punto resta senza trade (gate G15).
 *
 * Uso:
 *   npx tsx scripts/ablation_pullback.ts
 *   npx tsx scripts/ablation_pullback.ts --symbols=all --days=20 --step=15
 */
import { DEFAULT_TRADE_REPUBLIC_UNDERLYINGS } from '../src/data/defaultUnderlyings';
import {
  BASELINE_SYMBOLS,
  arg,
  applyOverrides,
  buildDataset,
  blockedHistogram,
  hasFlag,
  loadSeries,
  metrics,
  runEngine,
  type Metrics,
  type Overrides,
  type Series,
  type TradeRow,
} from './baseline_sprint2';

const DAYS = Number(arg('days', '20'));
const STEP = Number(arg('step', '15'));
const FOLDS = Number(arg('folds', '4'));
const MIN_TRADES = Number(arg('min-test-trades', '20'));
const REFRESH = hasFlag('refresh');
const symbolsArg = arg('symbols', BASELINE_SYMBOLS.join(','));
const SYMBOLS =
  symbolsArg === 'all'
    ? DEFAULT_TRADE_REPUBLIC_UNDERLYINGS.map((u) => u.ticker)
    : symbolsArg
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0);

const seriesBySymbol = new Map<string, Series>();
const errors: string[] = [];
for (const symbol of SYMBOLS) {
  try {
    seriesBySymbol.set(symbol, await loadSeries(symbol, REFRESH));
  } catch (e) {
    errors.push(`${symbol}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

const dataset = buildDataset(SYMBOLS, seriesBySymbol, DAYS, STEP);
const days = [...new Set(dataset.points.map((p) => p.day))].sort();

function fmt(value: number | null, digits = 2): string {
  return value === null ? 'n/d' : value.toFixed(digits);
}

function runSide(overrides: Overrides): TradeRow[] {
  const restore = applyOverrides(overrides);
  try {
    return runEngine(dataset);
  } finally {
    restore();
  }
}

function line(label: string, m: Metrics): string {
  return (
    `${label.padEnd(20)} trade=${String(m.trades).padStart(3)} Return%=${fmt(m.returnPct).padStart(7)} ` +
    `meanR=${fmt(m.meanR, 3).padStart(7)} WR%=${fmt(m.winRatePct, 1).padStart(5)} ` +
    `PF=${fmt(m.profitFactor).padStart(5)} MaxDD%=${fmt(m.maxDdPct).padStart(5)}`
  );
}

console.log(
  `Ablation pullback | simboli ${SYMBOLS.length} | ${DAYS} sedute | passo ${STEP} min | ` +
    `punti di decisione ${dataset.points.length} | sedute con punti ${days.length}`
);
console.log('Ipotesi: 1% di capitale a rischio per trade, R su stop/T1 con orizzonte 3600 s, nessun costo.');
console.log('Limite: il replay non ha catalizzatore/news (W_NEWS = 0).\n');
for (const note of [...dataset.missing, ...errors]) console.log(`nota: ${note}`);

const sides: Array<{ label: string; overrides: Overrides }> = [
  { label: 'breakout (attuale)', overrides: { PULLBACK_ENABLED: false } },
  { label: 'pullback', overrides: { PULLBACK_ENABLED: true } },
];

console.log('Finestra intera');
const rowsBySide = new Map<string, TradeRow[]>();
for (const side of sides) {
  const rows = runSide(side.overrides);
  rowsBySide.set(side.label, rows);
  console.log(line(side.label, metrics(rows)));
  const hist = blockedHistogram(rows).slice(0, 5).map(([k, n]) => `${k}=${n}`).join(' ');
  console.log(`  blocchi: ${hist.length === 0 ? 'nessun blocco' : hist}`);
}

if (FOLDS > 0 && days.length >= FOLDS) {
  const size = Math.ceil(days.length / FOLDS);
  console.log(`\nWalk-forward a blocchi (${FOLDS} fold da ${size} sedute)`);
  console.log('Fold  Sedute                ' + sides.map((s) => s.label.padEnd(24)).join(''));
  const foldTrades = new Map<string, number[]>(sides.map((s) => [s.label, []]));
  const foldNetR = new Map<string, number[]>(sides.map((s) => [s.label, []]));
  for (let i = 0; i < FOLDS; i += 1) {
    const block = days.slice(i * size, (i + 1) * size);
    if (block.length === 0) continue;
    const points = dataset.points.filter((p) => block.includes(p.day));
    const cells: string[] = [];
    for (const side of sides) {
      const restore = applyOverrides(side.overrides);
      let rows: TradeRow[] = [];
      try {
        rows = runEngine({ points, barsBySymbol: dataset.barsBySymbol, missing: [] });
      } finally {
        restore();
      }
      const m = metrics(rows);
      foldTrades.get(side.label)?.push(m.trades);
      foldNetR.get(side.label)?.push(m.sumR ?? 0);
      cells.push(`trade=${String(m.trades).padStart(3)} NetR=${fmt(m.sumR).padStart(6)}`.padEnd(24));
    }
    console.log(`  ${i + 1}   ${block[0]}..${block[block.length - 1]}  ${cells.join('')}`);
  }

  console.log('');
  for (const side of sides) {
    const netRs = foldNetR.get(side.label) ?? [];
    const trades = foldTrades.get(side.label) ?? [];
    const positive = netRs.filter((r) => r > 0).length;
    const enough = trades.filter((t) => t >= MIN_TRADES).length;
    const required = Math.ceil(FOLDS * 0.75);
    const passed = positive >= required && enough === FOLDS;
    console.log(
      `${side.label.padEnd(20)} fold positivi ${positive}/${FOLDS} (richiesti ${required}) | ` +
        `fold con >= ${MIN_TRADES} trade ${enough}/${FOLDS} | ` +
        (passed ? 'GATE: superato' : 'GATE: NON superato')
    );
  }
} else if (FOLDS > 0) {
  console.log(`\ndati insufficienti per ${FOLDS} fold: ${days.length} sedute`);
} else {
  console.log('\nwalk-forward a blocchi saltato (--folds=0)');
}

console.log('\nTarget di validazione: meanR > 0.15, PF > 1.3, WR > 50%, MaxDD < 5%, >= 10 trade/settimana.');
const weeks = Math.max(1, days.length / 5);
for (const side of sides) {
  const m = metrics(rowsBySide.get(side.label) ?? []);
  const perWeek = m.trades / weeks;
  const target =
    (m.meanR ?? -1) > 0.15 &&
    (m.profitFactor ?? 0) > 1.3 &&
    (m.winRatePct ?? 0) > 50 &&
    (m.maxDdPct ?? 100) < 5 &&
    perWeek >= 10;
  console.log(
    `${side.label.padEnd(20)} trade/settimana ${perWeek.toFixed(1).padStart(5)} | target numerici: ${target ? 'superati' : 'NON superati'}`
  );
}
