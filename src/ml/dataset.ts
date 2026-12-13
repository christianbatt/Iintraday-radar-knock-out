/**
 * Sprint 7.1 — dataset ML e selezione feature.
 *
 * Regola anti-leakage: la selezione delle feature e i tagli del modello si
 * calcolano SOLO sulle sedute di train di ogni fold. Il dataset porta con se'
 * la seduta di ogni campione, e ogni funzione qui sotto lavora su un
 * sottoinsieme scelto per data, mai a caso.
 */
import { ML_FEATURE_NAMES } from './features';
import { trainGBDT, DEFAULT_GBDT_CONFIG, type GBDTConfig } from './gbdt';

export interface MLSample {
  symbol: string;
  day: string;
  decisionTs: number;
  features: number[];
  /** Etichetta continua: R realizzato del setup. */
  label: number;
  /** true = il setup era emesso dai gate rule-based. */
  emitted: boolean;
}

export interface MLDataset {
  samples: MLSample[];
  featureNames: readonly string[];
  skipped: number;
}

/** Split temporale: le prime `fraction` sedute per train, il resto per test. */
export function temporalSplit<T extends { day: string }>(
  samples: readonly T[],
  fraction: number
): { train: T[]; test: T[]; cutDay: string | null } {
  const days = [...new Set(samples.map((s) => s.day))].sort();
  if (days.length === 0) return { train: [], test: [], cutDay: null };
  const cut = Math.max(1, Math.min(days.length - 1, Math.floor(days.length * fraction)));
  const cutDay = days[cut] ?? null;
  return {
    train: samples.filter((s) => s.day < (cutDay ?? '9999')),
    test: samples.filter((s) => cutDay !== null && s.day >= cutDay),
    cutDay,
  };
}

export interface CorrelationFilterResult {
  keep: number[];
  dropped: Array<{ dropped: number; with: number; corr: number }>;
}

function pearson(a: readonly number[], b: readonly number[]): number {
  const n = Math.min(a.length, b.length);
  if (n < 2) return 0;
  let ma = 0;
  let mb = 0;
  for (let i = 0; i < n; i += 1) {
    ma += a[i];
    mb += b[i];
  }
  ma /= n;
  mb /= n;
  let cov = 0;
  let va = 0;
  let vb = 0;
  for (let i = 0; i < n; i += 1) {
    const da = a[i] - ma;
    const db = b[i] - mb;
    cov += da * db;
    va += da * da;
    vb += db * db;
  }
  if (va <= 0 || vb <= 0) return 0;
  return cov / Math.sqrt(va * vb);
}

/**
 * Rimuove le feature quasi costanti e quelle correlate oltre `maxCorr` con una
 * feature gia' tenuta (ordine di colonna: resta la prima).
 */
export function correlationFilter(
  X: readonly number[][],
  maxCorr = 0.95
): CorrelationFilterResult {
  const nFeatures = X.length > 0 ? X[0].length : 0;
  const keep: number[] = [];
  const dropped: Array<{ dropped: number; with: number; corr: number }> = [];
  const columns = Array.from({ length: nFeatures }, (_, f) => X.map((row) => row[f]));
  for (let f = 0; f < nFeatures; f += 1) {
    const col = columns[f];
    const mean = col.reduce((a, b) => a + b, 0) / Math.max(1, col.length);
    const variance = col.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, col.length);
    if (variance <= 1e-12) {
      dropped.push({ dropped: f, with: -1, corr: 1 });
      continue;
    }
    let duplicate = false;
    for (const kept of keep) {
      const corr = pearson(col, columns[kept]);
      if (Math.abs(corr) > maxCorr) {
        dropped.push({ dropped: f, with: kept, corr: +corr.toFixed(3) });
        duplicate = true;
        break;
      }
    }
    if (!duplicate) keep.push(f);
  }
  return { keep, dropped };
}

export interface FeatureSelection {
  /** Indici originali delle feature tenute. */
  selectedIdx: number[];
  names: string[];
  importance: number[];
  droppedCorrelated: Array<{ dropped: number; with: number; corr: number }>;
}

/**
 * Selezione per fold: filtro di correlazione sul train, poi un modello rapido
 * per l'importanza e taglio alle prime `maxFeatures`.
 */
export function selectFeatures(
  X: readonly number[][],
  y: readonly number[],
  featureNames: readonly string[] = ML_FEATURE_NAMES,
  options: { maxCorr?: number; maxFeatures?: number; config?: GBDTConfig } = {}
): FeatureSelection {
  const maxCorr = options.maxCorr ?? 0.95;
  const maxFeatures = options.maxFeatures ?? 20;
  const { keep, dropped } = correlationFilter(X, maxCorr);
  if (keep.length === 0) {
    return { selectedIdx: [], names: [], importance: [], droppedCorrelated: dropped };
  }
  const config = options.config ?? { ...DEFAULT_GBDT_CONFIG, trees: 60, maxDepth: 2 };
  const quick = trainGBDT(X, y, config, {
    featureIdx: keep,
    featureNames: keep.map((i) => featureNames[i] ?? `f${i}`),
  });
  const total = quick.gain.reduce((a, b) => a + b, 0);
  const importance = keep.map((idx) => ({
    idx,
    value: total > 0 ? quick.gain[idx] / total : 0,
  }));
  importance.sort((a, b) => b.value - a.value || a.idx - b.idx);
  const selected = importance.slice(0, maxFeatures).map((entry) => entry.idx);
  return {
    selectedIdx: selected,
    names: selected.map((i) => featureNames[i] ?? `f${i}`),
    importance: selected.map((i) => {
      const found = importance.find((entry) => entry.idx === i);
      return found !== undefined ? +found.value.toFixed(4) : 0;
    }),
    droppedCorrelated: dropped,
  };
}
