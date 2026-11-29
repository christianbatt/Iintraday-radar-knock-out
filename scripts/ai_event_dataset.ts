/**
 * DATASET EVENT-BASED SUI DATI REALI (punto 8.1).
 *
 * Legge le barre che esistono già in `artifacts/shadow_v1_live/bars.json`,
 * campiona gli eventi con CUSUM e li etichetta con le barriere triple, poi scrive
 * il dataset in `artifacts/datasets/`.
 *
 * Determinismo: `nowMs` non è `Date.now()` ma l'istante in cui l'ultima barra è
 * chiusa (`max(t) + barMs`), quindi due esecuzioni sugli stessi dati producono lo
 * stesso file. Nessuna rete, nessuna scrittura fuori da `artifacts/datasets/`:
 * questo dataset non entra nella selezione e non è letto dagli handler.
 *
 * Uso: `npx tsx scripts/ai_event_dataset.ts`
 */

import fs from 'node:fs';
import path from 'node:path';

import { IND_BAR_MS } from '../src/config/tradingParams';
import type { KnowledgeBar } from '../src/knowledge/shadowAlgorithms';
import {
  AI_EVENT_DATASET_DEFAULTS,
  buildAiEventDataset,
} from '../src/server/aiEventDataset';

const ROOT = process.cwd();
const OUT_DIR = path.join(ROOT, 'artifacts', 'datasets');
const OUT_PATH = path.join(OUT_DIR, 'events-2026-11-29.json');
const BARS_PATH = path.join(ROOT, 'artifacts', 'shadow_v1_live', 'bars.json');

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

const barsByTicker = readBarsByTicker();
let lastBarTs = 0;
for (const bars of Object.values(barsByTicker)) {
  for (const bar of bars) {
    if (Number.isFinite(bar.t) && bar.t > lastBarTs) lastBarTs = bar.t;
  }
}
// Con `nowMs = ultima barra + durata`, ogni barra disponibile risulta chiusa e
// nessun evento resta troncato dall'orologio della macchina.
const nowMs = lastBarTs > 0 ? lastBarTs + IND_BAR_MS : 0;
const dataset = buildAiEventDataset({ barsByTicker, nowMs });

const output = {
  generatedAt: new Date().toISOString(),
  source: 'artifacts/shadow_v1_live/bars.json',
  note:
    'Dataset diagnostico: nessun effetto su selezione, gate o punteggi. `nowMs` è l\'ultima barra chiusa, ' +
    'non l\'orologio della macchina, così il file è riproducibile.',
  limitations: [
    'Le barre disponibili coprono solo i ticker presenti nello shadow V1-live, non un universo completo.',
    'La soglia CUSUM è una frazione del prezzo medio del ticker: è un\'ipotesi, non una calibrazione.',
    'Le barriere triple sono le ipotesi del modulo (2% / 2% / 48 barre), non i livelli reali dei setup.',
    'Gli eventi senza orizzonte verticale restano UNRESOLVED e non sono etichettati: non si inventa un esito.',
  ],
  ...dataset,
};

console.log('== Dataset event-based (8.1) ==');
console.log(
  `ticker ${dataset.summary.tickers} · barre ${dataset.summary.bars} · eventi ${dataset.summary.events} ` +
    `· etichettati ${dataset.summary.labeled} · non risolti ${dataset.summary.unresolved}`
);
console.log(
  `etichette: UPPER ${dataset.summary.upper} · LOWER ${dataset.summary.lower} · VERTICAL ${dataset.summary.vertical} ` +
    `· quota UPPER sugli etichettati ${dataset.summary.upperShare ?? '—'}`
);
console.log(
  `config: soglia ${AI_EVENT_DATASET_DEFAULTS.threshold} · barriere ${AI_EVENT_DATASET_DEFAULTS.upperFraction}/${AI_EVENT_DATASET_DEFAULTS.lowerFraction} ` +
    `· verticale ${AI_EVENT_DATASET_DEFAULTS.verticalBars} barre · nowMs ${dataset.nowMs}`
);
for (const ticker of dataset.byTicker) {
  console.log(
    `  ${ticker.ticker}: barre ${ticker.bars} (chiuse ${ticker.closedBars}) eventi ${ticker.events} ` +
      `U ${ticker.upper} L ${ticker.lower} V ${ticker.vertical} NR ${ticker.unresolved}`
  );
}
if (dataset.summary.events === 0) {
  console.log('nessun evento: con questi dati il dataset è vuoto e va dichiarato, non riempito.');
}

if (!fs.existsSync(OUT_DIR)) fs.mkdirSync(OUT_DIR, { recursive: true });
fs.writeFileSync(OUT_PATH, JSON.stringify(output, null, 2) + '\n');
console.log(`dataset: ${path.relative(ROOT, OUT_PATH)}`);
