/**
 * Ciclo di vita di una regola di memoria (Fase 4).
 *
 * Una regola scritta non resta vera per sempre: la FDR corregge la famiglia
 * dentro una esecuzione, non nel tempo. Qui vive la sola parte pura: scadenza,
 * attività, revoca e il testo iniettato nel prompt.
 *
 * Regola di disciplina: una regola senza `validUntil` o senza test recente non
 * entra nel prompt. Le regole storiche ricevono una scadenza derivata dal loro
 * `learnedAt` (migrazione), così nessuna diventa eterna per omissione.
 */

import fs from 'node:fs';
import path from 'node:path';
import type { AILearnedInsight } from '../types/radar';

/** Durata dichiarata di una regola, dalla scrittura o dall'ultimo re-test. */
export const AI_MEMORY_RULE_TTL_DAYS = 90;
export const AI_MEMORY_RULE_TTL_MS = AI_MEMORY_RULE_TTL_DAYS * 24 * 60 * 60 * 1000;

/** Registro append-only delle revoche. */
export const AI_MEMORY_REVOCATION_LOG_RELATIVE_PATH = 'logs/ai_memory_revocations.jsonl';

/** Motivo di revoca quando il predicato non supera più i gate. */
export const AI_MEMORY_REVOCATION_RETEST_FAILED = 'RIGATES_FALLITI';

function parseMs(value: unknown): number | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const ms = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/** Scadenza derivata: `learnedAt` + 90 giorni (o `now` se la data non è leggibile). */
export function ruleExpiryIso(learnedAt: unknown, nowMs: number): string {
  const base = parseMs(learnedAt) ?? nowMs;
  return new Date(base + AI_MEMORY_RULE_TTL_MS).toISOString();
}

/**
 * Migrazione dei campi di ciclo di vita. Idempotente: chi li ha già non cambia.
 * `lastTestedAt` non si inventa come "adesso": la regola è stata testata quando
 * è stata scritta, quindi si usa `learnedAt`.
 */
export function applyLifecycleDefaults(entry: AILearnedInsight, nowMs = Date.now()): AILearnedInsight {
  const validUntil =
    parseMs(entry.validUntil) !== null ? entry.validUntil : ruleExpiryIso(entry.learnedAt, nowMs);
  const lastTestedAt = parseMs(entry.lastTestedAt) !== null ? entry.lastTestedAt : entry.learnedAt;
  const testCount =
    typeof entry.testCount === 'number' && Number.isFinite(entry.testCount) && entry.testCount >= 1
      ? entry.testCount
      : 1;
  return { ...entry, validUntil, lastTestedAt, testCount };
}

/**
 * Una regola è attiva solo se: non revocata, con scadenza futura, testata negli
 * ultimi 90 giorni. Ogni condizione mancante vale "non attiva": un dato assente
 * non è una promessa di validità.
 */
export function isRuleActive(entry: AILearnedInsight, nowMs: number): boolean {
  if (typeof entry.revokedAt === 'string' && entry.revokedAt.trim().length > 0) return false;
  // Archiviata = dichiarata non validabile: non entra nel prompt nemmeno se un
  // giorno le venisse assegnata una confidence per errore.
  if (typeof entry.archivedAt === 'string' && entry.archivedAt.trim().length > 0) return false;
  const validUntil = parseMs(entry.validUntil);
  if (validUntil === null || validUntil <= nowMs) return false;
  const lastTested = parseMs(entry.lastTestedAt);
  if (lastTested === null) return false;
  if (nowMs - lastTested > AI_MEMORY_RULE_TTL_MS) return false;
  return true;
}

/**
 * Regole iniettabili: validate (`confidence != null`) e attive.
 * L'ordine è quello della memoria, così il prompt resta deterministico.
 */
export function selectActiveRules(memory: readonly AILearnedInsight[], nowMs: number): AILearnedInsight[] {
  return memory.filter((entry) => entry.confidence != null && isRuleActive(entry, nowMs));
}

/**
 * Pianificazione del re-test (punto 10 del follow-up).
 *
 * Il re-test scattava solo dentro `/api/ai/specialize`: una regola poteva
 * scadere senza che nessuno la ri-testasse. Qui vive il calcolo puro di "quali
 * regole vanno ri-testate e perché"; chi lo esegue (cron, job, chiamata manuale)
 * resta fuori dal modulo. Nessun I/O, nessun orologio implicito.
 */
