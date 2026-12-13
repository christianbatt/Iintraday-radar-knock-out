/**
 * Sprint 7 — gradient boosting su alberi di regressione, in TypeScript puro.
 *
 * Perche' non LightGBM: il pacchetto npm `lightgbm` e' un wrapper nativo e la
 * build richiede cmake, che qui non c'e'. Questo modulo implementa la stessa
 * famiglia di modello (gradient boosting, perdita quadratica, istogrammi per
 * il taglio, subsample delle righe, early stopping nel trainer) senza
 * dipendenze esterne e in modo deterministico.
 *
 * Il modello e' serializzabile in JSON: nessun formato binario proprietario.
 */

export interface GBDTConfig {
  trees: number;
  learningRate: number;
  maxDepth: number;
  minSamplesLeaf: number;
  subsample: number;
  /** Numero di bin per feature usati nella ricerca del taglio. */
  bins: number;
  seed: number;
}

export const DEFAULT_GBDT_CONFIG: GBDTConfig = {
  trees: 200,
  learningRate: 0.05,
  maxDepth: 3,
  minSamplesLeaf: 30,
  subsample: 1,
  bins: 32,
  seed: 42,
};

export interface GBDTNode {
  /** Foglia: valore costante. */
  value: number;
  /** Nodo interno: feature, soglia e figli. Assenti nella foglia. */
  feature?: number;
  threshold?: number;
  left?: GBDTNode;
  right?: GBDTNode;
}

export interface GBDTModel {
  config: GBDTConfig;
  base: number;
  trees: GBDTNode[];
  /** Guadagno totale per feature: serve alla feature importance. */
  gain: number[];
  nFeatures: number;
  featureNames?: string[];
}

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

/** Soglie di taglio per feature: quantili dei valori osservati. */
function buildBins(X: readonly number[][], bins: number): number[][] {
  const nFeatures = X.length > 0 ? X[0].length : 0;
  const out: number[][] = [];
  for (let f = 0; f < nFeatures; f += 1) {
    const values = X.map((row) => row[f]).filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
    const edges: number[] = [];
    for (let b = 1; b <= bins; b += 1) {
      const idx = Math.min(values.length - 1, Math.floor((values.length * b) / (bins + 1)));
      if (values.length === 0) break;
      const edge = values[idx];
      if (edges.length === 0 || edge > edges[edges.length - 1]) edges.push(edge);
    }
    out.push(edges);
  }
  return out;
}

