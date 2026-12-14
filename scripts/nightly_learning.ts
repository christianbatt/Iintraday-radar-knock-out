import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { getApps as getFirebaseAdminApps, initializeApp as initializeFirebaseAdminApp } from 'firebase-admin/app';
import { getFirestore as getFirebaseAdminFirestore } from 'firebase-admin/firestore';
import type { Firestore } from 'firebase-admin/firestore';
import { ExcludedSetupRecord, TradeJournalEntry } from '../src/types/radar';
import { LearningResult, validateLearningPattern } from '../src/utils/learningValidator';
import { updateAIMemory } from '../src/utils/memoryUpdater';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const SHARED_STATE_FILE = path.join(SCRIPT_DIR, '..', 'shared_radar_state.json');
const AI_MEMORY_FILE = path.join(SCRIPT_DIR, '..', 'ai_specialization_memory.json');

interface SharedState {
  journalEntries?: TradeJournalEntry[];
  excludedRecords?: ExcludedSetupRecord[];
}

export interface PatternGroup {
  trades: TradeJournalEntry[];
  excluded: ExcludedSetupRecord[];
  topic: string;
  market: 'EU' | 'US' | 'GLOBAL';
  contextKey: string;
}

export interface ContextSharedCheck {
  contextKey: string;
  topics: number;
  excluded: number;
  /** Quante versioni DIVERSE dell'insieme di controfattuali esistono per questa chiave. */
  uniqueSets: number;
  identical: boolean;
  diffs: string[];
}

export interface CounterfactualSharedCheck {
  /** true = ogni chiave di contesto usa lo stesso insieme di controfattuali per tutti i suoi topic. */
  shared: boolean;
  groups: number;
  contexts: ContextSharedCheck[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function loadSharedStateFromDisk(filePath: string): SharedState {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!isRecord(parsed)) return { journalEntries: [], excludedRecords: [] };

    const state = { journalEntries: [] as TradeJournalEntry[], excludedRecords: [] as ExcludedSetupRecord[] };
    const userStates = isRecord(parsed.users)
      ? Object.entries(parsed.users)
      : [['legacy', parsed] as [string, unknown]];

    for (const [userId, value] of userStates) {
      if (!isRecord(value)) continue;
      if (Array.isArray(value.journalEntries)) {
        state.journalEntries.push(...(value.journalEntries as TradeJournalEntry[]).map((trade) => ({
          ...trade,
          id: `${userId}:${trade.id}`,
        })));
      }
      if (Array.isArray(value.excludedRecords)) {
        state.excludedRecords.push(...(value.excludedRecords as ExcludedSetupRecord[]).map((record) => ({
          ...record,
          id: `${userId}:${record.id}`,
        })));
      }
    }
    return state;
  } catch {
    return { journalEntries: [], excludedRecords: [] };
  }
}

/**
 * Apre il database Firestore con l'SDK admin, oppure `null` se il progetto non
 * e' configurato. Usata in lettura e in scrittura: una sola inizializzazione.
 */
function openAdminFirestore(): Firestore | null {
  const projectId =
    process.env.FIREBASE_PROJECT_ID ||
    process.env.GOOGLE_CLOUD_PROJECT ||
    process.env.GCLOUD_PROJECT ||
    process.env.VITE_FIREBASE_PROJECT_ID;
  if (!projectId) return null;
  try {
    const adminApp = getFirebaseAdminApps().find((candidate) => candidate.options.projectId === projectId) ||
      initializeFirebaseAdminApp({ projectId }, 'nightly-learning');
    const databaseId = process.env.FIRESTORE_DATABASE_ID || '(default)';
    return getFirebaseAdminFirestore(adminApp, databaseId);
  } catch (error) {
    console.warn('[Nightly Learning] Firestore non inizializzabile:', error);
    return null;
  }
}

