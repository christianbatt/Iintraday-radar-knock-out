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
  AI_LLM_MAX_CALLS_PER_REQUEST,
  AI_LLM_MAX_CALLS_PER_USER,
  AI_LLM_USER_WINDOW_MS,
  createAiLlmBudgetLedger,
  type AiLlmBudgetDecision,
  type AiLlmBudgetLedger,
  type AiLlmBudgetOptions,
  type AiLlmRequestBudget,
} from './aiLlmBudget';
import {
  AI_LLM_BUDGET_SHARED_FLAG,
  reserveSharedLlmBudget,
  type AiLlmBudgetSharedAdapter,
} from './aiLlmBudgetShared';
import { getShadowFirestoreAdapter } from './shadowFirestoreSync';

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

// ---------------------------------------------------------------------------
// Store condiviso fra istanze + fallback fail-open sul ledger locale
// ---------------------------------------------------------------------------

/**
 * Contatori del degrado: quante volte lo store condiviso e' stato usato o non
 * disponibile. Vivono in memoria di processo e servono a capire, dai log e dai
 * test, se il tetto condiviso sta davvero decidendo o se si sta ricadendo sul
 * file locale.
 */
export interface AiLlmBudgetSharedStats {
  granted: number;
  denied: number;
  fallback: number;
  lastFallbackAtMs: number | null;
}

const sharedStats: AiLlmBudgetSharedStats = {
  granted: 0,
  denied: 0,
  fallback: 0,
  lastFallbackAtMs: null,
};

let lastFallbackWarnAtMs: number | null = null;
const FALLBACK_WARN_INTERVAL_MS = 60_000;

export function aiLlmBudgetSharedStats(): AiLlmBudgetSharedStats {
  return { ...sharedStats };
}

export function resetAiLlmBudgetSharedStatsForTest(): void {
  sharedStats.granted = 0;
  sharedStats.denied = 0;
  sharedStats.fallback = 0;
  sharedStats.lastFallbackAtMs = null;
  lastFallbackWarnAtMs = null;
}

/** Runtime iniettabile: env, orologio, adapter e registro locale (test e replay). */
export interface AiLlmBudgetRuntimeOptions {
  env?: Record<string, string | undefined>;
  now?: () => number;
  /** `undefined` = risolvi dall'adapter shadow; `null` = nessuno store condiviso. */
  adapter?: AiLlmBudgetSharedAdapter | null;
  localLedger?: AiLlmBudgetLedger;
  maxCallsPerRequest?: number;
  maxCallsPerUser?: number;
  userWindowMs?: number;
}

/**
 * Interruttore di emergenza: acceso di default. Si spegne solo con `0` o
 * `false` (spazi e maiuscole ignorati), come gli altri flag del progetto.
 */
export function isSharedLlmBudgetEnabled(
  env: Record<string, string | undefined> | undefined
): boolean {
  const raw = env?.[AI_LLM_BUDGET_SHARED_FLAG];
  if (raw === undefined) return true;
  const normalized = raw.trim().toLowerCase();
  return normalized !== '0' && normalized !== 'false';
}

/** Adapter dello store condiviso: quello shadow, se sa fare transazioni. */
export function resolveSharedLlmBudgetAdapter(
  options: AiLlmBudgetRuntimeOptions = {}
): AiLlmBudgetSharedAdapter | null {
  if (options.adapter !== undefined) return options.adapter;
  const adapter = getShadowFirestoreAdapter();
  if (!adapter || typeof adapter.runTransaction !== 'function') return null;
  return adapter as unknown as AiLlmBudgetSharedAdapter;
}

function noteFallback(nowMs: number): void {
  sharedStats.fallback += 1;
  sharedStats.lastFallbackAtMs = nowMs;
  if (lastFallbackWarnAtMs === null || nowMs - lastFallbackWarnAtMs >= FALLBACK_WARN_INTERVAL_MS) {
    lastFallbackWarnAtMs = nowMs;
    console.warn(
      `[Budget LLM] store condiviso non disponibile: uso il ledger locale (fallback totali: ${sharedStats.fallback}).`
    );
  }
}

