/**
 * Ledger delle decisioni AI chiudibili forward (progetto §11 dell'audit).
 *
 * Puro: nessun I/O, nessuna rete, nessuna variabile d'ambiente, nessun orologio
 * implicito. Tutto ciò che riguarda id, hash e catena append-only vive nel
 * modulo server (`src/server/aiDecisionLedgerStore.ts`), che è l'unico a poter
 * usare `node:crypto`: qui gli hash sono stringhe opache che il contratto
 * verifica solo per presenza e coerenza.
 *
 * Le tre responsabilità:
 * 1. VALIDARE una decisione: livelli coerenti con la direzione, astensione con
 *    motivo, `counterfactual` derivato dall'azione, sessione e istanti
 *    plausibili. Una riga invalida si rifiuta, non si ripara.
 * 2. ACCOPPIARE i due bracci (`ai` e `det`) sullo stesso `candidateKey` e la
 *    stessa sessione, scartando le coppie incomplete e contandole.
 * 3. GIUDICARE la differenza appaiata con il bootstrap a cluster per sessione
 *    già usato da Shadow V2, e dire quando fermarsi.
 */

import { clusterMeanCi95 } from './shadowV2';

export const AI_DECISION_LEDGER_VERSION = 'ai-decision-ledger@1';

/** Numerosità minima pre-registrata per una lettura del verdetto. */
export const AI_DECISION_LEDGER_MIN_DECISIONS = 60;
export const AI_DECISION_LEDGER_MIN_DAYS = 5;
/**
 * Effetto minimo che interessa, in R netti per decisione. È una soglia
 * **dichiarata prima**, non stimata dai dati: se il punto è positivo ma sotto
 * questa soglia il verdetto resta `indistinguibile` e non si promuove.
 */
export const AI_DECISION_LEDGER_MIN_EFFECT_R = 0.1;
/** Oltre questa quota di righe invalide il ledger non è un misuratore. */
export const AI_DECISION_LEDGER_MAX_INVALID_RATE = 0.1;
export const AI_DECISION_LEDGER_BOOTSTRAP_ITERATIONS = 2000;
export const AI_DECISION_LEDGER_BOOTSTRAP_SEED = 20261202;
/**
 * Oltre questa distanza dall'ultima barra il ledger è `non valutabile`.
 * Tre giorni coprono un weekend più un festivo senza inventare un calendario:
 * è un'approssimazione dichiarata, non una regola di mercato.
 */
export const AI_DECISION_LEDGER_MAX_BAR_LAG_MS = 72 * 60 * 60 * 1000;

export type AiDecisionArm = 'ai' | 'det';
export type AiDecisionAction = 'TAKE' | 'HALF' | 'SKIP' | 'VETO';
export type AiDecisionDirection = 'LONG' | 'SHORT';
export type AiDecisionMarket = 'EU' | 'US';
export type AiDecisionAbstainReason = 'gate' | 'news' | 'sample' | 'regime' | 'altro';
export type AiDecisionStatus =
  | 'PENDING_FILL'
  | 'OPEN'
  | 'STOP'
  | 'TARGET'
  | 'EXPIRED'
  | 'NOT_FILLED'
  | 'INVALID_SETUP';
export type AiDecisionCostSource = 'per_row_cs' | 'per_row_cs_leverage' | 'declared';

/** Esiti che chiudono una decisione e possono entrare nella statistica. */
export const AI_DECISION_RESOLVED_STATUSES: readonly AiDecisionStatus[] = [
  'STOP',
  'TARGET',
  'EXPIRED',
  'NOT_FILLED',
];

