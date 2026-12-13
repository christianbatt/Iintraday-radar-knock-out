#!/usr/bin/env bun
/**
 * scripts/ablation_sprint5.ts — Sprint 5.2 e 5.3: ablation in isolamento.
 *
 * 1. Target dinamici (5.3): `DYNAMIC_TARGETS_ENABLED` false (T1_R fisso 1.35)
 *    contro true (T1 per fascia ADX), sugli stessi punti di decisione.
 * 2. KO barrier-aware sizing (5.2): per ogni trade emesso confronta la size
 *    vecchia (solo distanza stop) con quella nuova (minimo tra distanza stop e
 *    distanza barriera * KO_BARRIER_SAFETY_BUFFER), con due barriere:
 *    - raccomandata, cioe' a 1/leva dall'entry (la barriera del setup);
 *    - vicina, cioe' a meta' della distanza dello stop (scelta manuale).
 *
 * Ipotesi: capitale 1.000 EUR, rischio 1% per trade, leva 10x, ratio 1 (EU) o
 * 0.1 (US), FX 1.08. Il motore di replay non applica costi ne' leva: qui si
 * misura solo quante size cambiano e quanto rischio viene allocato.
 *
 * Uso:
 *   npx tsx scripts/ablation_sprint5.ts
 *   npx tsx scripts/ablation_sprint5.ts --symbols=all --days=20 --step=15
 */
import { DEFAULT_TRADE_REPUBLIC_UNDERLYINGS } from '../src/data/defaultUnderlyings';
import { calculateKnockOutSafety } from '../src/utils/calculator';
import { TRADING_PARAMS } from '../src/config/tradingParams';
import type { ExecutionSetup, RawQuoteData } from '../src/types/radar';
import {
  BASELINE_SYMBOLS,
  arg,
  applyOverrides,
  buildDataset,
  blockedHistogram,
  hasFlag,
  loadSeries,
  metrics,
  runEngine,
  type Metrics,
  type Overrides,
  type Series,
  type TradeRow,
} from './baseline_sprint2';

const DAYS = Number(arg('days', '20'));
const STEP = Number(arg('step', '15'));
const REFRESH = hasFlag('refresh');
const CAPITAL = 1000;
const RISK_PCT = 1;
const LEVERAGE = 10;
const FX = 1.08;
const symbolsArg = arg('symbols', BASELINE_SYMBOLS.join(','));
const SYMBOLS =
  symbolsArg === 'all'
    ? DEFAULT_TRADE_REPUBLIC_UNDERLYINGS.map((u) => u.ticker)
    : symbolsArg
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0);

