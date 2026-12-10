/**
 * BUDGET LLM CONDIVISO FRA ISTANZE (follow-up #3, 2026-11-30).
 *
 * Il tetto orario per utente viveva in memoria di processo e, dopo il commit
 * `32c2977`, in un file locale. Entrambe le forme vedono solo la propria
 * istanza: con due processi in parallelo un utente poteva consumare `60 + 60`
 * chiamate nella stessa ora, perche' ciascuno contava le proprie.
 *
 * Qui la finestra scorrevole per utente e' un **documento Firestore** aggiornato
 * dentro una transazione: lettura, potatura, verifica del tetto e scrittura
 * avvengono nello stesso commit, quindi due istanze concorrenti non possono
 * superare il tetto. Semantica invariata rispetto al registro locale: elenco di
 * istanti dentro la finestra, tagliato a `maxCallsPerUser`.
 *
 * Fail-open dichiarato: una transazione che fallisce o supera il timeout
 * ritorna `null`, e il chiamante consuma il ledger locale. Un budget che blocca
 * il desk perche' Firestore e' lento sarebbe peggio di un tetto superato per
 * qualche chiamata, e il degrado e' contato (vedi `aiLlmBudgetStore`).
 *
 * Il documento e' indicizzato dall'hash SHA-256 dell'uid: nessun uid in chiaro
 * come id (che puo' contenere caratteri non ammessi) e nessun dato personale
 * nel nome della raccolta. Il doc resta piccolo (al massimo `maxCallsPerUser`
 * istanti) e non cresce con la storia.
 */

import { createHash } from 'node:crypto';

import {
  AI_LLM_MAX_CALLS_PER_USER,
  AI_LLM_USER_WINDOW_MS,
  type AiLlmBudgetDecision,
} from './aiLlmBudget';

/** Collection dei budget condivisi: stessa convenzione `_system/<area>/...`. */
export const AI_LLM_BUDGET_SHARED_COLLECTION = '_system/ai_llm_budget/users';
/** Timeout di una transazione: oltre, si considera lo store non disponibile. */
export const AI_LLM_BUDGET_SHARED_TIMEOUT_MS = 1500;
/** Interruttore di emergenza: `0`/`false` forza il solo ledger locale. */
export const AI_LLM_BUDGET_SHARED_FLAG = 'AI_LLM_BUDGET_SHARED';

/** Operazioni di transazione che il budget usa: solo get e set di un doc. */
export interface AiLlmBudgetTransaction {
  get(docPath: string): Promise<Record<string, unknown> | null>;
  set(docPath: string, data: Record<string, unknown>): void;
}

/** Adapter minimo: l'unica cosa che serve e' una transazione. */
export interface AiLlmBudgetSharedAdapter {
  runTransaction<T>(fn: (tx: AiLlmBudgetTransaction) => Promise<T>): Promise<T>;
}

export interface AiLlmBudgetWindowOptions {
  nowMs?: number;
  maxCallsPerUser?: number;
  windowMs?: number;
}

function positiveInt(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : fallback;
}

function resolveNowMs(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : Date.now();
}

/** Id del documento: hash dell'uid, cosi' nessun uid arbitrario finisce in un path. */
export function aiLlmBudgetSharedDocId(uid: string): string {
  return createHash('sha256').update(uid, 'utf8').digest('hex');
}

/** Path del documento del budget di un utente. */
export function aiLlmBudgetSharedDocPath(uid: string): string {
  return `${AI_LLM_BUDGET_SHARED_COLLECTION}/${aiLlmBudgetSharedDocId(uid)}`;
}

/**
 * Istanti validi della finestra: numerici, dentro la finestra, non nel futuro e
 * al massimo `maxCallsPerUser` (i piu' recenti). Un documento manomesso non
 * puo' bloccare un utente per sempre (istanti vecchi/futuri scartati) ne'
 * crescere senza limite (taglio).
 */
export function sanitizeSharedBudgetCalls(
  calls: unknown,
  options: AiLlmBudgetWindowOptions = {}
): number[] {
  if (!Array.isArray(calls)) return [];
  const at = resolveNowMs(options.nowMs);
  const windowMs = positiveInt(options.windowMs, AI_LLM_USER_WINDOW_MS);
  const maxCalls = positiveInt(options.maxCallsPerUser, AI_LLM_MAX_CALLS_PER_USER);
  const cutoff = at - windowMs;
  return calls
    .filter((ts): ts is number => typeof ts === 'number' && Number.isFinite(ts))
    .filter((ts) => ts > cutoff && ts <= at)
    .sort((a, b) => a - b)
    .slice(-maxCalls);
}