/** Una decisione registrata prima del fill. Immutabile per contratto. */
export interface AiDecisionRecord {
  v: 1;
  decisionId: string;
  arm: AiDecisionArm;
  runId: string | null;
  scanRunId: string | null;
  candidateKey: string;
  ticker: string;
  market: AiDecisionMarket;
  /** Giorno UTC della decisione: unità del cluster bootstrap. */
  sessionDate: string;
  decidedAtMs: number;
  action: AiDecisionAction;
  /**
   * Setup deterministico di cui la riga usa i livelli. Sempre valorizzato:
   * anche un'astensione è il controfattuale di un setup, altrimenti non
   * sarebbe misurabile.
   */
  setupId: string;
  direction: AiDecisionDirection;
  entryLevel: number;
  stopLossLevel: number;
  target1Level: number;
  selectedLeverage: number | null;
  sessionCloseMs: number;
  levelsHash: string;
  promptVersion: string | null;
  model: string | null;
  evidencePackHash: string | null;
  memoryRuleIds: readonly string[];
  /** Obbligatorio per `SKIP`/`VETO`, `null` per `TAKE`/`HALF`. */
  abstainReason: AiDecisionAbstainReason | null;
  /** Testo originale del modello, solo per audit: non decide nulla. */
  aiOutcomeRaw: string | null;
  latencyMs: number | null;
  callsUsed: number | null;
  /** `true` quando l'esito è quello che il setup avrebbe prodotto senza essere preso. */
  counterfactual: boolean;
  createdAtMs: number;
  rowHash: string;
  prevHash: string | null;
}

/** Evento di risoluzione: separato dalla decisione, scritto dal solo resolver. */
export interface AiDecisionResolution {
  v: 1;
  decisionId: string;
  decisionHash: string;
  status: AiDecisionStatus;
  fillBarTs: number | null;
  exitBarTs: number | null;
  exitPrice: number | null;
  /** R lordo del setup. Per `NOT_FILLED` è 0: nessun rischio corso. */
  rGross: number | null;
  /** Costo per riga applicato (0 per `NOT_FILLED`). */
  costR: number | null;
  /** `rGross - costR`. `null` quando l'esito non è determinabile. */
  rNet: number | null;
  costSource: AiDecisionCostSource;
  resolverVersion: string;
  resolvedAtMs: number;
  /** Ritardo della risoluzione rispetto all'uscita, per vedere i buchi di raccolta. */
  dataLagMs: number | null;
  rowHash: string;
}

