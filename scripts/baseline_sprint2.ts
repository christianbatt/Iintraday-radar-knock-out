#!/usr/bin/env bun
/**
 * scripts/baseline_sprint2.ts — Parte 0 (baseline NEW) della revisione strategica.
 *
 * Non esiste un motore di backtest versionato: questo script usa la pipeline
 * REALE (scripts/headless_pipeline.ts -> src/) su barre reali Yahoo, con i
 * parametri correnti del repo. Ogni riga e' misurata, nessun valore inventato;
 * quando un simbolo non ha trade la colonna vale "n/d".
 *
 * Ipotesi dichiarate (valgono per ogni numero stampato):
 * - 1% del capitale a rischio per trade; equity composta da (1 + 0.01 * R).
 * - R realizzato: +T1_R se una barra tocca il Target 1 prima dello stop, -1 se
 *   tocca lo stop prima, altrimenti (close - entry) / |entry - stop| a orizzonte
 *   fisso di 3600 s (60 minuti). Nessun costo, nessuno spread, nessuna leva.
 * - Return% = (equity finale - 1) * 100.
 * - Sharpe = media(R) / deviazione standard campionaria(R): per trade, NON
 *   annualizzato. Con pochi trade non e' significativo e va letto come tale.
 * - MaxDD% = massima discesa picco->valle della curva equity, in %.
 * - WinRate% = quota di trade con R > 0.
 * - ProfitFactor = somma degli R positivi / |somma degli R negativi|.
 *
 * Uso:
 *   npx tsx scripts/baseline_sprint2.ts
 *   npx tsx scripts/baseline_sprint2.ts --days=20 --step=15 --refresh
 *
 * Cache: artifacts/universe/<sym>_5m.json e <sym>_1d.json (stessa cache di
 * scripts/universe_replay.ts). Con --refresh i file vengono riscaricati.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { quoteFromBars, runPipeline, type Bar5m, type Snapshot } from './headless_pipeline';
import { calculateCandidateScore, computeVwapState, DEFAULT_SYSTEM_PARAMETERS } from '../src/utils/calculator';
import { getMarketTime } from '../src/utils/timezone';
import { TRADING_PARAMS } from '../src/config/tradingParams';
import { DEFAULT_TRADE_REPUBLIC_UNDERLYINGS } from '../src/data/defaultUnderlyings';
import type { RawQuoteData, SystemParameters } from '../src/types/radar';

export type Bar = Bar5m;
export type Daily = { date: string; o: number; h: number; l: number; c: number; v: number };

export const BASELINE_SYMBOLS = ['ASML.AS', 'SAP.DE', 'AAPL', 'NVDA'] as const;
const MARKET_OF: Record<string, 'EU' | 'US'> = {
  'ASML.AS': 'EU',
  'SAP.DE': 'EU',
  AAPL: 'US',
  NVDA: 'US',
};
const NAME_OF: Record<string, string> = {
  'ASML.AS': 'ASML Holding',
  'SAP.DE': 'SAP',
  AAPL: 'Apple',
  NVDA: 'NVIDIA',
};

/** Mercato del simbolo: elenco del paniere di default, poi la mappa locale. */
export function marketOf(symbol: string): 'EU' | 'US' {
  const hit = DEFAULT_TRADE_REPUBLIC_UNDERLYINGS.find((u) => u.ticker === symbol);
  if (hit !== undefined) return hit.mercato === 'US' ? 'US' : 'EU';
  return MARKET_OF[symbol] ?? 'EU';
}

const CACHE_DIR = 'artifacts/universe';
const HORIZON_SEC = 3600;
const RISK_PER_TRADE = 0.01;

// ------------------------------------------------------------------ argomenti --
export function arg(name: string, fallback: string): string {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit === undefined ? fallback : hit.slice(name.length + 3);
}

export function hasFlag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

// --------------------------------------------------------------------- serie --
function dayInTz(tsSec: number, tz: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(tsSec * 1000));
}

