/**
 * scripts/walkforward.ts — Walk-Forward Expanding Window Engine
 *
 * Sprint 1: skeleton con gate invalicabile `minTestTrades`.
 * Sprint 5 (Task 5.4): motore reale. Il motore e' puro: nessun I/O, nessuna
 * rete, nessun `Date.now()`. Riceve le barre gia' caricate e un valutatore
 * iniettato (`WalkForwardEvaluator`) che esegue il backtest REALE sulla
 * finestra richiesta. Senza valutatore il report resta a zero fold e la
 * validazione fallisce: un report vuoto non puo' autorizzare cambi di parametri.
 *
 * Algoritmo (expanding window):
 * 1. Le sedute sono le date UTC delle barre (`t` in secondi unix), ordinate.
 * 2. Fold i: train = sedute [0, minTrainDays + i*testDays), test = le
 *    `testDays` sedute successive. Il train cresce a ogni fold, il test non
 *    entra mai nel train.
 * 3. Grid search su train: prodotto cartesiano di `paramSpace` (max 500
 *    combinazioni), vince la metrica `config.metric` piu' alta.
 * 4. Il fold riporta l'esito del TEST con i parametri scelti su train.
 */

/** Barra 5 minuti: stessa forma di `Bar5m` di `scripts/headless_pipeline.ts`. */
export type WalkForwardBar = { t: number; o: number; h: number; l: number; c: number; v: number };

export interface WalkForwardConfig {
  minTrainDays: number;
  testDays: number;
  minTestTrades: number; // GATE INVALICABILE: ≥20 trade emessi per fold
  nFolds: number;
  metric: 'netR' | 'grossR' | 'sharpe' | 'profitFactor';
  maxParams: number;
  /**
   * Esegue solo il fold indicato (0-based). Serve a dividere un walk-forward
   * costoso su piu' processi: ogni processo calcola un fold e i risultati si
   * uniscono fuori dal motore. La validazione dei gate va fatta sul report
   * unito, non su un fold singolo.
   */
  onlyFold?: number;
}

export const DEFAULT_WALKFORWARD_CONFIG: WalkForwardConfig = {
  minTrainDays: 60,
  testDays: 20,
  minTestTrades: 20,
  nFolds: 4,
  metric: 'netR',
  maxParams: 5,
};

export interface OptimizableParam {
  name: string;
  min: number;
  max: number;
  step: number;
  current: number;
}

/** Esito di un backtest su una finestra: stessa forma dei campi di FoldResult. */
export interface FoldMetrics {
  netR: number;
  grossR: number;
  winRate: number;
  profitFactor: number;
  maxDrawdown: number;
  nTrades: number;
  expiredRate: number;
  avgHoldMinutes: number;
}

/** Finestra di valutazione: sedute da `fromDay` a `toDay` comprese (YYYY-MM-DD). */
export interface WalkForwardWindow {
  fromDay: string;
  toDay: string;
  bars: Map<string, WalkForwardBar[]>;
}

/** Backtest iniettato: esegue la pipeline reale (o un finto) su una finestra. */
export type WalkForwardEvaluator = (
  params: Record<string, number>,
  window: WalkForwardWindow
) => FoldMetrics;

export interface FoldResult {
  fold: number;
  trainStart: string; // ISO date
  trainEnd: string;
  testStart: string;
  testEnd: string;
  params: Record<string, number>; // parametri ottimizzati su train
  netR: number;
  grossR: number;
  winRate: number;
  profitFactor: number;
  maxDrawdown: number;
  nTrades: number;
  expiredRate: number;
  avgHoldMinutes: number;
}

export interface WalkForwardReport {
  config: WalkForwardConfig;
  folds: FoldResult[];
  summary: {
    avgNetR: number;
    medianNetR: number;
    positiveFolds: number;
    totalFolds: number;
    avgWinRate: number;
    avgProfitFactor: number;
    maxDrawdown: number;
    totalTrades: number;
  };
  validation: ValidationResult;
}

export interface ValidationResult {
  passed: boolean;
  reason: string;
  gates: {
    minTestTrades: { passed: boolean; details: string };
    positiveNetRFolds: { passed: boolean; details: string };
  };
}

/** Limite dichiarato del grid search: oltre, il run non e' piu' economico. */
export const MAX_GRID_COMBINATIONS = 500;

