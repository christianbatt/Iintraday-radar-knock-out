/**
 * Fase 3.3 — human-in-the-loop: coda di approvazione delle proposte ML.
 *
 * Flusso:
 *   pattern validati / proposte parametriche
 *     -> `createApprovalQueue`      (nuove voci PENDING_APPROVAL + notifica)
 *     -> `approveApprovalItem`      (applica con `applyParameterCorrections`)
 *     -> audit trail su `ml_approval_history.json`
 *
 * Regole:
 *   - niente si applica senza una decisione umana esplicita;
 *   - ogni voce scade dopo 24 ore (configurabile) e `cleanupExpiredItems` la marca EXPIRED;
 *   - l'applicazione riusa `applyParameterCorrections`: atomicità, versione +1, audit;
 *   - `dryRun` non scrive coda, storico o parametri.
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type {
  ExclusionCategory,
  ParameterProposal,
  SystemParameters,
} from '../types/radar';
import type { LearningResult } from './learningValidator';
import {
  applyParameterCorrections,
  PARAMETER_RANGES,
  type ParameterCorrectionInput,
} from './paramCorrections';
import { parseLLMDirectives } from './llmProposalParser';
import { parametersOf, readStore, writeStore } from './sharedStateStore';

export type ApprovalStatus = 'PENDING_APPROVAL' | 'APPROVED' | 'REJECTED' | 'APPLIED' | 'EXPIRED';

export type ApprovalAction = 'CREATED' | 'APPROVED' | 'REJECTED' | 'APPLIED' | 'EXPIRED' | 'FAILED';

export interface ApprovalQueueItem {
  id: string;
  createdAt: string;
  expiresAt: string;
  status: ApprovalStatus;
  userId: string;
  parameterKey: string;
  currentValue: number | boolean | string;
  proposedValue: number | boolean | string;
  reason: string;
  category: ExclusionCategory;
  gate?: string;
  predicate?: string;
  predicateThreshold?: number;
  confidence: number;
  source: ParameterProposal['source'];
  topic?: string;
  market?: 'EU' | 'US' | 'GLOBAL';
  validationStats?: ParameterProposal['validationStats'];
  /** Chi ha deciso e quando; assenti finché la voce è in attesa. */
  decidedAt?: string;
  decidedBy?: string;
  decisionReason?: string;
  appliedAt?: string;
  appliedVersion?: number;
  error?: string;
}

export interface ApprovalAuditEntry {
  id: string;
  at: string;
  itemId: string;
  action: ApprovalAction;
  actor: string;
  userId: string;
  parameterKey: string;
  fromValue: number | boolean | string;
  toValue: number | boolean | string;
  reason: string;
  confidence: number;
  version?: number;
}

export interface ApprovalNotification {
  itemId: string;
  channel: 'in_app' | 'push' | 'email' | 'telegram';
  title: string;
  body: string;
  createdAt: string;
  /** `true` quando il canale non e' ancora collegato: il messaggio resta nel log. */
  simulated: boolean;
}

export type CorrectionsApplier = (
  userId: string,
  corrections: ParameterCorrectionInput[],
  context: { now: Date; proposalId: string | null; statePath: string }
) => { applied: number; rejected: number; version: number };

export interface ApprovalPaths {
  queuePath?: string;
  historyPath?: string;
  notificationsPath?: string;
}

export interface CreateApprovalQueueOptions extends ApprovalPaths {
  userId?: string;
  minConfidence?: number;
  autoExpireHours?: number;
  now?: Date;
  /** Parametri correnti: servono a convertire i pattern in proposte. */
  parameters?: SystemParameters;
  dryRun?: boolean;
}

export interface ApprovalDecisionOptions extends ApprovalPaths {
  actor?: string;
  now?: Date;
  dryRun?: boolean;
  statePath?: string;
  /**
   * Utente a cui applicare la correzione; default `item.userId` (quello della coda).
   * Il server lo imposta all'utente autenticato: chi decide scrive sui propri parametri.
   */
  targetUserId?: string;
  /** Scrittura dei parametri; default: stato condiviso su disco. */
  apply?: CorrectionsApplier;
}

