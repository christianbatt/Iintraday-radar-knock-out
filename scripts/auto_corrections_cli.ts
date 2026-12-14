#!/usr/bin/env bun
/**
 * scripts/auto_corrections_cli.ts — Piano Master, Fase 2.2
 *
 * Tre comandi sulla coda delle correzioni automatiche:
 *   persist  calcola l'analisi degli esclusi e mette le proposte in coda
 *   apply    applica le voci PENDING (atomiche per utente)
 *   status   mostra la coda per stato
 *
 * Scrittura solo con `--apply`: senza, ogni comando e' un dry-run.
 *
 * Uso:
 *   npx tsx scripts/auto_corrections_cli.ts status
 *   npx tsx scripts/auto_corrections_cli.ts persist --apply
 *   npx tsx scripts/auto_corrections_cli.ts apply --apply
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  applyPendingCorrections,
  DEFAULT_PENDING_FILE,
  loadPendingCorrections,
  persistPendingCorrections,
  type AutoCorrectionStatus,
} from '../src/utils/autoCorrections';
import { computeExcludedAutoAnalysis } from '../src/utils/excludedAnalysis';
import { parametersOf, readStore } from '../src/utils/sharedStateStore';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_STATE_FILE = path.resolve(path.join(SCRIPT_DIR, '..', 'shared_radar_state.json'));

const ARGS = new Map<string, string>();
for (const arg of process.argv.slice(2)) {
  const match = arg.match(/^--([^=]+)(?:=(.*))?$/);
  if (match) ARGS.set(match[1], match[2] ?? 'true');
}

const command = process.argv[2];
const write = ARGS.has('apply');
const stateArg = ARGS.get('state');
const fileArg = ARGS.get('file');
const statePath = stateArg ? path.resolve(stateArg) : DEFAULT_STATE_FILE;
const filePath = fileArg ? path.resolve(fileArg) : DEFAULT_PENDING_FILE;
const userFilter = ARGS.get('user');

function statusCounts(status: AutoCorrectionStatus): number {
  return loadPendingCorrections(filePath).filter((entry) => entry.status === status).length;
}

async function main(): Promise<number> {
  if (command === 'status') {
    const entries = loadPendingCorrections(filePath);
    console.log(`[Auto Corrections] File: ${filePath}`);
    if (entries.length === 0) {
      console.log('[Auto Corrections] Coda vuota.');
      return 0;
    }
    for (const status of ['PENDING', 'APPLIED', 'REJECTED', 'FAILED'] as AutoCorrectionStatus[]) {
      console.log(`  ${status}: ${statusCounts(status)}`);
    }
    console.table(
      entries.slice(-20).map((entry) => ({
        id: entry.id.slice(0, 42),
        user: entry.userId,
        parametro: entry.parameterKey,
        valore: String(entry.proposedValue),
        stato: entry.status,
        versione: entry.version ?? '-',
        errore: entry.error ?? '',
      }))
    );
    return 0;
  }

  if (command === 'persist') {
    if (!fs.existsSync(statePath)) {
      console.log(`[Auto Corrections] Stato assente: ${statePath}`);
      return 0;
    }
    const store = readStore(statePath);
    let queued = 0;
    let skipped = 0;
    for (const [userId, userState] of Object.entries(store.users)) {
      if (userFilter && userFilter !== userId) continue;
      const analysis = computeExcludedAutoAnalysis(
        userState.excludedRecords ?? [],
        userState.journalEntries ?? [],
        parametersOf(userId, userState)
      );
      const result = await persistPendingCorrections(analysis, { userId, filePath, dryRun: !write });
      queued += result.persisted;
      skipped += result.skipped;
      if (result.persisted > 0 || result.skipped > 0) {
        console.log(`  ${userId}: nuove=${result.persisted} gia_in_attesa=${result.skipped}`);
      }
    }
    console.log(
      `[Auto Corrections] persist ${write ? 'scritto' : 'dry-run'}: nuove=${queued} gia_in_attesa=${skipped}`
    );
    return 0;
  }

  if (command === 'apply') {
    const result = await applyPendingCorrections({
      filePath,
      statePath,
      dryRun: !write,
      ...(userFilter ? { userId: userFilter } : {}),
    });
    console.log(
      `[Auto Corrections] apply ${write ? 'eseguito' : 'dry-run'}: applicate=${result.applied} ` +
        `rifiutate=${result.rejected} fallite=${result.failed} V${result.newVersion}`
    );
    return result.failed > 0 ? 1 : 0;
  }

  console.error('[Auto Corrections] Comando mancante. Usa: persist | apply | status');
  return 2;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    console.error('[Auto Corrections] Errore fatale:', error);
    process.exitCode = 1;
  });
