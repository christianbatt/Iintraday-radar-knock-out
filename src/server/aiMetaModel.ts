/**
 * META-MODELLO LOGISTICO (punto 8.2) — cammina in avanti, non guarda avanti.
 *
 * Prende i campioni event-based di 8.1, costruisce feature **causali** (solo barre
 * fino all'evento) e stima una regressione logistica con validazione walk-forward
 * purged: per ogni blocco di test il modello vede solo il passato, con purge dei
 * campioni la cui finestra si sovrappone al test ed embargo dopo la fine del test
 * (`purgedKFold` di `shadowAlgorithms`, AFML cap. 7).
 *
 * UNITÀ DI TEMPO, una sola: i campioni hanno istanti in millisecondi (`t0`, `t1`);
 * per la purga si convertono in slot di barra assoluti (`floor(tempo / barMs)`).
 * Mai indici di barra locali: ogni ticker ha il proprio array che parte da zero.
 *
 * Perché è diagnostica e non una feature: questo modulo non è importato dal
 * percorso di scoring, dai gate o dagli handler. Il report in `artifacts/` dice
 * se il meta-modello batte il caso, e sotto AUC 0,5 si dichiara `archived`.
 *
 * Ipotesi dichiarate:
 * - etichette binarie: `1` = barriera superiore, `0` = barriera inferiore. `VERTICAL`
 *   e `UNRESOLVED` restano fuori: un terzo esito non è un problema a due classi;
 * - logistico con discesa del gradiente full-batch, inizializzazione a zero,
 *   iterazioni e L2 fissi: nessun campione casuale, nessun seme da scegliere;
 * - standardizzazione calcolata SOLO sul training di ogni fold.
 */

import { IND_BAR_MS } from '../config/tradingParams';
import { purgedKFold, type SampleSpan } from '../knowledge/shadowAlgorithms';

/** Cambia con le unità/semantica del report: `@2` = purge su tempo assoluto. */
export const AI_META_MODEL_VERSION = 'ai-meta-model@2';

/** Feature: rendimenti passati, volatilità passata, range, ora del giorno. */
export const AI_META_MODEL_FEATURE_NAMES = [
  'ret_1',
  'ret_5',
  'ret_20',
  'vol_20',
  'range_last',
  'bar_of_day',
] as const;

export interface AiMetaModelConfig {
  folds: number;
  embargoBars: number;
  iterations: number;
  learningRate: number;
  l2: number;
  /** Durata di una barra: converte i tempi in slot assoluti. */
  barMs: number;
  /** Orizzonte di etichetta usato quando manca `t1`. */
  labelHorizonBars: number;
}

export const AI_META_MODEL_DEFAULTS: AiMetaModelConfig = {
  folds: 5,
  embargoBars: 48,
  iterations: 400,
  learningRate: 0.2,
  l2: 0.01,
  barMs: IND_BAR_MS,
  labelHorizonBars: 48,
};

const MS_PER_DAY = 86_400_000;

export interface AiMetaSample {
  /** Istante dell'evento (ms): ordine temporale della walk-forward. */
  t0: number;
  /** Istante di uscita dell'etichetta (ms), `null` se sconosciuto. */
  t1: number | null;
  features: number[];
  /** 1 = UPPER, 0 = LOWER. */
  label: 0 | 1;
}

/**
 * Finestra di un campione in SLOT ASSOLUTI, cioè barre contate dall'epoca: due
 * eventi sullo stesso intervallo di tempo si sovrappongono anche se vengono da
 * ticker diversi, e due eventi sullo stesso indice locale ma a giorni di distanza
 * non si toccano.
 */
export function buildAbsoluteSpans(
  samples: readonly AiMetaSample[],
  config: Partial<AiMetaModelConfig> = {}
): SampleSpan[] {
  const cfg: AiMetaModelConfig = { ...AI_META_MODEL_DEFAULTS, ...config };
  return samples.map((sample) => {
    const startIndex = Math.floor(sample.t0 / cfg.barMs);
    const endTime = sample.t1 ?? sample.t0 + cfg.labelHorizonBars * cfg.barMs;
    return { startIndex, endIndex: Math.max(startIndex, Math.floor(endTime / cfg.barMs)) };
  });
}

export interface LogisticModel {
  bias: number;
  weights: number[];
  means: number[];
  stds: number[];
}

function mean(values: readonly number[]): number {
  return values.length === 0 ? 0 : values.reduce((total, value) => total + value, 0) / values.length;
}

function std(values: readonly number[], mu: number): number {
  if (values.length < 2) return 1;
  const variance = values.reduce((total, value) => total + (value - mu) ** 2, 0) / values.length;
  const sd = Math.sqrt(variance);
  return sd > 1e-9 ? sd : 1;
}

function sigmoid(value: number): number {
  if (value >= 0) return 1 / (1 + Math.exp(-value));
  const exp = Math.exp(value);
  return exp / (1 + exp);
}

