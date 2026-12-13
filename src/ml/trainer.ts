/**
 * Sprint 7.2 — trainer walk-forward.
 *
 * Expanding window, selezione feature PER FOLD (solo train), early stopping su
 * una coda interna del train, soglia scelta sul train e mai sul test.
 *
 * Il modello predice il R realizzato (regressione). Un trade si prende solo se
 * la predizione supera la soglia. Le metriche di P&L usano la stessa
 * convenzione del resto del repo: 1% di capitale a rischio per trade, equity
 * composta, una sola entrata per simbolo e seduta.
 */
import {
  DEFAULT_GBDT_CONFIG,
  predictGBDT,
  trainGBDT,
  type GBDTConfig,
  type GBDTModel,
} from './gbdt';
import { selectFeatures, type MLSample } from './dataset';
import { ML_FEATURE_NAMES } from './features';

export interface MLMetrics {
  samples: number;
  nTrades: number;
  netR: number;
  meanR: number;
  profitFactor: number;
  winRatePct: number;
  maxDdPct: number;
  tradesPerWeek: number;
  rmse: number;
  signAccuracyPct: number;
}

export interface MLFoldResult {
  fold: number;
  trainDays: [string, string];
  testDays: [string, string];
  features: string[];
  threshold: number;
  nTrees: number;
  test: MLMetrics;
  model: GBDTModel;
}

export interface WalkForwardMLResult {
  folds: MLFoldResult[];
  selectedFeatureNames: string[];
  config: GBDTConfig;
}

const RISK_PER_TRADE = 0.01;

function daysOf(samples: readonly MLSample[]): string[] {
  return [...new Set(samples.map((s) => s.day))].sort();
}

function rmseOf(model: GBDTModel, X: readonly number[][], y: readonly number[], nTrees?: number): number {
  let sum = 0;
  for (let i = 0; i < X.length; i += 1) {
    const diff = y[i] - predictGBDT(model, X[i], nTrees);
    sum += diff * diff;
  }
  return Math.sqrt(sum / Math.max(1, X.length));
}

