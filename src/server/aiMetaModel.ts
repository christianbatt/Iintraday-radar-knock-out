/**
 * META-MODELLO LOGISTICO (punto 8.2) — cammina in avanti, non guarda avanti.
 *
 * Cosa fa: prende i campioni event-based di 8.1, costruisce feature **causali**
 * (solo barre fino all'evento) e stima una regressione logistica con validazione
 * walk-forward purged: per ogni blocco di test il modello vede solo il passato,
 * con purge dei campioni la cui finestra si sovrappone al test ed embargo dopo la
 * fine del test (`purgedKFold` di `shadowAlgorithms`, AFML cap. 7).
 *
 * Perché è diagnostica e non una feature: questo modulo non è importato dal
 * percorso di scoring, dai gate o dagli handler. Il report in `artifacts/` dice
 * se il meta-modello batte il caso, e sotto AUC 0,5 il report si dichiara
 * `archived`: nessuno lo usa per decidere.
 *
 * Ipotesi dichiarate:
 * - etichette binarie: `1` = barriera superiore, `0` = barriera inferiore. Le righe
 *   `VERTICAL` (label 0 in 8.1) e `UNRESOLVED` (label `null`) restano fuori: un
 *   terzo esito non è un problema a due classi, e un esito mancante non si inventa;
 * - logistico con discesa del gradiente full-batch, inizializzazione a zero,
 *   iterazioni e L2 fissi: nessun campionamento casuale, nessun seme da scegliere;
 * - standardizzazione calcolata SOLO sul training di ogni fold (media e deviazione
 *   dei campioni di training), mai sull'intero dataset.
 */

import {
  purgedKFold,
  type PurgedFold,
  type SampleSpan,
} from '../knowledge/shadowAlgorithms';

export const AI_META_MODEL_VERSION = 'ai-meta-model@1';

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
  /** Durata di una barra: serve a convertire i tempi in slot assoluti. */
  barMs: number;
  /** Orizzonte usato quando manca l'istante di uscita dell'etichetta. */
  labelHorizonBars: number;
}

export const AI_META_MODEL_DEFAULTS: AiMetaModelConfig = {
  folds: 5,
  embargoBars: 48,
  iterations: 400,
  learningRate: 0.2,
  l2: 0.01,
  barMs: 5 * 60_000,
  labelHorizonBars: 48,
};

export interface AiMetaSample {
  /** Istante dell'evento: ordine temporale della walk-forward. */
  t0: number;
  /** Istante di uscita dell'etichetta (barriera o verticale), `null` se manca. */
  t1?: number | null;
  features: number[];
  /** 1 = UPPER, 0 = LOWER. */
  label: 0 | 1;
}

/**
 * Finestra di un campione in SLOT ASSOLUTI (`tempo / durata barra`), non in
 * indici di barra locali: gli indici di due ticker partono entrambi da zero, e
 * confrontarli farebbe sembrare sovrapposti campioni che sono a giorni di
 * distanza (e viceversa). La purga deve ragionare sul tempo di mercato.
 */
export function buildAbsoluteSpans(
  samples: readonly AiMetaSample[],
  config: Partial<AiMetaModelConfig> = {}
): SampleSpan[] {
  const cfg: AiMetaModelConfig = { ...AI_META_MODEL_DEFAULTS, ...config };
  const barMs = cfg.barMs > 0 ? cfg.barMs : AI_META_MODEL_DEFAULTS.barMs;
  return samples.map((sample) => {
    const start = Math.floor(sample.t0 / barMs);
    const endTime =
      typeof sample.t1 === 'number' && Number.isFinite(sample.t1)
        ? sample.t1
        : sample.t0 + Math.max(1, Math.floor(cfg.labelHorizonBars)) * barMs;
    return { startIndex: start, endIndex: Math.max(start, Math.floor(endTime / barMs)) };
  });
}

export interface LogisticModel {
  bias: number;
  weights: number[];
  means: number[];
  stds: number[];
  config: AiMetaModelConfig;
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

/** Vettori standardizzati con le statistiche del training passato. */
export function standardizeWith(
  features: readonly number[],
  means: readonly number[],
  stds: readonly number[]
): number[] {
  return features.map((value, index) => {
    const mu = means[index] ?? 0;
    const sd = stds[index] ?? 1;
    return (value - mu) / (sd > 1e-9 ? sd : 1);
  });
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
      weights[index] -= cfg.learningRate * (gradW[index] / n + cfg.l2 * weights[index]);
      weights[index] = Math.round(weights[index] * 1e8) / 1e8;
    }
    bias -= cfg.learningRate * (gradB / n);
    bias = Math.round(bias * 1e8) / 1e8;
  }
  return { bias, weights, means, stds, config: cfg };
}

export function predictProbability(model: LogisticModel, features: readonly number[]): number {
  const x = standardizeWith(features, model.means, model.stds);
  const score = model.bias + x.reduce((total, value, index) => total + value * (model.weights[index] ?? 0), 0);
  return sigmoid(score);
}

