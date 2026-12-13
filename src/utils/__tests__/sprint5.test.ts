/**
 * Sprint 5 — test delle tre opzioni nuove, senza dati di mercato e senza rete.
 *
 * 5.1 pullback: regime, profondita', conferma Order Flow, geometria del setup.
 * 5.2 KO sizing: la size si ferma al primo dei due livelli (stop o barriera).
 * 5.3 target dinamici: soglie ADX e derivazione di T2.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildExecutionSetup,
  buildPullbackSetup,
  calculateKnockOutSafety,
  closeLocationValue,
  emaOfCloses,
  getDynamicT1,
  getDynamicT2,
  type PullbackBar,
  type PullbackParams,
} from '../calculator';
import { TRADING_PARAMS } from '../../config/tradingParams';
import type { ExecutionSetup, RawQuoteData, ScoredCandidate, SetupIndicators } from '../../types/radar';

// ------------------------------------------------------------------ fixtures --
function makeQuote(overrides: Partial<RawQuoteData> = {}): RawQuoteData {
  return {
    ticker: 'SAP.DE',
    name: 'SAP',
    market: 'EU',
    currency: 'EUR',
    prevClose: 98.0,
    currentPrice: 99.9,
    preMarketPrice: 99.9,
    prevHigh: 98.5,
    prevLow: 97.5,
    preMarketHigh: 99.6,
    preMarketLow: 98.0,
    preMarketVolume: 120_000,
    todayOpen: 98.1,
    todayHigh: 99.9,
    todayLow: 98.0,
    vwap: 99.5,
    avgVolume20d: 5_000_000,
    atr14: 0.5,
    adr14: 4.0,
    liqEur20d: 500_000_000,
    orbHigh: 99.8,
    orbLow: 99.2,
    completedBarsCount: 20,
    gapPercent: 0.1,
    rvol: 1.6,
    timestamp: '2026-12-01T09:30:00.000Z',
    source: 'test',
    ...overrides,
  };
}

function makeCand(overrides: Partial<RawQuoteData> = {}): ScoredCandidate {
  return {
    quote: makeQuote(overrides),
    score: {
      gapScore: 14,
      rvolScore: 18,
      liquidityScore: 0,
      futuresScore: 11,
      levelScore: 6,
      vwapScore: 15,
      supertrendScore: 12,
      adxScore: 7,
      stochRsiScore: 9,
      total: 92,
      details: [],
    },
    rank: 1,
  };
}

function indicators(adx: number | null, supertrendDirection: 1 | -1 | 0): SetupIndicators {
  return {
    barsUsed: 80,
    atr: { value: 0.5, status: 'OK', reason: null },
    supertrend: { status: 'OK', reason: null, direction: supertrendDirection, barsSinceFlip: 3, value: 99 },
    adx: { status: adx === null ? 'UNKNOWN' : 'OK', reason: adx === null ? 'INSUFFICIENT_BARS' : null, value: adx, plusDI: 25, minusDI: 15 },
    stochRsi: { status: 'OK', reason: null, k: 55, d: 50, lastCross: 'LONG', barsSinceCross: 2 },
    psar: { status: 'OK', reason: null, value: 98.9, direction: 1, barsSinceFlip: 5 },
  };
}

const PULLBACK_PARAMS: PullbackParams = {
  maxDepthPct: TRADING_PARAMS.PULLBACK_MAX_DEPTH_PCT,
  minOrderFlow: TRADING_PARAMS.PULLBACK_MIN_OF_CONF,
  useEma9: TRADING_PARAMS.PULLBACK_USE_EMA9,
  lookbackBars: TRADING_PARAMS.PULLBACK_LOOKBACK_BARS,
  levelAtr: TRADING_PARAMS.PULLBACK_LEVEL_ATR,
};

/** Serie in trend up che ritraccia sulla VWAP 99.5 e chiude sul massimo. */
function pullbackBars(): PullbackBar[] {
  const bars: PullbackBar[] = [];
  for (let i = 0; i < 40; i += 1) {
    const c = 98 + i * (1.9 / 39);
    bars.push({ t: 1_760_000_000 + i * 300, o: c - 0.02, h: c + 0.05, l: c - 0.05, c, v: 1000 });
  }
  bars[37] = { t: 1_760_000_000 + 37 * 300, o: 99.72, h: 99.75, l: 99.5, c: 99.62, v: 900 };
  bars[38] = { t: 1_760_000_000 + 38 * 300, o: 99.62, h: 99.7, l: 99.52, c: 99.66, v: 900 };
  bars[39] = { t: 1_760_000_000 + 39 * 300, o: 99.66, h: 99.9, l: 99.55, c: 99.9, v: 1200 };
  return bars;
}

/** Stesso numero di barre, ma senza trend: prezzo piatto intorno a 99.5. */
function flatBars(): PullbackBar[] {
  const bars: PullbackBar[] = [];
  for (let i = 0; i < 40; i += 1) {
    const c = 99.5 + (i % 2 === 0 ? 0.02 : -0.02);
    bars.push({ t: 1_760_000_000 + i * 300, o: c, h: c + 0.02, l: c - 0.02, c, v: 1000 });
  }
  return bars;
}