/** Una entrata per simbolo e seduta: la prima in ordine di tempo. */
function dedupe(samples: readonly MLSample[]): MLSample[] {
  const seen = new Set<string>();
  const out: MLSample[] = [];
  for (const sample of [...samples].sort((a, b) => a.decisionTs - b.decisionTs)) {
    const key = `${sample.symbol}|${sample.day}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(sample);
  }
  return out;
}

export function simulateMetrics(
  samples: readonly MLSample[],
  model: GBDTModel,
  threshold: number,
  dayCount: number
): MLMetrics {
  const predictions = samples.map((sample) => predictGBDT(model, sample.features));
  let sq = 0;
  let signOk = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const diff = samples[i].label - predictions[i];
    sq += diff * diff;
    if ((predictions[i] > 0) === (samples[i].label > 0)) signOk += 1;
  }
  const taken = dedupe(samples.filter((_, i) => predictions[i] > threshold));
  const values = taken.map((sample) => sample.label);
  if (values.length === 0) {
    return {
      samples: samples.length,
      nTrades: 0,
      netR: 0,
      meanR: 0,
      profitFactor: 0,
      winRatePct: 0,
      maxDdPct: 0,
      tradesPerWeek: 0,
      rmse: +Math.sqrt(sq / Math.max(1, samples.length)).toFixed(4),
      signAccuracyPct: +((signOk / Math.max(1, samples.length)) * 100).toFixed(1),
    };
  }
  let equity = 1;
  let peak = 1;
  let maxDd = 0;
  for (const r of values) {
    equity *= 1 + RISK_PER_TRADE * r;
    peak = Math.max(peak, equity);
    maxDd = Math.max(maxDd, ((peak - equity) / peak) * 100);
  }
  const gains = values.filter((v) => v > 0).reduce((a, b) => a + b, 0);
  const losses = values.filter((v) => v < 0).reduce((a, b) => a + b, 0);
  return {
    samples: samples.length,
    nTrades: values.length,
    netR: +values.reduce((a, b) => a + b, 0).toFixed(2),
    meanR: +(values.reduce((a, b) => a + b, 0) / values.length).toFixed(3),
    profitFactor: losses < 0 ? +(gains / Math.abs(losses)).toFixed(2) : 0,
    winRatePct: +((values.filter((v) => v > 0).length / values.length) * 100).toFixed(1),
    maxDdPct: +maxDd.toFixed(2),
    tradesPerWeek: +(values.length / Math.max(1, dayCount / 5)).toFixed(1),
    rmse: +Math.sqrt(sq / Math.max(1, samples.length)).toFixed(4),
    signAccuracyPct: +((signOk / Math.max(1, samples.length)) * 100).toFixed(1),
  };
}

function bestThreshold(
  samples: readonly MLSample[],
  model: GBDTModel,
  dayCount: number
): number {
  const predictions = samples.map((sample) => predictGBDT(model, sample.features)).sort((a, b) => a - b);
  if (predictions.length === 0) return 0;
  const candidates = [0];
  for (const q of [0.5, 0.6, 0.7, 0.8]) {
    const idx = Math.min(predictions.length - 1, Math.floor(predictions.length * q));
    const value = predictions[idx];
    if (value > 0 && !candidates.includes(value)) candidates.push(+value.toFixed(6));
  }
  let best = 0;
  let bestNet = -Infinity;
  for (const threshold of candidates) {
    const metrics = simulateMetrics(samples, model, threshold, dayCount);
    if (metrics.nTrades < 5) continue;
    if (metrics.netR > bestNet) {
      bestNet = metrics.netR;
      best = threshold;
    }
  }
  return best;
}

export interface TrainOptions {
  folds?: number;
  initialTrainDays?: number;
  config?: GBDTConfig;
  maxFeatures?: number;
  seed?: number;
}

/**
 * Walk-forward a finestra expanding. Il primo blocco di sedute e' il train
 * iniziale; ogni blocco successivo e' un fold di test.
 */
export function trainWalkForward(
  samples: readonly MLSample[],
  options: TrainOptions = {}
): WalkForwardMLResult {
  const folds = options.folds ?? 4;
  const config = { ...(options.config ?? DEFAULT_GBDT_CONFIG), seed: options.seed ?? DEFAULT_GBDT_CONFIG.seed };
  const days = daysOf(samples);
  if (days.length < folds + 2) throw new Error(`trainWalkForward: ${days.length} sedute, troppe poche per ${folds} fold`);
  const initialTrainDays = options.initialTrainDays ?? Math.max(2, Math.floor(days.length / (folds + 1)));
  const testDays = Math.max(1, Math.floor((days.length - initialTrainDays) / folds));

  const results: MLFoldResult[] = [];
  for (let i = 0; i < folds; i += 1) {
    const testStartIdx = initialTrainDays + i * testDays;
    const testDaysList = days.slice(testStartIdx, testStartIdx + testDays);
    if (testDaysList.length === 0) continue;
    const trainDaysList = days.slice(0, testStartIdx);
    const train = samples.filter((s) => s.day < (testDaysList[0] ?? ''));
    const test = samples.filter((s) => s.day >= (testDaysList[0] ?? '') && s.day <= (testDaysList[testDaysList.length - 1] ?? ''));
    if (train.length < 50 || test.length === 0) continue;

    // Selezione feature sul train del fold: nessuna informazione dal test.
    const X = train.map((s) => s.features);
    const y = train.map((s) => s.label);
    const selection = selectFeatures(X, y, ML_FEATURE_NAMES, {
      maxFeatures: options.maxFeatures ?? 20,
      config: { ...config, trees: 60, maxDepth: 2 },
    });
    if (selection.selectedIdx.length === 0) continue;

    // Coda interna per l'early stopping: ultimo 20% di sedute del train.
    const trainDaysSorted = [...new Set(train.map((s) => s.day))].sort();
    const innerCut = trainDaysSorted[Math.max(1, Math.floor(trainDaysSorted.length * 0.8))] ?? null;
    const innerTrain = innerCut === null ? train : train.filter((s) => s.day < innerCut);
    const innerVal = innerCut === null ? train : train.filter((s) => s.day >= innerCut);
    const Xi = innerTrain.map((s) => s.features);
    const yi = innerTrain.map((s) => s.label);
    const probe = trainGBDT(Xi, yi, config, {
      featureIdx: selection.selectedIdx,
      featureNames: selection.names,
    });
    let bestTrees = config.trees;
    let bestRmse = Infinity;
    const Xv = innerVal.map((s) => s.features);
    const yv = innerVal.map((s) => s.label);
    for (const n of [25, 50, 75, 100, 150, 200, 300]) {
      if (n > config.trees) break;
      const score = rmseOf(probe, Xv, yv, n);
      if (score < bestRmse) {
        bestRmse = score;
        bestTrees = n;
      }
    }

    // Modello finale del fold: tutto il train, stesso numero di alberi.
    const model = trainGBDT(X, y, { ...config, trees: bestTrees }, {
      featureIdx: selection.selectedIdx,
      featureNames: selection.names,
    });
    const threshold = bestThreshold(innerVal, model, innerVal.length);
    const testMetrics = simulateMetrics(test, model, threshold, testDaysList.length);
    results.push({
      fold: i + 1,
      trainDays: [trainDaysList[0] ?? '', trainDaysList[trainDaysList.length - 1] ?? ''],
      testDays: [testDaysList[0] ?? '', testDaysList[testDaysList.length - 1] ?? ''],
      features: selection.names,
      threshold: +threshold.toFixed(4),
      nTrees: bestTrees,
      test: testMetrics,
      model,
    });
  }

  const selectedFeatureNames = results.length > 0 ? results[results.length - 1].features : [];
  return { folds: results, selectedFeatureNames, config };
}
