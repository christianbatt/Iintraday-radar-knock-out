/**
 * Fase 3.1 — predicati quantitativi (score, RVOL, VWAP, ADX, Supertrend, ORB,
 * gap, futures). Test puri su `applyPredicate`: nessun file, nessun server.
 */
import assert from 'node:assert/strict';
import {
  applyPredicate,
  isLearningPredicateId,
  LEARNING_PREDICATE_IDS,
  LEARNING_PREDICATES,
} from '../learningValidator';
import type { TradeJournalEntry } from '../../types/radar';

function trade(over: Partial<TradeJournalEntry> = {}): TradeJournalEntry {
  return {
    id: 'q-1',
    timestamp: '2026-12-01T08:40:00.000Z',
    date: '2026-12-01',
    session: 'EU',
    market: 'EU',
    ticker: 'TEST.MI',
    direction: 'LONG',
    strategy: 'ORB',
    entryPrice: 100,
    exitPrice: 101,
    stopLoss: 99,
    target1: 101,
    pnlEur: 100,
    rMultiple: 1,
    outcome: 'WIN',
    status: 'CLOSED',
    notes: '',
    isPaper: false,
    ...over,
  };
}

// ---- 1. La famiglia contiene i 14 storici + 21 quantitativi.
const EXTENDED_IDS = [
  'SCORE_ABOVE_40', 'SCORE_ABOVE_50', 'SCORE_ABOVE_60', 'SCORE_BELOW_50',
  'RVOL_ABOVE_1_0', 'RVOL_ABOVE_1_2', 'RVOL_BELOW_1_2',
  'VWAP_ABOVE', 'VWAP_BELOW',
  'ADX_ABOVE_25', 'ADX_BELOW_20',
  'ST_UP', 'ST_DOWN',
  'ORB_BREAKOUT_HIGH', 'ORB_BREAKOUT_LOW', 'ORB_INSIDE',
  'GAP_ABOVE_0_5', 'GAP_ABOVE_1_0', 'GAP_BELOW_0_5',
  'FUTURES_ALIGNED', 'FUTURES_OPPOSED',
] as const;

assert.equal(EXTENDED_IDS.length, 21);
const EXTENDED: string[] = [...EXTENDED_IDS];
for (const id of EXTENDED) {
  assert.ok(isLearningPredicateId(id), `${id} deve essere nell'enum`);
  assert.ok(LEARNING_PREDICATE_IDS.includes(id), `${id} deve stare in LEARNING_PREDICATE_IDS`);
}
assert.equal(LEARNING_PREDICATE_IDS.length, 14 + 21, 'famiglia = 14 storici + 21 quantitativi');
assert.equal(new Set(LEARNING_PREDICATE_IDS).size, LEARNING_PREDICATE_IDS.length, 'nessun id duplicato');
assert.equal(LEARNING_PREDICATES.SCORE_ABOVE_40, 'SCORE_ABOVE_40', 'chiave e valore coincidono');

// ---- 2. Soglie: vero sopra, falso alla soglia e sotto.
const thresholdCases: Array<[string, keyof TradeJournalEntry, number | string, number | string]> = [
  ['SCORE_ABOVE_40', 'score', 41, 40],
  ['SCORE_ABOVE_50', 'score', 51, 50],
  ['SCORE_ABOVE_60', 'score', 61, 60],
  ['SCORE_BELOW_50', 'score', 49, 50],
  ['RVOL_ABOVE_1_0', 'rvol', 1.01, 1.0],
  ['RVOL_ABOVE_1_2', 'rvol', 1.21, 1.2],
  ['RVOL_BELOW_1_2', 'rvol', 1.19, 1.2],
  ['ADX_ABOVE_25', 'adx', 25.1, 25],
  ['ADX_BELOW_20', 'adx', 19.9, 20],
  ['GAP_ABOVE_0_5', 'gapPercent', 0.51, 0.5],
  ['GAP_ABOVE_1_0', 'gapPercent', 1.01, 1.0],
  ['GAP_BELOW_0_5', 'gapPercent', 0.49, 0.5],
];
for (const [id, field, inside, boundary] of thresholdCases) {
  const pass = trade({ [field]: inside } as Partial<TradeJournalEntry>);
  const fail = trade({ [field]: boundary } as Partial<TradeJournalEntry>);
  assert.equal(applyPredicate(pass, id), true, `${id} deve passare con ${field}=${String(inside)}`);
  assert.equal(applyPredicate(fail, id), false, `${id} non deve passare con ${field}=${String(boundary)}`);
}