function withParams<T>(overrides: Record<string, unknown>, fn: () => T): T {
  const store = TRADING_PARAMS as unknown as Record<string, unknown>;
  const saved = new Map<string, unknown>();
  for (const key of Object.keys(overrides)) {
    saved.set(key, store[key]);
    store[key] = overrides[key];
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of saved) store[key] = value;
  }
}

function setupForKo(): ExecutionSetup {
  return {
    candidate: makeQuote({ currentPrice: 1000 }),
    decision: 'TRADE',
    direction: 'LONG',
    strategy: 'Opening Range Breakout (5m / 15m)',
    triggerLevel: 1000,
    entryLevel: 1000,
    vwapCondition: 'sopra',
    volumeCondition: 'ok',
    stopLossLevel: 990,
    target1Level: 1015,
    target2Level: 1030,
    riskRewardRatio: 1.5,
    invalidationConditions: [],
    cutoffTime: '11:30',
    catalystAnalysis: null,
  };
}

// ------------------------------------------------------- 5.1 pullback: helper --
test('pullback: EMA e CLV sono calcolati sui valori attesi', () => {
  assert.equal(emaOfCloses([1, 2, 3], 4), null);
  const ema = emaOfCloses([1, 2, 3, 4, 5], 3);
  assert.ok(ema !== null && ema > 3 && ema < 5);
  assert.equal(closeLocationValue({ h: 10, l: 8, c: 10 }), 1);
  assert.equal(closeLocationValue({ h: 10, l: 8, c: 8 }), -1);
  assert.equal(closeLocationValue({ h: 10, l: 10, c: 10 }), 0);
});

test('pullback: trend up con ritracciamento su VWAP e CLV positivo -> setup LONG', () => {
  const setup = buildPullbackSetup(makeCand(), pullbackBars(), PULLBACK_PARAMS);
  assert.ok(setup !== null, 'il setup deve esistere');
  assert.equal(setup.direction, 'LONG');
  assert.equal(setup.regime, 'TREND_UP');
  assert.equal(setup.pullbackLevel, 99.5);
  assert.equal(setup.ofConfirmation, true);
  assert.equal(setup.entryLevel, 99.9);
  assert.equal(setup.stopLossLevel, +(99.5 * (1 - TRADING_PARAMS.STOP_BUF)).toFixed(6));
  assert.ok(setup.stopLossLevel < setup.entryLevel);
  assert.ok(setup.target1Level > setup.entryLevel && setup.target2Level > setup.target1Level);
  assert.ok(setup.pullbackDepth <= TRADING_PARAMS.PULLBACK_MAX_DEPTH_PCT);
});

test('pullback: senza trend (regime RANGE) nessun setup', () => {
  assert.equal(buildPullbackSetup(makeCand({ vwap: 99.5 }), flatBars(), PULLBACK_PARAMS), null);
});

test('pullback: profondita oltre il limite -> nessun setup', () => {
  const shallow = { ...PULLBACK_PARAMS, maxDepthPct: 0.1 };
  assert.equal(buildPullbackSetup(makeCand(), pullbackBars(), shallow), null);
});

test('pullback: barra di conferma senza aggressione (CLV basso) -> nessun setup', () => {
  const bars = pullbackBars();
  bars[39] = { ...bars[39], o: 99.9, h: 99.9, l: 99.55, c: 99.56 };
  assert.equal(buildPullbackSetup(makeCand(), bars, PULLBACK_PARAMS), null);
});

test('pullback: Supertrend contrario alla direzione -> regime RANGE', () => {
  const cand = makeCand({ setupIndicators: indicators(30, -1) });
  assert.equal(buildPullbackSetup(cand, pullbackBars(), PULLBACK_PARAMS), null);
});

// --------------------------------------------- 5.1 pullback: pipeline reale ---
test('buildExecutionSetup: con PULLBACK_ENABLED e barre valide entra sul ritracciamento', () => {
  const setup = withParams({ PULLBACK_ENABLED: true }, () =>
    buildExecutionSetup(makeCand(), null, 'EU', undefined, {
      currentTime: new Date('2026-12-01T09:30:00Z'),
      pullbackBars: pullbackBars(),
    })
  );
  assert.equal(setup.decision, 'TRADE');
  assert.equal(setup.direction, 'LONG');
  assert.equal(setup.entryLevel, 99.9, 'entry = chiusura della barra di conferma, non il trigger ORB');
  assert.equal(setup.gateResults?.G15?.passed, true);
  assert.ok(setup.stopLossLevel !== null && setup.stopLossLevel < 99.9);
});

test('buildExecutionSetup: con PULLBACK_ENABLED e nessun ritracciamento dichiara G15 e nessun trade', () => {
  const setup = withParams({ PULLBACK_ENABLED: true }, () =>
    buildExecutionSetup(makeCand(), null, 'EU', undefined, {
      currentTime: new Date('2026-12-01T09:30:00Z'),
      pullbackBars: flatBars(),
    })
  );
  assert.equal(setup.decision, 'NESSUN_TRADE');
  assert.equal(setup.blockedGate, 'G15');
  assert.match(setup.reasonNoTrade ?? '', /PULLBACK ASSENTE/);
});

