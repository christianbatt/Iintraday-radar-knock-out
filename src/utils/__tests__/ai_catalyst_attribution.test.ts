/**
 * Attribuzione per-decisione del catalizzatore (punto 11 del follow-up).
 *
 * Verifica che l'attribuzione strutturata sopravviva al log, che i campi non
 * numerici vengano scartati (mai `NaN` nel file) e che il tetto delle voci sia
 * rispettato.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  AI_SHADOW_MAX_ATTRIBUTION_PREDICATES,
  appendAiShadowLog,
  normalizeAttribution,
  readAiShadowLog,
} from '../../server/aiShadowLog';

const TMP = path.join(process.cwd(), 'artifacts', '_tmp_attribution.jsonl');

function cleanup() {
  try {
    fs.unlinkSync(TMP);
  } catch {
    // assente: niente da fare
  }
}

describe('punto 11 — attribuzione della decisione', () => {
  it('normalizza campi e scarta le voci non valide', () => {
    const out = normalizeAttribution({
      scoreBefore: 72,
      scoreAfter: 76,
      predicateWeight: {
        enabled: true,
        points: 4,
        applied: [
          { predicateId: 'LEVERAGE_10', points: 2, liftR: 0.4 },
          { predicateId: '', points: 1, liftR: 0.2 },
          { predicateId: 'MARKET_EU', points: Number.NaN, liftR: 0.3 },
          { predicateId: 'DIRECTION_LONG', points: 2, liftR: 0.5 },
        ],
      },
      newsBonus: 10,
      directionMatch: 'aligned',
      regimeMatch: 'opposed',
    });
    assert.ok(out);
    assert.equal(out?.scoreBefore, 72);
    assert.equal(out?.scoreAfter, 76);
    assert.equal(out?.predicateWeight?.applied.length, 2);
    assert.deepEqual(out?.predicateWeight?.applied.map((item) => item.predicateId), [
      'LEVERAGE_10',
      'DIRECTION_LONG',
    ]);
    assert.equal(out?.newsBonus, 10);
    assert.equal(out?.directionMatch, 'aligned');
    assert.equal(out?.regimeMatch, 'opposed');
  });

  it('un oggetto vuoto non diventa un\'attribuzione inventata', () => {
    assert.equal(normalizeAttribution(null), null);
    assert.equal(normalizeAttribution({}), null);
    assert.equal(normalizeAttribution({ scoreBefore: 'x', newsBonus: Number.NaN }), null);
  });

  it('tetto delle voci applicato', () => {
    const applied = Array.from({ length: AI_SHADOW_MAX_ATTRIBUTION_PREDICATES + 5 }, (_, index) => ({
      predicateId: `P${index}`,
      points: 1,
      liftR: 0.1,
    }));
    const out = normalizeAttribution({ predicateWeight: { enabled: true, points: 4, applied } });
    assert.equal(out?.predicateWeight?.applied.length, AI_SHADOW_MAX_ATTRIBUTION_PREDICATES);
  });

  it('round-trip nel log: l\'attribuzione resta leggibile', () => {
    cleanup();
    try {
      const result = appendAiShadowLog(
        [
          {
            ticker: 'ENI.MI',
            market: 'EU',
            direction: 'LONG',
            setup: 'catalyst score=72/100',
            aiOutcome: 'TRADE',
            aiCategory: 'newsBonus=10;dirMatch=aligned;regime=opposed',
            source: 'catalyst',
            evaluated: true,
            discarded: false,
            decision: 'AZIONE',
            attribution: {
              scoreBefore: 72,
              scoreAfter: 76,
              predicateWeight: {
                enabled: true,
                points: 4,
                applied: [{ predicateId: 'LEVERAGE_10', points: 2, liftR: 0.4 }],
              },
              newsBonus: 10,
              directionMatch: 'aligned',
              regimeMatch: 'opposed',
            },
          },
        ],
        TMP
      );
      assert.equal(result.ok, true);
      const rows = readAiShadowLog(10, TMP);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].attribution?.scoreBefore, 72);
      assert.equal(rows[0].attribution?.predicateWeight?.points, 4);
      assert.deepEqual(rows[0].attribution?.predicateWeight?.applied, [
        { predicateId: 'LEVERAGE_10', points: 2, liftR: 0.4 },
      ]);
    } finally {
      cleanup();
    }
  });
});
