import type {
  ExcludedSetupsAutoAnalysis,
  ExcludedSetupRecord,
  SystemParameters,
  TradeJournalEntry,
} from '../types/radar';
import { DEFAULT_SYSTEM_PARAMETERS, runExcludedSetupsAutoAnalysis } from './calculator';
import type { ParameterCorrectionInput } from './paramCorrections';

/**
 * Analisi degli esclusi lato server (Fase 1.4).
 *
 * La logica e' UNA: `runExcludedSetupsAutoAnalysis` in `calculator.ts`, la stessa
 * che usa l'App. Questo modulo la espone senza React, cosi' il job notturno
 * arriva agli stessi verdetti e alle stesse correzioni proposte.
 */
export function computeExcludedAutoAnalysis(
  records: ExcludedSetupRecord[],
  _trades: TradeJournalEntry[] = [],
  parameters: SystemParameters = DEFAULT_SYSTEM_PARAMETERS
): ExcludedSetupsAutoAnalysis {
  // `_trades`: l'analisi guarda solo i controfattuali risolti, non il diario.
  // Resta nella firma perche' il chiamante la passa gia' e per un uso futuro.
  return runExcludedSetupsAutoAnalysis(records, parameters);
}

/** Converte i valori proposti (spesso etichettati, es. "0.85x") in un valore tipizzato. */
function normalizeProposedValue(value: unknown): number | boolean | string {
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'string') return value;
  return String(value ?? '');
}

/** Correzioni pronte per POST /api/params/apply-corrections o per il modulo puro. */
export function buildCorrectionsFromAnalysis(
  analysis: ExcludedSetupsAutoAnalysis
): ParameterCorrectionInput[] {
  return analysis.urgentCorrections.map((correction) => ({
    parameterKey: correction.parameterKey,
    proposedValue: normalizeProposedValue(correction.proposedValue),
    reason: correction.description,
    category: correction.category,
    source: 'autoanalysis' as const,
  }));
}