async function loadSharedStateFromFirestore(): Promise<SharedState> {
  const database = openAdminFirestore();
  if (!database) return { journalEntries: [], excludedRecords: [] };

  try {
    const [tradesSnapshot, excludedSnapshot] = await Promise.all([
      database.collectionGroup('trades').get(),
      database.collectionGroup('excludedSetups').get(),
    ]);

    const journalEntries = tradesSnapshot.docs.map((document) => {
      const userId = document.ref.parent.parent?.id || 'unknown-user';
      return { ...document.data(), id: `${userId}:${document.id}` } as TradeJournalEntry;
    });
    const excludedRecords = excludedSnapshot.docs.map((document) => {
      const userId = document.ref.parent.parent?.id || 'unknown-user';
      return { ...document.data(), id: `${userId}:${document.id}` } as ExcludedSetupRecord;
    });
    return { journalEntries, excludedRecords };
  } catch (error) {
    console.warn('[Nightly Learning] Firestore non disponibile; uso stato locale:', error);
    return { journalEntries: [], excludedRecords: [] };
  }
}

export async function loadSharedState(filePath = SHARED_STATE_FILE): Promise<SharedState> {
  const localState = loadSharedStateFromDisk(filePath);
  const firestoreState = await loadSharedStateFromFirestore();
  const journalById = new Map<string, TradeJournalEntry>();
  const excludedById = new Map<string, ExcludedSetupRecord>();
  localState.journalEntries?.forEach((trade) => journalById.set(trade.id, trade));
  firestoreState.journalEntries?.forEach((trade) => journalById.set(trade.id, trade));
  localState.excludedRecords?.forEach((record) => excludedById.set(record.id, record));
  firestoreState.excludedRecords?.forEach((record) => excludedById.set(record.id, record));
  return {
    journalEntries: Array.from(journalById.values()),
    excludedRecords: Array.from(excludedById.values()),
  };
}

interface DiskStore {
  version: number;
  users: Record<string, Record<string, unknown>>;
}

/** `userId:recordId` -> parti separate. Un id senza prefisso e' `legacy`. */
function splitPrefixedId(prefixed: string): { userId: string; recordId: string } {
  const index = prefixed.indexOf(':');
  if (index <= 0) return { userId: 'legacy', recordId: prefixed };
  return { userId: prefixed.slice(0, index), recordId: prefixed.slice(index + 1) };
}

function readDiskStore(filePath: string): DiskStore {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!isRecord(parsed)) return { version: 1, users: {} };
    const version = typeof parsed.version === 'number' ? parsed.version : 1;
    if (isRecord(parsed.users)) {
      const users: Record<string, Record<string, unknown>> = {};
      for (const [userId, value] of Object.entries(parsed.users)) {
        if (isRecord(value)) users[userId] = { ...value };
      }
      return { version, users };
    }
    // Forma storica senza `users`: lo stato radice appartiene a `legacy`.
    return { version, users: { legacy: { ...parsed } } };
  } catch {
    return { version: 1, users: {} };
  }
}

/**
 * Scrive i soli record risolti, in merge per id: lo stato locale non perde
 * campi scritti dal client e non crea duplicati se il job gira due volte.
 * Se Firestore e' configurato aggiorna anche `users/{uid}/excludedSetups/{sha256(id)}`,
 * la stessa chiave usata da POST /api/sync/state (server.ts).
 */
