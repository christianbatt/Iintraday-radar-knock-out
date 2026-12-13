#!/usr/bin/env bun
/**
 * scripts/walkforward_real.ts — Task 5.4 (Sprint 5): walk-forward reale.
 *
 * Cosa fa: usa `runWalkForward` (scripts/walkforward.ts) con il backtest VERO
 * come valutatore. Il train serve alla grid search dei parametri, il test
 * misura quei parametri su sedute che il train non ha mai visto.
 *
 * Cosa NON fa: nessun costo, nessuna leva, nessuno slippage (stesse ipotesi di
 * scripts/baseline_sprint2.ts). Il replay non ha catalizzatore/news, quindi il
 * contributo W_NEWS vale sempre zero.
 *
 * Uso:
 *   npx tsx scripts/walkforward_real.ts
 *   npx tsx scripts/walkforward_real.ts --symbols=all --days=60 --step=15
 *   npx tsx scripts/walkforward_real.ts --min-train-days=20 --test-days=5 --folds=4
 *
 * Nota sullo split: al motore passo una barra sintetica per ogni punto di
 * decisione. Contano solo le date UTC delle barre, cioe' le sedute; il backtest
 * vero gira su `point.quote`, non su quella barra.
 */
import { DEFAULT_TRADE_REPUBLIC_UNDERLYINGS } from '../src/data/defaultUnderlyings';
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
} from './baseline_sprint2';
import {
  runWalkForward,
  type OptimizableParam,
  type WalkForwardBar,
  type WalkForwardEvaluator,
} from './walkforward';

const DAYS = Number(arg('days', '60'));
const STEP = Number(arg('step', '15'));
const FOLDS = Number(arg('folds', '4'));
const MIN_TRAIN_DAYS = Number(arg('min-train-days', '15'));
const TEST_DAYS = Number(arg('test-days', '5'));
const MIN_TEST_TRADES = Number(arg('min-test-trades', '20'));
const REFRESH = hasFlag('refresh');
const ONLY = arg('symbols', BASELINE_SYMBOLS.join(','))
  .split(',')
  .map((s) => s.trim())
  .filter((s) => s.length > 0);
const SYMBOLS = ONLY.includes('all')
  ? DEFAULT_TRADE_REPUBLIC_UNDERLYINGS.map((u) => u.ticker)
  : ONLY;

/**
 * Spazi dichiarati. `default` = 2 x 2 x 2 = 8 combinazioni per fold.
 * `t1` = 2 combinazioni: serve a girare su tutto il paniere senza 36 backtest.
 */
const PARAM_SET = arg('param-set', 'default');
const PARAM_SPACE: OptimizableParam[] =
  PARAM_SET === 't1'
    ? [{ name: 'T1_R', min: 1.35, max: 1.6, step: 0.25, current: 1.35 }]
    : [
        { name: 'T1_R', min: 1.35, max: 1.6, step: 0.25, current: 1.35 },
        { name: 'MIN_SCORE_EU', min: 46, max: 52, step: 6, current: 46 },
        { name: 'MIN_SCORE_US', min: 56, max: 62, step: 6, current: 56 },
      ];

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
if (dataset.points.length === 0) {
  console.log(`dati insufficienti: 0 punti di decisione (simboli ${SYMBOLS.length})`);
  for (const note of [...dataset.missing, ...errors]) console.log(`nota: ${note}`);
  process.exit(0);
}

/** Barre sintetiche: solo le date guidano lo split del motore. */
const engineData = new Map<string, WalkForwardBar[]>();
for (const point of dataset.points) {
  const price = point.quote.currentPrice ?? 0;
  const bar: WalkForwardBar = { t: point.decisionTs, o: price, h: price, l: price, c: price, v: 0 };
  const list = engineData.get(point.symbol);
  if (list === undefined) engineData.set(point.symbol, [bar]);
  else list.push(bar);
}

const evaluate: WalkForwardEvaluator = (params, window) => {
  const restore = applyOverrides(params as Overrides);
  try {
    const points = dataset.points.filter((p) => p.day >= window.fromDay && p.day <= window.toDay);
    const rows = runEngine({ points, barsBySymbol: dataset.barsBySymbol, missing: [] });
    const m = metrics(rows);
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
  } finally {
    restore();
  }
};

const days = [...new Set(dataset.points.map((p) => p.day))].sort();
console.log(
  `Walk-forward reale | simboli ${SYMBOLS.length} | ${days.length} sedute | ${FOLDS} fold | ` +
    `train min ${MIN_TRAIN_DAYS} sedute | test ${TEST_DAYS} sedute | passo ${STEP} min | ` +
    `spazio ${PARAM_SET} (${PARAM_SPACE.length} parametri)`
);
console.log(
  'Ipotesi: 1% di capitale a rischio per trade, equity composta, R su stop/T1 con orizzonte 3600 s, ' +
    'nessun costo. Limite: il replay non ha catalizzatore/news (W_NEWS = 0).'
);
for (const note of [...dataset.missing, ...errors]) console.log(`nota: ${note}`);

const report = await runWalkForward(
  engineData,
  {
    minTrainDays: MIN_TRAIN_DAYS,
    testDays: TEST_DAYS,
    minTestTrades: MIN_TEST_TRADES,
    nFolds: FOLDS,
    metric: 'netR',
    maxParams: 5,
  },
  PARAM_SPACE,
  evaluate
);

const fmt = (value: number | null, digits = 2): string =>
  value === null ? 'n/d' : value.toFixed(digits);

console.log(
  '\nFold  Train                     Test                      Parametri migliori (train)      ' +
    'Trade  NetR     MeanR    WinRate  PF     MaxDD'
);
for (const f of report.folds) {
  const params = Object.entries(f.params)
    .map(([k, v]) => `${k}=${v}`)
    .join(' ');
  const meanR = f.nTrades > 0 ? fmt(f.netR / f.nTrades, 3) : 'n/d';
  console.log(
    `  ${f.fold}   ${f.trainStart}..${f.trainEnd}  ${f.testStart}..${f.testEnd}  ` +
      `${params.padEnd(30)}  ${String(f.nTrades).padStart(5)}  ` +
      `${fmt(f.netR).padStart(6)}  ${meanR.padStart(6)}  ${fmt(f.winRate, 1).padStart(6)}%  ` +
      `${fmt(f.profitFactor).padStart(5)}  ${fmt(f.maxDrawdown).padStart(5)}%`
  );
}
if (report.folds.length === 0) console.log(`  nessun fold misurabile: ${report.validation.reason}`);

const s = report.summary;
console.log('');
console.log(
  `Totale: fold ${report.folds.length}/${FOLDS} | trade ${s.totalTrades} | NetR medio ${fmt(s.avgNetR, 2)} | ` +
    `NetR mediano ${fmt(s.medianNetR, 2)} | fold positivi ${s.positiveFolds}/${FOLDS} | ` +
    `WinRate medio ${fmt(s.avgWinRate, 1)}% | PF medio ${fmt(s.avgProfitFactor, 2)} | MaxDD ${fmt(s.maxDrawdown, 2)}%`
);
console.log(`Gate minTestTrades: ${report.validation.gates.minTestTrades.details}`);
console.log(`Gate positiveNetRFolds: ${report.validation.gates.positiveNetRFolds.details}`);
console.log(`GATE: ${report.validation.passed ? 'superato' : `NON superato (${report.validation.reason})`}`);
