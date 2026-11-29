/**
 * Dataset event-based (punto 8.1).
 *
 * Verifica le tre cose che rendono il dataset usabile: il campionamento CUSUM
 * emette eventi solo quando il prezzo si muove, le etichette triple barrier
 * rispettano le barriere, e il file è riproducibile (stesso input, stesso
 * output). Gli eventi senza orizzonte restano non etichettati: nessun esito
 * inventato su un percorso parziale.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import type { KnowledgeBar } from '../../knowledge/shadowAlgorithms';
import {
  AI_EVENT_DATASET_DEFAULTS,
  AI_EVENT_DATASET_VERSION,
  buildAiEventDataset,
} from '../../server/aiEventDataset';

const BAR_MS = AI_EVENT_DATASET_DEFAULTS.barMs as number;

function bars(closes: readonly number[], startTs = 1_700_000_000_000): KnowledgeBar[] {
  return closes.map((close, index) => ({
    t: startTs + index * BAR_MS,
    o: close,
    h: close * 1.001,
    l: close * 0.999,
    c: close,
    v: 1000,
  })) as KnowledgeBar[];
}

describe('8.1 dataset event-based', () => {
  it('serie piatta: nessun evento, nessuna riga inventata', () => {
    const dataset = buildAiEventDataset({
      barsByTicker: { FLAT: bars(Array.from({ length: 80 }, () => 100)) },
      nowMs: 1_700_000_000_000 + 100 * BAR_MS,
      config: { threshold: 0.01 },
    });
    assert.equal(dataset.version, AI_EVENT_DATASET_VERSION);
    assert.equal(dataset.summary.events, 0);
    assert.deepEqual(dataset.rows, []);
    assert.equal(dataset.summary.tickers, 1);
  });

  it('serie in salita: eventi emessi ed etichettati UPPER', () => {
    // +1% per barra: con soglia 1% del prezzo medio il CUSUM scatta a ogni barra,
    // e la prima barriera superiore (+2%) viene colpita dopo due barre.
    const closes = Array.from({ length: 60 }, (_, index) => 100 * 1.01 ** index);
    const dataset = buildAiEventDataset({
      barsByTicker: { UP: bars(closes) },
      nowMs: 1_700_000_000_000 + 200 * BAR_MS,
      config: { threshold: 0.01, upperFraction: 0.02, lowerFraction: 0.02, verticalBars: 48 },
    });
    assert.ok(dataset.summary.events > 0);
    assert.equal(dataset.summary.upper, dataset.rows.filter((row) => row.label === 1).length);
    assert.ok(dataset.summary.upper > 0);
    assert.equal(dataset.summary.lower, 0);
    assert.equal(
      dataset.summary.labeled,
      dataset.summary.upper + dataset.summary.lower + dataset.summary.vertical
    );
    // Le ultime righe non hanno orizzonte: restano non risolte.
    assert.ok(dataset.summary.unresolved >= 1);
    for (const row of dataset.rows.filter((r) => r.label === null)) {
      assert.equal(row.outcome, 'UNRESOLVED');
      assert.equal(row.exitPrice, null);
    }
  });

  it('stesso input, stesso dataset: ordine dei ticker normalizzato', () => {
    const data = { B: bars([100, 101, 102, 103]), A: bars([50, 49, 48]) };
    const first = buildAiEventDataset({ barsByTicker: data, nowMs: 1_700_000_000_000 + 50 * BAR_MS });
    const second = buildAiEventDataset({
      barsByTicker: { A: data.A, B: data.B },
      nowMs: 1_700_000_000_000 + 50 * BAR_MS,
    });
    assert.deepEqual(second.byTicker.map((t) => t.ticker), ['A', 'B']);
    assert.deepEqual(JSON.parse(JSON.stringify(second)), JSON.parse(JSON.stringify(first)));
  });

  it('soglia non positiva: nessun evento, config registrata nel dataset', () => {
    const dataset = buildAiEventDataset({
      barsByTicker: { X: bars([100, 105, 95, 110]) },
      nowMs: 1_700_000_000_000 + 50 * BAR_MS,
      config: { threshold: 0 },
    });
    assert.equal(dataset.summary.events, 0);
    assert.equal(dataset.config.threshold, 0);
    // La configurazione di default è dichiarata e completa.
    assert.ok(AI_EVENT_DATASET_DEFAULTS.verticalBars > 0);
    assert.ok(AI_EVENT_DATASET_DEFAULTS.upperFraction > 0);
  });
});