export async function saveSharedState(
  records: ExcludedSetupRecord[],
  filePath = SHARED_STATE_FILE
): Promise<{ disk: number; firestore: number; firestoreError: string | null }> {
  const store = readDiskStore(filePath);
  let disk = 0;

  for (const record of records) {
    const { userId, recordId } = splitPrefixedId(record.id);
    const userState = store.users[userId] ? { ...store.users[userId] } : {};
    const existing = Array.isArray(userState.excludedRecords)
      ? (userState.excludedRecords as ExcludedSetupRecord[])
      : [];
    const byId = new Map<string, ExcludedSetupRecord>();
    for (const item of existing) {
      const itemId = typeof item?.id === 'string' ? splitPrefixedId(item.id).recordId : '';
      if (itemId) byId.set(itemId, item);
    }
    byId.set(recordId, { ...record, id: recordId });
    userState.excludedRecords = Array.from(byId.values());
    store.users[userId] = userState;
    disk++;
  }

  if (disk > 0) {
    const temporaryPath = `${filePath}.tmp-${process.pid}`;
    fs.writeFileSync(temporaryPath, JSON.stringify({ version: store.version, users: store.users }, null, 2), 'utf8');
    fs.renameSync(temporaryPath, filePath);
  }

  let firestore = 0;
  let firestoreError: string | null = null;
  const database = openAdminFirestore();
  if (database && records.length > 0) {
    try {
      const batch = database.batch();
      for (const record of records) {
        const { userId, recordId } = splitPrefixedId(record.id);
        const documentId = createHash('sha256').update(recordId).digest('hex');
        const reference = database.collection('users').doc(userId).collection('excludedSetups').doc(documentId);
        batch.set(reference, { ...record, id: recordId }, { merge: true });
        firestore++;
      }
      await batch.commit();
    } catch (error) {
      firestore = 0;
      firestoreError = error instanceof Error ? error.message : String(error);
      console.warn('[Nightly Learning] Scrittura Firestore fallita:', firestoreError);
    }
  }

  return { disk, firestore, firestoreError };
}

function sessionWindow(timestamp: string, market: 'EU' | 'US' | 'GLOBAL'): string {
  const parsed = new Date(timestamp);
  if (!Number.isFinite(parsed.getTime())) return 'UNKNOWN_TIME';
  const timeZone = market === 'US' ? 'America/New_York' : 'Europe/Rome';
  const hourPart = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(parsed).find((part) => part.type === 'hour')?.value;
  const hour = Number(hourPart);
  return Number.isFinite(hour) && hour < 12 ? 'MORNING' : 'AFTERNOON';
}

function marketForTrade(trade: TradeJournalEntry): 'EU' | 'US' | 'GLOBAL' {
  return trade.market || trade.session || 'GLOBAL';
}

function contextKey(market: string, direction: string, window: string): string {
  return `${market}_${direction}_${window}`;
}

function deriveTopic(trade: TradeJournalEntry): { topic: string; market: 'EU' | 'US' | 'GLOBAL'; contextKey: string } {
  const market = marketForTrade(trade);
  const window = sessionWindow(trade.timestamp, market);
  const strategy = trade.strategy.toUpperCase().replace(/[^A-Z0-9]+/g, '_');
  return {
    topic: `${strategy}_${trade.direction}_${window}_${market}`,
    market,
    contextKey: contextKey(market, trade.direction, window),
  };
}

export function groupByTopic(
  trades: TradeJournalEntry[],
  excluded: ExcludedSetupRecord[]
): Map<string, PatternGroup> {
  const groups = new Map<string, PatternGroup>();
  const excludedByContext = new Map<string, ExcludedSetupRecord[]>();

  for (const record of excluded) {
    if (
      record.outcomeStatus === 'MONITORING' ||
      record.outcomeStatus === 'INSUFFICIENT_DATA' ||
      typeof record.theoreticalRMultiple !== 'number' ||
      !Number.isFinite(record.theoreticalRMultiple)
    ) continue;

    const market = record.market || 'GLOBAL';
    const window = sessionWindow(record.timestamp, market);
    const key = contextKey(market, record.direction, window);
    const records = excludedByContext.get(key) || [];
    records.push(record);
    excludedByContext.set(key, records);
  }

  for (const trade of trades) {
    if (trade.status === 'OPEN') continue;
    const derived = deriveTopic(trade);
    const group = groups.get(derived.topic) || {
      trades: [],
      excluded: [],
      topic: derived.topic,
      market: derived.market,
      contextKey: derived.contextKey,
    };
    group.trades.push(trade);
    groups.set(derived.topic, group);
  }

  for (const [topic, group] of groups) {
    group.excluded = excludedByContext.get(group.contextKey) || [];
    groups.set(topic, group);
  }

  return groups;
}

