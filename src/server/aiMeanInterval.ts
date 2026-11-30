/**
 * Intervallo bootstrap della media (Fase 5.2).
 *
 * Il pannello mostrava `edgeR` come numero puntuale: +0,25 senza sapere se è
 * +0,25 ± 0,1 o ± 0,8. Qui la stessa infrastruttura deterministica della
 * calibrazione (seed fissa, nessun orologio) applicata a una singola media.
 */

export const AI_MEAN_INTERVAL_ITERATIONS = 2000;
export const AI_MEAN_INTERVAL_SEED = 0x5eed1a7e;
export const AI_MEAN_INTERVAL_CONFIDENCE = 0.95;
/**
 * Scostamento della seed usato per la DIFFERENZA fra due medie: se condividesse
 * la seed dell'intervallo di una singola media, i due numeri nel pannello
 * sembrerebbero indipendenti senza esserlo.
 */
export const AI_MEAN_DIFFERENCE_SEED_OFFSET = 3;

/** PRNG deterministico (mulberry32): stessa seed, stesso risultato. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return Number.NaN;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.floor(p * (sorted.length - 1))));
  return sorted[index];
}

export interface MeanInterval {
  lower: number;
  upper: number;
  mean: number;
  n: number;
  method: 'bootstrap-percentile';
  iterations: number;
  seed: number;
  confidence: number;
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

/**
 * Intervallo percentile della media. `null` sotto due valori: con un solo
 * numero l'intervallo sarebbe una certezza finta.
 *
 * Nota onesta: descrive l'incertezza campionaria del segno, non una probabilità
 * di profitto.
 */
export interface MeanDifferenceInterval {
  difference: number;
  lower: number;
  upper: number;
  meanA: number;
  meanB: number;
  nA: number;
  nB: number;
  method: 'bootstrap-percentile';
  iterations: number;
  seed: number;
  confidence: number;
}

/**
 * Intervallo percentile della DIFFERENZA fra le medie di due gruppi (2.4):
 * l'edge "bonus alto meno bonus zero" senza il quale un +0,3 R non si distingue
 * da rumore. Ogni replica ricampiona i due gruppi e sottrae le medie, quindi
 * l'intervallo e' quello della differenza, non due intervalli accostati.
 *
 * `null` se uno dei gruppi ha meno di due valori: con un solo numero per lato
 * l'intervallo sarebbe una certezza finta.
 */
export function bootstrapMeanDifferenceInterval(
  a: readonly number[],
  b: readonly number[],
  options: { iterations?: number; seed?: number; confidence?: number } = {}
): MeanDifferenceInterval | null {
  const cleanA = a.filter((value) => Number.isFinite(value));
  const cleanB = b.filter((value) => Number.isFinite(value));
  if (cleanA.length < 2 || cleanB.length < 2) return null;
  const iterations = Math.max(100, Math.floor(options.iterations ?? AI_MEAN_INTERVAL_ITERATIONS));
  const seed = Number.isFinite(options.seed)
    ? Number(options.seed)
    : AI_MEAN_INTERVAL_SEED + AI_MEAN_DIFFERENCE_SEED_OFFSET;
  const confidence =
    Number.isFinite(options.confidence) && Number(options.confidence) > 0 && Number(options.confidence) < 1
      ? Number(options.confidence)
      : AI_MEAN_INTERVAL_CONFIDENCE;

  const random = mulberry32(seed);
  const differences: number[] = new Array(iterations);
  const nA = cleanA.length;
  const nB = cleanB.length;
  for (let i = 0; i < iterations; i += 1) {
    let sumA = 0;
    for (let j = 0; j < nA; j += 1) sumA += cleanA[Math.floor(random() * nA)];
    let sumB = 0;
    for (let j = 0; j < nB; j += 1) sumB += cleanB[Math.floor(random() * nB)];
    differences[i] = sumA / nA - sumB / nB;
  }
  differences.sort((x, y) => x - y);
  const alpha = (1 - confidence) / 2;
  const meanA = cleanA.reduce((sum, value) => sum + value, 0) / nA;
  const meanB = cleanB.reduce((sum, value) => sum + value, 0) / nB;
  return {
    difference: round4(meanA - meanB),
    lower: round4(percentile(differences, alpha)),
    upper: round4(percentile(differences, 1 - alpha)),
    meanA: round4(meanA),
    meanB: round4(meanB),
    nA,
    nB,
    method: 'bootstrap-percentile',
    iterations,
    seed,
    confidence,
  };
}

export interface EdgeDifferenceInterval {
  /** edge(challenger) − edge(champion), con edge = media(AZIONE) − media(SCARTO). */
  difference: number;
  lower: number;
  upper: number;
  edgeChallenger: number;
  edgeChampion: number;
  nChallengerAction: number;
  nChallengerSkip: number;
  nChampionAction: number;
  nChampionSkip: number;
  method: 'bootstrap-percentile';
  iterations: number;
  seed: number;
  confidence: number;
}

