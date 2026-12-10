/**
 * BUDGET ORARIO DEL GIRO NOTIZIE (2026-12-09).
 *
 * Il giro ha due limiti, non uno. Il tetto per giro (in `newsLlm`, default 4
 * chiamate) ferma un giro patologico; la finestra di un'ora ferma la
 * ripetizione: lanciare `POST /api/news/refresh` a mano dieci volte non deve
 * bruciare quota.
 *
 * Perché un uid sintetico e non `null`: con `null` il budget usa solo il ledger
 * locale, quindi ogni istanza ha la propria finestra e il tetto si moltiplica
 * per il numero di istanze. Con un uid stabile, `reserveSharedLlmBudget` scrive
 * la finestra in un documento Firestore transazionale (l'uid diventa un hash
 * nel path) e il ledger locale resta il ripiego fail-open quando Firestore non
 * risponde.
 */

import { AI_LLM_USER_WINDOW_MS, type AiLlmRequestBudget } from './aiLlmBudget';
import { readSharedLlmBudgetCalls } from './aiLlmBudgetShared';
import {
  isSharedLlmBudgetEnabled,
  openPersistentAiLlmRequest,
  processAiLlmBudgetLedger,
  resolveSharedLlmBudgetAdapter,
  type AiLlmBudgetRuntimeOptions,
} from './aiLlmBudgetStore';

/**
 * Chiave della finestra: non è un utente, è il job. Stabile di proposito: cambiarla
 * azzera il conteggio.
 */
export const NEWS_JOB_BUDGET_UID = 'news-refresh-job';

/**
 * Tetto di chiamate al modello in un'ora, condiviso fra i giri e le istanze.
 * Con blocchi da 10 articoli vale tre giri completi (12 / 4) all'ora: il primo
 * giro dopo una pausa classifica fino a 40 articoli, i giri normali ne
 * consumano zero o uno. Configurabile con `NEWS_LLM_MAX_CALLS_PER_HOUR`.
 */
export const NEWS_LLM_MAX_CALLS_PER_HOUR = 12;
export const NEWS_LLM_MAX_CALLS_PER_HOUR_ENV = 'NEWS_LLM_MAX_CALLS_PER_HOUR';

/** Limite orario: env positivo, altrimenti il default dichiarato. */
export function newsLlmMaxCallsPerHour(
  env: Record<string, string | undefined> = process.env
): number {
  const raw = Number(env[NEWS_LLM_MAX_CALLS_PER_HOUR_ENV]);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : NEWS_LLM_MAX_CALLS_PER_HOUR;
}

export interface NewsJobBudgetOptions extends AiLlmBudgetRuntimeOptions {
  /** Iniettabile nei test; default `openPersistentAiLlmRequest`. */
  openRequest?: typeof openPersistentAiLlmRequest;
}

/**
 * Apre il budget di un giro: stessa finestra oraria per ogni giro e per ogni
 * istanza, perché l'uid è fisso. `maxCallsPerRequest` resta quello condiviso
 * di `aiLlmBudget`; il tetto per giro lo applica `newsLlm`.
 */
export function openNewsJobBudget(options: NewsJobBudgetOptions = {}): AiLlmRequestBudget {
  const { openRequest = openPersistentAiLlmRequest, ...runtime } = options;
  return openRequest(NEWS_JOB_BUDGET_UID, {
    ...runtime,
    maxCallsPerUser: newsLlmMaxCallsPerHour(runtime.env),
  });
}

/**
 * Quota oraria consumata dal job, per la diagnostica. `source` dice da dove
 * arriva il conteggio: `shared` è il documento Firestore (tutte le istanze),
 * `local` è il registro di questa istanza, quindi un numero parziale.
 */
export interface NewsJobHourlyUsage {
  used: number;
  limit: number;
  remaining: number;
  windowMs: number;
  /** Quando la chiamata più vecchia esce dalla finestra; `null` se non ce ne sono. */
  resetsAtMs: number | null;
  source: 'shared' | 'local';
}

/** Conteggio puro: stessa finestra scorrevole e stesso taglio del budget. */
export function summarizeNewsHourlyUsage(
  calls: readonly unknown[],
  input: { nowMs: number; limit: number; windowMs: number; source: 'shared' | 'local' }
): NewsJobHourlyUsage {
  const cutoff = input.nowMs - input.windowMs;
  const kept = calls
    .filter((ts): ts is number => typeof ts === 'number' && Number.isFinite(ts))
    .filter((ts) => ts > cutoff && ts <= input.nowMs)
    .sort((a, b) => a - b);
  return {
    used: kept.length,
    limit: input.limit,
    remaining: Math.max(0, input.limit - kept.length),
    windowMs: input.windowMs,
    resetsAtMs: kept.length > 0 ? kept[0] + input.windowMs : null,
    source: input.source,
  };
}

/**
 * Legge la quota oraria del job senza consumarla e senza chiamare il modello.
 * Prima lo store condiviso; se non risponde, il registro locale, dichiarato
 * come parziale.
 */
export async function readNewsJobHourlyUsage(
  options: NewsJobBudgetOptions = {}
): Promise<NewsJobHourlyUsage> {
  const now = options.now ?? (() => Date.now());
  const nowMs = now();
  const limit = newsLlmMaxCallsPerHour(options.env);
  const windowMs =
    typeof options.userWindowMs === 'number' && Number.isFinite(options.userWindowMs) && options.userWindowMs > 0
      ? Math.floor(options.userWindowMs)
      : AI_LLM_USER_WINDOW_MS;

  if (isSharedLlmBudgetEnabled(options.env)) {
    const adapter = resolveSharedLlmBudgetAdapter(options);
    if (adapter) {
      const calls = await readSharedLlmBudgetCalls(adapter, NEWS_JOB_BUDGET_UID, {
        nowMs,
        windowMs,
        maxCallsPerUser: limit,
      });
      if (calls !== null) return summarizeNewsHourlyUsage(calls, { nowMs, limit, windowMs, source: 'shared' });
    }
  }

  const ledger = options.localLedger ?? processAiLlmBudgetLedger();
  const local = ledger.snapshot()[NEWS_JOB_BUDGET_UID] ?? [];
  return summarizeNewsHourlyUsage(local, { nowMs, limit, windowMs, source: 'local' });
}