function mean(xs: readonly number[]): number {
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

function atrDaily(rows: readonly Daily[], period = 14): number | null {
  if (rows.length < period + 1) return null;
  let sum = 0;
  for (let i = rows.length - period; i < rows.length; i += 1) {
    const r = rows[i];
    const p = rows[i - 1];
    sum += Math.max(r.h - r.l, Math.abs(r.h - p.c), Math.abs(r.l - p.c));
  }
  return sum / period;
}

function ema(values: readonly number[], period: number): number | null {
  if (values.length < period) return null;
  const k = 2 / (period + 1);
  let e = mean(values.slice(0, period));
  for (let i = period; i < values.length; i += 1) e = values[i] * k + e * (1 - k);
  return e;
}

function atrFromBars(bars: readonly Bar[], period = 14): number | null {
  const valid = bars.filter((b) => b.h > b.l);
  if (valid.length < period + 1) return null;
  let sum = 0;
  for (let i = valid.length - period; i < valid.length; i += 1) {
    const b = valid[i];
    const p = valid[i - 1];
    sum += Math.max(b.h - b.l, Math.abs(b.h - p.c), Math.abs(b.l - p.c));
  }
  return sum / period;
}

interface YahooChart {
  chart?: {
    result?: Array<{
      meta?: { exchangeTimezoneName?: string; currency?: string };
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

export interface Series {
  bars: Bar[];
  daily: Daily[];
  tz: string;
  currency: string;
}

async function fetchChart(url: string): Promise<YahooChart> {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' },
    signal: AbortSignal.timeout(25000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as YahooChart;
}

async function download(symbol: string): Promise<YahooChart> {
  const base = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}`;
  const raw5 = await fetchChart(`${base}?interval=5m&range=60d`);
  const raw1 = await fetchChart(`${base}?interval=1d&range=6mo`);
  mkdirSync(CACHE_DIR, { recursive: true });
  writeFileSync(join(CACHE_DIR, `${symbol}_5m.json`), JSON.stringify(raw5));
  writeFileSync(join(CACHE_DIR, `${symbol}_1d.json`), JSON.stringify(raw1));
  return raw5;
}

function parseSeries(raw5: YahooChart, raw1: YahooChart): Series {
  const r5 = raw5.chart?.result?.[0];
  const r1 = raw1.chart?.result?.[0];
  if (r5 === undefined || r1 === undefined) throw new Error('chart vuoto');
  const tz = r5.meta?.exchangeTimezoneName ?? 'Europe/Rome';
  const currency = r5.meta?.currency ?? 'EUR';

  const q5 = r5.indicators?.quote?.[0] ?? {};
  const ts5 = r5.timestamp ?? [];
  const bars: Bar[] = [];
  for (let i = 0; i < ts5.length; i += 1) {
    const o = q5.open?.[i];
    const h = q5.high?.[i];
    const l = q5.low?.[i];
    const c = q5.close?.[i];
    if ([o, h, l, c].some((x) => typeof x !== 'number' || !Number.isFinite(x))) continue;
    const v = q5.volume?.[i];
    bars.push({ t: ts5[i], o: o as number, h: h as number, l: l as number, c: c as number, v: typeof v === 'number' ? v : 0 });
  }
  bars.sort((a, b) => a.t - b.t);

  const q1 = r1.indicators?.quote?.[0] ?? {};
  const ts1 = r1.timestamp ?? [];
  const daily: Daily[] = [];
  for (let i = 0; i < ts1.length; i += 1) {
    const o = q1.open?.[i];
    const h = q1.high?.[i];
    const l = q1.low?.[i];
    const c = q1.close?.[i];
    const v = q1.volume?.[i];
    if ([o, h, l, c, v].some((x) => typeof x !== 'number' || !Number.isFinite(x))) continue;
    daily.push({ date: dayInTz(ts1[i], tz), o: o as number, h: h as number, l: l as number, c: c as number, v: v as number });
  }
  return { bars, daily, tz, currency };
}

export async function loadSeries(symbol: string, refresh: boolean): Promise<Series> {
  const p5 = join(CACHE_DIR, `${symbol}_5m.json`);
  const p1 = join(CACHE_DIR, `${symbol}_1d.json`);
  if (!refresh && existsSync(p5) && existsSync(p1)) {
    const raw5 = JSON.parse(readFileSync(p5, 'utf8')) as YahooChart;
    const raw1 = JSON.parse(readFileSync(p1, 'utf8')) as YahooChart;
    return parseSeries(raw5, raw1);
  }
  const raw5 = await download(symbol);
  const raw1 = JSON.parse(readFileSync(join(CACHE_DIR, `${symbol}_1d.json`), 'utf8')) as YahooChart;
  return parseSeries(raw5, raw1);
}

// ------------------------------------------------------------------ dataset --
export interface DecisionPoint {
  symbol: string;
  market: 'EU' | 'US';
  day: string;
  decisionTs: number;
  quote: RawQuoteData;
}

export interface Dataset {
  points: DecisionPoint[];
  barsBySymbol: Map<string, Bar[]>;
  missing: string[];
}

/** Ricostruisce le quote agli istanti di decisione, come scripts/universe_replay.ts. */
export function buildDataset(
  symbols: readonly string[],
  seriesBySymbol: Map<string, Series>,
  days: number,
  stepMin: number
): Dataset {
  const points: DecisionPoint[] = [];
  const missing: string[] = [];

  for (const symbol of symbols) {
    const series = seriesBySymbol.get(symbol);
    if (series === undefined) continue;
    const { bars, daily, tz, currency } = series;
    const market = marketOf(symbol);
    if (bars.length === 0 || daily.length < 22) {
      missing.push(`${symbol}: dati insufficienti (bars=${bars.length}, daily=${daily.length})`);
      continue;
    }

    const byDay = new Map<string, Bar[]>();
    for (const b of bars) {
      const d = dayInTz(b.t, tz);
      const arr = byDay.get(d);
      if (arr === undefined) byDay.set(d, [b]);
      else arr.push(b);
    }
    const cumVol = new Map<string, number[]>();
    for (const [d, arr] of byDay) {
      const cum: number[] = [];
      let acc = 0;
      for (const b of arr) {
        acc += b.v;
        cum.push(acc);
      }
      cumVol.set(d, cum);
    }

    const daysWithBars = Array.from(byDay.keys()).sort();
    const windowDays = daysWithBars.slice(-days);
    const firstIdx = daily.findIndex((d) => d.date >= windowDays[0]);
    if (firstIdx < 21) {
      missing.push(`${symbol}: storico daily insufficiente prima di ${windowDays[0]}`);
      continue;
    }

    for (const day of windowDays) {
      const dayBars = byDay.get(day) ?? [];
      if (dayBars.length < 20) continue;
      const dIdx = daily.findIndex((d) => d.date === day);
      if (dIdx < 21) continue;
      const hist = daily.slice(0, dIdx);
      const prev = hist[hist.length - 1];
      const atr14 = atrDaily(hist);
      const adr14 = mean(hist.slice(-14).map((r) => r.h - r.l));
      const liqWindow = hist.slice(-20);
      const liq = mean(liqWindow.map((r) => r.v * r.c));
      const avgVol = mean(liqWindow.map((r) => r.v));
      const ema20 = ema(hist.map((r) => r.c), 20);

      const priorDayList = daysWithBars.filter((d) => d < day);
      const volDays = priorDayList.slice(-10);
      const priorCum = (elapsedBars: number): number => {
        let total = 0;
        let n = 0;
        for (const pd of volDays) {
          const cum = cumVol.get(pd);
          if (cum === undefined || cum.length === 0) continue;
          total += cum[Math.min(elapsedBars, cum.length) - 1] ?? 0;
          n += 1;
        }
        return n > 0 ? total / n : 0;
      };
      const prevDays = priorDayList.slice(-2);
      const priorBarsForDay: Bar[] = prevDays.flatMap((d) => byDay.get(d) ?? []);
      const sessionStartM = market === 'US' ? 570 : 540;
      const cutoff = 690;
      const start = market === 'US' ? 580 : 560;

      for (const t of Array.from(new Set(dayBars.map((b) => b.t))).sort((a, b) => a - b)) {
        const mt = getMarketTime(market, new Date(t * 1000));
        if (mt.totalMinutes < start + stepMin || mt.totalMinutes > cutoff) continue;
        if ((mt.totalMinutes - start) % stepMin !== 0) continue;

        const idxToday = dayBars.findIndex((b) => b.t === t);
        if (idxToday < 2) continue;
        const todayVol = dayBars.slice(0, idxToday + 1).reduce((a, b) => a + b.v, 0);
        const baseCum = priorCum(idxToday + 1);
        const rvol = baseCum > 0 ? +(todayVol / baseCum).toFixed(2) : null;

        const windowBars = [...priorBarsForDay, ...dayBars.slice(0, idxToday + 1)];
        if (windowBars.length < 60) continue;

        const expectedBars = Math.max(1, Math.floor((mt.totalMinutes - sessionStartM) / 5));
        const coverage = Math.min(1, (idxToday + 1) / expectedBars);
        const vwapState = computeVwapState(
          windowBars.map((b) => ({ timestamp: b.t, high: b.h, low: b.l, close: b.c, volume: b.v })),
          {
            market,
            sessionDate: day,
            atr5m: atrFromBars(windowBars),
            coverage,
            nowMinutes: mt.totalMinutes,
          }
        );

        const baseQuote = {
          ticker: symbol,
          name: NAME_OF[symbol] ?? symbol,
          market,
          currency,
          prevClose: prev.c,
          currentPrice: dayBars[idxToday].c,
          preMarketPrice: dayBars[0].o,
          prevHigh: prev.h,
          prevLow: prev.l,
          preMarketHigh: dayBars[0].h,
          preMarketLow: dayBars[0].l,
          todayOpen: dayBars[0].o,
          todayHigh: dayBars[idxToday].h,
          todayLow: dayBars.slice(0, idxToday + 1).reduce((a, b) => Math.min(a, b.l), Infinity),
          vwap: null,
          ema20Daily: ema20,
          avgVolume20d: Math.round(avgVol),
          preMarketVolume: null,
          atr14,
          adr14,
          liqEur20d: Math.round(liq),
          completedBarsCount: 20,
          gapPercent: null,
          rvol,
          rvol20m: null,
          rsi14: null,
          rsi5m: null,
          orderFlow: null,
          setupIndicators: null,
          vwapState,
          timestamp: new Date(t * 1000).toISOString(),
          source: 'baseline_sprint2',
          marketTs: null,
        } as unknown as RawQuoteData;

        const snapshot: Snapshot = {
          recordedAt: new Date(t * 1000).toISOString(),
          capturedAt: new Date(t * 1000).toISOString(),
          parameters: {} as unknown as SystemParameters,
          quotes: [baseQuote],
          bars5m: {},
          rawMeta: {},
          basket: [symbol],
        };

        const quote = quoteFromBars(snapshot, symbol, t, windowBars);
        if (quote === null) continue;
        points.push({ symbol, market, day, decisionTs: t, quote });
      }
    }
  }

  const barsBySymbol = new Map<string, Bar[]>();
  for (const [symbol, series] of seriesBySymbol) barsBySymbol.set(symbol, series.bars);
  return { points, barsBySymbol, missing };
}

// ------------------------------------------------------------------ varianti --
export type ParamKey =
  | 'T1_R'
  | 'T2_R'
  | 'ADX_MIN_TREND_EU'
  | 'MIN_SCORE_EU'
  | 'MIN_SCORE_US'
  | 'MIN_RVOL_EU'
  | 'MIN_RVOL_US'
  | 'VWAP_HARD_GATE'
  | 'LEVE_US'
  | 'PULLBACK_ENABLED'
  | 'DYNAMIC_TARGETS_ENABLED'
  | 'KO_BARRIER_SAFETY_BUFFER'
  | 'SUPERTREND_VETO_ENABLED'
  | 'MR_ENABLED';

export type Overrides = Partial<Pick<typeof TRADING_PARAMS, ParamKey>>;

/**
 * Applica le varianti e restituisce la funzione di ripristino.
 *
 * T1_R e MIN_RVOL_* vanno scritti anche in DEFAULT_SYSTEM_PARAMETERS: quella
 * costante copia i valori all'import (non sono getter) e buildExecutionSetup
 * legge prima i parametri di sistema. Senza il mirror l'ablation non cambierebbe nulla.
 */
export function applyOverrides(overrides: Overrides): () => void {
  const store = TRADING_PARAMS as unknown as Record<string, unknown>;
  const params = DEFAULT_SYSTEM_PARAMETERS as unknown as Record<string, unknown>;
  const mirror: Partial<Record<ParamKey, string>> = {
    T1_R: 'target1Multiplier',
    T2_R: 'target2Multiplier',
    MIN_RVOL_EU: 'minRvolEurope',
    MIN_RVOL_US: 'minRvolUSA',
  };
  const saved: Array<{ target: Record<string, unknown>; key: string; value: unknown }> = [];
  for (const key of Object.keys(overrides) as ParamKey[]) {
    saved.push({ target: store, key, value: store[key] });
    store[key] = overrides[key];
    const mirrorKey = mirror[key];
    if (mirrorKey !== undefined) {
      saved.push({ target: params, key: mirrorKey, value: params[mirrorKey] });
      params[mirrorKey] = overrides[key];
    }
  }
  return () => {
    for (const entry of saved) entry.target[entry.key] = entry.value;
  };
}

// --------------------------------------------------------------------- esiti --
export interface TradeRow {
  symbol: string;
  market: 'EU' | 'US';
  decisionTs: number;
  emitted: boolean;
  blockedGate: string | null;
  stopPct: number | null;
  /** Livelli del setup emesso: servono alla verifica di sizing KO (Sprint 5.2). */
  entry: number | null;
  stop: number | null;
  target: number | null;
  direction: string | null;
  /** Gate falliti al momento della decisione (diagnostica e deduplica). */
  gates: string[];
  r: number | null;
  stopped: boolean;
  /** Primo ticker scelto dal ranking; null = nessun candidato idoneo. */
  topTicker: string | null;
  topScore: number | null;
  reason: string | null;
  /** Veto di score del candidato (es. SUPERTREND_OPPOSED); null = nessun veto. */
  veto: string | null;
}

function realizedR(
  bars: readonly Bar[],
  entryTs: number,
  dir: 1 | -1,
  entry: number,
  stop: number,
  target: number
): { r: number; stopped: boolean } {
  const risk = Math.abs(entry - stop);
  if (!(risk > 0)) return { r: 0, stopped: false };
  const end = entryTs + HORIZON_SEC;
  let last = entry;
  for (const b of bars) {
    if (b.t <= entryTs) continue;
    if (b.t > end) break;
    if (dir === 1 ? b.l <= stop : b.h >= stop) return { r: -1, stopped: true };
    if (dir === 1 ? b.h >= target : b.l <= target) return { r: (dir * (target - entry)) / risk, stopped: false };
    last = b.c;
  }
  return { r: (dir * (last - entry)) / risk, stopped: false };
}

function numOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/** Ultime `count` barre con timestamp <= decisionTs (ricerca binaria, nessuna copia). */
export function trailingBars(bars: readonly Bar[], decisionTs: number, count = 40): Bar[] {
  let lo = 0;
  let hi = bars.length - 1;
  let last = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (bars[mid].t <= decisionTs) {
      last = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (last < 0) return [];
  return bars.slice(Math.max(0, last - count + 1), last + 1);
}

function strOrNull(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

/** Esegue la pipeline reale su ogni punto del dataset e calcola l'esito R. */
export function runEngine(dataset: Dataset): TradeRow[] {
  const rows: TradeRow[] = [];
  for (const point of dataset.points) {
    let result: Record<string, unknown>;
    const seriesBars = dataset.barsBySymbol.get(point.symbol) ?? [];
    try {
      result = runPipeline([point.quote], {
        currentTime: new Date(point.decisionTs * 1000),
        entryMode: 'SNAPSHOT_0915',
        futuresChange: { EU: 0, US: 0 },
        bars5m: { [point.symbol]: trailingBars(seriesBars, point.decisionTs) },
      });
    } catch {
      continue;
    }
    const branch = result[point.market];
    if (!isObj(branch)) continue;
    const setup = branch.setup;
    if (!isObj(setup)) continue;

    const veto = calculateCandidateScore(point.quote, 0, null).veto ?? null;
    const decision = strOrNull(setup.decision) ?? 'NESSUN_TRADE';
    const direction = strOrNull(setup.direction);
    const entry = numOrNull(setup.entryLevel);
    const stop = numOrNull(setup.stopLossLevel);
    const target = numOrNull(setup.target1Level);
    const gates = isObj(setup.gateResults) ? setup.gateResults : {};

    let blockedGate: string | null = null;
    for (const key of Object.keys(gates)) {
      const gate = gates[key];
      if (isObj(gate) && gate.passed === false) {
        blockedGate = key;
        break;
      }
    }

    const emitted = decision === 'TRADE';
    let r: number | null = null;
    let stopped = false;
    // Sprint 7: l'esito si misura anche sui setup bloccati (hanno comunque
    // livelli): servono come etichetta per il selector ML. `metrics` continua a
    // contare solo i trade emessi, quindi i numeri storici non cambiano.
    if (entry !== null && stop !== null && target !== null && direction !== 'NESSUNA') {
      const outcome = realizedR(seriesBars, point.decisionTs, direction === 'SHORT' ? -1 : 1, entry, stop, target);
      r = outcome.r;
      stopped = outcome.stopped;
    }

    rows.push({
      symbol: point.symbol,
      market: point.market,
      decisionTs: point.decisionTs,
      emitted,
      blockedGate,
      stopPct: entry !== null && stop !== null && entry > 0 ? (Math.abs(entry - stop) / entry) * 100 : null,
      entry,
      stop,
      target,
      direction,
      gates: Object.keys(gates).filter((key) => {
        const gate = gates[key];
        return isObj(gate) && gate.passed === false;
      }),
      r,
      stopped,
      topTicker: strOrNull(branch.topTicker),
      topScore: numOrNull(branch.topScore),
      reason: strOrNull(setup.reasonNoTrade),
      veto,
    });
  }
  return rows;
}

// ------------------------------------------------------------------- metriche --
export interface Metrics {
  evaluations: number;
  trades: number;
  returnPct: number | null;
  sharpe: number | null;
  maxDdPct: number | null;
  winRatePct: number | null;
  profitFactor: number | null;
  sumR: number | null;
  meanR: number | null;
}

export function metrics(rows: readonly TradeRow[]): Metrics {
  const trades = rows.filter((r) => r.emitted && r.r !== null).sort((a, b) => a.decisionTs - b.decisionTs);
  const values = trades.map((r) => r.r as number);
  const base: Metrics = {
    evaluations: rows.length,
    trades: values.length,
    returnPct: null,
    sharpe: null,
    maxDdPct: null,
    winRatePct: null,
    profitFactor: null,
    sumR: null,
    meanR: null,
  };
  if (values.length === 0) return base;

  let equity = 1;
  let peak = 1;
  let maxDd = 0;
  for (const r of values) {
    equity *= 1 + RISK_PER_TRADE * r;
    if (equity > peak) peak = equity;
    const dd = peak > 0 ? ((peak - equity) / peak) * 100 : 0;
    if (dd > maxDd) maxDd = dd;
  }

  const m = mean(values);
  const variance =
    values.length > 1 ? values.reduce((a, b) => a + (b - m) ** 2, 0) / (values.length - 1) : 0;
  const sd = Math.sqrt(variance);
  const gains = values.filter((v) => v > 0).reduce((a, b) => a + b, 0);
  const losses = values.filter((v) => v < 0).reduce((a, b) => a + b, 0);

  return {
    evaluations: rows.length,
    trades: values.length,
    returnPct: +((equity - 1) * 100).toFixed(2),
    sharpe: sd > 0 ? +(m / sd).toFixed(2) : null,
    maxDdPct: +maxDd.toFixed(2),
    winRatePct: +((values.filter((v) => v > 0).length / values.length) * 100).toFixed(1),
    profitFactor: losses < 0 ? +(gains / Math.abs(losses)).toFixed(2) : null,
    sumR: +values.reduce((a, b) => a + b, 0).toFixed(2),
    meanR: +m.toFixed(3),
  };
}

export function blockedHistogram(rows: readonly TradeRow[]): Array<[string, number]> {
  const hist = new Map<string, number>();
  for (const row of rows) {
    if (row.emitted) continue;
    const key = row.blockedGate ?? 'n/d';
    hist.set(key, (hist.get(key) ?? 0) + 1);
  }
  return [...hist.entries()].sort((a, b) => b[1] - a[1]);
}

const NUMERIC_KEYS = ['T1_R', 'MIN_SCORE_EU', 'MIN_SCORE_US', 'MIN_RVOL_EU', 'MIN_RVOL_US'] as const;
type NumericKey = (typeof NUMERIC_KEYS)[number];

/** `--override=MIN_SCORE_EU=48,MIN_SCORE_US=58` (diagnostica e ablation). */
export function parseOverrides(raw: string): Overrides {
  const out: Overrides = {};
  for (const pair of raw.split(',').map((s) => s.trim()).filter((s) => s.length > 0)) {
    const [key, value] = pair.split('=');
    if (key === undefined || value === undefined) continue;
    if (key === 'VWAP_HARD_GATE') out.VWAP_HARD_GATE = value === 'true';
    else if (key === 'LEVE_US') out.LEVE_US = value === 'base' ? TRADING_PARAMS.LEVE : TRADING_PARAMS.LEVE_US;
    else if ((NUMERIC_KEYS as readonly string[]).includes(key)) out[key as NumericKey] = Number(value);
  }
  return out;
}

// ----------------------------------------------------------------------- main --
async function main(): Promise<void> {
  const days = Number(arg('days', '20'));
  const stepMin = Number(arg('step', '15'));
  const refresh = hasFlag('refresh');
  // --symbols=A,B,C limita il paniere (default: i 4 simboli di confronto).
  const SYMBOLS = arg('symbols', BASELINE_SYMBOLS.join(','))
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  const seriesBySymbol = new Map<string, Series>();
  const errors: string[] = [];
  for (const symbol of SYMBOLS) {
    try {
      seriesBySymbol.set(symbol, await loadSeries(symbol, refresh));
    } catch (e) {
      errors.push(`${symbol}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  const dataset = buildDataset(SYMBOLS, seriesBySymbol, days, stepMin);
  console.log(
    `Baseline Sprint 2 | simboli ${SYMBOLS.length} | ${days} sedute | passo ${stepMin} min | punti di decisione ${dataset.points.length}`
  );
  for (const note of [...dataset.missing, ...errors]) console.log(`  nota: ${note}`);

  const restore = applyOverrides(parseOverrides(arg('override', '')));
  const rows = runEngine(dataset);
  restore();
  console.log(`\nSimbolo    Trades  Return%   Sharpe  MaxDD%  WinRate%  ProfitFactor  SommaR`);
  for (const symbol of SYMBOLS) {
    const m = metrics(rows.filter((r) => r.symbol === symbol));
    const fmt = (v: number | null, digits = 2): string => (v === null ? 'n/d' : v.toFixed(digits));
    console.log(
      `${symbol.padEnd(10)} ${String(m.trades).padStart(6)}  ${fmt(m.returnPct).padStart(7)}%  ` +
        `${fmt(m.sharpe).padStart(7)}  ${fmt(m.maxDdPct).padStart(6)}%  ${fmt(m.winRatePct, 1).padStart(7)}%  ` +
        `${fmt(m.profitFactor).padStart(11)}  ${fmt(m.sumR).padStart(6)}`
    );
  }

  const all = metrics(rows);
  const fmt = (v: number | null, digits = 2): string => (v === null ? 'n/d' : v.toFixed(digits));
  console.log(
    `\nTOTALE     ${String(all.trades).padStart(6)}  ${fmt(all.returnPct).padStart(7)}%  ` +
      `${fmt(all.sharpe).padStart(7)}  ${fmt(all.maxDdPct).padStart(6)}%  ${fmt(all.winRatePct, 1).padStart(7)}%  ` +
      `${fmt(all.profitFactor).padStart(11)}  ${fmt(all.sumR).padStart(6)}`
  );
  console.log(
    `\nBlocchi (gate che ha fermato per primo): ${blockedHistogram(rows)
      .map(([k, n]) => `${k}=${n}`)
      .join(' ')}`
  );

  if (all.trades === 0) {
    console.log(
      `\nNota: nessun trade emesso con i parametri correnti (MIN_SCORE ${TRADING_PARAMS.MIN_SCORE_EU}/${TRADING_PARAMS.MIN_SCORE_US}). ` +
        'Il replay non ha catalizzatore/news, quindi i punteggi sono piu bassi del live. ' +
        'Controllo del motore: --override=MIN_SCORE_EU=48,MIN_SCORE_US=58'
    );
  }

  const veti = new Map<string, number>();
  for (const row of rows) {
    const key = row.veto ?? 'nessuno';
    veti.set(key, (veti.get(key) ?? 0) + 1);
  }
  console.log(`Veti di score: ${[...veti.entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k}=${n}`).join(' ')}`);

  if (hasFlag('debug')) {
    for (const point of dataset.points.slice(0, 6)) {
      const score = calculateCandidateScore(point.quote, 0, null);
      console.log(
        `  quote ${point.symbol} ${new Date(point.decisionTs * 1000).toISOString()} ` +
          `score=${score.total} veto=${score.veto ?? '-'} warmup=${score.warmupIncomplete} ` +
          `vwap=${point.quote.vwapState?.state ?? '-'} gap=${point.quote.gapPercent ?? '-'} rvol=${point.quote.rvol ?? '-'}`
      );
    }
    for (const row of rows.slice(0, 10)) {
      console.log(
        `  debug ${row.symbol} ${new Date(row.decisionTs * 1000).toISOString()} top=${row.topTicker ?? '-'} ` +
          `score=${row.topScore ?? '-'} gate=${row.blockedGate ?? '-'} reason=${row.reason ?? '-'}`
      );
    }
  }
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    console.error('Errore:', error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
