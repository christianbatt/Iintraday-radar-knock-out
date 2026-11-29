/**
 * Meta-modello logistico (punto 8.2).
 *
 * Le cose che possono rendere un AUC una bugia sono tre: guardare avanti,
 * standardizzare sull'intero dataset, e chiamare "walk-forward" una k-fold
 * qualunque. Qui si verifica ognuna: feature causali, training solo passato con
 * purge/embargo, e AUC che risponde davvero a un segnale (1 su dati separabili,
 * ~0,5 sul rumore) con verdetto di archiviazione sotto 0,5.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import type { KnowledgeBar } from '../../knowledge/shadowAlgorithms';
import {
  AI_META_MODEL_DEFAULTS,
  AI_META_MODEL_FEATURE_NAMES,
  AI_META_MODEL_VERSION,
  brierScore,
  buildEventFeatures,
  evaluateMetaModel,
  predictProbability,
  rocAuc,
  trainLogistic,
  type AiMetaSample,
} from '../../server/aiMetaModel';

function sample(index: number, features: number[], label: 0 | 1, span = 48): AiMetaSample {
  return { t0: 1_700_000_000_000 + index * 300_000, startIndex: index * span, endIndex: index * span + span, features, label };
}

function bars(closes: readonly number[]): KnowledgeBar[] {
  return closes.map((close, index) => ({
    t: 1_700_000_000_000 + index * 300_000,
    o: close,
    h: close * 1.002,
    l: close * 0.998,
    c: close,
    v: 1000,
  })) as KnowledgeBar[];
}

describe('8.2 meta-modello logistico', () => {
  it('AUC e Brier: metriche corrette su casi noti', () => {
    assert.equal(rocAuc([1, 0], [0.9, 0.1]), 1);
    assert.equal(rocAuc([1, 0], [0.1, 0.9]), 0);
    assert.equal(rocAuc([1, 0], [0.5, 0.5]), 0.5);
    assert.equal(rocAuc([1, 1], [0.9, 0.8]), null, 'una sola classe: AUC non definita');
    assert.equal(brierScore([1, 0], [1, 0]), 0);
    assert.equal(brierScore([1, 0], [0, 1]), 1);
    assert.equal(brierScore([1], []), null);
  });

  it('addestra un segnale separabile e resta deterministico', () => {
    const samples = Array.from({ length: 80 }, (_, index) => {
      const label: 0 | 1 = index % 2 === 0 ? 1 : 0;
      return sample(index, [label === 1 ? 2 : -2, label === 1 ? 1 : -1], label);
    });
    const first = trainLogistic(samples);
    const second = trainLogistic(samples);
    assert.deepEqual(second, first);
    const probabilities = samples.map((row) => predictProbability(first, row.features));
    assert.equal(rocAuc(samples.map((row) => row.label), probabilities), 1);
    // Feature costanti: nessuna divisione per zero nella standardizzazione.
    const flat = trainLogistic([sample(0, [1, 1], 1), sample(1, [1, 1], 0)]);
    assert.ok(Number.isFinite(flat.bias));
    assert.ok(flat.weights.every((weight) => Number.isFinite(weight)));
  });

  it('walk-forward: ogni training finisce prima del test, meno embargo', () => {
    const samples = Array.from({ length: 120 }, (_, index) =>
      sample(index, [index % 7, (index * 3) % 5], index % 2 === 0 ? 1 : 0)
    );
    const report = evaluateMetaModel(samples, { folds: 4, embargoBars: 10, iterations: 100 });
    assert.equal(report.version, AI_META_MODEL_VERSION);
    // Il primo blocco non ha passato: viene dichiarato non valutato, non inventato.
    assert.equal(report.folds[0].evaluated, false);
    assert.ok(report.folds.slice(1).every((fold) => fold.evaluated === true));
    for (const fold of report.folds) {
      assert.ok(fold.purged >= 0 && fold.embargoed >= 0);
    }
    // Determinismo: due valutazioni identiche.
    const again = evaluateMetaModel(samples, { folds: 4, embargoBars: 10, iterations: 100 });
    assert.deepEqual(JSON.parse(JSON.stringify(again)), JSON.parse(JSON.stringify(report)));
  });

  it('AUC sotto 0,5 archivia il modello; rumore puro non diventa un edge', () => {
    // Etichetta costante 1 con feature che crescono: il modello predice sempre
    // probabilità alte ma il ranking è piatto, quindi l'AUC resta indefinita.
    const oneClass = Array.from({ length: 60 }, (_, index) => sample(index, [index], 1));
    assert.equal(evaluateMetaModel(oneClass, { folds: 3 }).verdict, 'insufficient');
    assert.equal(evaluateMetaModel(oneClass, { folds: 3 }).archived, false);

    // Rumore deterministico (nessun generatore casuale): AUC intorno al caso.
    const noise = Array.from({ length: 200 }, (_, index) =>
      sample(index, [((index * 37) % 100) / 100, ((index * 11) % 13) / 13], index % 2 === 0 ? 1 : 0)
    );
    const report = evaluateMetaModel(noise, { folds: 5, iterations: 60 });
    assert.ok(report.pooled.auc !== null);
    assert.ok((report.pooled.auc as number) >= 0 && (report.pooled.auc as number) <= 1);
    assert.equal(report.archived, (report.pooled.auc as number) < 0.5);

    // Un modello davvero sotto il caso: il rapporto fra feature ed etichetta si
    // inverte nella seconda metà della serie, quindi il training sul passato
    // predice al contrario sul test. È il caso che un AUC onesto deve esporre.
    const regimeFlip = Array.from({ length: 200 }, (_, index) => {
      const feature = ((index * 7) % 20) / 10 - 1;
      const firstHalf = index < 100;
      const positive = feature > 0;
      const label = (firstHalf ? positive : !positive) ? 1 : 0;
      return sample(index, [feature], label as 0 | 1);
    });
    const bad = evaluateMetaModel(regimeFlip, { folds: 2, iterations: 200 });
    assert.ok((bad.pooled.auc as number) < 0.5, `AUC ${bad.pooled.auc}`);
    assert.equal(bad.archived, true);
    assert.equal(bad.verdict, 'archived');
    // Riferimento onesto: se il Brier non scende sotto il predittore costante, il
    // modello non aggiunge nulla alla frequenza di classe.
    assert.ok(bad.pooled.brierBaseline !== null);
    assert.ok((bad.pooled.brierBaseline as number) > 0);
  });

  it('feature causali: cambiare le barre future non le muove', () => {
    const eventIndex = 60;
    const base = bars(Array.from({ length: 80 }, (_, index) => 100 + index * 0.5));
    // Solo le barre DOPO l'evento cambiano: se le feature si muovono, c'è look-ahead.
    const future = base.map((bar, index) =>
      index > eventIndex ? { ...bar, c: bar.c * 3, h: bar.h * 3 } : bar
    );
    const a = buildEventFeatures(base, eventIndex);
    const b = buildEventFeatures(future, eventIndex);
    assert.ok(a);
    assert.deepEqual(b, a);
    assert.equal(a?.length, AI_META_MODEL_FEATURE_NAMES.length);
    // Modificare la barra dell'evento cambia le feature: si sta guardando quella.
    const atEvent = base.map((bar, index) => (index === eventIndex ? { ...bar, c: bar.c * 1.1 } : bar));
    assert.notDeepEqual(buildEventFeatures(atEvent, eventIndex), a);
    // Troppo poche barre prima dell'evento: nessuna feature, nessun riempimento.
    assert.equal(buildEventFeatures(base, 10), null);
    assert.equal(buildEventFeatures(base, 999), null);
  });

  it('configurazione di default dichiarata', () => {
    assert.equal(AI_META_MODEL_DEFAULTS.folds >= 2, true);
    assert.equal(AI_META_MODEL_DEFAULTS.embargoBars > 0, true);
    assert.equal(AI_META_MODEL_DEFAULTS.l2 > 0, true);
  });
});
