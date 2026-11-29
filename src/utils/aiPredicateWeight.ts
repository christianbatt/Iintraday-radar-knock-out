/**
 * PESO ADDITIVO DEL PREDICATO (punto 7.2) — dietro `AI_PREDICATE_WEIGHT=1`,
 * spento di default.
 *
 * Una regola di memoria nata da un predicato chiuso (`PREDICATO_<id>` nella
 * scansione) può spostare il punteggio del candidato di qualche punto. Le
 * condizioni sono volutamente strette:
 *
 * - il flag d'ambiente deve valere `1`: senza, la funzione restituisce zero punti
 *   e il punteggio è lo STESSO oggetto di prima (`applyWeightToScore` è identità);
 * - solo regole già attive (il chiamante passa `selectActiveRules`) il cui
 *   predicato ha un lift misurato con **intervallo di confidenza sopra zero**
 *   (7.1): un lift puntuale positivo senza IC non basta;
 * - il predicato deve descrivere il candidato (mercato, direzione, sessione,
 *   modalità di ingresso, leva): una regola su un altro mercato non pesa;
 * - i punti di una regola sono il lift arrotondato, entro 4; la somma delle
 *   regole è a sua volta limitata a 4 punti su 100. Il lato negativo non esiste:
 *   l'inclusione richiede `ci.lower > 0`, quindi il lift è positivo per
 *   costruzione e un punto negativo sarebbe codice irraggiungibile.
 *
 * Nessun I/O: regole, lift e candidato arrivano dal chiamante.
 */

export const AI_PREDICATE_WEIGHT_ENV = 'AI_PREDICATE_WEIGHT';
export const AI_PREDICATE_WEIGHT_MAX_POINTS = 4;

/** Legge il flag: `1` accende, tutto il resto lascia spento (default). */
export function isPredicateWeightEnabled(
  env: Record<string, string | undefined> | undefined = typeof process === 'undefined'
    ? undefined
    : (process.env as Record<string, string | undefined>)
): boolean {
  return (env?.[AI_PREDICATE_WEIGHT_ENV] || '').trim() === '1';
}

export interface PredicateWeightLiftRow {
  predicateId: string;
  liftR: number | null;
  ci?: { lower: number; upper: number } | null;
  verdict?: 'insufficient' | 'measured';
}

export interface PredicateWeightRule {
  id?: string;
  topic?: string;
  predicateId?: string | null;
}

/** Fatti del candidato che un predicato chiuso può descrivere. */
export interface PredicateCandidateFacts {
  market?: string | null;
  direction?: string | null;
  session?: string | null;
  entryMode?: string | null;
  selectedLeverage?: number | null;
}

const PREDICATE_PREFIX = /^PREDICATO_/i;

const LEVERAGE_PREDICATES: Record<string, number> = {
  LEVERAGE_5: 5,
  LEVERAGE_10: 10,
  LEVERAGE_15: 15,
  LEVERAGE_20: 20,
  LEVERAGE_25: 25,
};

/**
 * Id del predicato di una regola: `predicateId` quando c'è, altrimenti il topic
 * `PREDICATO_<id>` che la scansione scrive davvero. Altri topic (regole in prosa)
 * restituiscono `null`: non hanno un predicato da pesare.
 */
export function predicateIdOfRule(rule: PredicateWeightRule | null | undefined): string | null {
  if (!rule || typeof rule !== 'object') return null;
  if (typeof rule.predicateId === 'string' && rule.predicateId.trim().length > 0) {
    return rule.predicateId.trim();
  }
  if (typeof rule.topic !== 'string') return null;
  const stripped = rule.topic.trim().replace(PREDICATE_PREFIX, '');
  return stripped.length > 0 && stripped !== rule.topic.trim() ? stripped : null;
}

/**
 * Regole pesabili: solo quelle con un predicato chiuso, una per predicato.
 * Serve al chiamante per decidere SE vale la pena calcolare i lift: con regole
 * solo in prosa (il caso di oggi) il bootstrap non deve girare affatto.
 */
export function selectWeightedPredicateRules(rules: readonly PredicateWeightRule[] | null | undefined): {
  rules: PredicateWeightRule[];
  predicateIds: string[];
} {
  const list = Array.isArray(rules) ? rules : [];
  const selected: PredicateWeightRule[] = [];
  const predicateIds: string[] = [];
  for (const rule of list) {
    const predicateId = predicateIdOfRule(rule);
    if (!predicateId || predicateIds.includes(predicateId)) continue;
    predicateIds.push(predicateId);
    selected.push(rule);
  }
  return { rules: selected, predicateIds };
}

