/**
 * Replay deterministico di una giornata (punto 5 del follow-up).
 *
 * Verifica le tre cose che rendono il replay usabile come regressione: gli
 * eventi sono solo quelli del giorno, due esecuzioni danno lo stesso oggetto e
 * un giorno non valido non produce esiti inventati.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import type { KnowledgeBar } from '../../knowledge/shadowAlgorithms';
import { AI_DAY_REPLAY_VERSION, buildDayReplay, isReplayDay, AI_DAY_REPLAY_DEFAULTS } from '../../server/aiDayReplay';

const BAR_MS = AI_DAY_REPLAY_DEFAULTS.barMs;
const DAY = 86_400_000;

function dayBars(dayStartMs: number, count = 60, step = 1.01): KnowledgeBar[] {
  return Array.from({ length: count }, (_, index) => {
    const close = 100 * step ** index;
    return {
      t: dayStartMs + index * BAR_MS,
      o: close,
      h: close * 1.001,
      l: close * 0.999,
      c: close,
      v: 1000,
    };
  }) as KnowledgeBar[];
}

const START = Date.parse('2026-11-19T00:00:00.000Z');

describe('punto 5 — replay deterministico di una giornata', () => {
  it('tiene solo gli eventi del giorno e ricostruisce gli orizzonti', () => {
    const barsByTicker = {
      UP: [...dayBars(START), ...dayBars(START + DAY)],
    };
    const replay = buildDayReplay({ barsByTicker, day: '2026-11-20' });
    assert.equal(replay.version, AI_DAY_REPLAY_VERSION);
    assert.equal(replay.day, '2026-11-20');
    assert.ok(replay.rows.length > 0, 'la serie in salita produce eventi');
    assert.ok(
      replay.rows.every((row) => row.t0 >= START + DAY && row.t0 < START + 2 * DAY),
      'nessun evento di un altro giorno'
    );
    assert.equal(replay.summary.events, replay.rows.length);
    assert.equal(replay.summary.byHorizon.length, replay.config.horizons.length);
    assert.equal(
      replay.summary.byHorizon.reduce((n, horizon) => n + horizon.events, 0),
      replay.rows.length * replay.config.horizons.length,
      'una riga per evento per orizzonte'
    );
  });

  it('deterministico: stesso input, stesso oggetto', () => {
    const barsByTicker = { UP: [...dayBars(START, 40), ...dayBars(START + DAY, 40)] };
    const first = buildDayReplay({ barsByTicker, day: '2026-11-20', config: { horizons: [6, 12] } });
    const second = buildDayReplay({ barsByTicker, day: '2026-11-20', config: { horizons: [6, 12] } });
    assert.deepEqual(JSON.parse(JSON.stringify(second)), JSON.parse(JSON.stringify(first)));
  });

  it('un giorno non valido non inventa eventi', () => {
    assert.equal(isReplayDay('2026-11-20'), true);
    assert.equal(isReplayDay('2026-13-40'), false);
    assert.equal(isReplayDay('20-11-2026'), false);
    const invalid = buildDayReplay({ barsByTicker: { UP: dayBars(START) }, day: '2026-02-31' });
    assert.equal(invalid.rows.length, 0);
    assert.equal(invalid.summary.events, 0);
    assert.match(invalid.note, /non valido/);
  });
});
