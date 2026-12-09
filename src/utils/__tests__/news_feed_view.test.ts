/**
 * Vista del feed nella UI: età leggibile e chip della riga.
 *
 * Il chip deve mostrare la notizia che pesa di più **entro 24 ore**: una
 * notizia di tre giorni fa non colora la riga, perché non è più un
 * catalizzatore.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { formatNewsAge, newsChips } from '../../components/NewsFeedSection';
import type { NewsFeed, NewsFeedItem } from '../../types/news';

const NOW = Date.parse('2026-12-09T10:00:00.000Z');

const item = (over: Partial<NewsFeedItem> = {}): NewsFeedItem => ({
  id: 'x',
  ticker: 'ISP.MI',
  title: 'Intesa Sanpaolo: upgrade a buy',
  summary: '',
  source: 'Reuters',
  url: 'https://example.com/x',
  publishedAt: new Date(NOW - 5 * 60_000).toISOString(),
  publishedAtMs: NOW - 5 * 60_000,
  label: 'bullish',
  strength: 3,
  reason: 'segnali: upgrade',
  impactScore: 15,
  confirmation: 'confirmed',
  sources: ['Reuters'],
  firstSeenAtMs: NOW - 5 * 60_000,
  classifiedBy: 'deterministic',
  ageMs: 5 * 60_000,
  ageMinutes: 5,
  band: 'flash',
  ...over,
});

const feed = (items: NewsFeedItem[]): NewsFeed => ({
  generatedAtMs: NOW,
  tickers: [
    {
      ticker: 'ISP.MI',
      items,
      counts: { bullish: 0, bearish: 0, neutral: 0 },
      confirmationCounts: { confirmed: 0, single_source: 0, rumor: 0 },
      freshestAgeMs: items[0]?.ageMs ?? null,
      lastNewsAtMs: items[0]?.publishedAtMs ?? null,
    },
  ],
});

describe('feed notizie — età leggibile', () => {
  it('dice adesso, minuti, ore e giorni', () => {
    assert.equal(formatNewsAge(0), 'adesso');
    assert.equal(formatNewsAge(7), '7 min fa');
    assert.equal(formatNewsAge(150), '2h fa');
    assert.equal(formatNewsAge(3 * 24 * 60), '3g fa');
    assert.equal(formatNewsAge(null), 'età non dichiarata');
  });
});

describe('feed notizie — chip della riga', () => {
  it('prende la notizia con il valore più alto entro 24h e ne conta il numero', () => {
    const chips = newsChips(
      feed([
        item({ id: 'a', label: 'bullish', impactScore: 9, ageMinutes: 20 }),
        item({ id: 'b', label: 'bearish', impactScore: 12, confirmation: 'single_source', ageMinutes: 90 }),
      ])
    );
    assert.equal(chips['ISP.MI'].label, 'bearish');
    assert.equal(chips['ISP.MI'].count, 2);
    assert.equal(chips['ISP.MI'].confirmed, false);
    assert.equal(chips['ISP.MI'].freshestAgeMinutes, 20);
  });

  it('una notizia vecchia non colora la riga', () => {
    const chips = newsChips(
      feed([
        item({
          id: 'old',
          ageMs: 30 * 60 * 60_000,
          ageMinutes: 30 * 60,
          publishedAtMs: NOW - 30 * 60 * 60_000,
        }),
      ])
    );
    assert.deepEqual(chips, {});
  });

  it('con feed nullo non inventa chip', () => {
    assert.deepEqual(newsChips(null), {});
  });
});