export interface AiDecisionValidation {
  ok: boolean;
  reason: string | null;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

export function utcDayOfMs(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function isCounterfactualAction(action: AiDecisionAction): boolean {
  return action === 'SKIP' || action === 'VETO';
}

export function isResolvedStatus(status: AiDecisionStatus): boolean {
  return AI_DECISION_RESOLVED_STATUSES.includes(status);
}

/**
 * Valida una riga di decisione. Rifiuta, non corregge: un livello sbagliato o
 * un'astensione senza motivo non entrano nella statistica.
 */
export function validateDecisionRecord(record: AiDecisionRecord): AiDecisionValidation {
  const fail = (reason: string): AiDecisionValidation => ({ ok: false, reason });
  if (!record || typeof record !== 'object') return fail('riga non oggetto');
  if (record.v !== 1) return fail('versione non supportata');
  if (!isNonEmptyString(record.decisionId)) return fail('decisionId mancante');
  if (record.arm !== 'ai' && record.arm !== 'det') return fail('braccio non ammesso');
  if (record.market !== 'EU' && record.market !== 'US') return fail('mercato non ammesso');
  if (record.direction !== 'LONG' && record.direction !== 'SHORT') return fail('direzione non ammessa');
  if (!isNonEmptyString(record.candidateKey)) return fail('candidateKey mancante');
  if (!isNonEmptyString(record.ticker)) return fail('ticker mancante');
  if (!isNonEmptyString(record.setupId)) return fail('setupId mancante');
  if (!isNonEmptyString(record.levelsHash)) return fail('levelsHash mancante');
  if (!isNonEmptyString(record.rowHash)) return fail('rowHash mancante');
  if (!isFiniteNumber(record.decidedAtMs)) return fail('decidedAtMs non finito');
  if (!isFiniteNumber(record.sessionCloseMs)) return fail('sessionCloseMs non finito');
  if (record.sessionDate !== utcDayOfMs(record.decidedAtMs)) return fail('sessionDate non coerente');
  if (!(record.decidedAtMs < record.sessionCloseMs)) return fail('decisione oltre la chiusura di sessione');
  if (!isFiniteNumber(record.entryLevel) || record.entryLevel <= 0) return fail('entry non positiva');
  if (!isFiniteNumber(record.stopLossLevel) || record.stopLossLevel <= 0) return fail('stop non positivo');
  if (!isFiniteNumber(record.target1Level) || record.target1Level <= 0) return fail('target non positivo');
  const risk = Math.abs(record.entryLevel - record.stopLossLevel);
  if (!(risk > 0)) return fail('distanza entry-stop nulla');
  if (record.direction === 'LONG') {
    if (!(record.stopLossLevel < record.entryLevel)) return fail('stop dal lato sbagliato per LONG');
    if (!(record.target1Level > record.entryLevel)) return fail('target dal lato sbagliato per LONG');
  } else {
    if (!(record.stopLossLevel > record.entryLevel)) return fail('stop dal lato sbagliato per SHORT');
    if (!(record.target1Level < record.entryLevel)) return fail('target dal lato sbagliato per SHORT');
  }
  if (record.action !== 'TAKE' && record.action !== 'HALF' && record.action !== 'SKIP' && record.action !== 'VETO') {
    return fail('azione non ammessa');
  }
  if (isCounterfactualAction(record.action)) {
    if (record.abstainReason === null) return fail('astensione senza motivo');
  } else if (record.abstainReason !== null) {
    return fail('azione con motivo di astensione');
  }
  if (record.counterfactual !== isCounterfactualAction(record.action)) {
    return fail('counterfactual non coerente con l\'azione');
  }
  if (!Array.isArray(record.memoryRuleIds)) return fail('memoryRuleIds non array');
  return { ok: true, reason: null };
}

/** Una decisione + la sua risoluzione più recente. */
export interface AiResolvedDecision extends AiDecisionRecord {
  resolution: AiDecisionResolution;
  rNet: number;
}

export interface AiDecisionJoin {
  joined: AiResolvedDecision[];
  /** Decisioni senza una risoluzione che chiuda l'esito. */
  unresolved: number;
  /** Risoluzioni senza una decisione (file incoerenti). */
  orphans: number;
  /** Risoluzioni il cui hash non corrisponde alla decisione. */
  conflicts: number;
  /** Righe di decisione che non passano il contratto. */
  invalidDecisions: number;
  /** Righe con una risoluzione `PENDING_FILL`/`OPEN`: non ancora chiuse. */
  openRows: number;
  /** Righe con risoluzione `INVALID_SETUP`: fuori dalla statistica. */
  invalidRows: number;
  /** Risoluzioni con `rNet` non finito su uno stato risolto. */
  invalidResolutions: number;
}

/**
 * Unisce decisioni e risoluzioni. Vince l'ultima risoluzione per `decisionId`,
 * perché il resolver può tornare su un esito `OPEN` (nuove barre) ma non
 * riscrivere una decisione.
 */
export function joinLedgerDecisions(
  decisions: readonly AiDecisionRecord[],
  resolutions: readonly AiDecisionResolution[]
): AiDecisionJoin {
  const latest = new Map<string, AiDecisionResolution>();
  let orphans = 0;
  for (const resolution of resolutions) {
    if (!latest.has(resolution.decisionId)) {
      latest.set(resolution.decisionId, resolution);
      continue;
    }
    latest.set(resolution.decisionId, resolution);
  }
  const seenIds = new Set(decisions.map((decision) => decision.decisionId));
  for (const decisionId of latest.keys()) {
    if (!seenIds.has(decisionId)) orphans += 1;
  }

  const joined: AiResolvedDecision[] = [];
  let unresolved = 0;
  let conflicts = 0;
  let invalidDecisions = 0;
  let openRows = 0;
  let invalidRows = 0;
  let invalidResolutions = 0;
  for (const decision of decisions) {
    if (!validateDecisionRecord(decision).ok) {
      invalidDecisions += 1;
      continue;
    }
    const resolution = latest.get(decision.decisionId);
    if (!resolution) {
      unresolved += 1;
      continue;
    }
    if (resolution.decisionHash !== decision.rowHash) {
      conflicts += 1;
      continue;
    }
    if (resolution.status === 'INVALID_SETUP') {
      unresolved += 1;
      invalidRows += 1;
      invalidResolutions += 1;
      continue;
    }
    if (!isResolvedStatus(resolution.status) || !isFiniteNumber(resolution.rNet)) {
      unresolved += 1;
      if (resolution.status === 'PENDING_FILL' || resolution.status === 'OPEN') openRows += 1;
      continue;
    }
    joined.push({ ...decision, resolution, rNet: resolution.rNet });
  }
  return {
    joined,
    unresolved,
    orphans,
    conflicts,
    invalidDecisions,
    openRows,
    invalidRows,
    invalidResolutions,
  };
}

export interface AiDecisionPair {
  candidateKey: string;
  sessionDate: string;
  ticker: string;
  aiNet: number;
  detNet: number;
  difference: number;
  aiAction: AiDecisionAction;
  detAction: AiDecisionAction;
  /** `true` quando almeno un braccio ha astenuto: uno dei due R è controfattuale. */
  counterfactual: boolean;
}

export interface AiDecisionPairing {
  pairs: readonly AiDecisionPair[];
  excluded: {
    /** Righe con una risoluzione `PENDING_FILL`/`OPEN` (conteggio righe, non coppie). */
    open: number;
    /** Righe con risoluzione `INVALID_SETUP` (conteggio righe, non coppie). */
    invalid: number;
    /** Un braccio manca del tutto per quel candidato/sessione. */
    unpaired: number;
    /** Più righe per lo stesso braccio: si tiene la prima, si conta il resto. */
    duplicates: number;
  };
}

function pairKey(candidateKey: string, sessionDate: string): string {
  return `${candidateKey}|${sessionDate}`;
}

/**
 * Accoppia i bracci sullo stesso `candidateKey` e la stessa sessione. Le
 * astensioni sono controfattuali già risolte (stesso setup), quindi entrano
 * nella differenza invece di sparire.
 */
export function pairLedgerDecisions(
  joined: readonly AiResolvedDecision[],
  counts: { openRows?: number; invalidRows?: number } = {}
): AiDecisionPairing {
  const byArm = new Map<string, { ai?: AiResolvedDecision; det?: AiResolvedDecision }>();
  let duplicates = 0;
  for (const decision of joined) {
    const key = pairKey(decision.candidateKey, decision.sessionDate);
    const bucket = byArm.get(key) ?? {};
    const current = decision.arm === 'ai' ? bucket.ai : bucket.det;
    if (current) {
      duplicates += 1;
      if (decision.decidedAtMs >= current.decidedAtMs) {
        if (decision.arm === 'ai') bucket.ai = decision;
        else bucket.det = decision;
      }
    } else if (decision.arm === 'ai') {
      bucket.ai = decision;
    } else {
      bucket.det = decision;
    }
    byArm.set(key, bucket);
  }

  const pairs: AiDecisionPair[] = [];
  let unpaired = 0;
  for (const [key, bucket] of byArm.entries()) {
    if (!bucket.ai || !bucket.det) {
      unpaired += 1;
      continue;
    }
    const [candidateKey, sessionDate] = key.split('|');
    pairs.push({
      candidateKey,
      sessionDate,
      ticker: bucket.ai.ticker,
      aiNet: bucket.ai.rNet,
      detNet: bucket.det.rNet,
      difference: bucket.ai.rNet - bucket.det.rNet,
      aiAction: bucket.ai.action,
      detAction: bucket.det.action,
      counterfactual: bucket.ai.counterfactual || bucket.det.counterfactual,
    });
  }
  pairs.sort((a, b) => a.sessionDate.localeCompare(b.sessionDate) || a.candidateKey.localeCompare(b.candidateKey));
  return {
    pairs,
    excluded: {
      open: counts.openRows ?? 0,
      invalid: counts.invalidRows ?? 0,
      unpaired,
      duplicates,
    },
  };
}

export type AiDecisionVerdictState =
  | 'non_valutabile'
  | 'campione_insufficiente'
  | 'confermata'
  | 'respinta'
  | 'indistinguibile';

export interface AiDecisionVerdict {
  state: AiDecisionVerdictState;
  n: number;
  days: number;
  meanDifference: number | null;
  meanAi: number | null;
  meanDet: number | null;
  ci95: [number, number] | null;
  /** Soglia dichiarata prima (R netti per decisione). */
  minEffect: number;
  /** Differenza minima rilevabile con la varianza osservata (diagnostica). */
  observedMde: number | null;
  note: string;
}

function meanOf(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  let sum = 0;
  for (const value of values) sum += value;
  return sum / values.length;
}

function sampleSd(values: readonly number[]): number | null {
  if (values.length < 2) return null;
  const mean = meanOf(values) as number;
  let sq = 0;
  for (const value of values) sq += (value - mean) ** 2;
  return Math.sqrt(sq / (values.length - 1));
}

/**
 * Differenza minima rilevabile a circa l'80% di potenza, due code al 5%:
 * `2.8 · SD(medie per sessione) / √sessioni`. È un'approssimazione normale,
 * dichiarata come diagnostica: la soglia che decide resta `minEffect`.
 */
export function minimumDetectableDifference(perDay: readonly (readonly number[])[]): number | null {
  const dayMeans = perDay.map((values) => meanOf(values)).filter((value): value is number => value != null);
  if (dayMeans.length < 3) return null;
  const sd = sampleSd(dayMeans);
  if (sd === null) return null;
  return (2.8 * sd) / Math.sqrt(dayMeans.length);
}

/**
 * Verdetto a cinque stati. `indistinguibile` non è `respinta`: a numerosità
 * pianificata un intervallo che copre lo zero dice che l'ipotesi non è
 * dimostrata, non che è falsa.
 */
export function computeLedgerVerdict(
  pairs: readonly AiDecisionPair[],
  options: {
    minDecisions?: number;
    minDays?: number;
    minEffect?: number;
    dataStale?: boolean;
    iterations?: number;
    seed?: number;
  } = {}
): AiDecisionVerdict {
  const minDecisions = options.minDecisions ?? AI_DECISION_LEDGER_MIN_DECISIONS;
  const minDays = options.minDays ?? AI_DECISION_LEDGER_MIN_DAYS;
  const minEffect = options.minEffect ?? AI_DECISION_LEDGER_MIN_EFFECT_R;
  const n = pairs.length;
  const byDay = new Map<string, number[]>();
  for (const pair of pairs) {
    const bucket = byDay.get(pair.sessionDate);
    if (bucket) bucket.push(pair.difference);
    else byDay.set(pair.sessionDate, [pair.difference]);
  }
  const days = byDay.size;
  const perDay = Array.from(byDay.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, values]) => values);
  const meanDifference = meanOf(pairs.map((pair) => pair.difference));
  const meanAi = meanOf(pairs.map((pair) => pair.aiNet));
  const meanDet = meanOf(pairs.map((pair) => pair.detNet));
  const observedMde = minimumDetectableDifference(perDay);
  const ci95 =
    days >= 3
      ? clusterMeanCi95(
          perDay,
          options.iterations ?? AI_DECISION_LEDGER_BOOTSTRAP_ITERATIONS,
          options.seed ?? AI_DECISION_LEDGER_BOOTSTRAP_SEED
        )
      : null;

