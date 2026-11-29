/**
 * REGOLE DI MEMORIA DA RI-TESTARE (punto 10 del follow-up).
 *
 * Uso: `npx tsx scripts/ai_memory_retests.ts [--file=ai_specialization_memory.json] [--now=ISO]`
 *
 * Calcolo puro di `selectRulesDueForRetest`: dice quali regole vanno ri-testate e
 * perché. Non esegue il re-test (serve una scansione con campione reale): questo
 * script è il "cron" che chiama la funzione.
 */

import fs from 'node:fs';
import path from 'node:path';

import type { AILearnedInsight } from '../src/types/radar';
import {
  AI_MEMORY_RETEST_WINDOW_DAYS,
  applyLifecycleDefaults,
  selectRulesDueForRetest,
} from '../src/server/aiMemoryLifecycle';

const ROOT = process.cwd();

function arg(name: string, fallback: string): string {
  const prefix = `--${name}=`;
  const found = process.argv.find((value) => value.startsWith(prefix));
  return found ? found.slice(prefix.length) : fallback;
}

const file = path.join(ROOT, arg('file', 'ai_specialization_memory.json'));
const nowMs = Date.parse(arg('now', new Date().toISOString()));

function readMemory(input: string): AILearnedInsight[] {
  if (!fs.existsSync(input)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(input, 'utf8')) as unknown;
    if (Array.isArray(parsed)) return parsed as AILearnedInsight[];
    const rules = (parsed as { rules?: unknown }).rules;
    return Array.isArray(rules) ? (rules as AILearnedInsight[]) : [];
  } catch {
    return [];
  }
}

const memory = readMemory(file).map((entry) => applyLifecycleDefaults(entry, nowMs));
const due = selectRulesDueForRetest(memory, nowMs);

console.log('== Re-test delle regole di memoria ==');
console.log(
  `file ${path.relative(ROOT, file)} · regole ${memory.length} · finestra ${AI_MEMORY_RETEST_WINDOW_DAYS} giorni · ` +
    `da ri-testare ${due.length}`
);
for (const rule of due) {
  console.log(
    `  [${rule.reason}] ${rule.topic} · scade fra ${rule.daysToExpiry ?? '—'} giorni · ` +
      `test ${rule.testCount} · ultimo ${rule.lastTestedAt ?? '—'}`
  );
}
if (due.length === 0) {
  console.log('nessuna regola da ri-testare con questi dati e questa data.');
}
