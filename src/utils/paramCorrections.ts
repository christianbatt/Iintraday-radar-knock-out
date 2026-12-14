import type {
  ExclusionCategory,
  ParameterHistoryEntry,
  SystemParameters,
} from '../types/radar';

/**
 * Applicazione ATOMICA delle correzioni parametriche proposte dall'autoanalisi
 * degli esclusi (Fase 1.3).
 *
 * Regola: o si applicano tutte o nessuna. Se una sola correzione non supera la
 * validazione, il parametro di partenza non cambia e la risposta elenca i
 * motivi. Cosi' una proposta sbagliata non lascia i parametri a meta'.
 */

export type CorrectionSource = 'autoanalysis' | 'manual' | 'ml';

export interface ParameterCorrectionInput {
  parameterKey: keyof SystemParameters;
  proposedValue: number | boolean | string;
  reason: string;
  category: ExclusionCategory;
  gate?: string;
  source: CorrectionSource;
}

export interface ParameterRange {
  min?: number;
  max?: number;
  integer?: boolean;
  label: string;
}

/**
 * Intervalli ammessi per ogni parametro numerico modificabile.
 * `label` finisce nel messaggio di rifiuto: dice quale parametro e' fuori range.
 */
export const PARAMETER_RANGES: Record<string, ParameterRange> = {
  minScore: { min: 0, max: 100, integer: true, label: 'Punteggio minimo globale' },
  minScoreEurope: { min: 0, max: 100, integer: true, label: 'Punteggio minimo EU' },
  minScoreUSA: { min: 0, max: 100, integer: true, label: 'Punteggio minimo US' },
  minGapEurope: { min: 0, max: 5, label: 'Gap minimo EU (%)' },
  minGapUSA: { min: 0, max: 5, label: 'Gap minimo US (%)' },
  minRvol: { min: 0, max: 5, label: 'RVOL minimo globale' },
  minRvolEurope: { min: 0, max: 5, label: 'RVOL minimo EU' },
  minRvolUSA: { min: 0, max: 5, label: 'RVOL minimo US' },
  minAvgVolume: { min: 0, max: 50_000_000, integer: true, label: 'Volume medio minimo' },
  normalRiskMultiplier: { min: 0.1, max: 3, label: 'Moltiplicatore rischio (x ATR)' },
  target1Multiplier: { min: 0.5, max: 5, label: 'Moltiplicatore Target 1 (R)' },
  target2Multiplier: { min: 0.5, max: 10, label: 'Moltiplicatore Target 2 (R)' },
  triggerOffsetPercent: { min: 0, max: 5, label: 'Offset trigger (%)' },
};

/** Chiavi che l'endpoint puo' scrivere. `version` e `lastUpdated` sono del server. */
const ADJUSTABLE_KEYS = new Set<string>([...Object.keys(PARAMETER_RANGES), 'rsiFilterActive']);

export interface AppliedCorrection {
  parameterKey: string;
  from: number | boolean | string;
  to: number | boolean | string;
  version: number;
  reason: string;
  category: ExclusionCategory;
  gate?: string;
  source: CorrectionSource;
}

export interface RejectedCorrection {
  parameterKey: string;
  reason: string;
}

export interface CorrectionsResult {
  /** Parametri di partenza se almeno una correzione e' stata rifiutata. */
  parameters: SystemParameters;
  applied: AppliedCorrection[];
  rejected: RejectedCorrection[];
  /** true = tutte le correzioni sono state applicate. */
  atomic: boolean;
}

export function validateParameterRange(
  key: keyof SystemParameters,
  value: number
): { valid: boolean; reason?: string } {
  const range = PARAMETER_RANGES[String(key)];
  if (!range) return { valid: true };
  if (!Number.isFinite(value)) {
    return { valid: false, reason: `${range.label}: valore non numerico` };
  }
  if (range.min !== undefined && value < range.min) {
    return { valid: false, reason: `${range.label}: ${value} sotto il minimo ${range.min}` };
  }
  if (range.max !== undefined && value > range.max) {
    return { valid: false, reason: `${range.label}: ${value} sopra il massimo ${range.max}` };
  }
  if (range.integer && !Number.isInteger(value)) {
    return { valid: false, reason: `${range.label}: ${value} non e' un intero` };
  }
  return { valid: true };
}

