/**
 * LIFT DEI PREDICATI (punto 7.1) — quanto rende un predicato rispetto al suo
 * complemento, con intervallo bootstrap.
 *
 * Per ogni predicato chiuso (`LEARNING_PREDICATE_IDS`) si confronta il R medio
 * dei trade DECISIVI che soddisfano il predicato con quello dei trade decisivi
 * che NON lo soddisfano:
 *
 *   liftR = avgR(predicato, decisivi) − avgR(complemento, decisivi)
 *
 * Il complemento è la scelta che rende il numero interpretabile: senza di esso
 * un `avgR = 0,4` non dice se il predicato batte il desk o se il desk rende 0,4
 * su tutto. L'intervallo viene dalla stessa infrastruttura deterministica della
 * Fase 5 (`bootstrapMeanDifferenceInterval`, seed fissa, nessun orologio).
 *
 * Regole dichiarate:
 * - "decisivo" = trade chiuso (`status !== 'OPEN'`), esito `WIN` o `LOSS`,
 *   `rMultiple` finito, `id` non vuoto: gli stessi criteri della scansione dei
 *   predicati (`scanLearningPredicates`), così i due numeri sono confrontabili;
 * - sotto `AI_PREDICATE_LIFT_MIN_PER_SIDE` trade decisivi per lato il verdetto è
 *   `insufficient` e il lift resta `null`: un intervallo su due righe è rumore
 *   travestito da misura;
 * - nessun effetto sulla selezione: questo modulo non è importato dal percorso
 *   di scoring, dai gate o dagli handler. È diagnostica, come la calibrazione.
 */

import type { TradeJournalEntry } from '../types/radar';
import {
  LEARNING_PREDICATE_IDS,
  applyPredicate,
  type LearningPredicateId,
} from '../utils/learningValidator';
import { bootstrapMeanDifferenceInterval } from './aiMeanInterval';

export const AI_PREDICATE_LIFT_VERSION = 'ai-predicate-lift@1';

/** Trade decisivi minimi per lato perché il lift sia presentato come misura. */
export const AI_PREDICATE_LIFT_MIN_PER_SIDE = 10;

export interface AiPredicateLiftRow {
  predicateId: LearningPredicateId;
  nPredicate: number;
  nComplement: number;
  avgRPredicate: number | null;
  avgRComplement: number | null;
  /** `avgR(predicato) − avgR(complemento)`; `null` se un lato è vuoto. */
  liftR: number | null;
  /** Intervallo bootstrap della differenza; `null` con meno di due righe per lato. */
  ci: { lower: number; upper: number; confidence: number } | null;
  verdict: 'insufficient' | 'measured';
}

export interface AiPredicateLiftReport {
  version: typeof AI_PREDICATE_LIFT_VERSION;
  tradesSeen: number;
  decisiveTrades: number;
  minPerSide: number;
  rows: AiPredicateLiftRow[];
  note: string;
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function mean(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  return round4(values.reduce((total, value) => total + value, 0) / values.length);
}

/**
 * Trade che possono entrare nella misura: chiusi, con esito binario, R finito e
 * un id che li rende attribuibili. Un trade aperto non ha un esito, un pareggio
 * non ha un segno.
 */
export function isDecisivePredicateTrade(trade: TradeJournalEntry | null | undefined): boolean {
  if (!trade || typeof trade !== 'object') return false;
  if (trade.status === 'OPEN') return false;
  if (trade.outcome !== 'WIN' && trade.outcome !== 'LOSS') return false;
  if (typeof trade.rMultiple !== 'number' || !Number.isFinite(trade.rMultiple)) return false;
  return typeof trade.id === 'string' && trade.id.length > 0;
}

export function buildPredicateLift(
  trades: readonly TradeJournalEntry[],
  options: { minPerSide?: number } = {}
): AiPredicateLiftReport {
  const minPerSide =
    typeof options.minPerSide === 'number' && Number.isFinite(options.minPerSide)
      ? Math.max(1, Math.floor(options.minPerSide))
      : AI_PREDICATE_LIFT_MIN_PER_SIDE;
  const list = Array.isArray(trades) ? trades.filter((trade) => trade && typeof trade === 'object') : [];
  const decisive = list.filter((trade) => isDecisivePredicateTrade(trade));

  const rows: AiPredicateLiftRow[] = LEARNING_PREDICATE_IDS.map((predicateId) => {
    const predR: number[] = [];
    const compR: number[] = [];
    for (const trade of decisive) {
      const target = applyPredicate(trade, predicateId) ? predR : compR;
      target.push(trade.rMultiple);
    }
    const avgRPredicate = mean(predR);
    const avgRComplement = mean(compR);
    const interval = bootstrapMeanDifferenceInterval(predR, compR);
    const enough = predR.length >= minPerSide && compR.length >= minPerSide;
    return {
      predicateId,
      nPredicate: predR.length,
      nComplement: compR.length,
      avgRPredicate,
      avgRComplement,
      liftR:
        enough && avgRPredicate !== null && avgRComplement !== null
          ? round4(avgRPredicate - avgRComplement)
          : null,
      ci: interval
        ? { lower: interval.lower, upper: interval.upper, confidence: interval.confidence }
        : null,
      verdict: enough ? 'measured' : 'insufficient',
    };
  });

  return {
    version: AI_PREDICATE_LIFT_VERSION,
    tradesSeen: list.length,
    decisiveTrades: decisive.length,
    minPerSide,
    rows,
    note:
      'Diagnostica: nessun effetto su selezione, gate o punteggi. Sotto il minimo per lato il lift è null ' +
      'e il verdetto è insufficient; il complemento sono i trade decisivi che non soddisfano il predicato.',
  };
}
