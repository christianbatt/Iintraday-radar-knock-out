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
  buildAiEventDatasetArtifact,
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

  it('indici CUSUM allineati alle barre: una barra invalida non sposta le etichette', () => {
    // Una barra senza close valido in mezzo alla serie: se gli indici del CUSUM
    // restassero quelli dell'array filtrato, ogni evento successivo slitterebbe
    // di una posizione e verrebbe etichettato sul prezzo sbagliato.
    const withHole = bars([100, 101, 102, 103, 104, 105, 106, 107, 108, 109]);
    withHole[3] = { ...withHole[3], c: Number.NaN } as KnowledgeBar;
    withHole[6] = { ...withHole[6], c: 0 } as KnowledgeBar;
    const dataset = buildAiEventDataset({
      barsByTicker: { HOLE: withHole },
      nowMs: 1_700_000_000_000 + 100 * BAR_MS,
      config: { threshold: 0.001, upperFraction: 0.02, lowerFraction: 0.02, verticalBars: 3 },
    });
    assert.ok(dataset.rows.length > 0);
    for (const row of dataset.rows) {
      const bar = withHole[row.eventIndex];
      assert.ok(bar, `evento ${row.eventIndex} fuori dalle barre`);
      assert.equal(row.t0, bar.t, 't0 deve essere la barra dell\'indice dichiarato');
      if (Number.isFinite(row.entryPrice)) {
        assert.equal(row.entryPrice, bar.c, 'entryPrice deve essere il close di quella barra');
      }
    }
    // Nessun indice duplicato: la mappatura non deve ripiegare sullo stesso evento.
    assert.equal(new Set(dataset.rows.map((row) => row.eventIndex)).size, dataset.rows.length);
  });

  it('payload del file senza generatedAt e identico fra due esecuzioni', () => {
    const input = {
      barsByTicker: { A: bars([100, 101, 103, 102, 105, 107]) },
      nowMs: 1_700_000_000_000 + 50 * BAR_MS,
      config: { threshold: 0.005, verticalBars: 2 },
    };
    const first = buildAiEventDatasetArtifact(input);
    const second = buildAiEventDatasetArtifact(input);
    // Nessun campo che cambia da solo: un timestamp nel file lo renderebbe
    // diverso a ogni esecuzione anche con gli stessi dati.
    assert.equal(Object.prototype.hasOwnProperty.call(first, 'generatedAt'), false);
    assert.deepEqual(JSON.parse(JSON.stringify(second)), JSON.parse(JSON.stringify(first)));
    assert.equal(first.source, 'artifacts/shadow_v1_live/bars.json');
    assert.ok(first.note.length > 0);
    assert.ok(first.limitations.length >= 4);
    assert.equal(first.version, AI_EVENT_DATASET_VERSION);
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

describe('9. etichette multi-orizzonte', () => {
  it('ogni evento porta lo stesso orizzonte a più barre, ordinate', () => {
    const closes = Array.from({ length: 60 }, (_, index) => 100 * 1.01 ** index);
    const dataset = buildAiEventDataset({
      barsByTicker: { UP: bars(closes) },
      nowMs: 1_700_000_000_000 + 200 * BAR_MS,
      config: { threshold: 0.01, verticalBars: 48, horizons: [48, 5, 2] },
    });
    assert.deepEqual(dataset.horizons, [2, 5, 48], 'orizzonti unici e in ordine crescente');
    assert.equal(dataset.byHorizon.length, 3);
    assert.deepEqual(dataset.horizonLabels.map((h) => h.bars), [2, 5, 48]);
    for (const column of dataset.horizonLabels) {
      assert.equal(column.labels.length, dataset.rows.length, 'colonne allineate alle righe');
      assert.equal(column.outcomes.length, dataset.rows.length);
    }
    // L'etichetta primaria resta quella di `verticalBars` (48): la colonna non cambia.
    const primary = dataset.horizonLabels.find((h) => h.bars === 48)?.labels;
    assert.deepEqual(primary, dataset.rows.map((row) => row.label));
    // Un orizzonte corto risolve più eventi di uno lungo, e la quota UPPER non è inventata.
    const short = dataset.byHorizon.find((h) => h.bars === 2);
    const long = dataset.byHorizon.find((h) => h.bars === 48);
    assert.ok(short && long);
    assert.ok(short.labeled >= long.labeled);
    assert.equal(short.upper + short.lower + short.vertical, short.labeled);
  });

  it('deterministico e senza generatedAt con più orizzonti', () => {
    const input = {
      barsByTicker: { A: bars([100, 101, 103, 102, 105, 107, 106, 110]) },
      nowMs: 1_700_000_000_000 + 80 * BAR_MS,
      config: { threshold: 0.005, verticalBars: 3, horizons: [2, 4] },
    };
    const first = buildAiEventDatasetArtifact(input);
    const second = buildAiEventDatasetArtifact(input);
    assert.deepEqual(JSON.parse(JSON.stringify(second)), JSON.parse(JSON.stringify(first)));
    assert.equal(Object.prototype.hasOwnProperty.call(first, 'generatedAt'), false);
  });
});
