/**
 * Il feed notizie: un giro che scarica, raggruppa, classifica e archivia, e le
 * due rotte che lo servono all'app.
 *
 * Perché un giro e non una chiamata per clic: una notizia deve esserci **poco
 * dopo** essere uscita, anche se nessuno ha aperto il modal del catalizzatore.
 * Lo scheduler esterno chiama `POST /api/news/refresh` ogni pochi minuti; la
 * UI legge `GET /api/news/feed` che serve solo l'archivio, senza toccare la
 * rete.
 *
 * Regole:
 * - flag `NEWS_INGEST=1`, spento di default: a flag spento la rotta di refresh
 *   non esiste (404) e nessuna fonte viene letta. La lettura del feed resta.
 * - un solo giro alla volta: la chiamata concorrente riceve 409.
 * - ogni fonte è isolata: un errore non ferma le altre e finisce nel risultato.
 * - una notizia senza data, fuori finestra o fuori ticker non entra.
 * - nessun articolo viene creato o riassunto da noi: titolo, sommario e link
 *   sono quelli della fonte.
 */

import fs from 'node:fs';
import path from 'node:path';
import { assessNewsIntegrity } from '../utils/newsIntegrity';
import { filterRelevantFreshNews, NEWS_MAX_AGE_HOURS } from '../utils/newsFilter';
import { clusterNewsItems, newsFreshnessBand, type NewsFreshnessBand } from '../utils/newsEvent';
import {
  classifyNewsSentiment,
  newsImpactScore,
  resolveNewsSentiment,
  type AiNewsVerdict,
} from '../utils/newsSentiment';
import {
  collectTickerNews,
  type NewsFetch,
  type NewsSource,
  type RawNewsItem,
} from './newsSources';
import { classificationKey, type ClassifierItem } from './newsClassifier';
import {
  mergeNewsIntoStore,
  newsItemKey,
  type NewsStorePort,
  type StoredNewsItem,
} from './newsStore';
import { newsStatusCacheMs, type NewsJobHourlyUsage } from './newsBudget';

export const NEWS_INGEST_ENV = 'NEWS_INGEST';
export const NEWS_FEED_PATH = '/api/news/feed';
export const NEWS_REFRESH_PATH = '/api/news/refresh';
/** Diagnostica in sola lettura: quota oraria del job, nessuna chiamata al modello. */
export const NEWS_STATUS_PATH = '/api/news/status';
export const NEWS_HEARTBEAT_PATH = 'artifacts/news/heartbeat.json';
/** Cadenza attesa dallo scheduler: la solita, con due giri di tolleranza. */
export const NEWS_INGEST_CADENCE_MS = 5 * 60_000;
export const NEWS_FEED_MAX_ITEMS = 40;
/**
 * Oltre questo silenzio il giro è da considerare fermo: tre cadenze saltate.
 * Serve alla diagnostica per dire subito se il servizio ha smesso di girare.
 */
export const NEWS_LAST_RUN_STALE_MS = NEWS_INGEST_CADENCE_MS * 3;

/**
 * Ultimo giro visto dal servizio, non da un file locale. `store` è l'archivio
 * condiviso: `updatedAtMs` di ogni scheda è l'istante dell'ultimo merge, quindi
 * il massimo è l'ultimo giro che ha scritto qualcosa, visibile a tutte le
 * istanze. `heartbeat` è il ripiego sul file dell'istanza quando l'archivio non
 * risponde o è vuoto.
 */
export interface NewsLastRun {
  atMs: number | null;
  ageMs: number | null;
  staleMs: number;
  source: 'store' | 'heartbeat' | 'none';
}

export async function resolveNewsLastRun(input: {
  store: NewsStorePort;
  rootDir: string;
  nowMs: number;
  staleMs?: number;
}): Promise<NewsLastRun> {
  const staleMs = Math.max(1, input.staleMs ?? NEWS_LAST_RUN_STALE_MS);
  let atMs: number | null = null;
  let source: NewsLastRun['source'] = 'none';
  try {
    for (const doc of await input.store.loadAll()) {
      if (!Number.isFinite(doc.updatedAtMs) || doc.updatedAtMs <= 0) continue;
      if (atMs === null || doc.updatedAtMs > atMs) {
        atMs = doc.updatedAtMs;
        source = 'store';
      }
    }
  } catch {
    // Archivio non disponibile: si prova il file dell'istanza.
  }
  if (atMs === null) {
    const beat = readNewsHeartbeat(input.rootDir);
    if (beat) {
      atMs = beat.runAtMs;
      source = 'heartbeat';
    }
  }
  return {
    atMs,
    ageMs: atMs === null ? null : Math.max(0, input.nowMs - atMs),
    staleMs,
    source,
  };
}

