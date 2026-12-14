#!/usr/bin/env bun
/**
 * scripts/validate_counterfactual_shared.ts — Piano Master, Fase 2.3
 *
 * Verifica l'assunzione `counterfactualShared` del nightly learning.
 *
 * `groupByTopic` assegna a ogni topic i controfattuali della propria chiave
 * (mercato + direzione + finestra oraria). L'assunzione dice che tutti i topic
 * con la stessa chiave vedono lo stesso insieme. Qui si controlla davvero:
 * stessi id, stesso `outcomeStatus`, stesso `theoreticalRMultiple`, stesso
 * `counterfactualR` e stesso `blockedGate`.
 *
 * Sola lettura: non scrive niente.
 *
 * Exit:
 *   0 tutti i contesti con insieme identico
 *   1 almeno un contesto con insiemi diversi (dettagli su stderr)
 *
 * Uso:
 *   npx tsx scripts/validate_counterfactual_shared.ts
 *   npx tsx scripts/validate_counterfactual_shared.ts --state=/tmp/state.json --verbose
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkCounterfactualShared,
  groupByTopic,
  loadSharedState,
  type CounterfactualSharedCheck,
} from './nightly_learning';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_STATE_FILE = path.resolve(path.join(SCRIPT_DIR, '..', 'shared_radar_state.json'));

const ARGS = new Map<string, string>();
for (const arg of process.argv.slice(2)) {
  const match = arg.match(/^--([^=]+)(?:=(.*))?$/);
  if (match) ARGS.set(match[1], match[2] ?? 'true');
}

function pad(value: string | number, width: number): string {
  const text = String(value);
  return text.length >= width ? text : text + ' '.repeat(width - text.length);
}

export function printCheck(check: CounterfactualSharedCheck): void {
  console.log('');
  console.log('=== VALIDAZIONE counterfactualShared ===');
  console.log(`  topic=${check.groups} chiavi di contesto=${check.contexts.length}`);
  console.log(
    `  ${pad('contextKey', 28)} ${pad('topics', 7)} ${pad('excluded', 9)} ${pad('uniqueSets', 11)} identical`
  );
  for (const context of check.contexts) {
    console.log(
      `  ${pad(context.contextKey, 28)} ${pad(context.topics, 7)} ${pad(context.excluded, 9)} ` +
        `${pad(context.uniqueSets, 11)} ${context.identical ? 'YES' : 'NO'}`
    );
  }
  console.log('');
  console.log(
    check.shared
      ? '  ESITO: nessun contesto con insiemi diversi — flag `counterfactualShared` giustificato.'
      : `  ESITO: ${check.contexts.filter((context) => !context.identical).length} contesti con insiemi DIVERSI — flag false.`
  );
}

async function main(): Promise<number> {
  const stateArg = ARGS.get('state');
  const statePath = stateArg ? path.resolve(stateArg) : DEFAULT_STATE_FILE;
  const state = await loadSharedState(statePath);

  const completedTrades = (state.journalEntries ?? []).filter(
    (trade) =>
      trade.status !== 'OPEN' &&
      (trade.outcome === 'WIN' || trade.outcome === 'LOSS' || trade.outcome === 'BREAKEVEN' || trade.outcome === 'EXPIRED')
  );
  const resolvedExcluded = (state.excludedRecords ?? []).filter(
    (record) => record.outcomeStatus !== 'MONITORING' && record.outcomeStatus !== 'INSUFFICIENT_DATA'
  );

  console.log(`[Validate] Stato: ${statePath}`);
  console.log(`[Validate] Trade completati: ${completedTrades.length}, controfattuali risolti: ${resolvedExcluded.length}`);

  const groups = Array.from(groupByTopic(completedTrades, resolvedExcluded).values());
  if (groups.length === 0) {
    console.log('[Validate] Nessun topic: niente da confrontare (exit 0).');
    return 0;
  }

  const check = checkCounterfactualShared(groups);
  printCheck(check);

  if (ARGS.has('verbose')) {
    for (const context of check.contexts) {
      console.log(`  ${context.contextKey}: ${context.excluded} controfattuali (${context.uniqueSets} varianti)`);
    }
  }

  if (!check.shared) {
    for (const context of check.contexts.filter((item) => !item.identical)) {
      console.error(`[Validate] DIFFERENZA in ${context.contextKey}:`);
      for (const diff of context.diffs) console.error(`  - ${diff}`);
    }
    return 1;
  }
  return 0;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    console.error('[Validate] Errore fatale:', error);
    process.exitCode = 1;
  });
