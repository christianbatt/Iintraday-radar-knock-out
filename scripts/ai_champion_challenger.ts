/**
 * CHAMPION/CHALLENGER SU RIGHE REGISTRATE (punto 3 del follow-up).
 *
 * Uso:
 *   npx tsx scripts/ai_champion_challenger.ts \
 *     --in=artifacts/audit/catalyst-replay.jsonl \
 *     --champion=ai-catalyst@<hash> --challenger=ai-catalyst@<hash>
 *
 * Legge righe `{ ticker, atMs, decision, rNet, promptVersion }` e confronta due
 * versioni con `buildChampionChallenger`. Senza file, lo dice: non inventa righe.
 */

import fs from 'node:fs';
import path from 'node:path';

import {
  buildChampionChallenger,
  type CatalystReplayRow,
} from '../src/server/aiChampionChallenger';

const ROOT = process.cwd();
const OUT_PATH = path.join(ROOT, 'artifacts', 'audit', 'champion-challenger.json');

function arg(name: string, fallback: string): string {
  const prefix = `--${name}=`;
  const found = process.argv.find((value) => value.startsWith(prefix));
  return found ? found.slice(prefix.length) : fallback;
}

const input = path.join(ROOT, arg('in', path.join('artifacts', 'audit', 'catalyst-replay.jsonl')));

function readRows(file: string): CatalystReplayRow[] {
  if (!fs.existsSync(file)) return [];
  const rows: CatalystReplayRow[] = [];
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line) as CatalystReplayRow);
    } catch {
      // Una riga rotta non deve fermare il confronto.
    }
  }
  return rows;
}

const rows = readRows(input);
// Le versioni dei prompt sono hash: non esiste piu' un "@3" da indovinare.
// Senza argomenti si usano le due versioni piu' presenti nelle righe lette.
const versionCounts = new Map<string, number>();
for (const row of rows) {
  const version = typeof row.promptVersion === 'string' ? row.promptVersion.trim() : '';
  if (version.length === 0) continue;
  versionCounts.set(version, (versionCounts.get(version) ?? 0) + 1);
}
const versionsByFrequency = [...versionCounts.entries()]
  .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  .map(([version]) => version);
const NO_VERSION = '(nessuna versione registrata)';
const champion = arg('champion', versionsByFrequency[0] ?? NO_VERSION);
const challenger = arg('challenger', versionsByFrequency[1] ?? NO_VERSION);
if (versionsByFrequency.length > 0) {
  console.log(`versioni nel file: ${versionsByFrequency.join(', ')}`);
}
const result = buildChampionChallenger({
  rows,
  champion: { label: champion, select: (row) => (row.promptVersion ?? '') === champion },
  challenger: { label: challenger, select: (row) => (row.promptVersion ?? '') === challenger },
});

console.log('== Champion/challenger offline ==');
console.log(
  `righe ${rows.length} da ${path.relative(ROOT, input)} · champion ${champion} (${result.champion.rows}) ` +
    `· challenger ${challenger} (${result.challenger.rows})`
);
console.log(
  `champion: edgeRNet ${result.champion.edgeRNet ?? '—'} · meanRNet ${result.champion.meanRNet ?? '—'}`
);
console.log(
  `challenger: edgeRNet ${result.challenger.edgeRNet ?? '—'} · meanRNet ${result.challenger.meanRNet ?? '—'}`
);
if (result.difference) {
  console.log(
    `differenza edge ${result.difference.difference} [${result.difference.lower}, ${result.difference.upper}] ` +
      `→ ${result.verdict}`
  );
} else {
  console.log(`differenza non calcolabile (meno di 2 righe per lato) → ${result.verdict}`);
}
if (rows.length === 0) {
  console.log('nessuna riga registrata: il confronto richiede esiti del catalizzatore.');
}

if (!fs.existsSync(path.dirname(OUT_PATH))) fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
fs.writeFileSync(OUT_PATH, JSON.stringify({ input: path.relative(ROOT, input), ...result }, null, 2) + '\n');
console.log(`report: ${path.relative(ROOT, OUT_PATH)}`);
