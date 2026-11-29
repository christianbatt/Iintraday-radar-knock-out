/**
 * DIAGNOSI DELL'INVERSIONE DEL META-MODELLO 8.2.
 *
 * Domanda: l'AUC out-of-fold sotto 0,5 dipende dal periodo (giorni/regimi) o
 * dalla classe (UPPER vs LOWER)? Nessuna feature nuova e nessun modello nuovo:
 * si riusano solo le predizioni out-of-fold già prodotte da 8.2.
 *
 * Le diagnosi:
 * - per giorno: AUC con IC bootstrap, numerosità, quota UPPER, Brier;
 * - per periodo: prima metà dei blocchi vs seconda metà, con IC sulla differenza;
 * - per classe: probabilità media per classe, recall a soglia 0,5 e balanced
 *   accuracy (l'AUC è simmetrica per classe: se scende sotto 0,5, il rank degli
 *   UPPER è più basso di quello dei LOWER);
 * - per ticker: quante volte l'AUC locale sta sotto 0,5 (inversione diffusa o di
 *   pochi titoli);
 * - covariate del giorno: quota UPPER, rendimento medio e volatilità media.
 *
 * Uso: `npx tsx scripts/ai_meta_model_diagnostics.ts` (deterministico, no timestamp)
 */

import fs from 'node:fs';
import path from 'node:path';

import {
  AI_META_MODEL_DEFAULTS,
  bootstrapAucDifference,
  bootstrapAucInterval,
  brierScore,
  dayStratifiedAuc,
  outOfFoldPredictions,
  rocAuc,
  type AiMetaPrediction,
} from '../src/server/aiMetaModel';
import { loadMetaSamples } from './ai_meta_samples';

const ROOT = process.cwd();
const OUT_DIR = path.join(ROOT, 'artifacts', 'audit');
const OUT_PATH = path.join(OUT_DIR, 'meta-model-diagnostics-2026-11-29.json');
const DAY_BOOTSTRAP = 600;

const { samples, counts, rows, datasetExists, sources } = loadMetaSamples();
const predictions = outOfFoldPredictions(samples);

const round4 = (value: number) => Math.round(value * 10_000) / 10_000;
const mean = (values: readonly number[]) =>
  values.length === 0 ? null : round4(values.reduce((total, value) => total + value, 0) / values.length);

function pearson(xs: readonly number[], ys: readonly number[]): number | null {
  const pairs = xs.map((x, index) => ({ x, y: ys[index] })).filter((pair) => Number.isFinite(pair.y));
  if (pairs.length < 3) return null;
  const meanX = pairs.reduce((total, pair) => total + pair.x, 0) / pairs.length;
  const meanY = pairs.reduce((total, pair) => total + pair.y, 0) / pairs.length;
  let covariance = 0;
  let varianceX = 0;
  let varianceY = 0;
  for (const pair of pairs) {
    covariance += (pair.x - meanX) * (pair.y - meanY);
    varianceX += (pair.x - meanX) ** 2;
    varianceY += (pair.y - meanY) ** 2;
  }
  if (varianceX <= 0 || varianceY <= 0) return null;
  return round4(covariance / Math.sqrt(varianceX * varianceY));
}

function summarize(rows_: readonly AiMetaPrediction[]) {
  const labels = rows_.map((row) => row.label);
  const probabilities = rows_.map((row) => row.probability);
  const upperRows = rows_.filter((row) => row.label === 1);
  const lowerRows = rows_.filter((row) => row.label === 0);
  const recallUpper = upperRows.length === 0
    ? null
    : round4(upperRows.filter((row) => row.probability >= 0.5).length / upperRows.length);
  const recallLower = lowerRows.length === 0
    ? null
    : round4(lowerRows.filter((row) => row.probability < 0.5).length / lowerRows.length);
  return {
    n: rows_.length,
    upper: upperRows.length,
    lower: lowerRows.length,
    upperShare: rows_.length === 0 ? null : round4(upperRows.length / rows_.length),
    auc: rocAuc(labels, probabilities),
    aucCi: rows_.length >= 30
      ? bootstrapAucInterval(labels, probabilities, { bootstrapResamples: DAY_BOOTSTRAP })
      : null,
    brier: brierScore(labels, probabilities),
    meanProbability: mean(rows_.map((row) => row.probability)),
    meanProbabilityUpper: mean(upperRows.map((row) => row.probability)),
    meanProbabilityLower: mean(lowerRows.map((row) => row.probability)),
    recallUpperAtHalf: recallUpper,
    recallLowerAtHalf: recallLower,
    balancedAccuracy:
      recallUpper === null || recallLower === null ? null : round4((recallUpper + recallLower) / 2),
  };
}

