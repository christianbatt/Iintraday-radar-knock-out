/**
 * Etichette condivise per gli indicatori di setup e i veti (IPOTESI).
 * Unica fonte di verita' per i testi mostrati in UI: i reason code restano quelli del payload.
 */
import { TRADING_PARAMS } from './tradingParams';
import type { ExclusionCategory } from '../types/radar';

export const UNKNOWN_LABEL = 'n.d.';
export const UNKNOWN_HINT = 'dato assente';

/** Nota da mostrare sui tooltip dei parametri nuovi: sono in calibrazione. */
export const INDICATOR_HINT = 'Soglie in calibrazione (IPOTESI)';

export const SETUP_VETO_LABELS: Record<string, string> = {
  ADX_BELOW_MARKET_THRESHOLD: 'ADX sotto la soglia del mercato (trend assente)',
  SUPERTREND_OPPOSED: 'Supertrend contrario al setup',
  VWAP_OPPOSED: 'VWAP contraria con volume confermato',
};

export const WARMUP_INCOMPLETE_LABEL = 'WARMUP incompleto';
export const WARMUP_INCOMPLETE_HINT =
  'Supertrend/ADX/StochRSI non tutti disponibili: candidato visibile ma non raccomandabile e non Top Pick';

export const SCORE_COMPONENT_LABELS: Record<string, string> = {
  gap: 'Gap',
  rvol: 'RVOL',
  vwap: 'VWAP',
  supertrend: 'Supertrend',
  adx: 'ADX',
  stochRsi: 'Stoch RSI',
  psar: 'PSAR',
  levels: 'Livelli',
  futures: 'Futures',
  news: 'News',
  orderFlow: 'Order Flow',
  liquidity: 'Liquidita',
  rsi: 'RSI',
  trend: 'Trend',
};

/** Massimo per componente: pesi correnti della configurazione, non soglie di mercato. */
export const SCORE_COMPONENT_MAX: Record<string, number> = {
  gap: TRADING_PARAMS.W_GAP,
  rvol: TRADING_PARAMS.W_RVOL,
  vwap: TRADING_PARAMS.W_VWAP,
  supertrend: TRADING_PARAMS.W_SUPERTREND,
  adx: TRADING_PARAMS.W_ADX,
  stochRsi: TRADING_PARAMS.W_STOCH_RSI,
  psar: TRADING_PARAMS.W_PSAR,
  levels: TRADING_PARAMS.W_LEVELS,
  futures: TRADING_PARAMS.W_FUTURES,
  news: TRADING_PARAMS.W_NEWS,
  orderFlow: TRADING_PARAMS.W_ORDER_FLOW,
  liquidity: TRADING_PARAMS.W_LIQUIDITY,
  rsi: TRADING_PARAMS.W_RSI,
  trend: TRADING_PARAMS.W_TREND,
};

/** Etichetta italiana di un reason code di veto; null se non c'e' veto. */
export function vetoLabel(code?: string | null): string | null {
  if (!code) return null;
  return SETUP_VETO_LABELS[code] ?? code;
}

/**
 * Etichette dei gate G1..G14, allineate a scripts/i3_barrier.ts (tabella GATES).
 * Servono a rendere leggibile il `blockedGate` scritto sui setup esclusi.
 */
export const GATE_LABELS: Record<string, string> = {
  G1: 'Liquidita insufficiente',
  G2: 'Dati insufficienti (prezzo, ATR, ORB)',
  G3: 'Orario ORB non valido',
  G4: 'Prezzo gia esteso oltre il trigger',
  G5: 'Trigger scaduto (troppo vecchio)',
  G6: 'Target 1 gia raggiunto in sessione',
  G7: 'Range ADR esaurito',
  G8: 'Stop troppo lontano',
  G9: 'Leva o barriera incompatibile',
  G10: 'Stop gia toccato',
  G11: 'Punteggio sotto la soglia minima',
  G12: 'Target 1 oltre lo spazio ADR residuo',
  G13: 'Dati stantii (freshness)',
  G14: 'Rischio noto (earnings o evento)',
};

/** Etichetta di un gate; `null` se il codice e' assente. */
export function getGateLabel(gate?: string | null): string | null {
  if (!gate) return null;
  return GATE_LABELS[gate] ?? vetoLabel(gate) ?? gate;
}

/**
 * Gate (e veti tecnici) -> categoria di esclusione usata dal pannello.
 * Approssimazione dichiarata: G4 misura l'estensione oltre il trigger, non il
 * gap, ma la categoria `GAP_INSUFFICIENT` e' la piu' vicina fra le otto esistenti
 * (non c'e' una categoria per l'estensione).
 */
export const GATE_TO_EXCLUSION_CATEGORY: Record<string, ExclusionCategory> = {
  G1: 'ATR_INSUFFICIENT',
  G2: 'PRICE_UNAVAILABLE',
  G3: 'CUTOFF_PASSED',
  G4: 'GAP_INSUFFICIENT',
  G5: 'CUTOFF_PASSED',
  G6: 'CATALYST_UNVERIFIED',
  G7: 'ATR_INSUFFICIENT',
  G8: 'ATR_INSUFFICIENT',
  G9: 'ATR_INSUFFICIENT',
  G10: 'CUTOFF_PASSED',
  G11: 'SCORE_BELOW_MIN',
  G12: 'ATR_INSUFFICIENT',
  G13: 'CUTOFF_PASSED',
  G14: 'CATALYST_UNVERIFIED',
  SUPERTREND_OPPOSED: 'ATR_INSUFFICIENT',
  ADX_BELOW_MARKET_THRESHOLD: 'ATR_INSUFFICIENT',
  VWAP_OPPOSED: 'RVOL_INSUFFICIENT',
  MARKET_CLOSED_OR_STALE: 'PRICE_UNAVAILABLE',
};

/** Mapping inverso: categoria -> gate che la possono produrre (per la UI). */
export const EXCLUSION_CATEGORY_TO_GATES: Record<ExclusionCategory, string[]> = {
  RSI_EXTREME: ['G11'],
  GAP_INSUFFICIENT: ['G4'],
  RVOL_INSUFFICIENT: ['G2', 'G11'],
  SCORE_BELOW_MIN: ['G11'],
  CATALYST_UNVERIFIED: ['G6', 'G14'],
  ATR_INSUFFICIENT: ['G1', 'G7', 'G8', 'G9', 'G12'],
  CUTOFF_PASSED: ['G3', 'G5', 'G10', 'G13'],
  PRICE_UNAVAILABLE: ['G2'],
};