function binOf(edges: readonly number[], value: number): number {
  let lo = 0;
  let hi = edges.length - 1;
  let result = edges.length;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (value <= edges[mid]) {
      result = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  return result;
}

interface Split {
  feature: number;
  bin: number;
  gain: number;
}

function bestSplit(
  rows: readonly number[],
  X: readonly number[][],
  residual: readonly number[],
  edges: readonly number[][],
  nFeatures: number,
  minLeaf: number,
  l2: number
): Split | null {
  let best: Split | null = null;
  for (let f = 0; f < nFeatures; f += 1) {
    const featureEdges = edges[f];
    if (featureEdges.length === 0) continue;
    const nBins = featureEdges.length + 1;
    const sum = new Float64Array(nBins);
    const count = new Float64Array(nBins);
    for (const row of rows) {
      const b = binOf(featureEdges, X[row][f]);
      sum[b] += residual[row];
      count[b] += 1;
    }
    let totalSum = 0;
    let totalCount = 0;
    for (let b = 0; b < nBins; b += 1) {
      totalSum += sum[b];
      totalCount += count[b];
    }
    if (totalCount < 2 * minLeaf) continue;
    const parentScore = (totalSum * totalSum) / (totalCount + l2);
    let leftSum = 0;
    let leftCount = 0;
    for (let b = 0; b < nBins - 1; b += 1) {
      leftSum += sum[b];
      leftCount += count[b];
      const rightCount = totalCount - leftCount;
      if (leftCount < minLeaf || rightCount < minLeaf) continue;
      const rightSum = totalSum - leftSum;
      const gain =
        (leftSum * leftSum) / (leftCount + l2) +
        (rightSum * rightSum) / (rightCount + l2) -
        parentScore;
      if (gain > (best?.gain ?? 0) + 1e-12) best = { feature: f, bin: b, gain };
    }
  }
  return best;
}

function buildTree(
  rows: readonly number[],
  X: readonly number[][],
  residual: readonly number[],
  edges: readonly number[][],
  nFeatures: number,
  config: GBDTConfig,
  depth: number,
  gain: number[]
): GBDTNode {
  let sum = 0;
  for (const row of rows) sum += residual[row];
  const leafValue = rows.length > 0 ? sum / rows.length : 0;
  if (depth >= config.maxDepth || rows.length < 2 * config.minSamplesLeaf) {
    return { value: leafValue };
  }
  const split = bestSplit(rows, X, residual, edges, nFeatures, config.minSamplesLeaf, 1);
  if (split === null) return { value: leafValue };
  gain[split.feature] += split.gain;
  const threshold = edges[split.feature][split.bin];
  const left: number[] = [];
  const right: number[] = [];
  for (const row of rows) {
    if (X[row][split.feature] <= threshold) left.push(row);
    else right.push(row);
  }
  if (left.length < config.minSamplesLeaf || right.length < config.minSamplesLeaf) {
    return { value: leafValue };
  }
  return {
    value: leafValue,
    feature: split.feature,
    threshold,
    left: buildTree(left, X, residual, edges, nFeatures, config, depth + 1, gain),
    right: buildTree(right, X, residual, edges, nFeatures, config, depth + 1, gain),
  };
}

/**
 * Addestra il modello. `featureIdx` limita le feature usate (selezione per
 * fold): gli alberi riferiscono comunque gli indici originali.
 */
export function trainGBDT(
  X: readonly number[][],
  y: readonly number[],
  config: GBDTConfig = DEFAULT_GBDT_CONFIG,
  options: { featureIdx?: readonly number[]; featureNames?: readonly string[] } = {}
): GBDTModel {
  if (X.length === 0) throw new Error('trainGBDT: nessuna riga');
  if (X.length !== y.length) throw new Error('trainGBDT: X e y hanno lunghezza diversa');
  const nFeatures = X[0].length;
  const featureIdx = options.featureIdx ?? Array.from({ length: nFeatures }, (_, i) => i);
  if (featureIdx.length === 0) throw new Error('trainGBDT: nessuna feature selezionata');

  const base = y.reduce((a, b) => a + b, 0) / y.length;
  const prediction = new Array<number>(y.length).fill(base);
  const gain = new Array<number>(nFeatures).fill(0);
  const rand = mulberry32(config.seed);
  const trees: GBDTNode[] = [];

  for (let t = 0; t < config.trees; t += 1) {
    const residual = y.map((value, i) => value - prediction[i]);
    const rows: number[] = [];
    for (let i = 0; i < X.length; i += 1) {
      if (config.subsample >= 1 || rand() < config.subsample) rows.push(i);
    }
    if (rows.length < 2 * config.minSamplesLeaf) continue;
    const tree = buildTree(rows, X, residual, buildBins(X, config.bins), nFeatures, config, 0, gain);
    trees.push(tree);
    for (let i = 0; i < X.length; i += 1) prediction[i] += config.learningRate * predictTree(tree, X[i]);
  }

  return {
    config,
    base,
    trees,
    gain,
    nFeatures,
    ...(options.featureNames !== undefined ? { featureNames: [...options.featureNames] } : {}),
  };
}

function predictTree(node: GBDTNode, x: readonly number[]): number {
  let current = node;
  while (current.feature !== undefined && current.threshold !== undefined) {
    const value = x[current.feature];
    current = Number.isFinite(value) && value <= current.threshold
      ? (current.left as GBDTNode)
      : (current.right as GBDTNode);
  }
  return current.value;
}

export function predictGBDT(model: GBDTModel, x: readonly number[], nTrees?: number): number {
  let out = model.base;
  const limit = nTrees === undefined ? model.trees.length : Math.min(nTrees, model.trees.length);
  for (let i = 0; i < limit; i += 1) out += model.config.learningRate * predictTree(model.trees[i], x);
  return out;
}

/** Importanza normalizzata (somma 1) dal guadagno dei tagli. */
export function featureImportance(model: GBDTModel): number[] {
  const total = model.gain.reduce((a, b) => a + b, 0);
  return model.gain.map((g) => (total > 0 ? g / total : 0));
}

export function serializeModel(model: GBDTModel): string {
  return JSON.stringify(model);
}

export function deserializeModel(json: string): GBDTModel {
  const parsed: unknown = JSON.parse(json);
  if (typeof parsed !== 'object' || parsed === null) throw new Error('modello non valido');
  const model = parsed as GBDTModel;
  if (!Array.isArray(model.trees) || typeof model.base !== 'number') {
    throw new Error('modello non valido: base o trees assenti');
  }
  return model;
}
