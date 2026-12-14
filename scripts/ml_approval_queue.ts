#!/usr/bin/env bun
/**
 * scripts/ml_approval_queue.ts — Fase 3.3, CLI della coda di approvazione ML.
 *
 * Comandi:
 *   queue    legge le proposte parametriche e crea le voci PENDING_APPROVAL
 *   apply    approva e applica (tutte o una sola con --id=)
 *   reject   rifiuta una voce (--id= obbligatorio, --reason= consigliato)
 *   cleanup  marca EXPIRED le voci scadute
 *   status   mostra i conteggi della coda e dello storico
 *
 * Sicurezza: senza `--apply` il comando non scrive nulla (dry-run di default).
 *
 * Uso:
 *   npx tsx scripts/ml_approval_queue.ts status
 *   npx tsx scripts/ml_approval_queue.ts queue --apply
 *   npx tsx scripts/ml_approval_queue.ts apply --id=mlq-... --apply
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ParameterProposal, SystemParameters } from '../src/types/radar';
import {
  approveApprovalItem,
  bulkApproveItems,
  cleanupExpiredItems,
  computeApprovalStats,
  createApprovalQueue,
  DEFAULT_HISTORY_FILE,
  DEFAULT_QUEUE_FILE,
  loadApprovalHistory,
  loadApprovalQueue,
  pendingApprovalItems,
  rejectApprovalItem,
} from '../src/utils/mlApprovalWorkflow';
import { parametersOf, readStore } from '../src/utils/sharedStateStore';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PROPOSALS_FILE = path.resolve(path.join(SCRIPT_DIR, '..', 'ai_parameter_proposals.json'));
const DEFAULT_STATE_FILE = path.resolve(path.join(SCRIPT_DIR, '..', 'shared_radar_state.json'));

const ARGS = new Map<string, string>();
for (const arg of process.argv.slice(2)) {
  const match = arg.match(/^--([^=]+)(?:=(.*))?$/);
  if (match) ARGS.set(match[1], match[2] ?? 'true');
}
const COMMAND = (process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : 'status').toLowerCase();
const DRY_RUN = !ARGS.has('apply');

function readProposals(filePath: string): ParameterProposal[] {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is ParameterProposal => {
      if (!entry || typeof entry !== 'object') return false;
      const record = entry as Record<string, unknown>;
      return typeof record.parameterKey === 'string' && record.proposedValue !== undefined;
    });
  } catch {
    return [];
  }
}

function loadParameters(userId: string): SystemParameters {
  const statePath = ARGS.get('state') ?? DEFAULT_STATE_FILE;
  if (!fs.existsSync(statePath)) return parametersOf(userId, undefined);
  const store = readStore(statePath);
  return parametersOf(userId, store.users[userId]);
}

const options = {
  queuePath: ARGS.get('queue') ?? DEFAULT_QUEUE_FILE,
  historyPath: ARGS.get('history') ?? DEFAULT_HISTORY_FILE,
  statePath: ARGS.get('state') ?? DEFAULT_STATE_FILE,
  dryRun: DRY_RUN,
  actor: ARGS.get('actor') ?? 'cli',
};

function run(): number {
  const userId = ARGS.get('user') ?? 'system';

  if (COMMAND === 'queue') {
    const proposalsPath = ARGS.get('proposals') ?? DEFAULT_PROPOSALS_FILE;
    const proposals = readProposals(proposalsPath);
    const result = createApprovalQueue(proposals, {
      ...options,
      userId,
      parameters: loadParameters(userId),
      minConfidence: ARGS.has('min-confidence') ? Number(ARGS.get('min-confidence')) : undefined,
      autoExpireHours: ARGS.has('hours') ? Number(ARGS.get('hours')) : undefined,
    });
    console.log(
      `[ML Approval] proposta=${proposals.length} nuove=${result.queued} saltate=${result.skipped} ` +
        `scadute=${result.expired}${DRY_RUN ? ' (dry-run: nessuna scrittura)' : ''}`
    );
    for (const notification of result.notifications) {
      console.log(`  notifica ${notification.channel}: ${notification.title}`);
    }
    if (proposals.length === 0) {
      console.log(`  nessuna proposta in ${proposalsPath}: crea prima le proposte con l'AI specialization`);
    }
    return 0;
  }

  if (COMMAND === 'apply') {
    const singleId = ARGS.get('id');
    if (singleId) {
      const result = approveApprovalItem(singleId, options);
      if (!result.success) {
        console.error(`[ML Approval] approvazione fallita: ${result.error ?? 'errore'}`);
        return 1;
      }
      console.log(`[ML Approval] applicata ${singleId} -> V${result.version}`);
      return 0;
    }
    const ids = pendingApprovalItems(options.queuePath).map((item) => item.id);
    if (ids.length === 0) {
      console.log('[ML Approval] coda vuota: nulla da applicare');
      return 0;
    }
    const result = bulkApproveItems(ids, options);
    console.log(
      `[ML Approval] applicate=${result.applied} fallite=${result.failed} V${result.newVersion}` +
        (DRY_RUN ? ' (dry-run: nessuna scrittura)' : '')
    );
    for (const error of result.errors) console.error(`  errore: ${error}`);
    return result.failed === 0 ? 0 : 1;
  }

  if (COMMAND === 'reject') {
    const id = ARGS.get('id');
    if (!id) {
      console.error('[ML Approval] --id obbligatorio per reject');
      return 1;
    }
    const result = rejectApprovalItem(id, { ...options, reason: ARGS.get('reason') ?? 'Rifiutata da CLI' });
    if (!result.success) {
      console.error(`[ML Approval] rifiuto fallito: ${result.error ?? 'errore'}`);
      return 1;
    }
    console.log(`[ML Approval] rifiutata ${id}`);
    return 0;
  }

  if (COMMAND === 'cleanup') {
    const result = cleanupExpiredItems(options);
    console.log(`[ML Approval] voci scadute=${result.expired}${DRY_RUN ? ' (dry-run: nessuna scrittura)' : ''}`);
    return 0;
  }

  if (COMMAND === 'status') {
    const stats = computeApprovalStats(options);
    console.log(
      `[ML Approval] in_attesa=${stats.pending} applicate=${stats.applied} rifiutate=${stats.rejected} ` +
        `scadute=${stats.expired} approvate_non_applicate=${stats.approved} totale=${stats.total} ` +
        `storico=${stats.historyEntries}`
    );
    const queue = loadApprovalQueue(options.queuePath);
    for (const item of queue.slice(-10)) {
      console.log(
        `  ${item.id} ${item.status} ${item.parameterKey}: ${String(item.currentValue)} -> ` +
          `${String(item.proposedValue)} (${item.category}, ${(item.confidence * 100).toFixed(0)}%)`
      );
    }
    const history = loadApprovalHistory(options.historyPath);
    const last = history.slice(-5);
    for (const entry of last) {
      console.log(`  storico ${entry.at} ${entry.action} ${entry.parameterKey} da ${entry.actor}`);
    }
    return 0;
  }

  console.error(`[ML Approval] comando sconosciuto: ${COMMAND} (queue|apply|reject|cleanup|status)`);
  return 1;
}

process.exitCode = run();
