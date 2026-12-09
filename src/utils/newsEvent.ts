/**
 * Eventi di notizie: dagli articoli all'evento, con la conferma dichiarata.
 *
 * Il feed non deve mostrare tre titoli dello stesso fatto come tre notizie, né
 * dare lo stesso peso a un comunicato SDIR e a una indiscrezione ripresa da un
 * solo sito. Qui si raggruppa, si dice quale fonte ha pubblicato per prima, e
 * si decide lo stato di conferma **guardando solo le fonti**: `confirmed` se
 * due fonti indipendenti (o una fonte ufficiale, o un'agenzia primaria) hanno
 * lo stesso evento, `rumor` se il testo è al condizionale, `single_source`
 * altrimenti. Nessuna funzione qui chiama la rete e nessuna inventa un fatto.
 *
 * Sono funzioni pure: stesso input, stesso output.
 */

import { isPrimaryFinancialWire, type FilterableNewsItem } from './newsFilter';

export type NewsSentimentLabel = 'bullish' | 'bearish' | 'neutral';
export type NewsConfirmationState = 'confirmed' | 'single_source' | 'rumor';
export type NewsFreshnessBand = 'flash' | 'fresh' | 'today' | 'recent' | 'stale';

/** Entro 15 minuti una notizia è una flash: la finestra più stretta. */
export const NEWS_FLASH_MAX_MINUTES = 15;
/** Entro 2 ore è fresca; oltre le 24 ore resta solo contesto. */
export const NEWS_FRESH_MAX_HOURS = 2;
export const NEWS_EVENT_MAX_AGE_HOURS = 72;
/** Due articoli dello stesso evento non distano più di 90 minuti. */
export const NEWS_CLUSTER_WINDOW_MS = 90 * 60_000;
/** Somiglianza minima dei titoli (Jaccard sui token) per essere lo stesso evento. */
export const NEWS_CLUSTER_MIN_SIMILARITY = 0.5;
/** Fonti tenute per evento: oltre, l'elenco non aggiunge informazione. */
export const NEWS_EVENT_MAX_SOURCES = 5;

/** Fonti ufficiali: un comunicato regolamentato non è mai un'opinione. */
const OFFICIAL_SOURCE_PATTERNS: readonly RegExp[] = [
  /emarket/i,
  /\bsdir\b/i,
  /1\s*info/i,
  /consob/i,
  /\bsec\.gov\b/i,
  /edgar/i,
  /borsa\s*italiana/i,
  /comunicato\s+(?:stampa|societario|price\s*sensitive)/i,
];

/**
 * Testo al condizionale o attribuito a fonti non nominate: è un'indiscrezione,
 * non un fatto. Il caso tipico è "secondo fonti vicine alla trattativa".
 */
const RUMOR_PATTERNS: readonly RegExp[] = [
  /\bsecondo\s+fonti\b/i,
  /\bsi\s+dice\b/i,
  /\b(?:sarebbe|sarebbero|starebbe|starebbero)\b/i,
  /\bindiscrezion[ei]\b/i,
  /\brumor(?:e|s)?\b/i,
  /\ballo\s+studio\b/i,
  /\bnon\s+confermat[oaie]\b/i,
  /\b(?:reportedly|sources\s+say|in\s+talks|near\s+deal|speculat\w*)\b/i,
  /\bwould\s+(?:be|buy|sell|merge)\b/i,
];

const TITLE_STOPWORDS = new Set([
  'il',
  'lo',
  'la',
  'i',
  'gli',
  'le',
  'di',
  'del',
  'della',
  'dei',
  'degli',
  'delle',
  'a',
  'al',
  'alla',
  'da',
  'dal',
  'dalla',
  'in',
  'nel',
  'nella',
  'con',
  'su',
  'per',
  'tra',
  'fra',
  'e',
  'ed',
  'che',
  'non',
  'un',
  'una',
  'uno',
  'the',
  'a',
  'an',
  'of',
  'to',
  'and',
  'in',
  'on',
  'for',
  'with',
  'at',
  'by',
  'is',
  'are',
]);

/** Vero se la fonte è un canale ufficiale (comunicato regolamentato o filing). */
export function isOfficialNewsSource(source: string | null | undefined): boolean {
  if (!source || typeof source !== 'string') return false;
  return OFFICIAL_SOURCE_PATTERNS.some((pattern) => pattern.test(source));
}