export function isNewsIngestEnabled(
  env: Record<string, string | undefined> | undefined = process.env
): boolean {
  return (env?.[NEWS_INGEST_ENV] ?? '').trim() === '1';
}

export interface NewsTarget {
  ticker: string;
  name: string;
  market?: 'EU' | 'US';
}

export interface NewsIngestResult {
  status: 'ok' | 'failed';
  runAtMs: number;
  tickers: number;
  /** Articoli grezzi arrivati dalle fonti. */
  fetched: number;
  /** Articoli nuovi entrati in archivio. */
  newItems: number;
  /** Eventi nuovi con conferma da fonte ufficiale, agenzia o due fonti. */
  confirmed: number;
  /** Articoli nuovi classificati dall'AI. */
  classified: number;
  persisted: number;
  failed: number;
  errors: string[];
  error: string | null;
  /** Età dell'heartbeat precedente, `null` se non c'era. */
  heartbeatAgeMs: number | null;
  /** Notizia più recente in archivio al termine del giro. */
  lastNewsAtMs: number | null;
  /** Chiamate al modello fatte in questo giro. */
  llmCalls: number;
}

export interface NewsIngestDeps {
  nowMs: number;
  rootDir: string;
  targets: readonly NewsTarget[];
  store: NewsStorePort;
  fetchImpl?: NewsFetch;
  sources?: readonly NewsSource[];
  /** Classificazione AI; se manca, resta il livello deterministico. */
  classify?: (items: readonly ClassifierItem[]) => Promise<Map<string, AiNewsVerdict>>;
  maxItemsPerTicker?: number;
  writeHeartbeatFile?: boolean;
}

function heartbeatPath(rootDir: string): string {
  return path.join(rootDir, NEWS_HEARTBEAT_PATH);
}

export function readNewsHeartbeat(rootDir: string): { runAtMs: number; status: string } | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(heartbeatPath(rootDir), 'utf8'));
    const record = parsed as { runAtMs?: unknown; status?: unknown };
    if (typeof record.runAtMs !== 'number' || !Number.isFinite(record.runAtMs)) return null;
    return { runAtMs: record.runAtMs, status: String(record.status ?? '') };
  } catch {
    return null;
  }
}

function writeHeartbeat(rootDir: string, result: NewsIngestResult): void {
  try {
    const target = heartbeatPath(rootDir);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmp = `${target}.tmp`;
    fs.writeFileSync(
      tmp,
      `${JSON.stringify(
        {
          version: 1,
          runAtMs: result.runAtMs,
          runAt: new Date(result.runAtMs).toISOString(),
          status: result.status,
          tickers: result.tickers,
          fetched: result.fetched,
          newItems: result.newItems,
          confirmed: result.confirmed,
          classified: result.classified,
          persisted: result.persisted,
          failed: result.failed,
          llmCalls: result.llmCalls,
          errors: result.errors.slice(0, 20),
          error: result.error,
          heartbeatAgeMs: result.heartbeatAgeMs,
          lastNewsAtMs: result.lastNewsAtMs,
        },
        null,
        2
      )}\n`,
      'utf8'
    );
    fs.renameSync(tmp, target);
  } catch {
    // L'heartbeat è diagnostica: se non si scrive, il giro resta valido.
  }
}

/**
 * Un giro completo. Non lancia: ogni problema finisce in `errors` e, se non è
 * stato raccolto nulla, `status` diventa `failed`.
 */