/** Standardizza con statistiche date; una deviazione nulla vale 1. */
function standardizeWith(
  features: readonly number[],
  means: readonly number[],
  stds: readonly number[]
): number[] {
  return features.map((value, index) => (value - (means[index] ?? 0)) / Math.max(stds[index] ?? 1, 1e-9));
}

/** Addestra il logistico sul training del fold. Deterministico: nessuna seed. */
export function trainLogistic(
  samples: readonly AiMetaSample[],
  config: Partial<AiMetaModelConfig> = {}
): LogisticModel {
  const cfg: AiMetaModelConfig = { ...AI_META_MODEL_DEFAULTS, ...config };
  const dimension = samples[0]?.features.length ?? 0;
  const means: number[] = [];
  const stds: number[] = [];
  for (let index = 0; index < dimension; index += 1) {
    const column = samples.map((sample) => sample.features[index] ?? 0);
    const mu = mean(column);
    means.push(mu);
    stds.push(std(column, mu));
  }
  const rows = samples.map((sample) => ({
    x: standardizeWith(sample.features, means, stds),
    y: sample.label,
  }));

  const weights = new Array(dimension).fill(0);
  let bias = 0;
  const n = Math.max(1, rows.length);
  const round = (value: number) => Math.round(value * 1e8) / 1e8;
  for (let iteration = 0; iteration < cfg.iterations; iteration += 1) {
    const gradW = new Array(dimension).fill(0);
    let gradB = 0;
    for (const row of rows) {
      const score = row.x.reduce((total, value, index) => total + value * weights[index], bias);
      const error = sigmoid(score) - row.y;
      for (let index = 0; index < dimension; index += 1) gradW[index] += error * row.x[index];
      gradB += error;
    }
    for (let index = 0; index < dimension; index += 1) {
      weights[index] = round(weights[index] - cfg.learningRate * (gradW[index] / n + cfg.l2 * weights[index]));
    }
    bias = round(bias - cfg.learningRate * (gradB / n));
  }
  return { bias, weights, means, stds };
}

export function predictProbability(model: LogisticModel, features: readonly number[]): number {
  const x = standardizeWith(features, model.means, model.stds);
  const score = model.bias + x.reduce((total, value, index) => total + value * (model.weights[index] ?? 0), 0);
  return sigmoid(score);
}

/** AUC di Mann-Whitney con spareggi a 0,5. `null` se manca una delle classi. */
export function rocAuc(labels: readonly number[], probabilities: readonly number[]): number | null {
  if (labels.length !== probabilities.length || !probabilities.every(Number.isFinite)) return null;
  const positives: number[] = [];
  const negatives: number[] = [];
  labels.forEach((label, index) => {
    if (label === 1) positives.push(probabilities[index]);
    else if (label === 0) negatives.push(probabilities[index]);
  });
  if (positives.length === 0 || negatives.length === 0) return null;
  let score = 0;
  for (const positive of positives) {
    for (const negative of negatives) {
      score += positive > negative ? 1 : positive === negative ? 0.5 : 0;
    }
  }
  return Math.round((score / (positives.length * negatives.length)) * 10_000) / 10_000;
}

export function brierScore(labels: readonly number[], probabilities: readonly number[]): number | null {
  if (labels.length === 0 || labels.length !== probabilities.length) return null;
  const total = labels.reduce((sum, label, index) => sum + (probabilities[index] - label) ** 2, 0);
  return Math.round((total / labels.length) * 10_000) / 10_000;
}

export interface AiMetaModelFoldReport {
  fold: number;
  trainSize: number;
  testSize: number;
  purged: number;
  embargoed: number;
  /** Falso quando il fold non ha passato da cui imparare (primo blocco). */
  evaluated: boolean;
  auc: number | null;
  brier: number | null;
}

export interface AiMetaModelReport {
  version: typeof AI_META_MODEL_VERSION;
  config: AiMetaModelConfig;
  samples: number;
  positives: number;
  negatives: number;
  folds: AiMetaModelFoldReport[];
  pooled: {
    n: number;
    auc: number | null;
    brier: number | null;
    /**
     * Brier del predittore costante alla frequenza di classe: se il modello non
     * scende sotto questo numero, non sa nulla che la base rate non dicesse già.
     */
    brierBaseline: number | null;
  };
  /** Sotto AUC 0,5 il meta-modello non si usa: il report dice che è archiviato. */
  archived: boolean;
  verdict: 'insufficient' | 'archived' | 'kept';
  note: string;
}

/**
 * Walk-forward sopra una purged k-fold: i blocchi di test sono contigui in ordine
 * di tempo e il training tiene solo i campioni che FINISCONO prima dell'inizio
 * del test, meno l'embargo. È questa restrizione a rendere la validazione "in
 * avanti"; `purgedKFold` da sola allenerebbe anche sul futuro.
 */
