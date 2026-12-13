#!/usr/bin/env bun
/**
 * scripts/frequency_grid.ts — Sprint 6.1: griglia di frequenza con walk-forward.
 *
 * Cosa misura: la pipeline REALE su 39 simboli, 60 sedute, con walk-forward
 * expanding (4 fold). Per ogni combinazione riporta trade/settimana, PF, WR,
 * NetR per fold e il verdetto dei gate.
 *
 * Combinaizioni: non e' il fattoriale completo (4x4x4x4x2 = 512 combinazioni,
 * ore di calcolo su 4 core). Sono i passi dell'ordine di priorita' dello
 * Sprint 6 (score, RVOL, veto Supertrend) piu' le loro interazioni e due
 * soglie intermedie di score. Ogni passo cambia UNA cosa rispetto alla
 * precedente: l'effetto si legge in isolamento.
 *
 * Deduplica: le righe passano da `applyEmissionGuard` (una emissione per
 * simbolo|entry|stop|giorno), come la produzione. Senza deduplica lo stesso
 * setup contato a ogni punto di decisione gonfierebbe il numero di trade.
 *
 * Ipotesi comuni: 1% di capitale a rischio, equity composta, R su stop/T1 con
 * orizzonte 3600 s, nessun costo. Il replay non ha catalizzatore/news
 * (W_NEWS = 0).
 *
 * Uso (un processo per shard, in parallelo):
 *   npx tsx scripts/frequency_grid.ts --shard=0 --of=4
 *   npx tsx scripts/frequency_grid.ts --days=60 --step=60 --of=1
 */
import { DEFAULT_TRADE_REPUBLIC_UNDERLYINGS } from '../src/data/defaultUnderlyings';
import { TRADING_PARAMS } from '../src/config/tradingParams';
import {
  BASELINE_SYMBOLS,
  applyOverrides,
  arg,
  buildDataset,
  hasFlag,
  loadSeries,
  metrics,
  runEngine,
  type Overrides,
  type Series,
  type TradeRow,
} from './baseline_sprint2';
import { applyEmissionGuard } from './emission_guard';
import { runWalkForward, type WalkForwardEvaluator } from './walkforward';

interface Combo {
  id: string;
  MIN_SCORE_EU: number;
  MIN_SCORE_US: number;
  MIN_RVOL_EU: number;
  MIN_RVOL_US: number;
  SUPERTREND_VETO_ENABLED: boolean;
}

const R = (score: [number, number], rvol: [number, number], stVeto: boolean, id: string): Combo => ({
  id,
  MIN_SCORE_EU: score[0],
  MIN_SCORE_US: score[1],
  MIN_RVOL_EU: rvol[0],
  MIN_RVOL_US: rvol[1],
  SUPERTREND_VETO_ENABLED: stVeto,
});

const COMBOS: Combo[] = [
  R([46, 56], [1.1, 1.4], true, 'baseline'),
  R([44, 54], [1.1, 1.4], true, 'score-44/54'),
  R([42, 52], [1.1, 1.4], true, 'score-42/52'),
  R([40, 50], [1.1, 1.4], true, 'score-40/50'),
  R([46, 56], [0.9, 1.2], true, 'rvol-0.90/1.20'),
  R([46, 56], [1.1, 1.4], false, 'st-veto-off'),
  R([40, 50], [1.1, 1.4], false, 'score-40/50+st-off'),
  R([40, 50], [0.9, 1.2], true, 'score-40/50+rvol-0.90/1.20'),
  R([46, 56], [0.9, 1.2], false, 'rvol-0.90/1.20+st-off'),
  R([40, 50], [0.9, 1.2], false, 'tutto-rilassato'),
];

const DAYS = Number(arg('days', '60'));
const STEP = Number(arg('step', '60'));
const FOLDS = Number(arg('folds', '4'));
const MIN_TRAIN_DAYS = Number(arg('min-train-days', '20'));
const TEST_DAYS = Number(arg('test-days', '10'));
const MIN_TEST_TRADES = Number(arg('min-test-trades', '20'));
const SHARD = Number(arg('shard', '0'));
const OF = Number(arg('of', '1'));
const REFRESH = hasFlag('refresh');
const TARGET_PF = Number(arg('target-pf', '1.5'));
const TARGET_WR = Number(arg('target-wr', '50'));
const TARGET_TPW = Number(arg('target-tpw', '10'));
const symbolsArg = arg('symbols', 'all');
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

const engineData = new Map<string, { t: number; o: number; h: number; l: number; c: number; v: number }[]>();
for (const point of dataset.points) {
  const price = point.quote.currentPrice ?? 0;
  const bar = { t: point.decisionTs, o: price, h: price, l: price, c: price, v: 0 };
  const list = engineData.get(point.symbol);
  if (list === undefined) engineData.set(point.symbol, [bar]);
  else list.push(bar);
}

