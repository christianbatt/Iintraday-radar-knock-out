/**
 * Sprint 6 — test della mean reversion e dell'interruttore del veto Supertrend.
 * Nessun dato di mercato e nessuna rete.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildExecutionSetup, calculateCandidateScore } from '../calculator';
import { detectMRSetup, vwapAndStd, type MRBar } from '../../strategies/mean_reversion';
import { TRADING_PARAMS } from '../../config/tradingParams';
import type { RawQuoteData, ScoredCandidate, SetupIndicators } from '../../types/radar';

function makeQuote(overrides: Partial<RawQuoteData> = {}): RawQuoteData {
  return {
    ticker: 'SAP.DE',
    name: 'SAP',
    market: 'EU',
    currency: 'EUR',
    prevClose: 99.5,
    currentPrice: 99.98,
    preMarketPrice: 99.98,
    prevHigh: 100.2,
    prevLow: 99.0,
    preMarketHigh: 100.1,
    preMarketLow: 99.7,
    preMarketVolume: 120_000,
    todayOpen: 99.9,
    todayHigh: 100.4,
    todayLow: 99.8,
    vwap: 100,
    avgVolume20d: 5_000_000,
    atr14: 0.3,
    adr14: 4.0,
    liqEur20d: 500_000_000,
    orbHigh: 100.2,
    orbLow: 99.7,
    completedBarsCount: 20,
    gapPercent: 0.4,
    rvol: 1.6,
    timestamp: '2026-12-01T10:30:00.000Z',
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

function indicators(adx: number, supertrendDirection: 1 | -1 | 0): SetupIndicators {
  return {
    barsUsed: 80,
    atr: { value: 0.3, status: 'OK', reason: null },
    supertrend: { status: 'OK', reason: null, direction: supertrendDirection, barsSinceFlip: 4, value: 99.9 },
    adx: { status: 'OK', reason: null, value: adx, plusDI: 18, minusDI: 16 },
    stochRsi: { status: 'OK', reason: null, k: 50, d: 50, lastCross: 'NONE', barsSinceCross: null },
    psar: { status: 'OK', reason: null, value: 99.9, direction: 0, barsSinceFlip: 1 },
  };
}

/** Mercato piatto intorno a 100, ultima barra che rimbalza dalla banda bassa. */
function rangeBars(): MRBar[] {
  const bars: MRBar[] = [];
  for (let i = 0; i < 40; i += 1) {
    const c = 100 + (i % 2 === 0 ? 0.08 : -0.08);
    bars.push({ t: 1_760_000_000 + i * 300, o: c, h: c + 0.05, l: c - 0.05, c, v: 1000 });
  }
  bars[37] = { ...bars[37], l: 99.85, c: 99.92 };
  bars[38] = { ...bars[38], l: 99.88, c: 99.95 };
  bars[39] = { t: bars[39].t, o: 99.95, h: 100.0, l: 99.86, c: 99.98, v: 1200 };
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

// --------------------------------------------------------------- VWAP e sigma --
test('mean reversion: VWAP e deviazione standard dalle barre', () => {
  const flat = Array.from({ length: 5 }, (_, i) => ({ t: i, o: 100, h: 100, l: 100, c: 100, v: 10 }));
  const stats = vwapAndStd(flat);
  assert.ok(stats !== null);
  assert.equal(+stats.vwap.toFixed(6), 100);
  assert.equal(+stats.std.toFixed(6), 0);

  const noVolume = Array.from({ length: 5 }, (_, i) => ({ t: i, o: 100, h: 100, l: 100, c: 100, v: 0 }));
  assert.equal(vwapAndStd(noVolume), null);
});

test('mean reversion: rimbalzo sulla banda bassa in range -> LONG con target VWAP', () => {
  const setup = detectMRSetup(makeCand({ setupIndicators: indicators(15, 0) }), rangeBars());
  assert.ok(setup !== null, 'il setup deve esistere');
  assert.equal(setup.type, 'MEAN_REVERSION');
  assert.equal(setup.direction, 'LONG');
  assert.equal(setup.entryZone, 'LOWER');
  assert.ok(setup.adxConfirm < TRADING_PARAMS.MR_ADX_MAX);
  assert.ok(setup.stopLossLevel < setup.entryLevel);
  assert.equal(setup.target1Level, setup.vwapLevel);
  assert.ok(Math.abs(setup.vwapLevel - 100) < 0.01);
  assert.ok(setup.target2Level > setup.target1Level);
  assert.ok(setup.riskRewardRatio > 0 && setup.riskRewardRatio < 1);
});

test('mean reversion: ADX di trend -> nessun setup', () => {
  assert.equal(detectMRSetup(makeCand({ setupIndicators: indicators(28, 0) }), rangeBars()), null);
});

test('mean reversion: Supertrend contrario non blocca il ritorno (setup contro-trend)', () => {
  const setup = detectMRSetup(makeCand({ setupIndicators: indicators(15, 1) }), rangeBars());
  assert.ok(setup !== null);
  assert.equal(setup.direction, 'LONG');
});

test('mean reversion: nessuna barra tocca la banda -> nessun setup', () => {
  const bars = rangeBars().map((b, i) =>
    i >= 37 ? { ...b, o: 100, h: 100.02, l: 99.98, c: 100 } : b
  );
  assert.equal(detectMRSetup(makeCand({ setupIndicators: indicators(15, 0) }), bars), null);
});

// ------------------------------------------------------------ pipeline reale ---
test('buildExecutionSetup: MR_ENABLED entra sulla banda e usa la VWAP come T1', () => {
  const cand = makeCand({ setupIndicators: indicators(15, 0) });
  const setup = withParams({ MR_ENABLED: true }, () =>
    buildExecutionSetup(cand, null, 'EU', undefined, {
      currentTime: new Date('2026-12-01T10:30:00Z'),
      pullbackBars: rangeBars(),
    })
  );
  assert.equal(setup.decision, 'TRADE');
  assert.equal(setup.direction, 'LONG');
  assert.equal(setup.gateResults?.G17?.passed, true);
  assert.equal(setup.entryLevel, 99.98);
  assert.ok(
    setup.target1Level !== null && Math.abs(setup.target1Level - 100) < 0.01,
    `T1 = VWAP, ottenuto ${String(setup.target1Level)}`
  );
  assert.ok(setup.stopLossLevel !== null && setup.stopLossLevel < 99.9);
});

test('buildExecutionSetup: MR_ENABLED senza banda toccata dichiara G17 e nessun trade', () => {
  const cand = makeCand({ setupIndicators: indicators(28, 1) });
  const setup = withParams({ MR_ENABLED: true }, () =>
    buildExecutionSetup(cand, null, 'EU', undefined, {
      currentTime: new Date('2026-12-01T10:30:00Z'),
      pullbackBars: rangeBars(),
    })
  );
  assert.equal(setup.decision, 'NESSUN_TRADE');
  assert.equal(setup.blockedGate, 'G17');
});

test('buildExecutionSetup: MR disattiva (default) -> nessun gate G17 e entry ORB', () => {
  assert.equal(TRADING_PARAMS.MR_ENABLED, false);
  const cand = makeCand({ setupIndicators: indicators(15, 0) });
  const setup = buildExecutionSetup(cand, null, 'EU', undefined, {
    currentTime: new Date('2026-12-01T10:30:00Z'),
    pullbackBars: rangeBars(),
  });
  assert.equal(setup.gateResults?.G17, undefined);
  assert.equal(setup.entryLevel, 100.2, 'entry = ORB high');
});

// --------------------------------------------- interruttore veto Supertrend ---
test('veto Supertrend: attivo di default, disattivabile con SUPERTREND_VETO_ENABLED', () => {
  assert.equal(TRADING_PARAMS.SUPERTREND_VETO_ENABLED, true);
  const quote = makeQuote({ setupIndicators: indicators(30, -1) });
  const withVeto = calculateCandidateScore(quote, 0.3, null);
  assert.ok(withVeto.vetoReasons?.includes('SUPERTREND_OPPOSED'));

  const withoutVeto = withParams({ SUPERTREND_VETO_ENABLED: false }, () =>
    calculateCandidateScore(quote, 0.3, null)
  );
  assert.ok(!withoutVeto.vetoReasons?.includes('SUPERTREND_OPPOSED'));
});
