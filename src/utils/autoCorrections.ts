import fs from 'node:fs';
import path from 'node:path';
import type { ExclusionCategory, ExcludedSetupsAutoAnalysis } from '../types/radar';
import {
  applyParameterCorrections,
  type CorrectionSource,
  type ParameterCorrectionInput,
} from './paramCorrections';
import { buildCorrectionsFromAnalysis } from './excludedAnalysis';
import { parametersOf, readStore, writeStore } from './sharedStateStore';

/**
 * Auto-applicazione delle correzioni urgenti (Fase 2.2).
 *
 * Tre passi separati, ognuno ispezionabile:
 *   1. `persistPendingCorrections` scrive le proposte in coda su file (mai
 *      sovrascrive: aggiunge, e salta quelle gia' in attesa identiche);
 *   2. `applyPendingCorrections` prende le voci PENDING e le applica in modo
 *      atomico per utente con `applyParameterCorrections`;
 *   3. ogni voce riceve lo stato finale (APPLIED / REJECTED / FAILED) con
 *      versione o errore, e i fallimenti emettono un alert strutturato.
 *
 * Il file e' append-only: le voci non vengono mai cancellate, cambia solo lo
 * stato. Una seconda esecuzione senza voci PENDING applica 0 correzioni.
 */

export type AutoCorrectionStatus = 'PENDING' | 'APPLIED' | 'REJECTED' | 'FAILED';

export interface AutoCorrectionEntry {
  id: string;
  createdAt: string;
  userId: string;
  parameterKey: string;
  proposedValue: number | boolean | string;
  reason: string;
  category: ExclusionCategory;
  gate?: string;
  source: CorrectionSource;
  status: AutoCorrectionStatus;
  appliedAt?: string;
  version?: number;
  error?: string;
}

export interface AutoCorrectionsFile {
  version: number;
  entries: AutoCorrectionEntry[];
}

export const DEFAULT_PENDING_FILE = path.join(process.cwd(), 'pending_auto_corrections.json');

export interface ApplyOutcome {
  applied: number;
  rejected: number;
  version: number;
  errors?: string[];
}

export type CorrectionsApplier = (
  userId: string,
  corrections: ParameterCorrectionInput[]
) => Promise<ApplyOutcome> | ApplyOutcome;

export interface PersistOptions {
  userId?: string;
  filePath?: string;
  now?: Date;
  /** `true` = calcola e riporta senza scrivere il file. */
  dryRun?: boolean;
}

export interface PersistResult {
  persisted: number;
  skipped: number;
  entries: AutoCorrectionEntry[];
}

export interface ApplyOptions {
  filePath?: string;
  statePath?: string;
  userId?: string;
  dryRun?: boolean;
  /** Scrittura dei parametri; senza, si usa lo stato su disco. */
  apply?: CorrectionsApplier;
}

export interface ApplyPendingResult {
  applied: number;
  rejected: number;
  failed: number;
  newVersion: number;
  entries: AutoCorrectionEntry[];
}

function readAutoCorrectionsFile(filePath: string): AutoCorrectionsFile {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      const entries = Array.isArray(record.entries)
        ? (record.entries as AutoCorrectionEntry[]).filter((entry) => entry && typeof entry.id === 'string')
        : [];
      return { version: typeof record.version === 'number' ? record.version : 1, entries };
    }
  } catch {
    // file assente o corrotto: si riparte da una coda vuota
  }
  return { version: 1, entries: [] };
}

function writeAutoCorrectionsFile(filePath: string, file: AutoCorrectionsFile): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(temporaryPath, JSON.stringify(file, null, 2), 'utf8');
  fs.renameSync(temporaryPath, filePath);
}

/** Chiave logica di una correzione: serve a non mettere in coda due volte la stessa proposta. */
function correctionKey(userId: string, parameterKey: string, proposedValue: number | boolean | string): string {
  return `${userId}|${parameterKey}|${String(proposedValue)}`;
}

export function loadPendingCorrections(filePath = DEFAULT_PENDING_FILE): AutoCorrectionEntry[] {
  return readAutoCorrectionsFile(filePath).entries;
}

/** Alert strutturato: una riga JSON su stderr, pronta per un servizio di notifica. */
export function alertAutoCorrectionsFailed(payload: Record<string, unknown>): void {
  console.error(
    JSON.stringify({
      alert: 'AUTO_CORRECTIONS_FAILED',
      at: new Date().toISOString(),
      ...payload,
    })
  );
}

/**
 * Aggiunge alla coda le correzioni proposte dall'analisi degli esclusi.
 * Salta quelle gia' PENDING con lo stesso parametro e lo stesso valore.
 */