export async function runNewsIngest(deps: NewsIngestDeps): Promise<NewsIngestResult> {
  const result: NewsIngestResult = {
    status: 'ok',
    runAtMs: deps.nowMs,
    tickers: 0,
    fetched: 0,
    newItems: 0,
    confirmed: 0,
    classified: 0,
    persisted: 0,
    failed: 0,
    errors: [],
    error: null,
    heartbeatAgeMs: null,
    lastNewsAtMs: null,
    llmCalls: 0,
  };
  const previous = readNewsHeartbeat(deps.rootDir);
  if (previous) result.heartbeatAgeMs = Math.max(0, deps.nowMs - previous.runAtMs);

  const fetchImpl: NewsFetch = deps.fetchImpl ?? ((url, init) => fetch(url, init));
  const maxItems = Math.max(1, deps.maxItemsPerTicker ?? NEWS_FEED_MAX_ITEMS);
  let lastNewsAtMs: number | null = null;

  for (const target of deps.targets) {
    result.tickers += 1;
    try {
      const existing = await deps.store.load(target.ticker);
      const collected = await collectTickerNews(
        { ticker: target.ticker, name: target.name, nowMs: deps.nowMs },
        { fetchImpl, ...(deps.sources ? { sources: deps.sources } : {}) }
      );
      result.fetched += collected.items.length;
      for (const failure of collected.errors) {
        result.errors.push(`${target.ticker}/${failure.sourceId}: ${failure.error}`);
      }

      // Pertinenza e igiene prima di tutto: un articolo che non parla del
      // ticker o che chiede punti al modello non deve entrare.
      // Articolo per articolo: il filtro comune deduplica per titolo, e due
      // testate con lo stesso titolo sono proprio la prova che l'evento è
      // confermato. Qui conta la pertinenza, non l'unicità del titolo.
      const relevant = (collected.items as RawNewsItem[]).filter(
        (item) =>
          filterRelevantFreshNews([item], target.ticker, target.name, deps.nowMs, NEWS_MAX_AGE_HOURS)
            .fresh.length === 1
      );
      const clean = assessNewsIntegrity(relevant).clean;
      const clusters = clusterNewsItems(clean, { ticker: target.ticker, nowMs: deps.nowMs });

      const known = new Set((existing?.items ?? []).map((item) => newsItemKey(item)));
      const candidates: Array<{
        item: StoredNewsItem;
        classifierItem: ClassifierItem | null;
        deterministic: ReturnType<typeof classifyNewsSentiment>;
        confirmation: (typeof clusters)[number]['confirmation'];
        publishedAtMs: number;
      }> = [];

      for (const cluster of clusters) {
        const key = newsItemKey(cluster.lead);
        if (known.has(key)) continue;
        const deterministic = classifyNewsSentiment(cluster.lead);
        const ageMs = Math.max(0, deps.nowMs - cluster.publishedAtMs);
        candidates.push({
          item: {
            id: key,
            ticker: target.ticker,
            title: cluster.lead.title,
            summary: cluster.lead.summary ?? '',
            source: cluster.lead.source ?? cluster.sources[0] ?? 'fonte non dichiarata',
            url: cluster.lead.url ?? '',
            publishedAt: cluster.lead.publishedAt ?? new Date(cluster.publishedAtMs).toISOString(),
            publishedAtMs: cluster.publishedAtMs,
            label: deterministic.label,
            strength: deterministic.strength,
            reason: deterministic.reason,
            impactScore: newsImpactScore({
              label: deterministic.label,
              strength: deterministic.strength,
              ageMs,
              confirmation: cluster.confirmation,
            }),
            confirmation: cluster.confirmation,
            sources: cluster.sources,
            firstSeenAtMs: deps.nowMs,
            classifiedBy: 'deterministic',
          },
          classifierItem: {
            key: classificationKey({
              ticker: target.ticker,
              title: cluster.lead.title,
              publishedAt: cluster.lead.publishedAt ?? '',
            }),
            ticker: target.ticker,
            title: cluster.lead.title,
            summary: (cluster.lead.summary ?? '').slice(0, 400),
            publishedAt: cluster.lead.publishedAt ?? '',
          },
          deterministic,
          confirmation: cluster.confirmation,
          publishedAtMs: cluster.publishedAtMs,
        });
      }

      // Solo le notizie fresche meritano una chiamata: un articolo di due
      // giorni fa non è un catalizzatore, e la sua etichetta resta deterministica.
      const toClassify = candidates.filter(
        (candidate) => deps.nowMs - candidate.publishedAtMs <= 24 * 3_600_000
      );
      if (deps.classify && toClassify.length > 0) {
        try {
          const verdicts = await deps.classify(toClassify.map((candidate) => candidate.classifierItem!));
          result.llmCalls += 1;
          for (const candidate of toClassify) {
            const verdict = verdicts.get(candidate.classifierItem!.key);
            if (!verdict) continue;
            const resolved = resolveNewsSentiment(candidate.deterministic, verdict);
            if (resolved.origin !== 'ai') continue;
            candidate.item.label = resolved.label;
            candidate.item.strength = resolved.strength;
            candidate.item.reason = resolved.reason;
            candidate.item.classifiedBy = 'ai';
            candidate.item.impactScore = newsImpactScore({
              label: resolved.label,
              strength: resolved.strength,
              ageMs: Math.max(0, deps.nowMs - candidate.publishedAtMs),
              confirmation: candidate.confirmation,
            });
            result.classified += 1;
          }
        } catch (err) {
          result.errors.push(
            `${target.ticker}/ai-classifier: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      }

      // Scrittura atomica: il merge avviene dentro l'archivio (transazione su
      // Firestore), non su una lista letta prima e riscritta dopo. Due istanze
      // che raccolgono lo stesso ticker non si cancellano le notizie.
      const merged = await mergeNewsIntoStore(
        deps.store,
        target.ticker,
        candidates.map((candidate) => candidate.item),
        { nowMs: deps.nowMs, maxItems }
      );
      result.newItems += merged.added;
      result.confirmed += candidates.filter((candidate) => candidate.confirmation === 'confirmed').length;
      result.persisted += 1;

      const freshest = merged.items.reduce(
        (max, item) => (item.publishedAtMs > max ? item.publishedAtMs : max),
        0
      );
      if (freshest > 0) lastNewsAtMs = Math.max(lastNewsAtMs ?? 0, freshest);
    } catch (err) {
      result.failed += 1;
      result.errors.push(
        `${target.ticker}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  if (result.failed > 0 && result.persisted === 0) {
    result.status = 'failed';
    result.error = result.errors[0] ?? 'nessun ticker aggiornato';
  }
  result.lastNewsAtMs = lastNewsAtMs;
  if (deps.writeHeartbeatFile !== false) writeHeartbeat(deps.rootDir, result);
  return result;
}

export interface NewsFeedItemView extends StoredNewsItem {
  ageMs: number;
  ageMinutes: number;
  band: NewsFreshnessBand;
}

export interface TickerNewsView {
  ticker: string;
  items: NewsFeedItemView[];
  counts: { bullish: number; bearish: number; neutral: number };
  confirmationCounts: { confirmed: number; single_source: number; rumor: number };
  freshestAgeMs: number | null;
  lastNewsAtMs: number | null;
}

export interface NewsFeed {
  generatedAtMs: number;
  tickers: TickerNewsView[];
}

export interface BuildNewsFeedInput {
  store: NewsStorePort;
  nowMs: number;
  /** Se presente, solo questi ticker (ordine conservato). */
  tickers?: readonly string[];
  maxItems?: number;
}

/** Vista del feed: solo archivio, nessuna rete, nessuna deduzione. */
export async function buildNewsFeed(input: BuildNewsFeedInput): Promise<NewsFeed> {
  const maxItems = Math.max(1, input.maxItems ?? NEWS_FEED_MAX_ITEMS);
  const docs = await input.store.loadAll();
  const byTicker = new Map(docs.map((doc) => [doc.ticker, doc]));
  const wanted =
    input.tickers && input.tickers.length > 0 ? input.tickers.map((t) => t.trim()) : docs.map((d) => d.ticker);

  const views: TickerNewsView[] = [];
  for (const ticker of wanted) {
    if (!ticker) continue;
    const doc = byTicker.get(ticker);
    const items = (doc?.items ?? [])
      .slice()
      .sort((a, b) => b.publishedAtMs - a.publishedAtMs)
      .slice(0, maxItems)
      .map((item) => {
        const ageMs = Math.max(0, input.nowMs - item.publishedAtMs);
        return {
          ...item,
          ageMs,
          ageMinutes: Math.round(ageMs / 60_000),
          band: newsFreshnessBand(ageMs),
        };
      });
    const counts = { bullish: 0, bearish: 0, neutral: 0 };
    const confirmationCounts = { confirmed: 0, single_source: 0, rumor: 0 };
    for (const item of items) {
      counts[item.label] += 1;
      confirmationCounts[item.confirmation] += 1;
    }
    const freshestAgeMs = items.length > 0 ? Math.min(...items.map((item) => item.ageMs)) : null;
    views.push({
      ticker,
      items,
      counts,
      confirmationCounts,
      freshestAgeMs,
      lastNewsAtMs: items.length > 0 ? items[0].publishedAtMs : null,
    });
  }
  return { generatedAtMs: input.nowMs, tickers: views };
}

interface MinimalRequest {
  query?: Record<string, unknown>;
}

interface MinimalResponse {
  status: (code: number) => { json: (body: unknown) => void };
  json: (body: unknown) => void;
}

type Middleware = (...args: any[]) => void;

export interface NewsRouteOptions {
  rootDir: string;
  env?: Record<string, string | undefined>;
  store: NewsStorePort;
  /** Ticker da aggiornare nel giro di refresh. */
  targets: () => readonly NewsTarget[];
  authorize?: Middleware;
  now?: () => number;
  fetchImpl?: NewsFetch;
  sources?: readonly NewsSource[];
  classify?: (items: readonly ClassifierItem[]) => Promise<Map<string, AiNewsVerdict>>;
  /** Quota oraria del job: sola lettura, iniettabile per i test. */
  hourlyUsage?: () => Promise<NewsJobHourlyUsage>;
}

/**
 * Registra le rotte. La lettura del feed esiste sempre; il refresh solo con
 * `NEWS_INGEST=1`, così a flag spento nessuno legge le fonti.
 */
export function registerNewsRoutes(
  app: { get: (routePath: string, ...handlers: Middleware[]) => void; post: (routePath: string, ...handlers: Middleware[]) => void },
  options: NewsRouteOptions
): { enabled: boolean } {
  const now = options.now ?? (() => Date.now());

  // L'ora dell'ultimo giro viene dall'archivio: senza cache, un polling ogni
  // pochi secondi leggerebbe tutte le schede ogni volta. Qui resta in cache per
  // la stessa finestra della quota (`NEWS_STATUS_CACHE_MS`, 0 la spegne); l'età
  // viene invece ricalcolata a ogni risposta, così non invecchia con la cache.
  const lastRunCacheMs = newsStatusCacheMs(options.env ?? process.env);
  let lastRunCache:
    | { computedAtMs: number; base: Omit<NewsLastRun, 'ageMs'> }
    | null = null;
  const loadLastRun = async (nowMs: number): Promise<NewsLastRun> => {
    const withAge = (base: Omit<NewsLastRun, 'ageMs'>): NewsLastRun => ({
      ...base,
      ageMs: base.atMs === null ? null : Math.max(0, nowMs - base.atMs),
    });
    if (lastRunCache && nowMs - lastRunCache.computedAtMs < lastRunCacheMs) {
      return withAge(lastRunCache.base);
    }
    const fresh = await resolveNewsLastRun({
      store: options.store,
      rootDir: options.rootDir,
      nowMs,
    });
    const { ageMs: _ageMs, ...base } = fresh;
    lastRunCache = { computedAtMs: nowMs, base };
    return fresh;
  };

  app.get(NEWS_FEED_PATH, (req: MinimalRequest, res: MinimalResponse) => {
    const raw = typeof req.query?.tickers === 'string' ? req.query.tickers : '';
    const tickers = raw
      .split(',')
      .map((ticker) => ticker.trim())
      .filter((ticker) => ticker.length > 0);
    void buildNewsFeed({
      store: options.store,
      nowMs: now(),
      ...(tickers.length > 0 ? { tickers } : {}),
    })
      .then((feed) => res.json(feed))
      .catch((err: unknown) =>
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) })
      );
  });

  // Diagnostica: la diagnostica servita dall'app deve poter leggere la quota
  // vera (store condiviso), che il file locale non conosce.
  app.get(NEWS_STATUS_PATH, (_req: MinimalRequest, res: MinimalResponse) => {
    const generatedAtMs = now();
    const base = {
      generatedAtMs,
      ingestEnabled: isNewsIngestEnabled(options.env),
    };
    void (async () => {
      // L'ora dell'ultimo giro viene dall'archivio condiviso: un file locale
      // direbbe solo se ha girato questa istanza. La lettura resta in cache per
      // pochi secondi, come la quota.
      const lastRun = await loadLastRun(generatedAtMs).catch(() => null);
      let hourly: NewsJobHourlyUsage | null = null;
      let error: string | null = null;
      if (options.hourlyUsage) {
        try {
          hourly = await options.hourlyUsage();
        } catch (err) {
          error = err instanceof Error ? err.message : String(err);
        }
      }
      res.json({ ...base, lastRun, hourly, ...(error ? { error } : {}) });
    })();
  });

  if (!isNewsIngestEnabled(options.env)) return { enabled: false };

  let inFlight = false;
  app.post(
    NEWS_REFRESH_PATH,
    ...(options.authorize ? [options.authorize] : []),
    (_req: MinimalRequest, res: MinimalResponse) => {
      if (inFlight) {
        res.status(409).json({ status: 'busy', message: 'Giro notizie già in corso' });
        return;
      }
      inFlight = true;
      const runAt = now();
      void runNewsIngest({
        nowMs: runAt,
        rootDir: options.rootDir,
        targets: options.targets(),
        store: options.store,
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        ...(options.sources ? { sources: options.sources } : {}),
        ...(options.classify ? { classify: options.classify } : {}),
      })
        .then((result) => res.status(result.status === 'failed' ? 500 : 200).json(result))
        .catch((err: unknown) =>
          res.status(500).json({ status: 'failed', error: err instanceof Error ? err.message : String(err) })
        )
        .finally(() => {
          inFlight = false;
        });
    }
  );
  return { enabled: true };
}
