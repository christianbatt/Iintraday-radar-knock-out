/**
 * Harness champion/challenger offline (punto 3 del follow-up).
 *
 * Verifica che il confronto sia sull'EDGE (AZIONE meno SCARTO), che il verdetto
 * segua l'intervallo della differenza e non il punto, e che senza righe
 * sufficienti non si dichiari un vincitore.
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

/** Metà AZIONE, metà SCARTO: un edge definito per la variante. */
function variantRows(
  count: number,
  actionR: number,
  skipR: number,
  promptVersion: string
): CatalystReplayRow[] {
  return Array.from({ length: count }, (_, index) =>
    row({
      atMs: index,
      decision: index % 2 === 0 ? 'AZIONE' : 'SCARTO',
      rNet: index % 2 === 0 ? actionR : skipR,
      promptVersion,
    })
  );
}

const variants = {
  champion: { label: 'v1', select: (candidate: CatalystReplayRow) => candidate.promptVersion === 'v1' },
  challenger: { label: 'v2', select: (candidate: CatalystReplayRow) => candidate.promptVersion === 'v2' },
};

describe('punto 3 — champion/challenger offline', () => {
  it('challenger con edge migliore: intervallo della differenza sopra zero', () => {
    // champion: edge 0,1 − (−0,1) = 0,2 · challenger: 0,6 − (−0,1) = 0,7
    const rows = [...variantRows(20, 0.1, -0.1, 'v1'), ...variantRows(20, 0.6, -0.1, 'v2')];
    const out = buildChampionChallenger({ rows, ...variants, minRows: 5 });
    assert.equal(out.version, AI_CHAMPION_CHALLENGER_VERSION);
    assert.equal(out.champion.edgeRNet, 0.2);
    assert.equal(out.challenger.edgeRNet, 0.7);
    assert.equal(out.difference?.difference, 0.5);
    assert.equal(out.verdict, 'challenger_better');
    assert.ok((out.difference?.lower as number) > 0);
  });

  it('challenger con edge peggiore: champion_better', () => {
    const rows = [...variantRows(20, 0.6, -0.1, 'v1'), ...variantRows(20, 0.1, -0.1, 'v2')];
    const out = buildChampionChallenger({ rows, ...variants, minRows: 5 });
    assert.equal(out.verdict, 'champion_better');
    assert.ok((out.difference?.upper as number) < 0);
  });

  it('stesso edge: indistinguibile, nessun vincitore', () => {
    const rows = [...variantRows(20, 0.3, -0.2, 'v1'), ...variantRows(20, 0.3, -0.2, 'v2')];
    const out = buildChampionChallenger({ rows, ...variants, minRows: 5 });
    assert.equal(out.verdict, 'indistinguishable');
    assert.equal(out.difference?.difference, 0);
  });

  it("la media di tutte le righe non decide: conta l'edge", () => {
    // Il challenger ha la media migliore (0,5 contro 0,2) ma un edge peggiore
    // (0,1 contro 0,8): il verdetto deve seguire l'edge.
    const champion = [
      ...variantRows(10, 0.2, -0.6, 'v1'), // edge 0,8 · media −0,2
    ];
    const challenger = [
      ...variantRows(10, 0.5, 0.5, 'v2'), // edge 0 · media 0,5
    ];
    const out = buildChampionChallenger({ rows: [...champion, ...challenger], ...variants, minRows: 5 });
    assert.ok((out.challenger.meanRNet as number) > (out.champion.meanRNet as number));
    assert.ok((out.champion.edgeRNet as number) > (out.challenger.edgeRNet as number));
    assert.equal(out.verdict, 'champion_better');
  });

  it('poche righe o un lato mancante: insufficiente', () => {
    const few = [...variantRows(4, 0.1, -0.1, 'v1'), ...variantRows(4, 0.9, -0.1, 'v2')];
    assert.equal(buildChampionChallenger({ rows: few, ...variants, minRows: 10 }).verdict, 'insufficient');
    // Solo AZIONE: l'edge non esiste, quindi nessun confronto.
    const oneSided = [
      ...Array.from({ length: 20 }, (_, index) => row({ atMs: index, promptVersion: 'v1', rNet: 0.5 })),
      ...Array.from({ length: 20 }, (_, index) => row({ atMs: index, promptVersion: 'v2', rNet: 0.9 })),
    ];
    assert.equal(buildChampionChallenger({ rows: oneSided, ...variants, minRows: 5 }).verdict, 'insufficient');
  });

  it('overlap calcolato senza O(n²) e dichiarato nella nota', () => {
    const rows = Array.from({ length: 40 }, (_, index) => row({ atMs: index, promptVersion: 'v1' }));
    const out = buildChampionChallenger({
      rows,
      champion: { label: 'all', select: () => true },
      challenger: { label: 'all', select: () => true },
      minRows: 5,
    });
    assert.match(out.note, /40 righe soddisfano entrambe/);
  });

  it('deterministico: stesso input, stesso risultato', () => {
    const rows = [...variantRows(20, 0.2, -0.2, 'v1'), ...variantRows(20, 0.35, -0.1, 'v2')];
    const a = buildChampionChallenger({ rows, ...variants, minRows: 5, iterations: 300 });
    const b = buildChampionChallenger({ rows, ...variants, minRows: 5, iterations: 300 });
    assert.deepEqual(JSON.parse(JSON.stringify(b)), JSON.parse(JSON.stringify(a)));
  });
});
