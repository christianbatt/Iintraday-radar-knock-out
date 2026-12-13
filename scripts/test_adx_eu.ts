/**
 * scripts/test_adx_eu.ts — Task 2.4 (Sprint 2): validazione soglia ADX EU 16 vs 20.
 *
 * Cosa misura, senza stime: scarica 60 giorni di barre 5m da Yahoo, tiene solo la
 * sessione regolare, e a ogni istante di decisione (10:30 e 11:30 locali, cioe' la
 * barra che chiude a quell'ora) calcola l'ADX con la stessa funzione usata dalla
 * pipeline (`computeAdx`). Poi conta quanti istanti cadono in ciascuna fascia:
 *
 *   - ADX >= 20  : passa con entrambe le soglie (EU 16 e US 20)
 *   - 16 <= ADX < 20 : passa solo con la soglia EU 16 (fascia marginale)
 *   - ADX < 16   : bloccato anche con la soglia EU
 *
 * Cosa NON misura: il rendimento dei trade. Non c'e' un motore di backtest in
 * questo sprint, quindi nessuna conclusione su P&L e' deducibile da qui.
 *
 * Uso: npx tsx scripts/test_adx_eu.ts
 */
import { computeAdx, exchangeMinutes, filterRegularSessionBars } from '../src/utils/indicators';
import type { IndicatorBarInput } from '../src/types/radar';

const EU_SYMBOLS = ['ASML.AS', 'SAP.DE', 'SIE.DE', 'ENI.MI', 'UCG.MI', 'RHM.DE'];
const US_SYMBOLS = ['AAPL', 'NVDA', 'MSFT'];
const RANGE = '60d';
const THRESHOLD_EU = 16;
const THRESHOLD_US = 20;
/** Barre la cui apertura cade a 10:25 e 11:25: chiudono alle 10:30 e alle 11:30 locali. */
const DECISION_OPEN_MINUTES = [10 * 60 + 25, 11 * 60 + 25];

interface YahooChart {
  chart?: {
    result?: Array<{
      timestamp?: number[];
      indicators?: {
        quote?: Array<{
          open?: Array<number | null>;
          high?: Array<number | null>;
          low?: Array<number | null>;
          close?: Array<number | null>;
          volume?: Array<number | null>;
        }>;
      };
    }>;
  };
}

async function fetchBars(symbol: string): Promise<IndicatorBarInput[]> {
  const url =
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}` +
    `?interval=5m&range=${RANGE}&includePrePost=false`;
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' } });
  if (!res.ok) throw new Error(`HTTP ${res.status} per ${symbol}`);
  const json = (await res.json()) as YahooChart;
  const result = json.chart?.result?.[0];
  const timestamps = result?.timestamp ?? [];
  const quote = result?.indicators?.quote?.[0] ?? {};
  const bars: IndicatorBarInput[] = [];
  for (let i = 0; i < timestamps.length; i++) {
    const o = quote.open?.[i];
    const h = quote.high?.[i];
    const l = quote.low?.[i];
    const c = quote.close?.[i];
    const v = quote.volume?.[i];
    if ([o, h, l, c, v].some((x) => typeof x !== 'number' || !Number.isFinite(x))) continue;
    bars.push({ t: timestamps[i] * 1000, o: o as number, h: h as number, l: l as number, c: c as number, v: v as number });
  }
  return bars;
}

interface SymbolStats {
  symbol: string;
  market: 'EU' | 'US';
  points: number;
  aboveBoth: number;
  marginal: number;
  below: number;
  unknown: number;
}

function collect(symbol: string, market: 'EU' | 'US', bars: readonly IndicatorBarInput[]): SymbolStats {
  const session = filterRegularSessionBars(bars, market);
  const stats: SymbolStats = { symbol, market, points: 0, aboveBoth: 0, marginal: 0, below: 0, unknown: 0 };

  for (let i = 0; i < session.length; i++) {
    if (!DECISION_OPEN_MINUTES.includes(exchangeMinutes(session[i].t, market))) continue;
    const now = new Date(session[i].t + 5 * 60_000);
    const { snapshot } = computeAdx(session.slice(0, i + 1), { now, maxStaleMin: 24 * 60 });
    if (snapshot.status !== 'OK' || snapshot.value == null) {
      stats.unknown++;
      continue;
    }
    stats.points++;
    if (snapshot.value >= THRESHOLD_US) stats.aboveBoth++;
    else if (snapshot.value >= THRESHOLD_EU) stats.marginal++;
    else stats.below++;
  }
  return stats;
}

function pct(value: number, total: number): string {
  return total === 0 ? 'n/d' : `${((value / total) * 100).toFixed(1)}%`;
}

function printTable(rows: readonly SymbolStats[]): void {
  console.log('\nSimbolo    Mercato  Punti  ADX>=20      16<=ADX<20    ADX<16        UNKNOWN');
  for (const r of rows) {
    console.log(
      `${r.symbol.padEnd(10)} ${r.market.padEnd(8)} ${String(r.points).padStart(5)}  ` +
        `${pct(r.aboveBoth, r.points).padStart(6)} (${String(r.aboveBoth).padStart(4)})  ` +
        `${pct(r.marginal, r.points).padStart(6)} (${String(r.marginal).padStart(4)})  ` +
        `${pct(r.below, r.points).padStart(6)} (${String(r.below).padStart(4)})  ` +
        `${String(r.unknown).padStart(7)}`
    );
  }
}

function printMarket(rows: readonly SymbolStats[], market: 'EU' | 'US'): number {
  const subset = rows.filter((r) => r.market === market);
  const total = subset.reduce((a, r) => a + r.points, 0);
  const aboveBoth = subset.reduce((a, r) => a + r.aboveBoth, 0);
  const marginal = subset.reduce((a, r) => a + r.marginal, 0);
  const below = subset.reduce((a, r) => a + r.below, 0);
  console.log(
    `${market}: punti ${total} | ADX>=20 ${pct(aboveBoth, total)} | 16<=ADX<20 ${pct(marginal, total)} | ADX<16 ${pct(below, total)}` +
      ` | con soglia ${THRESHOLD_EU} passa il ${pct(aboveBoth + marginal, total)}`
  );
  return marginal;
}

async function main(): Promise<void> {
  const rows: SymbolStats[] = [];
  for (const symbol of EU_SYMBOLS) {
    rows.push(collect(symbol, 'EU', await fetchBars(symbol)));
  }
  for (const symbol of US_SYMBOLS) {
    rows.push(collect(symbol, 'US', await fetchBars(symbol)));
  }

  console.log(`ADX EU ${THRESHOLD_EU} vs US ${THRESHOLD_US} | finestra Yahoo ${RANGE} | decisione a 10:30 e 11:30 locali`);
  printTable(rows);
  console.log('');
  const marginalEU = printMarket(rows, 'EU');
  printMarket(rows, 'US');

  console.log(
    marginalEU > 0
      ? `\nFascia marginale EU (16..20): ${marginalEU} punti di decisione. La soglia 16 cambia una decisione reale e va tenuta solo con una motivazione documentata.`
      : '\nFascia marginale EU (16..20): nessun punto di decisione. In questa finestra la soglia 16 equivale a 20.'
  );
}

main().catch((error) => {
  console.error('Errore:', error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
