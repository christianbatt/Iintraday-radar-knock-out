/**
 * Sprint 7 — test del dataset ML, del modello, del trainer e del serving.
 * Nessun dato di mercato e nessuna rete: solo funzioni pure.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  correlationFilter,
  selectFeatures,
  temporalSplit,
  type MLSample,
} from '../../ml/dataset';
import {
  DEFAULT_GBDT_CONFIG,
  deserializeModel,
  featureImportance,
  predictGBDT,
  serializeModel,
  trainGBDT,
} from '../../ml/gbdt';
import { trainWalkForward, simulateMetrics } from '../../ml/trainer';
import { FeatureStore, measureLatency, scoreModel } from '../../ml/feature_store';
import { ML_FEATURE_NAMES, extractFeatures } from '../../ml/features';
import type { RawQuoteData, SetupIndicators } from '../../types/radar';

function makeQuote(overrides: Partial<RawQuoteData> = {}): RawQuoteData {
  return {
    ticker: 'SAP.DE',
    name: 'SAP',
    market: 'EU',
    currency: 'EUR',
    prevClose: 100,
    currentPrice: 101,
    preMarketPrice: 101,
    prevHigh: 101,
    prevLow: 99,
    preMarketHigh: 101.2,
    preMarketLow: 99.8,
    preMarketVolume: 100_000,
    todayOpen: 100.2,
    todayHigh: 101.5,
    todayLow: 99.5,
    vwap: 100.6,
    avgVolume20d: 5_000_000,
    atr14: 1,
    adr14: 3,
    liqEur20d: 500_000_000,
    orbHigh: 100.8,
    orbLow: 99.7,
    completedBarsCount: 20,
    gapPercent: 0.6,
    rvol: 1.7,
    rsi5m: 55,
    vwapState: {
      state: 'ABOVE',
      distAtr: 0.4,
      slopeAtr: 0.1,
      coverage: 1,
      volumeRatio: 1.6,
      flags: [],
      vwapLevel: 100.6,
    },
    setupIndicators: {
      barsUsed: 80,
      atr: { value: 1, status: 'OK', reason: null },
      supertrend: { status: 'OK', reason: null, direction: 1, barsSinceFlip: 3, value: 100.4 },
      adx: { status: 'OK', reason: null, value: 27, plusDI: 28, minusDI: 18 },
      stochRsi: { status: 'OK', reason: null, k: 62, d: 58, lastCross: 'LONG', barsSinceCross: 2 },
      psar: { status: 'OK', reason: null, value: 100.1, direction: 1, barsSinceFlip: 4 },
    } satisfies SetupIndicators,
    timestamp: '2026-12-01T10:30:00.000Z',
    source: 'test',
    ...overrides,
  };
}

function makeBars(count = 40): { t: number; o: number; h: number; l: number; c: number; v: number }[] {
  return Array.from({ length: count }, (_, i) => {
    const c = 100 + i * 0.02;
    return { t: 1_760_000_000 + i * 300, o: c, h: c + 0.05, l: c - 0.05, c, v: 1000 };
  });
}

function makeSamples(nDays: number, perDay: number): MLSample[] {
  const samples: MLSample[] = [];
  for (let d = 0; d < nDays; d += 1) {
    for (let i = 0; i < perDay; i += 1) {
      const x0 = (i % 7) / 7;
      const x1 = (d % 5) / 5;
      samples.push({
        symbol: `S${i}`,
        day: `2026-09-${String(d + 1).padStart(2, '0')}`,
        decisionTs: 1_760_000_000 + d * 86_400 + i * 60,
        features: [x0, x1, x0 * x1],
        label: 2 * x0 - x1,
        emitted: x0 > 0.5,
      });
    }
  }
  return samples;
}

// ------------------------------------------------------------- dataset / split --
test('split temporale: nessuna seduta finisce in entrambi i lati', () => {
  const samples = makeSamples(10, 3);
  const { train, test } = temporalSplit(samples, 0.8);
  const trainDays = new Set(train.map((s) => s.day));
  const testDays = new Set(test.map((s) => s.day));
  for (const day of testDays) assert.ok(!trainDays.has(day), `seduta ${day} in entrambi i lati`);
  assert.ok(train.length > 0 && test.length > 0);
});

test('filtro di correlazione: la colonna duplicata viene scartata', () => {
  const X = Array.from({ length: 30 }, (_, i) => [i, i * 2, i % 3]);
  const { keep, dropped } = correlationFilter(X, 0.95);
  assert.deepEqual(keep, [0, 2]);
  assert.equal(dropped[0].dropped, 1);
  assert.equal(dropped[0].with, 0);
});

test('selezione feature: scarta la colonna costante e tiene le utili', () => {
  const X = Array.from({ length: 60 }, (_, i) => [i % 5, 7, (i % 2 === 0 ? 1 : 0)]);
  const y = X.map((row) => row[0] * 0.5);
  const selection = selectFeatures(X, y, ['a', 'costante', 'b'], { maxFeatures: 2 });
  assert.ok(!selection.selectedIdx.includes(1), 'la costante non entra');
  assert.ok(selection.selectedIdx.includes(0));
});

// ------------------------------------------------------------------- modello --
test('GBDT: impara una relazione lineare e sopravvive alla serializzazione', () => {
  const X: number[][] = [];
  const y: number[] = [];
  for (let i = 0; i < 400; i += 1) {
    const a = (i % 20) / 20;
    const b = Math.floor(i / 20) / 20;
    X.push([a, b]);
    y.push(2 * a - b);
  }
  const model = trainGBDT(X, y, { ...DEFAULT_GBDT_CONFIG, trees: 60, maxDepth: 3, minSamplesLeaf: 10 });
  let sq = 0;
  for (let i = 0; i < X.length; i += 1) sq += (y[i] - predictGBDT(model, X[i])) ** 2;
  const rmse = Math.sqrt(sq / X.length);
  assert.ok(rmse < 0.15, `RMSE ${rmse}`);

  const roundTrip = deserializeModel(serializeModel(model));
  assert.equal(predictGBDT(roundTrip, X[0]), predictGBDT(model, X[0]));

  const importance = featureImportance(model);
  assert.equal(importance.length, 2);
  assert.ok(importance[0] > 0, 'la feature a spiega il segnale');
});

test('GBDT: determinismo con lo stesso seed', () => {
  const X = Array.from({ length: 100 }, (_, i) => [i % 7, i % 11]);
  const y = X.map((row) => row[0] - row[1] * 0.5);
  const a = trainGBDT(X, y, { ...DEFAULT_GBDT_CONFIG, trees: 20, subsample: 0.8 });
  const b = trainGBDT(X, y, { ...DEFAULT_GBDT_CONFIG, trees: 20, subsample: 0.8 });
  assert.equal(predictGBDT(a, X[3]), predictGBDT(b, X[3]));
});

// ------------------------------------------------------------------- trainer --
test('trainer: il walk-forward produce fold in ordine temporale', () => {
  const samples = makeSamples(20, 8);
  const result = trainWalkForward(samples, { folds: 3, initialTrainDays: 5 });
  assert.ok(result.folds.length > 0, 'almeno un fold');
  let previousEnd = '';
  for (const fold of result.folds) {
    assert.ok(fold.trainDays[0] <= fold.testDays[0], 'train prima del test');
    assert.ok(fold.testDays[0] > previousEnd, 'fold in ordine');
    previousEnd = fold.testDays[1];
    assert.ok(fold.features.length > 0);
  }
});

test('trainer: simulateMetrics conta una entrata per simbolo e seduta', () => {
  const samples: MLSample[] = [
    { symbol: 'A', day: '2026-09-01', decisionTs: 3, features: [1], label: 1, emitted: true },
    { symbol: 'A', day: '2026-09-01', decisionTs: 4, features: [1], label: 1, emitted: true },
    { symbol: 'B', day: '2026-09-01', decisionTs: 5, features: [1], label: -1, emitted: true },
  ];
  const model = trainGBDT([[0], [1]], [0, 1], { ...DEFAULT_GBDT_CONFIG, trees: 5 });
  const metrics = simulateMetrics(samples, model, 0, 5);
  assert.equal(metrics.nTrades, 2, 'A compare una volta sola');
});

// ------------------------------------------------------------------- serving --
test('feature store: stesse feature del training, senza barre future', () => {
  const store = new FeatureStore(60);
  const bars = makeBars(40);
  for (const bar of bars) store.updateBar('SAP.DE', bar);
  const asOf = bars[30].t;
  const query = {
    symbol: 'SAP.DE',
    quote: makeQuote({ timestamp: new Date(asOf * 1000).toISOString() }),
    setup: { entry: 101, stop: 100.2, target: 102 },
    score: 64,
    asOf,
  };
  const features = store.getFeatures(query);
  assert.ok(features !== null);
  assert.equal(features.length, ML_FEATURE_NAMES.length);
  assert.ok(features.every((v) => Number.isFinite(v)), 'nessun NaN');

  const expected = extractFeatures({
    quote: query.quote,
    bars: store.barsAsOf('SAP.DE', asOf),
    setup: query.setup,
    score: query.score,
  });
  assert.deepEqual(features, expected);
  assert.ok(store.barsAsOf('SAP.DE', asOf).length <= 31, 'solo barre <= asOf');
});

test('feature store: latenza sotto 10 ms per simbolo', () => {
  const store = new FeatureStore(120);
  const bars = makeBars(60);
  for (const bar of bars) store.updateBar('SAP.DE', bar);
  const asOf = bars[bars.length - 1].t;
  const query = {
    symbol: 'SAP.DE',
    quote: makeQuote({ timestamp: new Date(asOf * 1000).toISOString() }),
    setup: { entry: 101, stop: 100.2, target: 102 },
    score: 64,
    asOf,
  };
  const latency = measureLatency(store, query, 200);
  assert.ok(latency.p95 < 10, `p95 ${latency.p95} ms`);
  const model = trainGBDT([[0, 1], [1, 0]], [0, 1], { ...DEFAULT_GBDT_CONFIG, trees: 3 });
  const features = store.getFeatures(query) as number[];
  assert.ok(Number.isFinite(scoreModel(model, features)));
});
