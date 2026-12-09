import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, Clock3, ExternalLink, Newspaper, RefreshCw } from 'lucide-react';
import { fetchNewsFeed } from '../services/api';
import type { NewsChip, NewsFeed, NewsFeedItem, TickerNewsView } from '../types/news';

/**
 * La sezione notizie: per ogni titolo della watchlist, gli eventi del feed con
 * direzione (bullish/bearish/neutrale), conferma e freschezza.
 *
 * Non chiama le fonti: legge l'archivio che il giro server aggiorna ogni pochi
 * minuti. Quindi la sezione non costa nulla e non può inventare una notizia —
 * se l'archivio è vuoto lo dice.
 */

export interface NewsTickerRef {
  ticker: string;
  name?: string;
}

const POLL_INTERVAL_MS = 60_000;

export function formatNewsAge(minutes: number | null | undefined): string {
  if (minutes === null || !Number.isFinite(minutes)) return 'età non dichiarata';
  const value = Math.max(0, Math.round(minutes as number));
  if (value < 1) return 'adesso';
  if (value < 60) return `${value} min fa`;
  const hours = Math.floor(value / 60);
  if (hours < 24) return `${hours}h fa`;
  const days = Math.floor(hours / 24);
  return `${days}g fa`;
}

const LABEL_STYLE: Record<NewsFeedItem['label'], { className: string; text: string }> = {
  bullish: { className: 'bg-emerald-950/60 text-emerald-300 border-emerald-800/60', text: 'BULLISH' },
  bearish: { className: 'bg-rose-950/60 text-rose-300 border-rose-800/60', text: 'BEARISH' },
  neutral: { className: 'bg-slate-900 text-slate-400 border-slate-700', text: 'NEUTRALE' },
};

const CONFIRMATION_STYLE: Record<NewsFeedItem['confirmation'], { text: string; className: string }> = {
  confirmed: { text: 'confermata', className: 'text-emerald-400' },
  single_source: { text: 'fonte unica', className: 'text-amber-400' },
  rumor: { text: 'indiscrezione', className: 'text-rose-400' },
};

/**
 * Direzione da mostrare accanto alla riga: la notizia con il valore più alto
 * entro 24 ore. Oltre le 24 ore non è più un catalizzatore, quindi non
 * colora la riga.
 */
export function newsChips(feed: NewsFeed | null): Record<string, NewsChip> {
  const chips: Record<string, NewsChip> = {};
  for (const view of feed?.tickers ?? []) {
    const fresh = view.items.filter((item) => item.ageMs <= 24 * 3_600_000);
    if (fresh.length === 0) continue;
    const best = fresh.reduce((top, item) => (item.impactScore > top.impactScore ? item : top), fresh[0]);
    chips[view.ticker] = {
      label: best.label,
      count: fresh.length,
      freshestAgeMinutes: fresh.reduce(
        (min, item) => (item.ageMinutes < min ? item.ageMinutes : min),
        Number.POSITIVE_INFINITY
      ),
      confirmed: best.confirmation === 'confirmed',
    };
  }
  return chips;
}

export function useNewsFeed(tickers: readonly NewsTickerRef[]): {
  feed: NewsFeed | null;
  error: string | null;
  loading: boolean;
  refresh: () => void;
} {
  const [feed, setFeed] = useState<NewsFeed | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const symbols = useMemo(() => tickers.map((entry) => entry.ticker).filter(Boolean), [tickers]);
  const key = symbols.join(',');
  const mountedRef = useRef(true);

  const load = useCallback(async () => {
    if (symbols.length === 0) {
      if (mountedRef.current) setFeed({ generatedAtMs: Date.now(), tickers: [] });
      return;
    }
    if (mountedRef.current) setLoading(true);
    const next = await fetchNewsFeed(symbols);
    if (!mountedRef.current) return;
    setLoading(false);
    if (next === null) {
      setError('Feed notizie non raggiungibile');
      return;
    }
    setError(null);
    setFeed(next);
    // `key` cambia quando cambia la lista: nessun avviso di dipendenza mancante.
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    mountedRef.current = true;
    void load();
    const timer = window.setInterval(() => void load(), POLL_INTERVAL_MS);
    return () => {
      mountedRef.current = false;
      window.clearInterval(timer);
    };
  }, [load]);

  return { feed, error, loading, refresh: () => void load() };
}

interface NewsFeedSectionProps {
  tickers: readonly NewsTickerRef[];
  feed?: NewsFeed | null;
  error?: string | null;
  loading?: boolean;
  onRefresh?: () => void;
}