export const DEFAULT_QUEUE_FILE = path.join(process.cwd(), 'ml_approval_queue.json');
export const DEFAULT_HISTORY_FILE = path.join(process.cwd(), 'ml_approval_history.json');
export const DEFAULT_NOTIFICATIONS_FILE = path.join(process.cwd(), 'ml_approval_notifications.jsonl');
export const DEFAULT_STATE_FILE = path.join(process.cwd(), 'shared_radar_state.json');
export const DEFAULT_EXPIRY_HOURS = 24;
export const DEFAULT_MIN_CONFIDENCE = 0.6;
const MAX_QUEUE_ITEMS = 500;
const MAX_HISTORY_ENTRIES = 1000;

function readJsonArray<T>(filePath: string, guard: (value: unknown) => value is T): T[] {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(guard);
  } catch {
    return [];
  }
}

function writeJsonAtomic(filePath: string, payload: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.tmp-${process.pid}-${randomUUID()}`;
  try {
    fs.writeFileSync(temporaryPath, JSON.stringify(payload, null, 2), 'utf8');
    fs.renameSync(temporaryPath, filePath);
  } finally {
    if (fs.existsSync(temporaryPath)) fs.unlinkSync(temporaryPath);
  }
}

function isQueueItem(value: unknown): value is ApprovalQueueItem {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return typeof record.id === 'string' && typeof record.parameterKey === 'string' && typeof record.status === 'string';
}

function isAuditEntry(value: unknown): value is ApprovalAuditEntry {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return typeof record.id === 'string' && typeof record.itemId === 'string' && typeof record.action === 'string';
}

export function loadApprovalQueue(queuePath: string = DEFAULT_QUEUE_FILE): ApprovalQueueItem[] {
  return readJsonArray(queuePath, isQueueItem);
}

export function loadApprovalHistory(historyPath: string = DEFAULT_HISTORY_FILE): ApprovalAuditEntry[] {
  return readJsonArray(historyPath, isAuditEntry);
}

function saveQueue(items: ApprovalQueueItem[], queuePath: string): void {
  const capped = items.length > MAX_QUEUE_ITEMS ? items.slice(-MAX_QUEUE_ITEMS) : items;
  // Formato su disco: array semplice, cosi' `loadApprovalQueue` lo rilegge uguale.
  writeJsonAtomic(queuePath, capped);
}

function saveHistory(entries: ApprovalAuditEntry[], historyPath: string, dryRun: boolean): void {
  if (dryRun) return;
  const capped = entries.length > MAX_HISTORY_ENTRIES ? entries.slice(-MAX_HISTORY_ENTRIES) : entries;
  writeJsonAtomic(historyPath, capped);
}

function audit(
  item: ApprovalQueueItem,
  action: ApprovalAction,
  actor: string,
  at: Date,
  extra: { reason?: string; version?: number; targetUserId?: string } = {}
): ApprovalAuditEntry {
  return {
    id: `audit-${randomUUID()}`,
    at: at.toISOString(),
    itemId: item.id,
    action,
    actor,
    userId: extra.targetUserId ?? item.userId,
    parameterKey: item.parameterKey,
    fromValue: item.currentValue,
    toValue: item.proposedValue,
    reason: extra.reason ?? item.reason,
    confidence: item.confidence,
    ...(typeof extra.version === 'number' ? { version: extra.version } : {}),
  };
}

function clampConfidence(value: unknown, fallback: number): number {
  const numeric = typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  return Math.min(1, Math.max(0, numeric));
}

/** `ParameterProposal` ha già `parameterKey`; `LearningResult` viene convertito dal parser. */
function isProposal(value: ParameterProposal | LearningResult): value is ParameterProposal {
  return typeof (value as ParameterProposal).parameterKey === 'string';
}

/**
 * Crea le voci PENDING_APPROVAL. Deduplica per utente+parametro+valore finché
 * la voce esistente è ancora in attesa. Non applica nulla.
 */
export function createApprovalQueue(
  input: ReadonlyArray<ParameterProposal | LearningResult>,
  options: CreateApprovalQueueOptions = {}
): {
  queued: number;
  skipped: number;
  expired: number;
  items: ApprovalQueueItem[];
  notifications: ApprovalNotification[];
} {
  const queuePath = options.queuePath ?? DEFAULT_QUEUE_FILE;
  const historyPath = options.historyPath ?? DEFAULT_HISTORY_FILE;
  const notificationsPath = options.notificationsPath ?? DEFAULT_NOTIFICATIONS_FILE;
  const now = options.now ?? new Date();
  const userId = options.userId ?? 'system';
  const minConfidence = clampConfidence(options.minConfidence, DEFAULT_MIN_CONFIDENCE);
  const expiryHours =
    typeof options.autoExpireHours === 'number' && Number.isFinite(options.autoExpireHours) && options.autoExpireHours > 0
      ? options.autoExpireHours
      : DEFAULT_EXPIRY_HOURS;
  const dryRun = options.dryRun === true;

  const queue = loadApprovalQueue(queuePath);
  const history = loadApprovalHistory(historyPath);
  const existing = new Set(
    queue
      .filter((item) => item.status === 'PENDING_APPROVAL')
      .map((item) => `${item.userId}|${item.parameterKey}|${String(item.proposedValue)}`)
  );

  const added: ApprovalQueueItem[] = [];
  let skipped = 0;

  for (const entry of Array.isArray(input) ? input : []) {
    const proposals = isProposal(entry)
      ? [entry]
      : options.parameters
        ? parseLLMDirectives([entry.directive], options.parameters)
        : [];
    for (const proposal of proposals) {
      const confidence = clampConfidence(
        Math.min(proposal.confidence, isProposal(entry) ? proposal.confidence : entry.confidence),
        minConfidence
      );
      if (confidence < minConfidence) {
        skipped += 1;
        continue;
      }
      const key = `${userId}|${String(proposal.parameterKey)}|${String(proposal.proposedValue)}`;
      if (existing.has(key)) {
        skipped += 1;
        continue;
      }
      existing.add(key);
      const item: ApprovalQueueItem = {
        id: `mlq-${randomUUID()}`,
        createdAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + expiryHours * 3_600_000).toISOString(),
        status: 'PENDING_APPROVAL',
        userId,
        parameterKey: String(proposal.parameterKey),
        currentValue: proposal.currentValue,
        proposedValue: proposal.proposedValue,
        reason: proposal.reason,
        category: proposal.category,
        ...(proposal.gate ? { gate: proposal.gate } : {}),
        ...(proposal.predicate ? { predicate: proposal.predicate } : {}),
        ...(typeof proposal.predicateThreshold === 'number'
          ? { predicateThreshold: proposal.predicateThreshold }
          : {}),
        confidence,
        source: proposal.source,
        ...(proposal.validationStats ? { validationStats: proposal.validationStats } : {}),
        ...(!isProposal(entry) ? { topic: entry.topic, market: entry.market } : {}),
      };
      added.push(item);
      history.push(audit(item, 'CREATED', 'nightly', now));
    }
  }

  const notifications = buildNotifications(added, now);
  if (dryRun) {
    return { queued: added.length, skipped, expired: 0, items: [...queue, ...added], notifications };
  }
  if (added.length > 0) {
    saveQueue([...queue, ...added], queuePath);
    appendNotifications(notifications, notificationsPath);
  }
  saveHistory(history, historyPath, false);

  // Le voci scadute escono dalla coda attiva ma restano nello storico.
  const expired = markExpired(queuePath, historyPath, now);
  return { queued: added.length, skipped, expired, items: loadApprovalQueue(queuePath), notifications };
}

function buildNotifications(items: ReadonlyArray<ApprovalQueueItem>, now: Date): ApprovalNotification[] {
  return items.map((item) => ({
    itemId: item.id,
    channel: 'in_app',
    title: `Proposta ML: ${item.parameterKey} ${String(item.currentValue)} -> ${String(item.proposedValue)}`,
    body: `${item.reason} (confidenza ${(item.confidence * 100).toFixed(0)}%, categoria ${item.category})`,
    createdAt: now.toISOString(),
    simulated: false,
  }));
}

function appendNotifications(notifications: ReadonlyArray<ApprovalNotification>, notificationsPath: string): void {
  if (notifications.length === 0) return;
  fs.mkdirSync(path.dirname(notificationsPath), { recursive: true });
  const lines = notifications.map((entry) => JSON.stringify(entry)).join('\n');
  fs.appendFileSync(notificationsPath, `${lines}\n`, 'utf8');
}

export function loadApprovalNotifications(notificationsPath: string = DEFAULT_NOTIFICATIONS_FILE): ApprovalNotification[] {
  try {
    const raw = fs.readFileSync(notificationsPath, 'utf8');
    return raw
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .flatMap((line) => {
        try {
          const parsed: unknown = JSON.parse(line);
          if (!parsed || typeof parsed !== 'object') return [];
          const record = parsed as Record<string, unknown>;
          if (typeof record.itemId !== 'string' || typeof record.title !== 'string') return [];
          return [record as unknown as ApprovalNotification];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
}

/** Marca EXPIRED le voci PENDING oltre la scadenza. Idempotente. */
export function markExpired(
  queuePath: string = DEFAULT_QUEUE_FILE,
  historyPath: string = DEFAULT_HISTORY_FILE,
  now: Date = new Date()
): number {
  const queue = loadApprovalQueue(queuePath);
  const history = loadApprovalHistory(historyPath);
  let expired = 0;
  const updated = queue.map((item) => {
    if (item.status !== 'PENDING_APPROVAL') return item;
    const deadline = Date.parse(item.expiresAt);
    if (!Number.isFinite(deadline) || deadline > now.getTime()) return item;
    expired += 1;
    const next: ApprovalQueueItem = {
      ...item,
      status: 'EXPIRED',
      decidedAt: now.toISOString(),
      decidedBy: 'system',
      decisionReason: 'Scadenza automatica',
    };
    history.push(audit(next, 'EXPIRED', 'system', now, { reason: 'Scadenza automatica' }));
    return next;
  });
  if (expired > 0) {
    saveQueue(updated, queuePath);
    saveHistory(history, historyPath, false);
  }
  return expired;
}

export function cleanupExpiredItems(options: ApprovalDecisionOptions = {}): { expired: number } {
  if (options.dryRun === true) {
    const now = options.now ?? new Date();
    const queue = loadApprovalQueue(options.queuePath ?? DEFAULT_QUEUE_FILE);
    const expired = queue.filter(
      (item) =>
        item.status === 'PENDING_APPROVAL' &&
        Number.isFinite(Date.parse(item.expiresAt)) &&
        Date.parse(item.expiresAt) <= now.getTime()
    ).length;
    return { expired };
  }
  return { expired: markExpired(options.queuePath ?? DEFAULT_QUEUE_FILE, options.historyPath ?? DEFAULT_HISTORY_FILE, options.now ?? new Date()) };
}

/** Applicazione di default: legge e scrive lo stato condiviso su disco. */
function defaultApply(userId: string, corrections: ParameterCorrectionInput[], context: {
  now: Date;
  proposalId: string | null;
  statePath: string;
}): { applied: number; rejected: number; version: number } {
  if (!fs.existsSync(context.statePath)) {
    throw new Error(`Stato condiviso assente: ${context.statePath}`);
  }
  const store = readStore(context.statePath);
  const userState = store.users[userId];
  if (!userState) throw new Error(`Utente ${userId} assente nello stato condiviso`);
  const parameters = parametersOf(userId, userState);
  const result = applyParameterCorrections(parameters, corrections, {
    now: context.now,
    appliedBy: 'user',
    proposalId: context.proposalId,
  });
  if (!result.atomic) {
    throw new Error(`Correzione rifiutata: ${result.rejected.map((entry) => entry.reason).join('; ')}`);
  }
  userState.parameters = result.parameters;
  writeStore(context.statePath, store);
  return { applied: result.applied.length, rejected: result.rejected.length, version: result.parameters.version };
}

/** Chiave scrivibile: le stesse di `applyParameterCorrections`, più il flag RSI. */
function isAdjustableKey(value: string): value is keyof SystemParameters {
  return value === 'rsiFilterActive' || Object.prototype.hasOwnProperty.call(PARAMETER_RANGES, value);
}

function applyToParameters(
  item: ApprovalQueueItem,
  options: ApprovalDecisionOptions,
  now: Date
): { applied: number; version: number } {
  if (!isAdjustableKey(item.parameterKey)) {
    throw new Error(`Parametro non modificabile: ${item.parameterKey}`);
  }
  const correction: ParameterCorrectionInput = {
    parameterKey: item.parameterKey,
    proposedValue: item.proposedValue,
    reason: item.reason,
    category: item.category,
    ...(item.gate ? { gate: item.gate } : {}),
    source: 'ml',
  };
  const applier = options.apply ?? defaultApply;
  const statePath = options.statePath ?? DEFAULT_STATE_FILE;
  const targetUserId = options.targetUserId ?? item.userId;
  const outcome = applier(targetUserId, [correction], {
    now,
    proposalId: item.id,
    statePath,
  });
  return { applied: outcome.applied, version: outcome.version };
}

/** Approva una voce e la applica subito (riusa `applyParameterCorrections`). */
export function approveApprovalItem(
  itemId: string,
  options: ApprovalDecisionOptions = {}
): { success: boolean; version: number; error?: string } {
  const queuePath = options.queuePath ?? DEFAULT_QUEUE_FILE;
  const historyPath = options.historyPath ?? DEFAULT_HISTORY_FILE;
  const now = options.now ?? new Date();
  const actor = options.actor ?? 'user';
  const dryRun = options.dryRun === true;
  const queue = loadApprovalQueue(queuePath);
  const index = queue.findIndex((item) => item.id === itemId);
  if (index < 0) return { success: false, version: 0, error: 'Voce non trovata' };
  const item = queue[index];
  if (item.status !== 'PENDING_APPROVAL' && item.status !== 'APPROVED') {
    return { success: false, version: 0, error: `Stato non approvabile: ${item.status}` };
  }

  const history = loadApprovalHistory(historyPath);
  history.push(audit(item, 'APPROVED', actor, now));

  const targetUserId = options.targetUserId ?? item.userId;
  let applied: { applied: number; version: number };
  try {
    applied = applyToParameters(item, options, now);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const failed: ApprovalQueueItem = {
      ...item,
      status: 'APPROVED',
      decidedAt: now.toISOString(),
      decidedBy: actor,
      error: message,
    };
    queue[index] = failed;
    history.push(audit(failed, 'FAILED', actor, now, { reason: message, targetUserId }));
    if (!dryRun) {
      saveQueue(queue, queuePath);
      saveHistory(history, historyPath, false);
    }
    return { success: false, version: 0, error: message };
  }

  const done: ApprovalQueueItem = {
    ...item,
    status: 'APPLIED',
    decidedAt: now.toISOString(),
    decidedBy: actor,
    appliedAt: now.toISOString(),
    appliedVersion: applied.version,
  };
  queue[index] = done;
  history.push(audit(done, 'APPLIED', actor, now, { version: applied.version, targetUserId }));
  if (!dryRun) {
    saveQueue(queue, queuePath);
    saveHistory(history, historyPath, false);
  }
  return { success: true, version: applied.version };
}

/** Rifiuta una voce: nessun parametro cambia. */
export function rejectApprovalItem(
  itemId: string,
  options: ApprovalDecisionOptions & { reason?: string } = {}
): { success: boolean; error?: string } {
  const queuePath = options.queuePath ?? DEFAULT_QUEUE_FILE;
  const historyPath = options.historyPath ?? DEFAULT_HISTORY_FILE;
  const now = options.now ?? new Date();
  const actor = options.actor ?? 'user';
  const reason = options.reason ?? 'Rifiutata senza motivo';
  const queue = loadApprovalQueue(queuePath);
  const index = queue.findIndex((item) => item.id === itemId);
  if (index < 0) return { success: false, error: 'Voce non trovata' };
  const item = queue[index];
  if (item.status !== 'PENDING_APPROVAL') {
    return { success: false, error: `Stato non rifiutabile: ${item.status}` };
  }
  const rejected: ApprovalQueueItem = {
    ...item,
    status: 'REJECTED',
    decidedAt: now.toISOString(),
    decidedBy: actor,
    decisionReason: reason,
  };
  queue[index] = rejected;
  const history = loadApprovalHistory(historyPath);
  history.push(audit(rejected, 'REJECTED', actor, now, { reason }));
  if (options.dryRun !== true) {
    saveQueue(queue, queuePath);
    saveHistory(history, historyPath, false);
  }
  return { success: true };
}

export function bulkApproveItems(
  itemIds: readonly string[],
  options: ApprovalDecisionOptions = {}
): { applied: number; newVersion: number; failed: number; errors: string[] } {
  const ids = [...new Set((Array.isArray(itemIds) ? itemIds : []).filter((id): id is string => typeof id === 'string'))];
  let applied = 0;
  let newVersion = 0;
  const errors: string[] = [];
  for (const id of ids) {
    const result = approveApprovalItem(id, options);
    if (result.success) {
      applied += 1;
      newVersion = Math.max(newVersion, result.version);
    } else {
      errors.push(`${id}: ${result.error ?? 'errore'}`);
    }
  }
  return { applied, newVersion, failed: errors.length, errors };
}

export function bulkRejectItems(
  itemIds: readonly string[],
  options: ApprovalDecisionOptions & { reason?: string } = {}
): { rejected: number; failed: number; errors: string[] } {
  const ids = [...new Set((Array.isArray(itemIds) ? itemIds : []).filter((id): id is string => typeof id === 'string'))];
  let rejected = 0;
  const errors: string[] = [];
  for (const id of ids) {
    const result = rejectApprovalItem(id, options);
    if (result.success) rejected += 1;
    else errors.push(`${id}: ${result.error ?? 'errore'}`);
  }
  return { rejected, failed: errors.length, errors };
}

export interface ApprovalStats {
  pending: number;
  approved: number;
  rejected: number;
  applied: number;
  expired: number;
  total: number;
  historyEntries: number;
}

export function computeApprovalStats(options: ApprovalPaths = {}): ApprovalStats {
  const queue = loadApprovalQueue(options.queuePath ?? DEFAULT_QUEUE_FILE);
  const history = loadApprovalHistory(options.historyPath ?? DEFAULT_HISTORY_FILE);
  const stats: ApprovalStats = {
    pending: 0,
    approved: 0,
    rejected: 0,
    applied: 0,
    expired: 0,
    total: queue.length,
    historyEntries: history.length,
  };
  for (const item of queue) {
    if (item.status === 'PENDING_APPROVAL') stats.pending += 1;
    else if (item.status === 'APPROVED') stats.approved += 1;
    else if (item.status === 'REJECTED') stats.rejected += 1;
    else if (item.status === 'APPLIED') stats.applied += 1;
    else if (item.status === 'EXPIRED') stats.expired += 1;
  }
  return stats;
}

/** Voci ancora in attesa, dalla più vecchia alla più recente. */
export function pendingApprovalItems(queuePath: string = DEFAULT_QUEUE_FILE): ApprovalQueueItem[] {
  return loadApprovalQueue(queuePath).filter((item) => item.status === 'PENDING_APPROVAL');
}

/** Testo per la notifica in-app (email/push/telegram usano lo stesso payload). */
export function formatApprovalNotification(item: ApprovalQueueItem): string {
  return (
    `[ML] ${item.parameterKey}: ${String(item.currentValue)} -> ${String(item.proposedValue)} ` +
    `(${item.category}${item.gate ? `, ${item.gate}` : ''}), confidenza ${(item.confidence * 100).toFixed(0)}%, ` +
    `scade ${item.expiresAt}`
  );
}
