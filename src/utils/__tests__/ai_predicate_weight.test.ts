/**
 * Peso additivo del predicato (punto 7.2).
 *
 * Le condizioni del flag sono deliberatamente rigide e tutte verificate qui:
 * a flag spento l'output non cambia (stesso oggetto di punteggio), a flag acceso
 * pesa solo una regola attiva il cui predicato descrive il candidato e ha un
 * lift con intervallo sopra zero. Il tetto è ±4 punti su 100.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  AI_PREDICATE_WEIGHT_ENV,
  AI_PREDICATE_WEIGHT_MAX_POINTS,
  applyWeightToScore,
  candidateMatchesPredicate,
  computePredicateWeightAdjustment,
  isPredicateWeightEnabled,
  pointsForPredicateLift,
  predicateIdOfRule,
  selectWeightedPredicateRules,
} from '../aiPredicateWeight';

const score = { total: 62, veto: null, warmupIncomplete: false, scoreBreakdown: { trend: 12 } };

describe('7.2 peso additivo del predicato', () => {
  it('flag spento: nessun punto e punteggio identico per riferimento', () => {
    assert.equal(AI_PREDICATE_WEIGHT_ENV, 'AI_PREDICATE_WEIGHT');
    assert.equal(isPredicateWeightEnabled({ AI_PREDICATE_WEIGHT: '1' }), true);
    assert.equal(isPredicateWeightEnabled({ AI_PREDICATE_WEIGHT: ' 1 ' }), true);
    assert.equal(isPredicateWeightEnabled({ AI_PREDICATE_WEIGHT: 'true' }), false);
    assert.equal(isPredicateWeightEnabled({}), false);
    assert.equal(isPredicateWeightEnabled({ AI_PREDICATE_WEIGHT: '0' }), false);
    // Nessuna variabile impostata: default spento.
    assert.equal(isPredicateWeightEnabled(), false);

    const adjustment = computePredicateWeightAdjustment({
      enabled: false,
      candidate: { market: 'EU', direction: 'LONG' },
      rules: [{ topic: 'PREDICATO_MARKET_EU' }],
      lifts: [{ predicateId: 'MARKET_EU', liftR: 2.4, ci: { lower: 0.6, upper: 4.1 } }],
    });
    assert.deepEqual(adjustment, { enabled: false, points: 0, applied: [] });
    // Snapshot: l'oggetto di partenza non viene copiato né toccato.
    assert.strictEqual(applyWeightToScore(score, 0), score);
    assert.deepEqual(applyWeightToScore(score, 0), {
      total: 62,
      veto: null,
      warmupIncomplete: false,
      scoreBreakdown: { trend: 12 },
    });
  });

  it('legge il predicato dal topic PREDICATO_<id>, non da altri topic', () => {
    assert.equal(predicateIdOfRule({ topic: 'PREDICATO_MARKET_EU' }), 'MARKET_EU');
    assert.equal(predicateIdOfRule({ predicateId: 'LEVERAGE_10', topic: 'x' }), 'LEVERAGE_10');
    assert.equal(predicateIdOfRule({ topic: 'PERSISTENZA_MOMENTUM_CONTRATTI' }), null);
    assert.equal(predicateIdOfRule({ topic: 'PREDICATO_' }), null);
    assert.equal(predicateIdOfRule(null), null);
  });

  it('il predicato deve descrivere il candidato', () => {
    assert.equal(candidateMatchesPredicate({ market: 'EU' }, 'MARKET_EU'), true);
    assert.equal(candidateMatchesPredicate({ market: 'EU' }, 'MARKET_US'), false);
    assert.equal(candidateMatchesPredicate({ direction: 'SHORT' }, 'DIRECTION_SHORT'), true);
    assert.equal(candidateMatchesPredicate({ direction: 'SHORT' }, 'DIRECTION_LONG'), false);
    assert.equal(candidateMatchesPredicate({ selectedLeverage: 10 }, 'LEVERAGE_10'), true);
    assert.equal(candidateMatchesPredicate({}, 'LEVERAGE_10'), false);
    assert.equal(candidateMatchesPredicate({ entryMode: 'SNAPSHOT_0915' }, 'ENTRY_SNAPSHOT_0915'), true);
    assert.equal(candidateMatchesPredicate({ market: 'EU' }, 'PREDICATO_LIBERO'), false);
  });

  it('solo intervalli sopra zero: il lift puntuale non basta', () => {
    assert.equal(pointsForPredicateLift({ predicateId: 'X', liftR: 2.4, ci: { lower: 0.6, upper: 4.1 } }), 2);
    assert.equal(pointsForPredicateLift({ predicateId: 'X', liftR: 0.4, ci: { lower: 0.1, upper: 0.8 } }), 1);
    // IC che tocca lo zero: nessun punto.
    assert.equal(pointsForPredicateLift({ predicateId: 'X', liftR: 2.4, ci: { lower: 0, upper: 4.1 } }), 0);
    assert.equal(pointsForPredicateLift({ predicateId: 'X', liftR: 2.4, ci: { lower: -0.2, upper: 4.1 } }), 0);
    // Senza intervallo o senza lift: nessun punto.
    assert.equal(pointsForPredicateLift({ predicateId: 'X', liftR: 2.4 }), 0);
    assert.equal(pointsForPredicateLift({ predicateId: 'X', liftR: null, ci: { lower: 1, upper: 2 } }), 0);
  });

  it('regole senza predicato: il chiamante salta il bootstrap', () => {
    // Il guard che evita di calcolare i lift quando non servono.
    assert.deepEqual(selectWeightedPredicateRules([{ topic: 'PERSISTENZA_MOMENTUM' }]), {
      rules: [],
      predicateIds: [],
    });
    assert.deepEqual(selectWeightedPredicateRules([]), { rules: [], predicateIds: [] });
    assert.deepEqual(selectWeightedPredicateRules(null), { rules: [], predicateIds: [] });
    const selected = selectWeightedPredicateRules([
      { topic: 'PREDICATO_MARKET_EU' },
      { topic: 'PREDICATO_MARKET_EU' },
      { topic: 'PROSA' },
      { topic: 'PREDICATO_DIRECTION_LONG' },
    ]);
    assert.deepEqual(selected.predicateIds, ['MARKET_EU', 'DIRECTION_LONG']);
    assert.equal(selected.rules.length, 2);
    // Senza regole pesabili l'aggiustamento è zero anche col flag acceso.
    const adjustment = computePredicateWeightAdjustment({
      enabled: true,
      candidate: { market: 'EU' },
      rules: selected.rules.slice(0, 0),
      lifts: [{ predicateId: 'MARKET_EU', liftR: 3, ci: { lower: 1, upper: 5 } }],
    });
    assert.deepEqual(adjustment, { enabled: true, points: 0, applied: [] });
  });

  it('il lato negativo non esiste: lift o IC non positivi valgono zero', () => {
    // `ci.lower > 0` implica lift > 0: un lift negativo con IC positivo non è un
    // caso reale, e non deve produrre punti negativi.
    assert.equal(pointsForPredicateLift({ predicateId: 'X', liftR: -2.4, ci: { lower: 0.2, upper: 1 } }), 0);
    assert.equal(pointsForPredicateLift({ predicateId: 'X', liftR: -2.4, ci: { lower: -4, upper: -0.2 } }), 0);
  });

  it('somma limitata a 4 e punteggio limitato a 0..100', () => {
    assert.equal(AI_PREDICATE_WEIGHT_MAX_POINTS, 4);
    const adjustment = computePredicateWeightAdjustment({
      enabled: true,
      candidate: { market: 'EU', direction: 'LONG' },
      rules: [{ topic: 'PREDICATO_MARKET_EU' }, { topic: 'PREDICATO_DIRECTION_LONG' }],
      lifts: [
        { predicateId: 'MARKET_EU', liftR: 3.7, ci: { lower: 1.2, upper: 6 } },
        { predicateId: 'DIRECTION_LONG', liftR: 2.2, ci: { lower: 0.4, upper: 4 } },
      ],
    });
    // 4 + 2 = 6, tagliato a 4.
    assert.equal(adjustment.points, 4);
    assert.equal(adjustment.applied.length, 2);
    assert.equal(applyWeightToScore({ total: 98 }, 4).total, 100);
    assert.equal(applyWeightToScore({ total: 50 }, 2).total, 52);
    // Punti non positivi non copiano né spostano: identità.
    const low = { total: 1 };
    assert.strictEqual(applyWeightToScore(low, -3), low);
    assert.strictEqual(applyWeightToScore(low, 0), low);
  });

  it('regole duplicate sullo stesso predicato non contano due volte', () => {
    const adjustment = computePredicateWeightAdjustment({
      enabled: true,
      candidate: { market: 'EU' },
      rules: [{ topic: 'PREDICATO_MARKET_EU' }, { topic: 'PREDICATO_MARKET_EU' }],
      lifts: [{ predicateId: 'MARKET_EU', liftR: 2.4, ci: { lower: 0.6, upper: 4.1 } }],
    });
    assert.equal(adjustment.points, 2);
    assert.equal(adjustment.applied.length, 1);
  });

  it('flag acceso ma regola su un altro mercato: zero punti', () => {
    const adjustment = computePredicateWeightAdjustment({
      enabled: true,
      candidate: { market: 'EU' },
      rules: [{ topic: 'PREDICATO_MARKET_US' }],
      lifts: [{ predicateId: 'MARKET_US', liftR: 2.4, ci: { lower: 0.6, upper: 4.1 } }],
    });
    assert.deepEqual(adjustment, { enabled: true, points: 0, applied: [] });
  });
});
