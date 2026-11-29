/**
 * MONITORAGGIO DEL DRIFT DELLA CALIBRAZIONE (punto 6 del follow-up).
 *
 * Uso: `npx tsx scripts/ai_drift_report.ts [--in=artifacts/audit/calibration-history.jsonl]`
 *
 * Legge una serie storica di metriche (una riga JSON per periodo: `{ "at",
 * "value", "n"? }`) e applica `detectCalibrationDrift`. Se il file non esiste,
 * lo dice: non inventa una serie. Scrive `artifacts/audit/drift-report.json`.
 */

import fs from 'node:fs';
import path from 'node:path';

import { detectCalibrationDrift, type AiDriftSeriesPoint } from '../src/utils/aiCalibrationDrift';

const ROOT = process.cwd();
const OUT_PATH = path.join(ROOT, 'artifacts', 'audit', 'drift-report.json');

function arg(name: string, fallback: string): string {
  const prefix = `--${name}=`;
  const found = process.argv.find((value) => value.startsWith(prefix));
  return found ? found.slice(prefix.length) : fallback;
}

const input = path.join(ROOT, arg('in', path.join('artifacts', 'audit', 'calibration-history.jsonl')));

function readSeries(file: string): AiDriftSeriesPoint[] {
  if (!fs.existsSync(file)) return [];
  const text = fs.readFileSync(file, 'utf8').trim();
  if (!text) return [];
  // Accetta sia JSONL sia un array JSON.
  if (text.startsWith('[')) {
    const parsed = JSON.parse(text) as unknown;
    return Array.isArray(parsed) ? (parsed as AiDriftSeriesPoint[]) : [];
  }
  const points: AiDriftSeriesPoint[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      points.push(JSON.parse(line) as AiDriftSeriesPoint);
    } catch {
      // Una riga rotta non deve fermare il monitor: viene saltata e contata.
    }
  }
  return points;
}

const series = readSeries(input);
const result = detectCalibrationDrift(series);

console.log('== Drift della calibrazione ==');
console.log(
  `serie ${result.points} punti (${result.used} con valore) · finestra ${result.window} · soglia |z| ${result.thresholdZ}`
);
if (!result.latest) {
  console.log(`nessun punto valutabile in ${path.relative(ROOT, input)}: serve una serie storica di metriche.`);
} else {
  console.log(
    `ultimo ${result.latest.at}: ${result.latest.value} · baseline ${result.latest.baselineMean ?? '—'} ` +
      `± ${result.latest.baselineSd ?? '—'} · z ${result.latest.zScore ?? '—'} → ` +
      (result.drift ? `DRIFT ${result.latest.direction}` : 'nessun drift')
  );
}

if (!fs.existsSync(path.dirname(OUT_PATH))) fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
fs.writeFileSync(
  OUT_PATH,
  JSON.stringify({ input: path.relative(ROOT, input), ...result }, null, 2) + '\n'
);
console.log(`report: ${path.relative(ROOT, OUT_PATH)}`);
