/**
 * META-MODELLO LOGISTICO (punto 8.2) — cammina in avanti, non guarda avanti.
 *
 * Prende i campioni event-based di 8.1, costruisce feature **causali** (solo barre
 * fino all'evento) e stima una regressione logistica con validazione walk-forward
 * **ancorata al calendario**: ogni blocco di test è un giorno di mercato (UTC), il
 * training contiene solo i campioni che finiscono prima del blocco, con purge dei
 * campioni sovrapposti ed embargo attorno al test.
 *
 * UNITÀ DI TEMPO, una sola: i campioni hanno istanti in millisecondi (`t0`, `t1`);
 * per la purga si convertono in slot di barra assoluti (`floor(tempo / barMs)`).
 * Mai indici di barra locali: ogni ticker ha il proprio array che parte da zero.
 * I giorni dei blocchi sono `floor(t0 / 86_400_000)` (UTC).
 *
 * L'AUC out-of-fold arriva con un **intervallo bootstrap deterministico** (seed
 * fissa): sotto AUC 0,5 il modello è archiviato, e l'intervallo dice se quel
 * "sotto" è distinguibile dal caso o solo rumore.
 *
 * Perché è diagnostica e non una feature: questo modulo non è importato dal
 * percorso di scoring, dai gate o dagli handler.
 *
 * Ipotesi dichiarate:
 * - etichette binarie: `1` = barriera superiore, `0` = barriera inferiore. `VERTICAL`
 *   e `UNRESOLVED` restano fuori: un terzo esito non è un problema a due classi;
 * - logistico con discesa del gradiente full-batch, inizializzazione a zero,
 *   iterazioni e L2 fissi: nessun campione casuale, nessun seme da scegliere;
 * - standardizzazione calcolata SOLO sul training di ogni fold.
 */

import { IND_BAR_MS } from '../config/tradingParams';
import type { SampleSpan } from '../knowledge/shadowAlgorithms';

/**
 * Cambia con le unità o la semantica del report: `@5` = verdetto sull'AUC dentro
 * il giorno con intervallo ricampionato per GIORNO (cluster bootstrap), pooled e
 * AUC pooled dei ranghi declassati a diagnostica.
 */
export const AI_META_MODEL_VERSION = 'ai-meta-model@5';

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
  /** Barre di embargo attorno a ogni blocco di test. */
  embargoBars: number;
  iterations: number;
  learningRate: number;
  l2: number;
  /** Durata di una barra: converte i tempi in slot assoluti. */
  barMs: number;
  /** Orizzonte di etichetta usato quando manca `t1`. */
  labelHorizonBars: number;
  /** Giorni con meno campioni di così non diventano blocchi di test. */
  minTestSamplesPerDay: number;
  /** Sotto questo training il blocco non si valuta: un modello su 4 eventi è rumore. */
  minTrainSamples: number;
  bootstrapResamples: number;
  bootstrapSeed: number;
}

export const AI_META_MODEL_DEFAULTS: AiMetaModelConfig = {
  embargoBars: 48,
  iterations: 400,
  learningRate: 0.2,
  l2: 0.01,
  barMs: IND_BAR_MS,
  labelHorizonBars: 48,
  minTestSamplesPerDay: 20,
  minTrainSamples: 60,
  bootstrapResamples: 2000,
  bootstrapSeed: 20261129,
};

const MS_PER_DAY = 86_400_000;

