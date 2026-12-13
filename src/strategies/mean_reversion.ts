/**
 * Sprint 6.2 — Mean Reversion sulla VWAP.
 *
 * Idea: il breakout compra la rottura. Questo modulo fa il contrario. Lavora
 * solo in regime RANGE (ADX basso, Supertrend senza direzione), compra la
 * banda inferiore (VWAP - k sigma) e vende la banda superiore. Lo stop sta
 * oltre la banda opposta, il target e' la VWAP stessa.
 *
 * Il modulo e' puro: riceve il candidato e le barre 5m gia' caricate, non fa
 * I/O. Non tocca la pipeline finche' `MR_ENABLED` resta false.
 */
import { TRADING_PARAMS } from '../config/tradingParams';
import type { ScoredCandidate } from '../types/radar';

export interface MRBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

export interface MRSetup {
  type: 'MEAN_REVERSION';
  direction: 'LONG' | 'SHORT';
  entryZone: 'LOWER' | 'UPPER';
  vwapLevel: number;
  vwapStd: number;
  adxConfirm: number;
  ofConfirmation: boolean;
  entryLevel: number;
  stopLossLevel: number;
  target1Level: number;
  target2Level: number;
  /** R effettivo a T1: per la mean reversion non e' T1_R, e' la distanza dalla VWAP. */
  riskRewardRatio: number;
}

/** Close Location Value in [-1, +1]. */
function clvOf(bar: { h: number; l: number; c: number }): number {
  const range = bar.h - bar.l;
  if (!(range > 0)) return 0;
  return Math.max(-1, Math.min(1, (bar.c - bar.l - (bar.h - bar.c)) / range));
}

/**
 * VWAP e deviazione standard ponderata sul volume delle barre passate.
 * null quando il volume totale e' zero: senza volume la VWAP non esiste.
 */
export function vwapAndStd(bars: readonly MRBar[]): { vwap: number; std: number } | null {
  let pv = 0;
  let vol = 0;
  for (const bar of bars) {
    if (!(bar.v > 0) || !(bar.c > 0)) continue;
    const typical = (bar.h + bar.l + bar.c) / 3;
    pv += typical * bar.v;
    vol += bar.v;
  }
  if (!(vol > 0)) return null;
  const vwap = pv / vol;
  let variance = 0;
  for (const bar of bars) {
    if (!(bar.v > 0) || !(bar.c > 0)) continue;
    const typical = (bar.h + bar.l + bar.c) / 3;
    variance += bar.v * (typical - vwap) ** 2;
  }
  return { vwap, std: Math.sqrt(variance / vol) };
}

/**
 * Setup di mean reversion. Restituisce null quando il regime non e' RANGE,
 * il prezzo non ha toccato la banda o la conferma Order Flow manca.
 */
export function detectMRSetup(
  candidate: ScoredCandidate,
  bars: readonly MRBar[],
  params: {
    adxMax: number;
    stdMult: number;
    stopStd: number;
    minClv: number;
  } = {
    adxMax: TRADING_PARAMS.MR_ADX_MAX,
    stdMult: TRADING_PARAMS.MR_STD_MULT,
    stopStd: TRADING_PARAMS.MR_STOP_STD,
    minClv: TRADING_PARAMS.MR_MIN_CLV,
  }
): MRSetup | null {
  const quote = candidate.quote;
  const price = quote.currentPrice ?? quote.preMarketPrice ?? 0;
  const adx = quote.setupIndicators?.adx?.value ?? null;
  if (!(price > 0) || bars.length < 20) return null;
  // Range stretto: ADX noto e sotto la soglia. Il Supertrend non si usa come
  // filtro: non assume mai il valore 0, e un ritorno sulla VWAP e' per
  // costruzione un setup contro-trend. La misura del range e' l'ADX.
  if (adx === null || !Number.isFinite(adx) || adx >= params.adxMax) return null;

  const stats = vwapAndStd(bars);
  if (stats === null || !(stats.std > 0)) return null;
  const { vwap, std } = stats;
  const band = std * params.stdMult;
  const confirm = bars[bars.length - 1];
  const clv = clvOf(confirm);

  const lower = vwap - band;
  const upper = vwap + band;
  const touchedLower = Math.min(...bars.slice(-3).map((b) => b.l)) <= lower;
  const touchedUpper = Math.max(...bars.slice(-3).map((b) => b.h)) >= upper;

  // LONG: tocco della banda inferiore, chiusura sopra la banda, acquirenti.
  if (touchedLower && confirm.c > lower && clv >= params.minClv) {
    const entry = confirm.c;
    const stop = +(vwap - (params.stdMult + params.stopStd) * std).toFixed(6);
    const risk = Math.abs(entry - stop);
    if (!(risk > 0) || stop >= entry) return null;
    return {
      type: 'MEAN_REVERSION',
      direction: 'LONG',
      entryZone: 'LOWER',
      vwapLevel: +vwap.toFixed(4),
      vwapStd: +std.toFixed(6),
      adxConfirm: adx,
      ofConfirmation: true,
      entryLevel: +entry.toFixed(6),
      stopLossLevel: stop,
      target1Level: +vwap.toFixed(4),
      target2Level: +upper.toFixed(4),
      riskRewardRatio: +((vwap - entry) / risk).toFixed(2),
    };
  }

  // SHORT: tocco della banda superiore, chiusura sotto la banda, venditori.
  if (touchedUpper && confirm.c < upper && clv <= -params.minClv) {
    const entry = confirm.c;
    const stop = +(vwap + (params.stdMult + params.stopStd) * std).toFixed(6);
    const risk = Math.abs(entry - stop);
    if (!(risk > 0) || stop <= entry) return null;
    return {
      type: 'MEAN_REVERSION',
      direction: 'SHORT',
      entryZone: 'UPPER',
      vwapLevel: +vwap.toFixed(4),
      vwapStd: +std.toFixed(6),
      adxConfirm: adx,
      ofConfirmation: true,
      entryLevel: +entry.toFixed(6),
      stopLossLevel: stop,
      target1Level: +vwap.toFixed(4),
      target2Level: +lower.toFixed(4),
      riskRewardRatio: +((entry - vwap) / risk).toFixed(2),
    };
  }

  return null;
}
