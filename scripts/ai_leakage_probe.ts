/**
 * Sonda di leakage del meta-modello (punto 1 del follow-up dell'audit).
 *
 * Uso: `npx tsx scripts/ai_leakage_probe.ts`
 */

import fs from 'node:fs';
import path from 'node:path';

import { leakageProbe } from '../src/server/aiMetaModel';
import { loadMetaSamples } from './ai_meta_samples';

const ROOT = process.cwd();
const OUT_DIR = path.join(ROOT, 'artifacts', 'audit');
const OUT_PATH = path.join(OUT_DIR, 'meta-model-leakage-2026-11-29.json');

const { samples, counts, rows, datasetExists, sources, barsHash } = loadMetaSamples();
const probe = leakageProbe(samples, {}, { shuffles: 200 });

const output = {
  source: { ...sources, datasetExists },
  barsHash,
  sampleCounts: counts,
  rows,
  ...probe,
  limitations: [
    'La sonda mescola etichette e feature ma non può escludere leakage da variabili non incluse (ticker, calendario).',
    'Con 5 giorni valutati la distribuzione nulla è grossolana: un p-value implicito non va letto come asintotico.',
    'La causalità delle feature resta garantita solo da buildEventFeatures e dal suo test (barre future non le muovono).',
  ],
};

console.log('== Sonda di leakage del meta-modello ==');
console.log(`dataset: ${datasetExists ? 'presente' : 'ASSENTE'} · righe ${rows} · campioni ${probe.originalPooledAuc === null ? 0 : samples.length}`);
console.log(`AUC pooled originale: ${probe.originalPooledAuc ?? '—'}`);
console.log(`AUC con etichette mescolate: ${probe.shuffledLabelPooledAuc ?? '—'}`);
console.log(`null media ${probe.nullMean ?? '—'} · p95 ${probe.nullP95 ?? '—'} · leakage da etichette: ${probe.labelLeakage}`);
console.log(`originale supera il nullo: ${probe.originalExceedsNull}`);
for (const feature of probe.featureImportance) {
  console.log(`  ${feature.name}: drop ${feature.drop ?? '—'} (permuted AUC ${feature.permutedPooledAuc ?? '—'})`);
}
console.log(`verdetto: ${probe.verdict} — ${probe.note}`);

if (!fs.existsSync(OUT_DIR)) fs.mkdirSync(OUT_DIR, { recursive: true });
fs.writeFileSync(OUT_PATH, JSON.stringify(output, null, 2) + '\n');
console.log(`report: ${path.relative(ROOT, OUT_PATH)}`);