/** Firma stabile di un controfattuale: id, esito, R teorico, R controfattuale, gate. */
function excludedSignature(record: ExcludedSetupRecord): string {
  return [
    record.id,
    record.outcomeStatus,
    typeof record.theoreticalRMultiple === 'number' ? record.theoreticalRMultiple : 'null',
    typeof record.counterfactualR === 'number' ? record.counterfactualR : 'null',
    record.blockedGate ?? 'null',
  ].join('|');
}

function setSignature(records: ExcludedSetupRecord[]): string {
  // Ordine irrilevante: conta l'insieme, non la sequenza.
  return records.map(excludedSignature).sort().join('\n');
}

/**
 * Verifica l'assunzione `counterfactualShared`.
 *
 * `groupByTopic` assegna a ogni topic l'insieme di controfattuali della propria
 * chiave (mercato + direzione + finestra). L'assunzione e' vera solo se, per
 * ogni chiave, tutti i topic vedono lo STESSO insieme: stessi id, stesso esito,
 * stesso R e stesso gate. La funzione non ha effetti collaterali.
 */
export function checkCounterfactualShared(groups: PatternGroup[]): CounterfactualSharedCheck {
  const byContext = new Map<string, PatternGroup[]>();
  for (const group of groups) {
    const list = byContext.get(group.contextKey) ?? [];
    list.push(group);
    byContext.set(group.contextKey, list);
  }

  const contexts: ContextSharedCheck[] = [];
  for (const [contextKey, contextGroups] of byContext) {
    const signatures = new Map<string, string[]>([]);
    for (const group of contextGroups) {
      const signature = setSignature(group.excluded);
      const topics = signatures.get(signature) ?? [];
      topics.push(group.topic);
      signatures.set(signature, topics);
    }

    const uniqueSets = signatures.size;
    const diffs: string[] = [];
    if (uniqueSets > 1) {
      const variants = Array.from(signatures.entries());
      const [baseSignature, baseTopics] = variants[0];
      const baseIds = signatureIds(baseSignature);
      for (let index = 1; index < variants.length; index++) {
        const [otherSignature, otherTopics] = variants[index];
        const otherIds = signatureIds(otherSignature);
        const missing = baseIds.filter((id) => !otherIds.includes(id));
        const extra = otherIds.filter((id) => !baseIds.includes(id));
        diffs.push(
          `${baseTopics.join(',')} vs ${otherTopics.join(',')}: mancanti=[${missing.join(',')}] in piu=[${extra.join(',')}]`
        );
      }
    }

    contexts.push({
      contextKey,
      topics: contextGroups.length,
      excluded: contextGroups[0]?.excluded.length ?? 0,
      uniqueSets,
      identical: uniqueSets <= 1,
      diffs,
    });
  }

  return {
    shared: contexts.every((context) => context.identical),
    groups: groups.length,
    contexts: contexts.sort((left, right) => left.contextKey.localeCompare(right.contextKey)),
  };
}

function signatureIds(signature: string): string[] {
  if (signature.length === 0) return [];
  return signature.split('\n').map((line) => line.split('|')[0]);
}

export function benjaminiHochberg(pValues: number[]): number[] {
  const adjusted = new Array<number>(pValues.length).fill(1);
  const ordered = pValues
    .map((pValue, index) => ({ pValue: Math.min(1, Math.max(0, pValue)), index }))
    .sort((left, right) => left.pValue - right.pValue);

  let runningMinimum = 1;
  for (let index = ordered.length - 1; index >= 0; index--) {
    const rank = index + 1;
    runningMinimum = Math.min(runningMinimum, (ordered[index].pValue * ordered.length) / rank);
    adjusted[ordered[index].index] = Math.min(1, runningMinimum);
  }
  return adjusted;
}

