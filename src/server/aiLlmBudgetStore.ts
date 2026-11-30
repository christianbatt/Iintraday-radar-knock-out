/**
 * PERSISTENZA DEL BUDGET LLM PER UTENTE (2026-11-30).
 *
 * Il registro di `aiLlmBudget` vive in memoria: dopo un riavvio (deploy, crash,
 * riciclo del processo) ogni utente tornava con la finestra piena, quindi il
 * tetto orario era aggirabile aspettando un restart. Qui la finestra viene
 * scritta su disco a ogni unita' consumata e ricaricata all'avvio.
 *
 * Cosa garantisce, e cosa no:
 *
 * - **Garantisce** che i consumi sopravvivano al riavvio dello stesso processo
 *   e restino per utente. Il file e' la sola copia: si scrive in modo atomico
 *   (tmp + rename) e non si lancia mai, perche' un errore di I/O non deve
 *   rompere una chiamata LLM.
 * - **Non garantisce** un tetto condiviso fra istanze diverse: con piu' processi
 *   in parallelo ogni istanza vede il proprio file. Il file e' la fonte locale,
 *   non un contatore distribuito.
 *
 * Il caricamento e' diffidente per costruzione: JSON rotto, chiavi strane e
 * istanti fuori finestra vengono scartati, la lunghezza per utente e' limitata
 * dal tetto e il numero di utenti tracciati e' limitato, cosi' il file non puo'
 * crescere senza limite ne' bloccare un utente per sempre.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import {
  AI_LLM_MAX_CALLS_PER_USER,
  AI_LLM_USER_WINDOW_MS,
  createAiLlmBudgetLedger,
  type AiLlmBudgetLedger,
  type AiLlmBudgetOptions,
  type AiLlmRequestBudget,
} from './aiLlmBudget';

/** Percorso del file di stato, relativo alla radice del progetto. */
export const AI_LLM_BUDGET_RELATIVE_PATH = 'artifacts/ai_llm_budget.json';
/** Versione del formato: se cambia la forma, il file vecchio viene ignorato. */
export const AI_LLM_BUDGET_STATE_VERSION = 1;
/** Utenti tracciati al massimo nel file: oltre, restano i piu' recenti. */
export const AI_LLM_BUDGET_MAX_TRACKED_USERS = 500;
/** Lunghezza massima di una chiave utente accettata dal file. */
export const AI_LLM_BUDGET_MAX_UID_CHARS = 128;

export interface AiLlmBudgetStateFile {
  version: number;
  savedAtMs: number;
  windowMs: number;
  users: Record<string, number[]>;
}

export interface AiLlmBudgetStoreOptions extends AiLlmBudgetOptions {
  /** Istante usato per potare il file caricato. */
  nowMs?: number;
  /** Utenti tracciati al massimo; default `AI_LLM_BUDGET_MAX_TRACKED_USERS`. */
  maxTrackedUsers?: number;
}

/** Chiavi che non devono finire in un oggetto costruito da JSON non fidato. */
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function positive(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : fallback;
}

/**
 * Istante di riferimento: `nowMs` esplicito, altrimenti l'orologio iniettato del
 * registro, altrimenti quello di sistema. Senza questo, un `now` iniettato nei
 * test (o in un replay) verrebbe ignorato al caricamento del file.
 */
function resolveNowMs(options: AiLlmBudgetStoreOptions): number {
  if (typeof options.nowMs === 'number' && Number.isFinite(options.nowMs)) return options.nowMs;
  if (typeof options.now === 'function') {
    try {
      const value = options.now();
      if (typeof value === 'number' && Number.isFinite(value)) return value;
    } catch {
      // Un orologio iniettato che lancia non deve rompere il caricamento.
    }
  }
  return Date.now();
}

/**
 * Ripulisce una finestra: solo istanti numerici dentro la finestra, al massimo
 * `maxCallsPerUser` per utente (i piu' recenti) e al massimo `maxUsers` utenti
 * (ordinati per ultimo consumo). Puro e deterministico.
 */