/** Giorno UTC della barra. `t` e' in secondi unix, come in tutto il repo. */
function dayOf(ts: number): string {
  return new Date(ts * 1000).toISOString().slice(0, 10);
}

/** Valori discreti di un parametro: min, min+step, ... max (arrotondati). */
function valuesOf(param: OptimizableParam): number[] {
  const out: number[] = [];
  if (!(param.step > 0) || param.max < param.min) {
    return [param.current];
  }
  const count = Math.floor((param.max - param.min) / param.step + 1e-9);
  for (let i = 0; i <= count; i += 1) {
    out.push(Number((param.min + i * param.step).toFixed(6)));
  }
  return out;
}

/** Prodotto cartesiano dello spazio parametri, in ordine deterministico. */
export function buildGrid(paramSpace: readonly OptimizableParam[]): Array<Record<string, number>> {
  let combos: Array<Record<string, number>> = [{}];
  for (const param of paramSpace) {
    const values = valuesOf(param);
    const next: Array<Record<string, number>> = [];
    for (const combo of combos) {
      for (const value of values) next.push({ ...combo, [param.name]: value });
    }
    combos = next;
    if (combos.length > MAX_GRID_COMBINATIONS) {
      throw new Error(
        `Troppe combinazioni di parametri: > ${MAX_GRID_COMBINATIONS}. Riduci lo spazio o usa uno step piu' grande.`
      );
    }
  }
  return combos;
}

/** Distanza normalizzata dai valori `current`: serve al tie-break. */
function distanceToCurrent(
  params: Record<string, number>,
  paramSpace: readonly OptimizableParam[]
): number {
  let sum = 0;
  for (const param of paramSpace) {
    const value = params[param.name];
    if (value === undefined) continue;
    const span = Math.max(Math.abs(param.max - param.min), param.step, 1e-9);
    sum += Math.abs(value - param.current) / span;
  }
  return sum;
}

/** Metrica del fold; `sharpe` non e' fra i campi misurati: ricade su netR. */
function metricValue(metrics: FoldMetrics, metric: WalkForwardConfig['metric']): number {
  switch (metric) {
    case 'grossR':
      return metrics.grossR;
    case 'profitFactor':
      return metrics.profitFactor;
    case 'netR':
    case 'sharpe':
    default:
      return metrics.netR;
  }
}

/** Rende esplicito un valutatore che restituisce NaN invece di un numero. */
function sanitize(metrics: FoldMetrics, context: string): FoldMetrics {
  const keys: Array<keyof FoldMetrics> = [
    'netR',
    'grossR',
    'winRate',
    'profitFactor',
    'maxDrawdown',
    'nTrades',
    'expiredRate',
    'avgHoldMinutes',
  ];
  for (const key of keys) {
    if (!Number.isFinite(metrics[key])) {
      throw new Error(`Valutatore walk-forward: "${key}" non finito (${context})`);
    }
  }
  return metrics;
}

/** Barre di tutte le sedute in [fromDay, toDay], per simbolo. */
function windowOf(
  data: Map<string, WalkForwardBar[]>,
  fromDay: string,
  toDay: string
): WalkForwardWindow {
  const bars = new Map<string, WalkForwardBar[]>();
  for (const [symbol, series] of data) {
    bars.set(
      symbol,
      series.filter((bar) => {
        const day = dayOf(bar.t);
        return day >= fromDay && day <= toDay;
      })
    );
  }
  return { fromDay, toDay, bars };
}

function emptyReport(config: WalkForwardConfig, reason: string): WalkForwardReport {
  return {
    config,
    folds: [],
    summary: {
      avgNetR: 0,
      medianNetR: 0,
      positiveFolds: 0,
      totalFolds: config.nFolds,
      avgWinRate: 0,
      avgProfitFactor: 0,
      maxDrawdown: 0,
      totalTrades: 0,
    },
    validation: {
      passed: false,
      reason,
      gates: {
        minTestTrades: { passed: false, details: 'No folds executed' },
        positiveNetRFolds: { passed: false, details: 'No folds executed' },
      },
    },
  };
}

/** Mediana di una lista non vuota. */
function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