/** "0.85x", "48/100", "-0.2%", " 44 " -> numero. `NaN` se non c'e' un numero. */
export function parseNumericValue(raw: number | string): number {
  if (typeof raw === 'number') return raw;
  const cleaned = String(raw ?? '')
    .replace(/[xX%]/g, '')
    .split('/')[0]
    .trim()
    .replace(',', '.');
  const parsed = Number(cleaned);
  if (Number.isFinite(parsed)) return parsed;
  const fallback = parseFloat(cleaned.replace(/[^0-9.-]/g, ''));
  return Number.isFinite(fallback) ? fallback : NaN;
}

export function applyParameterCorrections(
  parameters: SystemParameters,
  corrections: ParameterCorrectionInput[],
  options: { now?: Date; appliedBy?: 'cron' | 'user'; proposalId?: string | null } = {}
): CorrectionsResult {
  const now = options.now ?? new Date();
  const appliedBy = options.appliedBy ?? 'user';

  if (!Array.isArray(corrections) || corrections.length === 0) {
    return {
      parameters,
      applied: [],
      rejected: [{ parameterKey: '-', reason: 'Nessuna correzione ricevuta' }],
      atomic: false,
    };
  }

  const staged: SystemParameters = { ...parameters };
  const rejected: RejectedCorrection[] = [];
  const prepared: Array<{ correction: ParameterCorrectionInput; value: number | boolean }> = [];

  for (const correction of corrections) {
    const key = String(correction.parameterKey);
    if (!ADJUSTABLE_KEYS.has(key)) {
      rejected.push({ parameterKey: key, reason: 'Parametro non modificabile da questo endpoint' });
      continue;
    }

    if (key === 'rsiFilterActive') {
      const raw = correction.proposedValue;
      const value = raw === true || raw === 'true' || raw === 'Attivo';
      prepared.push({ correction, value });
      continue;
    }

    if (typeof correction.proposedValue === 'boolean') {
      rejected.push({ parameterKey: key, reason: 'Valore booleano non valido per un parametro numerico' });
      continue;
    }
    const value = parseNumericValue(correction.proposedValue);
    const range = PARAMETER_RANGES[key];
    const normalized = range?.integer ? Math.round(value) : value;
    const check = validateParameterRange(key as keyof SystemParameters, normalized);
    if (!check.valid) {
      rejected.push({ parameterKey: key, reason: check.reason ?? 'Valore fuori range' });
      continue;
    }
    prepared.push({ correction, value: normalized });
  }

  if (rejected.length > 0) {
    // Atomicita': nessuna scrittura parziale, i parametri restano quelli iniziali.
    return { parameters, applied: [], rejected, atomic: false };
  }

  const applied: AppliedCorrection[] = [];
  const nextVersion = parameters.version + 1;

  for (const { correction, value } of prepared) {
    const key = correction.parameterKey;
    const previous = staged[key];
    (staged as unknown as Record<string, unknown>)[String(key)] = value;
    applied.push({
      parameterKey: String(key),
      from: typeof previous === 'number' || typeof previous === 'boolean' || typeof previous === 'string'
        ? previous
        : String(previous ?? ''),
      to: value,
      version: nextVersion,
      reason: correction.reason,
      category: correction.category,
      ...(correction.gate ? { gate: correction.gate } : {}),
      source: correction.source,
    });
  }

  if (staged.target2Multiplier <= staged.target1Multiplier) {
    return {
      parameters,
      applied: [],
      rejected: [
        {
          parameterKey: 'target2Multiplier',
          reason: `Target 2 (${staged.target2Multiplier}R) deve restare sopra Target 1 (${staged.target1Multiplier}R)`,
        },
      ],
      atomic: false,
    };
  }

  staged.version = nextVersion;
  staged.lastUpdated = now.toISOString();

  const historyEntry: ParameterHistoryEntry = {
    appliedAt: now.toISOString(),
    version: nextVersion,
    proposalId: options.proposalId ?? null,
    changes: applied.map((item) => ({
      parameterKey: item.parameterKey as keyof SystemParameters,
      from: item.from as number | boolean,
      to: item.to as number | boolean,
    })),
    corrections: applied.map((item) => ({
      parameterKey: item.parameterKey,
      reason: item.reason,
      category: item.category,
      ...(item.gate ? { gate: item.gate } : {}),
      source: item.source,
      appliedBy,
    })),
  };
  staged.parameterHistory = [...(parameters.parameterHistory ?? []), historyEntry];

  return { parameters: staged, applied, rejected: [], atomic: true };
}
