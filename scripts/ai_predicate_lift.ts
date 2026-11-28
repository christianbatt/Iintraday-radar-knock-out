/**
 * LIFT DEI PREDICATI SUI DATI REALI (punto 7.1).
 *
 * Legge il diario canonico locale (`shared_radar_state.json`, stessa forma di
 * `scripts/nightly_learning.ts`: `users.*.journalEntries`), calcola con
 * `buildPredicateLift` il R medio del predicato meno quello del complemento e
 * scrive il report in `artifacts/audit/`.
 *
 * Nessun effetto sulla selezione: sola lettura, nessuna rete, nessuna scrittura
 * fuori da `artifacts/audit/`. Se il diario non c'è, il report lo dichiara con
 * `tradesSeen: 0` invece di inventare righe.
 *
 * Uso: `npx tsx scripts/ai_predicate_lift.ts [percorso-diario]`
 */

import fs from 'node:fs';
import path from 'node:path';

import type { TradeJournalEntry } from '../src/types/radar';
import {
  AI_PREDICATE_LIFT_MIN_PER_SIDE,
  AI_PREDICATE_LIFT_VERSION,
  buildPredicateLift,
} from '../src/server/aiPredicateLift';

const ROOT = process.cwd();
const OUT_DIR = path.join(ROOT, 'artifacts', 'audit');
const OUT_PATH = path.join(OUT_DIR, 'predicate-lift-2026-11-28.json');
const DEFAULT_JOURNAL = path.join(ROOT, 'shared_radar_state.json');

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Stessa lettura di `nightly_learning.ts`: `users.*.journalEntries` o radice. */
function loadJournal(filePath: string): { trades: TradeJournalEntry[]; source: string } {
  if (!fs.existsSync(filePath)) return { trades: [], source: 'assente' };
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!isRecord(parsed)) return { trades: [], source: 'non oggetto' };
    const userStates = isRecord(parsed.users)
      ? Object.entries(parsed.users)
      : [['legacy', parsed] as [string, unknown]];
    const trades: TradeJournalEntry[] = [];
    for (const [userId, value] of userStates) {
      if (!isRecord(value) || !Array.isArray(value.journalEntries)) continue;
      for (const trade of value.journalEntries) {
        if (!isRecord(trade)) continue;
        trades.push({ ...(trade as unknown as TradeJournalEntry), id: `${userId}:${String(trade.id)}` });
      }
    }
    return { trades, source: path.relative(ROOT, filePath) };
  } catch {
    return { trades: [], source: 'illeggibile' };
  }
}

const journalPath = process.argv[2] ? path.resolve(ROOT, process.argv[2]) : DEFAULT_JOURNAL;
const journal = loadJournal(journalPath);
const report = buildPredicateLift(journal.trades);

const output = {
  generatedAt: new Date().toISOString(),
  version: report.version,
  source: journal.source,
  journalPath: path.relative(ROOT, journalPath),
  tradesSeen: report.tradesSeen,
  decisiveTrades: report.decisiveTrades,
  minPerSide: report.minPerSide,
  rows: report.rows,
  note: report.note,
};

console.log('== Lift dei predicati sui dati reali (7.1) ==');
console.log(
  `diario: ${output.source} · trade letti ${output.tradesSeen} · decisivi ${output.decisiveTrades} ` +
    `· minimo per lato ${AI_PREDICATE_LIFT_MIN_PER_SIDE}`
);
if (output.decisiveTrades === 0) {
  console.log('campione insufficiente: nessun trade decisivo, il lift non è calcolabile.');
} else {
  for (const row of output.rows) {
    console.log(
      `${row.predicateId}: n=${row.nPredicate} vs ${row.nComplement} ` +
        `avgR ${row.avgRPredicate ?? '—'} vs ${row.avgRComplement ?? '—'} ` +
        `lift ${row.liftR ?? '—'} ` +
        (row.ci ? `IC95% [${row.ci.lower}, ${row.ci.upper}] ` : 'IC — ') +
        row.verdict
    );
  }
}

if (!fs.existsSync(OUT_DIR)) fs.mkdirSync(OUT_DIR, { recursive: true });
fs.writeFileSync(OUT_PATH, JSON.stringify(output, null, 2) + '\n');
console.log(`report: ${path.relative(ROOT, OUT_PATH)}`);
