import fs from 'node:fs';
import { DEFAULT_SYSTEM_PARAMETERS } from './calculator';
import type { ExcludedSetupRecord, SystemParameters, TradeJournalEntry } from '../types/radar';

/**
 * Forma su disco dello stato condiviso (`shared_radar_state.json`).
 * Una sola implementazione: la usano la pipeline notturna e l'auto-applicazione
 * delle correzioni. Il server ha la propria copia in memoria e scrive lo stesso
 * formato da `saveSharedAppStateToDisk`.
 */

export interface StoredUserState {
  journalEntries?: TradeJournalEntry[];
  excludedRecords?: ExcludedSetupRecord[];
  parameters?: SystemParameters;
  [key: string]: unknown;
}

export interface DiskStore {
  version: number;
  users: Record<string, StoredUserState>;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function readStore(filePath: string): DiskStore {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!isRecord(parsed)) return { version: 1, users: {} };
    const version = typeof parsed.version === 'number' ? parsed.version : 1;
    if (isRecord(parsed.users)) {
      const users: Record<string, StoredUserState> = {};
      for (const [userId, value] of Object.entries(parsed.users)) {
        if (isRecord(value)) users[userId] = value as StoredUserState;
      }
      return { version, users };
    }
    // Forma storica senza `users`: lo stato radice appartiene a `legacy`.
    return { version, users: { legacy: parsed as StoredUserState } };
  } catch {
    return { version: 1, users: {} };
  }
}

export function writeStore(filePath: string, store: DiskStore): void {
  const temporaryPath = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(temporaryPath, JSON.stringify({ version: store.version, users: store.users }, null, 2), 'utf8');
  fs.renameSync(temporaryPath, filePath);
}

export function parametersOf(userId: string, state: StoredUserState | undefined): SystemParameters {
  const raw = state?.parameters;
  if (raw && typeof raw === 'object') return raw;
  return { ...DEFAULT_SYSTEM_PARAMETERS, lastUpdated: new Date().toISOString() };
}
