/**
 * Scrittore del ledger delle decisioni AI a partire da una valutazione della
 * scansione (progetto §11).
 *
 * Perché questo percorso: la scansione è l'unico punto in cui il modello
 * produce una decisione chiusa (`AZIONE`/`ATTESA`/`SCARTO`) su un candidato che
 * ha già un setup deterministico con livelli — emesso, near-miss o scarto. Così
 * la riga è risolvibile sulle barre senza inventare prezzi e senza il join per
 * ticker e 30 minuti.
 *
 * Regole:
 * - flag `AI_DECISION_LEDGER=1`, spento di default: a flag spento non si legge
 *   e non si scrive nulla.
 * - si registrano DUE righe per candidato: `ai` (la decisione del modello) e
 *   `det` (ciò che il motore deterministico ha fatto su quel setup: emesso =
 *   `TAKE`, near-miss = `SKIP` per gate, scarto = `VETO` per gate). Il confronto
 *   appaiato vive di questa coppia.
 * - si accettano solo setup del giorno corrente (ultime 24 ore) e solo se il
 *   ticker ne ha UNO: due setup sullo stesso ticker sono ambigui e si scartano.
 * - non lancia mai: un errore di I/O o un file rotto torna nei contatori.
 */

import path from 'node:path';
import { utcDayOfMs } from '../knowledge/aiDecisionLedger';
import type { AiDecisionAction, AiDecisionAbstainReason } from '../knowledge/aiDecisionLedger';
import { listArchivePaths, mergeRecordFiles } from './shadowV1LiveRetention';
import { loadNearMissRecords, SHADOW_V1_NEAR_MISS_PATH } from './shadowV1LiveNearMiss';
import { loadRejectedRecords, SHADOW_V1_REJECTED_PATH } from './shadowV1LiveRejected';
import { loadRecords, SHADOW_V1_LIVE_SIGNALS_PATH } from './shadowV1LiveStore';
import {
  appendDecisionRecords,
  decisionLedgerPath,
  type AiDecisionRecordInput,
} from './aiDecisionLedgerStore';

export const AI_DECISION_LEDGER_ENV = 'AI_DECISION_LEDGER';
/** Finestra massima fra la decisione e la registrazione: oltre, è storia. */
export const AI_DECISION_LEDGER_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Flag del ledger: solo il valore esatto `1`, come gli altri flag del desk. */
export function isAiDecisionLedgerEnabled(
  env: Record<string, string | undefined> | undefined = process.env
): boolean {
  return (env?.[AI_DECISION_LEDGER_ENV] ?? '').trim() === '1';
}

/** Sottoinsieme di una riga del log di scansione usato dallo scrittore. */
export interface ScanDecisionEntry {
  ticker: string | null;
  market?: string | null;
  direction?: string | null;
  decision?: string | null;
  aiOutcome?: string | null;
  candidateKey?: string | null;
  runId?: string | null;
  durationMs?: number | null;
  promptVersion?: string | null;
  model?: string | null;
}

interface SessionSetup {
  setupId: string;
  population: 'signals' | 'near_miss' | 'rejected';
  ticker: string;
  market: 'EU' | 'US';
  direction: 'LONG' | 'SHORT';
  entryLevel: number;
  stopLossLevel: number;
  target1Level: number;
  decidedAtMs: number;
  sessionCloseMs: number;
  leverage: number | null;
}

