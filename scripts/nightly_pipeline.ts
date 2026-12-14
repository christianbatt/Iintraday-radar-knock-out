#!/usr/bin/env bun
/**
 * scripts/nightly_pipeline.ts — Piano Master, Fase 1.4
 *
 * Loop notturno completo, quattro step:
 *   1. resolve   — risolve i setup esclusi in MONITORING con le barre storiche
 *   2. learning  — valida i pattern sui trade chiusi + controfattuali risolti
 *   3. apply     — calcola l'autoanalisi degli esclusi e applica le correzioni
 *                  parametriche in modo atomico (versione +1, audit trail)
 *   4. sync      — rilegge lo stato scritto e riporta versioni e conteggi
 *   5. counterfactual — R degli esclusi risolti per gate (report artifacts)
 *
 * Regole:
 *   - best effort: uno step che fallisce non ferma i successivi;
 *   - dry-run di default: la CLI scrive solo con `--apply`;
 *   - nessun `any`, solo le funzioni gia' esistenti (resolve, learning,
 *     paramCorrections, excludedAnalysis).
 *
 * Uso:
 *   npx tsx scripts/nightly_pipeline.ts            (dry-run)
 *   npx tsx scripts/nightly_pipeline.ts --apply    (scrive)
 *   npx tsx scripts/nightly_pipeline.ts --apply --state=/tmp/state.json
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveExcludedRecords } from './resolve_excluded';
import { runLiveCounterfactual } from './counterfactual_live';
import { loadSharedState, runNightlyLearning } from './nightly_learning';
import { computeExcludedAutoAnalysis } from '../src/utils/excludedAnalysis';
import type { ParameterCorrectionInput } from '../src/utils/paramCorrections';
import { parametersOf, readStore } from '../src/utils/sharedStateStore';
import {
  applyPendingCorrections,
  DEFAULT_PENDING_FILE,
  persistPendingCorrections,
} from '../src/utils/autoCorrections';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_STATE_FILE = path.resolve(path.join(SCRIPT_DIR, '..', 'shared_radar_state.json'));

export interface ApplyOutcome {
  applied: number;
  rejected: number;
  version: number;
}

export interface NightlyPipelineOptions {
  /** `true` = nessuna scrittura (default per la CLI). */
  dryRun?: boolean;
  statePath?: string;
  /**
   * Scrittura dei parametri fatta dal chiamante. Il cron del server la usa per
   * scrivere nella propria copia in memoria; senza callback il job scrive il
   * file di stato (uso da CLI o da un job esterno).
   */
  applyCorrections?: (
    userId: string,
    corrections: ParameterCorrectionInput[]
  ) => Promise<ApplyOutcome> | ApplyOutcome;
  /** Coda delle correzioni; default `pending_auto_corrections.json` nella cartella di lavoro. */
  pendingFilePath?: string;
}

export interface PipelineStep {
  step: string;
  ok: boolean;
  detail: string;
  ms: number;
}

export interface PipelineSummary {
  dryRun: boolean;
  success: boolean;
  startedAt: string;
  finishedAt: string;
  steps: PipelineStep[];
  users: Array<{ userId: string; version: number; excluded: number; applied: number }>;
}

function logStep(step: string, detail: string): void {
  console.log(`[Nightly Pipeline] ${new Date().toISOString()} ${step}: ${detail}`);
}