export async function persistPendingCorrections(
  analysis: ExcludedSetupsAutoAnalysis,
  options: PersistOptions = {}
): Promise<PersistResult> {
  const filePath = options.filePath ?? DEFAULT_PENDING_FILE;
  const userId = options.userId ?? 'legacy';
  const now = options.now ?? new Date();
  const createdAt = now.toISOString();
  const corrections = buildCorrectionsFromAnalysis(analysis);
  const file = readAutoCorrectionsFile(filePath);

  const pendingKeys = new Set(
    file.entries
      .filter((entry) => entry.status === 'PENDING')
      .map((entry) => correctionKey(entry.userId, entry.parameterKey, entry.proposedValue))
  );

  const added: AutoCorrectionEntry[] = [];
  let skipped = 0;
  for (const correction of corrections) {
    const key = correctionKey(userId, String(correction.parameterKey), correction.proposedValue);
    if (pendingKeys.has(key)) {
      skipped++;
      continue;
    }
    pendingKeys.add(key);
    added.push({
      id: `${key}#${createdAt}`,
      createdAt,
      userId,
      parameterKey: String(correction.parameterKey),
      proposedValue: correction.proposedValue,
      reason: correction.reason,
      category: correction.category,
      ...(correction.gate ? { gate: correction.gate } : {}),
      source: correction.source,
      status: 'PENDING',
    });
  }

  if (added.length > 0 && options.dryRun !== true) {
    file.entries = [...file.entries, ...added];
    writeAutoCorrectionsFile(filePath, file);
  }

  return { persisted: added.length, skipped, entries: added };
}

/** Applicazione su disco: legge i parametri, applica, riscrive solo se tutto e' valido. */
function createDiskApplier(statePath: string): CorrectionsApplier {
  return (userId, corrections) => {
    const store = readStore(statePath);
    const current = parametersOf(userId, store.users[userId]);
    const result = applyParameterCorrections(current, corrections, { appliedBy: 'cron', now: new Date() });
    if (result.rejected.length > 0) {
      return {
        applied: 0,
        rejected: result.rejected.length,
        version: current.version,
        errors: result.rejected.map((item) => `${item.parameterKey}: ${item.reason}`),
      };
    }
    const userState = store.users[userId] ?? {};
    userState.parameters = result.parameters;
    store.users[userId] = userState;
    writeStore(statePath, store);
    return { applied: result.applied.length, rejected: 0, version: result.parameters.version };
  };
}

/** Applica le voci PENDING, una volta sola per utente e in modo atomico. */
export async function applyPendingCorrections(options: ApplyOptions = {}): Promise<ApplyPendingResult> {
  const filePath = options.filePath ?? DEFAULT_PENDING_FILE;
  const statePath = options.statePath ? path.resolve(options.statePath) : null;
  const file = readAutoCorrectionsFile(filePath);
  const result: ApplyPendingResult = { applied: 0, rejected: 0, failed: 0, newVersion: 0, entries: file.entries };

  const pending = file.entries.filter(
    (entry) => entry.status === 'PENDING' && (!options.userId || entry.userId === options.userId)
  );
  if (pending.length === 0) return result;

  if (options.dryRun === true) {
    // Nessuna scrittura: si riporta solo quante voci sarebbero applicate.
    result.applied = 0;
    result.rejected = 0;
    return result;
  }

  const byUser = new Map<string, AutoCorrectionEntry[]>();
  for (const entry of pending) {
    const list = byUser.get(entry.userId) ?? [];
    list.push(entry);
    byUser.set(entry.userId, list);
  }

  const applier: CorrectionsApplier = options.apply ?? (statePath ? createDiskApplier(statePath) : () => {
    throw new Error('Nessun percorso di stato: passare `apply` oppure `statePath`');
  });

  for (const [userId, entries] of byUser) {
    const corrections: ParameterCorrectionInput[] = entries.map((entry) => ({
      parameterKey: entry.parameterKey as ParameterCorrectionInput['parameterKey'],
      proposedValue: entry.proposedValue,
      reason: entry.reason,
      category: entry.category,
      ...(entry.gate ? { gate: entry.gate } : {}),
      source: entry.source,
    }));

    try {
      const outcome = await applier(userId, corrections);
      const stamp = new Date().toISOString();
      if (outcome.rejected > 0 || outcome.applied === 0) {
        const reason = outcome.errors?.join('; ') ?? 'applicazione rifiutata';
        for (const entry of entries) {
          entry.status = 'REJECTED';
          entry.appliedAt = stamp;
          entry.version = outcome.version;
          entry.error = reason;
        }
        result.rejected += outcome.rejected || entries.length;
        alertAutoCorrectionsFailed({ userId, stage: 'apply', corrected: 0, rejected: outcome.rejected, errors: outcome.errors ?? [reason] });
        continue;
      }
      for (const entry of entries) {
        entry.status = 'APPLIED';
        entry.appliedAt = stamp;
        entry.version = outcome.version;
        delete entry.error;
      }
      result.applied += outcome.applied;
      result.newVersion = Math.max(result.newVersion, outcome.version);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      for (const entry of entries) {
        entry.status = 'FAILED';
        entry.appliedAt = new Date().toISOString();
        entry.error = message;
      }
      result.failed += entries.length;
      alertAutoCorrectionsFailed({ userId, stage: 'apply', failed: entries.length, error: message });
    }
  }

  writeAutoCorrectionsFile(filePath, file);
  result.entries = file.entries;
  return result;
}
