#!/usr/bin/env bun
/**
 * scripts/walkforward_folds.ts — Task 4.3 (Sprint 4): validazione a 4 blocchi.
 *
 * Cosa misura: divide la finestra in 4 blocchi consecutivi di sedute, esegue la
 * pipeline reale su ogni blocco e riporta per fold trade, somma R, R medio,
 * Profit Factor, MaxDD e win rate.
 *
 * Cosa NON fa: non ottimizza i parametri. `runWalkForward` in
 * scripts/walkforward.ts e' ancora uno skeleton (zero fold), quindi qui i
 * parametri sono fissi e il test misura solo la stabilita' nel tempo. Il gate
 * `minTestTrades` e' applicato a ogni fold.
 *
 * Uso:
 *   npx tsx scripts/walkforward_folds.ts --days=60 --step=15
 *   npx tsx scripts/walkforward_folds.ts --symbols=all --folds=4
 */
import { DEFAULT_TRADE_REPUBLIC_UNDERLYINGS } from '../src/data/defaultUnderlyings';
import {
  BASELINE_SYMBOLS,
  arg,
  buildDataset,
  hasFlag,
  loadSeries,
  metrics,
  runEngine,
  type Series,
} from './baseline_sprint2';

const DAYS = Number(arg('days', '60'));
const STEP = Number(arg('step', '15'));
const FOLDS = Number(arg('folds', '4'));
const MIN_TRADES = Number(arg('min-test-trades', '20'));
const REFRESH = hasFlag('refresh');
const ONLY = arg('symbols', '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const SYMBOLS =
  ONLY.length === 0
    ? [...BASELINE_SYMBOLS]
    : ONLY.includes('all')
    ? DEFAULT_TRADE_REPUBLIC_UNDERLYINGS.map((u) => u.ticker)
    : ONLY;

const seriesBySymbol = new Map<string, Series>();
for (const symbol of SYMBOLS) {
  try {
    seriesBySymbol.set(symbol, await loadSeries(symbol, REFRESH));
  } catch {
    // un simbolo mancante non blocca la validazione: il dataset lo segnala
  }
}

const dataset = buildDataset(SYMBOLS, seriesBySymbol, DAYS, STEP);
const days = [...new Set(dataset.points.map((p) => p.day))].sort();
if (days.length < FOLDS) {
  console.log(`dati insufficienti: ${days.length} sedute per ${FOLDS} fold`);
  process.exit(0);
}

const size = Math.ceil(days.length / FOLDS);
console.log(
  `Walk-forward a blocchi | simboli ${SYMBOLS.length} | ${days.length} sedute | ${FOLDS} fold da ${size} sedute | passo ${STEP} min`
);
console.log('Parametri fissi (nessuna ottimizzazione): il motore walk-forward completo non e ancora implementato.\n');
console.log('Fold  Sedute                Trade  NetR    MeanR   WinRate  PF     MaxDD');
let positiveFolds = 0;
let foldsWithEnoughTrades = 0;
for (let i = 0; i < FOLDS; i += 1) {
  const block = days.slice(i * size, (i + 1) * size);
  if (block.length === 0) continue;
  const points = dataset.points.filter((p) => block.includes(p.day));
  const rows = runEngine({ points, barsBySymbol: dataset.barsBySymbol, missing: [] });
  const m = metrics(rows);
  const netR = rows.reduce((acc, r) => acc + (r.emitted && r.r != null ? r.r : 0), 0);
  if (netR > 0) positiveFolds += 1;
  if (m.trades >= MIN_TRADES) foldsWithEnoughTrades += 1;
  const fmt = (v: number | null, digits = 2): string => (v === null ? 'n/d' : v.toFixed(digits));
  console.log(
    `  ${i + 1}   ${block[0]}..${block[block.length - 1]}  ${String(m.trades).padStart(5)}  ` +
      `${netR.toFixed(2).padStart(6)}  ${fmt(m.meanR, 3).padStart(6)}  ${fmt(m.winRatePct, 1).padStart(6)}%  ` +
      `${fmt(m.profitFactor).padStart(5)}  ${fmt(m.maxDdPct).padStart(5)}%`
  );
}

const required = Math.ceil(FOLDS * 0.75);
console.log('');
console.log(`fold con abbastanza trade (>= ${MIN_TRADES}): ${foldsWithEnoughTrades}/${FOLDS}`);
console.log(`fold con NetR > 0: ${positiveFolds}/${FOLDS} (richiesti ${required})`);
console.log(
  foldsWithEnoughTrades === FOLDS && positiveFolds >= required
    ? 'GATE: superato.'
    : 'GATE: NON superato. Nessuna modifica ai parametri e giustificata da questi dati.'
);