  const base = { n, days, meanDifference, meanAi, meanDet, ci95, minEffect, observedMde };
  if (options.dataStale === true) {
    return {
      ...base,
      state: 'non_valutabile',
      note: 'barre ferme oltre la soglia dichiarata: nessun verdetto su dati non aggiornati',
    };
  }
  if (days === 0 || n === 0) {
    return { ...base, state: 'non_valutabile', note: 'nessuna coppia risolta: non c\'è nulla da valutare' };
  }
  if (n < minDecisions || days < minDays) {
    return {
      ...base,
      state: 'campione_insufficiente',
      note: `${n}/${minDecisions} decisioni appaiate su ${days}/${minDays} sessioni: si continua a raccogliere`,
    };
  }
  if (ci95 === null || meanDifference === null) {
    return {
      ...base,
      state: 'campione_insufficiente',
      note: 'intervallo a cluster non calcolabile con le sessioni disponibili',
    };
  }
  if (ci95[0] > 0 && meanDifference >= minEffect) {
    return {
      ...base,
      state: 'confermata',
      note: `differenza appaiata ${meanDifference.toFixed(3)} R, IC95 [${ci95[0]}, ${ci95[1]}], sopra la soglia ${minEffect} R`,
    };
  }
  if (ci95[1] < 0) {
    return {
      ...base,
      state: 'respinta',
      note: `IC95 [${ci95[0]}, ${ci95[1]}] tutto sotto zero: il braccio AI non batte il deterministico`,
    };
  }
  if (ci95[0] > 0) {
    return {
      ...base,
      state: 'indistinguibile',
      note: `IC95 [${ci95[0]}, ${ci95[1]}] sopra zero ma punto ${meanDifference.toFixed(3)} R sotto la soglia ${minEffect} R`,
    };
  }
  return {
    ...base,
    state: 'indistinguibile',
    note: `IC95 [${ci95[0]}, ${ci95[1]}] copre lo zero a numerosità pianificata: ipotesi non dimostrata`,
  };
}