const dayOrder = [...new Set(predictions.map((row) => row.day))];
const byDay = dayOrder.map((day) => ({
  day,
  ...summarize(predictions.filter((row) => row.day === day)),
}));

// La lettura dentro il giorno vive nel modulo: qui si usa, non si ricopia.
const dayStratified = dayStratifiedAuc(predictions, { bootstrapResamples: 1000 });

// Covariate del giorno dalle feature già esistenti (ret_1 e vol_20), non nuove.
const samplesByDay = new Map<string, typeof samples>();
for (const sample of samples) {
  const day = new Date(sample.t0).toISOString().slice(0, 10);
  const bucket = samplesByDay.get(day);
  if (bucket) bucket.push(sample);
  else samplesByDay.set(day, [sample]);
}
const covariateByDay = byDay.map((entry) => {
  const daySamples = samplesByDay.get(entry.day) ?? [];
  return {
    day: entry.day,
    meanRet1: mean(daySamples.map((sample) => sample.features[0] ?? 0)),
    meanVol20: mean(daySamples.map((sample) => sample.features[3] ?? 0)),
  };
});

const half = Math.ceil(dayOrder.length / 2);
const firstDays = dayOrder.slice(0, half);
const secondDays = dayOrder.slice(half);
const firstHalfRows = predictions.filter((row) => firstDays.includes(row.day));
const secondHalfRows = predictions.filter((row) => secondDays.includes(row.day));
const firstHalf = summarize(firstHalfRows);
const secondHalf = summarize(secondHalfRows);
const halfDifference = bootstrapAucDifference(
  { labels: firstHalfRows.map((row) => row.label), probabilities: firstHalfRows.map((row) => row.probability) },
  { labels: secondHalfRows.map((row) => row.label), probabilities: secondHalfRows.map((row) => row.probability) },
  { bootstrapResamples: 1000 }
);

const tickerMin = 20;
const tickers = [...new Set(predictions.map((row) => row.ticker).filter((ticker): ticker is string => !!ticker))]
  .map((ticker) => ({ ticker, ...summarize(predictions.filter((row) => row.ticker === ticker)) }))
  .filter((entry) => entry.n >= tickerMin);
const tickerBelow = tickers.filter((entry) => entry.auc !== null && (entry.auc as number) < 0.5).length;

const overall = summarize(predictions);
const daysBelow = byDay.filter((entry) => entry.auc !== null && (entry.auc as number) < 0.5).length;
const daysCiBelow = byDay.filter((entry) => entry.aucCi !== null && entry.aucCi.upper < 0.5).length;
const daysCiAbove = byDay.filter((entry) => entry.aucCi !== null && entry.aucCi.lower > 0.5).length;

const aucByDay = byDay.map((entry) => entry.auc ?? NaN);
const correlations = {
  upperShareVsAuc: pearson(byDay.map((entry) => entry.upperShare ?? 0), aucByDay),
  upperShareVsMeanProbability: pearson(
    byDay.map((entry) => entry.upperShare ?? 0),
    byDay.map((entry) => entry.meanProbability ?? NaN)
  ),
  meanRet1VsAuc: pearson(covariateByDay.map((entry) => entry.meanRet1 ?? 0), aucByDay),
  meanVol20VsAuc: pearson(covariateByDay.map((entry) => entry.meanVol20 ?? 0), aucByDay),
};
const fmt = (value: number | null | undefined) => (value === null || value === undefined ? '—' : String(value));