/**
 * Budget di una richiesta con due fonti: lo store condiviso (autorevole quando
 * disponibile) e il ledger locale persistente (fallback fail-open).
 *
 * `tryReserve()` e' la via autorevole ed e' quella usata dai punti di chiamata
 * LLM; `tryConsume()` resta il consumo locale sincrono, utile solo al fallback e
 * ai percorsi che non hanno un uid. Il tetto per richiesta e' applicato qui,
 * prima di toccare qualsiasi store.
 */
export function createSharedAwareRequestBudget(
  local: AiLlmRequestBudget,
  uid: string | null,
  options: AiLlmBudgetRuntimeOptions = {}
): AiLlmRequestBudget {
  const now = options.now ?? (() => Date.now());
  const maxPerRequest = positive(options.maxCallsPerRequest, AI_LLM_MAX_CALLS_PER_REQUEST);
  const maxPerUser = positive(options.maxCallsPerUser, AI_LLM_MAX_CALLS_PER_USER);
  const windowMs = positive(options.userWindowMs, AI_LLM_USER_WINDOW_MS);
  const sharedEnabled = isSharedLlmBudgetEnabled(options.env ?? process.env);
  const adapter = sharedEnabled ? resolveSharedLlmBudgetAdapter(options) : null;
  let used = 0;

  const denyRequest = (): AiLlmBudgetDecision => ({
    ok: false,
    scope: 'request',
    limit: maxPerRequest,
  });

  const consumeLocal = (): AiLlmBudgetDecision => {
    if (used >= maxPerRequest) return denyRequest();
    const decision = local.tryConsume();
    if (decision.ok) used += 1;
    return decision;
  };

  return {
    uid,
    used: () => used,
    peek: (): AiLlmBudgetDecision => (used >= maxPerRequest ? denyRequest() : local.peek()),
    tryConsume: consumeLocal,
    tryReserve: async (): Promise<AiLlmBudgetDecision> => {
      if (used >= maxPerRequest) return denyRequest();
      // Percorsi automatici (uid null) e installazioni senza Firestore: il
      // ledger locale resta l'unica fonte, senza contare un degrado.
      if (uid === null || adapter === null) return consumeLocal();

      const nowMs = now();
      const decision = await reserveSharedLlmBudget(adapter, uid, {
        nowMs,
        maxCallsPerUser: maxPerUser,
        windowMs,
      });

      if (decision === null) {
        // Fail-open dichiarato: lo store non risponde, si consuma il locale.
        noteFallback(nowMs);
        return consumeLocal();
      }
      if (!decision.ok) {
        sharedStats.denied += 1;
        return decision;
      }

      sharedStats.granted += 1;
      used += 1;
      // Specchio locale, best-effort: mantiene caldo il fallback senza poter
      // negare un permesso gia' concesso dallo store condiviso.
      local.tryConsume();
      return { ok: true };
    },
  };
}

/**
 * Apre il budget di una richiesta: store condiviso quando disponibile, ledger
 * locale persistente come fallback fail-open.
 */
export function openPersistentAiLlmRequest(
  uid: string | null,
  options: AiLlmBudgetRuntimeOptions = {}
): AiLlmRequestBudget {
  const ledger = options.localLedger ?? processAiLlmBudgetLedger();
  // Lo stesso tetto per utente vale sul registro locale e sullo store
  // condiviso: senza questo, un tetto stretto (il giro notizie) si applicherebbe
  // solo quando Firestore risponde, e in ripiego locale non limiterebbe nulla.
  const local = ledger.openRequest(
    uid,
    typeof options.maxCallsPerUser === 'number' ? { maxCallsPerUser: options.maxCallsPerUser } : {}
  );
  return createSharedAwareRequestBudget(local, uid, options);
}