/**
 * Intervallo bootstrap della DIFFERENZA fra due edge (9.7).
 *
 * Perché non la media di tutte le righe: champion/challenger confronta la
 * capacità di separare AZIONE da SCARTO, non il livello medio. La differenza è
 * `(m_A − m_S)_challenger − (m_A − m_S)_champion`; ogni replica ricampiona i
 * quattro gruppi e ricalcola le due differenze, quindi l'intervallo è quello
 * della differenza fra edge, non due intervalli accostati.
 *
 * `null` se un gruppo ha meno di due valori: con un solo numero per lato
 * l'intervallo sarebbe una certezza finta.
 */
export function bootstrapEdgeDifferenceInterval(input: {
  challengerAction: readonly number[];
  challengerSkip: readonly number[];
  championAction: readonly number[];
  championSkip: readonly number[];
  options?: { iterations?: number; seed?: number; confidence?: number };
}): EdgeDifferenceInterval | null {
  const groups = {
    challengerAction: input.challengerAction.filter((value) => Number.isFinite(value)),
    challengerSkip: input.challengerSkip.filter((value) => Number.isFinite(value)),
    championAction: input.championAction.filter((value) => Number.isFinite(value)),
    championSkip: input.championSkip.filter((value) => Number.isFinite(value)),
  };
  if (Object.values(groups).some((values) => values.length < 2)) return null;

  const options = input.options ?? {};
  const iterations = Math.max(100, Math.floor(options.iterations ?? AI_MEAN_INTERVAL_ITERATIONS));
  const seed = Number.isFinite(options.seed)
    ? Number(options.seed)
    : AI_MEAN_INTERVAL_SEED + AI_MEAN_DIFFERENCE_SEED_OFFSET;
  const confidence =
    Number.isFinite(options.confidence) && Number(options.confidence) > 0 && Number(options.confidence) < 1
      ? Number(options.confidence)
      : AI_MEAN_INTERVAL_CONFIDENCE;

  const random = mulberry32(seed);
  const meanOf = (values: readonly number[]) => {
    let sum = 0;
    for (let index = 0; index < values.length; index += 1) {
      sum += values[Math.floor(random() * values.length)];
    }
    return sum / values.length;
  };
  const differences: number[] = [];
  for (let replicate = 0; replicate < iterations; replicate += 1) {
    const edgeChallenger = meanOf(groups.challengerAction) - meanOf(groups.challengerSkip);
    const edgeChampion = meanOf(groups.championAction) - meanOf(groups.championSkip);
    differences.push(edgeChallenger - edgeChampion);
  }
  differences.sort((a, b) => a - b);
  const alpha = (1 - confidence) / 2;
  const average = (values: readonly number[]) =>
    round4(values.reduce((sum, value) => sum + value, 0) / values.length);
  const edgeChallenger = average(groups.challengerAction) - average(groups.challengerSkip);
  const edgeChampion = average(groups.championAction) - average(groups.championSkip);
  return {
    difference: round4(edgeChallenger - edgeChampion),
    lower: round4(percentile(differences, alpha)),
    upper: round4(percentile(differences, 1 - alpha)),
    edgeChallenger: round4(edgeChallenger),
    edgeChampion: round4(edgeChampion),
    nChallengerAction: groups.challengerAction.length,
    nChallengerSkip: groups.challengerSkip.length,
    nChampionAction: groups.championAction.length,
    nChampionSkip: groups.championSkip.length,
    method: 'bootstrap-percentile',
    iterations,
    seed,
    confidence,
  };
}

export function bootstrapMeanInterval(
  values: readonly number[],
  options: { iterations?: number; seed?: number; confidence?: number } = {}
): MeanInterval | null {
  const clean = values.filter((value) => Number.isFinite(value));
  if (clean.length < 2) return null;
  const iterations = Math.max(100, Math.floor(options.iterations ?? AI_MEAN_INTERVAL_ITERATIONS));
  const seed = Number.isFinite(options.seed) ? Number(options.seed) : AI_MEAN_INTERVAL_SEED;
  const confidence =
    Number.isFinite(options.confidence) && Number(options.confidence) > 0 && Number(options.confidence) < 1
      ? Number(options.confidence)
      : AI_MEAN_INTERVAL_CONFIDENCE;

  const random = mulberry32(seed);
  const means: number[] = new Array(iterations);
  const n = clean.length;
  for (let i = 0; i < iterations; i += 1) {
    let sum = 0;
    for (let j = 0; j < n; j += 1) sum += clean[Math.floor(random() * n)];
    means[i] = sum / n;
  }
  means.sort((a, b) => a - b);
  const alpha = (1 - confidence) / 2;
  const mean = clean.reduce((sum, value) => sum + value, 0) / n;
  return {
    lower: round4(percentile(means, alpha)),
    upper: round4(percentile(means, 1 - alpha)),
    mean: round4(mean),
    n,
    method: 'bootstrap-percentile',
    iterations,
    seed,
    confidence,
  };
}
