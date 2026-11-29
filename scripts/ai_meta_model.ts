/**
 * META-MODELLO LOGISTICO SUL DATASET 8.1 (punto 8.2).
 *
 * Legge i campioni (dataset + barre), valuta il logistico in walk-forward purged
 * con blocchi di calendario e scrive il report in `artifacts/audit/`.
 *
 * Nessun `generatedAt`: a parità di dataset e configurazione il report è identico,
 * quindi due esecuzioni si possono confrontare con `cmp`.
 *
 * Uso: `npx tsx scripts/ai_meta_model.ts`
 */

import fs from 'node:fs';
import path from 'node:path';

import {
  AI_META_MODEL_FEATURE_NAMES,
  evaluateMetaModel,
} from '../src/server/aiMetaModel';
import { loadMetaSamples } from './ai_meta_samples';

const ROOT = process.cwd();
const OUT_DIR = path.join(ROOT, 'artifacts', 'audit');
const OUT_PATH = path.join(OUT_DIR, 'meta-model-2026-11-29.json');

const { samples, counts, rows, datasetExists, sources, barsHash } = loadMetaSamples();
const report = evaluateMetaModel(samples);

const output = {
  source: { ...sources, datasetExists },
  barsHash,
  features: AI_META_MODEL_FEATURE_NAMES,
  purgeUnits: 'absolute_bar_slots (t / barMs): gli indici di barra locali di ticker diversi non sono confrontabili',
  sampleCounts: counts,
  ...report,
  limitations: [
    'Le etichette VERTICAL e gli eventi non risolti restano fuori: il problema qui è a due classi.',
    'Gli eventi dello stesso ticker possono sovrapporsi: purge ed embargo riducono ma non eliminano la correlazione fra campioni vicini.',
    'Le barriere (2% / 2% / 48 barre) e la soglia CUSUM sono ipotesi di 8.1, non livelli operativi.',
    'Il modello non è usato da nessun percorso di produzione: il report serve a decidere se ha senso proseguire (8.3).',
  ],
};

console.log('== Meta-modello logistico (8.2) ==');
console.log(
  `dataset: ${datasetExists ? 'presente' : 'ASSENTE'} · righe ${rows} · campioni ${report.samples} ` +
    `(UPPER ${report.positives}, LOWER ${report.negatives}) · conteggi ${JSON.stringify(counts)}`
);
console.log(
  `feature: ${AI_META_MODEL_FEATURE_NAMES.join(', ')} · ${report.days} giorni · blocchi da almeno ` +
    `${report.config.minTestSamplesPerDay} campioni e ${report.config.minTrainSamples} di training · ` +
    `embargo ${report.config.embargoBars} barre`
);
for (const fold of report.folds) {
  console.log(
    `  blocco ${fold.fold} (${fold.day}): train ${fold.trainSize} test ${fold.testSize} ` +
      `purgati ${fold.purged} embargo ${fold.embargoed} → ` +
      (fold.evaluated ? `AUC ${fold.auc ?? '—'} Brier ${fold.brier ?? '—'}` : 'non valutato (nessun passato)')
  );
}
const ci = report.pooled.aucCi;
const primary = report.dayStratified;
const primaryCi = primary.dayAucCi;
console.log(
  `primaria, media delle AUC giornaliere (un giorno un peso): ${primary.meanDayAuc ?? '—'} ` +
    `[IC per giorno ${primaryCi ? `${primaryCi.lower}–${primaryCi.upper}` : '—'} su ` +
    `${primaryCi?.clusters ?? 0} giorni] ` +
    `→ ${report.verdict}${report.archived ? ' (archiviato: IC tutto sotto 0,5)' : ''} · vs caso: ${report.vsChance}`
);
console.log(
  `diagnostica, pooled out-of-fold: n ${report.pooled.n} · AUC ${report.pooled.auc ?? '—'} ` +
    `[IC ${ci ? `${ci.lower}–${ci.upper}` : '—'}] · Brier ${report.pooled.brier ?? '—'} ` +
    `(costante ${report.pooled.brierBaseline ?? '—'}) · vs caso: ${report.pooled.vsChance} — non decide`
);
for (const regime of report.regimes) {
  const ci = regime.aucCi;
  console.log(
    `  regime ${regime.dimension}=${regime.value}: n ${regime.n} · AUC ${regime.auc ?? '—'} ` +
      `[IC per giorno ${ci ? `${ci.lower}–${ci.upper}` : '—'}] · vs caso: ${regime.vsChance}`
  );
}
if (report.verdict === 'insufficient') {
  console.log('campione o etichette insufficienti: il modello non è valutabile e non si dichiara nulla di più.');
}

if (!fs.existsSync(OUT_DIR)) fs.mkdirSync(OUT_DIR, { recursive: true });
fs.writeFileSync(OUT_PATH, JSON.stringify(output, null, 2) + '\n');
console.log(`report: ${path.relative(ROOT, OUT_PATH)}`);
