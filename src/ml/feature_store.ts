/**
 * Sprint 7.4 — feature store per il serving.
 *
 * Tiene un buffer di barre per simbolo, scarta quello che sta dopo `asOf` e
 * calcola lo stesso vettore del training con `extractFeatures`. Un solo punto
 * di verita': se cambia l'ordine delle feature, cambia per tutti.
 */
import { extractFeatures, ML_FEATURE_NAMES } from './features';
import { deserializeModel, predictGBDT, serializeModel, type GBDTModel } from './gbdt';
import type { RawQuoteData } from '../types/radar';

export interface StoreBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

export interface StoreQuery {
  symbol: string;
  quote: RawQuoteData;
  setup: { entry: number; stop: number; target: number } | null;
  score: number;
  /** Istante della decisione (unix secondi). */
  asOf: number;
}

export class FeatureStore {
  private buffers = new Map<string, StoreBar[]>();

  constructor(private maxBars = 120) {}

  /** Inserisce una barra chiusa e mantiene il buffer ordinato e limitato. */
  updateBar(symbol: string, bar: StoreBar): void {
    const list = this.buffers.get(symbol) ?? [];
    const last = list[list.length - 1];
    if (last !== undefined && bar.t <= last.t) return; // barra vecchia o duplicata
    list.push(bar);
    if (list.length > this.maxBars) list.splice(0, list.length - this.maxBars);
    this.buffers.set(symbol, list);
  }

  /** Barre del buffer con timestamp <= asOf. */
  barsAsOf(symbol: string, asOf: number): StoreBar[] {
    const list = this.buffers.get(symbol) ?? [];
    let lo = 0;
    let hi = list.length - 1;
    let last = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid].t <= asOf) {
        last = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return last < 0 ? [] : list.slice(0, last + 1);
  }

  getFeatures(query: StoreQuery): number[] | null {
    const bars = this.barsAsOf(query.symbol, query.asOf);
    if (bars.length < 20) return null;
    return extractFeatures({
      quote: query.quote,
      bars,
      setup: query.setup,
      score: query.score,
    });
  }

  size(): number {
    return this.buffers.size;
  }
}

export { ML_FEATURE_NAMES };

export function loadModel(json: string): GBDTModel {
  return deserializeModel(json);
}

export function saveModel(model: GBDTModel): string {
  return serializeModel(model);
}

export function scoreModel(model: GBDTModel, features: readonly number[]): number {
  return predictGBDT(model, features);
}

/** Misura la latenza del serving: mediana, p95 e massimo in millisecondi. */
export function measureLatency(
  store: FeatureStore,
  query: StoreQuery,
  iterations = 200
): { p50: number; p95: number; max: number } {
  const times: number[] = [];
  for (let i = 0; i < iterations; i += 1) {
    const start = process.hrtime.bigint();
    store.getFeatures(query);
    const end = process.hrtime.bigint();
    times.push(Number(end - start) / 1e6);
  }
  times.sort((a, b) => a - b);
  return {
    p50: +times[Math.floor(times.length * 0.5)].toFixed(3),
    p95: +times[Math.floor(times.length * 0.95)].toFixed(3),
    max: +times[times.length - 1].toFixed(3),
  };
}
