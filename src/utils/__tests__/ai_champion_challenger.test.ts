/**
 * Harness champion/challenger offline (punto 3 del follow-up).
 *
 * Verifica che il verdetto segua l'intervallo della differenza, non il punto, e
 * che senza righe sufficienti non si dichiari un vincitore.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  AI_CHAMPION_CHALLENGER_VERSION,
  buildChampionChallenger,
  type CatalystReplayRow,
} from '../../server/aiChampionChallenger';

const row = (partial: Partial<CatalystReplayRow> & { atMs: number }): CatalystReplayRow => ({
  ticker: 'ENI.MI',
  decision: 'AZIONE',
  rNet: 0,
  promptVersion: 'v1',
  ...partial,
});

function series(count: number, value: number, promptVersion: string): CatalystReplayRow[] {
  return Array.from({ length: count }, (_, index) =>
    row({ atMs: index, rNet: value, promptVersion })
  );
}

const variants = {
  champion: { label: 'v1', select: (candidate: CatalystReplayRow) => candidate.promptVersion === 'v1' },
  challenger: { label: 'v2', select: (candidate: CatalystReplayRow) => candidate.promptVersion === 'v2' },
};

describe('punto 3 — champion/challenger offline', () => {
  it('challenger migliore: intervallo della differenza sopra zero', () => {
    const rows = [...series(20, 0.1, 'v1'), ...series(20, 0.6, 'v2')];
    const out = buildChampionChallenger({ rows, ...variants, minRows: 5 });
    assert.equal(out.version, AI_CHAMPION_CHALLENGER_VERSION);
    assert.equal(out.verdict, 'challenger_better');
    assert.ok((out.difference?.lower as number) > 0);
    assert.ok((out.difference?.difference as number) > 0);
  });

  it('challenger peggiore: champion_better', () => {
    const rows = [...series(20, 0.6, 'v1'), ...series(20, 0.1, 'v2')];
    const out = buildChampionChallenger({ rows, ...variants, minRows: 5 });
    assert.equal(out.verdict, 'champion_better');
    assert.ok((out.difference?.upper as number) < 0);
  });

  it('stessa distribuzione: indistinguibile, nessun vincitore', () => {
    const rows = [...series(20, 0.3, 'v1'), ...series(20, 0.3, 'v2')];
    const out = buildChampionChallenger({ rows, ...variants, minRows: 5 });
    assert.equal(out.verdict, 'indistinguishable');
    assert.equal(out.difference?.difference, 0);
  });

  it('poche righe: insufficiente, nessun verdetto', () => {
    const rows = [...series(3, 0.1, 'v1'), ...series(3, 0.9, 'v2')];
    const out = buildChampionChallenger({ rows, ...variants, minRows: 10 });
    assert.equal(out.verdict, 'insufficient');
  });

  it('edge per variante: AZIONE meno SCARTO', () => {
    const rows = [
      row({ atMs: 0, decision: 'AZIONE', rNet: 1, promptVersion: 'v1' }),
      row({ atMs: 1, decision: 'SCARTO', rNet: -1, promptVersion: 'v1' }),
      row({ atMs: 2, decision: 'AZIONE', rNet: 0.2, promptVersion: 'v2' }),
      row({ atMs: 3, decision: 'SCARTO', rNet: 0.2, promptVersion: 'v2' }),
    ];
    const out = buildChampionChallenger({ rows, ...variants, minRows: 2 });
    assert.equal(out.champion.edgeRNet, 2);
    assert.equal(out.challenger.edgeRNet, 0);
    assert.equal(out.champion.actionN, 1);
    assert.equal(out.champion.skipN, 1);
  });

  it('deterministico: stesso input, stesso risultato', () => {
    const rows = [...series(15, 0.2, 'v1'), ...series(15, 0.35, 'v2')];
    const a = buildChampionChallenger({ rows, ...variants, minRows: 5, iterations: 300 });
    const b = buildChampionChallenger({ rows, ...variants, minRows: 5, iterations: 300 });
    assert.deepEqual(JSON.parse(JSON.stringify(b)), JSON.parse(JSON.stringify(a)));
  });
});
