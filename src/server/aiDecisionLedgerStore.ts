/**
 * Storage e risoluzione del ledger delle decisioni AI (progetto §11).
 *
 * È l'unico modulo del ledger che usa `node:crypto` e il filesystem; il
 * contratto (validazione, accoppiamento, verdetto, stop) vive in
 * `src/knowledge/aiDecisionLedger.ts` ed è puro.
 *
 * Regole che il modulo fa rispettare:
 * 1. APPEND-ONLY. Una decisione si scrive una volta (`prevHash` → `rowHash`);
 *    la catena si verifica in lettura e una riga alterata si vede.
 * 2. RISOLUZIONE SEPARATA. Gli esiti sono eventi legati a `decisionId` e
 *    all'hash della decisione: una decisione terminale non viene riscritta.
 * 3. ESITI DAL MOTORE ESISTENTE. La riga diventa un setup per
 *    `evaluateShadowV1Live` sulle barre 5m, con il costo per riga di
 *    `resolveTradeCost`: nessuna seconda semantica di stop/target.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { evaluateShadowV1Live, type ShadowV1LiveBar } from '../knowledge/shadowV1Live';
import {
  isCounterfactualAction,
  isResolvedStatus,
  validateDecisionRecord,
  type AiDecisionCostSource,
  type AiDecisionResolution,
  type AiDecisionRecord,
  type AiDecisionStatus,
} from '../knowledge/aiDecisionLedger';
import { resolveTradeCost } from './aiTradeCost';
import { barsAroundFill } from './aiTradeCostBars';
import { writeJsonlAtomic } from './shadowV1LiveRecords';

export const AI_DECISION_LEDGER_RESOLVER_VERSION = 'ai-decision-ledger-resolver@1';
/** Tetto difensivo: oltre, il file va archiviato invece di crescere. */
export const AI_DECISION_LEDGER_MAX_ROWS = 5000;

export type AiDecisionRecordInput = Omit<
  AiDecisionRecord,
  'v' | 'decisionId' | 'levelsHash' | 'counterfactual' | 'createdAtMs' | 'rowHash' | 'prevHash'
>;

/** JSON canonico: chiavi ordinate, `undefined` esclusi, niente formati esotici. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'number' || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item === undefined ? null : item)).join(',')}]`;
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
  }
  return 'null';
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** Id stabile: stesso braccio, candidato, sessione e run ⇒ stessa decisione. */
export function computeDecisionId(input: {
  arm: string;
  candidateKey: string;
  sessionDate: string;
  runId: string | null;
}): string {
  return sha256(
    [input.arm, input.candidateKey, input.sessionDate, input.runId ?? 'null'].join('|')
  ).slice(0, 16);
}

/** Impronta dei livelli: prova che sono quelli del setup dichiarato. */
export function computeLevelsHash(input: {
  direction: string;
  entryLevel: number;
  stopLossLevel: number;
  target1Level: number;
}): string {
  return sha256(
    canonicalJson({
      direction: input.direction,
      entryLevel: input.entryLevel,
      stopLossLevel: input.stopLossLevel,
      target1Level: input.target1Level,
    })
  ).slice(0, 32);
}

function withoutRowHash<T extends { rowHash: string }>(value: T): Omit<T, 'rowHash'> {
  const copy: Record<string, unknown> = { ...value };
  delete copy.rowHash;
  return copy as unknown as Omit<T, 'rowHash'>;
}

function decisionHashOf(record: Omit<AiDecisionRecord, 'rowHash'>): string {
  return sha256(canonicalJson(record)).slice(0, 32);
}

function resolutionHashOf(resolution: Omit<AiDecisionResolution, 'rowHash'>): string {
  return sha256(canonicalJson(resolution)).slice(0, 32);
}

/** Le barre di costo chiedono il volume; Corwin-Schultz usa solo l'OHLC. */
function costBarsOf(bars: readonly ShadowV1LiveBar[]): Array<{ t: number; o: number; h: number; l: number; c: number; v: number }> {
  return bars.map((bar) => ({ t: bar.t, o: bar.o, h: bar.h, l: bar.l, c: bar.c, v: 0 }));
}

/**
 * Costruisce la riga di decisione. Rifiuta (non ripara) una riga che non passa
 * il contratto: livelli incoerenti, astensione senza motivo, id incoerente.
 */