/** Vero se titolo o sommario sono al condizionale o attribuiti a fonti anonime. */
export function hasRumorLanguage(item: FilterableNewsItem | null | undefined): boolean {
  if (!item) return false;
  const haystack = `${item.title ?? ''} ${item.summary ?? ''}`;
  return RUMOR_PATTERNS.some((pattern) => pattern.test(haystack));
}

/**
 * Banda di freschezza a partire dall'età in millisecondi. I bordi sono
 * inclusivi e un'età negativa (orologio del feed avanti) vale zero.
 */
export function newsFreshnessBand(ageMs: number): NewsFreshnessBand {
  if (!Number.isFinite(ageMs)) return 'stale';
  const minutes = Math.max(0, ageMs) / 60_000;
  if (minutes <= NEWS_FLASH_MAX_MINUTES) return 'flash';
  if (minutes <= NEWS_FRESH_MAX_HOURS * 60) return 'fresh';
  if (minutes <= 24 * 60) return 'today';
  if (minutes <= NEWS_EVENT_MAX_AGE_HOURS * 60) return 'recent';
  return 'stale';
}

/**
 * URL canonica per il confronto: senza frammento, senza parametri di traccia e
 * senza barra finale. Non riscrive il link mostrato all'utente, serve solo a
 * riconoscere lo stesso articolo due volte.
 */
export function canonicalNewsUrl(url: string | null | undefined): string | null {
  if (typeof url !== 'string') return null;
  const trimmed = url.trim();
  if (trimmed.length === 0) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    const keep: string[] = [];
    parsed.searchParams.forEach((value, key) => {
      if (/^(utm_|gclid$|fbclid$|mc_cid$|mc_eid$)/i.test(key)) return;
      keep.push(`${encodeURIComponent(key)}=${encodeURIComponent(value)}`);
    });
    keep.sort();
    const host = parsed.hostname.toLowerCase();
    const pathname = parsed.pathname.replace(/\/+$/, '');
    return `${host}${pathname}${keep.length > 0 ? `?${keep.join('&')}` : ''}`;
  } catch {
    return null;
  }
}

/** Token del titolo, minuscoli e senza parole vuote: base della somiglianza. */
export function newsTitleTokens(title: string | null | undefined): Set<string> {
  const tokens = new Set<string>();
  if (typeof title !== 'string') return tokens;
  for (const raw of title.toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (raw.length < 3) continue;
    if (TITLE_STOPWORDS.has(raw)) continue;
    tokens.add(raw);
  }
  return tokens;
}

/** Somiglianza di Jaccard fra due titoli: 0 nessun token in comune, 1 identici. */
export function newsTitleSimilarity(a: string | null | undefined, b: string | null | undefined): number {
  const left = newsTitleTokens(a);
  const right = newsTitleTokens(b);
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  for (const token of left) {
    if (right.has(token)) shared += 1;
  }
  return shared / (left.size + right.size - shared);
}

export interface NewsConfirmationInput {
  sources: readonly (string | undefined | null)[];
  /** Vero se almeno un articolo dell'evento è al condizionale. */
  rumorLanguage?: boolean;
  /** Vero se almeno una fonte è ufficiale (`isOfficialNewsSource`). */
  hasOfficialSource?: boolean;
  /** Vero se almeno una fonte è un'agenzia primaria (`isPrimaryFinancialWire`). */
  hasPrimaryWire?: boolean;
}

/**
 * Stato di conferma di un evento. L'ordine conta: un testo al condizionale
 * resta `rumor` anche se tre siti lo copiano; un comunicato ufficiale o
 * un'agenzia primaria vale da solo come conferma; due fonti distinte
 * confermano.
 */
export function newsConfirmationState(input: NewsConfirmationInput): NewsConfirmationState {
  const sources = (input.sources ?? [])
    .filter((source): source is string => typeof source === 'string')
    .map((source) => source.trim().toLowerCase())
    .filter((source) => source.length > 0);
  const distinct = new Set(sources);
  if (input.rumorLanguage === true) return 'rumor';
  if (input.hasOfficialSource === true || input.hasPrimaryWire === true) return 'confirmed';
  if (distinct.size >= 2) return 'confirmed';
  return 'single_source';
}

