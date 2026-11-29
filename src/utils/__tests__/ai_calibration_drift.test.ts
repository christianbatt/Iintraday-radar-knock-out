/**
 * Monitoraggio del drift (punto 6 del follow-up).
 *
 * Verifica che la serie usi solo il passato, che una serie stabile non allarmi,
 * che un salto vero venga segnalato con la direzione giusta e che una serie
 * troppo corta non produca allarmi.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { detectCalibrationDrift, normalizeDriftSeries } from '../aiCalibrationDrift';

const series = (values: readonly number[]) => values.map((value, index) => ({
  at: `2026-11-${String(10 + index).padStart(2, '0')}`,
  value,
}));

describe('punto 6 — drift della calibrazione', () => {
  it('serie stabile: nessun allarme', () => {
    const out = detectCalibrationDrift(series([0.5, 0.49, 0.51, 0.5, 0.48, 0.52, 0.5]));
    assert.equal(out.drift, false);
    assert.ok(out.latest);
    assert.equal(out.latest?.drift, false);
  });

  it('salto verso il basso: drift con direzione down e z negativo', () => {
    const out = detectCalibrationDrift(series([0.5, 0.49, 0.51, 0.5, 0.49, 0.2]), { minPoints: 3 });
    assert.equal(out.drift, true);
    assert.equal(out.latest?.direction, 'down');
    assert.ok((out.latest?.zScore as number) < 0);
    assert.ok((out.latest?.baselineMean as number) > 0.45);
    // Storia completamente piatta: il salto è segnalato lo stesso, senza z-score.
    const flatJump = detectCalibrationDrift(series([0.5, 0.5, 0.5, 0.5, 0.2]), { minPoints: 3 });
    assert.equal(flatJump.drift, true);
    assert.equal(flatJump.latest?.zScore, null);
  });

  it("salto verso l'alto: direzione up", () => {
    const out = detectCalibrationDrift(series([0.4, 0.4, 0.4, 0.4, 0.4, 0.8]), { minPoints: 3 });
    assert.equal(out.drift, true);
    assert.equal(out.latest?.direction, 'up');
  });

  it('serie troppo corta o piatta: nessuno z-score inventato', () => {
    assert.equal(detectCalibrationDrift(series([0.5, 0.2])).drift, false);
    const flat = detectCalibrationDrift(series([0.5, 0.5, 0.5, 0.5]));
    assert.equal(flat.drift, false);
    assert.equal(flat.latest?.zScore, null, 'deviazione nulla: nessuna divisione per zero');
  });

  it('ignora i periodi non valutabili e ordina la serie', () => {
    const out = normalizeDriftSeries([
      { at: '2026-11-12', value: 0.2 },
      { at: '2026-11-11', value: null },
      { at: '2026-11-10', value: 0.5 },
    ]);
    assert.deepEqual(out.map((point) => point.at), ['2026-11-10', '2026-11-12']);
    assert.equal(detectCalibrationDrift([{ at: '2026-11-10', value: null }]).latest, null);
  });
});