export function buildDecisionRecord(input: {
  record: AiDecisionRecordInput;
  prevHash: string | null;
  createdAtMs: number;
}): { ok: true; record: AiDecisionRecord } | { ok: false; reason: string } {
  const record = input.record;
  const decisionId = computeDecisionId({
    arm: record.arm,
    candidateKey: record.candidateKey,
    sessionDate: record.sessionDate,
    runId: record.runId,
  });
  const levelsHash = computeLevelsHash({
    direction: record.direction,
    entryLevel: record.entryLevel,
    stopLossLevel: record.stopLossLevel,
    target1Level: record.target1Level,
  });
  const draft: AiDecisionRecord = {
    v: 1,
    decisionId,
    ...record,
    levelsHash,
    counterfactual: isCounterfactualAction(record.action),
    createdAtMs: input.createdAtMs,
    rowHash: '',
    prevHash: input.prevHash,
  };
  const validation = validateDecisionRecord({ ...draft, rowHash: 'pending' });
  if (!validation.ok) return { ok: false, reason: validation.reason ?? 'riga non valida' };
  const rowHash = decisionHashOf(withoutRowHash(draft));
  return { ok: true, record: { ...draft, rowHash } };
}

export interface LedgerFileLoad<T> {
  rows: T[];
  skippedLines: number;
  invalidRows: number;
  chainBrokenAt: number | null;
}

function readJsonl(filePath: string): { rows: unknown[]; skippedLines: number } {
  try {
    if (!fs.existsSync(filePath)) return { rows: [], skippedLines: 0 };
    const content = fs.readFileSync(filePath, 'utf8');
    const rows: unknown[] = [];
    let skippedLines = 0;
    for (const line of content.split('\n')) {
      if (line.trim().length === 0) continue;
      try {
        rows.push(JSON.parse(line));
      } catch {
        skippedLines += 1;
      }
    }
    return { rows, skippedLines };
  } catch {
    return { rows: [], skippedLines: 0 };
  }
}

function ensureDir(filePath: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
}