export interface NewsCluster<T extends FilterableNewsItem> {
  ticker: string;
  /** Articolo più recente dell'evento. */
  lead: T;
  /** Tutti gli articoli dell'evento, dal più recente al più vecchio. */
  items: T[];
  publishedAtMs: number;
  /** Nomi di fonte distinti, nell'ordine in cui compaiono. */
  sources: string[];
  confirmation: NewsConfirmationState;
}

export interface ClusterNewsOptions {
  ticker: string;
  /** Orologio del giro: decide solo le età, non le soglie di freschezza. */
  nowMs: number;
  windowMs?: number;
  minSimilarity?: number;
  maxSources?: number;
}

function publishedMs(item: FilterableNewsItem): number {
  if (typeof item.publishedAt !== 'string') return Number.NaN;
  return Date.parse(item.publishedAt);
}

/**
 * Raggruppa gli articoli dello stesso evento, per un solo ticker. Un articolo
 * senza data leggibile viene scartato: senza timestamp non è notizia, è testo.
 */
export function clusterNewsItems<T extends FilterableNewsItem>(
  items: readonly T[] | null | undefined,
  options: ClusterNewsOptions
): NewsCluster<T>[] {
  const windowMs = options.windowMs ?? NEWS_CLUSTER_WINDOW_MS;
  const minSimilarity = options.minSimilarity ?? NEWS_CLUSTER_MIN_SIMILARITY;
  const maxSources = Math.max(1, options.maxSources ?? NEWS_EVENT_MAX_SOURCES);

  const dated: Array<{ item: T; publishedAtMs: number; canonicalUrl: string | null }> = [];
  for (const item of items ?? []) {
    if (!item || typeof item.title !== 'string' || item.title.trim().length === 0) continue;
    const publishedAtMs = publishedMs(item);
    if (!Number.isFinite(publishedAtMs)) continue;
    dated.push({ item, publishedAtMs, canonicalUrl: canonicalNewsUrl(item.url) });
  }
  dated.sort((a, b) => b.publishedAtMs - a.publishedAtMs);

  const clusters: Array<{
    items: Array<{ item: T; publishedAtMs: number; canonicalUrl: string | null }>;
  }> = [];

  for (const entry of dated) {
    let target = clusters.find((cluster) => {
      const lead = cluster.items[0];
      if (!lead) return false;
      if (Math.abs(lead.publishedAtMs - entry.publishedAtMs) > windowMs) return false;
      if (cluster.items.length >= maxSources) return false;
      if (entry.canonicalUrl && cluster.items.some((other) => other.canonicalUrl === entry.canonicalUrl)) {
        return true;
      }
      return (
        newsTitleSimilarity(lead.item.title, entry.item.title) >= minSimilarity
      );
    });
    if (!target) {
      target = { items: [] };
      clusters.push(target);
    }
    target.items.push(entry);
  }

  const ticker = options.ticker.trim();
  const result: NewsCluster<T>[] = [];
  for (const cluster of clusters) {
    const ordered = [...cluster.items].sort((a, b) => b.publishedAtMs - a.publishedAtMs);
    const lead = ordered[0];
    if (!lead) continue;
    const sources: string[] = [];
    const seen = new Set<string>();
    for (const entry of ordered) {
      const source = typeof entry.item.source === 'string' ? entry.item.source.trim() : '';
      if (source.length === 0) continue;
      const key = source.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      sources.push(source);
    }
    if (sources.length === 0) sources.push('fonte non dichiarata');
    const confirmation = newsConfirmationState({
      sources,
      rumorLanguage: ordered.some((entry) => hasRumorLanguage(entry.item)),
      hasOfficialSource: sources.some((source) => isOfficialNewsSource(source)),
      hasPrimaryWire: sources.some((source) => isPrimaryFinancialWire(source)),
    });
    result.push({
      ticker,
      lead: lead.item,
      items: ordered.map((entry) => entry.item),
      publishedAtMs: lead.publishedAtMs,
      sources,
      confirmation,
    });
  }
  result.sort((a, b) => b.publishedAtMs - a.publishedAtMs);
  return result;
}
