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
import type { AiNewsVerdict } from '../utils/newsSentiment';

export const NEWS_LLM_ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';
export const NEWS_LLM_MODEL_DEFAULT = 'google/gemma-4-26b-a4b-it:free';
export const NEWS_LLM_TIMEOUT_MS = 20_000;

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
        max_tokens: 900,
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
  return async (items) => {
    const result = await classifyNewsItems(items, {
      callLlm: (system, user) => callNewsLlm(system, user, { ...options, apiKey }),
      cache,
      ...(options.maxItems ? { maxItems: options.maxItems } : {}),
    });
    return result.verdicts;
  };
}