/** AUC di Mann-Whitney con spareggi a 0,5. `null` se manca una delle classi. */
export function rocAuc(labels: readonly number[], probabilities: readonly number[]): number | null {
  const pairs = labels
    .map((label, index) => ({ label, p: probabilities[index] }))
    .filter((pair) => Number.isFinite(pair.p) && (pair.label === 0 || pair.label === 1));
  const positives = pairs.filter((pair) => pair.label === 1);
  const negatives = pairs.filter((pair) => pair.label === 0);
  if (positives.length === 0 || negatives.length === 0) return null;
  let score = 0;
  for (const positive of positives) {
    for (const negative of negatives) {
      score += positive.p > negative.p ? 1 : positive.p === negative.p ? 0.5 : 0;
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
     * Brier del predittore costante alla frequenza di classe del campione: se il
     * modello non scende sotto questo numero, non sa nulla che la base rate non
     * dicesse già.
     */
    brierBaseline: number | null;
  };
  /** Sotto AUC 0,5 il meta-modello non si usa: il report dice che è archiviato. */
  archived: boolean;
  verdict: 'insufficient' | 'archived' | 'kept';
  note: string;
}

/**
 * Walk-forward: i campioni vanno passati già ordinati per tempo. Per ogni blocco
 * di test si tengono solo i campioni di training che FINISCONO prima dell'inizio
 * del test, meno l'embargo: è la differenza fra una k-fold purged e una
 * validazione che cammina in avanti.
 */
export function walkForwardFoldReports(
  samples: readonly AiMetaSample[],
  spans: readonly SampleSpan[],
  config: Partial<AiMetaModelConfig> = {}
): { folds: AiMetaModelFoldReport[]; predictions: { label: 0 | 1; probability: number }[] } {
  const cfg: AiMetaModelConfig = { ...AI_META_MODEL_DEFAULTS, ...config };
  const rawFolds: PurgedFold[] = purgedKFold([...spans], cfg.folds, cfg.embargoBars);
  const folds: AiMetaModelFoldReport[] = [];
  const predictions: { label: 0 | 1; probability: number }[] = [];

  for (const fold of rawFolds) {
    const testStartBar = Math.min(...fold.testIndices.map((index) => spans[index].startIndex));
    const pastIndices = fold.trainIndices.filter(
      (index) => spans[index].endIndex < testStartBar - cfg.embargoBars
    );
    const testSamples = fold.testIndices.map((index) => samples[index]);
    const trainSamples = pastIndices.map((index) => samples[index]);

    if (trainSamples.length < 2 || testSamples.length === 0) {
      folds.push({
        fold: fold.fold,
        trainSize: trainSamples.length,
        testSize: testSamples.length,
        purged: fold.purgedIndices.length,
        embargoed: fold.embargoIndices.length,
        evaluated: false,
        auc: null,
        brier: null,
      });
      continue;
    }

    const model = trainLogistic(trainSamples, cfg);
    const probabilities = testSamples.map((sample) => predictProbability(model, sample.features));
    const labels = testSamples.map((sample) => sample.label);
    for (let index = 0; index < testSamples.length; index += 1) {
      predictions.push({ label: labels[index], probability: probabilities[index] });
    }
    folds.push({
      fold: fold.fold,
      trainSize: trainSamples.length,
      testSize: testSamples.length,
      purged: fold.purgedIndices.length,
      embargoed: fold.embargoIndices.length,
      evaluated: true,
      auc: rocAuc(labels, probabilities),
      brier: brierScore(labels, probabilities),
    });
  }

  return { folds, predictions };
}

/** Report completo: AUC out-of-fold aggregata, Brier, verdetto di archiviazione. */
export function evaluateMetaModel(
  samples: readonly AiMetaSample[],
  config: Partial<AiMetaModelConfig> = {}
): AiMetaModelReport {
  const cfg: AiMetaModelConfig = { ...AI_META_MODEL_DEFAULTS, ...config };
  // Ordine temporale stretto: a parità di istante si usa l'indice della barra.
  const ordered = [...samples].sort((a, b) => a.t0 - b.t0 || (a.t1 ?? 0) - (b.t1 ?? 0));
  const spans: SampleSpan[] = buildAbsoluteSpans(ordered, cfg);
  const { folds, predictions } = walkForwardFoldReports(ordered, spans, cfg);
  const labels = predictions.map((row) => row.label);
  const probabilities = predictions.map((row) => row.probability);
  const auc = rocAuc(labels, probabilities);
  const brier = brierScore(labels, probabilities);
  const positives = ordered.filter((sample) => sample.label === 1).length;
  const pooledPositiveRate =
    predictions.length > 0
      ? predictions.filter((row) => row.label === 1).length / predictions.length
      : null;
  const brierBaseline =
    pooledPositiveRate === null
      ? null
      : Math.round(pooledPositiveRate * (1 - pooledPositiveRate) * 10_000) / 10_000;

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
      'Diagnostica: nessun effetto su selezione, gate o punteggi. Feature causali, ' +
      'standardizzazione sul solo training, purge ed embargo applicati; sotto AUC 0,5 il ' +
      'modello è archiviato e non va usato per decidere.',
  };
}

/**
 * Feature causali di un evento: solo barre fino a `eventIndex` compreso. Un test
 * cambia le barre successive e verifica che le feature non si muovano.
 */
export function buildEventFeatures(
  bars: readonly { o: number; h: number; l: number; c: number; t: number }[],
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
  const barOfDay = ((bar.t % 86_400_000) + 86_400_000) % 86_400_000 / 86_400_000;
  const range = bar.c > 0 && Number.isFinite(bar.h) && Number.isFinite(bar.l) ? (bar.h - bar.l) / bar.c : 0;
  return [
    Math.round(ret(1) * 1e6) / 1e6,
    Math.round(ret(5) * 1e6) / 1e6,
    Math.round(ret(20) * 1e6) / 1e6,
    Math.round(volatility * 1e6) / 1e6,
    Math.round(range * 1e6) / 1e6,
    Math.round(barOfDay * 1e6) / 1e6,
  ];
}