function isRecordLike(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Legge e verifica il ledger delle decisioni (catena di hash inclusa). */
export function loadDecisionRecords(filePath: string): LedgerFileLoad<AiDecisionRecord> {
  const { rows, skippedLines } = readJsonl(filePath);
  const records: AiDecisionRecord[] = [];
  let invalidRows = 0;
  let chainBrokenAt: number | null = null;
  let prevHash: string | null = null;
  for (let index = 0; index < rows.length; index += 1) {
    const raw = rows[index];
    if (!isRecordLike(raw) || typeof raw.rowHash !== 'string') {
      invalidRows += 1;
      if (chainBrokenAt === null) chainBrokenAt = index;
      continue;
    }
    const record = raw as unknown as AiDecisionRecord;
    if (!validateDecisionRecord(record).ok) {
      invalidRows += 1;
      if (chainBrokenAt === null) chainBrokenAt = index;
      continue;
    }
    const recomputed = decisionHashOf(withoutRowHash(record));
    if (recomputed !== record.rowHash) {
      invalidRows += 1;
      if (chainBrokenAt === null) chainBrokenAt = index;
      continue;
    }
    if ((record.prevHash ?? null) !== prevHash) {
      invalidRows += 1;
      if (chainBrokenAt === null) chainBrokenAt = index;
      continue;
    }
    prevHash = record.rowHash;
    records.push(record);
  }
  return { rows: records, skippedLines, invalidRows, chainBrokenAt };
}

/** Aggiunge una decisione in coda, con il `prevHash` dell'ultima riga valida. */
export type AppendDecisionRecordsResult =
  | {
      ok: true;
      /** Righe effettivamente scritte, nell'ordine in cui sono state concatenate. */
      written: AiDecisionRecord[];
      duplicates: number;
      /** Motivi degli input scartati (fuori schema, oltre il tetto righe). */
      invalid: string[];
    }
  | { ok: false; reason: string };

/**
 * Appende più decisioni con UNA sola riscrittura del file: si legge una volta,
 * si concatena la catena in memoria, si scrive una volta. È la via per le due
 * righe (ai e det) dello stesso candidato: due chiamate a
 * `appendDecisionRecord` leggerebbero e riscriverebbero il file due volte.
 */
export function appendDecisionRecords(
  filePath: string,
  inputs: ReadonlyArray<{ record: AiDecisionRecordInput; createdAtMs: number }>
): AppendDecisionRecordsResult {
  const loaded = loadDecisionRecords(filePath);
  if (loaded.rows.length >= AI_DECISION_LEDGER_MAX_ROWS) {
    return { ok: false, reason: `ledger oltre ${AI_DECISION_LEDGER_MAX_ROWS} righe: archiviare prima di appendere` };
  }
  const rows = [...loaded.rows];
  const seen = new Set(rows.map((row) => row.decisionId));
  const written: AiDecisionRecord[] = [];
  const invalid: string[] = [];
  let duplicates = 0;
  for (const input of inputs) {
    if (rows.length >= AI_DECISION_LEDGER_MAX_ROWS) {
      invalid.push(`ledger oltre ${AI_DECISION_LEDGER_MAX_ROWS} righe: archiviare prima di appendere`);
      continue;
    }
    const prevHash = rows.length > 0 ? rows[rows.length - 1].rowHash : null;
    const built = buildDecisionRecord({ record: input.record, prevHash, createdAtMs: input.createdAtMs });
    if (!built.ok) {
      invalid.push(built.reason);
      continue;
    }
    if (seen.has(built.record.decisionId)) {
      duplicates += 1;
      continue;
    }
    seen.add(built.record.decisionId);
    rows.push(built.record);
    written.push(built.record);
  }
  if (written.length > 0) {
    ensureDir(filePath);
    writeJsonlAtomic(filePath, rows);
  }
  return { ok: true, written, duplicates, invalid };
}

export function appendDecisionRecord(
  filePath: string,
  input: { record: AiDecisionRecordInput; createdAtMs: number }
): { ok: true; record: AiDecisionRecord } | { ok: false; reason: string } {
  const result = appendDecisionRecords(filePath, [input]);
  if (!result.ok) return result;
  if (result.written.length === 1) return { ok: true, record: result.written[0] };
  if (result.duplicates > 0) {
    return { ok: false, reason: 'decisione già registrata (decisionId duplicato)' };
  }
  return { ok: false, reason: result.invalid[0] ?? 'record non valido' };
}

/** Legge le risoluzioni. Le risoluzioni non hanno catena: hanno `decisionHash`. */
export function loadResolutions(filePath: string): LedgerFileLoad<AiDecisionResolution> {
  const { rows, skippedLines } = readJsonl(filePath);
  const resolutions: AiDecisionResolution[] = [];
  let invalidRows = 0;
  for (const raw of rows) {
    if (!isRecordLike(raw) || typeof raw.decisionId !== 'string' || typeof raw.status !== 'string') {
      invalidRows += 1;
      continue;
    }
    const resolution = raw as unknown as AiDecisionResolution;
    const recomputed = resolutionHashOf(withoutRowHash(resolution));
    if (recomputed !== resolution.rowHash) {
      invalidRows += 1;
      continue;
    }
    resolutions.push(resolution);
  }
  return { rows: resolutions, skippedLines, invalidRows, chainBrokenAt: null };
}

function usesLeverage(value: number | null): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/**
 * Risolve una decisione sulle barre 5m chiuse. `NOT_FILLED` vale 0 R (nessun
 * rischio corso), `INVALID_SETUP` non produce R e resta fuori dalla statistica.
 */
export function resolveDecisionRecord(input: {
  record: AiDecisionRecord;
  bars: readonly ShadowV1LiveBar[];
  nowMs: number;
  resolverVersion?: string;
}): AiDecisionResolution {
  const { record, bars, nowMs } = input;
  const resolverVersion = input.resolverVersion ?? AI_DECISION_LEDGER_RESOLVER_VERSION;
  const evaluation = evaluateShadowV1Live({
    setup: {
      candidate: { ticker: record.ticker },
      decision: 'TRADE',
      direction: record.direction,
      entryLevel: record.entryLevel,
      triggerLevel: record.entryLevel,
      stopLossLevel: record.stopLossLevel,
      target1Level: record.target1Level,
    },
    decidedAtMs: record.decidedAtMs,
    sessionCloseMs: record.sessionCloseMs,
    nowMs,
    bars,
  });

  const status = evaluation.status as AiDecisionStatus;
  const base = {
    v: 1 as const,
    decisionId: record.decisionId,
    decisionHash: record.rowHash,
    fillBarTs: evaluation.fillBarTs,
    exitBarTs: evaluation.exitBarTs,
    exitPrice: evaluation.exitPrice,
    resolverVersion,
    resolvedAtMs: nowMs,
    dataLagMs:
      evaluation.exitBarTs === null ? null : Math.max(0, nowMs - evaluation.exitBarTs),
  };

  if (status === 'NOT_FILLED') {
    const notFilled: Omit<AiDecisionResolution, 'rowHash'> = {
      ...base,
      status,
      rGross: 0,
      costR: 0,
      rNet: 0,
      costSource: 'declared',
    };
    return { ...notFilled, rowHash: resolutionHashOf(notFilled) };
  }

  if (status === 'INVALID_SETUP') {
    const invalid: Omit<AiDecisionResolution, 'rowHash'> = {
      ...base,
      status: 'INVALID_SETUP',
      rGross: null,
      costR: null,
      rNet: null,
      costSource: 'declared',
    };
    return { ...invalid, rowHash: resolutionHashOf(invalid) };
  }

  if (evaluation.r === null) {
    const pending: Omit<AiDecisionResolution, 'rowHash'> = {
      ...base,
      status,
      rGross: null,
      costR: null,
      rNet: null,
      costSource: 'declared',
    };
    return { ...pending, rowHash: resolutionHashOf(pending) };
  }

  const cost = resolveTradeCost({
    entry: record.entryLevel,
    stop: record.stopLossLevel,
    leverage: record.selectedLeverage,
    bars: barsAroundFill(costBarsOf(bars), evaluation.fillBarTs),
  });
  const costSource: AiDecisionCostSource = !cost.estimatedSpread
    ? 'declared'
    : usesLeverage(record.selectedLeverage)
      ? 'per_row_cs_leverage'
      : 'per_row_cs';
  const resolved: Omit<AiDecisionResolution, 'rowHash'> = {
    ...base,
    status,
    rGross: evaluation.r,
    costR: cost.costR,
    rNet: evaluation.r - cost.costR,
    costSource,
  };
  return { ...resolved, rowHash: resolutionHashOf(resolved) };
}

function sameOutcome(a: AiDecisionResolution | undefined, b: AiDecisionResolution): boolean {
  if (!a) return false;
  return (
    a.status === b.status &&
    a.rNet === b.rNet &&
    a.exitPrice === b.exitPrice &&
    a.fillBarTs === b.fillBarTs
  );
}

/**
 * Risolve le decisioni non terminali e restituisce i soli eventi cambiati.
 * Le decisioni chiuse non si risolvono di nuovo: il ledger non riscrive il
 * passato nemmeno quando arrivano barre più tardi.
 */
export function resolveLedger(input: {
  decisions: readonly AiDecisionRecord[];
  resolutions: readonly AiDecisionResolution[];
  barsFor: (ticker: string, market: 'EU' | 'US') => readonly ShadowV1LiveBar[];
  nowMs: number;
  resolverVersion?: string;
}): { events: AiDecisionResolution[]; kept: number; unresolved: number; invalid: number } {
  const latest = new Map<string, AiDecisionResolution>();
  for (const resolution of input.resolutions) latest.set(resolution.decisionId, resolution);
  const events: AiDecisionResolution[] = [];
  let kept = 0;
  let unresolved = 0;
  let invalid = 0;
  for (const decision of input.decisions) {
    const previous = latest.get(decision.decisionId);
    if (previous && isResolvedStatus(previous.status)) {
      kept += 1;
      continue;
    }
    if (!validateDecisionRecord(decision).ok) {
      invalid += 1;
      continue;
    }
    const next = resolveDecisionRecord({
      record: decision,
      bars: input.barsFor(decision.ticker, decision.market),
      nowMs: input.nowMs,
      resolverVersion: input.resolverVersion,
    });
    if (next.status === 'INVALID_SETUP') invalid += 1;
    else if (!isResolvedStatus(next.status)) unresolved += 1;
    if (sameOutcome(previous, next)) continue;
    events.push(next);
  }
  return { events, kept, unresolved, invalid };
}

/** Scrive gli eventi di risoluzione in coda (append-only anche qui). */
export function appendResolutions(filePath: string, events: readonly AiDecisionResolution[]): number {
  if (events.length === 0) return 0;
  const loaded = loadResolutions(filePath);
  if (loaded.rows.length + events.length > AI_DECISION_LEDGER_MAX_ROWS) {
    throw new Error(`ledger oltre ${AI_DECISION_LEDGER_MAX_ROWS} risoluzioni: archiviare prima`);
  }
  ensureDir(filePath);
  writeJsonlAtomic(filePath, [...loaded.rows, ...events]);
  return events.length;
}

/** Percorsi convenzionali del ledger (stessa forma delle altre fonti). */
export const AI_DECISION_LEDGER_DIR = 'artifacts/ai_decision_ledger';
export function decisionLedgerPath(rootDir: string, month: string): string {
  return path.join(rootDir, AI_DECISION_LEDGER_DIR, `decisions-${month}.jsonl`);
}
export function resolutionLedgerPath(rootDir: string): string {
  return path.join(rootDir, AI_DECISION_LEDGER_DIR, 'resolutions.jsonl');
}
