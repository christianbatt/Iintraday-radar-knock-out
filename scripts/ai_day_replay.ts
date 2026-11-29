/**
 * REPLAY DETERMINISTICO DI UNA GIORNATA (punto 5 del follow-up).
 *
 * Uso: `npx tsx scripts/ai_day_replay.ts [--day=YYYY-MM-DD]`
 * Senza `--day` usa l'ultimo giorno intero presente nelle barre.
 *
 * Scrive `artifacts/audit/replay-day-<giorno>.json` con un `digest` SHA-256 del
 * contenuto: due esecuzioni sullo stesso giorno danno lo stesso digest.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type { KnowledgeBar } from '../src/knowledge/shadowAlgorithms';
import { buildDayReplay, isReplayDay } from '../src/server/aiDayReplay';

const ROOT = process.cwd();
const OUT_DIR = path.join(ROOT, 'artifacts', 'audit');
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

function arg(name: string): string | null {
  const prefix = `--${name}=`;
  const found = process.argv.find((value) => value.startsWith(prefix));
  return found ? found.slice(prefix.length) : null;
}

const barsByTicker = readBarsByTicker();
let lastBarTs = 0;
for (const bars of Object.values(barsByTicker)) {
  for (const bar of bars) {
    if (Number.isFinite(bar.t) && bar.t > lastBarTs) lastBarTs = bar.t;
  }
}
const lastDay = lastBarTs > 0 ? new Date(lastBarTs).toISOString().slice(0, 10) : null;
const requested = arg('day') ?? lastDay ?? '';
if (!isReplayDay(requested)) {
  console.log(`giorno non valido o assente: "${requested}". Serve --day=YYYY-MM-DD con barre storiche.`);
  process.exit(0);
}

const replay = buildDayReplay({ barsByTicker, day: requested });
const digest = crypto.createHash('sha256').update(JSON.stringify(replay)).digest('hex');
const output = { ...replay, digest };

console.log('== Replay della giornata ==');
console.log(
  `giorno ${replay.day} · eventi ${replay.summary.events} · etichettati ${replay.summary.labeled} ` +
    `· U ${replay.summary.upper} / L ${replay.summary.lower} / V ${replay.summary.vertical} ` +
    `· quota UPPER ${replay.summary.upperShare ?? '—'}`
);
for (const horizon of replay.summary.byHorizon) {
  console.log(
    `  orizzonte ${horizon.bars}: etichettati ${horizon.labeled}/${horizon.events} ` +
      `· quota UPPER ${horizon.upperShare ?? '—'}`
  );
}
console.log(`digest ${digest}`);

if (!fs.existsSync(OUT_DIR)) fs.mkdirSync(OUT_DIR, { recursive: true });
const outPath = path.join(OUT_DIR, `replay-day-${replay.day}.json`);
fs.writeFileSync(outPath, JSON.stringify(output, null, 2) + '\n');
console.log(`report: ${path.relative(ROOT, outPath)}`);