export const AI_MEMORY_RETEST_WINDOW_DAYS = 14;
export const AI_MEMORY_RETEST_WINDOW_MS = AI_MEMORY_RETEST_WINDOW_DAYS * 24 * 60 * 60 * 1000;

export type MemoryRetestReason = 'expired' | 'expiring' | 'never_tested' | 'stale_test';

export interface MemoryRetestDue {
  id: string | null;
  topic: string;
  reason: MemoryRetestReason;
  /** Giorni alla scadenza: negativo/zero se già scaduta, `null` se non leggibile. */
  daysToExpiry: number | null;
  validUntil: string | null;
  lastTestedAt: string | null;
  testCount: number;
}

function isoOrNull(value: unknown): string | null {
  const ms = parseMs(value);
  return ms === null ? null : new Date(ms).toISOString();
}

/**
 * Regole da ri-testare, in ordine di urgenza dichiarato:
 * `expired` > `never_tested` > `stale_test` > `expiring`.
 *
 * - `expired`: `validUntil` assente o passata (una regola non attiva va rivalutata);
 * - `never_tested`: manca `lastTestedAt` (nessun test dichiarato);
 * - `stale_test`: l'ultimo test è più vecchio della TTL, anche se `validUntil`
 *   fosse ancora futura (dato incoerente: vince la condizione più severa);
 * - `expiring`: scade entro `withinDays`.
 * Le revocate restano fuori: il re-test rinnova, non annulla una revoca.
 */
export function selectRulesDueForRetest(
  memory: readonly AILearnedInsight[],
  nowMs: number,
  options: { withinDays?: number } = {}
): MemoryRetestDue[] {
  const withinMs =
    options.withinDays === undefined
      ? AI_MEMORY_RETEST_WINDOW_MS
      : Math.max(0, options.withinDays) * 24 * 60 * 60 * 1000;
  const due = new Map<string, MemoryRetestDue>();
  const rank: Record<MemoryRetestReason, number> = {
    expired: 0,
    never_tested: 1,
    stale_test: 2,
    expiring: 3,
  };

  for (const entry of memory) {
    if (typeof entry.revokedAt === 'string' && entry.revokedAt.trim().length > 0) continue;
    const validUntilMs = parseMs(entry.validUntil);
    const lastTestedMs = parseMs(entry.lastTestedAt);
    let reason: MemoryRetestReason | null = null;
    if (validUntilMs === null || validUntilMs <= nowMs) reason = 'expired';
    else if (lastTestedMs === null) reason = 'never_tested';
    else if (nowMs - lastTestedMs > AI_MEMORY_RULE_TTL_MS) reason = 'stale_test';
    else if (validUntilMs - nowMs <= withinMs) reason = 'expiring';
    if (reason === null) continue;

    const daysToExpiry =
      validUntilMs === null ? null : Math.round(((validUntilMs - nowMs) / (24 * 60 * 60 * 1000)) * 10) / 10;
    const candidate: MemoryRetestDue = {
      id: typeof entry.id === 'string' ? entry.id : null,
      topic: entry.topic,
      reason,
      daysToExpiry,
      validUntil: isoOrNull(entry.validUntil),
      lastTestedAt: isoOrNull(entry.lastTestedAt),
      testCount:
        typeof entry.testCount === 'number' && Number.isFinite(entry.testCount) ? entry.testCount : 0,
    };
    const existing = due.get(entry.topic);
    if (!existing || rank[reason] < rank[existing.reason]) due.set(entry.topic, candidate);
  }

  return [...due.values()].sort(
    (a, b) => rank[a.reason] - rank[b.reason] || a.topic.localeCompare(b.topic)
  );
}

/** Re-test superato: la regola si rinnova e il contatore cresce di uno. */
export function stampTestedRule(entry: AILearnedInsight, nowMs: number): AILearnedInsight {
  return {
    ...entry,
    validUntil: new Date(nowMs + AI_MEMORY_RULE_TTL_MS).toISOString(),
    lastTestedAt: new Date(nowMs).toISOString(),
    testCount:
      typeof entry.testCount === 'number' && Number.isFinite(entry.testCount) ? entry.testCount + 1 : 1,
    revokedAt: null,
    revocationReason: null,
  };
}

