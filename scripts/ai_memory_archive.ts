/**
 * Archiviazione dichiarata delle regole di memoria che non potranno mai essere
 * validate (2026-11-30).
 *
 * Perche' non si assegna un predicato: l'enum chiuso descrive mercato, sessione,
 * direzione, leva e modalita' d'ingresso. Le tre regole storiche parlano di
 * persistenza del momentum su contratti, giorno di utili e banda di gap: nessun
 * predicato le rappresenta. Assegnarne uno \\\"vicino\\\" (es. MARKET_EU) farebbe
 * sembrare validabile una regola che nessun dato testa.
 *
 * Il file non viene riscritto se non c'e' nulla da archiviare: due esecuzioni
 * lasciano lo stesso contenuto.
 */

import fs from 'node:fs';
import path from 'node:path';

import { archiveUnvalidatedRules } from '../src/server/aiMemoryLifecycle';
import type { AILearnedInsight } from '../src/types/radar';

const MEMORY_PATH = path.join(process.cwd(), 'ai_specialization_memory.json');

const REASONS: Record<string, string> = {
  PERSISTENZA_MOMENTUM_CONTRATTI:
    'Nessun predicato chiuso descrive la persistenza del momentum su contratti/guidance: l\'enum copre mercato, sessione, direzione, leva e modalita\' d\'ingresso. Con confidence null e nessun trade di riferimento la regola non e\' validabile.',
  TRAP_RILASCIO_UTILI_INTRADAY:
    'La condizione "giorno di utili" non e\' un predicato dell\'enum; il caso e\' gia\' imposto dal guardrail deterministico del catalizzatore (trimestrale odierna -> NESSUN_TRADE). Regola duplicata e non validabile.',
  GAP_MINIMO_RELAXATION:
    'La banda di gap 0,15%-0,35% non e\' un predicato dell\'enum e la regola stessa dice di non rilassare la soglia automaticamente. Non validabile con la pipeline attuale.',
};

const DEFAULT_REASON =
  'Regola con confidence null e senza predicato chiuso applicabile: non puo\' essere validata dalla pipeline e non entra in alcun prompt.';

function main(): void {
  if (!fs.existsSync(MEMORY_PATH)) {
    console.log(`memoria assente: ${MEMORY_PATH}`);
    return;
  }
  const raw = fs.readFileSync(MEMORY_PATH, 'utf8');
  const parsed = JSON.parse(raw) as AILearnedInsight[];
  if (!Array.isArray(parsed)) {
    throw new Error('ai_specialization_memory.json non e\' un array');
  }

  const { memory, archived } = archiveUnvalidatedRules(parsed, {
    nowMs: Date.now(),
    reasonFor: (entry) => REASONS[entry.topic] ?? DEFAULT_REASON,
  });

  if (archived.length === 0) {
    console.log('nessuna regola da archiviare (idempotente)');
    return;
  }

  fs.writeFileSync(MEMORY_PATH, `${JSON.stringify(memory, null, 2)}\n`, 'utf8');
  for (const entry of archived) {
    console.log(`archiviata ${entry.id} ${entry.topic}: ${entry.archiveReason}`);
  }
  const stillUnvalidated = memory.filter(
    (entry) => entry.confidence == null && !entry.archivedAt
  ).length;
  console.log(
    `archiviate ${archived.length}/${memory.length}; non validate e non archiviate: ${stillUnvalidated}`
  );
}

main();
