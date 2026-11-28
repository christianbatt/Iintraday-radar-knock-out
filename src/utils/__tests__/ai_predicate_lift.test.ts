/**
 * Lift dei predicati (punto 7.1).
 *
 * Il numero che serve è `avgR(predicato) − avgR(complemento)`: senza il
 * complemento un `avgR` alto non distingue un predicato utile da un desk che
 * rende su tutto. Qui si verifica che i trade non decisivi siano esclusi, che il
 * minimo per lato governi il verdetto e che l'intervallo bootstrap contenga il
 * lift, con lo stesso seed a ogni esecuzione.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  AI_PREDICATE_LIFT_MIN_PER_SIDE,
  buildPredicateLift,
  isDecisivePredicateTrade,
} from '../../server/aiPredicateLift';
import type { TradeJournalEntry } from '../../types/radar';

function trade(
  id: string,
  overrides: Partial<TradeJournalEntry> = {}
): TradeJournalEntry {
  return {
    id,
    ticker: 'AAA.MI',
    market: 'EU',
    direction: 'LONG',
    status: 'CLOSED',
    outcome: 'WIN',
    rMultiple: 1,
    ...overrides,
  } as unknown as TradeJournalEntry;
}

describe('7.1 lift del predicato', () => {
  it('esclude i trade non decisivi: aperti, senza esito, senza R o senza id', () => {
    assert.equal(isDecisivePredicateTrade(trade('ok')), true);
    assert.equal(isDecisivePredicateTrade(trade('open', { status: 'OPEN' })), false);
    assert.equal(
      isDecisivePredicateTrade(trade('be', { outcome: 'BREAKEVEN' as TradeJournalEntry['outcome'] })),
      false
    );
    assert.equal(
      isDecisivePredicateTrade(trade('nan', { rMultiple: Number.NaN })),
      false
    );
    assert.equal(isDecisivePredicateTrade(trade('', {})), false);
    assert.equal(isDecisivePredicateTrade(null), false);

    const report = buildPredicateLift([
      trade('w1', { market: 'EU', rMultiple: 2 }),
      trade('w2', { market: 'US', rMultiple: -1 }),
      trade('open', { status: 'OPEN', rMultiple: 9 }),
      trade('nan', { rMultiple: Number.NaN }),
    ]);
    assert.equal(report.tradesSeen, 4);
    assert.equal(report.decisiveTrades, 2);
  });

  it('lift = predicato meno complemento, con CI bootstrap deterministico', () => {
    const trades = [
      trade('eu1', { market: 'EU', rMultiple: 2 }),
      trade('eu2', { market: 'EU', rMultiple: 1 }),
      trade('eu3', { market: 'EU', rMultiple: 0.5 }),
      trade('us1', { market: 'US', rMultiple: -1 }),
      trade('us2', { market: 'US', rMultiple: -0.5 }),
      trade('us3', { market: 'US', rMultiple: 0 }),
    ];
    // Con il minimo a 2 per lato il verdetto è già "misurato": il campione è
    // piccolo apposta, qui si verifica l'aritmetica, non la robustezza.
    const report = buildPredicateLift(trades, { minPerSide: 2 });
    const eu = report.rows.find((row) => row.predicateId === 'MARKET_EU');
    assert.ok(eu);
    assert.equal(eu?.nPredicate, 3);
    assert.equal(eu?.nComplement, 3);
    assert.equal(eu?.avgRPredicate, 1.1667);
    assert.equal(eu?.avgRComplement, -0.5);
    assert.equal(eu?.liftR, 1.6667);
    assert.equal(eu?.verdict, 'measured');
    assert.ok(eu?.ci);
    assert.ok((eu?.ci?.lower ?? 0) <= (eu?.liftR ?? 0));
    assert.ok((eu?.ci?.upper ?? 0) >= (eu?.liftR ?? 0));

    // Il complemento di MARKET_EU è esattamente MARKET_US sui due mercati.
    const us = report.rows.find((row) => row.predicateId === 'MARKET_US');
    assert.equal(us?.liftR, -1.6667);

    // Stessa seed, stesso risultato.
    assert.deepEqual(buildPredicateLift(trades, { minPerSide: 2 }).rows, report.rows);
  });

  it('sotto il minimo per lato il lift è null e il verdetto è insufficient', () => {
    const report = buildPredicateLift([
      trade('eu1', { market: 'EU', rMultiple: 1 }),
      trade('eu2', { market: 'EU', rMultiple: 1 }),
      trade('us1', { market: 'US', rMultiple: -1 }),
    ]);
    assert.equal(report.minPerSide, AI_PREDICATE_LIFT_MIN_PER_SIDE);
    const eu = report.rows.find((row) => row.predicateId === 'MARKET_EU');
    assert.equal(eu?.verdict, 'insufficient');
    assert.equal(eu?.liftR, null);
    // Le medie restano visibili: si vede perché il numero non è pubblicato.
    assert.equal(eu?.avgRPredicate, 1);
    assert.equal(eu?.avgRComplement, -1);
  });

  it('un predicato senza righe non produce un complemento con tutto dentro', () => {
    const report = buildPredicateLift([trade('a', { market: 'EU' }), trade('b', { market: 'US' })]);
    const lev5 = report.rows.find((row) => row.predicateId === 'LEVERAGE_5');
    assert.equal(lev5?.nPredicate, 0);
    assert.equal(lev5?.nComplement, 2);
    assert.equal(lev5?.avgRPredicate, null);
    assert.equal(lev5?.liftR, null);
  });
});
