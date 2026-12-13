/**
 * Test del motore walk-forward (Sprint 1: skeleton + gate).
 *
 * Nessun dato di mercato e nessuna rete: il motore è puro e qui si controlla
 * solo il contratto pubblico e il comportamento dei gate. Lo skeleton non
 * esegue fold, quindi la validazione deve fallire: un report vuoto non può
 * autorizzare cambi di parametri.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_WALKFORWARD_CONFIG,
  DEFAULT_PARAM_SPACE,
  runWalkForward,
  validateWalkForwardResults,
  type FoldResult,
  type WalkForwardReport,
} from '../../../scripts/walkforward';

function fold(overrides: Partial<FoldResult> = {}): FoldResult {
  return {
    fold: 1,
    trainStart: '2026-01-05',
    trainEnd: '2026-03-06',
    testStart: '2026-03-09',
    testEnd: '2026-04-03',
    params: { T1_R: 1.35 },
    netR: 1,
    grossR: 1.2,
    winRate: 55,
    profitFactor: 1.4,
    maxDrawdown: 3,
    nTrades: 25,
    expiredRate: 10,
    avgHoldMinutes: 45,
    ...overrides,
  };
}

function reportWith(folds: FoldResult[]): WalkForwardReport {
  return {
    config: DEFAULT_WALKFORWARD_CONFIG,
    folds,
    summary: {
      avgNetR: 0,
      medianNetR: 0,
      positiveFolds: folds.filter((f) => f.netR > 0).length,
      totalFolds: DEFAULT_WALKFORWARD_CONFIG.nFolds,
      avgWinRate: 0,
      avgProfitFactor: 0,
      maxDrawdown: 0,
      totalTrades: folds.reduce((sum, f) => sum + f.nTrades, 0),
    },
    validation: {
      passed: false,
      reason: '',
      gates: {
        minTestTrades: { passed: false, details: '' },
        positiveNetRFolds: { passed: false, details: '' },
      },
    },
  };
}

test('walk-forward: la configurazione di default chiede 20 trade per fold e 4 fold', () => {
  assert.equal(DEFAULT_WALKFORWARD_CONFIG.minTestTrades, 20);
  assert.equal(DEFAULT_WALKFORWARD_CONFIG.nFolds, 4);
  assert.equal(DEFAULT_WALKFORWARD_CONFIG.metric, 'netR');
  assert.ok(DEFAULT_PARAM_SPACE.length <= DEFAULT_WALKFORWARD_CONFIG.maxParams);
});

test('walk-forward: più parametri di maxParams -> errore', async () => {
  const tooMany = [
    ...DEFAULT_PARAM_SPACE,
    { name: 'EXTRA', min: 0, max: 1, step: 0.1, current: 0.5 },
  ];
  await assert.rejects(
    () => runWalkForward(new Map(), DEFAULT_WALKFORWARD_CONFIG, tooMany),
    /Troppi parametri ottimizzabili/
  );
});

test('walk-forward: lo skeleton non esegue fold e la validazione fallisce', async () => {
  const data = new Map([
    ['ASML.AS', [{ t: 1, o: 100, h: 101, l: 99, c: 100, v: 1000 }]],
  ]);
  const report = await runWalkForward(data, DEFAULT_WALKFORWARD_CONFIG, DEFAULT_PARAM_SPACE);

  assert.equal(report.folds.length, 0);
  assert.equal(report.summary.totalTrades, 0);
  assert.equal(report.validation.passed, false);
  assert.match(report.validation.reason, /Sprint 2/);
  assert.equal(report.validation.gates.minTestTrades.passed, false);

  const validation = validateWalkForwardResults(report);
  assert.equal(validation.passed, false);
  assert.equal(validation.reason, 'Nessun fold eseguito');
});

test('walk-forward: quattro fold buoni -> validazione superata', () => {
  const folds = [fold({ fold: 1 }), fold({ fold: 2 }), fold({ fold: 3 }), fold({ fold: 4 })];
  const validation = validateWalkForwardResults(reportWith(folds));

  assert.equal(validation.passed, true);
  assert.equal(validation.gates.minTestTrades.passed, true);
  assert.equal(validation.gates.positiveNetRFolds.passed, true);
  assert.match(validation.reason, /passed/);
});

test('walk-forward: un fold sotto 20 trade chiude il gate', () => {
  const folds = [fold({ fold: 1 }), fold({ fold: 2, nTrades: 19 }), fold({ fold: 3 }), fold({ fold: 4 })];
  const validation = validateWalkForwardResults(reportWith(folds));

  assert.equal(validation.passed, false);
  assert.equal(validation.gates.minTestTrades.passed, false);
  assert.match(validation.gates.minTestTrades.details, /1\/4 fold sotto soglia/);
  assert.match(validation.reason, /minTestTrades/);
});

test('walk-forward: meno del 75% dei fold positivi chiude il gate', () => {
  const folds = [
    fold({ fold: 1, netR: -1 }),
    fold({ fold: 2, netR: -0.5 }),
    fold({ fold: 3 }),
    fold({ fold: 4 }),
  ];
  const validation = validateWalkForwardResults(reportWith(folds));

  assert.equal(validation.passed, false);
  assert.equal(validation.gates.minTestTrades.passed, true);
  assert.equal(validation.gates.positiveNetRFolds.passed, false);
  assert.match(validation.gates.positiveNetRFolds.details, /2\/4 fold con netR > 0 \(richiesti: 3\)/);
});
