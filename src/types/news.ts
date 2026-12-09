/** Tipi del feed notizie lato client: rispecchiano la risposta di `/api/news/feed`. */

export type NewsSentimentLabel = 'bullish' | 'bearish' | 'neutral';
export type NewsConfirmationState = 'confirmed' | 'single_source' | 'rumor';
export type NewsFreshnessBand = 'flash' | 'fresh' | 'today' | 'recent' | 'stale';

export interface NewsFeedItem {
  id: string;
  ticker: string;
  title: string;
  summary: string;
  source: string;
  url: string;
  publishedAt: string;
  publishedAtMs: number;
  label: NewsSentimentLabel;
  strength: 1 | 2 | 3;
  reason: string;
  impactScore: number;
  confirmation: NewsConfirmationState;
  sources: string[];
  firstSeenAtMs: number;
  classifiedBy: 'deterministic' | 'ai';
  ageMs: number;
  ageMinutes: number;
  band: NewsFreshnessBand;
}

export interface TickerNewsView {
  ticker: string;
  items: NewsFeedItem[];
  counts: { bullish: number; bearish: number; neutral: number };
  confirmationCounts: { confirmed: number; single_source: number; rumor: number };
  freshestAgeMs: number | null;
  lastNewsAtMs: number | null;
}

export interface NewsFeed {
  generatedAtMs: number;
  tickers: TickerNewsView[];
}

/** Quello che la riga della tabella mostra: direzione della notizia più forte. */
export interface NewsChip {
  label: NewsSentimentLabel;
  count: number;
  freshestAgeMinutes: number | null;
  confirmed: boolean;
}
