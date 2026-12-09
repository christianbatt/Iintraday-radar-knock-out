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

import type { AiLlmRequestBudget } from './aiLlmBudget';
import {
  openPersistentAiLlmRequest,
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
