/**
 * Archiviazione dichiarata delle regole non validabili (2026-11-30).
 *
 * Le tre regole storiche hanno `confidence: null` e nessun predicato chiuso che
 * le rappresenti: non assegniamo un predicato "somigliante", le archiviamo con
 * data e motivo. Qui si verifica che l'archiviazione sia selettiva, idempotente
 * e che escluda la regola da ogni prompt.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  archiveRule,
  archiveUnvalidatedRules,
  isRuleActive,
  selectActiveRules,
  stampTestedRule,
} from '../../server/aiMemoryLifecycle';
import type { AILearnedInsight } from '../../types/radar';

const NOW = Date.parse('2026-11-30T09:00:00.000Z');

function rule(partial: Partial<AILearnedInsight> = {}): AILearnedInsight {
  return {
    id: 'ai-rule-1',
    learnedAt: '2026-11-01T23:15:40Z',
    market: 'EU',
    topic: 'PERSISTENZA_MOMENTUM_CONTRATTI',
    directive: 'Monitorare la persistenza del trend prima ora.',
    confidence: null,
    sampleEvidence: 'Ipotesi da validare con journal reale.',
    validUntil: new Date(NOW + 30 * 24 * 3600 * 1000).toISOString(),
    lastTestedAt: new Date(NOW - 24 * 3600 * 1000).toISOString(),
    testCount: 1,
    ...partial,
  };
}

describe('archiviazione delle regole non validabili', () => {
  it('archiveRule conserva contenuto e aggiunge data e motivo', () => {
    const archived = archiveRule(rule(), 'nessun predicato applicabile', NOW);
    assert.equal(archived.archivedAt, new Date(NOW).toISOString());
    assert.equal(archived.archiveReason, 'nessun predicato applicabile');
    assert.equal(archived.directive, rule().directive);
    assert.equal(archived.confidence, null);
    assert.equal(archived.revokedAt, undefined);
  });

  it('archivia solo le regole mai validate e lascia intatte le validate', () => {
    const validated = rule({
      id: 'ai-rule-x',
      topic: 'PREDICATO_LEVERAGE_10',
      confidence: 0.97,
      sampleSize: 40,
    });
    const alreadyArchived = rule({ id: 'ai-rule-2', archivedAt: '2026-11-29T00:00:00.000Z' });
    const revoked = rule({ id: 'ai-rule-3', revokedAt: '2026-11-29T00:00:00.000Z' });

    const out = archiveUnvalidatedRules([rule(), validated, alreadyArchived, revoked], {
      nowMs: NOW,
      reasonFor: () => 'motivo',
    });

    assert.equal(out.archived.length, 1);
    assert.equal(out.archived[0].id, 'ai-rule-1');
    assert.equal(out.memory[1], validated);
    assert.equal(out.memory[2].archivedAt, '2026-11-29T00:00:00.000Z');
    assert.equal(out.memory[3].revokedAt, '2026-11-29T00:00:00.000Z');
  });

  it('idempotente: la seconda passata non archivia nulla', () => {
    const first = archiveUnvalidatedRules([rule()], { nowMs: NOW, reasonFor: () => 'motivo' });
    const second = archiveUnvalidatedRules(first.memory, { nowMs: NOW, reasonFor: () => 'altro' });
    assert.equal(first.archived.length, 1);
    assert.equal(second.archived.length, 0);
    assert.equal(second.memory[0].archiveReason, 'motivo');
  });

  it('una regola archiviata non e\' attiva nemmeno con confidence e test recente', () => {
    const archived = rule({
      confidence: 0.99,
      validUntil: new Date(NOW + 30 * 24 * 3600 * 1000).toISOString(),
      lastTestedAt: new Date(NOW - 3600 * 1000).toISOString(),
      archivedAt: new Date(NOW).toISOString(),
      archiveReason: 'nessun predicato applicabile',
    });
    assert.equal(isRuleActive(archived, NOW), false);
    assert.equal(selectActiveRules([archived], NOW).length, 0);
    // Il re-test non la resuscita: lo stamp aggiorna le date, non l'archivio.
    assert.equal(isRuleActive(stampTestedRule(archived, NOW), NOW), false);
  });
});