const evaluate: WalkForwardEvaluator = (params, window) => {
  const points = dataset.points.filter((p) => p.day >= window.fromDay && p.day <= window.toDay);
  const rows = runEngine({ points, barsBySymbol: dataset.barsBySymbol, missing: [] });
  const dedup: TradeRow[] = applyEmissionGuard(rows);
  const m = metrics(dedup);
  return {
    netR: m.sumR ?? 0,
    grossR: m.sumR ?? 0,
    winRate: m.winRatePct ?? 0,
    profitFactor: m.profitFactor ?? 0,
    maxDrawdown: m.maxDdPct ?? 0,
    nTrades: m.trades,
    expiredRate: 0,
    avgHoldMinutes: 0,
  };
};

const ctx = `griglia | simboli ${SYMBOLS.length} | ${days.length} sedute | passo ${STEP} min | ` +
  `punti ${dataset.points.length} | fold ${FOLDS} (train min ${MIN_TRAIN_DAYS}, test ${TEST_DAYS}) | ` +
  `shard ${SHARD}/${OF}`;
console.log(ctx);
console.log(`soglia PF ${TARGET_PF} | WR ${TARGET_WR}% | trade/settimana ${TARGET_TPW} | min trade per fold ${MIN_TEST_TRADES}`);
for (const note of [...dataset.missing, ...errors]) console.log(`nota: ${note}`);

const config = {
  minTrainDays: MIN_TRAIN_DAYS,
  testDays: TEST_DAYS,
  minTestTrades: MIN_TEST_TRADES,
  nFolds: FOLDS,
  metric: 'netR' as const,
  maxParams: 5,
};

for (let i = SHARD; i < COMBOS.length; i += OF) {
  const combo = COMBOS[i];
  const restore = applyOverrides(combo as unknown as Overrides);
  let report;
  try {
    report = await runWalkForward(engineData, config, [], evaluate);
  } finally {
    restore();
  }

  const totalTrades = report.summary.totalTrades;
  const weeks = (FOLDS * TEST_DAYS) / 7;
  const tradesPerWeek = totalTrades / weeks;
  const positiveFolds = report.folds.filter((f) => f.netR > 0).length;
  const foldsEnoughTrades = report.folds.filter((f) => f.nTrades >= MIN_TEST_TRADES).length;
  const passes =
    tradesPerWeek >= TARGET_TPW &&
    report.summary.avgProfitFactor > TARGET_PF &&
    report.summary.avgWinRate > TARGET_WR &&
    positiveFolds >= Math.ceil(FOLDS * 0.75);

  console.log('');
  console.log(`── ${combo.id} | score ${combo.MIN_SCORE_EU}/${combo.MIN_SCORE_US} | rvol ${combo.MIN_RVOL_EU}/${combo.MIN_RVOL_US} | st-veto ${combo.SUPERTREND_VETO_ENABLED ? 'on' : 'off'}`);
  for (const fold of report.folds) {
    console.log(
      `   fold ${fold.fold}  train ${fold.trainStart}..${fold.trainEnd}  test ${fold.testStart}..${fold.testEnd}` +
        `  trade=${String(fold.nTrades).padStart(3)}  NetR=${fold.netR.toFixed(2).padStart(6)}` +
        `  WR=${fold.winRate.toFixed(1).padStart(5)}%  PF=${fold.profitFactor.toFixed(2).padStart(5)}` +
        `  MaxDD=${fold.maxDrawdown.toFixed(2).padStart(5)}%`
    );
  }
  console.log(
    `   TOTALE trade=${totalTrades} trade/sett=${tradesPerWeek.toFixed(1)} PF=${report.summary.avgProfitFactor.toFixed(2)}` +
      ` WR=${report.summary.avgWinRate.toFixed(1)}% fold+ ${positiveFolds}/${FOLDS} fold>=${MIN_TEST_TRADES}trade ${foldsEnoughTrades}/${FOLDS}` +
      `  → ${passes ? 'PASSA' : 'NON passa'}`
  );
  console.log(
    `   JSON ${JSON.stringify({
      id: combo.id,
      params: {
        MIN_SCORE_EU: combo.MIN_SCORE_EU,
        MIN_SCORE_US: combo.MIN_SCORE_US,
        MIN_RVOL_EU: combo.MIN_RVOL_EU,
        MIN_RVOL_US: combo.MIN_RVOL_US,
        SUPERTREND_VETO_ENABLED: combo.SUPERTREND_VETO_ENABLED,
      },
      trades: totalTrades,
      tradesPerWeek: +tradesPerWeek.toFixed(2),
      profitFactor: +report.summary.avgProfitFactor.toFixed(2),
      winRate: +report.summary.avgWinRate.toFixed(1),
      avgNetR: +report.summary.avgNetR.toFixed(2),
      maxDrawdown: +report.summary.maxDrawdown.toFixed(2),
      positiveFolds,
      foldsEnoughTrades,
      minTestTrades: MIN_TEST_TRADES,
      folds: report.folds.map((f) => ({ fold: f.fold, trades: f.nTrades, netR: f.netR })),
      passes,
    })}`
  );
}

console.log('');
console.log(`fine shard ${SHARD}/${OF} | leva corrente T1_R ${TRADING_PARAMS.T1_R}`);
