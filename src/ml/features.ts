/**
 * Sprint 7 — feature del selector ML.
 *
 * Una funzione sola per training e serving: `extractFeatures` riceve solo dati
 * noti al momento della decisione (quote + barre chiuse + livelli del setup) e
 * restituisce un vettore numerico con lo stesso ordine di `ML_FEATURE_NAMES`.
 * Nessuna feature guarda avanti: le barre arrivano gia' troncate a `asOf`.
 *
 * Valori assenti: 0. Le distanze in ATR e i contributi dello score usano 0 come
 * "neutro"; un albero impara comunque dove tagliare.
 */
import type { RawQuoteData, ScoredCandidate } from '../types/radar';
import { TRADING_PARAMS } from '../config/tradingParams';
import { getMarketTime } from '../utils/timezone';

export const ML_FEATURE_NAMES = [
  'gapPct',
  'rvol',
  'vwapDistAtr',
  'vwapSlopeAtr',
  'vwapVolumeRatio',
  'adx',
  'diSpread',
  'stDirection',
  'stDistanceAtr',
  'stBarsSinceFlip',
  'stochRsiK',
  'psarDirection',
  'clvLastBar',
  'stopDistancePct',
  'extensionPct',
  'adrConsumedPct',
  'atrPct',
  'minutesFromOpen',
  'scoreTotal',
  'rangeAtr',
] as const;

export type MLFeatureName = (typeof ML_FEATURE_NAMES)[number];

export interface MLFeatureInput {
  quote: RawQuoteData;
  bars: readonly { o: number; h: number; l: number; c: number; v: number }[];
  setup: { entry: number; stop: number; target: number } | null;
  score: number;
}

function num(value: number | null | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function clv(bar: { h: number; l: number; c: number }): number {
  const range = bar.h - bar.l;
  if (!(range > 0)) return 0;
  return (bar.c - bar.l - (bar.h - bar.c)) / range;
}

/** Vettore di feature nella stessa forma usata da training e serving. */
export function extractFeatures(input: MLFeatureInput): number[] {
  const { quote, bars, setup, score } = input;
  const price = num(quote.currentPrice ?? quote.preMarketPrice);
  const atr = num(quote.setupIndicators?.atr?.value ?? quote.atr14);
  const last = bars.length > 0 ? bars[bars.length - 1] : null;
  const orbHigh = num(quote.orbHigh);
  const orbLow = num(quote.orbLow);
  const adx = quote.setupIndicators?.adx;
  const plusDI = num(adx?.plusDI);
  const minusDI = num(adx?.minusDI);
  const st = quote.setupIndicators?.supertrend;
  const psar = quote.setupIndicators?.psar;
  const todayMinutes = getMarketTime(quote.market, new Date(quote.timestamp)).totalMinutes;
  const openMinutes = quote.market === 'US'
    ? TRADING_PARAMS.US_OPEN_HOUR * 60 + TRADING_PARAMS.US_OPEN_MINUTE
    : TRADING_PARAMS.EU_OPEN_HOUR * 60 + TRADING_PARAMS.EU_OPEN_MINUTE;

  const stopDistancePct =
    setup !== null && price > 0 ? (Math.abs(price - setup.stop) / price) * 100 : 0;
  const extensionPct =
    setup !== null && price > 0 ? ((price - setup.entry) / price) * 100 : 0;
  const todayHigh = num(quote.todayHigh);
  const todayLow = num(quote.todayLow);
  const adr = num(quote.adr14);
  const adrConsumedPct =
    adr > 0 && todayHigh >= todayLow ? ((todayHigh - todayLow) / adr) * 100 : 0;
  const stValue = num(st?.value);
  const rangeAtr =
    atr > 0 && orbHigh > 0 && orbLow > 0 ? (orbHigh - orbLow) / atr : 0;

  return [
    num(quote.gapPercent),
    num(quote.rvol),
    num(quote.vwapState?.distAtr),
    num(quote.vwapState?.slopeAtr),
    num(quote.vwapState?.volumeRatio),
    num(adx?.value),
    plusDI - minusDI,
    num(st?.direction),
    atr > 0 && stValue > 0 ? (price - stValue) / atr : 0,
    num(st?.barsSinceFlip),
    num(quote.setupIndicators?.stochRsi?.k),
    num(psar?.direction),
    last !== null ? clv(last) : 0,
    stopDistancePct,
    extensionPct,
    adrConsumedPct,
    price > 0 ? (atr / price) * 100 : 0,
    todayMinutes - openMinutes,
    score,
    rangeAtr,
  ];
}

/** Score totale del candidato, senza assumere che esista. */
export function scoreOf(candidate: ScoredCandidate | null): number {
  return candidate !== null && Number.isFinite(candidate.score.total) ? candidate.score.total : 0;
}