const seriesBySymbol = new Map<string, Series>();
const errors: string[] = [];
for (const symbol of SYMBOLS) {
  try {
    seriesBySymbol.set(symbol, await loadSeries(symbol, REFRESH));
  } catch (e) {
    errors.push(`${symbol}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

const dataset = buildDataset(SYMBOLS, seriesBySymbol, DAYS, STEP);

function fmt(value: number | null, digits = 2): string {
  return value === null ? 'n/d' : value.toFixed(digits);
}

function runSide(overrides: Overrides): TradeRow[] {
  const restore = applyOverrides(overrides);
  try {
    return runEngine(dataset);
  } finally {
    restore();
  }
}

function line(label: string, m: Metrics): string {
  return (
    `${label.padEnd(24)} trade=${String(m.trades).padStart(3)} Return%=${fmt(m.returnPct).padStart(7)} ` +
    `meanR=${fmt(m.meanR, 3).padStart(7)} WR%=${fmt(m.winRatePct, 1).padStart(5)} ` +
    `PF=${fmt(m.profitFactor).padStart(5)} MaxDD%=${fmt(m.maxDdPct).padStart(5)}`
  );
}

/** Setup minimo per la verifica di sizing: solo i livelli che contano. */
function koSetup(row: TradeRow, entry: number, stop: number): ExecutionSetup {
  const candidate = {
    ticker: row.symbol,
    market: row.market,
    currency: row.market === 'US' ? 'USD' : 'EUR',
    currentPrice: entry,
    preMarketPrice: null,
  } as unknown as RawQuoteData;
  return {
    candidate,
    decision: 'TRADE',
    direction: entry >= stop ? 'LONG' : 'SHORT',
    strategy: 'Opening Range Breakout (5m / 15m)',
    triggerLevel: entry,
    entryLevel: entry,
    vwapCondition: 'n/d',
    volumeCondition: 'n/d',
    stopLossLevel: stop,
    target1Level: null,
    target2Level: null,
    riskRewardRatio: TRADING_PARAMS.T1_R,
    invalidationConditions: [],
    cutoffTime: '11:30',
    catalystAnalysis: null,
  };
}

console.log(
  `Ablation Sprint 5 | simboli ${SYMBOLS.length} | ${DAYS} sedute | passo ${STEP} min | ` +
    `punti di decisione ${dataset.points.length}`
);
console.log('Ipotesi: 1% di capitale a rischio per trade, R su stop/T1 con orizzonte 3600 s, nessun costo.\n');
for (const note of [...dataset.missing, ...errors]) console.log(`nota: ${note}`);

// ---------------------------------------------------------------- 5.3 target --
console.log('=== 5.3 Target dinamici (T1 per fascia ADX) ===');
const fixed = runSide({ DYNAMIC_TARGETS_ENABLED: false });
const dynamic = runSide({ DYNAMIC_TARGETS_ENABLED: true });
console.log(line('T1_R fisso (attuale)', metrics(fixed)));
console.log(line('T1 dinamico', metrics(dynamic)));
for (const [label, rows] of [
  ['fisso', fixed],
  ['dinamico', dynamic],
] as const) {
  const hist = blockedHistogram(rows).slice(0, 5).map(([k, n]) => `${k}=${n}`).join(' ');
  console.log(`  blocchi ${label}: ${hist.length === 0 ? 'nessun blocco' : hist}`);
}

// ----------------------------------------------------------------- 5.2 sizing --
console.log('\n=== 5.2 KO barrier-aware sizing ===');
const emitted = fixed.filter((r) => r.emitted && r.entry !== null && r.stop !== null);
console.log(`trade emessi con livelli noti: ${emitted.length}`);

interface SizingRow {
  oldCerts: number;
  newCerts: number;
  oldRisk: number;
  newRisk: number;
}

function sizing(rows: readonly TradeRow[], barrierOf: (entry: number, stop: number) => number): SizingRow[] {
  const out: SizingRow[] = [];
  for (const row of rows) {
    const entry = row.entry as number;
    const stop = row.stop as number;
    if (!(entry > 0) || !(stop > 0) || entry === stop) continue;
    const ko = calculateKnockOutSafety(koSetup(row, entry, stop), {
      barrierStrike: barrierOf(entry, stop),
      leverage: LEVERAGE,
      accountCapital: CAPITAL,
      maxRiskPercent: RISK_PCT,
      fxRateEurUsd: FX,
      ratio: row.market === 'US' ? 0.1 : 1,
    });
    const stopDistance = ko.stopDistance;
    const lossRatioOnCert = stopDistance / entry;
    const oldLossPerCert = Math.max((ko.theoreticalCertPriceEur ?? 0) * lossRatioOnCert * LEVERAGE, 0.2);
    const oldCerts = Math.max(1, Math.floor(ko.maxRiskEur / oldLossPerCert));
    out.push({
      oldCerts,
      newCerts: ko.suggestedCertificates,
      oldRisk: +(oldCerts * oldLossPerCert).toFixed(2),
      newRisk: ko.potentialLossEur,
    });
  }
  return out;
}

function reportSizing(label: string, rows: readonly TradeRow[], barrierOf: (entry: number, stop: number) => number): void {
  const sized = sizing(rows, barrierOf);
  if (sized.length === 0) {
    console.log(`${label}: nessun trade con livelli validi`);
    return;
  }
  const changed = sized.filter((s) => s.newCerts !== s.oldCerts).length;
  const smaller = sized.filter((s) => s.newCerts < s.oldCerts).length;
  const larger = sized.filter((s) => s.newCerts > s.oldCerts).length;
  const oldRisk = sized.reduce((a, s) => a + s.oldRisk, 0);
  const newRisk = sized.reduce((a, s) => a + s.newRisk, 0);
  console.log(
    `${label}: size cambiate ${changed}/${sized.length} (minori ${smaller}, maggiori ${larger}) | ` +
      `rischio allocato vecchio €${oldRisk.toFixed(0)} nuovo €${newRisk.toFixed(0)} | ` +
      `budget €${(CAPITAL * RISK_PCT) / 100} per trade`
  );
}

reportSizing('barriera raccomandata (1/leva)', emitted, (entry) => entry * (1 - 1 / LEVERAGE));
reportSizing('barriera vicina (meta stop)', emitted, (entry, stop) => {
  const mid = entry + (stop - entry) / 2;
  return +mid.toFixed(4);
});

console.log(
  '\nNota: la barriera raccomandata sta oltre lo stop, quindi il limite e lo stop stesso e la size non cambia. ' +
    'Il cap agisce solo quando la barriera e piu vicina dello stop.'
);
