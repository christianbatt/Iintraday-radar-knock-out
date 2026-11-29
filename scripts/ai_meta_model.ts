/**
 * META-MODELLO LOGISTICO SUL DATASET 8.1 (punto 8.2).
 *
 * Legge `artifacts/datasets/events-2026-11-29.json` e le barre che lo hanno
 * prodotto, costruisce le feature causali di ogni evento e valuta il logistico
 * in walk-forward purged (purge + embargo). Scrive il report in `artifacts/audit/`.
 *
 * Nessun `generatedAt`: a parità di dataset e configurazione il report è identico,
 * quindi due esecuzioni si possono confrontare con `cmp`.
 *
 * Uso: `npx tsx scripts/ai_meta_model.ts`
 */

import fs from 'node:fs';
import path from 'node:path';

import type { KnowledgeBar } from '../src/knowledge/shadowAlgorithms';
import {
  AI_META_MODEL_FEATURE_NAMES,
  buildEventFeatures,
  evaluateMetaModel,
  type AiMetaSample,
} from '../src/server/aiMetaModel';

const ROOT = process.cwd();
const OUT_DIR = path.join(ROOT, 'artifacts', 'audit');
const OUT_PATH = path.join(OUT_DIR, 'meta-model-2026-11-29.json');
const DATASET_PATH = path.join(ROOT, 'artifacts', 'datasets', 'events-2026-11-29.json');
const BARS_PATH = path.join(ROOT, 'artifacts', 'shadow_v1_live', 'bars.json');

interface DatasetRow {
  ticker?: unknown;
  eventIndex?: unknown;
  t0?: unknown;
  t1?: unknown;
  label?: unknown;
}

function readBarsByTicker(): Record<string, KnowledgeBar[]> {
  const byTicker: Record<string, KnowledgeBar[]> = {};
  if (!fs.existsSync(BARS_PATH)) return byTicker;
  const parsed = JSON.parse(fs.readFileSync(BARS_PATH, 'utf8')) as { entries?: unknown };
  const entries = Array.isArray(parsed.entries)
    ? parsed.entries
    : parsed.entries && typeof parsed.entries === 'object'
      ? Object.values(parsed.entries)
      : [];
  for (const entry of entries as Array<{ ticker?: unknown; bars?: unknown }>) {
    if (!entry || typeof entry.ticker !== 'string' || !Array.isArray(entry.bars)) continue;
    byTicker[entry.ticker] = entry.bars as KnowledgeBar[];
  }
  return byTicker;
}

const datasetExists = fs.existsSync(DATASET_PATH);
const dataset = datasetExists
  ? (JSON.parse(fs.readFileSync(DATASET_PATH, 'utf8')) as { rows?: DatasetRow[] })
  : { rows: [] };
const barsByTicker = readBarsByTicker();
const rows = Array.isArray(dataset.rows) ? dataset.rows : [];

const samples: AiMetaSample[] = [];
// `included*` sono i campioni entrati; `excluded*` quelli lasciati fuori, con il perché.
const counts = {
  includedUpper: 0,
  includedLower: 0,
  excludedVertical: 0,
  excludedUnresolved: 0,
  excludedMissingFeatures: 0,
};
for (const row of rows) {
  const ticker = typeof row.ticker === 'string' ? row.ticker : null;
  const eventIndex = typeof row.eventIndex === 'number' ? row.eventIndex : null;
  const t0 = typeof row.t0 === 'number' ? row.t0 : null;
  const label = row.label;
  if (label !== 1 && label !== -1) {
    if (label === 0) counts.excludedVertical += 1;
    else counts.excludedUnresolved += 1;
    continue;
  }
  if (!ticker || eventIndex === null || t0 === null) {
    counts.excludedMissingFeatures += 1;
    continue;
  }
  const bars = barsByTicker[ticker];
  const features = bars ? buildEventFeatures(bars, eventIndex) : null;
  if (!features) {
    counts.excludedMissingFeatures += 1;
    continue;
  }
  // La finestra per la purga è in TEMPO (t0 → t1): la conversione in slot
  // assoluti la fa il modulo, qui si passano solo millisecondi.
  samples.push({
    t0,
    t1: typeof row.t1 === 'number' && Number.isFinite(row.t1) ? row.t1 : null,
    features,
    label: label === 1 ? 1 : 0,
  });
  if (label === 1) counts.includedUpper += 1;
  else counts.includedLower += 1;
}

const report = evaluateMetaModel(samples);

const output = {
  source: {
    dataset: path.relative(ROOT, DATASET_PATH),
    bars: path.relative(ROOT, BARS_PATH),
    datasetExists,
  },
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
  `dataset: ${datasetExists ? 'presente' : 'ASSENTE'} · righe ${rows.length} · campioni ${report.samples} ` +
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
console.log(
  `aggregata out-of-fold: n ${report.pooled.n} · AUC ${report.pooled.auc ?? '—'} ` +
    `[IC ${ci ? `${ci.lower}–${ci.upper}` : '—'}] · Brier ${report.pooled.brier ?? '—'} ` +
    `(costante ${report.pooled.brierBaseline ?? '—'}) ` +
    `→ ${report.verdict}${report.archived ? ' (archiviato: AUC sotto 0,5)' : ''} · vs caso: ${report.vsChance}`
);
if (report.verdict === 'insufficient') {
  console.log('campione o etichette insufficienti: il modello non è valutabile e non si dichiara nulla di più.');
}

if (!fs.existsSync(OUT_DIR)) fs.mkdirSync(OUT_DIR, { recursive: true });
fs.writeFileSync(OUT_PATH, JSON.stringify(output, null, 2) + '\n');
console.log(`report: ${path.relative(ROOT, OUT_PATH)}`);