export async function runNightlyPipeline(options: NightlyPipelineOptions = {}): Promise<PipelineSummary> {
  const statePath = options.statePath ? path.resolve(options.statePath) : DEFAULT_STATE_FILE;
  const dryRun = options.dryRun !== false;
  const startedAt = new Date().toISOString();
  const steps: PipelineStep[] = [];
  const users: PipelineSummary['users'] = [];

  console.log(
    `[Nightly Pipeline] Avvio ${startedAt} stato=${statePath} modalita=${dryRun ? 'DRY-RUN' : 'APPLICA'}`
  );

  const timed = async (step: string, work: () => Promise<string>): Promise<void> => {
    const start = Date.now();
    try {
      const detail = await work();
      steps.push({ step, ok: true, detail, ms: Date.now() - start });
      logStep(step, `OK — ${detail}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      steps.push({ step, ok: false, detail: message, ms: Date.now() - start });
      logStep(step, `ERRORE — ${message}`);
    }
  };

  // 1. RESOLVE
  await timed('1/5 resolve', async () => {
    const summary = await resolveExcludedRecords({ statePath, dryRun });
    return `monitoring=${summary.monitoring} risolti=${summary.resolved} senza_dati=${summary.insufficient} attesa_barre=${summary.waitingBars} scritti=${summary.written}`;
  });

  // 2. LEARNING
  await timed('2/5 learning', async () => {
    if (dryRun) {
      const state = await loadSharedState(statePath);
      const completed = (state.journalEntries ?? []).filter((trade) => trade.status !== 'OPEN');
      const resolved = (state.excludedRecords ?? []).filter(
        (record) => record.outcomeStatus !== 'MONITORING' && record.outcomeStatus !== 'INSUFFICIENT_DATA'
      );
      return `dry-run: ${completed.length} trade chiusi, ${resolved.length} controfattuali risolti (nessun pattern scritto)`;
    }
    const validated = await runNightlyLearning(false);
    return `pattern validati=${validated.length}`;
  });

  // 3. APPLY — coda persistita, poi applicazione atomica
  await timed('3/5 apply', async () => {
    if (!fs.existsSync(statePath)) return 'file di stato assente: nessuna correzione';
    const pendingPath = options.pendingFilePath ?? DEFAULT_PENDING_FILE;
    const store = readStore(statePath);
    let queued = 0;
    let alreadyPending = 0;

    for (const [userId, userState] of Object.entries(store.users)) {
      const parameters = parametersOf(userId, userState);
      const analysis = computeExcludedAutoAnalysis(
        userState.excludedRecords ?? [],
        userState.journalEntries ?? [],
        parameters
      );
      const persisted = await persistPendingCorrections(analysis, { userId, filePath: pendingPath, dryRun });
      queued += persisted.persisted;
      alreadyPending += persisted.skipped;

      const existing = users.find((entry) => entry.userId === userId);
      if (existing) existing.excluded = analysis.totalTracked;
      else users.push({ userId, version: parameters.version, excluded: analysis.totalTracked, applied: 0 });
    }

    if (dryRun) {
      return `coda: ${queued} nuove, ${alreadyPending} gia in attesa (dry-run: nessuna scrittura)`;
    }

    const applied = await applyPendingCorrections({
      filePath: pendingPath,
      statePath,
      ...(options.applyCorrections ? { apply: options.applyCorrections } : {}),
    });

    for (const entry of applied.entries) {
      if (entry.status !== 'APPLIED') continue;
      const target = users.find((row) => row.userId === entry.userId);
      if (!target) continue;
      target.applied += 1;
      if (typeof entry.version === 'number') target.version = Math.max(target.version, entry.version);
    }

    return (
      `coda=${queued} gia_in_attesa=${alreadyPending} applicate=${applied.applied} ` +
      `rifiutate=${applied.rejected} fallite=${applied.failed} V${applied.newVersion}`
    );
  });

  // 4. SYNC
  await timed('4/5 sync', async () => {
    if (!fs.existsSync(statePath)) return 'file di stato assente: nulla da sincronizzare';
    const store = readStore(statePath);
    for (const [userId, userState] of Object.entries(store.users)) {
      const parameters = parametersOf(userId, userState);
      const existing = users.find((entry) => entry.userId === userId);
      if (existing) {
        existing.version = parameters.version;
        existing.excluded = (userState.excludedRecords ?? []).length;
      } else {
        users.push({
          userId,
          version: parameters.version,
          excluded: (userState.excludedRecords ?? []).length,
          applied: 0,
        });
      }
    }
    return store.users && Object.keys(store.users).length > 0
      ? `${Object.keys(store.users).length} utenti pronti per GET /api/sync/state`
      : 'nessun utente nello stato condiviso';
  });

  // 5. LIVE COUNTERFACTUAL
  await timed('5/5 counterfactual', async () => {
    const report = await runLiveCounterfactual({ statePath, dryRun });
    return (
      `gate=${report.gates.length} record=${report.source.usable}` +
      (dryRun ? ' (dry-run: report non scritto)' : ' report=artifacts/i3_barrier_counterfactual_live.json')
    );
  });

  const failed = steps.filter((step) => !step.ok).length;
  const finishedAt = new Date().toISOString();
  const summary: PipelineSummary = {
    dryRun,
    success: failed === 0,
    startedAt,
    finishedAt,
    steps,
    users,
  };

  console.log(
    `[Nightly Pipeline] Fine ${finishedAt} — step OK ${steps.length - failed}/${steps.length}, ` +
      `success=${summary.success}${dryRun ? ' (dry-run: nessuna scrittura)' : ''}`
  );
  return summary;
}

const ARGS = new Map<string, string>();
for (const arg of process.argv.slice(2)) {
  const match = arg.match(/^--([^=]+)(?:=(.*))?$/);
  if (match) ARGS.set(match[1], match[2] ?? 'true');
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedPath === fileURLToPath(import.meta.url)) {
  const stateArg = ARGS.get('state');
  const pendingArg = ARGS.get('pending');
  runNightlyPipeline({
    // Sicurezza: senza --apply il job non scrive nulla.
    dryRun: !ARGS.has('apply'),
    ...(stateArg ? { statePath: stateArg } : {}),
    ...(pendingArg ? { pendingFilePath: pendingArg } : {}),
  })
    .then((summary) => {
      if (!summary.success) process.exitCode = 1;
    })
    .catch((error: unknown) => {
      console.error('[Nightly Pipeline] Errore fatale:', error);
      process.exitCode = 1;
    });
}