export interface AiDecisionFreshness {
  lastBarTs: number | null;
  lagMs: number | null;
  maxLagMs: number;
  stale: boolean;
}

/** Freschezza dei dati: sotto il limite il ledger non emette verdetti. */
export function assessLedgerFreshness(input: {
  lastBarTs: number | null;
  nowMs: number;
  maxLagMs?: number;
}): AiDecisionFreshness {
  const maxLagMs = input.maxLagMs ?? AI_DECISION_LEDGER_MAX_BAR_LAG_MS;
  const lastBarTs = isFiniteNumber(input.lastBarTs) ? input.lastBarTs : null;
  const lagMs = lastBarTs === null ? null : Math.max(0, input.nowMs - lastBarTs);
  return { lastBarTs, lagMs, maxLagMs, stale: lagMs === null || lagMs > maxLagMs };
}

export type AiDecisionStopCode =
  | 'dati'
  | 'potenza'
  | 'verdetto_negativo'
  | 'verdetto_positivo'
  | 'inconcludente'
  | 'costo'
  | 'igiene';

export interface AiDecisionStop {
  stop: boolean;
  code: AiDecisionStopCode | null;
  action: 'non_valutabile' | 'continua' | 'archivia' | 'proponi' | 'congela' | 'ferma' | null;
  note: string;
}

