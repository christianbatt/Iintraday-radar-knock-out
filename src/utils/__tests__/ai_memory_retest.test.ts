/**
 * Pianificazione del re-test delle regole (punto 10 del follow-up).
 *
 * Verifica le quattro ragioni dichiarate, l'esclusione delle revocate e la
 * deduplica per topic con la ragione più urgente.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import type { AILearnedInsight } from '../../types/radar';
import {
  AI_MEMORY_RULE_TTL_MS,
  selectRulesDueForRetest,
} from '../../server/aiMemoryLifecycle';

const NOW = Date.parse('2026-11-29T12:00:00.000Z');
const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();

function rule(partial: Partial<AILearnedInsight> & { topic: string }): AILearnedInsight {
  return {
    id: `id-${partial.topic}`,
    learnedAt: iso(NOW - 10 * DAY),
    market: 'EU',
    directive: 'direttiva',
    confidence: 80,
    sampleSize: 40,
    ...partial,
  } as AILearnedInsight;
}

describe('punto 10 — regole da ri-testare', () => {
  it('expired: validUntil assente o passata', () => {
    const due = selectRulesDueForRetest(
      [
        rule({ topic: 'A', validUntil: iso(NOW - DAY), lastTestedAt: iso(NOW - 2 * DAY) }),
        rule({ topic: 'B' }),
      ],
      NOW
    );
    assert.deepEqual(due.map((item) => [item.topic, item.reason]), [
      ['A', 'expired'],
      ['B', 'expired'],
    ]);
    assert.ok((due[0].daysToExpiry as number) <= 0);
  });

  it('expiring: scade entro la finestra, non prima', () => {
    const due = selectRulesDueForRetest(
      [
        rule({ topic: 'VICINA', validUntil: iso(NOW + 5 * DAY), lastTestedAt: iso(NOW - 10 * DAY) }),
        rule({ topic: 'LONTANA', validUntil: iso(NOW + 60 * DAY), lastTestedAt: iso(NOW - 10 * DAY) }),
      ],
      NOW
    );
    assert.deepEqual(due.map((item) => item.topic), ['VICINA']);
    assert.equal(due[0].reason, 'expiring');
  });

  it('stale_test: ultimo test più vecchio della TTL', () => {
    const due = selectRulesDueForRetest(
      [
        rule({
          topic: 'VECCHIA',
          validUntil: iso(NOW + 60 * DAY),
          lastTestedAt: iso(NOW - AI_MEMORY_RULE_TTL_MS - DAY),
        }),
      ],
      NOW
    );
    assert.equal(due[0].reason, 'stale_test');
  });

  it('never_tested: manca lastTestedAt (e la scadenza è futura)', () => {
    const due = selectRulesDueForRetest(
      [rule({ topic: 'SENZA', validUntil: iso(NOW + 60 * DAY), lastTestedAt: null })],
      NOW
    );
    assert.equal(due[0].reason, 'never_tested');
  });

  it('le revocate restano fuori e i topic duplicati si fondono', () => {
    const due = selectRulesDueForRetest(
      [
        rule({ topic: 'R', revokedAt: iso(NOW - DAY), validUntil: iso(NOW - DAY) }),
        // stesso topic, due ragioni: vince la più urgente (expired)
        rule({ topic: 'D', validUntil: iso(NOW + 5 * DAY), lastTestedAt: iso(NOW - 10 * DAY) }),
        rule({ topic: 'D', validUntil: iso(NOW - DAY), lastTestedAt: iso(NOW - 10 * DAY) }),
      ],
      NOW
    );
    assert.deepEqual(due.map((item) => item.topic), ['D']);
    assert.equal(due[0].reason, 'expired');
  });
});
