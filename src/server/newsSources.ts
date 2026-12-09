/**
 * Le fonti delle notizie, una per canale, tutte gratuite e senza chiave.
 *
 * Sei canali, scelti per quello che sanno fare e non per il nome:
 * - `emarket` (eMarket Storage / SDIR): comunicati price sensitive ufficiali,
 *   la fonte che il mercato tratta come fatto;
 * - `teleborsa`: flash news italiane, la più rapida sui singoli titoli;
 * - `google-it` e `google-en`: ricerca per nome azienda, copre ANSA, Sole 24
 *   Ore, Reuters via Google;
 * - `yahoo`: feed dedicato al simbolo, utile come secondo canale;
 * - `ansa`: economia, contesto macro.
 *
 * Ogni errore di una fonte resta dentro la fonte: il giro prosegue con le
 * altre e il risultato dice quale ha fallito. Nessuna funzione qui interpreta
 * il contenuto: si limita a leggere titolo, sommario, fonte, link e data.
 *
 * Il testo delle notizie è esterno e non fidato: prima di entrare nel prompt
 * passa da `assessNewsIntegrity` in `newsFeed.ts`.
 */

export type NewsSourceKind = 'official' | 'wire' | 'aggregator';

export interface NewsSource {
  id: string;
  label: string;
  kind: NewsSourceKind;
  /** URL da leggere per questo ticker; `null` se la fonte non vale per lui. */
  buildUrl: (input: { ticker: string; name: string }) => string | null;
}

export interface RawNewsItem {
  sourceId: string;
  sourceKind: NewsSourceKind;
  title: string;
  summary: string;
  source: string;
  url: string;
  publishedAt: string;
}

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const GOOGLE_NEWS_MAX_ITEMS = 20;
const YAHOO_MAX_ITEMS = 20;

/** Simbolo senza suffisso di mercato, per le query di ricerca. */
export function newsQuerySymbol(ticker: string): string {
  return ticker.trim().toUpperCase().split('.')[0] ?? ticker;
}

