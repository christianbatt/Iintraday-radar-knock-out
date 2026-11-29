/**
 * Meta-modello logistico (punto 8.2).
 *
 * Le cose che possono rendere un AUC una bugia: guardare avanti, standardizzare
 * sull'intero dataset, chiamare "walk-forward" una k-fold qualunque, e leggere un
 * 0,43 come se fosse diverso dal caso senza intervallo. Qui si verifica ognuna:
 * feature causali, blocchi ancorati al giorno con training solo passato e purge
 * su tempo assoluto, AUC che risponde al segnale, bootstrap deterministico.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import type { KnowledgeBar } from '../../knowledge/shadowAlgorithms';
import {
  AI_META_MODEL_DEFAULTS,
  AI_META_MODEL_FEATURE_NAMES,
  AI_META_MODEL_VERSION,
  brierScore,
  bootstrapAucDifference,
  bootstrapAucInterval,
  bootstrapDayAucInterval,
  buildAbsoluteSpans,
  buildEventFeatures,
  calendarWalkForwardBlocks,
  dayStratifiedAuc,
  decideMetaModelVerdict,
  leakageProbe,
  regimeStratifiedAuc,
  evaluateMetaModel,
  outOfFoldPredictions,
  predictProbability,
  rocAuc,
  trainLogistic,
  type AiMetaSample,
} from '../../server/aiMetaModel';

const BAR_MS = AI_META_MODEL_DEFAULTS.barMs;
const DAY = 86_400_000;
// Mezzanotte UTC: i blocchi di calendario partono da qui.
const START = Math.floor(1_700_000_000_000 / DAY) * DAY;

/** Campione al giorno `day`, slot `slot` (ogni slot vale `stepBars` barre). */
function daySample(day: number, slot: number, features: number[], label: 0 | 1, stepBars = 6): AiMetaSample {
  const t0 = START + day * DAY + slot * stepBars * BAR_MS;
  return { t0, t1: t0 + stepBars * BAR_MS, features, label };
}

function buildDay(
  day: number,
  count: number,
  featureOf: (index: number) => number,
  labelOf: (index: number) => 0 | 1,
  stepBars = 6
): AiMetaSample[] {
  return Array.from({ length: count }, (_, index) => daySample(day, index, [featureOf(index)], labelOf(index), stepBars));
}