export interface LedgerWriterResult {
  enabled: boolean;
  written: number;
  duplicates: number;
  skippedNoSetup: number;
  skippedAmbiguous: number;
  invalid: number;
  errors: number;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isLevels(value: {
  entryLevel?: unknown;
  stopLossLevel?: unknown;
  target1Level?: unknown;
}): boolean {
  return (
    isFiniteNumber(value.entryLevel) &&
    isFiniteNumber(value.stopLossLevel) &&
    isFiniteNumber(value.target1Level)
  );
}

function isSetupShape(value: {
  market?: unknown;
  direction?: unknown;
  decidedAtMs?: unknown;
  sessionCloseMs?: unknown;
}): boolean {
  return (
    (value.market === 'EU' || value.market === 'US') &&
    (value.direction === 'LONG' || value.direction === 'SHORT') &&
    isFiniteNumber(value.decidedAtMs) &&
    isFiniteNumber(value.sessionCloseMs)
  );
}

function recent(decidedAtMs: number, nowMs: number): boolean {
  const age = nowMs - decidedAtMs;
  return age >= -5 * 60 * 1000 && age <= AI_DECISION_LEDGER_MAX_AGE_MS;
}

/**
 * Setup deterministici noti per la sessione corrente, indicizzati per ticker.
 * Nessun dato viene ricalcolato: si leggono i registri che il motore scrive.
 */
function collectSessionSetups(rootDir: string, nowMs: number): Map<string, SessionSetup[]> {
  const byTicker = new Map<string, SessionSetup[]>();
  const push = (setup: SessionSetup): void => {
    if (!recent(setup.decidedAtMs, nowMs)) return;
    const bucket = byTicker.get(setup.ticker);
    if (bucket) bucket.push(setup);
    else byTicker.set(setup.ticker, [setup]);
  };

  try {
    // File attivo + archivi mensili: un setup emesso a cavallo del mese (ultima
    // seduta del mese, registrazione dopo mezzanotte UTC) vive nell'archivio.
    const signalsPath = path.join(rootDir, SHADOW_V1_LIVE_SIGNALS_PATH);
    const { records } = mergeRecordFiles([signalsPath, ...listArchivePaths(signalsPath)], loadRecords);
    for (const record of records) {
      if (!isSetupShape(record)) continue;
      // I record emessi usano `entry`/`stop`/`target`, non `entryLevel`.
      if (!isFiniteNumber(record.entry) || !isFiniteNumber(record.stop) || !isFiniteNumber(record.target)) {
        continue;
      }
      push({
        setupId: `signals:${record.key}`,
        population: 'signals',
        ticker: record.ticker,
        market: record.market,
        direction: record.direction,
        entryLevel: record.entry,
        stopLossLevel: record.stop,
        target1Level: record.target,
        decidedAtMs: record.decidedAtMs,
        sessionCloseMs: record.sessionCloseMs,
        leverage:
          typeof record.selectedLeverage === 'number' && Number.isFinite(record.selectedLeverage) && record.selectedLeverage > 0
            ? record.selectedLeverage
            : null,
      });
    }
  } catch {
    /* registro assente o rotto: gli altri restano leggibili */
  }

  try {
    const records = loadNearMissRecords(path.join(rootDir, SHADOW_V1_NEAR_MISS_PATH));
    for (const record of records) {
      if (!isSetupShape(record) || !isLevels(record)) continue;
      push({
        setupId: `near_miss:${record.id}`,
        population: 'near_miss',
        ticker: record.ticker,
        market: record.market,
        direction: record.direction,
        entryLevel: record.entryLevel,
        stopLossLevel: record.stopLossLevel,
        target1Level: record.target1Level,
        decidedAtMs: record.decidedAtMs,
        sessionCloseMs: record.sessionCloseMs,
        leverage: null,
      });
    }
  } catch {
    /* registro assente o rotto */
  }

  try {
    const records = loadRejectedRecords(path.join(rootDir, SHADOW_V1_REJECTED_PATH));
    for (const record of records) {
      if (!isSetupShape(record) || !isLevels(record)) continue;
      push({
        setupId: `rejected:${record.id}`,
        population: 'rejected',
        ticker: record.ticker,
        market: record.market,
        direction: record.direction,
        entryLevel: record.entryLevel,
        stopLossLevel: record.stopLossLevel,
        target1Level: record.target1Level,
        decidedAtMs: record.decidedAtMs,
        sessionCloseMs: record.sessionCloseMs,
        leverage: null,
      });
    }
  } catch {
    /* registro assente o rotto */
  }

  return byTicker;
}

function aiActionOf(decision: string): { action: AiDecisionAction; reason: AiDecisionAbstainReason | null } | null {
  if (decision === 'AZIONE') return { action: 'TAKE', reason: null };
  if (decision === 'ATTESA') return { action: 'SKIP', reason: 'sample' };
  if (decision === 'SCARTO') return { action: 'VETO', reason: 'altro' };
  return null;
}

function detActionOf(setup: SessionSetup): { action: AiDecisionAction; reason: AiDecisionAbstainReason | null } {
  if (setup.population === 'signals') return { action: 'TAKE', reason: null };
  if (setup.population === 'near_miss') return { action: 'SKIP', reason: 'gate' };
  return { action: 'VETO', reason: 'gate' };
}

function decisionInput(args: {
  arm: 'ai' | 'det';
  action: AiDecisionAction;
  reason: AiDecisionAbstainReason | null;
  setup: SessionSetup;
  entry: ScanDecisionEntry;
  runId: string | null;
}): AiDecisionRecordInput {
  const { arm, action, reason, setup, entry, runId } = args;
  const sessionDate = utcDayOfMs(setup.decidedAtMs);
  const modelRow = arm === 'ai';
  return {
    arm,
    runId,
    scanRunId: runId,
    candidateKey: entry.candidateKey ?? `${runId ?? sessionDate}:${setup.ticker}`,
    ticker: setup.ticker,
    market: setup.market,
    sessionDate,
    decidedAtMs: setup.decidedAtMs,
    action,
    setupId: setup.setupId,
    direction: setup.direction,
    entryLevel: setup.entryLevel,
    stopLossLevel: setup.stopLossLevel,
    target1Level: setup.target1Level,
    selectedLeverage: setup.leverage,
    sessionCloseMs: setup.sessionCloseMs,
    promptVersion: modelRow ? entry.promptVersion ?? null : null,
    model: modelRow ? entry.model ?? null : null,
    evidencePackHash: null,
    memoryRuleIds: [],
    abstainReason: reason,
    aiOutcomeRaw: modelRow ? entry.aiOutcome ?? null : null,
    latencyMs: modelRow ? entry.durationMs ?? null : 0,
    callsUsed: modelRow ? 1 : 0,
  };
}

/**
 * Registra le decisioni di scansione nel ledger. A flag spento non tocca il
 * disco. Le righe già presenti (stesso `decisionId`) non si duplicano.
 */
export function recordScanDecisionsInLedger(args: {
  entries: readonly ScanDecisionEntry[];
  runId: string | null;
  nowMs: number;
  rootDir?: string;
  env?: Record<string, string | undefined>;
}): LedgerWriterResult {
  const result: LedgerWriterResult = {
    enabled: false,
    written: 0,
    duplicates: 0,
    skippedNoSetup: 0,
    skippedAmbiguous: 0,
    invalid: 0,
    errors: 0,
  };
  if (!isAiDecisionLedgerEnabled(args.env)) return result;
  result.enabled = true;
  const rootDir = args.rootDir && args.rootDir.length > 0 ? args.rootDir : process.cwd();
  let setups: Map<string, SessionSetup[]>;
  try {
    setups = collectSessionSetups(rootDir, args.nowMs);
  } catch {
    result.errors += 1;
    return result;
  }

  for (const entry of args.entries) {
    if (typeof entry.ticker !== 'string' || entry.ticker.length === 0) continue;
    if (typeof entry.decision !== 'string') continue;
    const ai = aiActionOf(entry.decision);
    if (ai === null) continue;
    const bucket = setups.get(entry.ticker);
    if (!bucket || bucket.length === 0) {
      result.skippedNoSetup += 1;
      continue;
    }
    if (bucket.length > 1) {
      result.skippedAmbiguous += 1;
      continue;
    }
    const setup = bucket[0];
    // `collectSessionSetups` ha già filtrato per età: qui il setup è corrente.
    const det = detActionOf(setup);
    const runId = entry.runId ?? args.runId;
    // Le due righe dello stesso candidato vanno in un solo append: una lettura
    // e una riscrittura del file, non due.
    const pair = [
      decisionInput({ arm: 'ai', action: ai.action, reason: ai.reason, setup, entry, runId }),
      decisionInput({ arm: 'det', action: det.action, reason: det.reason, setup, entry, runId }),
    ];
    try {
      const appended = appendDecisionRecords(
        decisionLedgerPath(rootDir, pair[0].sessionDate.slice(0, 7)),
        pair.map((row) => ({ record: row, createdAtMs: args.nowMs }))
      );
      if (!appended.ok) {
        result.errors += 1;
        continue;
      }
      result.written += appended.written.length;
      result.duplicates += appended.duplicates;
      result.invalid += appended.invalid.length;
    } catch {
      result.errors += 1;
    }
  }
  return result;
}