// ---- 3. Predicati a segno e a uguaglianza.
assert.equal(applyPredicate(trade({ vwapDist: 0.4 }), 'VWAP_ABOVE'), true);
assert.equal(applyPredicate(trade({ vwapDist: 0 }), 'VWAP_ABOVE'), false, 'zero non e sopra');
assert.equal(applyPredicate(trade({ vwapDist: -0.4 }), 'VWAP_BELOW'), true);
assert.equal(applyPredicate(trade({ vwapDist: 0 }), 'VWAP_BELOW'), false);
assert.equal(applyPredicate(trade({ supertrendDir: 1 }), 'ST_UP'), true);
assert.equal(applyPredicate(trade({ supertrendDir: 0 }), 'ST_UP'), false, 'piatto non e su');
assert.equal(applyPredicate(trade({ supertrendDir: -1 }), 'ST_DOWN'), true);
assert.equal(applyPredicate(trade({ orbBreakout: 'HIGH' }), 'ORB_BREAKOUT_HIGH'), true);
assert.equal(applyPredicate(trade({ orbBreakout: 'INSIDE' }), 'ORB_BREAKOUT_HIGH'), false);
assert.equal(applyPredicate(trade({ orbBreakout: 'INSIDE' }), 'ORB_INSIDE'), true);
assert.equal(applyPredicate(trade({ direction: 'LONG', futuresDir: 'LONG' }), 'FUTURES_ALIGNED'), true);
assert.equal(applyPredicate(trade({ direction: 'LONG', futuresDir: 'SHORT' }), 'FUTURES_ALIGNED'), false);
assert.equal(applyPredicate(trade({ direction: 'LONG', futuresDir: 'SHORT' }), 'FUTURES_OPPOSED'), true);
assert.equal(applyPredicate(trade({ direction: 'LONG', futuresDir: null }), 'FUTURES_OPPOSED'), false, 'futures assenti => false');

// ---- 4. Campi mancanti o non numerici: false, mai eccezione.
const bare = trade();
for (const id of EXTENDED_IDS) {
  assert.equal(applyPredicate(bare, id), false, `${id} con campo assente deve dare false`);
}
const dirty = trade({
  score: Number.NaN,
  rvol: Number.POSITIVE_INFINITY,
  vwapDist: 'alto' as unknown as number,
  adx: null as unknown as number,
  gapPercent: '0.9' as unknown as number,
});
const DIRTY_IDS: string[] = ['SCORE_ABOVE_40', 'RVOL_ABOVE_1_0', 'VWAP_ABOVE', 'ADX_ABOVE_25', 'GAP_ABOVE_0_5'];
for (const id of DIRTY_IDS) {
  assert.equal(applyPredicate(dirty, id), false, `${id} con valore non finito deve dare false`);
}

// ---- 5. Predicato sconosciuto e input non valido: false.
assert.equal(applyPredicate(trade(), 'SCORE_ABOVE_999'), false);
assert.equal(applyPredicate(trade(), 'predicato libero'), false);
assert.equal(applyPredicate(null as unknown as TradeJournalEntry, 'SCORE_ABOVE_40'), false);
assert.equal(applyPredicate(undefined as unknown as TradeJournalEntry, 'ST_UP'), false);

console.log('Test predicati estesi (5 gruppi, 21 nuovi predicati): PASS');