export interface AiMetaSample {
  /** Istante dell'evento (ms): ordine temporale e giorno del blocco. */
  t0: number;
  /** Istante di uscita dell'etichetta (ms), `null` se sconosciuto. */
  t1: number | null;
  features: number[];
  /** 1 = UPPER, 0 = LOWER. */
  label: 0 | 1;
  /** Solo diagnostica: a quale ticker appartiene l'evento. Il modello non lo usa. */
  ticker?: string;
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

/**
 * AUC di Mann-Whitney con spareggi a 0,5, calcolata per ranghi (O(n log n)):
 * la somma dei ranghi medi dei positivi dà la stessa quantità dei confronti a
 * coppie, ma regge il bootstrap. `null` se manca una delle classi.
 */
export function rocAuc(labels: readonly number[], probabilities: readonly number[]): number | null {
  if (labels.length !== probabilities.length || !probabilities.every(Number.isFinite)) return null;
  const pairs = labels.map((label, index) => ({ label, p: probabilities[index] }));
  const positives = pairs.filter((pair) => pair.label === 1).length;
  const negatives = pairs.length - positives;
  if (positives === 0 || negatives === 0) return null;
  pairs.sort((left, right) => left.p - right.p);
  let rankSumPositives = 0;
  let index = 0;
  while (index < pairs.length) {
    let last = index;
    while (last + 1 < pairs.length && pairs[last + 1].p === pairs[index].p) last += 1;
    // Ranghi medi (1-based) per il gruppo di valori uguali.
    const averageRank = (index + last + 2) / 2;
    for (let cursor = index; cursor <= last; cursor += 1) {
      if (pairs[cursor].label === 1) rankSumPositives += averageRank;
    }
    index = last + 1;
  }
  const score = rankSumPositives - (positives * (positives + 1)) / 2;
  return Math.round((score / (positives * negatives)) * 10_000) / 10_000;
}

export function brierScore(labels: readonly number[], probabilities: readonly number[]): number | null {
  if (labels.length === 0 || labels.length !== probabilities.length) return null;
  const total = labels.reduce((sum, label, index) => sum + (probabilities[index] - label) ** 2, 0);
  return Math.round((total / labels.length) * 10_000) / 10_000;
}

/** Relazione fra l'intervallo dell'AUC e il caso: sotto, sopra o indistinguibile. */
export type ChanceRelation = 'below' | 'indistinguishable' | 'above' | 'unknown';

/** PRNG deterministico (mulberry32): stesso seed, stesso intervallo, ogni volta. */
function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

export interface BootstrapInterval {
  level: number;
  lower: number;
  upper: number;
  resamples: number;
  /** Repliche scartate perché prive di una delle due classi. */
  skipped: number;
}

/**
 * Intervallo bootstrap percentile dell'AUC, con resampling dei campioni
 * out-of-fold. Deterministico: seed fissa e nessuna dipendenza da `Math.random`.
 */
export function bootstrapAucInterval(
  labels: readonly number[],
  probabilities: readonly number[],
  config: Partial<AiMetaModelConfig> = {}
): BootstrapInterval | null {
  const cfg: AiMetaModelConfig = { ...AI_META_MODEL_DEFAULTS, ...config };
  if (labels.length !== probabilities.length || labels.length === 0) return null;
  const rng = createRng(cfg.bootstrapSeed);
  const values: number[] = [];
  let skipped = 0;
  for (let replicate = 0; replicate < cfg.bootstrapResamples; replicate += 1) {
    const resampledLabels: number[] = [];
    const resampledProbabilities: number[] = [];
    for (let index = 0; index < labels.length; index += 1) {
      const pick = Math.floor(rng() * labels.length);
      resampledLabels.push(labels[pick]);
      resampledProbabilities.push(probabilities[pick]);
    }
    const auc = rocAuc(resampledLabels, resampledProbabilities);
    if (auc === null) skipped += 1;
    else values.push(auc);
  }
  if (values.length === 0) return null;
  values.sort((a, b) => a - b);
  const alpha = (1 - 0.95) / 2;
  const percentile = (p: number) => values[Math.min(values.length - 1, Math.floor(p * (values.length - 1)))];
  return {
    level: 0.95,
    lower: Math.round(percentile(alpha) * 10_000) / 10_000,
    upper: Math.round(percentile(1 - alpha) * 10_000) / 10_000,
    resamples: values.length,
    skipped,
  };
}

export interface AiMetaPrediction {
  fold: number;
  /** Giorno UTC del blocco di test (`YYYY-MM-DD`). */
  day: string;
  t0: number;
  ticker?: string;
  label: 0 | 1;
  probability: number;
}

/**
 * Differenza fra due AUC (B meno A) con bootstrap deterministico indipendente
 * sui due gruppi: dice se il cambiamento di periodo è più grande del rumore.
 */
export function bootstrapAucDifference(
  a: { labels: readonly number[]; probabilities: readonly number[] },
  b: { labels: readonly number[]; probabilities: readonly number[] },
  config: Partial<AiMetaModelConfig> = {}
): { estimate: number; lower: number; upper: number; resamples: number } | null {
  const cfg: AiMetaModelConfig = { ...AI_META_MODEL_DEFAULTS, ...config };
  const estimateA = rocAuc(a.labels, a.probabilities);
  const estimateB = rocAuc(b.labels, b.probabilities);
  if (estimateA === null || estimateB === null) return null;
  const rng = createRng(cfg.bootstrapSeed);
  const draws: number[] = [];
  const resampleAuc = (labels: readonly number[], probabilities: readonly number[]) => {
    const resampledLabels: number[] = [];
    const resampledProbabilities: number[] = [];
    for (let index = 0; index < labels.length; index += 1) {
      const pick = Math.floor(rng() * labels.length);
      resampledLabels.push(labels[pick]);
      resampledProbabilities.push(probabilities[pick]);
    }
    return rocAuc(resampledLabels, resampledProbabilities);
  };
  for (let replicate = 0; replicate < cfg.bootstrapResamples; replicate += 1) {
    const aucA = resampleAuc(a.labels, a.probabilities);
    const aucB = resampleAuc(b.labels, b.probabilities);
    if (aucA !== null && aucB !== null) draws.push(aucB - aucA);
  }
  if (draws.length === 0) return null;
  draws.sort((left, right) => left - right);
  const percentile = (p: number) => draws[Math.min(draws.length - 1, Math.floor(p * (draws.length - 1)))];
  return {
    estimate: Math.round((estimateB - estimateA) * 10_000) / 10_000,
    lower: Math.round(percentile(0.025) * 10_000) / 10_000,
    upper: Math.round(percentile(0.975) * 10_000) / 10_000,
    resamples: draws.length,
  };
}

export interface DayAucEntry {
  day: string;
  auc: number | null;
  labels: number[];
  probabilities: number[];
}

/** AUC per giorno, una voce per blocco: la base di ogni statistica dentro il giorno. */
function dayAucEntries(predictions: readonly AiMetaPrediction[]): DayAucEntry[] {
  const days = [...new Set(predictions.map((row) => row.day))].sort();
  return days.map((day) => {
    const rows = predictions.filter((row) => row.day === day);
    const labels = rows.map((row) => row.label);
    const probabilities = rows.map((row) => row.probability);
    return { day, auc: rocAuc(labels, probabilities), labels, probabilities };
  });
}

export interface DayClusterInterval extends BootstrapInterval {
  /** Giorni ricampionati: le unità indipendenti, non le righe. */
  clusters: number;
  /** Estrazioni di giorno scartate perché nel ricampionamento erano a classe singola. */
  clustersSkipped: number;
}

/**
 * Intervallo bootstrap della media delle AUC giornaliere, ricampionando i GIORNI.
 *
 * Perché non le righe: gli eventi di una stessa giornata condividono regime,
 * barre e spesso si sovrappongono, quindi non sono indipendenti. Un bootstrap
 * i.i.d. sulle righe tratta 1.173 osservazioni correlate come 1.173 prove
 * indipendenti e restringe l'intervallo senza motivo. Qui si estraggono i giorni
 * con reimmissione (unità indipendenti) e, dentro ogni giorno estratto, le righe,
 * così l'intervallo tiene entrambi i livelli di variabilità. Con pochi giorni
 * valutati l'intervallo è grossolano: non va letto come asintotico.
 */
export function bootstrapDayAucInterval(
  predictions: readonly AiMetaPrediction[],
  config: Partial<AiMetaModelConfig> = {}
): DayClusterInterval | null {
  const cfg: AiMetaModelConfig = { ...AI_META_MODEL_DEFAULTS, ...config };
  const entries = dayAucEntries(predictions).filter((entry) => entry.auc !== null);
  if (entries.length === 0) return null;
  const rng = createRng(cfg.bootstrapSeed);
  const values: number[] = [];
  let skippedClusters = 0;
  let emptyReplicates = 0;
  for (let replicate = 0; replicate < cfg.bootstrapResamples; replicate += 1) {
    let weighted = 0;
    let total = 0;
    for (let draw = 0; draw < entries.length; draw += 1) {
      const entry = entries[Math.floor(rng() * entries.length)];
      const size = entry.labels.length;
      const labels: number[] = [];
      const probabilities: number[] = [];
      for (let index = 0; index < size; index += 1) {
        const pick = Math.floor(rng() * size);
        labels.push(entry.labels[pick]);
        probabilities.push(entry.probabilities[pick]);
      }
      const auc = rocAuc(labels, probabilities);
      if (auc === null) {
        skippedClusters += 1;
        continue;
      }
      weighted += auc * size;
      total += size;
    }
    if (total > 0) values.push(weighted / total);
    else emptyReplicates += 1;
  }
  if (values.length === 0) return null;
  values.sort((a, b) => a - b);
  const alpha = (1 - 0.95) / 2;
  const percentile = (p: number) => values[Math.min(values.length - 1, Math.floor(p * (values.length - 1)))];
  return {
    level: 0.95,
    lower: Math.round(percentile(alpha) * 10_000) / 10_000,
    upper: Math.round(percentile(1 - alpha) * 10_000) / 10_000,
    resamples: values.length,
    skipped: emptyReplicates,
    clusters: entries.length,
    clustersSkipped: skippedClusters,
  };
}

/**
 * AUC "dentro il giorno": media pesata delle AUC dei singoli giorni (metrica
 * primaria, con il suo intervallo per giorno) e AUC sui ranghi percentile dentro
 * ogni giorno (diagnostica).
 *
 * Serve a separare l'abilità di ordinare gli eventi di una stessa giornata dal
 * fatto che il modello dia probabilità più alte in giorni con più UPPER: il pool
 * dei due effetti è quello che può portare un AUC pooled sotto 0,5 senza alcun
 * segnale invertito.
 *
 * La media a pesi uguali per giorno è riportata per mostrare quanto la scelta dei
 * pesi muova il punto: con pochi giorni, pesare per eventi o per giorno sposta di
 * poco e l'intervallo per giorno è molto più largo di quella differenza.
 */
export function dayStratifiedAuc(
  predictions: readonly AiMetaPrediction[],
  config: Partial<AiMetaModelConfig> = {}
): {
  weightedMeanDayAuc: number | null;
  unweightedMeanDayAuc: number | null;
  evaluatedDays: number;
  /** Primario: ricampiona i giorni. */
  dayAucCi: DayClusterInterval | null;
  /** Diagnostica: pool dei ranghi percentile, con bootstrap i.i.d. sulle righe. */
  normalizedAuc: number | null;
  normalizedAucCi: BootstrapInterval | null;
} {
  const cfg: AiMetaModelConfig = { ...AI_META_MODEL_DEFAULTS, ...config };
  const entries = dayAucEntries(predictions);
  const evaluated = entries.filter((entry) => entry.auc !== null);
  const weighted = evaluated.reduce((total, entry) => total + (entry.auc as number) * entry.labels.length, 0);
  const totalSize = evaluated.reduce((total, entry) => total + entry.labels.length, 0);

  const normalizedProbabilities: number[] = [];
  const normalizedLabels: number[] = [];
  for (const entry of entries) {
    const sorted = entry.probabilities.map((p, index) => ({ index, p })).sort((a, b) => a.p - b.p);
    const ranks = new Array<number>(entry.probabilities.length).fill(0);
    let cursor = 0;
    while (cursor < sorted.length) {
      let last = cursor;
      while (last + 1 < sorted.length && sorted[last + 1].p === sorted[cursor].p) last += 1;
      const rank = sorted.length === 1 ? 0.5 : (cursor + last) / 2 / (sorted.length - 1);
      for (let index = cursor; index <= last; index += 1) ranks[sorted[index].index] = rank;
      cursor = last + 1;
    }
    entry.labels.forEach((label, index) => {
      normalizedLabels.push(label);
      normalizedProbabilities.push(ranks[index]);
    });
  }

  const round4 = (value: number) => Math.round(value * 10_000) / 10_000;
  return {
    weightedMeanDayAuc: totalSize === 0 ? null : round4(weighted / totalSize),
    unweightedMeanDayAuc:
      evaluated.length === 0
        ? null
        : round4(evaluated.reduce((total, entry) => total + (entry.auc as number), 0) / evaluated.length),
    evaluatedDays: evaluated.length,
    dayAucCi: bootstrapDayAucInterval(predictions, cfg),
    normalizedAuc: rocAuc(normalizedLabels, normalizedProbabilities),
    normalizedAucCi: bootstrapAucInterval(normalizedLabels, normalizedProbabilities, cfg),
  };
}

export interface AiMetaModelFoldReport {
  /** Indice progressivo del blocco, in ordine di calendario. */
  fold: number;
  /** Giorno del blocco in UTC (`YYYY-MM-DD`). */
  day: string;
  trainSize: number;
  testSize: number;
  purged: number;
  embargoed: number;
  /** Falso quando il blocco non ha passato da cui imparare (primo giorno). */
  evaluated: boolean;
  auc: number | null;
  brier: number | null;
}

export function chanceRelation(aucCi: BootstrapInterval | null): ChanceRelation {
  if (aucCi === null) return 'unknown';
  if (aucCi.upper < 0.5) return 'below';
  if (aucCi.lower > 0.5) return 'above';
  return 'indistinguishable';
}

export interface AiMetaModelReport {
  version: typeof AI_META_MODEL_VERSION;
  config: AiMetaModelConfig;
  samples: number;
  positives: number;
  negatives: number;
  days: number;
  folds: AiMetaModelFoldReport[];
  /**
   * Diagnostica, non metrica di verdetto: mescola giorni con quote UPPER diverse,
   * quindi il suo livello può scendere sotto 0,5 anche senza ranking invertito.
   */
  pooled: {
    n: number;
    auc: number | null;
    aucCi: BootstrapInterval | null;
    brier: number | null;
    /**
     * Brier del predittore costante alla frequenza di classe: se il modello non
     * scende sotto questo numero, non sa nulla che la base rate non dicesse già.
     */
    brierBaseline: number | null;
    vsChance: ChanceRelation;
  };
  /** Cosa dice l'intervallo della metrica primaria (dentro il giorno) sull'AUC 0,5. */
  vsChance: ChanceRelation;
  /** AUC dentro i giorni: separa il ranking intra-giorno dall'effetto di composizione. */
  dayStratified: {
    /** Media delle AUC giornaliere pesata per numerosità: metrica primaria. */
    weightedMeanDayAuc: number | null;
    /** Stessa media a pesi uguali per giorno: sensibilità alla scelta dei pesi. */
    unweightedMeanDayAuc: number | null;
    evaluatedDays: number;
    /** Intervallo primario: ricampiona i giorni (cluster), non le righe. */
    dayAucCi: DayClusterInterval | null;
    /** Diagnostica: pool dei ranghi percentile, IC i.i.d. sulle righe (ottimistico). */
    normalizedAuc: number | null;
    normalizedAucCi: BootstrapInterval | null;
  };
  /** Sotto AUC 0,5 il meta-modello non si usa: il report dice che è archiviato. */
  archived: boolean;
  /**
   * `kept` richiede che l'intervallo stia tutto sopra 0,5: un 0,51 con IC che
   * copre il caso non è un modello utile, è un pareggio.
   */
  verdict: 'insufficient' | 'archived' | 'indistinguishable' | 'kept';
  note: string;
}

export interface MetaModelVerdict {
  verdict: AiMetaModelReport['verdict'];
  vsChance: ChanceRelation;
  archived: boolean;
}

/**
 * Verdetto dalla metrica PRIMARIA: l'AUC sui ranghi percentile dentro il giorno e
 * il suo intervallo. Il pooled non entra qui, perché la quota di UPPER cambia da
 * giorno a giorno e quella composizione può portarlo sotto 0,5 senza alcun
 * ranking invertito. `archived` resta "AUC puntuale sotto 0,5" (stessa regola di
 * prima, metrica diversa); `kept` richiede l'intervallo tutto sopra 0,5.
 */
export function decideMetaModelVerdict(
  auc: number | null,
  aucCi: BootstrapInterval | null
): MetaModelVerdict {
  const vsChance = chanceRelation(aucCi);
  const verdict: AiMetaModelReport['verdict'] =
    auc === null ? 'insufficient' : auc < 0.5 ? 'archived' : vsChance === 'above' ? 'kept' : 'indistinguishable';
  return { verdict, vsChance, archived: verdict === 'archived' };
}

export interface CalendarBlock {
  day: number;
  testIndices: number[];
  trainIndices: number[];
  purgedIndices: number[];
  embargoedIndices: number[];
}

function dayKey(t0: number): number {
  return Math.floor(t0 / MS_PER_DAY);
}

function dayLabel(day: number): string {
  return new Date(day * MS_PER_DAY).toISOString().slice(0, 10);
}

/**
 * Blocchi di test ancorati al calendario, non alla numerosità: un giorno di
 * mercato = un blocco. Il training è solo passato (`end < inizio test - embargo`),
 * i campioni che si sovrappongono al test sono purgati e quelli entro l'embargo
 * prima/dopo il test sono esclusi: stessa semantica di `purgedKFold`, ma con
 * confini che non dipendono da quanti eventi cadono in un giorno.
 */
export function calendarWalkForwardBlocks(
  samples: readonly AiMetaSample[],
  spans: readonly SampleSpan[],
  config: Partial<AiMetaModelConfig> = {}
): CalendarBlock[] {
  const cfg: AiMetaModelConfig = { ...AI_META_MODEL_DEFAULTS, ...config };
  const byDay = new Map<number, number[]>();
  samples.forEach((sample, index) => {
    const key = dayKey(sample.t0);
    const bucket = byDay.get(key);
    if (bucket) bucket.push(index);
    else byDay.set(key, [index]);
  });

  const blocks: CalendarBlock[] = [];
  for (const day of [...byDay.keys()].sort((a, b) => a - b)) {
    const testIndices = byDay.get(day) ?? [];
    if (testIndices.length < cfg.minTestSamplesPerDay) continue;
    const testStart = Math.min(...testIndices.map((index) => spans[index].startIndex));
    const testEnd = Math.max(...testIndices.map((index) => spans[index].endIndex));
    const testSet = new Set(testIndices);
    const trainIndices: number[] = [];
    const purgedIndices: number[] = [];
    const embargoedIndices: number[] = [];
    samples.forEach((_sample, index) => {
      if (testSet.has(index)) return;
      const span = spans[index];
      const overlaps = span.startIndex <= testEnd && span.endIndex >= testStart;
      if (overlaps) {
        purgedIndices.push(index);
        return;
      }
      const inEmbargo =
        (span.startIndex > testEnd && span.startIndex <= testEnd + cfg.embargoBars) ||
        (span.endIndex >= testStart - cfg.embargoBars && span.startIndex < testStart);
      if (inEmbargo) {
        embargoedIndices.push(index);
        return;
      }
      if (span.endIndex < testStart - cfg.embargoBars) trainIndices.push(index);
    });
    blocks.push({ day, testIndices, trainIndices, purgedIndices, embargoedIndices });
  }
  return blocks;
}

/**
 * Walk-forward sui blocchi di calendario: per ogni giorno valutato il modello
 * vede solo i campioni precedenti. La restrizione al passato è ciò che rende la
 * validazione "in avanti".
 */
function walkForwardFolds(
  samples: readonly AiMetaSample[],
  config: AiMetaModelConfig
): { folds: AiMetaModelFoldReport[]; predictions: AiMetaPrediction[] } {
  const spans = buildAbsoluteSpans(samples, config);
  const folds: AiMetaModelFoldReport[] = [];
  const predictions: AiMetaPrediction[] = [];

  for (const block of calendarWalkForwardBlocks(samples, spans, config)) {
    const trainSamples = block.trainIndices.map((index) => samples[index]);
    const testSamples = block.testIndices.map((index) => samples[index]);
    const base = {
      fold: folds.length,
      day: dayLabel(block.day),
      trainSize: trainSamples.length,
      testSize: testSamples.length,
      purged: block.purgedIndices.length,
      embargoed: block.embargoedIndices.length,
    };

    if (trainSamples.length < config.minTrainSamples) {
      folds.push({ ...base, evaluated: false, auc: null, brier: null });
      continue;
    }

    const model = trainLogistic(trainSamples, config);
    const probabilities = testSamples.map((sample) => predictProbability(model, sample.features));
    const labels = testSamples.map((sample) => sample.label);
    testSamples.forEach((sample, index) => {
      predictions.push({
        fold: base.fold,
        day: base.day,
        t0: sample.t0,
        ticker: sample.ticker,
        label: sample.label,
        probability: probabilities[index],
      });
    });
    folds.push({ ...base, evaluated: true, auc: rocAuc(labels, probabilities), brier: brierScore(labels, probabilities) });
  }

  return { folds, predictions };
}

function sortSamples(samples: readonly AiMetaSample[]): AiMetaSample[] {
  return [...samples].sort((a, b) => a.t0 - b.t0 || (a.t1 ?? 0) - (b.t1 ?? 0));
}

/**
 * Predizioni out-of-fold con giorno, istante e ticker: la base delle diagnosi
 * (per periodo, per classe, per ticker) senza rieseguire il modello.
 */
export function outOfFoldPredictions(
  samples: readonly AiMetaSample[],
  config: Partial<AiMetaModelConfig> = {}
): AiMetaPrediction[] {
  const cfg: AiMetaModelConfig = { ...AI_META_MODEL_DEFAULTS, ...config };
  return walkForwardFolds(sortSamples(samples), cfg).predictions;
}

/** Report completo: AUC out-of-fold, intervallo bootstrap, verdetto. */
export function evaluateMetaModel(
  samples: readonly AiMetaSample[],
  config: Partial<AiMetaModelConfig> = {}
): AiMetaModelReport {
  const cfg: AiMetaModelConfig = { ...AI_META_MODEL_DEFAULTS, ...config };
  // Ordine strettamente temporale: a parità di istante, prima l'uscita più corta.
  const ordered = sortSamples(samples);
  const { folds, predictions } = walkForwardFolds(ordered, cfg);
  const labels = predictions.map((row) => row.label);
  const probabilities = predictions.map((row) => row.probability);
  const auc = rocAuc(labels, probabilities);
  const aucCi = bootstrapAucInterval(labels, probabilities, cfg);
  const brier = brierScore(labels, probabilities);
  const positives = ordered.filter((sample) => sample.label === 1).length;
  const predictionPositives = labels.filter((label) => label === 1).length;
  const positiveRate = predictionPositives / Math.max(1, predictions.length);
  const brierBaseline =
    predictions.length === 0 ? null : Math.round(positiveRate * (1 - positiveRate) * 10_000) / 10_000;
  const dayStratified = dayStratifiedAuc(predictions, cfg);
  // Metrica primaria: media delle AUC giornaliere, con intervallo ricampionato
  // per giorno. Il pooled resta nel report come diagnostica del perché la sua
  // composizione può contraddire il verdetto.
  const primary = decideMetaModelVerdict(dayStratified.weightedMeanDayAuc, dayStratified.dayAucCi);

  return {
    version: AI_META_MODEL_VERSION,
    config: cfg,
    samples: ordered.length,
    positives,
    negatives: ordered.length - positives,
    days: new Set(ordered.map((sample) => dayKey(sample.t0))).size,
    folds,
    pooled: {
      n: predictions.length,
      auc,
      aucCi,
      brier,
      brierBaseline,
      vsChance: chanceRelation(aucCi),
    },
    vsChance: primary.vsChance,
    dayStratified,
    archived: primary.archived,
    verdict: primary.verdict,
    note:
      'Diagnostica: nessun effetto su selezione, gate o punteggi. Blocchi di test per giorno ' +
      'UTC, purge ed embargo su slot di barra assoluti (tempo / barMs), feature causali, ' +
      'standardizzazione sul solo training; intervallo AUC con bootstrap deterministico. ' +
      'La metrica primaria è la media delle AUC giornaliere pesata per numerosità ' +
      '(`weightedMeanDayAuc`): sotto 0,5 il modello è archiviato, sopra 0,5 è `kept` solo se ' +
      'l\'intervallo esclude lo 0,5, altrimenti `indistinguishable`. Il suo intervallo ' +
      '(`dayAucCi`) ricampiona i GIORNI, non le righe (cluster bootstrap a due stadi: giorni ' +
      'con reimmissione, poi righe dentro il giorno), perché righe dello stesso giorno ' +
      'condividono regime, barre ed eventi sovrapposti; con pochi giorni valutati l\'intervallo ' +
      'è grossolano e non va letto come asintotico. `normalizedAuc`/`normalizedAucCi` restano ' +
      'diagnostici: il pool dei ranghi percentile mescola coppie fra giorni e il bootstrap per ' +
      'righe è ottimistico. L\'AUC pooled è diagnostica per lo stesso motivo (la quota UPPER ' +
      'cambia molto da giorno a giorno) e non decide.',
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