/**
 * Criteri di stop nella priorità dichiarata: igiene, dati, costo, verdetto.
 * `proponi` non accende nulla: è solo la proposta di promozione, che richiede
 * un'autorizzazione esplicita e non tocca la selezione.
 */
export function evaluateLedgerStop(input: {
  verdict: AiDecisionVerdict;
  invalidRate?: number | null;
  plannedDecisions?: number;
  costPerDecisionEur?: number | null;
  valuePerR_Eur?: number | null;
}): AiDecisionStop {
  const invalidRate = input.invalidRate ?? null;
  if (invalidRate !== null && Number.isFinite(invalidRate) && invalidRate > AI_DECISION_LEDGER_MAX_INVALID_RATE) {
    return {
      stop: true,
      code: 'igiene',
      action: 'ferma',
      note: `${(invalidRate * 100).toFixed(1)}% di righe invalide: sopra il tetto ${(AI_DECISION_LEDGER_MAX_INVALID_RATE * 100).toFixed(0)}%, si ripara il contratto`,
    };
  }
  if (input.verdict.state === 'non_valutabile') {
    return { stop: true, code: 'dati', action: 'non_valutabile', note: input.verdict.note };
  }
  const plannedDecisions = input.plannedDecisions ?? AI_DECISION_LEDGER_MIN_DECISIONS;
  const costPerDecision = input.costPerDecisionEur ?? null;
  const valuePerR = input.valuePerR_Eur ?? null;
  if (costPerDecision !== null && valuePerR !== null && costPerDecision > 0 && valuePerR > 0) {
    const plannedCost = costPerDecision * plannedDecisions;
    const expectedValue = input.verdict.minEffect * valuePerR * plannedDecisions;
    if (plannedCost > expectedValue) {
      return {
        stop: true,
        code: 'costo',
        action: 'ferma',
        note: `costo pianificato ${plannedCost.toFixed(2)} € > valore atteso al MDE ${expectedValue.toFixed(2)} €: non si paga per misurare questa ipotesi`,
      };
    }
  }
  if (input.verdict.state === 'campione_insufficiente') {
    return { stop: false, code: 'potenza', action: 'continua', note: input.verdict.note };
  }
  if (input.verdict.state === 'confermata') {
    return {
      stop: true,
      code: 'verdetto_positivo',
      action: 'proponi',
      note: `${input.verdict.note}; la promozione resta una proposta e la selezione resta spenta`,
    };
  }
  if (input.verdict.state === 'respinta') {
    return {
      stop: true,
      code: 'verdetto_negativo',
      action: 'archivia',
      note: `${input.verdict.note}; braccio AI archiviato, chiamate spente`,
    };
  }
  return {
    stop: true,
    code: 'inconcludente',
    action: 'congela',
    note: `${input.verdict.note}; congelato: nessun rilancio sugli stessi dati`,
  };
}