/** Revoca: la regola resta nel file, con data e motivo. Non si cancella nulla. */
export function revokeRule(entry: AILearnedInsight, reason: string, nowMs: number): AILearnedInsight {
  return {
    ...entry,
    revokedAt: new Date(nowMs).toISOString(),
    revocationReason: reason,
  };
}

/**
 * Archiviazione dichiarata (2026-11-30).
 *
 * Una regola con `confidence: null` e senza predicato chiuso non puo' essere
 * validata da nessun run futuro: la pipeline scrive solo predicati dell'enum,
 * che descrivono mercato, sessione, direzione, leva e modalita' d'ingresso. Non
 * si assegna un predicato \"somigliante\" per farla sembrare validabile: la
 * regola resta nel file con data e motivo, e non entra in alcun prompt.
 */
export function archiveRule(
  entry: AILearnedInsight,
  reason: string,
  nowMs: number
): AILearnedInsight {
  return {
    ...entry,
    archivedAt: new Date(nowMs).toISOString(),
    archiveReason: reason,
  };
}

/**
 * Archivia tutte le regole mai validate (`confidence == null`) che non siano
 * gia' archiviate o revocate. Idempotente: la seconda esecuzione non tocca
 * nulla. Le regole validate restano intatte, anche se scadute.
 */
export function archiveUnvalidatedRules(
  memory: readonly AILearnedInsight[],
  options: { nowMs: number; reasonFor: (entry: AILearnedInsight) => string }
): { memory: AILearnedInsight[]; archived: AILearnedInsight[] } {
  const archived: AILearnedInsight[] = [];
  const next = memory.map((entry) => {
    if (entry.confidence != null) return entry;
    if (typeof entry.archivedAt === 'string' && entry.archivedAt.trim().length > 0) return entry;
    if (typeof entry.revokedAt === 'string' && entry.revokedAt.trim().length > 0) return entry;
    const updated = archiveRule(entry, options.reasonFor(entry), options.nowMs);
    archived.push(updated);
    return updated;
  });
  return { memory: next, archived };
}

export interface LearningPredicateRowLike {
  predicateId: string;
  /**
   * Topic con cui la scansione scrive la regola (`PREDICATO_<id>`). Se assente
   * si deriva da `predicateId`: e' l'unico punto in cui il nome viene costruito.
   */
  topic?: string | null;
  tested: boolean;
  passesGates: boolean;
  n: number;
}

/**
 * Topic reale di una riga di scansione.
 *
 * La scansione chiama `validateLearningPattern(..., `PREDICATO_${predicateId}`)`:
 * confrontare `row.predicateId` con `entry.topic` non trovava mai nulla, quindi
 * revoca e rinnovo non scattavano mai.
 */
export function ruleTopicForPredicateRow(row: LearningPredicateRowLike): string {
  const explicit = typeof row.topic === 'string' ? row.topic.trim() : '';
  return explicit.length > 0 ? explicit : `PREDICATO_${row.predicateId}`;
}

export interface MemoryRenewal {
  at: string;
  topic: string;
  testCount: number;
}

export interface RenewalOutcome {
  memory: AILearnedInsight[];
  renewed: MemoryRenewal[];
}

/**
 * Rinnova le regole il cui predicato e' stato ri-testato con successo.
 *
 * Non dipende dal modello: un re-test deterministico che passa e' un fatto, e la
 * regola non deve scadere perche' nessuna LLM ha risposto. Una regola revocata
 * resta revocata: il rinnovo non annulla una decisione gia' presa.
 */
export function renewRulesForPassingPredicates(
  own: readonly AILearnedInsight[],
  rows: readonly LearningPredicateRowLike[],
  nowMs: number,
  /**
   * Topic che lo stesso run riscriverà tramite `updateAIMemory`: quel percorso
   * incrementa già il contatore, quindi rinnovarli anche qui conterebbe due
   * volte lo stesso re-test.
   */
  skipTopics: ReadonlySet<string> = new Set<string>()
): RenewalOutcome {
  const passing = new Set(rows.filter((row) => row.tested && row.passesGates).map(ruleTopicForPredicateRow));
  const renewed: MemoryRenewal[] = [];
  const memory = own.map((entry) => {
    if (typeof entry.revokedAt === 'string' && entry.revokedAt.trim().length > 0) return entry;
    if (!passing.has(entry.topic)) return entry;
    if (skipTopics.has(entry.topic)) return entry;
    const next = stampTestedRule(entry, nowMs);
    renewed.push({
      at: new Date(nowMs).toISOString(),
      topic: entry.topic,
      testCount: typeof next.testCount === 'number' ? next.testCount : 1,
    });
    return next;
  });
  return { memory, renewed };
}

