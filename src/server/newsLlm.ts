/**
 * La chiamata al modello per classificare le notizie.
 *
 * Sta in un modulo suo per due motivi: il classificatore (`newsClassifier.ts`)
 * non deve sapere quale provider esiste, e qui non c'è nessuno schema di
 * risposta da far rispettare al modello — basta un JSON con i campi attesi, che
 * il classificatore valida comunque riga per riga.
 *
 * Se manca la chiave OpenRouter la funzione non esiste: il giro resta con la
 * sola etichetta deterministica, che è sempre disponibile.
 */

import {
  classifyNewsItems,
  createMemoryClassifierCache,
  type ClassifierCachePort,
  type ClassifierItem,
} from './newsClassifier';
import { AI_LLM_ENDPOINT_MAX_TOKENS, type AiLlmRequestBudget } from './aiLlmBudget';
import type { AiNewsVerdict } from '../utils/newsSentiment';

export const NEWS_LLM_ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';
export const NEWS_LLM_MODEL_DEFAULT = 'google/gemma-4-26b-a4b-it:free';
export const NEWS_LLM_TIMEOUT_MS = 20_000;
/**
 * Tetto di chiamate al modello dentro un giro notizie. Con blocchi da 10
 * articoli, 4 chiamate coprono i 40 articoli del giro (`NEWS_CLASSIFIER_MAX_ITEMS`):
 * oltre, le notizie restano con l'etichetta deterministica e le classifica il
 * giro dopo. Configurabile con `NEWS_LLM_MAX_CALLS_PER_RUN`.
 */
export const NEWS_LLM_MAX_CALLS_PER_RUN = 4;
export const NEWS_LLM_MAX_CALLS_ENV = 'NEWS_LLM_MAX_CALLS_PER_RUN';

/** Limite del giro: env positivo, altrimenti il default dichiarato. */
export function newsLlmMaxCallsPerRun(
  env: Record<string, string | undefined> = process.env
): number {
  const raw = Number(env[NEWS_LLM_MAX_CALLS_ENV]);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : NEWS_LLM_MAX_CALLS_PER_RUN;
}

export interface NewsLlmOptions {
  apiKey?: string;
  model?: string;
  fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
  timeoutMs?: number;
}

export function isNewsLlmAvailable(env: Record<string, string | undefined> = process.env): boolean {
  return (env.OPENROUTER_API_KEY ?? '').trim().length > 0;
}

/**
 * Una chiamata di completamento. Restituisce il testo della risposta, o `null`
 * se non c'è una risposta utilizzabile: nessuna eccezione verso il chiamante.
 */
export async function callNewsLlm(
  system: string,
  user: string,
  options: NewsLlmOptions = {}
): Promise<string | null> {
  const apiKey = (options.apiKey ?? process.env.OPENROUTER_API_KEY ?? '').trim();
  if (apiKey.length === 0) return null;
  const fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
  const model = (options.model ?? process.env.OPENROUTER_PRIMARY_MODEL ?? '').trim() || NEWS_LLM_MODEL_DEFAULT;
  try {
    const response = await fetchImpl(NEWS_LLM_ENDPOINT, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'HTTP-Referer': 'https://intraday-radar.local',
        'X-Title': 'Intraday Radar - news classifier',
      },
      body: JSON.stringify({
        model,
        temperature: 0,
        max_tokens: AI_LLM_ENDPOINT_MAX_TOKENS['ai-news-classifier'],
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
      }),
      signal: AbortSignal.timeout(options.timeoutMs ?? NEWS_LLM_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const json: any = await response.json();
    const content = json?.choices?.[0]?.message?.content;
    return typeof content === 'string' ? content : null;
  } catch {
    return null;
  }
}

export interface CreateNewsClassificationOptions extends NewsLlmOptions {
  cache?: ClassifierCachePort;
  /** Tetto di articoli per giro. */
  maxItems?: number;
  /**
   * Budget delle chiamate LLM (locale + condiviso, come gli altri endpoint AI).
   * Si apre una volta per giro: la singola chiamata prenota una unità, quindi
   * il job non può bruciare quota oltre i tetti dichiarati.
   */
  openBudget?: () => AiLlmRequestBudget;
  /** Tetto di chiamate in questo giro; default `NEWS_LLM_MAX_CALLS_PER_RUN`. */
  maxCallsPerRun?: number;
}

/**
 * Fabbrica la funzione che il giro notizie usa come `classify`. Restituisce
 * `null` quando non c'è chiave: il chiamante passa `undefined` e nessuno
 * consuma quota.
 */
export function createNewsClassification(
  options: CreateNewsClassificationOptions = {}
): ((items: readonly ClassifierItem[]) => Promise<Map<string, AiNewsVerdict>>) | null {
  const apiKey = (options.apiKey ?? process.env.OPENROUTER_API_KEY ?? '').trim();
  if (apiKey.length === 0) return null;
  const cache = options.cache ?? createMemoryClassifierCache();
  const maxCallsPerRun = Math.max(1, options.maxCallsPerRun ?? newsLlmMaxCallsPerRun());
  return async (items) => {
    // Un budget per giro: si esaurisce come gli altri endpoint e non si porta
    // dietro la quota di un giro precedente.
    const budget = options.openBudget ? options.openBudget() : null;
    let calls = 0;
    const canSpend = () => {
      if (calls >= maxCallsPerRun) return false;
      if (budget && !budget.peek().ok) return false;
      return true;
    };
    const result = await classifyNewsItems(items, {
      canSpend,
      callLlm: async (system, user) => {
        if (calls >= maxCallsPerRun) return null;
        if (budget) {
          const decision = await budget.tryReserve();
          if (!decision.ok) return null;
        }
        calls += 1;
        return callNewsLlm(system, user, { ...options, apiKey });
      },
      cache,
      ...(options.maxItems ? { maxItems: options.maxItems } : {}),
    });
    return result.verdicts;
  };
}