/** Oltre due giri di autofill (15 min) senza heartbeat la raccolta è ferma. */
export const AI_DECISION_LEDGER_AUTOFILL_STALE_MS = 30 * 60 * 1000;

export interface AiDecisionLedgerCollection {
  enabled: boolean;
  heartbeatAtMs: number | null;
  heartbeatStatus: string | null;
  ageMs: number | null;
  stale: boolean;
  note: string | null;
}

/**
 * Stato della raccolta barre automatica letto dall'heartbeat dell'autofill.
 * Serve a distinguere "nessuna decisione" da "nessuno aggiorna le barre": il
 * report può dire che la raccolta è ferma invece di restare muto.
 */
export function assessLedgerCollection(input: {
  nowMs: number;
  enabled?: boolean;
  heartbeat?: { runAtMs: number; status?: string | null } | null;
  staleAfterMs?: number;
}): AiDecisionLedgerCollection {
  const enabled = input.enabled === true;
  const runAtMs =
    input.heartbeat && isFiniteNumber(input.heartbeat.runAtMs) ? input.heartbeat.runAtMs : null;
  const ageMs = runAtMs === null ? null : Math.max(0, input.nowMs - runAtMs);
  const heartbeatStatus = input.heartbeat?.status ?? null;
  if (!enabled) {
    return {
      enabled,
      heartbeatAtMs: runAtMs,
      heartbeatStatus,
      ageMs,
      stale: false,
      note: 'raccolta automatica spenta: `SHADOW_V1_LIVE_AUTOFILL` diverso da 1',
    };
  }
  const staleAfterMs = input.staleAfterMs ?? AI_DECISION_LEDGER_AUTOFILL_STALE_MS;
  if (runAtMs === null) {
    return {
      enabled,
      heartbeatAtMs: null,
      heartbeatStatus: null,
      ageMs: null,
      stale: true,
      note: 'raccolta accesa ma nessun heartbeat: non ha mai girato',
    };
  }
  const stale = ageMs !== null && ageMs > staleAfterMs;
  return {
    enabled,
    heartbeatAtMs: runAtMs,
    heartbeatStatus,
    ageMs,
    stale,
    note: stale
      ? `raccolta ferma: ultimo giro ${Math.round((ageMs ?? 0) / 60_000)} min fa, sopra la soglia ${Math.round(staleAfterMs / 60_000)} min`
      : null,
  };
}

