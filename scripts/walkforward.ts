/**
 * scripts/walkforward.ts — Walk-Forward Expanding Window Engine
 *
 * Sprint 1: skeleton con gate invalicabile `minTestTrades`.
 * Sprint 2: implementazione completa della logica di ottimizzazione.
 *
 * Il motore è puro: nessun I/O, nessuna rete, nessun `Date.now()`. Riceve le
 * barre già caricate e restituisce un report. Finché la logica non è scritta,
 * `runWalkForward` restituisce un report con zero fold, e
 * `validateWalkForwardResults` lo dichiara NON superato: il gate resta chiuso
 * invece di dare un via libera senza dati.
 */

/** Barra 5 minuti: stessa forma di `Bar5m` di `scripts/headless_pipeline.ts`. */
type WalkForwardBar = { t: number; o: number; h: number; l: number; c: number; v: number };

export interface WalkForwardConfig {
  minTrainDays: number;
  testDays: number;
  minTestTrades: number; // GATE INVALICABILE: ≥20 trade emessi per fold
  nFolds: number;
  metric: 'netR' | 'grossR' | 'sharpe' | 'profitFactor';
  maxParams: number;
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

/**
 * Esegue walk-forward expanding window.
 *
 * @param data Map<ticker, Bar5m[]> - dati storici per simbolo
 * @param config Configurazione walk-forward
 * @param paramSpace Spazio parametri ottimizzabili (max 5 per regola)
 * @returns WalkForwardReport completo
 *
 * ALGORITMO (da implementare Sprint 2):
 * 1. Ordina tutte le barre cronologicamente per ticker
 * 2. Calcola split size = (totale giorni - minTrainDays) / nFolds
 * 3. Per ogni fold i = 0..nFolds-1:
 *    - Train: giorni 0 .. minTrainDays + i*splitSize
 *    - Test: giorni trainEnd .. trainEnd + testDays
 *    - Grid search su paramSpace usando train data
 *    - Valuta best params su test data
 *    - Registra FoldResult
 * 4. Calcola summary e validation
 * 5. Se validation.failed -> NO_CHANGES_NEEDED
 */
export async function runWalkForward(
  data: Map<string, WalkForwardBar[]>,
  config: WalkForwardConfig = DEFAULT_WALKFORWARD_CONFIG,
  paramSpace: OptimizableParam[] = []
): Promise<WalkForwardReport> {
  // VALIDAZIONE INPUT
  if (paramSpace.length > config.maxParams) {
    throw new Error(
      `Troppi parametri ottimizzabili: ${paramSpace.length} > maxParams ${config.maxParams}`
    );
  }

  // TODO: [SPRINT-2] Implementare logica completa: split temporale, grid search
  // su train, valutazione su test, riempimento di `folds`.
  let ticks = 0;
  for (const bars of data.values()) ticks += bars.length;

  // Nessun fold: il report lo dichiara, così il gate non può passare per vuoto.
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
      reason: `Walk-forward not implemented yet (Sprint 2): ${ticks} barre ricevute, 0 fold eseguiti`,
      gates: {
        minTestTrades: { passed: false, details: 'No folds executed' },
        positiveNetRFolds: { passed: false, details: 'No folds executed' },
      },
    },
  };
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