/** Nome usato nelle query: il nome azienda se c'è, altrimenti il simbolo. */
export function newsQueryName(ticker: string, name: string): string {
  const clean = (name ?? '').trim();
  if (clean.length === 0) return newsQuerySymbol(ticker);
  return clean.replace(/[.,()/]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function googleNewsUrl(query: string, locale: 'IT' | 'EN'): string {
  const encoded = encodeURIComponent(query);
  return locale === 'IT'
    ? `https://news.google.com/rss/search?q=${encoded}&hl=it&gl=IT&ceid=IT:it`
    : `https://news.google.com/rss/search?q=${encoded}&hl=en-US&gl=US&ceid=US:en`;
}

export const NEWS_SOURCES: readonly NewsSource[] = [
  {
    id: 'emarket',
    label: 'eMarket SDIR',
    kind: 'official',
    buildUrl: () => 'https://www.emarketstorage.it/it/rss.xml',
  },
  {
    id: 'teleborsa',
    label: 'Teleborsa',
    kind: 'wire',
    buildUrl: () => 'https://www.teleborsa.it/feed/rss',
  },
  {
    id: 'google-it',
    label: 'Google News IT',
    kind: 'aggregator',
    buildUrl: ({ ticker, name }) =>
      googleNewsUrl(`${newsQueryName(ticker, name)} ${newsQuerySymbol(ticker)} azioni when:1d`, 'IT'),
  },
  {
    id: 'yahoo',
    label: 'Yahoo Finance',
    kind: 'aggregator',
    buildUrl: ({ ticker }) =>
      `https://feeds.finance.yahoo.com/rss/2.0/headline?s=${encodeURIComponent(ticker.trim().toUpperCase())}&region=IT&lang=it-IT`,
  },
  {
    id: 'google-en',
    label: 'Google News EN',
    kind: 'aggregator',
    buildUrl: ({ ticker, name }) =>
      googleNewsUrl(`${newsQueryName(ticker, name)} ${newsQuerySymbol(ticker)} stock when:1d`, 'EN'),
  },
  {
    id: 'ansa',
    label: 'ANSA Economia',
    kind: 'wire',
    buildUrl: () => 'https://www.ansa.it/sito/notizie/economia/economia_rss.xml',
  },
];

function decodeEntities(raw: string): string {
  return raw
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;[\s\S]*?&gt;/g, '')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .trim();
}

function stripTags(raw: string): string {
  // Prima si esce dal CDATA, poi si tolgono i tag: al contrario `<![CDATA[…]]>`
  // verrebbe letto come un tag e il titolo sparirebbe.
  const withoutCdata = raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
  return decodeEntities(withoutCdata.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

export interface ParsedRssItem {
  title: string;
  summary: string;
  source: string;
  url: string;
  publishedAt: string;
  publishedAtMs: number;
}

/**
 * Legge un feed RSS 2.0. Un articolo senza titolo o senza data leggibile viene
 * scartato: senza data non si può dire se è fresco, e fingere che lo sia
 * sarebbe peggio che perderlo.
 */
export function parseRssFeed(xml: string, fallbackSource: string, maxItems = 20): ParsedRssItem[] {
  const items: ParsedRssItem[] = [];
  if (typeof xml !== 'string' || xml.length === 0) return items;
  const itemRegex = /<item>([\s\S]*?)<\/item>/g;
  let match: RegExpExecArray | null;
  while ((match = itemRegex.exec(xml)) !== null && items.length < maxItems) {
    const block = match[1];
    const titleM = block.match(/<title>([\s\S]*?)<\/title>/);
    const linkM = block.match(/<link>([\s\S]*?)<\/link>/);
    const sourceM = block.match(/<source[^>]*>([\s\S]*?)<\/source>/);
    const pubDateM = block.match(/<pubDate>([\s\S]*?)<\/pubDate>/);
    const descM = block.match(/<description>([\s\S]*?)<\/description>/);
    if (!titleM || !pubDateM) continue;
    const publishedAtMs = Date.parse(decodeEntities(pubDateM[1]));
    if (!Number.isFinite(publishedAtMs)) continue;
    const title = stripTags(titleM[1]);
    if (title.length === 0) continue;
    items.push({
      title,
      summary: stripTags(descM ? descM[1] : '').slice(0, 300),
      source: sourceM ? stripTags(sourceM[1]) || fallbackSource : fallbackSource,
      url: linkM ? decodeEntities(linkM[1]) : '',
      publishedAt: new Date(publishedAtMs).toISOString(),
      publishedAtMs,
    });
  }
  return items;
}

export type NewsFetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface CollectTickerNewsInput {
  ticker: string;
  name: string;
  nowMs: number;
  /** Soglia oltre la quale l'articolo è buttato: risparmia filtro e archivio. */
  maxAgeHours?: number;
}

export interface CollectTickerNewsDeps {
  fetchImpl: NewsFetch;
  sources?: readonly NewsSource[];
  timeoutMs?: number;
  maxItemsPerSource?: number;
}

export interface CollectTickerNewsResult {
  items: RawNewsItem[];
  /** Fonti che hanno risposto, anche con zero articoli. */
  answered: string[];
  /** Fonte -> messaggio d'errore: il giro continua con le altre. */
  errors: Array<{ sourceId: string; error: string }>;
}

const DEFAULT_TIMEOUT_MS = 8_000;

/**
 * Legge tutte le fonti per un ticker, in sequenza (poche richieste, meglio
 * non aprire sei connessioni insieme a ogni tick) e best-effort.
 */
export async function collectTickerNews(
  input: CollectTickerNewsInput,
  deps: CollectTickerNewsDeps
): Promise<CollectTickerNewsResult> {
  const sources = deps.sources ?? NEWS_SOURCES;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxItems = Math.max(1, deps.maxItemsPerSource ?? GOOGLE_NEWS_MAX_ITEMS);
  const maxAgeHours = Math.max(1, input.maxAgeHours ?? 72);
  const cutoffMs = input.nowMs - maxAgeHours * 3_600_000;
  const items: RawNewsItem[] = [];
  const answered: string[] = [];
  const errors: Array<{ sourceId: string; error: string }> = [];

  for (const source of sources) {
    const url = source.buildUrl({ ticker: input.ticker, name: input.name });
    if (!url) continue;
    try {
      const response = await deps.fetchImpl(url, {
        headers: { 'User-Agent': USER_AGENT, Accept: 'application/rss+xml, application/xml, text/xml, */*' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) {
        errors.push({ sourceId: source.id, error: `HTTP ${response.status}` });
        continue;
      }
      const xml = await response.text();
      const parsed = parseRssFeed(xml, source.label, source.id === 'yahoo' ? YAHOO_MAX_ITEMS : maxItems);
      answered.push(source.id);
      for (const entry of parsed) {
        // Un articolo di ieri non serve a nessuno: si scarta qui, prima di
        // occupare spazio nell'archivio.
        if (entry.publishedAtMs < cutoffMs) continue;
        if (entry.publishedAtMs > input.nowMs + 30 * 60_000) continue;
        items.push({
          sourceId: source.id,
          sourceKind: source.kind,
          title: entry.title,
          summary: entry.summary,
          source: entry.source,
          url: entry.url,
          publishedAt: entry.publishedAt,
        });
      }
    } catch (err) {
      errors.push({
        sourceId: source.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { items, answered, errors };
}