/**
 * Esegue walk-forward expanding window.
 *
 * @param data Map<ticker, Bar5m[]> - dati storici per simbolo (`t` in secondi)
 * @param config Configurazione walk-forward
 * @param paramSpace Spazio parametri ottimizzabili (max 5 per regola)
 * @param evaluate Backtest iniettato; senza, il report resta a zero fold
 * @returns WalkForwardReport completo
 */
export async function runWalkForward(
  data: Map<string, WalkForwardBar[]>,
  config: WalkForwardConfig = DEFAULT_WALKFORWARD_CONFIG,
  paramSpace: OptimizableParam[] = [],
  evaluate?: WalkForwardEvaluator
): Promise<WalkForwardReport> {
  // VALIDAZIONE INPUT
  if (paramSpace.length > config.maxParams) {
    throw new Error(
      `Troppi parametri ottimizzabili: ${paramSpace.length} > maxParams ${config.maxParams}`
    );
  }

  let ticks = 0;
  for (const bars of data.values()) ticks += bars.length;

  if (evaluate === undefined) {
    return emptyReport(
      config,
      `Walk-forward senza valutatore: ${ticks} barre ricevute, 0 fold eseguiti`
    );
  }

  // Lo spazio di default e' troppo grande per un prodotto cartesiano: il
  // controllo scatta solo quando c'e' davvero un valutatore da eseguire.
  const grid = buildGrid(paramSpace);

  const days = [...new Set([...data.values()].flatMap((bars) => bars.map((bar) => dayOf(bar.t))))]
    .sort();
  if (days.length === 0) {
    return emptyReport(config, 'Walk-forward senza barre: 0 sedute, 0 fold eseguiti');
  }

  const folds: FoldResult[] = [];
  for (let i = 0; i < config.nFolds; i += 1) {
    if (config.onlyFold !== undefined && i !== config.onlyFold) continue;
    const trainEndIdx = config.minTrainDays + i * config.testDays;
    // Senza sedute di test non esiste un fold misurabile: non si inventa nulla.
    if (trainEndIdx <= 0 || trainEndIdx >= days.length) continue;
    const trainDays = days.slice(0, trainEndIdx);
    const testDays = days.slice(trainEndIdx, trainEndIdx + config.testDays);
    if (trainDays.length === 0 || testDays.length === 0) continue;

    const trainWindow = windowOf(data, trainDays[0], trainDays[trainDays.length - 1]);
    const testWindow = windowOf(data, testDays[0], testDays[testDays.length - 1]);
    const context = `fold ${i + 1}`;

    // Grid search su TRAIN: vince la metrica piu' alta, il pareggio va al
    // valore piu' vicino al `current` (deterministico).
    let bestParams: Record<string, number> = grid[0];
    let bestMetrics = sanitize(evaluate(grid[0], trainWindow), `${context} train`);
    let bestScore = metricValue(bestMetrics, config.metric);
    let bestDistance = distanceToCurrent(grid[0], paramSpace);
    for (let c = 1; c < grid.length; c += 1) {
      const params = grid[c];
      const metrics = sanitize(evaluate(params, trainWindow), `${context} train`);
      const score = metricValue(metrics, config.metric);
      const distance = distanceToCurrent(params, paramSpace);
      const better =
        score > bestScore + 1e-9 || (Math.abs(score - bestScore) <= 1e-9 && distance < bestDistance - 1e-12);
      if (better) {
        bestParams = params;
        bestMetrics = metrics;
        bestScore = score;
        bestDistance = distance;
      }
    }

    // Il fold riporta SOLO l'esito del test.
    const testMetrics = sanitize(evaluate(bestParams, testWindow), `${context} test`);
    folds.push({
      fold: i + 1,
      trainStart: trainDays[0],
      trainEnd: trainDays[trainDays.length - 1],
      testStart: testDays[0],
      testEnd: testDays[testDays.length - 1],
      params: { ...bestParams },
      netR: testMetrics.netR,
      grossR: testMetrics.grossR,
      winRate: testMetrics.winRate,
      profitFactor: testMetrics.profitFactor,
      maxDrawdown: testMetrics.maxDrawdown,
      nTrades: testMetrics.nTrades,
      expiredRate: testMetrics.expiredRate,
      avgHoldMinutes: testMetrics.avgHoldMinutes,
    });
  }

  const nets = folds.map((f) => f.netR);
  const summary: WalkForwardReport['summary'] = {
    avgNetR: nets.length > 0 ? nets.reduce((a, b) => a + b, 0) / nets.length : 0,
    medianNetR: median(nets),
    positiveFolds: folds.filter((f) => f.netR > 0).length,
    totalFolds: config.nFolds,
    avgWinRate:
      folds.length > 0 ? folds.reduce((a, f) => a + f.winRate, 0) / folds.length : 0,
    avgProfitFactor:
      folds.length > 0 ? folds.reduce((a, f) => a + f.profitFactor, 0) / folds.length : 0,
    maxDrawdown: folds.length > 0 ? Math.max(...folds.map((f) => f.maxDrawdown)) : 0,
    totalTrades: folds.reduce((a, f) => a + f.nTrades, 0),
  };

  const report: WalkForwardReport = {
    config,
    folds,
    summary,
    validation: {
      passed: false,
      reason: '',
      gates: {
        minTestTrades: { passed: false, details: '' },
        positiveNetRFolds: { passed: false, details: '' },
      },
    },
  };
  report.validation = validateWalkForwardResults(report);

  if (folds.length === 0) {
    report.validation = emptyReport(
      config,
      `Walk-forward senza sedute sufficienti: ${days.length} sedute, minTrainDays ${config.minTrainDays} + ${config.testDays} di test per fold`
    ).validation;
  }
  return report;
}