export interface MemoryRevocation {
  at: string;
  topic: string;
  ownerUid: string | null;
  reason: string;
  sampleSize: number | null;
}

export interface RevocationOutcome {
  memory: AILearnedInsight[];
  revoked: MemoryRevocation[];
}

/**
 * Revoca le regole il cui predicato è stato ri-testato e non passa più i gate.
 *
 * Solo predicati **testati** (`n` sufficiente) e **falliti** revocano: un
 * predicato senza campione non è una smentita, è silenzio, e non tocca la
 * regola. Le regole già revocate non producono una seconda voce.
 */
export function revokeRulesForFailedPredicates(
  own: readonly AILearnedInsight[],
  rows: readonly LearningPredicateRowLike[],
  nowMs: number
): RevocationOutcome {
  const failed = new Map<string, number>();
  for (const row of rows) {
    if (row.tested && !row.passesGates) failed.set(ruleTopicForPredicateRow(row), row.n);
  }
  const revoked: MemoryRevocation[] = [];
  const memory = own.map((entry) => {
    if (typeof entry.revokedAt === 'string' && entry.revokedAt.trim().length > 0) return entry;
    if (!failed.has(entry.topic)) return entry;
    revoked.push({
      at: new Date(nowMs).toISOString(),
      topic: entry.topic,
      ownerUid: typeof entry.ownerUid === 'string' ? entry.ownerUid : null,
      reason: AI_MEMORY_REVOCATION_RETEST_FAILED,
      sampleSize: failed.get(entry.topic) ?? null,
    });
    return revokeRule(entry, AI_MEMORY_REVOCATION_RETEST_FAILED, nowMs);
  });
  return { memory, revoked };
}

function formatQ(confidence: number): string {
  // `confidence` e' 100*(1-q). Si mostra q, che e' un p-value aggiustato,
  // e non una percentuale: il modello non deve leggerlo come probabilita'.
  const q = Math.max(0, Math.min(1, (100 - confidence) / 100));
  return q.toFixed(3).replace('.', ',');
}

function formatDate(iso: unknown): string {
  const ms = parseMs(iso);
  if (ms === null) return 'non dichiarata';
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * Blocco da iniettare nel prompt: nessun simbolo `%`.
 * Ogni riga porta q, n, scadenza e modello, così la regola è leggibile e
 * verificabile invece di essere un'affermazione autorevole.
 */
export function buildMemoryPromptBlock(active: readonly AILearnedInsight[], nowMs: number): string {
  return active
    .map((entry, index) => {
      const parts: string[] = [];
      if (entry.confidence != null) parts.push(`q ${formatQ(entry.confidence)}`);
      parts.push(`n ${typeof entry.sampleSize === 'number' ? entry.sampleSize : 'non dichiarato'}`);
      parts.push(`valida fino al ${formatDate(entry.validUntil)}`);
      parts.push(`modello ${entry.provenance?.model ?? 'non dichiarato'}`);
      if (entry.legacy === true) parts.push('regola storica');
      const age = typeof entry.lastTestedAt === 'string' ? formatDate(entry.lastTestedAt) : 'non dichiarato';
      parts.push(`ultimo test ${age}`);
      return `[Pattern statistico ${index + 1} - ${entry.topic} (${entry.market})]: ${entry.directive} (${parts.join(' · ')})`;
    })
    .join('\n');
}

/** Scrittura append-only del registro revoche; best-effort, come gli altri log. */
export function appendRevocationLog(entries: readonly MemoryRevocation[], filePath: string): number {
  if (entries.length === 0) return 0;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.appendFileSync(filePath, entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n', 'utf8');
    return entries.length;
  } catch (error) {
    console.warn('[AI Memory] Registro revoche non scrivibile:', error);
    return 0;
  }
}
