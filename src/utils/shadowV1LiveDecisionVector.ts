/**
 * SHADOW V1 LIVE — vettore di decisione del setup emesso (log diagnostico).
 *
 * Il setup emesso (`signals.jsonl`) registrava livelli ed esito ma non la
 * decisione che lo aveva prodotto: score, componenti dello score, esito dei gate
 * e contributo del catalizzatore restavano solo nella UI o nella risposta HTTP.
 * Senza quei campi l'esito non e' riconducibile alla decisione (score alto e'
 * meglio di score basso? il bonus notizie discrimina? quale gate era al bordo?) e
 * ogni analisi resta aneddotica.
 *
 * Questo modulo costruisce il vettore dal setup reale e lo **risanizza** quando
 * arriva dal payload del client: il vettore e' descrittivo, quindi un campo
 * invalido viene scartato (o limitato) invece di far fallire l'osservazione.
 * Non tocca la decisione, i livelli, il punteggio ne' il motore di esito.
 */

import type {
  ExecutionSetup,
  GeminiCatalystAnalysis,
  ScoreBreakdown,
  ShadowV1LiveCatalystVector,
  ShadowV1LiveDecisionVector,
} from '../types/radar';

/** Versione del formato del vettore. */
export const SHADOW_V1_LIVE_DECISION_VECTOR_VERSION = 1;

/** Tetto dei componenti registrati (lo score reale ne ha meno di 16). */
export const SHADOW_V1_LIVE_DECISION_MAX_COMPONENTS = 24;
/** Tetto dei gate registrati (G1-G14). */
export const SHADOW_V1_LIVE_DECISION_MAX_GATES = 20;
/** Tetto in valore assoluto di un numero registrato (punti di score). */
export const SHADOW_V1_LIVE_DECISION_MAX_ABS = 1000;

const COMPONENT_KEY_RE = /^[A-Za-z0-9_]{1,40}$/;
const GATE_KEY_RE = /^[A-Za-z0-9_]{1,16}$/;
const VETO_REASON_RE = /^[A-Z][A-Z0-9_]{0,39}$/;
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

/** Componenti nominati dello score, usati quando la mappa esplicita manca. */
const NAMED_COMPONENT_KEYS = [
  'gapScore',
  'rvolScore',
  'liquidityScore',
  'futuresScore',
  'levelScore',
  'rsiScore',
  'newsScore',
  'trendScore',
  'orderFlowScore',
  'vwapScore',
  'supertrendScore',
  'adxScore',
  'stochRsiScore',
  'psarScore',
] as const;

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

/** Numero finito, limitato in ampiezza e arrotondato a 2 decimali. */
function normalizeNumber(value: unknown, absMax: number): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const clamped = Math.max(-absMax, Math.min(absMax, value));
  return Math.round(clamped * 100) / 100;
}

/** Mappa componente -> punti, con chiavi e valori validati e numero di voci limitato. */
export function sanitizeDecisionComponents(value: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const [rawKey, rawValue] of Object.entries(value as Record<string, unknown>)) {
    if (Object.keys(out).length >= SHADOW_V1_LIVE_DECISION_MAX_COMPONENTS) break;
    const key = typeof rawKey === 'string' ? rawKey.trim() : '';
    if (!COMPONENT_KEY_RE.test(key) || FORBIDDEN_KEYS.has(key) || hasOwn(out, key)) continue;
    const n = normalizeNumber(rawValue, SHADOW_V1_LIVE_DECISION_MAX_ABS);
    if (n === null) continue;
    out[key] = n;
  }
  return out;
}

/** Mappa gate -> passato/fallito. Solo booleani: nessuna coercizione. */
export function sanitizeDecisionGates(value: unknown): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const [rawKey, rawValue] of Object.entries(value as Record<string, unknown>)) {
    if (Object.keys(out).length >= SHADOW_V1_LIVE_DECISION_MAX_GATES) break;
    const key = typeof rawKey === 'string' ? rawKey.trim() : '';
    if (!GATE_KEY_RE.test(key) || FORBIDDEN_KEYS.has(key) || hasOwn(out, key)) continue;
    if (typeof rawValue !== 'boolean') continue;
    out[key] = rawValue;
  }
  return out;
}