/**
 * Decisione pura su una finestra: stesso comportamento del registro locale
 * (tetto incluso sul bordo), con l'elenco risultante da scrivere.
 */
export function decideSharedBudgetWindow(input: {
  calls: unknown;
  nowMs?: number;
  maxCallsPerUser?: number;
  windowMs?: number;
}): { decision: AiLlmBudgetDecision; calls: number[] } {
  const options: AiLlmBudgetWindowOptions = {
    nowMs: input.nowMs,
    maxCallsPerUser: input.maxCallsPerUser,
    windowMs: input.windowMs,
  };
  const at = resolveNowMs(input.nowMs);
  const maxCalls = positiveInt(input.maxCallsPerUser, AI_LLM_MAX_CALLS_PER_USER);
  const calls = sanitizeSharedBudgetCalls(input.calls, options);
  if (calls.length >= maxCalls) {
    return { decision: { ok: false, scope: 'user', limit: maxCalls }, calls };
  }
  return { decision: { ok: true }, calls: [...calls, at].slice(-maxCalls) };
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('shared_budget_timeout')), timeoutMs);
    if (typeof (timer as { unref?: () => void }).unref === 'function') {
      (timer as { unref: () => void }).unref();
    }
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

/**
 * Legge la finestra di un uid **senza consumare** (diagnostica).
 *
 * `null` quando lo store non risponde, come per la prenotazione: il chiamante
 * ricade sul registro locale e dichiara la fonte. Una transazione di sola
 * lettura e' ammessa da Firestore e non tocca il documento.
 */
export async function readSharedLlmBudgetCalls(
  adapter: AiLlmBudgetSharedAdapter | null,
  uid: string,
  options: AiLlmBudgetWindowOptions & { timeoutMs?: number } = {}
): Promise<number[] | null> {
  if (!adapter || typeof adapter.runTransaction !== 'function') return null;
  if (typeof uid !== 'string' || uid.trim().length === 0) return null;

  const nowMs = resolveNowMs(options.nowMs);
  const maxCalls = positiveInt(options.maxCallsPerUser, AI_LLM_MAX_CALLS_PER_USER);
  const windowMs = positiveInt(options.windowMs, AI_LLM_USER_WINDOW_MS);
  const timeoutMs = positiveInt(options.timeoutMs, AI_LLM_BUDGET_SHARED_TIMEOUT_MS);
  const docPath = aiLlmBudgetSharedDocPath(uid);

  try {
    return await withTimeout(
      adapter.runTransaction(async (tx) => {
        const current = await tx.get(docPath);
        return sanitizeSharedBudgetCalls(current?.calls, { nowMs, maxCallsPerUser: maxCalls, windowMs });
      }),
      timeoutMs
    );
  } catch {
    return null;
  }
}

/**
 * Consuma un'unita' sul budget condiviso.
 *
 * Ritorna la decisione, oppure `null` quando lo store non e' disponibile
 * (nessun adapter, errore o timeout): in quel caso il chiamante deve usare il
 * ledger locale. Non lancia mai.
 */
export async function reserveSharedLlmBudget(
  adapter: AiLlmBudgetSharedAdapter | null,
  uid: string,
  options: AiLlmBudgetWindowOptions & { timeoutMs?: number } = {}
): Promise<AiLlmBudgetDecision | null> {
  if (!adapter || typeof adapter.runTransaction !== 'function') return null;
  if (typeof uid !== 'string' || uid.trim().length === 0) return null;

  const nowMs = resolveNowMs(options.nowMs);
  const maxCalls = positiveInt(options.maxCallsPerUser, AI_LLM_MAX_CALLS_PER_USER);
  const windowMs = positiveInt(options.windowMs, AI_LLM_USER_WINDOW_MS);
  const timeoutMs = positiveInt(options.timeoutMs, AI_LLM_BUDGET_SHARED_TIMEOUT_MS);
  const docPath = aiLlmBudgetSharedDocPath(uid);

  try {
    return await withTimeout(
      adapter.runTransaction(async (tx) => {
        const current = await tx.get(docPath);
        const { decision, calls } = decideSharedBudgetWindow({
          // `calls` assente o malformato vale come finestra vuota; un doc di
          // un'altra versione non deve bloccare ne' autorizzare per caso.
          calls: current?.calls,
          nowMs,
          maxCallsPerUser: maxCalls,
          windowMs,
        });
        if (decision.ok) {
          tx.set(docPath, {
            calls,
            maxCalls,
            windowMs,
            updatedAtMs: nowMs,
          });
        }
        return decision;
      }),
      timeoutMs
    );
  } catch {
    return null;
  }
}
