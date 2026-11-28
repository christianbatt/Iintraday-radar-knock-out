/**
 * MISURA DEL PANNELLO CATALIZZATORE SUI DATI REALI (punto 2.4).
 *
 * Prende le stesse fonti della calibrazione (log shadow AI + esiti forward di
 * Shadow V1-live) e stampa i quattro aggregati aggiunti al pannello:
 *
 * - bande di bonus (`0` / `1-7` / `8-15`) con `n` e R netto medio;
 * - edge `8-15` meno `0` con intervallo bootstrap della differenza;
 * - falsi veti (righe `SCARTO` che hanno chiuso in positivo) con denominatore;
 * - fonte del veto e quota `text-legacy` (veti senza alcun campo strutturato).
 *
 * In più conta esplicitamente **quante righe storiche finiscono in
 * `text-legacy` solo perché non hanno `vetoSource`**: quel campo è stato scritto
 * per la prima volta in `3a98fda`, quindi ogni riga precedente non può averlo.
 *
 * Deterministico e in sola lettura: nessuna chiamata di rete, nessun orologio
 * implicito nei numeri (solo `generatedAt`), nessun effetto sulla selezione.
 * Scrive il JSON committabile in `artifacts/audit/`.
 */

import fs from 'node:fs';
import path from 'node:path';

import { buildAiCalibration, type AiCalibrationEntry, type AiCalibrationForwardPoint } from '../src/server/aiCalibration';
import { readAiShadowLog } from '../src/server/aiShadowLog';

const ROOT = process.cwd();
const OUT_DIR = path.join(ROOT, 'artifacts', 'audit');
const OUT_PATH = path.join(OUT_DIR, 'catalyst-panel-2026-11-28.json');
const AI_LOG_PATH = path.join(ROOT, 'shadow_ai_log.jsonl');

const POPULATIONS = [
  'artifacts/shadow_v1_live/signals.jsonl',
  'artifacts/shadow_v1_live/near_miss.jsonl',
  'artifacts/shadow_v1_live/rejected.jsonl',
] as const;

const RESOLVED = new Set(['STOP', 'TARGET', 'EXPIRED']);

interface RawForward {
  key?: unknown;
  ticker?: unknown;
  decidedAtMs?: unknown;
  r?: unknown;
  status?: unknown;
}

function readJsonl(relativePath: string): RawForward[] {
  const full = path.join(ROOT, relativePath);
  if (!fs.existsSync(full)) return [];
  return fs
    .readFileSync(full, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as RawForward];
      } catch {
        return [];
      }
    });
}

function readForwardPoints(): AiCalibrationForwardPoint[] {
  const points: AiCalibrationForwardPoint[] = [];
  for (const relativePath of POPULATIONS) {
    const records = readJsonl(relativePath);
    records.forEach((record, index) => {
      if (typeof record.status !== 'string' || !RESOLVED.has(record.status)) return;
      if (typeof record.r !== 'number' || !Number.isFinite(record.r)) return;
      if (typeof record.decidedAtMs !== 'number' || !Number.isFinite(record.decidedAtMs)) return;
      if (typeof record.ticker !== 'string' || record.ticker.length === 0) return;
      points.push({
        key:
          typeof record.key === 'string' && record.key.length > 0
            ? record.key
            : `${path.basename(relativePath)}:${index}`,
        ticker: record.ticker,
        decidedAtMs: record.decidedAtMs,
        r: record.r,
        status: record.status as AiCalibrationForwardPoint['status'],
      });
    });
  }
  return points;
}

function readEntries(): AiCalibrationEntry[] {
  if (!fs.existsSync(AI_LOG_PATH)) return [];
  return readAiShadowLog(0, AI_LOG_PATH).map((entry) => ({
    id: entry.id,
    timestamp: entry.timestamp,
    ticker: entry.ticker,
    market: entry.market,
    direction: entry.direction,
    source: entry.source,
    aiOutcome: entry.aiOutcome,
    aiCategory: entry.aiCategory,
    candidateKey: entry.candidateKey ?? null,
    evaluated: entry.evaluated,
    discarded: entry.discarded,
    discardReason: entry.discardReason,
    decision: entry.decision ?? null,
    promptVersion: entry.promptVersion ?? null,
    model: entry.model ?? null,
    vetoReason: entry.vetoReason ?? null,
    vetoSource: entry.vetoSource ?? null,
  }));
}

const entries = readEntries();
const forward = readForwardPoints();
const nowMs = Date.now();
const calibration = buildAiCalibration({
  entries,
  forward,
  nowMs,
  generatedAt: new Date(nowMs).toISOString(),
  minSample: 30,
});