/** Vero solo se il fatto del candidato soddisfa il predicato chiuso. */
export function candidateMatchesPredicate(
  candidate: PredicateCandidateFacts | null | undefined,
  predicateId: string
): boolean {
  if (!candidate || typeof candidate !== 'object') return false;
  const leverage = LEVERAGE_PREDICATES[predicateId];
  if (leverage !== undefined) {
    return (
      typeof candidate.selectedLeverage === 'number' &&
      Number.isFinite(candidate.selectedLeverage) &&
      candidate.selectedLeverage === leverage
    );
  }
  switch (predicateId) {
    case 'MARKET_EU':
      return candidate.market === 'EU';
    case 'MARKET_US':
      return candidate.market === 'US';
    case 'DIRECTION_LONG':
      return candidate.direction === 'LONG';
    case 'DIRECTION_SHORT':
      return candidate.direction === 'SHORT';
    case 'SESSION_EU':
      return candidate.session === 'EU';
    case 'SESSION_US':
      return candidate.session === 'US';
    case 'ENTRY_SNAPSHOT_0915':
      return candidate.entryMode === 'SNAPSHOT_0915';
    case 'ENTRY_UNFROZEN_LATE':
      return candidate.entryMode === 'UNFROZEN_LATE';
    case 'ENTRY_MANUAL_FREEZE':
      return candidate.entryMode === 'MANUAL_FREEZE';
    default:
      return false;
  }
}

/**
 * Punti di una regola: il lift arrotondato, almeno 1, al massimo 4. Zero se il
 * lift manca o non è positivo, se non c'è intervallo o se l'intervallo tocca lo
 * zero: un risultato non separato dal rumore non muove il punteggio.
 */
export function pointsForPredicateLift(row: PredicateWeightLiftRow | null | undefined): number {
  if (!row || typeof row.liftR !== 'number' || !Number.isFinite(row.liftR)) return 0;
  const ci = row.ci;
  if (!ci || !Number.isFinite(ci.lower) || !Number.isFinite(ci.upper)) return 0;
  // `ci.lower > 0` implica già `liftR > 0` (l'intervallo contiene la media),
  // quindi il lato negativo del vecchio tetto non era raggiungibile.
  if (ci.lower <= 0 || row.liftR <= 0) return 0;
  return Math.min(AI_PREDICATE_WEIGHT_MAX_POINTS, Math.max(1, Math.round(row.liftR)));
}

export interface PredicateWeightApplied {
  predicateId: string;
  points: number;
  liftR: number;
}

export interface PredicateWeightAdjustment {
  enabled: boolean;
  points: number;
  applied: PredicateWeightApplied[];
}

/**
 * Punti totali del candidato. Una sola regola per predicato (la memoria può
 * contenere più direttive sullo stesso topic: contarle tutte moltiplicherebbe lo
 * stesso fatto), somma limitata a 4.
 */
export function computePredicateWeightAdjustment(input: {
  enabled: boolean;
  candidate?: PredicateCandidateFacts | null;
  rules?: readonly PredicateWeightRule[] | null;
  lifts?: readonly PredicateWeightLiftRow[] | null;
}): PredicateWeightAdjustment {
  const disabled: PredicateWeightAdjustment = { enabled: false, points: 0, applied: [] };
  if (!input || input.enabled !== true) return disabled;
  const rules = Array.isArray(input.rules) ? input.rules : [];
  const lifts = Array.isArray(input.lifts) ? input.lifts : [];
  if (rules.length === 0 || lifts.length === 0) return { enabled: true, points: 0, applied: [] };

  const liftByPredicate = new Map<string, PredicateWeightLiftRow>();
  for (const row of lifts) {
    if (!row || typeof row.predicateId !== 'string') continue;
    if (liftByPredicate.has(row.predicateId)) continue;
    liftByPredicate.set(row.predicateId, row);
  }

  const applied: PredicateWeightApplied[] = [];
  const seen = new Set<string>();
  let total = 0;
  for (const rule of rules) {
    const predicateId = predicateIdOfRule(rule);
    if (!predicateId || seen.has(predicateId)) continue;
    const lift = liftByPredicate.get(predicateId);
    const points = pointsForPredicateLift(lift);
    if (points === 0 || !lift || typeof lift.liftR !== 'number') continue;
    if (!candidateMatchesPredicate(input.candidate, predicateId)) continue;
    seen.add(predicateId);
    applied.push({ predicateId, points, liftR: lift.liftR });
    total += points;
  }

  return {
    enabled: true,
    points: Math.min(AI_PREDICATE_WEIGHT_MAX_POINTS, total),
    applied,
  };
}

/**
 * Applica i punti al punteggio. Con punti non positivi restituisce lo STESSO
 * oggetto: a flag spento l'output non cambia nemmeno per riferimento, quindi uno
 * snapshot non può divergere per una copia. I punti negativi non esistono (vedi
 * `pointsForPredicateLift`), ma se arrivassero qui sarebbero ignorati.
 */
export function applyWeightToScore<T extends { total: number }>(score: T, points: number): T {
  if (!score || typeof score !== 'object') return score;
  if (!Number.isFinite(points) || points <= 0) return score;
  const total = Math.max(0, Math.min(100, Math.round(score.total + points)));
  return { ...score, total };
}