/** Contributo del catalizzatore, o `null` se non c'e' nulla di registrabile. */
export function sanitizeDecisionCatalyst(value: unknown): ShadowV1LiveCatalystVector | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const decisione =
    raw.decisione === 'TRADE' || raw.decisione === 'NESSUN_TRADE' ? raw.decisione : null;
  const newsBonusScore = normalizeNumber(raw.newsBonusScore, 100);
  const confidenza = normalizeNumber(raw.confidenza, 100);
  const vetoReason =
    typeof raw.vetoReason === 'string' && VETO_REASON_RE.test(raw.vetoReason)
      ? raw.vetoReason
      : null;
  const vetoSource =
    raw.vetoSource === 'deterministic' || raw.vetoSource === 'llm' ? raw.vetoSource : null;
  if (
    decisione === null &&
    newsBonusScore === null &&
    confidenza === null &&
    vetoReason === null &&
    vetoSource === null
  ) {
    return null;
  }
  return { decisione, newsBonusScore, confidenza, vetoReason, vetoSource };
}

/**
 * Risanamento di un vettore di provenienza non fidata (payload del client).
 * `null` quando non resta nulla di utile: in quel caso il campo viene omesso,
 * non scritto come oggetto vuoto.
 */
export function sanitizeShadowV1LiveDecisionVector(
  value: unknown
): ShadowV1LiveDecisionVector | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const score = normalizeNumber(raw.score, SHADOW_V1_LIVE_DECISION_MAX_ABS);
  const minScore = normalizeNumber(raw.minScore, SHADOW_V1_LIVE_DECISION_MAX_ABS);
  const components = sanitizeDecisionComponents(raw.components);
  const gates = sanitizeDecisionGates(raw.gates);
  const catalyst = sanitizeDecisionCatalyst(raw.catalyst);
  if (
    score === null &&
    minScore === null &&
    Object.keys(components).length === 0 &&
    Object.keys(gates).length === 0 &&
    catalyst === null
  ) {
    return null;
  }
  return {
    v: SHADOW_V1_LIVE_DECISION_VECTOR_VERSION,
    score,
    minScore,
    components,
    gates,
    catalyst,
  };
}

function extractComponents(breakdown: ScoreBreakdown | null | undefined): Record<string, number> {
  if (!breakdown) return {};
  const explicit = sanitizeDecisionComponents(breakdown.scoreBreakdown);
  if (Object.keys(explicit).length > 0) return explicit;

  const named: Record<string, number> = {};
  for (const key of NAMED_COMPONENT_KEYS) {
    if (!hasOwn(breakdown, key)) continue;
    const value = (breakdown as unknown as Record<string, unknown>)[key];
    if (typeof value !== 'number' || !Number.isFinite(value)) continue;
    named[key] = value;
  }
  return sanitizeDecisionComponents(named);
}

function extractCatalyst(
  catalyst: GeminiCatalystAnalysis | null | undefined
): ShadowV1LiveCatalystVector | null {
  if (!catalyst) return null;
  return sanitizeDecisionCatalyst({
    decisione: catalyst.decisione,
    newsBonusScore: catalyst.newsBonusScore,
    confidenza: catalyst.confidenza,
    vetoReason: catalyst.vetoReason,
    vetoSource: catalyst.vetoSource,
  });
}

/**
 * Costruisce il vettore dal setup reale (candidato, catalizzatore, gate).
 * `null` quando non c'e' nessun dato registrabile: nessun campo inventato.
 */
export function buildShadowV1LiveDecisionVector(input: {
  score: number | null;
  breakdown?: ScoreBreakdown | null;
  minScore?: number | null;
  gateResults?: ExecutionSetup['gateResults'];
  catalyst?: GeminiCatalystAnalysis | null;
}): ShadowV1LiveDecisionVector | null {
  const gates: Record<string, boolean> = {};
  for (const [key, gate] of Object.entries(input.gateResults ?? {})) {
    if (!gate || typeof gate !== 'object') continue;
    gates[key] = gate.passed === true;
  }
  return sanitizeShadowV1LiveDecisionVector({
    score: input.score,
    minScore: input.minScore ?? null,
    components: extractComponents(input.breakdown),
    gates,
    catalyst: extractCatalyst(input.catalyst),
  });
}