const TickerCard: React.FC<{ view: TickerNewsView; name?: string }> = ({ view, name }) => {
  const [showAll, setShowAll] = useState(false);
  const items = showAll ? view.items : view.items.slice(0, 5);
  return (
    <div className="bg-slate-950/80 border border-slate-800 rounded-xl p-3">
      <div className="flex items-center justify-between gap-2 mb-2">
        <div className="flex items-baseline gap-2 min-w-0">
          <span className="font-bold text-white text-sm">{view.ticker}</span>
          {name ? <span className="text-[11px] text-slate-500 truncate">{name}</span> : null}
        </div>
        <div className="flex items-center gap-2 text-[10px] font-mono shrink-0">
          <span className="text-emerald-400">{view.counts.bullish}↑</span>
          <span className="text-rose-400">{view.counts.bearish}↓</span>
          <span className="text-slate-500">{view.counts.neutral}=</span>
          <span className="text-slate-600">|</span>
          <span className="text-emerald-500">{view.confirmationCounts.confirmed} conf.</span>
        </div>
      </div>

      {items.length === 0 ? (
        <div className="text-[11px] text-slate-500 py-2">
          Nessuna notizia in archivio per questo titolo. Il giro delle fonti la aggiunge appena esce.
        </div>
      ) : (
        <ul className="space-y-2">
          {items.map((item) => {
            const label = LABEL_STYLE[item.label];
            const confirmation = CONFIRMATION_STYLE[item.confirmation];
            return (
              <li key={item.id} className="border-t border-slate-900 pt-2 first:border-0 first:pt-0">
                <div className="flex items-start gap-2">
                  <span
                    className={`shrink-0 text-[9px] font-bold px-1.5 py-0.5 rounded border ${label.className}`}
                    title={item.reason}
                  >
                    {label.text}
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="text-[12px] text-slate-200 leading-snug">{item.title}</p>
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 mt-0.5 text-[10px] text-slate-500 font-mono">
                      <span className="inline-flex items-center gap-1">
                        <Clock3 className="w-3 h-3" />
                        {formatNewsAge(item.ageMinutes)}
                      </span>
                      <span className={confirmation.className}>{confirmation.text}</span>
                      <span title={item.sources.join(', ')}>
                        {item.sources.length > 1 ? `${item.sources.length} fonti` : item.source}
                      </span>
                      <span>forza {item.strength}/3</span>
                      <span>{item.impactScore} pt</span>
                      {item.classifiedBy === 'ai' ? <span className="text-sky-400">AI</span> : null}
                    </div>
                    {item.reason ? (
                      <p className="text-[10px] text-slate-600 mt-0.5 truncate" title={item.reason}>
                        {item.reason}
                      </p>
                    ) : null}
                  </div>
                  {item.url ? (
                    <a
                      href={item.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="p-1 rounded hover:bg-slate-800 text-slate-500 hover:text-emerald-400 shrink-0"
                      title="Apri la fonte"
                    >
                      <ExternalLink className="w-3.5 h-3.5" />
                    </a>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {view.items.length > 5 ? (
        <button
          type="button"
          onClick={() => setShowAll((prev) => !prev)}
          className="mt-2 text-[10px] text-sky-400 hover:text-sky-300 cursor-pointer"
        >
          {showAll ? 'Mostra meno' : `Mostra tutte (${view.items.length})`}
        </button>
      ) : null}
    </div>
  );
};

export const NewsFeedSection: React.FC<NewsFeedSectionProps> = ({
  tickers,
  feed,
  error = null,
  loading = false,
  onRefresh,
}) => {
  const names = useMemo(() => {
    const map: Record<string, string | undefined> = {};
    for (const entry of tickers) map[entry.ticker] = entry.name;
    return map;
  }, [tickers]);

  const views = useMemo(() => {
    const byTicker = new Map((feed?.tickers ?? []).map((view) => [view.ticker, view]));
    return tickers
      .map((entry) => byTicker.get(entry.ticker))
      .filter((view): view is TickerNewsView => Boolean(view));
  }, [feed, tickers]);

  const withNews = views.filter((view) => view.items.length > 0);
  const mostRecent = withNews.reduce<number | null>(
    (min, view) => (view.freshestAgeMs === null ? min : min === null ? view.freshestAgeMs : Math.min(min, view.freshestAgeMs)),
    null
  );

  return (
    <section className="bg-slate-900/60 border border-slate-800 rounded-2xl p-4">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
        <h3 className="flex items-center gap-2 text-sm font-bold text-white">
          <Newspaper className="w-4 h-4 text-sky-400" />
          Notizie in tempo reale
          <span className="text-[10px] font-normal text-slate-500">
            {withNews.length} titoli con notizie su {tickers.length}
            {mostRecent !== null ? ` · più recente ${formatNewsAge(mostRecent / 60_000)}` : ''}
          </span>
        </h3>
        <div className="flex items-center gap-2">
          {error ? (
            <span className="inline-flex items-center gap-1 text-[10px] text-amber-400">
              <AlertTriangle className="w-3 h-3" />
              {error}
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 text-[10px] text-emerald-500">
              <CheckCircle2 className="w-3 h-3" />
              lette solo dall'archivio
            </span>
          )}
          <button
            type="button"
            onClick={onRefresh}
            disabled={loading}
            className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 disabled:opacity-50 cursor-pointer"
            title="Rileggi l'archivio notizie"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {views.length === 0 ? (
        <div className="text-center text-[11px] text-slate-500 py-4">
          Nessun titolo da mostrare: lancia una scansione e la sezione seguirà la watchlist.
        </div>
      ) : (
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          {views.map((view) => (
            <TickerCard key={view.ticker} view={view} name={names[view.ticker]} />
          ))}
        </div>
      )}

      <p className="mt-3 text-[10px] text-slate-600">
        Le notizie arrivano da eMarket SDIR, Teleborsa, Google News, Yahoo Finance e ANSA. La conferma dipende dalle
        fonti, non dall'AI: un'indiscrezione resta tale anche se compare su due siti.
      </p>
    </section>
  );
};