export interface NightlyLearningOptions {
  /** Stato da leggere; default `shared_radar_state.json` del processo. */
  statePath?: string;
  /** Memoria da scrivere; default `ai_specialization_memory.json`. */
  memoryPath?: string;
}

export async function runNightlyLearning(
  dryRun = false,
  options: NightlyLearningOptions = {}
): Promise<LearningResult[]> {
  console.log('[Nightly Learning] Avvio...');
  const state = await loadSharedState(options.statePath);
  const completedTrades = (state.journalEntries || []).filter((trade) =>
    trade.status !== 'OPEN' &&
    (trade.outcome === 'WIN' || trade.outcome === 'LOSS' || trade.outcome === 'BREAKEVEN' || trade.outcome === 'EXPIRED')
  );
  const resolvedExcluded = (state.excludedRecords || []).filter((record) =>
    record.outcomeStatus !== 'MONITORING' && record.outcomeStatus !== 'INSUFFICIENT_DATA'
  );
  console.log(
    `[Nightly Learning] Trade completati: ${completedTrades.length}, esclusi controfattuali risolti: ${resolvedExcluded.length}`
  );

  const candidates: LearningResult[] = [];
  const groups = Array.from(groupByTopic(completedTrades, resolvedExcluded).values());
  // Validazione (Fase 2.3): il flag non e' piu' hardcoded. Se qualche chiave di
  // contesto non condivide lo stesso insieme, il flag resta false e si vede nei log.
  const sharedCheck = checkCounterfactualShared(groups);
  const counterfactualShared = sharedCheck.shared;
  if (!counterfactualShared) {
    const broken = sharedCheck.contexts.filter((context) => !context.identical).map((context) => context.contextKey);
    console.warn(
      `[Nightly Learning] Controfattuali NON condivisi per ${broken.length} chiavi: ${broken.join(', ')}`
    );
  } else {
    console.log(
      `[Nightly Learning] Controfattuali condivisi su ${sharedCheck.contexts.length} chiavi di contesto (${groups.length} topic).`
    );
  }
  for (const group of groups) {
    // T = numero di ipotesi testate stanotte: campo informativo, non entra nei filtri.
    const result = validateLearningPattern(group.trades, group.excluded, group.topic, group.market, {
      counterfactualShared,
      dsrTrials: groups.length,
    });
    if (result) candidates.push(result);
  }

  const adjustedPValues = benjaminiHochberg(candidates.map((result) => result.stats.pValue));
  const validated = candidates
    .map((result, index) => ({
      ...result,
      confidence: 1 - adjustedPValues[index],
      stats: { ...result.stats, adjustedPValue: adjustedPValues[index] },
    }))
    .filter((result) =>
      result.stats.adjustedPValue < 0.05 &&
      result.stats.avgR > 0 &&
      result.stats.profitFactor > 1
    );

  console.log(`[Nightly Learning] Pattern validati dopo FDR: ${validated.length}/${candidates.length}`);
  if (!dryRun && validated.length > 0) {
    updateAIMemory(validated, options.memoryPath ?? AI_MEMORY_FILE);
    console.log('[Nightly Learning] Memoria aggiornata con pattern supportati da trade reali');
  } else if (dryRun) {
    console.log('[Nightly Learning] Dry-run: nessuna scrittura eseguita');
  }
  return validated;
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedPath === fileURLToPath(import.meta.url)) {
  runNightlyLearning(process.argv.includes('--dry-run'))
    .then((results) => {
      console.log('[Nightly Learning] Completato:', results.length, 'pattern validati');
    })
    .catch((error: unknown) => {
      console.error('[Nightly Learning] Errore:', error);
      process.exitCode = 1;
    });
}
