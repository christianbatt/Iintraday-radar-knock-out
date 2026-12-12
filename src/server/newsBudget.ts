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

import { AI_LLM_USER_WINDOW_MS, type AiLlmBudgetDecision, type AiLlmRequestBudget } from './aiLlmBudget';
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
  /**
   * Cache della quota oraria, la stessa della diagnostica. Serve solo a due
   * cose sicure: saltare una prenotazione quando la quota nota è già chiusa e
   * tenere aggiornata la copia in cache dopo un consumo. Non decide mai un
   * permesso: la prenotazione resta la transazione autorevole.
   */
  usage?: CachedNewsHourlyUsageReader;
}

/**
 * Apre il budget di un giro: stessa finestra oraria per ogni giro e per ogni
 * istanza, perché l'uid è fisso. `maxCallsPerRequest` resta quello condiviso
 * di `aiLlmBudget`; il tetto per giro lo applica `newsLlm`.
 */
export function openNewsJobBudget(options: NewsJobBudgetOptions = {}): AiLlmRequestBudget {
  const { openRequest = openPersistentAiLlmRequest, usage, ...runtime } = options;
  const limit = newsLlmMaxCallsPerHour(runtime.env);
  const budget = openRequest(NEWS_JOB_BUDGET_UID, {
    ...runtime,
    maxCallsPerUser: limit,
  });
  return usage ? withHourlyUsageCache(budget, usage, limit) : budget;
}

/**
 * Budget del job che consulta la cache della quota prima di spendere.
 *
 * Perché solo la cache e non una lettura: una prenotazione deve vedere il
 * contatore vero, altrimenti due giri potrebbero prendere lo stesso posto. La
 * cache serve quando il contatore è già noto — dopo una diagnostica o dopo un
 * consumo di questa istanza — e dice che non resta niente: in quel caso il
 * giro non apre transazioni inutili che Firestore rifiuterebbe.
 */
function withHourlyUsageCache(
  budget: AiLlmRequestBudget,
  usage: CachedNewsHourlyUsageReader,
  limit: number
): AiLlmRequestBudget {
  const quotaClosed = (): boolean => {
    const cached = usage.peek();
    return cached !== null && cached.remaining <= 0;
  };
  const denied: AiLlmBudgetDecision = { ok: false, scope: 'user', limit };

  return {
    uid: budget.uid,
    used: () => budget.used(),
    peek: () => (quotaClosed() ? denied : budget.peek()),
    tryConsume: () => {
      if (quotaClosed()) return denied;
      const decision = budget.tryConsume();
      if (decision.ok) usage.noteConsumed();
      return decision;
    },
    tryReserve: async () => {
      if (quotaClosed()) return denied;
      const decision = await budget.tryReserve();
      if (decision.ok) usage.noteConsumed();
      return decision;
    },
  };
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
 * Per quanto la diagnostica riusa l'ultima lettura, in millisecondi. Lo script
 * `diagnose_news_feed.sh` e un pannello che fa polling leggono spesso: senza
 * cache ogni lettura è una transazione Firestore, e il tetto di letture si
 * consuma per guardare un numero che cambia al massimo una volta per giro.
 * Configurabile con `NEWS_STATUS_CACHE_MS`; `0` spegne la cache.
 */
export const NEWS_STATUS_CACHE_MS = 5_000;
export const NEWS_STATUS_CACHE_MS_ENV = 'NEWS_STATUS_CACHE_MS';

/** TTL: env non negativo, altrimenti il default dichiarato. */
export function newsStatusCacheMs(
  env: Record<string, string | undefined> = process.env
): number {
  const raw = Number(env[NEWS_STATUS_CACHE_MS_ENV]);
  return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : NEWS_STATUS_CACHE_MS;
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

export interface CachedNewsHourlyUsageReader {
  /** Lettura dalla cache se ancora fresca, altrimenti una lettura nuova. */
  read: () => Promise<NewsJobHourlyUsage>;
  /**
   * Come `read`, ma senza toccare lo store: `null` se la cache è vuota o
   * scaduta. È il pre-controllo del job, che non deve mai leggere per decidere.
   */
  peek: () => NewsJobHourlyUsage | null;
  /** Segna una chiamata consumata nella copia in cache, se c'è. */
  noteConsumed: () => void;
  /** Butta la cache: la prossima lettura riparte dallo store. */
  clear: () => void;
}

/**
 * Avvolge la lettura in una cache corta. Anche le letture concorrenti nella
 * stessa finestra condividono la stessa promise: dieci richieste in un secondo
 * fanno una transazione, non dieci. Un errore non resta in cache.
 */
export function createCachedNewsHourlyUsageReader(
  options: NewsJobBudgetOptions = {},
  cache: {
    cacheMs?: number;
    now?: () => number;
    read?: () => Promise<NewsJobHourlyUsage>;
  } = {}
): CachedNewsHourlyUsageReader {
  const now = cache.now ?? options.now ?? (() => Date.now());
  const cacheMs = cache.cacheMs ?? newsStatusCacheMs(options.env);
  const read = cache.read ?? (() => readNewsJobHourlyUsage(options));
  let entry: { atMs: number; value: Promise<NewsJobHourlyUsage>; snapshot: NewsJobHourlyUsage | null } | null =
    null;

  const fresh = (): NewsJobHourlyUsage | null => {
    if (!entry) return null;
    if (now() - entry.atMs >= cacheMs) return null;
    return entry.snapshot;
  };

  return {
    read: () => {
      const atMs = now();
      if (entry && atMs - entry.atMs < cacheMs) return entry.value;
      const value = read();
      entry = { atMs, value, snapshot: null };
      value.then(
        (hourly) => {
          if (entry?.value === value) entry.snapshot = hourly;
        },
        () => {
          if (entry?.value === value) entry = null;
        }
      );
      return value;
    },
    peek: fresh,
    noteConsumed: () => {
      const current = fresh();
      if (!entry || !current) return;
      // Solo in su: la cache può sottostimare i consumi delle altre istanze, ma
      // non deve mai dire che resta una chiamata quando questa istanza l'ha
      // appena spesa.
      const next: NewsJobHourlyUsage = {
        ...current,
        used: current.used + 1,
        remaining: Math.max(0, current.remaining - 1),
      };
      entry.snapshot = next;
      entry.value = Promise.resolve(next);
    },
    clear: () => {
      entry = null;
    },
  };
}
