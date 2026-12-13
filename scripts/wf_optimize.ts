#!/usr/bin/env bun
/**
 * scripts/wf_optimize.ts — Sprint 6.3: ottimizzazione walk-forward a 5 parametri.
 *
 * Cosa fa: cerca i 5 parametri su TRAIN (finestra expanding) e misura i
 * parametri scelti su TEST. Ogni fold e' indipendente: `--fold=N` calcola un
 * solo fold, così quattro processi in parallelo coprono il walk-forward.
 *
 * Poi `--mode=holdout --params='{"T1_R":1.8,...}'` misura la configurazione
 * vincente sugli ultimi 20% di sedute, che nessuna grid search ha mai visto.
 *
 * Budget di calcolo dichiarato: la grid search gira su `--symbols` (default 12
 * simboli liquidi), non su 39. Il holdout finale gira sui 39 simboli.
 *
 * Ipotesi: 1% di capitale a rischio, R su stop/T1 con orizzonte 3600 s, nessun
 * costo. Deduplica come in produzione (applyEmissionGuard).
 *
 * Uso:
 *   npx tsx scripts/wf_optimize.ts --mode=fold --fold=0
 *   npx tsx scripts/wf_optimize.ts --mode=holdout --params='{"T1_R":1.8}'
 */
import { DEFAULT_TRADE_REPUBLIC_UNDERLYINGS } from '../src/data/defaultUnderlyings';
import { TRADING_PARAMS } from '../src/config/tradingParams';
import {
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
import {
  runWalkForward,
  type FoldMetrics,
  type OptimizableParam,
  type WalkForwardEvaluator,
} from './walkforward';

const OPT_SYMBOLS = [
  'ASML.AS',
  'SAP.DE',
  'SIE.DE',
  'ALV.DE',
  'AIR.PA',
  'MC.PA',
  'AAPL',
  'NVDA',
  'MSFT',
  'AMZN',
  'GOOGL',
  'META',
];

const MODE = arg('mode', 'fold');
const FOLD = Number(arg('fold', '0'));
const DAYS = Number(arg('days', '60'));
const STEP = Number(arg('step', '90'));
const FOLDS = Number(arg('folds', '4'));
const MIN_TRAIN_DAYS = Number(arg('min-train-days', '20'));
const TEST_DAYS = Number(arg('test-days', '10'));
const MIN_TEST_TRADES = Number(arg('min-test-trades', '10'));
const REFRESH = hasFlag('refresh');
const HOLDOUT_PCT = 0.2;

const PARAM_SPACE: OptimizableParam[] = [
  { name: 'T1_R', min: 1.2, max: 1.8, step: 0.6, current: TRADING_PARAMS.T1_R },
  { name: 'MIN_SCORE_EU', min: 38, max: 50, step: 12, current: TRADING_PARAMS.MIN_SCORE_EU },
  { name: 'MIN_SCORE_US', min: 48, max: 60, step: 12, current: TRADING_PARAMS.MIN_SCORE_US },
  { name: 'MIN_RVOL_EU', min: 0.8, max: 1.1, step: 0.3, current: TRADING_PARAMS.MIN_RVOL_EU },
  { name: 'MIN_RVOL_US', min: 1.0, max: 1.3, step: 0.3, current: TRADING_PARAMS.MIN_RVOL_US },
];

const parsedParams = (): Record<string, number> => {
  const raw = arg('params', '{}');
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== 'object' || value === null) return {};
    const out: Record<string, number> = {};
    for (const [key, v] of Object.entries(value)) {
      if (typeof v === 'number' && Number.isFinite(v)) out[key] = v;
    }
    return out;
  } catch {
    return {};
  }
};

const symbolsArg = arg('symbols', MODE === 'holdout' ? 'all' : OPT_SYMBOLS.join(','));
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
for (const note of [...dataset.missing, ...errors]) console.log(`nota: ${note}`);

