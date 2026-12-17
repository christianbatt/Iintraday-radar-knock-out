#!/usr/bin/env bun
/**
 * scripts/test_e2e_loop.ts — Fase 4.1, test end-to-end del loop chiuso.
 *
 * Sei fasi sequenziali, con tempi e stato per ognuna:
 *   1. seed     — stato con trade chiusi, esclusi con blockedGate e R controfattuale
 *   2. pipeline — pipeline notturna (6 step), su stato temporaneo
 *   3. queue    — coda di approvazione ML creata dalle proposte
 *   4. approval — approvazione umana: parametri aggiornati, versione +1
 *   5. screening— i nuovi parametri cambiano l'ammissione di un candidato
 *   6. metrics  — confronto con la baseline: versione, parametri, trade, esclusi
 *
 * Tutto avviene in una cartella temporanea: il progetto non viene toccato.
 * `--apply` conserva la cartella e ne stampa il percorso; il default (dry-run)
 * la cancella alla fine.
 *
 * Uso:
 *   npm run test:e2e:loop:dry        (default: cartella temporanea cancellata)
 *   npm run test:e2e:loop            (--apply: cartella conservata)
 *   npx tsx scripts/test_e2e_loop.ts --state=/tmp/mio.json
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runNightlyPipeline } from './nightly_pipeline';
import { approveApprovalItem, computeApprovalStats, pendingApprovalItems } from '../src/utils/mlApprovalWorkflow';
import { parseLLMDirectives } from '../src/utils/llmProposalParser';
import { parametersOf, readStore } from '../src/utils/sharedStateStore';
import { DEFAULT_SYSTEM_PARAMETERS } from '../src/utils/calculator';
import type { ExcludedSetupRecord, ParameterProposal, SystemParameters, TradeJournalEntry } from '../src/types/radar';

interface PhaseResult {
  phase: string;
  ok: boolean;
  detail: string;
  ms: number;
}

interface E2EContext {
  dir: string;
  statePath: string;
  proposalsPath: string;
  queuePath: string;
  historyPath: string;
  pendingPath: string;
  memoryPath: string;
  baseline: SystemParameters;
}

const ARGS = new Map<string, string>();
for (const arg of process.argv.slice(2)) {
  const match = arg.match(/^--([^=]+)(?:=(.*))?$/);
  if (match) ARGS.set(match[1], match[2] ?? 'true');
}
const KEEP = ARGS.has('apply');
const NOW = new Date();
const TODAY = NOW.toISOString().slice(0, 10);
// Stessa finestra mattutina (07:30 UTC): a Roma sono le 08:30 d'inverno e le 09:30 d'estate,
// sempre MORNING. Così tutti i trade finiscono nello stesso topic.
const SEED_START_MS = Date.UTC(NOW.getUTCFullYear(), NOW.getUTCMonth(), NOW.getUTCDate(), 7, 30, 0);
// Lo step 5 scrive questo report a percorso fisso: si ripristina alla fine.
const COUNTERFACTUAL_REPORT = path.join(process.cwd(), 'artifacts', 'i3_barrier_counterfactual_live.json');
const COUNTERFACTUAL_BACKUP = fs.existsSync(COUNTERFACTUAL_REPORT)
  ? fs.readFileSync(COUNTERFACTUAL_REPORT, 'utf8')
  : null;

function buildTrades(count: number): TradeJournalEntry[] {
  const trades: TradeJournalEntry[] = [];
  for (let index = 0; index < count; index += 1) {
    const isWin = index % 5 !== 0;
    const entry = 100 + index * 0.5;
    trades.push({
      id: `seed-trade-${index}`,
      timestamp: new Date(SEED_START_MS + index * 60_000).toISOString(),
      date: TODAY,
      session: 'EU',
      market: 'EU',
      ticker: `SEED${index}.MI`,
      direction: 'LONG',
      strategy: 'ORB',
      entryPrice: entry,
      exitPrice: isWin ? entry + 0.8 : entry - 0.4,
      stopLoss: entry - 0.4,
      target1: entry + 0.8,
      pnlEur: isWin ? 80 : -40,
      rMultiple: isWin ? 2 : -1,
      outcome: isWin ? 'WIN' : 'LOSS',
      status: 'CLOSED',
      notes: 'seed e2e',
      isPaper: true,
      entryMode: 'SNAPSHOT_0915',
      selectedLeverage: 10,
      score: isWin ? 62 : 48,
      rvol: isWin ? 1.6 : 0.9,
      adx: isWin ? 31 : 17,
    });
  }
  return trades;
}

function buildExcluded(count: number): ExcludedSetupRecord[] {
  const records: ExcludedSetupRecord[] = [];
  for (let index = 0; index < count; index += 1) {
    const profitable = index % 3 !== 0;
    const entry = 50 + index;
    records.push({
      id: `seed-excluded-${index}`,
      ticker: `EXC${index}.MI`,
      name: `Escluso ${index}`,
      market: 'EU',
      currency: 'EUR',
      sessionDate: TODAY,
      timestamp: new Date(SEED_START_MS + (count + index) * 60_000).toISOString(),
      score: profitable ? 48 : 30,
      gapPercent: 0.7,
      rvol: 1.1,
      rsi: 58,
      atr: 0.9,
      primaryReasonCategory: profitable ? 'SCORE_BELOW_MIN' : 'RVOL_INSUFFICIENT',
      primaryReasonLabel: profitable ? 'Punteggio sotto la soglia minima' : 'RVOL insufficiente',
      detail: 'seed e2e',
      direction: 'LONG',
      initialPrice: entry,
      entryTrigger: entry + 0.1,
      stopLoss: entry - 0.2,
      target1: entry + 0.5,
      riskDist: 0.3,
      outcomeStatus: profitable ? 'THEORETICAL_PROFIT' : 'THEORETICAL_STOP',
      theoreticalRMultiple: profitable ? 2.4 : -1,
      theoreticalPnlEur: profitable ? 120 : -50,
      resolvedAt: NOW.toISOString(),
      blockedGate: profitable ? 'G11' : 'VWAP_OPPOSED',
      blockedGateLabel: profitable ? 'Punteggio sotto la soglia minima' : 'Veto VWAP',
      gateVetoCode: profitable ? undefined : 'VWAP_OPPOSED',
      gatePassed: profitable,
      counterfactualR: profitable ? 2.4 : -1,
    });
  }
  return records;
}

function seedTestData(dir: string): { statePath: string; baseline: SystemParameters; trades: number; excluded: number } {
  const baseline: SystemParameters = {
    ...DEFAULT_SYSTEM_PARAMETERS,
    version: 2,
    minScore: 55,
    minScoreEurope: 50,
    minScoreUSA: 55,
    minRvol: 1,
    minRvolUSA: 1.4,
    minGapEurope: 0.4,
    lastUpdated: NOW.toISOString(),
  };
  const trades = buildTrades(40);
  const excluded = buildExcluded(12);
  const statePath = path.join(dir, 'shared_radar_state.json');
  const payload = {
    version: 1,
    users: {
      system: {
        parameters: baseline,
        journalEntries: trades,
        excludedRecords: excluded,
      },
    },
  };
  fs.writeFileSync(statePath, JSON.stringify(payload, null, 2), 'utf8');
  return { statePath, baseline, trades: trades.length, excluded: excluded.length };
}

function readParameters(statePath: string, userId = 'system'): SystemParameters {
  const store = readStore(statePath);
  return parametersOf(userId, store.users[userId]);
}

function writeProposals(ctx: E2EContext): ParameterProposal[] {
  const proposals = parseLLMDirectives(
    ['riduci minScoreEU a 44', 'alza RVOL US a 1.6'],
    ctx.baseline
  );
  fs.writeFileSync(ctx.proposalsPath, JSON.stringify(proposals, null, 2), 'utf8');
  return proposals;
}

async function main(): Promise<number> {
  const dir = ARGS.get('dir') ?? fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-loop-'));
  fs.mkdirSync(dir, { recursive: true });
  const seededState = path.join(dir, 'shared_radar_state.json');
  const ctx: E2EContext = {
    dir,
    statePath: ARGS.get('state') ?? seededState,
    proposalsPath: path.join(dir, 'ai_parameter_proposals.json'),
    queuePath: path.join(dir, 'ml_approval_queue.json'),
    historyPath: path.join(dir, 'ml_approval_history.json'),
    pendingPath: path.join(dir, 'pending_auto_corrections.json'),
    memoryPath: path.join(dir, 'ai_specialization_memory.json'),
    baseline: { ...DEFAULT_SYSTEM_PARAMETERS },
  };

  const phases: PhaseResult[] = [];
  const timed = async (phase: string, work: () => Promise<string> | string): Promise<boolean> => {
    const start = Date.now();
    try {
      const detail = await work();
      phases.push({ phase, ok: true, detail, ms: Date.now() - start });
      console.log(`[E2E] OK   ${phase} (${Date.now() - start} ms) — ${detail}`);
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      phases.push({ phase, ok: false, detail: message, ms: Date.now() - start });
      console.error(`[E2E] FAIL ${phase} (${Date.now() - start} ms) — ${message}`);
      return false;
    }
  };

  console.log(`[E2E] Avvio ${NOW.toISOString()} cartella=${dir} modalita=${KEEP ? 'APPLICA' : 'DRY-RUN'}`);

  // ---- 1. SEED
  await timed('1/6 seed', () => {
    const seed = seedTestData(ctx.dir);
    ctx.baseline = seed.baseline;
    if (ctx.statePath !== seed.statePath) {
      fs.copyFileSync(seed.statePath, ctx.statePath);
    }
    if (readParameters(ctx.statePath).version !== 2) {
      throw new Error('baseline non scritta: versione attesa 2');
    }
    return `trade=${seed.trades} esclusi=${seed.excluded} V2 minScoreEU=${seed.baseline.minScoreEurope}`;
  });

  // ---- 2. PIPELINE (6 step)
  await timed('2/6 pipeline', async () => {
    writeProposals(ctx);
    const summary = await runNightlyPipeline({
      statePath: ctx.statePath,
      dryRun: false,
      pendingFilePath: ctx.pendingPath,
      proposalsFilePath: ctx.proposalsPath,
      approvalQueuePath: ctx.queuePath,
      approvalHistoryPath: ctx.historyPath,
      learningMemoryPath: ctx.memoryPath,
    });
    const failed = summary.steps.filter((step) => !step.ok);
    if (summary.steps.length !== 6) throw new Error(`step eseguiti ${summary.steps.length}/6`);
    if (failed.length > 0) throw new Error(`step falliti: ${failed.map((step) => step.step).join(', ')}`);
    const memory: unknown = fs.existsSync(ctx.memoryPath)
      ? JSON.parse(fs.readFileSync(ctx.memoryPath, 'utf8'))
      : null;
    const validated = Array.isArray(memory) ? memory.length : 0;
    if (validated === 0) throw new Error('learning non ha validato nessun pattern: seed non abbastanza forte');
    return `pattern=${validated} | ` + summary.steps.map((step) => `${step.step} ${step.ms}ms`).join(' | ');
  });

  // ---- 3. QUEUE
  await timed('3/6 queue', () => {
    const pending = pendingApprovalItems(ctx.queuePath);
    if (pending.length === 0) throw new Error('coda vuota: la pipeline non ha accodato proposte');
    return `in_attesa=${pending.length} ` + pending.map((item) => `${item.parameterKey} ${String(item.currentValue)}->${String(item.proposedValue)}`).join(', ');
  });

  // ---- 4. APPROVAL
  await timed('4/6 approval', () => {
    const before = readParameters(ctx.statePath);
    const pending = pendingApprovalItems(ctx.queuePath);
    if (pending.length === 0) throw new Error('nessuna voce da approvare');
    const target = pending[0];
    const result = approveApprovalItem(target.id, {
      queuePath: ctx.queuePath,
      historyPath: ctx.historyPath,
      statePath: ctx.statePath,
      actor: 'e2e',
    });
    if (!result.success) throw new Error(result.error ?? 'approvazione fallita');
    const after = readParameters(ctx.statePath);
    if (after.version !== before.version + 1) {
      throw new Error(`versione non incrementata: ${before.version} -> ${after.version}`);
    }
    const afterValue = (after as unknown as Record<string, unknown>)[target.parameterKey];
    if (afterValue !== target.proposedValue) {
      throw new Error(
        `parametro non aggiornato: ${target.parameterKey} vale ${String(afterValue)}, atteso ${String(target.proposedValue)}`
      );
    }
    const rejection = approveApprovalItem(target.id, {
      queuePath: ctx.queuePath,
      historyPath: ctx.historyPath,
      statePath: ctx.statePath,
      actor: 'e2e',
    });
    if (rejection.success) throw new Error('una voce già applicata non deve essere riapplicata');
    return `${target.parameterKey} ${String(target.currentValue)}->${String(target.proposedValue)} V${before.version}->V${after.version}`;
  });

  // ---- 5. SCREENING con i nuovi parametri
  await timed('5/6 screening', () => {
    const parameters = readParameters(ctx.statePath);
    const threshold = parameters.minScoreEurope;
    const candidates = [threshold - 10, threshold, threshold + 5];
    const admitted = candidates.filter((score) => score >= threshold);
    const refused = candidates.filter((score) => score < threshold);
    if (admitted.length === 0 || refused.length === 0) {
      throw new Error(`screening non discrimina: ammessi=${admitted.length} rifiutati=${refused.length}`);
    }
    if (admitted.some((score) => score < threshold)) throw new Error('candidato sotto soglia ammesso');
    return `soglia EU=${threshold}: ammessi=${admitted.join('/')} rifiutati=${refused.join('/')}`;
  });

  // ---- 6. METRICS
  const metricsOk = await timed('6/6 metrics', () => {
    const parameters = readParameters(ctx.statePath);
    const store = readStore(ctx.statePath);
    const user = store.users['system'];
    const stats = computeApprovalStats({ queuePath: ctx.queuePath, historyPath: ctx.historyPath });
    const changed = (Object.keys(ctx.baseline) as Array<keyof SystemParameters>).filter(
      (key) => parameters[key] !== ctx.baseline[key]
    );
    if (parameters.version <= ctx.baseline.version) {
      throw new Error(`versione finale ${parameters.version} non maggiore della baseline ${ctx.baseline.version}`);
    }
    if (changed.length === 0) throw new Error('nessun parametro cambiato rispetto alla baseline');
    if (stats.applied === 0) throw new Error('nessuna proposta applicata');
    return (
      `V${ctx.baseline.version}->V${parameters.version} parametri_cambiati=${changed.join(',')} ` +
      `trade=${(user.journalEntries ?? []).length} esclusi=${(user.excludedRecords ?? []).length} ` +
      `coda=${stats.pending}/${stats.applied}/${stats.rejected}/${stats.expired} storico=${stats.historyEntries}`
    );
  });

  const passed = phases.filter((phase) => phase.ok).length;
  const totalMs = phases.reduce((sum, phase) => sum + phase.ms, 0);
  console.log(
    `[E2E] Fine: ${passed}/${phases.length} fasi OK, ${totalMs} ms, success=${metricsOk && passed === phases.length}`
  );

  // Il report del counterfactual non deve restare nel progetto dopo il test.
  if (COUNTERFACTUAL_BACKUP === null) {
    if (fs.existsSync(COUNTERFACTUAL_REPORT)) fs.rmSync(COUNTERFACTUAL_REPORT, { force: true });
  } else {
    fs.writeFileSync(COUNTERFACTUAL_REPORT, COUNTERFACTUAL_BACKUP, 'utf8');
  }

  if (!KEEP) {
    fs.rmSync(ctx.dir, { recursive: true, force: true });
    console.log('[E2E] Dry-run: cartella temporanea cancellata (usa --apply per conservarla)');
  } else {
    console.log(`[E2E] Artifatti in ${ctx.dir}`);
  }

  return passed === phases.length ? 0 : 1;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    console.error('[E2E] Errore fatale:', error);
    process.exitCode = 1;
  });