test('buildExecutionSetup: pullback disattivo (default) -> geometria di breakout invariata', () => {
  assert.equal(TRADING_PARAMS.PULLBACK_ENABLED, false);
  const setup = buildExecutionSetup(makeCand(), null, 'EU', undefined, {
    currentTime: new Date('2026-12-01T09:30:00Z'),
    pullbackBars: pullbackBars(),
  });
  assert.equal(setup.entryLevel, 99.8, 'entry = ORB high come prima dello Sprint 5');
  assert.equal(setup.gateResults?.G15, undefined);
});

// ------------------------------------------------------------- 5.2 KO sizing --
test('KO sizing: con la barriera oltre lo stop la size resta quella di prima (limite = stop)', () => {
  const setup = setupForKo();
  const ko = calculateKnockOutSafety(setup, {
    barrierStrike: 980,
    leverage: 10,
    accountCapital: 1000,
    maxRiskPercent: 10,
    ratio: 1,
  });
  // certPrice 20, perdita allo stop 20 * 1% * 10 = 2 -> 100 / 2 = 50
  assert.equal(ko.maxRiskEur, 100);
  assert.equal(ko.suggestedCertificates, 50);
  assert.equal(ko.potentialLossEur, 100);
  assert.equal(ko.riskBreached, false);
});

test('KO sizing: con la barriera dentro lo stop la size si ferma alla barriera', () => {
  const setup = setupForKo();
  const ko = calculateKnockOutSafety(setup, {
    barrierStrike: 995,
    leverage: 10,
    accountCapital: 1000,
    maxRiskPercent: 10,
    ratio: 1,
  });
  // certPrice 5, perdita alla barriera 5 * (5 * 0.95 / 1000) * 10 = 0.2375 -> 421 certificati
  assert.equal(ko.suggestedCertificates, 421);
  assert.ok(ko.suggestedCertificates * 0.2375 <= ko.maxRiskEur, 'la size non supera il budget');
  assert.ok(ko.totalInvestedEur > 0);
});

// ---------------------------------------------------------- 5.3 target dinamici
test('target dinamici: soglie ADX dichiarate', () => {
  assert.equal(getDynamicT1(19.9, 'TREND'), 0);
  assert.equal(getDynamicT1(20, 'TREND'), 0);
  assert.equal(getDynamicT1(20.1, 'TREND'), 1.3);
  assert.equal(getDynamicT1(25, 'TREND'), 1.3);
  assert.equal(getDynamicT1(25.1, 'TREND'), 1.6);
  assert.equal(getDynamicT1(30, 'TREND'), 1.6);
  assert.equal(getDynamicT1(30.1, 'TREND'), 2.0);
  assert.equal(getDynamicT1(35, 'RANGE'), 0);
  assert.equal(getDynamicT1(null, 'TREND'), 0);
});

test('target dinamici: T2 = T1 * 1.75', () => {
  assert.equal(getDynamicT2(1.3), 2.27);
  assert.equal(getDynamicT2(1.6), 2.8);
  assert.equal(getDynamicT2(2.0), 3.5);
});

test('buildExecutionSetup: con target dinamici ADX forte -> T1 a 2R', () => {
  const cand = makeCand({ setupIndicators: indicators(32, 1) });
  const setup = withParams({ DYNAMIC_TARGETS_ENABLED: true }, () =>
    buildExecutionSetup(cand, null, 'EU', undefined, { currentTime: new Date('2026-12-01T09:30:00Z') })
  );
  assert.equal(setup.decision, 'TRADE');
  const entry = setup.entryLevel as number;
  const stop = setup.stopLossLevel as number;
  const risk = Math.abs(entry - stop);
  assert.equal(setup.riskRewardRatio, 2.0);
  assert.equal(setup.target1Level, +(entry + 2.0 * risk).toFixed(4));
  assert.equal(setup.target2Level, +(entry + getDynamicT2(2.0) * risk).toFixed(4));
});

test('buildExecutionSetup: con target dinamici e ADX debole -> nessun trade (G16)', () => {
  const cand = makeCand({ setupIndicators: indicators(18, 1) });
  const setup = withParams({ DYNAMIC_TARGETS_ENABLED: true }, () =>
    buildExecutionSetup(cand, null, 'EU', undefined, { currentTime: new Date('2026-12-01T09:30:00Z') })
  );
  assert.equal(setup.decision, 'NESSUN_TRADE');
  assert.equal(setup.blockedGate, 'G16');
});

test('buildExecutionSetup: target dinamici disattivi (default) -> T1_R fisso', () => {
  assert.equal(TRADING_PARAMS.DYNAMIC_TARGETS_ENABLED, false);
  const cand = makeCand({ setupIndicators: indicators(32, 1) });
  const setup = buildExecutionSetup(cand, null, 'EU', undefined, {
    currentTime: new Date('2026-12-01T09:30:00Z'),
  });
  assert.equal(setup.riskRewardRatio, TRADING_PARAMS.T1_R);
  assert.equal(setup.gateResults?.G16, undefined);
});