function bars(closes: readonly number[]): KnowledgeBar[] {
  return closes.map((close, index) => ({
    t: 1_700_000_000_000 + index * BAR_MS,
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
    assert.equal(rocAuc([1, 0], [0.9]), null, 'array disallineati: nessuna metrica inventata');
    assert.equal(brierScore([1, 0], [1, 0]), 0);
    assert.equal(brierScore([1, 0], [0, 1]), 1);
    assert.equal(brierScore([1], []), null);
  });

  it('addestra un segnale separabile e resta deterministico', () => {
    const samples = Array.from({ length: 80 }, (_, index) => {
      const label: 0 | 1 = index % 2 === 0 ? 1 : 0;
      return daySample(0, index, [label === 1 ? 2 : -2, label === 1 ? 1 : -1], label);
    });
    const first = trainLogistic(samples);
    const second = trainLogistic(samples);
    assert.deepEqual(second, first);
    const probabilities = samples.map((row) => predictProbability(first, row.features));
    assert.equal(rocAuc(samples.map((row) => row.label), probabilities), 1);
    // Feature costanti: nessuna divisione per zero nella standardizzazione.
    const flat = trainLogistic([daySample(0, 0, [1, 1], 1), daySample(0, 1, [1, 1], 0)]);
    assert.ok(Number.isFinite(flat.bias));
    assert.ok(flat.weights.every((weight) => Number.isFinite(weight)));
  });

  it('blocchi di calendario: training solo passato e purge su tempo assoluto', () => {
    const config = { embargoBars: 3, minTestSamplesPerDay: 20 };
    const day0 = buildDay(0, 25, (index) => index % 4, (index) => (index % 2 === 0 ? 1 : 0));
    // Un evento di fine giornata con barriera lunga: la sua finestra entra nel
    // giorno dopo e deve essere purgata dal blocco del giorno 1.
    day0[24] = { ...day0[24], t1: START + DAY + 2 * BAR_MS };
    const day1 = buildDay(1, 25, (index) => index % 5, (index) => (index % 2 === 0 ? 1 : 0));
    const samples = [...day0, ...day1];
    const spans = buildAbsoluteSpans(samples, config);

    // Stesso istante = stesso span, anche se in origine erano ticker diversi.
    const sameTime = buildAbsoluteSpans([day1[0], { ...day1[1], t0: day1[0].t0, t1: day1[0].t1 }], config);
    assert.deepEqual(sameTime[0], sameTime[1]);
    assert.deepEqual(spans[0], {
      startIndex: Math.floor(day0[0].t0 / BAR_MS),
      endIndex: Math.floor((day0[0].t1 as number) / BAR_MS),
    });

    const blocks = calendarWalkForwardBlocks(samples, spans, config);
    assert.equal(blocks.length, 2);
    assert.deepEqual(blocks[0].testIndices, day0.map((_, index) => index));
    assert.deepEqual(blocks[0].trainIndices, [], 'il primo giorno non ha passato');
    // Giorno 1: in test solo il giorno 1, in training solo il giorno 0.
    assert.deepEqual(blocks[1].testIndices, day1.map((_, index) => 25 + index));
    assert.ok(blocks[1].trainIndices.every((index) => samples[index].t0 < START + DAY));
    // L'evento a cavallo della mezzanotte sovrappone il blocco: purgato.
    assert.ok(blocks[1].purgedIndices.includes(24), 'finestra che entra nel test = purge');
  });

  it('walk-forward: un blocco per giorno, il primo non valutato', () => {
    const samples = [0, 1, 2, 3, 4].flatMap((day) =>
      buildDay(day, 80, (index) => index % 7, (index) => (index % 2 === 0 ? 1 : 0), 2)
    );
    const config = { embargoBars: 3, iterations: 100, bootstrapResamples: 200 };
    const report = evaluateMetaModel(samples, config);
    assert.equal(report.version, AI_META_MODEL_VERSION);
    assert.equal(report.days, 5);
    assert.equal(report.folds.length, 5);
    assert.match(report.folds[0].day, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(report.folds[0].evaluated, false);
    assert.ok(report.folds.slice(1).every((fold) => fold.evaluated === true));
    assert.ok(report.folds[1].day > report.folds[0].day, 'blocchi in ordine di calendario');
    // Determinismo: due valutazioni identiche, bootstrap compreso.
    const again = evaluateMetaModel(samples, config);
    assert.deepEqual(JSON.parse(JSON.stringify(again)), JSON.parse(JSON.stringify(report)));

    // Predizioni con metadati per le diagnosi: una riga per campione di test,
    // con giorno e ticker, senza rieseguire nulla.
    const detailed = outOfFoldPredictions(samples.map((sample) => ({ ...sample, ticker: 'AAA' })), config);
    assert.equal(detailed.length, report.pooled.n);
    assert.ok(detailed.every((row) => /^\d{4}-\d{2}-\d{2}$/.test(row.day)));
    assert.ok(detailed.every((row) => row.ticker === 'AAA'));
    assert.equal(new Set(detailed.map((row) => row.day)).size, 4, 'il primo giorno non entra nelle predizioni');
    // Lettura dentro il giorno: una sola AUC, senza terze letture.
    assert.ok(report.dayStratified.meanDayAuc !== null);
    assert.equal(
      Object.keys(report.dayStratified).sort().join(','),
      'dayAucCi,evaluatedDays,meanDayAuc',
      'nel report c\'è una sola AUC dentro il giorno'
    );
  });

  it('bootstrap AUC: deterministico, dentro [0,1] e sensibile al segnale', () => {
    const labels = [1, 0, 1, 0, 1, 0, 1, 0];
    const strong = [0.9, 0.1, 0.85, 0.2, 0.8, 0.15, 0.95, 0.05];
    const first = bootstrapAucInterval(labels, strong, { bootstrapResamples: 300 });
    const second = bootstrapAucInterval(labels, strong, { bootstrapResamples: 300 });
    assert.deepEqual(second, first);
    assert.ok(first);
    assert.ok(first.lower >= 0 && first.upper <= 1);
    assert.ok(first.lower <= first.upper, 'intervallo definito');
    // Segnale forte: l'intervallo sta sopra il caso.
    assert.ok(first.lower > 0.5, `IC ${first.lower}–${first.upper}`);
    // Segnale invertito: sta sotto.
    const inverted = bootstrapAucInterval(labels, strong.map((p) => 1 - p), { bootstrapResamples: 300 });
    assert.ok(inverted && inverted.upper < 0.5);
    assert.equal(bootstrapAucInterval([1, 1], [0.2, 0.3]), null, 'una sola classe: nessun intervallo');
  });

  it('IC primario: ricampiona i giorni, non le righe', () => {
    // Quattro giorni, due con ranking perfetto e due ribaltati: le righe di uno
    // stesso giorno si muovono insieme, quindi l'incertezza vera è fra giorni.
    const dayPredictions = [0, 1, 2, 3].flatMap((day) => {
      const perfect = day % 2 === 0;
      return Array.from({ length: 40 }, (_, index) => {
        const label: 0 | 1 = index % 2 === 0 ? 1 : 0;
        const probability = perfect ? (label === 1 ? 0.8 : 0.2) : (label === 1 ? 0.2 : 0.8);
        return { fold: day, day: `2026-11-1${day}`, t0: day * DAY + index, label, probability };
      });
    });
    const first = bootstrapDayAucInterval(dayPredictions, { bootstrapResamples: 400 });
    const second = bootstrapDayAucInterval(dayPredictions, { bootstrapResamples: 400 });
    assert.deepEqual(second, first, 'stesso seed, stesso intervallo');
    assert.ok(first);
    assert.equal(first.clusters, 4);
    assert.equal(first.resamples, 400);
    // Metà giornate buone e metà cattive: l'intervallo deve poter arrivare agli
    // estremi, non stringersi su 0,5 come farebbe il bootstrap i.i.d. sulle righe.
    assert.ok(first.lower < 0.2, `lower ${first.lower}`);
    assert.ok(first.upper > 0.8, `upper ${first.upper}`);
    const rowWise = bootstrapAucInterval(
      dayPredictions.map((row) => row.label),
      dayPredictions.map((row) => row.probability),
      { bootstrapResamples: 400 }
    );
    assert.ok(rowWise);
    assert.ok(
      first.upper - first.lower > 2 * (rowWise.upper - rowWise.lower),
      `per giorno ${first.lower}–${first.upper} contro per righe ${rowWise.lower}–${rowWise.upper}`
    );
    const summary = dayStratifiedAuc(dayPredictions, { bootstrapResamples: 200 });
    assert.equal(summary.meanDayAuc, 0.5);
    assert.equal(summary.evaluatedDays, 4);
    assert.ok(summary.dayAucCi);
    // Un giorno a classe singola non è un cluster utilizzabile: resta fuori.
    const singleClass = [
      ...dayPredictions,
      ...Array.from({ length: 20 }, (_, index) => ({
        fold: 4,
        day: '2026-11-14',
        t0: 4 * DAY + index,
        label: 1 as const,
        probability: 0.7,
      })),
    ];
    const withSingle = bootstrapDayAucInterval(singleClass, { bootstrapResamples: 100 });
    assert.ok(withSingle);
    assert.equal(withSingle.clusters, 4, 'il giorno a classe singola non entra nei cluster');
  });

  it('un solo estimando: ogni giorno pesa uguale, non ogni evento', () => {
    // Giorno piccolo e perfetto, giorno grande e ribaltato: pesando gli eventi il
    // punto sarebbe ~0,05, pesando i giorni è 0,5.
    const small = Array.from({ length: 10 }, (_, index) => ({
      fold: 0,
      day: '2026-11-10',
      t0: index,
      label: (index % 2 === 0 ? 1 : 0) as 0 | 1,
      probability: index % 2 === 0 ? 0.9 : 0.1,
    }));
    const big = Array.from({ length: 200 }, (_, index) => ({
      fold: 1,
      day: '2026-11-11',
      t0: DAY + index,
      label: (index % 2 === 0 ? 1 : 0) as 0 | 1,
      probability: index % 2 === 0 ? 0.1 : 0.9,
    }));
    const summary = dayStratifiedAuc([...small, ...big], { bootstrapResamples: 200 });
    assert.equal(summary.evaluatedDays, 2);
    assert.equal(summary.meanDayAuc, 0.5, 'un giorno, un peso');
  });

  it('AUC sotto 0,5 archivia; intervallo che contiene 0,5 dice "indistinguibile"', () => {
    // Una sola classe e un solo giorno: non c'è nulla da valutare.
    const oneClass = buildDay(0, 60, (index) => index, () => 1);
    assert.equal(evaluateMetaModel(oneClass).verdict, 'insufficient');
    assert.equal(evaluateMetaModel(oneClass).vsChance, 'unknown');

    // Il rapporto fra feature ed etichetta si inverte: il training sul passato
    // predice al contrario sul test, e l'intervallo deve stare sotto 0,5.
    // Due giorni: il primo insegna il rapporto giusto, il secondo lo inverte.
    const featureOf = (index: number) => ((index * 7) % 20) / 10 - 1;
    const regimeFlip = [
      ...buildDay(0, 150, featureOf, (index) => (featureOf(index) > 0 ? 1 : 0), 1),
      ...buildDay(1, 150, featureOf, (index) => (featureOf(index) > 0 ? 0 : 1), 1),
    ];
    const bad = evaluateMetaModel(regimeFlip, {
      embargoBars: 2,
      iterations: 200,
      bootstrapResamples: 300,
    });
    assert.ok((bad.pooled.auc as number) < 0.5, `AUC ${bad.pooled.auc}`);
    assert.equal(bad.archived, true);
    assert.equal(bad.verdict, 'archived');
    assert.equal(bad.vsChance, 'below');
    // Riferimento onesto: se il Brier non scende sotto il predittore costante, il
    // modello non aggiunge nulla alla frequenza di classe.
    assert.ok(bad.pooled.brierBaseline !== null);
    assert.ok((bad.pooled.brierBaseline as number) > 0);
  });

  it('verdetto: decide l\'AUC dentro il giorno, il pooled è diagnostica', () => {
    // I numeri reali del report prima di questa modifica: il pooled sta sotto 0,5
    // con intervallo tutto sotto, ma dentro i giorni l'intervallo copre il caso.
    const pooledBelow = decideMetaModelVerdict(0.459, {
      level: 0.95,
      lower: 0.4252,
      upper: 0.4912,
      resamples: 2000,
      skipped: 0,
    });
    assert.equal(pooledBelow.verdict, 'archived');
    assert.equal(pooledBelow.vsChance, 'below');
    const withinDays = decideMetaModelVerdict(0.5031, {
      level: 0.95,
      lower: 0.4664,
      upper: 0.5403,
      resamples: 2000,
      skipped: 0,
    });
    assert.equal(withinDays.verdict, 'indistinguishable', '0,5031 con IC che copre il caso non è un edge');
    assert.equal(withinDays.archived, false, 'il pooled sotto 0,5 non archivia se dentro i giorni non c\'è inversione');
    assert.equal(withinDays.vsChance, 'indistinguishable');
    assert.equal(decideMetaModelVerdict(null, null).verdict, 'insufficient');
    assert.equal(decideMetaModelVerdict(null, null).vsChance, 'unknown');
    // Il punto non decide: sotto 0,5 con l'IC che copre il caso non si archivia...
    const belowButCovered = decideMetaModelVerdict(0.4915, {
      level: 0.95,
      lower: 0.38,
      upper: 0.59,
      resamples: 2000,
      skipped: 0,
    });
    assert.equal(belowButCovered.verdict, 'indistinguishable');
    assert.equal(belowButCovered.archived, false);
    // ...e sopra 0,5 con l'IC che copre il caso non si promuove.
    const aboveButCovered = decideMetaModelVerdict(0.51, {
      level: 0.95,
      lower: 0.44,
      upper: 0.58,
      resamples: 2000,
      skipped: 0,
    });
    assert.equal(aboveButCovered.verdict, 'indistinguishable');

    // End-to-end: probabilità più alte nei giorni con più LOWER, ranking perfetto
    // dentro ogni giorno. Il pooled crolla per composizione; il verdetto no.
    // Giorno 0 grande e bilanciato: fissa la relazione "x alto → UPPER" senza
    // che i giorni di test, molto sbilanciati, possano ribaltarne il segno.
    const day0: AiMetaSample[] = Array.from({ length: 1000 }, (_, index) => {
      const x = (index % 20) / 10 - 1;
      const t0 = START + Math.floor(index / 4) * BAR_MS;
      return { t0, t1: t0 + BAR_MS, features: [x], label: x > 0 ? 1 : 0 };
    });
    // Giorno 1: x alti (probabilità alte) ma quasi tutti LOWER.
    const day1 = Array.from({ length: 100 }, (_, index) => daySample(1, index, [0.2 + index * 0.01], index >= 90 ? 1 : 0, 1));
    // Giorno 2: x bassi (probabilità basse) ma quasi tutti UPPER.
    const day2 = Array.from({ length: 100 }, (_, index) => daySample(2, index, [-1.19 + index * 0.01], index >= 10 ? 1 : 0, 1));
    const composition = evaluateMetaModel([...day0, ...day1, ...day2], {
      embargoBars: 2,
      iterations: 300,
      bootstrapResamples: 300,
    });
    assert.ok((composition.pooled.auc as number) < 0.45, `pooled ${composition.pooled.auc}`);
    assert.equal(composition.pooled.vsChance, 'below', 'il pooled resta una diagnosi sotto 0,5');
    // Le AUC dei singoli giorni sono 1, mentre il pool scende a 0,19 per la sola
    // composizione: il verdetto segue la media per giorno.
    assert.equal(composition.dayStratified.meanDayAuc, 1);
    assert.equal(composition.verdict, 'kept', 'ranking perfetto dentro i giorni: nessuna archiviazione');
    assert.equal(composition.archived, false);
    assert.equal(composition.vsChance, 'above');
  });

  it('verdetto: `kept` solo con intervallo sopra 0,5, mai su un pareggio', () => {
    // Relazione stabile in entrambi i giorni: l'intervallo sta sopra il caso.
    const featureOf = (index: number) => (index % 2 === 0 ? 2 : -2);
    const strong = [
      ...buildDay(0, 90, featureOf, (index) => (featureOf(index) > 0 ? 1 : 0), 2),
      ...buildDay(1, 90, featureOf, (index) => (featureOf(index) > 0 ? 1 : 0), 2),
    ];
    const report = evaluateMetaModel(strong, { embargoBars: 2, iterations: 200, bootstrapResamples: 300 });
    assert.equal(report.vsChance, 'above');
    assert.equal(report.verdict, 'kept');
    assert.equal(report.archived, false);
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

  it('differenza fra AUC di due periodi: deterministica e con segno', () => {
    const labels = [1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0];
    const good = [0.9, 0.1, 0.8, 0.2, 0.85, 0.15, 0.95, 0.05, 0.7, 0.3, 0.75, 0.25];
    const bad = good.map((p) => 1 - p);
    const diff = bootstrapAucDifference({ labels, probabilities: good }, { labels, probabilities: bad }, { bootstrapResamples: 300 });
    const again = bootstrapAucDifference({ labels, probabilities: good }, { labels, probabilities: bad }, { bootstrapResamples: 300 });
    assert.deepEqual(again, diff);
    assert.ok(diff);
    assert.equal(diff.estimate, -1, 'AUC 0 contro AUC 1');
    assert.ok(diff.lower <= diff.estimate && diff.upper >= diff.estimate);
    assert.equal(
      bootstrapAucDifference({ labels: [1, 1], probabilities: [0.2, 0.3] }, { labels, probabilities: good }),
      null
    );
  });

  it('configurazione di default dichiarata', () => {
    assert.equal(AI_META_MODEL_DEFAULTS.embargoBars > 0, true);
    assert.equal(AI_META_MODEL_DEFAULTS.l2 > 0, true);
    assert.equal(AI_META_MODEL_DEFAULTS.barMs, 5 * 60_000);
    assert.ok(AI_META_MODEL_DEFAULTS.labelHorizonBars > 0);
    assert.ok(AI_META_MODEL_DEFAULTS.minTestSamplesPerDay > 0);
    assert.ok(AI_META_MODEL_DEFAULTS.bootstrapResamples > 0);
  });
});

describe('leakage probe (follow-up punto 1)', () => {
  it('segnale vero: nessuna fuga dalle etichette, originale sopra il nullo', () => {
    const samples = [0, 1, 2, 3, 4].flatMap((day) =>
      buildDay(day, 60, (index) => (index % 2 === 0 ? 2 : -2), (index) => (index % 2 === 0 ? 1 : 0), 2)
    );
    const probe = leakageProbe(samples, { iterations: 200, bootstrapResamples: 200 }, { shuffles: 60 });
    assert.equal(probe.labelLeakage, false, 'distribuzione nulla centrata su 0,5');
    assert.equal(probe.originalExceedsNull, true, 'segnale vero supera il nullo');
    assert.equal(probe.verdict, 'no_leakage_detected');
    assert.equal(probe.featureImportance.length, 1);
    assert.ok((probe.featureImportance[0].drop as number) > 0, 'la feature informativa ha drop positivo');
  });

  it('etichette mescolate: la sonda non inventa segnale', () => {
    // Campione con feature costante e etichette casuali: nessun segnale, nessuna fuga.
    const samples = [0, 1, 2, 3].flatMap((day) =>
      buildDay(day, 40, (index) => (index % 5) / 10, (index) => (index % 3 === 0 ? 1 : 0), 2)
    );
    const probe = leakageProbe(samples, { iterations: 100, bootstrapResamples: 100 }, { shuffles: 40 });
    assert.equal(probe.labelLeakage, false);
    // Con etichette quasi casuali la distribuzione nulla resta centrata su 0,5.
    assert.ok(probe.nullMean !== null && Math.abs((probe.nullMean as number) - 0.5) <= 0.1);
  });

  it('campione troppo piccolo: insufficiente, nessuna conclusione', () => {
    const samples = buildDay(0, 5, (index) => index, (index) => (index % 2 === 0 ? 1 : 0), 1);
    const probe = leakageProbe(samples, {}, { shuffles: 10 });
    assert.equal(probe.verdict, 'insufficient');
    assert.equal(probe.nullDistribution.length, 0);
  });

  it('determinismo: stessi input, stesso risultato', () => {
    const samples = [0, 1, 2, 3].flatMap((day) =>
      buildDay(day, 50, (index) => (index % 2 === 0 ? 1.5 : -1.5), (index) => (index % 2 === 0 ? 1 : 0), 2)
    );
    const a = leakageProbe(samples, { iterations: 150, bootstrapResamples: 150 }, { shuffles: 30 });
    const b = leakageProbe(samples, { iterations: 150, bootstrapResamples: 150 }, { shuffles: 30 });
    assert.deepEqual(JSON.parse(JSON.stringify(a)), JSON.parse(JSON.stringify(b)));
  });
});

describe('regime stratification (follow-up punto 4)', () => {
  it('separa volatilità e trend: un regime perfetto e uno invertito non si annullano', () => {
    const rows: import('../../server/aiMetaModel').AiMetaPrediction[] = [];
    for (let day = 0; day < 6; day += 1) {
      const vol = day % 3 === 0 ? 0.01 : day % 3 === 1 ? 0.03 : 0.05;
      for (let index = 0; index < 40; index += 1) {
        const label: 0 | 1 = index % 2 === 0 ? 1 : 0;
        // Bassa volatilità: probabilità segue l'etichetta; alta: la ribalta.
        const probability =
          vol === 0.01 ? (label === 1 ? 0.9 : 0.1) : vol === 0.05 ? (label === 1 ? 0.1 : 0.9) : 0.5;
        rows.push({
          fold: day,
          day: `2026-11-${String(10 + day).padStart(2, '0')}`,
          t0: day * DAY + index,
          label,
          probability,
          vol20: vol,
          ret20: index % 2 === 0 ? 0.02 : -0.02,
        });
      }
    }
    const strata = regimeStratifiedAuc(rows, { bootstrapResamples: 200 });
    const low = strata.find((s) => s.dimension === 'volatility' && s.value === 'low');
    const high = strata.find((s) => s.dimension === 'volatility' && s.value === 'high');
    assert.ok(low && high);
    assert.equal(low.auc, 1, 'bassa volatilità: ranking perfetto');
    assert.equal(high.auc, 0, 'alta volatilità: ranking invertito');
    assert.equal(
      strata.filter((s) => s.dimension === 'volatility').reduce((n, s) => n + s.n, 0),
      rows.length,
      'ogni riga finisce in un regime di volatilità'
    );
    const up = strata.find((s) => s.dimension === 'trend' && s.value === 'up');
    const down = strata.find((s) => s.dimension === 'trend' && s.value === 'down');
    assert.ok(up && down);
    assert.equal(up.n + down.n, rows.length, 'trend up/down coprono tutte le righe');
    // Determinismo: stessi input, stessi intervalli.
    const again = regimeStratifiedAuc(rows, { bootstrapResamples: 200 });
    assert.deepEqual(JSON.parse(JSON.stringify(again)), JSON.parse(JSON.stringify(strata)));
  });

  it('il report include i regimi senza cambiare il verdetto', () => {
    const samples = [0, 1, 2, 3].flatMap((day) =>
      buildDay(day, 60, (index) => (index % 2 === 0 ? 2 : -2), (index) => (index % 2 === 0 ? 1 : 0), 2)
    );
    const report = evaluateMetaModel(samples, { iterations: 150, bootstrapResamples: 150 });
    assert.ok(Array.isArray(report.regimes));
    assert.ok(report.regimes.some((s) => s.dimension === 'volatility'));
    assert.ok(report.regimes.some((s) => s.dimension === 'trend'));
    assert.equal(report.verdict, 'kept', 'il verdetto resta quello dei giorni valutati');
  });
});