export interface AiDecisionLedgerReport {
  version: string;
  decisions: number;
  resolutions: number;
  invalidDecisions: number;
  unresolved: number;
  orphans: number;
  conflicts: number;
  invalidResolutions: number;
  pairing: {
    pairs: number;
    open: number;
    invalid: number;
    unpaired: number;
    duplicates: number;
  };
  freshness: AiDecisionFreshness;
  collection: AiDecisionLedgerCollection;
  verdict: AiDecisionVerdict;
  stop: AiDecisionStop;
}

/**
 * Report del ledger: conteggi, coppie, freschezza, verdetto e stop. Non
 * inventa numeri: con zero righe il verdetto è `non valutabile` e lo dice.
 */
export function buildLedgerReport(input: {
  decisions: readonly AiDecisionRecord[];
  resolutions: readonly AiDecisionResolution[];
  nowMs: number;
  lastBarTs: number | null;
  plannedDecisions?: number;
  costPerDecisionEur?: number | null;
  valuePerR_Eur?: number | null;
  autofillEnabled?: boolean;
  autofillHeartbeat?: { runAtMs: number; status?: string | null } | null;
}): AiDecisionLedgerReport {
  const join = joinLedgerDecisions(input.decisions, input.resolutions);
  const pairing = pairLedgerDecisions(join.joined, {
    openRows: join.openRows,
    invalidRows: join.invalidRows,
  });
  const freshness = assessLedgerFreshness({ lastBarTs: input.lastBarTs, nowMs: input.nowMs });
  const collection = assessLedgerCollection({
    nowMs: input.nowMs,
    enabled: input.autofillEnabled,
    heartbeat: input.autofillHeartbeat ?? null,
  });
  const verdict = computeLedgerVerdict(pairing.pairs, { dataStale: freshness.stale });
  const totalRows = input.decisions.length;
  const invalidRate = totalRows > 0 ? join.invalidDecisions / totalRows : null;
  const stop = evaluateLedgerStop({
    verdict,
    invalidRate,
    plannedDecisions: input.plannedDecisions,
    costPerDecisionEur: input.costPerDecisionEur ?? null,
    valuePerR_Eur: input.valuePerR_Eur ?? null,
  });
  return {
    version: AI_DECISION_LEDGER_VERSION,
    decisions: input.decisions.length,
    resolutions: input.resolutions.length,
    invalidDecisions: join.invalidDecisions,
    unresolved: join.unresolved,
    orphans: join.orphans,
    conflicts: join.conflicts,
    invalidResolutions: join.invalidResolutions,
    pairing: {
      pairs: pairing.pairs.length,
      open: pairing.excluded.open,
      invalid: pairing.excluded.invalid,
      unpaired: pairing.excluded.unpaired,
      duplicates: pairing.excluded.duplicates,
    },
    freshness,
    collection,
    verdict,
    stop,
  };
}
