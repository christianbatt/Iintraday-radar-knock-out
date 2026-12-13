/**
 * Test del motore walk-forward (Sprint 5 / Task 5.4).
 *
 * Nessun dato di mercato e nessuna rete: il motore è puro e il backtest è
 * iniettato. Qui si controlla il contratto pubblico, il gate invalicabile e
 * che il fold riporti l'esito del TEST, mai quello del train. Senza valutatore
 * la validazione deve fallire: un report vuoto non può autorizzare cambi di
 * parametri.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_WALKFORWARD_CONFIG,
  DEFAULT_PARAM_SPACE,
  runWalkForward,
  validateWalkForwardResults,
  type FoldMetrics,
  type OptimizableParam,
  type WalkForwardBar,
  type WalkForwardConfig,
  type WalkForwardWindow,
  type FoldResult,
  type WalkForwardReport,
} from '../../../scripts/walkforward';

const DAY_SEC = 86_400;
const START = Date.UTC(2026, 0, 1) / 1000;

/** 40 sedute, una barra al giorno: solo le date servono allo split. */
function daysData(count = 40): Map<string, WalkForwardBar[]> {
  const bars: WalkForwardBar[] = [];
  for (let i = 0; i < count; i += 1) {
    bars.push({ t: START + i * DAY_SEC, o: 100, h: 101, l: 99, c: 100, v: 1000 });
  }
  return new Map([['ASML.AS', bars]]);
}

function config(overrides: Partial<WalkForwardConfig> = {}): WalkForwardConfig {
  return {
    minTrainDays: 10,
    testDays: 5,
    minTestTrades: 2,
    nFolds: 2,
    metric: 'netR',
    maxParams: 5,
    ...overrides,
  };
}

function metrics(overrides: Partial<FoldMetrics> = {}): FoldMetrics {
  return {
    netR: 3,
    grossR: 3.2,
    winRate: 55,
    profitFactor: 1.4,
    maxDrawdown: 3,
    nTrades: 25,
    expiredRate: 10,
    avgHoldMinutes: 45,
    ...overrides,
  };
}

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

test('walk-forward: senza valutatore -> 0 fold e gate chiuso', async () => {
  const report = await runWalkForward(daysData(1), DEFAULT_WALKFORWARD_CONFIG, [
    { name: 'T1_R', min: 1, max: 1.5, step: 0.5, current: 1 },
  ]);

  assert.equal(report.folds.length, 0);
  assert.equal(report.summary.totalTrades, 0);
  assert.equal(report.validation.passed, false);
  assert.match(report.validation.reason, /senza valutatore/);
  assert.equal(report.validation.gates.minTestTrades.passed, false);
});

test('walk-forward: il valutatore riceve train espanso e test separato', async () => {
  const seen: WalkForwardWindow[] = [];
  const params: OptimizableParam[] = [
    { name: 'A', min: 1, max: 2, step: 1, current: 1 },
    { name: 'B', min: 0.5, max: 0.5, step: 0.1, current: 0.5 },
  ];
  const evaluate = (_p: Record<string, number>, window: WalkForwardWindow): FoldMetrics => {
    seen.push(window);
    return metrics();
  };

  const report = await runWalkForward(daysData(40), config(), params, evaluate);

  // 2 combinazioni x 2 fold sul train + 1 test per fold.
  assert.equal(seen.length, 2 * 2 + 2);
  assert.equal(report.folds.length, 2);
  assert.equal(report.folds[0].trainStart, '2026-01-01');
  assert.equal(report.folds[0].trainEnd, '2026-01-10');
  assert.equal(report.folds[0].testStart, '2026-01-11');
  assert.equal(report.folds[0].testEnd, '2026-01-15');
  // Fold 2: il train cresce, il test resta di 5 sedute e non torna indietro.
  assert.equal(report.folds[1].trainEnd, '2026-01-15');
  assert.equal(report.folds[1].testStart, '2026-01-16');
  assert.equal(report.folds[1].testEnd, '2026-01-20');
  assert.equal(report.summary.totalTrades, 50);
});

test('walk-forward: vince il parametro migliore su train, il fold riporta il test', async () => {
  const testWindows = new Set(['2026-01-11', '2026-01-16']);
  const evaluate = (params: Record<string, number>, window: WalkForwardWindow): FoldMetrics =>
    testWindows.has(window.fromDay)
      ? metrics({ netR: 100, nTrades: 30 })
      : metrics({ netR: params.GAIN });

  const report = await runWalkForward(
    daysData(40),
    config(),
    [{ name: 'GAIN', min: 1, max: 2, step: 1, current: 1 }],
    evaluate
  );

  assert.equal(report.folds.length, 2);
  for (const f of report.folds) {
    assert.equal(f.params.GAIN, 2, 'parametro scelto sul train');
    assert.equal(f.netR, 100, 'netR del fold = esito del TEST');
    assert.equal(f.nTrades, 30);
  }
  assert.equal(report.summary.positiveFolds, 2);
  assert.equal(report.validation.passed, true);
});

test('walk-forward: un fold sotto minTestTrades chiude il gate', async () => {
  const report = await runWalkForward(
    daysData(40),
    config({ minTestTrades: 20 }),
    [{ name: 'GAIN', min: 1, max: 1, step: 1, current: 1 }],
    () => metrics({ netR: 5, nTrades: 19 })
  );

  assert.equal(report.folds.length, 2);
  assert.equal(report.validation.passed, false);
  assert.equal(report.validation.gates.minTestTrades.passed, false);
  assert.match(report.validation.reason, /minTestTrades/);
});

test('walk-forward: lo stesso input produce lo stesso report', async () => {
  const params: OptimizableParam[] = [{ name: 'GAIN', min: 1, max: 3, step: 1, current: 1 }];
  const evaluate = (p: Record<string, number>, w: WalkForwardWindow): FoldMetrics =>
    metrics({ netR: p.GAIN * (w.fromDay === '2026-01-11' ? 2 : 1) });

  const first = await runWalkForward(daysData(40), config(), params, evaluate);
  const second = await runWalkForward(daysData(40), config(), params, evaluate);

  assert.deepEqual(first.folds, second.folds);
  assert.deepEqual(first.summary, second.summary);
});

test('walk-forward: uno spazio parametri troppo grande si ferma prima di girare', async () => {
  await assert.rejects(
    () =>
      runWalkForward(
        daysData(40),
        config(),
        [{ name: 'X', min: 0, max: 1000, step: 1, current: 0 }],
        () => metrics()
      ),
    /Troppe combinazioni di parametri/
  );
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