export function sanitizeAiLlmBudgetUsers(
  users: unknown,
  options: AiLlmBudgetStoreOptions = {}
): Record<string, number[]> {
  const at = resolveNowMs(options);
  const windowMs = positive(options.userWindowMs, AI_LLM_USER_WINDOW_MS);
  const maxPerUser = positive(options.maxCallsPerUser, AI_LLM_MAX_CALLS_PER_USER);
  const maxUsers = positive(options.maxTrackedUsers, AI_LLM_BUDGET_MAX_TRACKED_USERS);
  const cutoff = at - windowMs;
  const out: Record<string, number[]> = {};
  if (users === null || typeof users !== 'object' || Array.isArray(users)) return out;

  const rows: Array<{ uid: string; calls: number[] }> = [];
  for (const [rawUid, rawCalls] of Object.entries(users as Record<string, unknown>)) {
    const uid = typeof rawUid === 'string' ? rawUid.trim() : '';
    if (uid.length === 0 || uid.length > AI_LLM_BUDGET_MAX_UID_CHARS) continue;
    if (UNSAFE_KEYS.has(uid)) continue;
    if (!Array.isArray(rawCalls)) continue;
    const calls = rawCalls
      .filter((ts): ts is number => typeof ts === 'number' && Number.isFinite(ts))
      .filter((ts) => ts > cutoff && ts <= at)
      .sort((a, b) => a - b)
      .slice(-maxPerUser);
    if (calls.length > 0) rows.push({ uid, calls });
  }

  rows.sort((a, b) => (b.calls[b.calls.length - 1] ?? 0) - (a.calls[a.calls.length - 1] ?? 0));
  for (const row of rows.slice(0, maxUsers)) out[row.uid] = row.calls;
  return out;
}

/** Legge il file. Assente, illeggibile o di versione diversa: finestra vuota. */
export function readAiLlmBudgetUsers(
  filePath: string,
  options: AiLlmBudgetStoreOptions = {}
): Record<string, number[]> {
  try {
    if (!existsSync(filePath)) return {};
    const raw = readFileSync(filePath, 'utf8');
    if (raw.trim().length === 0) return {};
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const file = parsed as Partial<AiLlmBudgetStateFile>;
    if (file.version !== AI_LLM_BUDGET_STATE_VERSION) return {};
    return sanitizeAiLlmBudgetUsers(file.users, options);
  } catch {
    // Un file corrotto non deve impedire l'avvio: si riparte da finestra vuota.
    return {};
  }
}

/**
 * Scrive il file in modo atomico (tmp nello stesso direttorio + rename) e non
 * lancia mai: `false` significa "non salvato", non "budget non applicato".
 */
export function writeAiLlmBudgetUsers(
  filePath: string,
  users: Record<string, number[]>,
  options: AiLlmBudgetStoreOptions = {}
): boolean {
  try {
    const at = resolveNowMs(options);
    const payload: AiLlmBudgetStateFile = {
      version: AI_LLM_BUDGET_STATE_VERSION,
      savedAtMs: at,
      windowMs: positive(options.userWindowMs, AI_LLM_USER_WINDOW_MS),
      users: sanitizeAiLlmBudgetUsers(users, { ...options, nowMs: at }),
    };
    const directory = path.dirname(filePath);
    mkdirSync(directory, { recursive: true });
    const temporary = `${filePath}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    renameSync(temporary, filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Registro con persistenza: carica la finestra dal file e la riscrive a ogni
 * unita' consumata. Il tetto orario e' lo stesso di `createAiLlmBudgetLedger`;
 * cambia solo che ora non riparte da zero a ogni riavvio.
 */
export function createPersistentAiLlmBudgetLedger(
  filePath: string,
  options: AiLlmBudgetStoreOptions = {}
): AiLlmBudgetLedger {
  const ledger = createAiLlmBudgetLedger({
    ...options,
    onConsume: (entries) => {
      writeAiLlmBudgetUsers(filePath, entries, options);
    },
  });
  ledger.hydrate(readAiLlmBudgetUsers(filePath, options));
  return ledger;
}

/**
 * Registro di processo, inizializzato alla prima chiamata (la `cwd` e'
 * disponibile solo a runtime). Gli handler usano questo, non quello in memoria.
 */
let processLedger: AiLlmBudgetLedger | null = null;

export function processAiLlmBudgetLedger(): AiLlmBudgetLedger {
  if (processLedger === null) {
    processLedger = createPersistentAiLlmBudgetLedger(
      path.join(process.cwd(), AI_LLM_BUDGET_RELATIVE_PATH)
    );
  }
  return processLedger;
}

/** Apre il budget di una richiesta sul registro persistente di processo. */
export function openPersistentAiLlmRequest(uid: string | null): AiLlmRequestBudget {
  return processAiLlmBudgetLedger().openRequest(uid);
}