/**
 * Valida risultati walk-forward contro gate invalicabili.
 *
 * GATE 1 (invalicabile): Ogni fold deve avere ≥ minTestTrades trade emessi
 * GATE 2: Almeno 75% dei fold devono avere netR > 0
 *
 * @returns ValidationResult con passed=true solo se TUTTI i gate passano
 */
export function validateWalkForwardResults(report: WalkForwardReport): ValidationResult {
  const { config, folds } = report;

  if (folds.length === 0) {
    return {
      passed: false,
      reason: 'Nessun fold eseguito',
      gates: {
        minTestTrades: { passed: false, details: '0 fold eseguiti' },
        positiveNetRFolds: { passed: false, details: '0 fold eseguiti' },
      },
    };
  }

  // Gate 1: minTestTrades per OGNI fold
  const minTradesFailures = folds.filter((f) => f.nTrades < config.minTestTrades);
  const minTradesPassed = minTradesFailures.length === 0;

  // Gate 2: netR > 0 in almeno 75% fold
  const positiveFolds = folds.filter((f) => f.netR > 0).length;
  const requiredPositive = Math.ceil(config.nFolds * 0.75);
  const positivePassed = positiveFolds >= requiredPositive;

  const passed = minTradesPassed && positivePassed;

  return {
    passed,
    reason: passed
      ? 'Walk-forward validation passed'
      : `Gate falliti: ${!minTradesPassed ? 'minTestTrades ' : ''}${
          !positivePassed ? 'positiveNetRFolds' : ''
        }`.trim(),
    gates: {
      minTestTrades: {
        passed: minTradesPassed,
        details: minTradesPassed
          ? `Tutti ${folds.length} fold hanno ≥ ${config.minTestTrades} trade`
          : `${minTradesFailures.length}/${folds.length} fold sotto soglia (min: ${config.minTestTrades})`,
      },
      positiveNetRFolds: {
        passed: positivePassed,
        details: `${positiveFolds}/${config.nFolds} fold con netR > 0 (richiesti: ${requiredPositive})`,
      },
    },
  };
}

/**
 * Parametri ottimizzabili di default per la strategia knock-out.
 * Rispetta maxParams = 5.
 */
export const DEFAULT_PARAM_SPACE: OptimizableParam[] = [
  { name: 'T1_R', min: 1.0, max: 2.0, step: 0.05, current: 1.35 },
  { name: 'MIN_SCORE_EU', min: 50, max: 80, step: 5, current: 60 },
  { name: 'MIN_SCORE_US', min: 60, max: 90, step: 5, current: 70 },
  { name: 'MIN_RVOL_EU', min: 0.8, max: 1.5, step: 0.05, current: 1.1 },
  { name: 'MIN_RVOL_US', min: 1.0, max: 1.8, step: 0.05, current: 1.4 },
];
