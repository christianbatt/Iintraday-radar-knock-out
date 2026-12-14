/**
 * Fase 2.3 — validazione dell'assunzione `counterfactualShared`.
 * Test puri su `checkCounterfactualShared`: nessun file, nessun server.
 */
import assert from 'node:assert/strict';
import { checkCounterfactualShared, type PatternGroup } from '../../../scripts/nightly_learning';
import type { ExcludedSetupRecord } from '../../types/radar';

function excluded(id: string, r: number, gate: string | undefined, outcome: ExcludedSetupRecord['outcomeStatus'] = 'THEORETICAL_PROFIT'): ExcludedSetupRecord {
  return {
    id,
    ticker: 'TEST.MI',
    name: 'Test',
    market: 'EU',
    currency: 'EUR',
    sessionDate: '2026-12-01',
    timestamp: '2026-12-01T08:00:00.000Z',
    score: 40,
    gapPercent: 1,
    rvol: 1.2,
    rsi: 50,
    atr: 0.1,
    primaryReasonCategory: 'SCORE_BELOW_MIN',
    primaryReasonLabel: 'test',
    detail: 'test',
    direction: 'LONG',
    initialPrice: 10,
    entryTrigger: 10,
    stopLoss: 9.9,
    target1: 10.2,
    riskDist: 0.1,
    outcomeStatus: outcome,
    theoreticalRMultiple: r,
    counterfactualR: r,
    ...(gate ? { blockedGate: gate } : {}),
  };
}

function group(topic: string, contextKey: string, records: ExcludedSetupRecord[]): PatternGroup {
  return { trades: [], excluded: records, topic, market: 'EU', contextKey };
}

// 1. Due topic della stessa chiave con lo stesso insieme: condivisi.
const shared = checkCounterfactualShared([
  group('TOPIC_A', 'EU_LONG_MORNING', [excluded('a', 1.6, 'G4'), excluded('b', -1, 'G11')]),
  group('TOPIC_B', 'EU_LONG_MORNING', [excluded('b', -1, 'G11'), excluded('a', 1.6, 'G4')]),
]);
assert.equal(shared.shared, true, 'stesso insieme in ordine diverso resta condiviso');
assert.equal(shared.contexts.length, 1);
assert.equal(shared.contexts[0].uniqueSets, 1);
assert.equal(shared.contexts[0].topics, 2);
assert.deepEqual(shared.contexts[0].diffs, []);

// 2. Insiemi diversi: non condivisi, con dettaglio su chi manca.
const different = checkCounterfactualShared([
  group('TOPIC_A', 'EU_LONG_MORNING', [excluded('a', 1.6, 'G4')]),
  group('TOPIC_B', 'EU_LONG_MORNING', [excluded('a', 1.6, 'G4'), excluded('c', -1, 'G8')]),
]);
assert.equal(different.shared, false);
assert.equal(different.contexts[0].uniqueSets, 2);
assert.equal(different.contexts[0].identical, false);
assert.ok(different.contexts[0].diffs.length === 1);
assert.match(different.contexts[0].diffs[0], /in piu=\[c\]/);

// 3. Stesso id ma gate o R diversi: sono insiemi diversi, non basta l'id.
const sameIdDifferentGate = checkCounterfactualShared([
  group('TOPIC_A', 'US_SHORT_AFTERNOON', [excluded('a', 1.6, 'G4')]),
  group('TOPIC_B', 'US_SHORT_AFTERNOON', [excluded('a', 1.6, 'G11')]),
]);
assert.equal(sameIdDifferentGate.shared, false, 'gate diverso = insieme diverso');

const sameIdDifferentR = checkCounterfactualShared([
  group('TOPIC_A', 'US_SHORT_AFTERNOON', [excluded('a', 1.6, 'G4')]),
  group('TOPIC_B', 'US_SHORT_AFTERNOON', [excluded('a', 0.4, 'G4')]),
]);
assert.equal(sameIdDifferentR.shared, false, 'R diverso = insieme diverso');

// 4. Chiavi diverse non si confrontano fra loro; un topic solo e' sempre coerente.
const twoContexts = checkCounterfactualShared([
  group('TOPIC_A', 'EU_LONG_MORNING', [excluded('a', 1.6, 'G4')]),
  group('TOPIC_C', 'EU_SHORT_MORNING', [excluded('b', -1, 'G11')]),
]);
assert.equal(twoContexts.shared, true);
assert.equal(twoContexts.contexts.length, 2);
assert.equal(twoContexts.contexts.every((context) => context.identical), true);

// 5. Nessun gruppo: condiviso per definizione (niente da confrontare).
const empty = checkCounterfactualShared([]);
assert.equal(empty.shared, true);
assert.equal(empty.contexts.length, 0);

console.log('Test counterfactualShared (5 casi): PASS');