const runWindow = (params: Record<string, number>, fromDay: string, toDay: string): FoldMetrics => {
  const restore = applyOverrides(params as Overrides);
  try {
    const points = dataset.points.filter((p) => p.day >= fromDay && p.day <= toDay);
    const rows: TradeRow[] = applyEmissionGuard(
      runEngine({ points, barsBySymbol: dataset.barsBySymbol, missing: [] })
    );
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

if (MODE === 'holdout') {
  const params = parsedParams();
  const cut = Math.max(1, Math.ceil(days.length * (1 - HOLDOUT_PCT)));
  const holdoutDays = days.slice(cut);
  const m = runWindow(params, holdoutDays[0], holdoutDays[holdoutDays.length - 1]);
  const weeks = Math.max(1, holdoutDays.length / 5);
  console.log(
    `HOLDOUT ${holdoutDays[0]}..${holdoutDays[holdoutDays.length - 1]} (${holdoutDays.length} sedute, ${SYMBOLS.length} simboli)`
  );
  console.log(`parametri ${JSON.stringify(params)}`);
  console.log(
    `trade ${m.nTrades} | trade/sett ${(m.nTrades / weeks).toFixed(1)} | NetR ${m.netR.toFixed(2)} | ` +
      `meanR ${(m.nTrades > 0 ? m.netR / m.nTrades : 0).toFixed(3)} | WR ${m.winRate.toFixed(1)}% | ` +
      `PF ${m.profitFactor.toFixed(2)} | MaxDD ${m.maxDrawdown.toFixed(2)}%`
  );
  const ok = m.netR > 0 && m.profitFactor > 1.3 && m.winRate > 50;
  console.log(`HOLDOUT: ${ok ? 'superato' : 'NON superato'} (NetR>0, PF>1.3, WR>50%)`);
  process.exit(0);
}

const space = MODE === 'baseline' ? [] : PARAM_SPACE;
const evaluate: WalkForwardEvaluator = (params, window) => runWindow(params, window.fromDay, window.toDay);

const engineData = new Map<string, { t: number; o: number; h: number; l: number; c: number; v: number }[]>();
for (const point of dataset.points) {
  const price = point.quote.currentPrice ?? 0;
  const bar = { t: point.decisionTs, o: price, h: price, l: price, c: price, v: 0 };
  const list = engineData.get(point.symbol);
  if (list === undefined) engineData.set(point.symbol, [bar]);
  else list.push(bar);
}

console.log(
  `WF optimize | mode fold ${FOLD} | simboli ${SYMBOLS.length} | ${days.length} sedute | passo ${STEP} min | ` +
    `combinazioni ${Math.pow(2, space.length)} | parametri ${space.map((p) => p.name).join(',') || 'nessuno'}`
);

const report = await runWalkForward(
  engineData,
  {
    minTrainDays: MIN_TRAIN_DAYS,
    testDays: TEST_DAYS,
    minTestTrades: MIN_TEST_TRADES,
    nFolds: FOLDS,
    metric: 'netR',
    maxParams: 5,
    onlyFold: FOLD,
  },
  space,
  evaluate
);

for (const fold of report.folds) {
  console.log(
    `fold ${fold.fold} train ${fold.trainStart}..${fold.trainEnd} test ${fold.testStart}..${fold.testEnd} ` +
      `params ${JSON.stringify(fold.params)} | trade ${fold.nTrades} NetR ${fold.netR.toFixed(2)} ` +
      `WR ${fold.winRate.toFixed(1)}% PF ${fold.profitFactor.toFixed(2)} MaxDD ${fold.maxDrawdown.toFixed(2)}%`
  );
  console.log(`JSON ${JSON.stringify({ fold: fold.fold, params: fold.params, test: { trade: fold.nTrades, netR: fold.netR, winRate: fold.winRate, profitFactor: fold.profitFactor, maxDrawdown: fold.maxDrawdown } })}`);
}
if (report.folds.length === 0) console.log(`nessun fold calcolato: ${report.validation.reason}`);
