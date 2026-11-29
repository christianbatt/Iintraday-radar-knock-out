/**
 * Lettura dei campioni per il punto 8.2 (condivisa fra report e diagnosi).
 *
 * Un solo posto che sa dove stanno dataset e barre e come si costruiscono i
 * campioni: se cambia il dataset di 8.1 si aggiorna qui, non in due script.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type { KnowledgeBar } from '../src/knowledge/shadowAlgorithms';
import { buildEventFeatures, type AiMetaSample } from '../src/server/aiMetaModel';

const ROOT = process.cwd();
export const DATASET_PATH = path.join(ROOT, 'artifacts', 'datasets', 'events-2026-11-29.json');
export const BARS_PATH = path.join(ROOT, 'artifacts', 'shadow_v1_live', 'bars.json');

export interface MetaSampleCounts {
  includedUpper: number;
  includedLower: number;
  excludedVertical: number;
  excludedUnresolved: number;
  excludedMissingFeatures: number;
}

export interface MetaSampleSet {
  samples: AiMetaSample[];
  counts: MetaSampleCounts;
  rows: number;
  datasetExists: boolean;
  sources: { dataset: string; bars: string };
  /** SHA-256 del contenuto di bars.json: provenienza dei dati derivati. */
  barsHash: string | null;
}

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

export function loadMetaSamples(): MetaSampleSet {
  const datasetExists = fs.existsSync(DATASET_PATH);
  const barsHash = fs.existsSync(BARS_PATH)
    ? crypto.createHash('sha256').update(fs.readFileSync(BARS_PATH)).digest('hex')
    : null;
  const dataset = datasetExists
    ? (JSON.parse(fs.readFileSync(DATASET_PATH, 'utf8')) as { rows?: DatasetRow[] })
    : { rows: [] };
  const barsByTicker = readBarsByTicker();
  const rows = Array.isArray(dataset.rows) ? dataset.rows : [];
  const counts: MetaSampleCounts = {
    includedUpper: 0,
    includedLower: 0,
    excludedVertical: 0,
    excludedUnresolved: 0,
    excludedMissingFeatures: 0,
  };
  const samples: AiMetaSample[] = [];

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
    samples.push({
      t0,
      t1: typeof row.t1 === 'number' && Number.isFinite(row.t1) ? row.t1 : null,
      features,
      label: label === 1 ? 1 : 0,
      ticker,
    });
    if (label === 1) counts.includedUpper += 1;
    else counts.includedLower += 1;
  }

  return {
    samples,
    counts,
    rows: rows.length,
    datasetExists,
    sources: { dataset: path.relative(ROOT, DATASET_PATH), bars: path.relative(ROOT, BARS_PATH) },
    barsHash,
  };
}
