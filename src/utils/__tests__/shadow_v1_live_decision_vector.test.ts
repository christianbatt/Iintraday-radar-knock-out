/**
 * Test del vettore di decisione del setup emesso (score, componenti, gate,
 * catalizzatore).
 *
 * Il caso che conta e' la catena reale: `buildExecutionSetup` -> setup emesso ->
 * payload del ponte -> validazione del collector -> record V1-live su disco. Se
 * il vettore si perde in un passaggio, l'esito non e' piu' riconducibile alla
 * decisione e il log non serve.
 *
 * Uso: npx tsx src/utils/__tests__/shadow_v1_live_decision_vector.test.ts
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildExecutionSetup,
  calculateCandidateScore,
  DEFAULT_SYSTEM_PARAMETERS,
} from '../calculator';
import {
  buildShadowV1LiveDecisionVector,
  sanitizeShadowV1LiveDecisionVector,
  SHADOW_V1_LIVE_DECISION_MAX_COMPONENTS,
} from '../shadowV1LiveDecisionVector';
import { buildShadowV1LivePayload } from '../shadowV1LiveBridge';
import { parseObservePayload } from '../../server/shadowV1LiveCollector';
import {
  loadRecords,
  observationFromResult,
  upsertObservation,
  writeRecordsAtomic,
  type PersistedShadowV1LiveRecord,
  type ShadowV1LiveObservation,
} from '../../server/shadowV1LiveStore';
import type { ShadowV1LiveResult } from '../../knowledge/shadowV1Live';
import type {
  ExecutionSetup,
  RawQuoteData,
  ScoredCandidate,
  ShadowV1LiveDecisionVector,
} from '../../types/radar';

const US_NOW = new Date('2026-10-26T10:00:00-04:00');
const ISO = US_NOW.toISOString();

function quote(overrides: Partial<RawQuoteData> = {}): RawQuoteData {
  const base: RawQuoteData = {
    ticker: 'AAPL',
    name: 'Apple',
    market: 'US',
    currency: 'USD',
    prevClose: 99.0,
    currentPrice: 100.1,
    preMarketPrice: 100.0,
    prevHigh: 99.5,
    prevLow: 98.0,
    preMarketHigh: 100.0,
    preMarketLow: 99.5,
    todayOpen: 100.0,
    todayHigh: 100.1,
    todayLow: 99.9,
    vwap: 100.0,
    ema20Daily: 98.0,
    avgVolume20d: 250_000,
    preMarketVolume: 50_000,
    atr14: 1.3,
    adr14: 10.0,
    liqEur20d: 5_000_000,
    completedBarsCount: 20,
    orbHigh: 100.0,
    orbLow: 98.699599,
    T: 100.0,
    E: 100.0,
    S: 98.5,
    orbBreakoutTime: new Date('2026-10-26T09:30:00-04:00').toISOString(),
    gapPercent: 1.01,
    rvol: 1.5,
    rvol20m: 1.2,
    rsi14: 55,
    rsi5m: 55,
    orderFlow: null,
    setupIndicators: {
      barsUsed: 120,
      atr: { value: 1.3, status: 'OK', reason: null },
      supertrend: { status: 'OK', reason: null, direction: 1, barsSinceFlip: 2, value: 99.5 },
      adx: { status: 'OK', reason: null, value: 28, plusDI: 30, minusDI: 12 },
      stochRsi: { status: 'OK', reason: null, k: 45, d: 40, lastCross: 'LONG', barsSinceCross: 1 },
      psar: { status: 'OK', reason: null, value: 99.2, direction: 1, barsSinceFlip: 4 },
    },
    vwapState: {
      state: 'ABOVE',
      distAtr: 0.5,
      slopeAtr: 0.1,
      coverage: 1,
      volumeRatio: 2.1,
      flags: [],
      vwapLevel: 100,
    },
    timestamp: ISO,
    source: 'shadow_v1_live_decision_vector fixture',
  };
  return { ...base, ...overrides };
}

function emittedSetup(): ExecutionSetup {
  const cand: ScoredCandidate = {
    quote: quote(),
    score: calculateCandidateScore(quote(), 0.3, null),
    rank: 1,
  };
  const setup = buildExecutionSetup(cand, null, 'US', DEFAULT_SYSTEM_PARAMETERS, {
    currentTime: US_NOW,
  });
  assert.equal(setup.decision, 'TRADE', 'il fixture deve emettere un setup');
  return setup;
}

const VECTOR: ShadowV1LiveDecisionVector = {
  v: 1,
  score: 61,
  minScore: 58,
  components: { gapScore: 22, rvolScore: 18, levelScore: 9 },
  gates: { G8: true, G11: true, G9: true },
  catalyst: {
    decisione: 'TRADE',
    newsBonusScore: 11,
    confidenza: 72,
    vetoReason: null,
    vetoSource: 'deterministic',
  },
};

function observation(over: Partial<ShadowV1LiveObservation> = {}): ShadowV1LiveObservation {
  return {
    key: 'AAPL|100|98.5|2026-03-16',
    ticker: 'AAPL',
    market: 'US',
    direction: 'LONG',
    entry: 100,
    stop: 98.5,
    target: 108,
    decidedAtMs: Date.UTC(2026, 2, 16, 14, 0, 0),
    sessionCloseMs: Date.UTC(2026, 2, 16, 20, 0, 0),
    status: 'PENDING_FILL',
    r: null,
    reason: null,
    fillBarTs: null,
    exitBarTs: null,
    exitPrice: null,
    ...over,
  };
}

const RESULT: ShadowV1LiveResult = {
  status: 'PENDING_FILL',
  key: 'AAPL|100|98.5|2026-03-16',
  r: null,
  reason: null,
  fillBarTs: null,
  exitBarTs: null,
  exitPrice: null,
} as unknown as ShadowV1LiveResult;

// --- 1. Dal setup reale -------------------------------------------------------

test('buildExecutionSetup: il setup emesso porta score, componenti, gate e soglia', () => {
  const setup = emittedSetup();
  const vector = setup.decisionVector;
  assert.ok(vector, 'il setup emesso deve avere il vettore di decisione');
  assert.equal(vector.v, 1);
  assert.equal(vector.score, setup.gateResults ? calculateCandidateScore(quote(), 0.3, null).total : null);
  assert.equal(vector.minScore, DEFAULT_SYSTEM_PARAMETERS.minScoreUSA);
  assert.equal(vector.gates.G8, true);
  assert.equal(vector.gates.G11, true);
  assert.ok(Object.keys(vector.components).length > 0, 'i componenti dello score non devono sparire');
  // Il breakdown reale usa le chiavi brevi della mappa esplicita (`gap`, `rvol`, ...).
  assert.equal(typeof vector.components.gap, 'number');
  assert.equal(typeof vector.components.levels, 'number');
  assert.equal(vector.catalyst, null, 'senza catalizzatore il vettore non ne inventa uno');
});

test('buildExecutionSetup: un setup bloccato registra anche il gate fallito', () => {
  const euQuote = quote({ ticker: 'TEST.MI', market: 'EU', currency: 'EUR' });
  const cand: ScoredCandidate = {
    quote: euQuote,
    score: calculateCandidateScore(euQuote, 0.3, null),
    rank: 1,
  };
  // Stop all'1,50%: la griglia EU parte da 10x, quindi G8 blocca.
  const setup = buildExecutionSetup(cand, null, 'EU', DEFAULT_SYSTEM_PARAMETERS, {
    currentTime: new Date('2026-10-26T09:40:00+01:00'),
  });
  assert.equal(setup.decision, 'NESSUN_TRADE');
  assert.equal(setup.blockedGate, 'G8');
  assert.ok(setup.decisionVector, 'anche il log del bloccato usa lo stesso vettore');
  assert.equal(setup.decisionVector?.gates.G8, false);
});

// --- 2. Costruzione e risanamento --------------------------------------------

test('builder: catalizzatore registrato nei soli campi dichiarati', () => {
  const vector = buildShadowV1LiveDecisionVector({
    score: 61,
    minScore: 58,
    breakdown: {
      gapScore: 22,
      rvolScore: 18,
      liquidityScore: 0,
      futuresScore: 5,
      levelScore: 9,
      total: 61,
      details: [],
    },
    gateResults: {
      G8: { passed: true, label: 'Stop' },
      G11: { passed: false, label: 'Score', message: 'PUNTEGGIO SOTTO SOGLIA' },
    },
    catalyst: {
      decisione: 'TRADE',
      direzione: 'LONG',
      catalizzatore: 'guidance alzata',
      punti_a_favore: [],
      rischi: [],
      condizioni_invalidazione: [],
      fonti: [],
      newsBonusScore: 12,
      confidenza: 70,
      vetoReason: 'COUNTER_REGIME',
      vetoSource: 'deterministic',
    },
  });
  assert.ok(vector);
  assert.deepEqual(vector.components, { gapScore: 22, rvolScore: 18, liquidityScore: 0, futuresScore: 5, levelScore: 9 });
  assert.deepEqual(vector.gates, { G8: true, G11: false });
  assert.deepEqual(vector.catalyst, {
    decisione: 'TRADE',
    newsBonusScore: 12,
    confidenza: 70,
    vetoReason: 'COUNTER_REGIME',
    vetoSource: 'deterministic',
  });
});

test('sanitizer: scarta chiavi e valori invalidi, limita il numero di componenti', () => {
  const many: Record<string, unknown> = {};
  for (let i = 0; i < SHADOW_V1_LIVE_DECISION_MAX_COMPONENTS + 10; i += 1) many[`c${i}`] = i;

  const vector = sanitizeShadowV1LiveDecisionVector({
    score: '61',
    minScore: Number.NaN,
    components: { ok: 7, '__proto__': 1, constructor: 2, 'a b': 3, inf: Infinity, ...many },
    gates: { G1: 'yes', G2: true, 'bad key': false },
    catalyst: { decisione: 'FORSE', newsBonusScore: 999 },
  });
  assert.ok(vector);
  assert.equal(vector.score, null, 'una stringa non diventa un numero');
  assert.equal(vector.minScore, null, 'NaN non viene registrato');
  assert.equal(Object.keys(vector.components).length, SHADOW_V1_LIVE_DECISION_MAX_COMPONENTS);
  assert.equal(Object.prototype.hasOwnProperty.call(vector.components, '__proto__'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(vector.components, 'constructor'), false);
  assert.equal(vector.components.ok, 7);
  assert.equal(Object.prototype.hasOwnProperty.call(vector.components, 'inf'), false);
  assert.deepEqual(vector.gates, { G2: true });
  assert.deepEqual(vector.catalyst, { decisione: null, newsBonusScore: 100, confidenza: null, vetoReason: null, vetoSource: null });
});

test('sanitizer: nessun dato utile => nessun vettore (campo omesso, non oggetto vuoto)', () => {
  assert.equal(sanitizeShadowV1LiveDecisionVector(null), null);
  assert.equal(sanitizeShadowV1LiveDecisionVector([]), null);
  assert.equal(sanitizeShadowV1LiveDecisionVector({ score: null, components: {}, gates: {} }), null);
});

// --- 3. Payload del ponte ----------------------------------------------------

test('ponte: il payload porta il vettore quando il setup lo ha', () => {
  const payload = buildShadowV1LivePayload({
    ...emittedSetup(),
    decisionVector: VECTOR,
  } as ExecutionSetup);
  assert.ok(payload);
  assert.deepEqual(payload.decisionVector, VECTOR);
  const body = JSON.parse(JSON.stringify(payload)) as Record<string, unknown>;
  assert.deepEqual(Object.keys(body).sort(), [
    'calculatedAt',
    'decisionVector',
    'direction',
    'entry',
    'market',
    'selectedLeverage',
    'stop',
    'target',
    'ticker',
  ]);
});

test('ponte: senza vettore il payload resta quello di prima', () => {
  const payload = buildShadowV1LivePayload({
    ...emittedSetup(),
    decisionVector: null,
  } as ExecutionSetup);
  assert.ok(payload);
  assert.equal('decisionVector' in payload, false);
});

// --- 4. Collector: validazione e persistenza ---------------------------------

test('collector: parse accetta il vettore e risanizza un campo malformato', () => {
  const ok = parseObservePayload(
    {
      ticker: 'AAPL',
      market: 'US',
      direction: 'LONG',
      entry: 100,
      stop: 95,
      target: 108,
      calculatedAt: ISO,
      decisionVector: VECTOR,
    },
    US_NOW.getTime()
  );
  assert.equal(ok.ok, true);
  assert.ok(ok.ok && ok.value.decisionVector);
  assert.deepEqual(ok.ok && ok.value.decisionVector, VECTOR);

  const bad = parseObservePayload(
    {
      ticker: 'AAPL',
      market: 'US',
      direction: 'LONG',
      entry: 100,
      stop: 95,
      target: 108,
      calculatedAt: ISO,
      decisionVector: { score: 'alto', gates: 'no' },
    },
    US_NOW.getTime()
  );
  assert.equal(bad.ok, true, 'un vettore invalido non fa fallire l\'osservazione');
  assert.equal(bad.ok && bad.value.decisionVector, null);
});

test('collector: il vettore entra nel record nuovo e si legge da disco', () => {
  const observationWithVector = observation({ decisionVector: VECTOR });
  const fromResult = observationFromResult(observationWithVector, RESULT);
  assert.ok(fromResult);
  assert.deepEqual(fromResult.decisionVector, VECTOR);

  const inserted = upsertObservation([], fromResult, observationWithVector.decidedAtMs + 1000);
  assert.equal(inserted.changed, true);
  assert.deepEqual(inserted.records[0].decisionVector, VECTOR);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v1livedecision-'));
  try {
    const file = path.join(dir, 'signals.jsonl');
    const written = writeRecordsAtomic(file, inserted.records);
    assert.equal(written.ok, true);
    const loaded = loadRecords(file);
    assert.equal(loaded.skipped, 0);
    assert.equal(loaded.records.length, 1);
    assert.deepEqual(loaded.records[0].decisionVector, VECTOR);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('collector: un record non terminale senza vettore lo riceve alla prima osservazione che lo porta', () => {
  const base: PersistedShadowV1LiveRecord = {
    v: 1,
    key: 'AAPL|100|98.5|2026-03-16',
    ticker: 'AAPL',
    market: 'US',
    direction: 'LONG',
    entry: 100,
    stop: 98.5,
    target: 108,
    decidedAtMs: Date.UTC(2026, 2, 16, 14, 0, 0),
    sessionCloseMs: Date.UTC(2026, 2, 16, 20, 0, 0),
    firstSeenAtMs: Date.UTC(2026, 2, 16, 14, 1, 0),
    status: 'PENDING_FILL',
    r: null,
    reason: null,
    fillBarTs: null,
    exitBarTs: null,
    exitPrice: null,
    moduleVersion: 'shadowV1Live@3',
    updatedAtMs: Date.UTC(2026, 2, 16, 14, 1, 0),
  };
  const observationWithVector = observation({ decisionVector: VECTOR });
  const backfilled = upsertObservation([base], observationWithVector, base.updatedAtMs + 1000);
  assert.equal(backfilled.changed, true);
  assert.deepEqual(backfilled.records[0].decisionVector, VECTOR);

  // Terminale: immutabile, il vettore non viene aggiunto ne' sovrascritto.
  const closed: PersistedShadowV1LiveRecord = { ...base, status: 'STOP', r: -1 };
  const after = upsertObservation([closed], observationWithVector, base.updatedAtMs + 2000);
  assert.equal(after.changed, false);
  assert.equal(after.records[0].decisionVector, undefined);
});

test('collector: il vettore non viene sovrascritto da uno diverso', () => {
  const base: PersistedShadowV1LiveRecord = {
    v: 1,
    key: 'AAPL|100|98.5|2026-03-16',
    ticker: 'AAPL',
    market: 'US',
    direction: 'LONG',
    entry: 100,
    stop: 98.5,
    target: 108,
    decidedAtMs: Date.UTC(2026, 2, 16, 14, 0, 0),
    sessionCloseMs: Date.UTC(2026, 2, 16, 20, 0, 0),
    firstSeenAtMs: Date.UTC(2026, 2, 16, 14, 1, 0),
    status: 'OPEN',
    r: null,
    reason: null,
    fillBarTs: Date.UTC(2026, 2, 16, 14, 5, 0),
    exitBarTs: null,
    exitPrice: null,
    moduleVersion: 'shadowV1Live@3',
    decisionVector: VECTOR,
    updatedAtMs: Date.UTC(2026, 2, 16, 14, 1, 0),
  };
  const other: ShadowV1LiveDecisionVector = { ...VECTOR, score: 48 };
  const updated = upsertObservation(
    [base],
    observation({ status: 'OPEN', fillBarTs: base.fillBarTs, decisionVector: other }),
    base.updatedAtMs + 1000
  );
  assert.equal(updated.changed, false);
  assert.deepEqual(updated.records[0].decisionVector, VECTOR);
});