const output = {
  source: { ...sources, datasetExists },
  sampleCounts: counts,
  datasetRows: rows,
  config: AI_META_MODEL_DEFAULTS,
  predictions: { n: predictions.length, days: dayOrder, pooled: overall },
  byPeriod: {
    firstHalf: { days: firstDays, ...firstHalf },
    secondHalf: { days: secondDays, ...secondHalf },
    differenceSecondMinusFirst: halfDifference,
  },
  pooledVsWithinDay: {
    pooledAuc: overall.auc,
    ...dayStratified,
  },
  byDay,
  covariateByDay,
  byTicker: { minEvents: tickerMin, evaluated: tickers.length, belowChance: tickerBelow, tickers },
  correlations,
  findings: [
    `AUC aggregata ${fmt(overall.auc)} (IC ${fmt(overall.aucCi?.lower)}–${fmt(overall.aucCi?.upper)}) su n=${overall.n}.`,
    `Periodo: prima metà (${firstDays.join(', ')}) AUC ${fmt(firstHalf.auc)}, seconda metà (${secondDays.join(', ')}) AUC ${fmt(secondHalf.auc)}; differenza ${fmt(halfDifference?.estimate)} (IC ${fmt(halfDifference?.lower)}–${fmt(halfDifference?.upper)}).`,
    `Giorni: ${daysBelow} sotto 0,5 e ${dayOrder.length - daysBelow} sopra; ${daysCiBelow} con IC tutto sotto 0,5, ${daysCiAbove} con IC tutto sopra.`,
    `Classe: probabilità media UPPER ${fmt(overall.meanProbabilityUpper)} vs LOWER ${fmt(overall.meanProbabilityLower)}; recall a 0,5 UPPER ${fmt(overall.recallUpperAtHalf)}, LOWER ${fmt(overall.recallLowerAtHalf)}; balanced accuracy ${fmt(overall.balancedAccuracy)}.`,
    `Pool contro giorni: AUC pooled ${fmt(overall.auc)}, media delle AUC giornaliere con un giorno un peso ${fmt(dayStratified.meanDayAuc)} (IC per giorno ${fmt(dayStratified.dayAucCi?.lower)}–${fmt(dayStratified.dayAucCi?.upper)}), AUC sui ranghi dentro il giorno ${fmt(dayStratified.normalizedAuc)} (IC per righe, ottimistico: ${fmt(dayStratified.normalizedAucCi?.lower)}–${fmt(dayStratified.normalizedAucCi?.upper)}).`,
    `Ticker: ${tickerBelow} su ${tickers.length} con almeno ${tickerMin} eventi hanno AUC sotto 0,5.`,
    `Quota UPPER e probabilità media per giorno: corr ${fmt(correlations.upperShareVsMeanProbability)}.`,
    `Covariate del giorno: corr(quota UPPER, AUC) ${fmt(correlations.upperShareVsAuc)}, corr(ret_1 medio, AUC) ${fmt(correlations.meanRet1VsAuc)}, corr(vol_20 media, AUC) ${fmt(correlations.meanVol20VsAuc)}.`,
  ],
};

console.log('== Diagnosi inversione 8.2 ==');
console.log(`campioni ${samples.length} · predizioni out-of-fold ${predictions.length} · giorni ${dayOrder.length}`);
for (const entry of byDay) {
  console.log(
    `  ${entry.day}: n ${entry.n} (UPPER ${entry.upperShare}) AUC ${entry.auc} ` +
      `[IC ${entry.aucCi?.lower ?? '—'}–${entry.aucCi?.upper ?? '—'}] Brier ${entry.brier} ` +
      `p↑ ${entry.meanProbabilityUpper} p↓ ${entry.meanProbabilityLower}`
  );
}
console.log(
  `  prima metà AUC ${firstHalf.auc} · seconda metà AUC ${secondHalf.auc} · ` +
    `differenza ${halfDifference?.estimate} (IC ${halfDifference?.lower}–${halfDifference?.upper})`
);
console.log(
  `  classe: recall↑ ${overall.recallUpperAtHalf} recall↓ ${overall.recallLowerAtHalf} · ` +
    `BC ${overall.balancedAccuracy} · p media ↑ ${overall.meanProbabilityUpper} ↓ ${overall.meanProbabilityLower}`
);
console.log(
  `  ticker: ${tickerBelow}/${tickers.length} sotto 0,5 · correlazioni ` +
    `quotaUPPER ${fmt(correlations.upperShareVsAuc)} ret1 ${fmt(correlations.meanRet1VsAuc)} ` +
    `vol20 ${fmt(correlations.meanVol20VsAuc)}`
);

if (!fs.existsSync(OUT_DIR)) fs.mkdirSync(OUT_DIR, { recursive: true });
fs.writeFileSync(OUT_PATH, JSON.stringify(output, null, 2) + '\n');
console.log(`report: ${path.relative(ROOT, OUT_PATH)}`);