const catalystRows = entries.filter((entry) => entry.source === 'catalyst');
const catalystVetoRows = catalystRows.filter((entry) => entry.decision === 'SCARTO');
const vetoRowsWithoutSource = catalystVetoRows.filter(
  (entry) => entry.vetoSource !== 'deterministic' && entry.vetoSource !== 'llm'
);
const vetoRowsWithReasonButNoSource = vetoRowsWithoutSource.filter(
  (entry) => typeof entry.vetoReason === 'string' && entry.vetoReason.length > 0
);
const rowsWithSourceField = entries.filter(
  (entry) => entry.vetoSource === 'deterministic' || entry.vetoSource === 'llm'
).length;

const catalystLift = calibration.catalystLift;
const report = {
  generatedAt: new Date(nowMs).toISOString(),
  source: 'shadow_ai_log.jsonl + artifacts/shadow_v1_live/{signals,near_miss,rejected}.jsonl',
  aiLog: {
    path: 'shadow_ai_log.jsonl',
    exists: fs.existsSync(AI_LOG_PATH),
    rows: entries.length,
    bySource: entries.reduce<Record<string, number>>((acc, entry) => {
      acc[entry.source] = (acc[entry.source] ?? 0) + 1;
      return acc;
    }, {}),
  },
  forwardPoints: forward.length,
  calibration: {
    matched: calibration.counts.matched,
    matchedCatalysts: catalystLift.matchedCatalysts,
    bands: catalystLift.bands,
    highVsZero: catalystLift.highVsZero,
    falseVetoes: catalystLift.falseVetoes,
    vetoSourceMix: catalystLift.vetoSourceMix,
  },
  legacy: {
    catalystRows: catalystRows.length,
    catalystVetoRows: catalystVetoRows.length,
    vetoRowsWithoutStructuredSource: vetoRowsWithoutSource.length,
    /** Il campo esiste solo dal commit `3a98fda`: ogni riga precedente non può averlo. */
    vetoSourceFieldPresent: rowsWithSourceField,
    vetoRowsWithReasonButNoSource: vetoRowsWithReasonButNoSource.length,
    note:
      'Le righe scritte prima di 3a98fda non hanno vetoSource: finiscono in text-legacy per costruzione, ' +
      'non perché il veto sia stato davvero deciso dalla prosa.',
  },
};

console.log('== Pannello catalizzatore sui dati reali (2.4) ==');
console.log(
  `log AI: ${report.aiLog.exists ? 'presente' : 'ASSENTE'} · righe ${report.aiLog.rows} · ` +
    `per fonte ${JSON.stringify(report.aiLog.bySource)}`
);
console.log(`esiti forward leggibili: ${report.forwardPoints} · righe abbinate: ${calibration.counts.matched}`);
console.log(`catalizzatori abbinati: ${catalystLift.matchedCatalysts}`);
console.log(
  `bande: ${catalystLift.bands.map((band) => `${band.band} n=${band.n} R netto ${band.meanRNet ?? '—'}`).join(' · ')}`
);
console.log(
  catalystLift.highVsZero
    ? `alto vs zero: ΔR netto ${catalystLift.highVsZero.edgeRNet} IC95% [${catalystLift.highVsZero.lower}, ${catalystLift.highVsZero.upper}] n=${catalystLift.highVsZero.nHigh} vs ${catalystLift.highVsZero.nZero}`
    : 'alto vs zero: non calcolabile (meno di due righe per lato)'
);
console.log(
  `falsi veti: n=${catalystLift.falseVetoes.n} su ${catalystLift.falseVetoes.vetoed} ` +
    `(${catalystLift.falseVetoes.sharePct ?? '—'}%)`
);
console.log(
  `fonte del veto: deterministico ${catalystLift.vetoSourceMix.deterministic} · ` +
    `llm ${catalystLift.vetoSourceMix.llm} · solo prosa ${catalystLift.vetoSourceMix.textLegacy} ` +
    `(${catalystLift.vetoSourceMix.textLegacyPct ?? '—'}%)`
);
console.log(
  `text-legacy per assenza del campo: ${report.legacy.vetoRowsWithoutStructuredSource} righe su ` +
    `${report.legacy.catalystVetoRows} veti del catalizzatore ` +
    `(di cui ${report.legacy.vetoRowsWithReasonButNoSource} con vetoReason ma senza fonte)`
);

if (!fs.existsSync(OUT_DIR)) fs.mkdirSync(OUT_DIR, { recursive: true });
fs.writeFileSync(OUT_PATH, JSON.stringify(report, null, 2) + '\n');
console.log(`report: ${path.relative(ROOT, OUT_PATH)}`);