function walkForwardPurgedFolds(
  samples: readonly AiMetaSample[],
  config: AiMetaModelConfig
): { folds: AiMetaModelFoldReport[]; predictions: { label: 0 | 1; probability: number }[] } {
  const spans = buildAbsoluteSpans(samples, config);
  const folds: AiMetaModelFoldReport[] = [];
  const predictions: { label: 0 | 1; probability: number }[] = [];

  for (const fold of purgedKFold(spans, config.folds, config.embargoBars)) {
    const testStartBar = Math.min(...fold.testIndices.map((index) => spans[index].startIndex));
    const trainSamples = fold.trainIndices
      .filter((index) => spans[index].endIndex < testStartBar - config.embargoBars)
      .map((index) => samples[index]);
    const testSamples = fold.testIndices.map((index) => samples[index]);
    const base = {
      fold: fold.fold,
      trainSize: trainSamples.length,
      testSize: testSamples.length,
      purged: fold.purgedIndices.length,
      embargoed: fold.embargoIndices.length,
    };

    if (trainSamples.length < 2 || testSamples.length === 0) {
      folds.push({ ...base, evaluated: false, auc: null, brier: null });
      continue;
    }

    const model = trainLogistic(trainSamples, config);
    const probabilities = testSamples.map((sample) => predictProbability(model, sample.features));
    const labels = testSamples.map((sample) => sample.label);
    testSamples.forEach((sample, index) => {
      predictions.push({ label: sample.label, probability: probabilities[index] });
    });
    folds.push({ ...base, evaluated: true, auc: rocAuc(labels, probabilities), brier: brierScore(labels, probabilities) });
  }

  return { folds, predictions };
}

/** Report completo: AUC out-of-fold aggregata, Brier, verdetto di archiviazione. */
export function evaluateMetaModel(
  samples: readonly AiMetaSample[],
  config: Partial<AiMetaModelConfig> = {}
): AiMetaModelReport {
  const cfg: AiMetaModelConfig = { ...AI_META_MODEL_DEFAULTS, ...config };
  // Ordine strettamente temporale: a parità di istante, prima l'uscita più corta.
  const ordered = [...samples].sort((a, b) => a.t0 - b.t0 || (a.t1 ?? 0) - (b.t1 ?? 0));
  const { folds, predictions } = walkForwardPurgedFolds(ordered, cfg);
  const labels = predictions.map((row) => row.label);
  const probabilities = predictions.map((row) => row.probability);
  const auc = rocAuc(labels, probabilities);
  const brier = brierScore(labels, probabilities);
  const positives = ordered.filter((sample) => sample.label === 1).length;
  const predictionPositives = predictions.filter((row) => row.label === 1).length;
  const positiveRate = predictionPositives / Math.max(1, predictions.length);
  const brierBaseline =
    predictions.length === 0 ? null : Math.round(positiveRate * (1 - positiveRate) * 10_000) / 10_000;
  const verdict: AiMetaModelReport['verdict'] =
    auc === null ? 'insufficient' : auc < 0.5 ? 'archived' : 'kept';

  return {
    version: AI_META_MODEL_VERSION,
    config: cfg,
    samples: ordered.length,
    positives,
    negatives: ordered.length - positives,
    folds,
    pooled: { n: predictions.length, auc, brier, brierBaseline },
    archived: verdict === 'archived',
    verdict,
    note:
      'Diagnostica: nessun effetto su selezione, gate o punteggi. Purge ed embargo su slot di ' +
      'barra assoluti (tempo / barMs), feature causali, standardizzazione sul solo training; ' +
      'sotto AUC 0,5 il modello è archiviato e non va usato per decidere.',
  };
}

/**
 * Feature causali di un evento: solo barre fino a `eventIndex` compreso. Un test
 * cambia le barre successive e verifica che le feature non si muovano.
 */
export function buildEventFeatures(
  bars: readonly { h: number; l: number; c: number; t: number }[],
  eventIndex: number
): number[] | null {
  if (!Number.isInteger(eventIndex) || eventIndex < 21 || eventIndex >= bars.length) return null;
  const closes = bars.slice(0, eventIndex + 1).map((bar) => bar.c);
  if (closes.some((value) => !Number.isFinite(value) || value <= 0)) return null;
  const last = closes[eventIndex];
  const ret = (back: number) => last / closes[eventIndex - back] - 1;
  const returns: number[] = [];
  for (let index = eventIndex - 19; index <= eventIndex; index += 1) {
    returns.push(closes[index] / closes[index - 1] - 1);
  }
  const mu = mean(returns);
  const volatility = Math.sqrt(
    returns.reduce((total, value) => total + (value - mu) ** 2, 0) / returns.length
  );
  const bar = bars[eventIndex];
  const barOfDay = (((bar.t % MS_PER_DAY) + MS_PER_DAY) % MS_PER_DAY) / MS_PER_DAY;
  const range = Number.isFinite(bar.h) && Number.isFinite(bar.l) ? (bar.h - bar.l) / bar.c : 0;
  const round6 = (value: number) => Math.round(value * 1e6) / 1e6;
  return [ret(1), ret(5), ret(20), volatility, range, barOfDay].map(round6);
}
