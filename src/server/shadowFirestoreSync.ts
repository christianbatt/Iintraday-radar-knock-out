/**
 * Persistenza cloud su Firebase Firestore per Shadow V1-live, Near-Miss V1 e Shadow V2.
 *
 * Architettura a doppia tenuta (locale + Firestore):
 * - Su avvio server (`hydrateAllShadowStateFromFirestore`), fonde lo stato salvato in
 *   Firestore `_system/shadow_*` con gli eventuali file su disco (`artifacts/...`),
 *   senza mai regredire stati terminali o perdere operazioni storiche oltre la finestra
 *   600 barre di Yahoo Finance.
 * - Ogni mutazione incrementale su V1-live (`signals.jsonl`), Near-Miss (`near_miss.jsonl`),
 *   diagnostica/marks V1 e V2 (`signals.jsonl` + `summary.json`) sincronizza su Firestore
 *   solo i documenti nuovi o modificati (diff cache in RAM, batch <= 400).
 * - Isolamento completo: nessuna eccezione viene propagata; in assenza di adapter
 *   (es. nei test unitari o se Firebase non e' configurato) tutte le operazioni sono no-op.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Firestore } from 'firebase-admin/firestore';
import type { ShadowV1LiveBar } from '../knowledge/shadowV1Live';
import { summarizeShadowV2, type ShadowV2Record, type ShadowV2Summary } from '../knowledge/shadowV2';
import { activeShadowV2Variant } from '../knowledge/shadowV2Experiment';
import type { ShadowV1LiveMarksPayload } from './shadowV1LiveMarks';
import {
  loadNearMissRecordsWithStats,
  SHADOW_V1_NEAR_MISS_MAX_RECORDS,
  SHADOW_V1_NEAR_MISS_PATH,
  SHADOW_V1_NEAR_MISS_SUMMARY_PATH,
  summarizeNearMissRecords,
  type ShadowV1NearMissRecord,
  type ShadowV1NearMissSummary,
} from './shadowV1LiveNearMiss';
import {
  loadRejectedRecordsWithStats,
  SHADOW_V1_REJECTED_MAX_RECORDS,
  SHADOW_V1_REJECTED_PATH,
  type ShadowV1RejectedRecord,
} from './shadowV1LiveRejected';
import {
  archiveClosedMonths,
  listArchivePaths,
  mergeRecordFiles,
  monthKeyUtc,
} from './shadowV1LiveRetention';
import type { ShadowV1LiveScanDiagnostics } from './shadowV1LiveScanner';
import {
  isValidPersistedRecord,
  loadRecords,
  SHADOW_V1_LIVE_SIGNALS_PATH,
  shadowV1LiveTmpPath,
  writeRecordsAtomic,
  type PersistedShadowV1LiveRecord,
} from './shadowV1LiveStore';
import {
  flushShadowV1LiveBarsToDisk,
  recordBarsForShadowV1Live,
  runInShadowV1LiveStoreQueue,
  saveShadowV1LiveBarsToDisk,
} from './shadowV1LiveCollector';
import {
  isValidForwardRecordShape,
  mergeForwardRecordsMonotone,
  writeJsonlAtomic,
} from './shadowV1LiveRecords';
import { loadShadowV2RecordsWithStats } from './shadowV2Collector';

export const SHADOW_V1_SIGNALS_COLLECTION = '_system/shadow_v1_live/signals';
export const SHADOW_V1_NEAR_MISS_COLLECTION = '_system/shadow_v1_live/near_miss';
export const SHADOW_V1_REJECTED_COLLECTION = '_system/shadow_v1_live/rejected';
export const SHADOW_V1_DIAGNOSTICS_DOC = '_system/shadow_v1_live/meta/scan_diagnostics';
export const SHADOW_V1_NEAR_MISS_SUMMARY_DOC = '_system/shadow_v1_live/meta/near_miss_summary';
export const SHADOW_V1_LIVE_MARKS_DOC = '_system/shadow_v1_live/meta/live_marks';
export const SHADOW_V1_ACTIVE_BARS_DOC = '_system/shadow_v1_live/meta/active_bars';
/** Archivio durevole delle barre 5m: un documento per ticker/mercato. */
export const SHADOW_V1_LIVE_BARS_COLLECTION = '_system/shadow_v1_live/bars';
/**
 * Barre tenute per documento: la stessa finestra dell'archivio in RAM, non le
 * 250 di `active_bars` (quelle servono solo ai ticker con posizioni aperte).
 */
export const SHADOW_V1_LIVE_BARS_DOC_MAX = 600;
export const SHADOW_V2_SIGNALS_COLLECTION = '_system/shadow_v2/signals';
export const SHADOW_V2_SUMMARY_DOC = '_system/shadow_v2/meta/summary';

const FIRESTORE_SYNC_TIMEOUT_MS = 5_000;
const FIRESTORE_BATCH_MAX = 400;
const ACTIVE_BARS_MAX_PER_TICKER = 250;
// Esteso da 80 (~1 seduta) a 250 barre 5m per ticker (~2,5-3 sedute complete) cosi'
// eventuali segnali multi-sessione o buchi di avvio mantengono contesto sufficiente in Firestore.

export interface ActiveBarsCacheEntry {
  ticker: string;
  market: 'EU' | 'US';
  bars: ShadowV1LiveBar[];
  updatedAt: number;
}

export interface ShadowFirestoreAdapter {
  getDoc(docPath: string): Promise<Record<string, unknown> | null>;
  setDoc(docPath: string, data: Record<string, unknown>): Promise<void>;
  listDocs(collectionPath: string): Promise<Array<{ id: string; data: Record<string, unknown> }>>;
  listRecentDocs?(
    collectionPath: string,
    orderByField: string,
    limit: number
  ): Promise<Array<{ id: string; data: Record<string, unknown> }>>;
  batchSetDocs(items: Array<{ path: string; data: Record<string, unknown> }>): Promise<void>;
  /**
   * Transazione di lettura-modifica-scrittura su documenti.
   *
   * ADDITIVO: serve ai contatori che devono essere atomici fra istanze (budget
   * LLM condiviso). Un adapter senza questo metodo resta valido per la
   * sincronizzazione shadow: chi ne ha bisogno tratta l'assenza come "store non
   * disponibile" e degrada, non lancia.
   */
  runTransaction?<T>(
    fn: (tx: {
      get(docPath: string): Promise<Record<string, unknown> | null>;
      set(docPath: string, data: Record<string, unknown>): void;
    }) => Promise<T>
  ): Promise<T>;
}

let activeAdapter: ShadowFirestoreAdapter | null = null;
const syncedHashByPath = new Map<string, string>();
let pendingSyncChain: Promise<void> = Promise.resolve();

export function shadowDocIdForKey(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex');
}

export function sanitizeForFirestore<T>(value: T): T {
  if (value === null || value === undefined) return value;
  // ADDITIVO (log AI su Firestore): i valori con `toMillis` (Timestamp di
  // firebase-admin) restano istanze native, altrimenti verrebbero serializzati
  // come mappe e la TTL policy non funzionerebbe.
  if (typeof value === 'object' && typeof (value as { toMillis?: unknown }).toMillis === 'function') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeForFirestore(item)) as unknown as T;
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) {
        out[k] = sanitizeForFirestore(v);
      }
    }
    return out as T;
  }
  return value;
}

export function createAdminFirestoreAdapter(firestore: Firestore): ShadowFirestoreAdapter {
  return {
    async getDoc(docPath: string) {
      const snap = await firestore.doc(docPath).get();
      if (!snap.exists) return null;
      return (snap.data() as Record<string, unknown>) ?? null;
    },
    async setDoc(docPath: string, data: Record<string, unknown>) {
      await firestore.doc(docPath).set(sanitizeForFirestore(data), { merge: true });
    },
    async runTransaction<T>(
      fn: (tx: {
        get(docPath: string): Promise<Record<string, unknown> | null>;
        set(docPath: string, data: Record<string, unknown>): void;
      }) => Promise<T>
    ): Promise<T> {
      return firestore.runTransaction(async (tx) =>
        fn({
          async get(docPath: string) {
            const snap = await tx.get(firestore.doc(docPath));
            if (!snap.exists) return null;
            return (snap.data() as Record<string, unknown>) ?? null;
          },
          set(docPath: string, data: Record<string, unknown>) {
            tx.set(firestore.doc(docPath), sanitizeForFirestore(data), { merge: true });
          },
        })
      );
    },
    async listDocs(collectionPath: string) {
      const snap = await firestore.collection(collectionPath).get();
      return snap.docs.map((d) => ({
        id: d.id,
        data: (d.data() as Record<string, unknown>) ?? {},
      }));
    },
    async listRecentDocs(collectionPath: string, orderByField: string, limit: number) {
      const safeLimit = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 50;
      const snap = await firestore
        .collection(collectionPath)
        .orderBy(orderByField, 'desc')
        .limit(safeLimit)
        .get();
      return snap.docs.map((d) => ({
        id: d.id,
        data: (d.data() as Record<string, unknown>) ?? {},
      }));
    },
    async batchSetDocs(items: Array<{ path: string; data: Record<string, unknown> }>) {
      for (let i = 0; i < items.length; i += FIRESTORE_BATCH_MAX) {
        const chunk = items.slice(i, i + FIRESTORE_BATCH_MAX);
        const batch = firestore.batch();
        for (const item of chunk) {
          batch.set(firestore.doc(item.path), sanitizeForFirestore(item.data), { merge: true });
        }
        await batch.commit();
      }
    },
  };
}

/** ADDITIVO (log AI su Firestore): adapter attivo, sola lettura. */
export function getShadowFirestoreAdapter(): ShadowFirestoreAdapter | null {
  return activeAdapter;
}

export function setShadowFirestoreAdapter(adapter: ShadowFirestoreAdapter | null): void {
  activeAdapter = adapter;
  syncedHashByPath.clear();
}

export function resetShadowFirestoreSyncForTest(): void {
  activeAdapter = null;
  syncedHashByPath.clear();
  pendingSyncChain = Promise.resolve();
}

export async function flushPendingShadowFirestoreSync(): Promise<void> {
  await pendingSyncChain.catch(() => {});
}

function enqueueFirestoreWrite(task: () => Promise<void>): Promise<void> {
  const next = pendingSyncChain.then(task, task);
  pendingSyncChain = next.catch(() => {});
  return next;
}

async function withTimeout<T>(promise: Promise<T>, label: string): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          console.warn(`[Shadow Firestore] Timeout (${FIRESTORE_SYNC_TIMEOUT_MS}ms) su ${label}`);
          resolve(null);
        }, FIRESTORE_SYNC_TIMEOUT_MS);
        if (typeof timer.unref === 'function') timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function hashPayload(value: unknown): string {
  return createHash('sha1').update(JSON.stringify(value), 'utf8').digest('hex');
}

function writeFileAtomicSync(targetPath: string, content: string): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = shadowV1LiveTmpPath(targetPath);
  try {
    fs.writeFileSync(tmpPath, content, 'utf8');
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore
    }
    throw err;
  }
}

function readJsonFileSafe<T>(filePath: string): T | null {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
  } catch {
    return null;
  }
}

/**
 * Copia di sicurezza prima di una riscrittura che scarta righe non valide.
 * Non sovrascrive mai un backup esistente (suffisso progressivo in caso di
 * collisione) e non propaga eccezioni: un backup fallito non blocca l'idratazione.
 */
function backupBeforeRewrite(
  filePath: string,
  skippedLines: number,
  label: string,
  nowMs: number
): string | null {
  if (skippedLines <= 0) return null;
  if (!fs.existsSync(filePath)) return null;
  const base = `${filePath}.bak-${new Date(nowMs).toISOString()}`;
  let target = base;
  let attempt = 1;
  while (fs.existsSync(target)) {
    target = `${base}-${attempt}`;
    attempt += 1;
  }
  try {
    fs.copyFileSync(filePath, target, fs.constants.COPYFILE_EXCL);
    console.warn(
      `[Shadow Firestore] ${label}: ${skippedLines} righe scartate in lettura; copia di sicurezza in ${path.basename(target)}`
    );
    return target;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(
      `[Shadow Firestore] ${label}: backup non riuscito (${msg}); ${skippedLines} righe scartate in lettura`
    );
    return null;
  }
}

// ---------------------------------------------------------------------------
// Merge rules monotone (nessuna perdita ne' regressione di stato)
// ---------------------------------------------------------------------------

function v1StatusRank(status: string): number {
  if (status === 'PENDING_FILL') return 0;
  if (status === 'OPEN') return 1;
  return 2;
}

export function mergeV1LiveRecordsMonotone(
  a: readonly PersistedShadowV1LiveRecord[],
  b: readonly PersistedShadowV1LiveRecord[]
): PersistedShadowV1LiveRecord[] {
  const byKey = new Map<string, PersistedShadowV1LiveRecord>();
  const accept = (rec: PersistedShadowV1LiveRecord) => {
    const prev = byKey.get(rec.key);
    if (!prev) {
      byKey.set(rec.key, rec);
      return;
    }
    const prevRank = v1StatusRank(prev.status);
    const nextRank = v1StatusRank(rec.status);
    const firstSeenAtMs = Math.min(prev.firstSeenAtMs, rec.firstSeenAtMs);
    if (nextRank > prevRank) {
      byKey.set(rec.key, { ...rec, firstSeenAtMs });
      return;
    }
    if (nextRank < prevRank) {
      if (firstSeenAtMs !== prev.firstSeenAtMs) {
        byKey.set(rec.key, { ...prev, firstSeenAtMs });
      }
      return;
    }
    // Stesso rango: se terminali, non sovrascrivere esiti gia' fissati tranne firstSeenAtMs
    if (prevRank === 2) {
      if (firstSeenAtMs !== prev.firstSeenAtMs) {
        byKey.set(rec.key, { ...prev, firstSeenAtMs });
      }
      return;
    }
    const winner = rec.updatedAtMs >= prev.updatedAtMs ? rec : prev;
    byKey.set(rec.key, { ...winner, firstSeenAtMs });
  };
  for (const r of a) accept(r);
  for (const r of b) accept(r);
  return Array.from(byKey.values()).sort((x, y) =>
    x.decidedAtMs !== y.decidedAtMs ? x.decidedAtMs - y.decidedAtMs : x.key < y.key ? -1 : x.key > y.key ? 1 : 0
  );
}

export function isValidNearMissRecord(value: unknown): value is ShadowV1NearMissRecord {
  return isValidForwardRecordShape(value);
}

export function mergeNearMissRecordsMonotone(
  a: readonly ShadowV1NearMissRecord[],
  b: readonly ShadowV1NearMissRecord[]
): ShadowV1NearMissRecord[] {
  return mergeForwardRecordsMonotone(a, b, SHADOW_V1_NEAR_MISS_MAX_RECORDS);
}

export function isValidRejectedRecord(value: unknown): value is ShadowV1RejectedRecord {
  return isValidForwardRecordShape(value);
}

/**
 * Unione monotona per `id`: un esito terminale non torna indietro e, a parita'
 * di stato, vince il record aggiornato piu' di recente (logica condivisa col
 * near-miss in `shadowV1LiveRecords.ts`).
 */
export function mergeRejectedRecordsMonotone(
  a: readonly ShadowV1RejectedRecord[],
  b: readonly ShadowV1RejectedRecord[]
): ShadowV1RejectedRecord[] {
  return mergeForwardRecordsMonotone(a, b, SHADOW_V1_REJECTED_MAX_RECORDS);
}

function v2StatusRank(status: string): number {
  if (status === 'PENDING_OPEN') return 0;
  if (status === 'OPEN') return 1;
  return 2;
}

export function isValidShadowV2Record(value: unknown): value is ShadowV2Record {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r.id === 'string' &&
    typeof r.ticker === 'string' &&
    (r.market === 'EU' || r.market === 'US') &&
    (r.direction === 'LONG' || r.direction === 'SHORT') &&
    typeof r.signalBarTs === 'number' &&
    Number.isFinite(r.signalBarTs) &&
    typeof r.status === 'string'
  );
}

export function mergeShadowV2RecordsMonotone(
  a: readonly ShadowV2Record[],
  b: readonly ShadowV2Record[]
): ShadowV2Record[] {
  const byId = new Map<string, ShadowV2Record>();
  const accept = (rec: ShadowV2Record) => {
    const prev = byId.get(rec.id);
    if (!prev) {
      byId.set(rec.id, rec);
      return;
    }
    const pr = v2StatusRank(prev.status);
    const nr = v2StatusRank(rec.status);
    if (nr > pr) {
      byId.set(rec.id, rec);
      return;
    }
    if (nr < pr) return;
    if ((rec.altOutcomes && !prev.altOutcomes) || (rec.barsHeld ?? 0) > (prev.barsHeld ?? 0)) {
      byId.set(rec.id, rec);
    }
  };
  for (const r of a) accept(r);
  for (const r of b) accept(r);
  return Array.from(byId.values()).sort((x, y) => x.signalBarTs - y.signalBarTs);
}

// ---------------------------------------------------------------------------
// Sync incrementali verso Firestore
// ---------------------------------------------------------------------------

async function batchUpsertChangedDocs(
  collectionPath: string,
  entries: Array<{ key: string; payload: Record<string, unknown> }>,
  label: string
): Promise<void> {
  const adapter = activeAdapter;
  if (!adapter || entries.length === 0) return;

  const toWrite: Array<{ path: string; data: Record<string, unknown>; hash: string }> = [];
  for (const entry of entries) {
    const docPath = `${collectionPath}/${shadowDocIdForKey(entry.key)}`;
    const h = hashPayload(entry.payload);
    if (syncedHashByPath.get(docPath) === h) continue;
    toWrite.push({
      path: docPath,
      data: sanitizeForFirestore(entry.payload),
      hash: h,
    });
  }

  if (toWrite.length === 0) return;

  await enqueueFirestoreWrite(async () => {
    try {
      const ok = await withTimeout(
        adapter.batchSetDocs(toWrite.map((w) => ({ path: w.path, data: w.data }))).then(() => true),
        label
      );
      if (ok) {
        for (const w of toWrite) syncedHashByPath.set(w.path, w.hash);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[Shadow Firestore] ${label} non riuscito: ${msg}`);
    }
  });
}

async function setDocIfChanged(
  docPath: string,
  payload: Record<string, unknown>,
  label: string
): Promise<void> {
  const adapter = activeAdapter;
  if (!adapter) return;
  const h = hashPayload(payload);
  if (syncedHashByPath.get(docPath) === h) return;

  await enqueueFirestoreWrite(async () => {
    try {
      const sanitized = sanitizeForFirestore(payload);
      const ok = await withTimeout(
        adapter.setDoc(docPath, sanitized).then(() => true),
        label
      );
      if (ok) {
        syncedHashByPath.set(docPath, h);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[Shadow Firestore] ${label} non riuscito: ${msg}`);
    }
  });
}

export async function syncShadowV1LiveRecordsToFirestore(
  records: readonly PersistedShadowV1LiveRecord[]
): Promise<void> {
  if (!activeAdapter || records.length === 0) return;
  const entries = records.map((rec) => ({
    key: rec.key,
    payload: rec as unknown as Record<string, unknown>,
  }));
  await batchUpsertChangedDocs(SHADOW_V1_SIGNALS_COLLECTION, entries, 'sync V1-live signals');
}

/** Upsert differenziale dei documenti di un registro controfattuale. */
async function syncForwardRecords(
  collection: string,
  records: ReadonlyArray<{ id: string }>,
  label: string
): Promise<void> {
  if (!activeAdapter || records.length === 0) return;
  const entries = records.map((rec) => ({
    key: rec.id,
    payload: rec as unknown as Record<string, unknown>,
  }));
  await batchUpsertChangedDocs(collection, entries, label);
}

/**
 * Documenti remoti validi di un registro controfattuale, con l'hash gia' in
 * cache cosi' l'idratazione non li riscrive inutilmente.
 */
function collectRemoteForwardRecords<T extends { id: string }>(
  docs: ReadonlyArray<{ id: string; data: Record<string, unknown> }>,
  collection: string,
  isValid: (value: unknown) => value is T
): T[] {
  const records: T[] = [];
  for (const d of docs) {
    if (!isValid(d.data)) continue;
    records.push(d.data);
    syncedHashByPath.set(
      `${collection}/${shadowDocIdForKey(d.data.id)}`,
      hashPayload(d.data)
    );
  }
  return records;
}

export async function syncShadowV1NearMissToFirestore(
  records: readonly ShadowV1NearMissRecord[],
  summary: ShadowV1NearMissSummary
): Promise<void> {
  if (!activeAdapter) return;
  await syncForwardRecords(SHADOW_V1_NEAR_MISS_COLLECTION, records, 'sync V1 near-miss');
  await setDocIfChanged(
    SHADOW_V1_NEAR_MISS_SUMMARY_DOC,
    { payload: summary },
    'sync V1 near-miss summary'
  );
}

export async function syncShadowV1RejectedToFirestore(
  records: readonly ShadowV1RejectedRecord[]
): Promise<void> {
  await syncForwardRecords(SHADOW_V1_REJECTED_COLLECTION, records, 'sync V1 rejected');
}

export async function syncShadowV1DiagnosticsToFirestore(
  diagnostics: ShadowV1LiveScanDiagnostics
): Promise<void> {
  if (!activeAdapter) return;
  await setDocIfChanged(
    SHADOW_V1_DIAGNOSTICS_DOC,
    { payload: diagnostics },
    'sync V1 diagnostics'
  );
}

export async function syncShadowV1LiveMarksToFirestore(
  marks: ShadowV1LiveMarksPayload
): Promise<void> {
  if (!activeAdapter) return;
  await setDocIfChanged(
    SHADOW_V1_LIVE_MARKS_DOC,
    { payload: marks },
    'sync V1 live marks'
  );
}

export async function syncShadowV1ActiveBarsToFirestore(
  entries: readonly ActiveBarsCacheEntry[]
): Promise<void> {
  if (!activeAdapter) return;
  const trimmed = entries
    .filter((e) => e.bars.length > 0)
    .map((e) => ({
      ticker: e.ticker,
      market: e.market,
      updatedAt: e.updatedAt,
      bars: e.bars.slice(-ACTIVE_BARS_MAX_PER_TICKER),
    }));
  await setDocIfChanged(
    SHADOW_V1_ACTIVE_BARS_DOC,
    { version: 1, entries: trimmed },
    'sync V1 active bars'
  );
}

/**
 * Percorso del documento durevole delle barre di un ticker.
 *
 * Stessa chiave (`ticker|market`) usata dall'archivio in RAM e da `bars.json`:
 * l'id del documento è l'hash, così ticker con caratteri speciali restano validi.
 */
export function shadowV1LiveBarsDocPath(ticker: string, market: 'EU' | 'US'): string {
  return `${SHADOW_V1_LIVE_BARS_COLLECTION}/${shadowDocIdForKey(`${ticker}|${market}`)}`;
}

export interface ShadowV1LiveBarDoc {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

/**
 * Barre di un documento `bars`, scartando le voci malformate.
 *
 * Serve a leggere sia il payload locale sia quello salvato da un'altra istanza
 * (che può avere campi in più o valori non numerici) prima di unirli.
 */
function readStoredBars(raw: unknown): ShadowV1LiveBarDoc[] {
  if (!Array.isArray(raw)) return [];
  const out: ShadowV1LiveBarDoc[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const bar = item as Record<string, unknown>;
    const { t, o, h, l, c } = bar;
    if (![t, o, h, l, c].every((v) => typeof v === 'number' && Number.isFinite(v))) continue;
    out.push({ t: t as number, o: o as number, h: h as number, l: l as number, c: c as number });
  }
  return out;
}

/**
 * Unione per timestamp di due archivi di barre dello stesso ticker.
 *
 * Due istanze che si sovrappongono raccolgono finestre diverse: sovrascrivere
 * il documento con la propria finestra cancella le barre che l'altra ha già
 * preso. Qui l'unione è per `t`, in ordine crescente e tagliata al tetto del
 * documento; a parità di `t` vince la barra in arrivo (giro corrente, più
 * recente del documento letto).
 */
export function mergeShadowV1LiveBarsByTimestamp(
  stored: unknown,
  incoming: readonly ShadowV1LiveBar[]
): ShadowV1LiveBarDoc[] {
  const byTs = new Map<number, ShadowV1LiveBarDoc>();
  for (const bar of readStoredBars(stored)) byTs.set(bar.t, bar);
  for (const bar of readStoredBars(incoming)) byTs.set(bar.t, bar);
  return [...byTs.values()]
    .sort((a, b) => a.t - b.t)
    .slice(-SHADOW_V1_LIVE_BARS_DOC_MAX);
}

/** Hash delle sole barre: `updatedAt` diverso non giustifica una riscrittura. */
function hashShadowV1LiveBars(bars: readonly ShadowV1LiveBarDoc[]): string {
  return hashPayload(bars.map((b) => [b.t, b.o, b.h, b.l, b.c]));
}

/**
 * Fallimento reale dell'archivio durevole delle barre.
 *
 * Esiste perché il numero di documenti scritti deve restare leggibile anche
 * quando la scrittura fallisce a metà: chi marca il giro `failed` può comunque
 * riportare il lavoro fatto (`written`).
 */
export class ShadowV1LiveBarsSyncError extends Error {
  readonly written: number;

  constructor(message: string, written: number) {
    super(message);
    this.name = 'ShadowV1LiveBarsSyncError';
    this.written = written;
  }
}

interface PlannedBarsWrite {
  path: string;
  ticker: string;
  market: 'EU' | 'US';
  updatedAt: number;
  bars: ShadowV1LiveBar[];
}

function planBarsWrites(entries: readonly ActiveBarsCacheEntry[]): PlannedBarsWrite[] {
  const planned: PlannedBarsWrite[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry.ticker !== 'string' || !Array.isArray(entry.bars)) continue;
    if (entry.market !== 'EU' && entry.market !== 'US') continue;
    if (entry.bars.length === 0) continue;
    planned.push({
      path: shadowV1LiveBarsDocPath(entry.ticker, entry.market),
      ticker: entry.ticker,
      market: entry.market,
      updatedAt: typeof entry.updatedAt === 'number' ? entry.updatedAt : 0,
      bars: entry.bars,
    });
  }
  return planned;
}

function buildBarsDocPayload(
  item: PlannedBarsWrite,
  bars: ShadowV1LiveBarDoc[],
  storedUpdatedAt: unknown
): Record<string, unknown> {
  const remoteUpdatedAt =
    typeof storedUpdatedAt === 'number' && Number.isFinite(storedUpdatedAt) ? storedUpdatedAt : 0;
  return {
    version: 1,
    ticker: item.ticker,
    market: item.market,
    updatedAt: Math.max(remoteUpdatedAt, item.updatedAt),
    bars,
  };
}

/**
 * Scrive l'archivio durevole delle barre (un documento per ticker/mercato).
 *
 * L'autofill la chiama dopo l'unico flush del giro, sui soli ticker per cui
 * sono arrivate barre nuove: senza questo, le barre raccolte restano su un
 * disco effimero e non sopravvivono né a un riavvio né a un'altra istanza.
 *
 * Due istanze possono scrivere lo stesso ticker nello stesso momento: per
 * questo il documento non viene mai sovrascritto con la sola finestra locale,
 * ma si legge quello corrente e si uniscono le barre per `t` (vedi
 * `mergeShadowV1LiveBarsByTimestamp`). Con `runTransaction` la lettura e la
 * scrittura sono atomiche; senza, restano un read-modify-write (meno sicuro
 * sotto concorrenza stretta, ma non più distruttivo di prima). Un documento
 * identico non viene riscritto, e un documento che non si riesce a leggere non
 * viene scritto alla cieca.
 *
 * Ritorna il numero di documenti scritti. Un fallimento reale (timeout,
 * transazione rifiutata, documento non leggibile) lancia
 * `ShadowV1LiveBarsSyncError`: senza propagarlo il giro dell'autofill resterebbe
 * `ok` con `persisted: 0` e la raccolta sembrerebbe durevole senza esserlo.
 * Senza adapter (Firestore non configurato) resta un no-op e ritorna 0.
 */
export async function syncShadowV1LiveBarsToFirestore(
  entries: readonly ActiveBarsCacheEntry[]
): Promise<number> {
  const adapter = activeAdapter;
  if (!adapter || entries.length === 0) return 0;
  const planned = planBarsWrites(entries);
  if (planned.length === 0) return 0;

  let written = 0;
  await enqueueFirestoreWrite(async () => {
    try {
      const count = adapter.runTransaction
        ? await withTimeout(syncBarsTransactional(adapter, planned), 'sync V1 bars')
        : await withTimeout(syncBarsReadMergeWrite(adapter, planned), 'sync V1 bars');
      if (count === null) {
        // `withTimeout` non rifiuta: scade e basta, quindi 0 documenti confermati.
        throw new ShadowV1LiveBarsSyncError(
          `nessuna conferma entro ${FIRESTORE_SYNC_TIMEOUT_MS}ms`,
          0
        );
      }
      written = count;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[Shadow Firestore] sync V1 bars non riuscito: ${msg}`);
      if (err instanceof ShadowV1LiveBarsSyncError) throw err;
      throw new ShadowV1LiveBarsSyncError(msg, 0);
    }
  });
  return written;
}

/** Percorso atomico: lettura e scrittura nella stessa transazione. */
async function syncBarsTransactional(
  adapter: ShadowFirestoreAdapter,
  planned: readonly PlannedBarsWrite[]
): Promise<number> {
  if (!adapter.runTransaction) return 0;
  // `bind`: gli adapter possono usare `this`, ma il tipo generico va conservato.
  const runTransaction: NonNullable<ShadowFirestoreAdapter['runTransaction']> =
    adapter.runTransaction.bind(adapter);
  const applied = await runTransaction(async (tx) => {
    const pending: Array<{ path: string; hash: string }> = [];
    for (const item of planned) {
      const stored = await tx.get(item.path);
      const merged = mergeShadowV1LiveBarsByTimestamp(stored?.bars, item.bars);
      if (merged.length === 0) continue;
      const hash = hashShadowV1LiveBars(merged);
      if (stored && hashShadowV1LiveBars(readStoredBars(stored.bars)) === hash) continue;
      tx.set(item.path, buildBarsDocPayload(item, merged, stored?.updatedAt));
      pending.push({ path: item.path, hash });
    }
    return pending;
  });
  for (const item of applied) syncedHashByPath.set(item.path, item.hash);
  return applied.length;
}

/**
 * Ripiego senza transazioni (adapter che non le espongono, es. quello in-memory
 * dei test): stesso merge, ma il documento viene letto prima di scriverlo. Se la
 * lettura fallisce il ticker salta il giro, così la propria finestra non
 * sovrascrive quella di un'altra istanza.
 */
async function syncBarsReadMergeWrite(
  adapter: ShadowFirestoreAdapter,
  planned: readonly PlannedBarsWrite[]
): Promise<number> {
  const writes: Array<{ path: string; data: Record<string, unknown> }> = [];
  const hashes: Array<{ path: string; hash: string }> = [];
  const unreadable: string[] = [];
  for (const item of planned) {
    let stored: Record<string, unknown> | null;
    try {
      stored = await adapter.getDoc(item.path);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(
        `[Shadow Firestore] sync V1 bars ${item.ticker}|${item.market} saltato: lettura non riuscita (${msg})`
      );
      unreadable.push(`${item.ticker}|${item.market}`);
      continue;
    }
    const merged = mergeShadowV1LiveBarsByTimestamp(stored?.bars, item.bars);
    if (merged.length === 0) continue;
    const hash = hashShadowV1LiveBars(merged);
    if (stored && hashShadowV1LiveBars(readStoredBars(stored.bars)) === hash) continue;
    writes.push({ path: item.path, data: buildBarsDocPayload(item, merged, stored?.updatedAt) });
    hashes.push({ path: item.path, hash });
  }
  if (writes.length > 0) {
    await adapter.batchSetDocs(writes);
    for (const item of hashes) syncedHashByPath.set(item.path, item.hash);
  }
  // I documenti leggibili sono stati scritti, ma il giro non è completo: senza
  // errore l'autofill direbbe `ok` avendo lasciato indietro dei ticker.
  if (unreadable.length > 0) {
    throw new ShadowV1LiveBarsSyncError(
      `documenti non leggibili (${unreadable.join(', ')}): ${writes.length} scritti, ${unreadable.length} non scritti`,
      writes.length
    );
  }
  return writes.length;
}

/**
 * Riporta in RAM (e su `bars.json` quando il collector è registrato) le barre
 * dell'archivio durevole. Serve sia all'avvio del server sia all'autofill e al
 * resolver: una barra raccolta da un'altra istanza entra nel giro locale solo
 * così. Ritorna il numero di ticker idratati; senza adapter non fa I/O.
 */
export async function hydrateShadowV1LiveBarsFromFirestore(
  nowMs: number = Date.now(),
  options: {
    env?: Record<string, string | undefined>;
    /** Iniettabile nei test; di default usa `recordBarsForShadowV1Live`. */
    seedBars?: (
      ticker: string,
      market: 'EU' | 'US',
      bars: readonly ShadowV1LiveBar[],
      nowMs: number
    ) => void;
  } = {}
): Promise<number> {
  const adapter = activeAdapter;
  if (!adapter) return 0;

  let docs: Array<{ id: string; data: Record<string, unknown> }> = [];
  try {
    docs =
      (await withTimeout(
        adapter.listDocs(SHADOW_V1_LIVE_BARS_COLLECTION),
        'hydrate V1 bars'
      )) ?? [];
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`[Shadow Firestore] hydrate V1 bars non riuscito: ${msg}`);
    return 0;
  }

  const env = options.env ?? process.env;
  const seedBars =
    options.seedBars ??
    ((ticker: string, market: 'EU' | 'US', bars: readonly ShadowV1LiveBar[], ts: number) =>
      recordBarsForShadowV1Live(ticker, market, bars, ts, env, { deferDiskSave: true }));

  let restored = 0;
  for (const doc of docs) {
    const data = doc.data as { ticker?: unknown; market?: unknown; bars?: unknown };
    if (typeof data.ticker !== 'string' || data.ticker.length === 0) continue;
    if (data.market !== 'EU' && data.market !== 'US') continue;
    if (!Array.isArray(data.bars) || data.bars.length === 0) continue;
    seedBars(data.ticker, data.market, data.bars as ShadowV1LiveBar[], nowMs);
    restored += 1;
  }
  // Solo con il seeding di default il disco è di questo processo: chi inietta
  // `seedBars` gestisce da sé la persistenza.
  if (restored > 0 && !options.seedBars) flushShadowV1LiveBarsToDisk();
  return restored;
}

export async function syncShadowV2ToFirestore(
  records: readonly ShadowV2Record[],
  summary: ShadowV2Summary | null
): Promise<void> {
  if (!activeAdapter) return;
  if (records.length > 0) {
    const entries = records.map((rec) => ({
      key: rec.id,
      payload: rec as unknown as Record<string, unknown>,
    }));
    await batchUpsertChangedDocs(SHADOW_V2_SIGNALS_COLLECTION, entries, 'sync V2 signals');
  }
  if (summary) {
    await setDocIfChanged(SHADOW_V2_SUMMARY_DOC, { payload: summary }, 'sync V2 summary');
  }
}

// ---------------------------------------------------------------------------
// Idratazione bidirezionale all'avvio server (Firestore <-> disco locale)
// ---------------------------------------------------------------------------

export interface HydrationReport {
  v1SignalsLocal: number;
  v1SignalsRemote: number;
  v1SignalsMerged: number;
  v1NearMissMerged: number;
  v1RejectedMerged: number;
  v2SignalsLocal: number;
  v2SignalsRemote: number;
  v2SignalsMerged: number;
  diagnosticsRestored: boolean;
  activeBarsRestored: number;
  /** Ticker ripristinati dall'archivio durevole completo (non solo posizioni aperte). */
  v1BarsRestored: number;
}

export async function hydrateAllShadowStateFromFirestore(
  rootDir: string = process.cwd(),
  options: {
    nowMs?: number;
    seedV1Bars?: (ticker: string, market: 'EU' | 'US', bars: readonly ShadowV1LiveBar[], nowMs: number) => void;
    activeBarsPath?: string;
  } = {}
): Promise<HydrationReport> {
  const nowMs = options.nowMs ?? Date.now();
  const report: HydrationReport = {
    v1SignalsLocal: 0,
    v1SignalsRemote: 0,
    v1SignalsMerged: 0,
    v1NearMissMerged: 0,
    v1RejectedMerged: 0,
    v2SignalsLocal: 0,
    v2SignalsRemote: 0,
    v2SignalsMerged: 0,
    diagnosticsRestored: false,
    activeBarsRestored: 0,
    v1BarsRestored: 0,
  };

  const adapter = activeAdapter;
  if (!adapter) return report;

  try {
    // 1. Shadow V1-live signals (attivo + eventuali archivi mensili)
    // Scarica prima i documenti remoti fuori dalla coda locale, poi acquisisce la coda
    // unica dello store per evitare race con POST /observe o cycle() gia' attivi.
    const signalsPath = path.join(rootDir, SHADOW_V1_LIVE_SIGNALS_PATH);
    const remoteV1Docs = (await withTimeout(
      adapter.listDocs(SHADOW_V1_SIGNALS_COLLECTION),
      'hydrate V1 signals'
    )) ?? [];
    const remoteV1: PersistedShadowV1LiveRecord[] = [];
    for (const d of remoteV1Docs) {
      if (isValidPersistedRecord(d.data)) {
        remoteV1.push(d.data);
        syncedHashByPath.set(
          `${SHADOW_V1_SIGNALS_COLLECTION}/${shadowDocIdForKey(d.data.key)}`,
          hashPayload(d.data)
        );
      }
    }
    report.v1SignalsRemote = remoteV1.length;

    let mergedV1ToSync: PersistedShadowV1LiveRecord[] = [];
    await runInShadowV1LiveStoreQueue(async () => {
      const activeSignalsExists = fs.existsSync(signalsPath);
      const localFiles = [
        ...(activeSignalsExists ? [signalsPath] : []),
        ...listArchivePaths(signalsPath),
      ];
      // Righe scartate nel solo file attivo: gli archivi non vengono riscritti.
      const activeSignalsSkipped = activeSignalsExists ? loadRecords(signalsPath).skipped : 0;
      const localV1 = localFiles.length > 0 ? mergeRecordFiles(localFiles, loadRecords).records : [];
      report.v1SignalsLocal = localV1.length;

      const mergedV1 = mergeV1LiveRecordsMonotone(localV1, remoteV1);
      report.v1SignalsMerged = mergedV1.length;

      if (mergedV1.length > 0) {
        const currentMonth = monthKeyUtc(nowMs);
        const retained = archiveClosedMonths({ signalsPath, records: mergedV1, nowMs });
        const activeToWrite = retained.records.length > 0 || !currentMonth ? retained.records : [];
        if (activeToWrite.length > 0) {
          backupBeforeRewrite(signalsPath, activeSignalsSkipped, 'V1-live signals', nowMs);
          writeRecordsAtomic(signalsPath, activeToWrite);
        } else if (!fs.existsSync(signalsPath) && retained.archived > 0) {
          // Tutti i record sono in archivi mensili: mantiene file attivo vuoto valido
          writeFileAtomicSync(signalsPath, '');
        }
        mergedV1ToSync = mergedV1;
      }
    });

    if (mergedV1ToSync.length > 0) {
      await syncShadowV1LiveRecordsToFirestore(mergedV1ToSync);
    }

    // 2. Shadow V1 Near-Miss + Summary
    const nearMissPath = path.join(rootDir, SHADOW_V1_NEAR_MISS_PATH);
    const nearMissSummaryPath = path.join(rootDir, SHADOW_V1_NEAR_MISS_SUMMARY_PATH);
    const localNearMissLoad = loadNearMissRecordsWithStats(nearMissPath);
    const localNearMiss = localNearMissLoad.records;
    const remoteNearMissDocs = (await withTimeout(
      adapter.listDocs(SHADOW_V1_NEAR_MISS_COLLECTION),
      'hydrate V1 near-miss'
    )) ?? [];
    const remoteNearMiss = collectRemoteForwardRecords(
      remoteNearMissDocs,
      SHADOW_V1_NEAR_MISS_COLLECTION,
      isValidNearMissRecord
    );
    const mergedNearMiss = mergeNearMissRecordsMonotone(localNearMiss, remoteNearMiss);
    report.v1NearMissMerged = mergedNearMiss.length;
    if (mergedNearMiss.length > 0) {
      const summary = summarizeNearMissRecords(mergedNearMiss, nowMs);
      backupBeforeRewrite(nearMissPath, localNearMissLoad.skipped, 'V1 near-miss', nowMs);
      writeJsonlAtomic(nearMissPath, mergedNearMiss);
      writeFileAtomicSync(nearMissSummaryPath, JSON.stringify(summary, null, 2));
      await syncShadowV1NearMissToFirestore(mergedNearMiss, summary);
    }

    // 2b. V1 Rejected (scarti fuori whitelist near-miss): stessa doppia tenuta.
    const rejectedPath = path.join(rootDir, SHADOW_V1_REJECTED_PATH);
    const localRejectedLoad = loadRejectedRecordsWithStats(rejectedPath);
    const remoteRejectedDocs = (await withTimeout(
      adapter.listDocs(SHADOW_V1_REJECTED_COLLECTION),
      'hydrate V1 rejected'
    )) ?? [];
    const remoteRejected = collectRemoteForwardRecords(
      remoteRejectedDocs,
      SHADOW_V1_REJECTED_COLLECTION,
      isValidRejectedRecord
    );
    const mergedRejected = mergeRejectedRecordsMonotone(
      localRejectedLoad.records,
      remoteRejected
    );
    report.v1RejectedMerged = mergedRejected.length;
    if (mergedRejected.length > 0) {
      backupBeforeRewrite(rejectedPath, localRejectedLoad.skipped, 'V1 rejected', nowMs);
      writeJsonlAtomic(rejectedPath, mergedRejected);
      await syncShadowV1RejectedToFirestore(mergedRejected);
    }

    // 3. V1 Scan Diagnostics
    const diagPath = path.join(rootDir, 'artifacts', 'shadow_v1_live', 'scan_diagnostics.json');
    const localDiag = readJsonFileSafe<ShadowV1LiveScanDiagnostics>(diagPath);
    const remoteDiagDoc = await withTimeout(
      adapter.getDoc(SHADOW_V1_DIAGNOSTICS_DOC),
      'hydrate V1 diagnostics'
    );
    const remoteDiag = (remoteDiagDoc?.payload as ShadowV1LiveScanDiagnostics | undefined) ?? null;
    if (remoteDiag && typeof remoteDiag.lastScanAt === 'string') {
      const remoteTs = Date.parse(remoteDiag.lastScanAt) || 0;
      const localTs = localDiag && typeof localDiag.lastScanAt === 'string' ? Date.parse(localDiag.lastScanAt) || 0 : 0;
      if (!localDiag || remoteTs >= localTs) {
        writeFileAtomicSync(diagPath, JSON.stringify(remoteDiag, null, 2));
        report.diagnosticsRestored = true;
      } else {
        await syncShadowV1DiagnosticsToFirestore(localDiag);
      }
    } else if (localDiag) {
      await syncShadowV1DiagnosticsToFirestore(localDiag);
    }

    // 4. V1 Live Marks
    const marksPath = path.join(rootDir, 'artifacts', 'shadow_v1_live', 'live_marks.json');
    const localMarks = readJsonFileSafe<ShadowV1LiveMarksPayload>(marksPath);
    const remoteMarksDoc = await withTimeout(
      adapter.getDoc(SHADOW_V1_LIVE_MARKS_DOC),
      'hydrate V1 live marks'
    );
    const remoteMarks = (remoteMarksDoc?.payload as ShadowV1LiveMarksPayload | undefined) ?? null;
    if (remoteMarks && Array.isArray(remoteMarks.marks)) {
      const remoteTs = Date.parse(remoteMarks.updatedAt || '') || 0;
      const localTs = localMarks ? Date.parse(localMarks.updatedAt || '') || 0 : 0;
      if (!localMarks || remoteTs >= localTs) {
        writeFileAtomicSync(marksPath, JSON.stringify(remoteMarks, null, 2));
      } else {
        await syncShadowV1LiveMarksToFirestore(localMarks);
      }
    } else if (localMarks) {
      await syncShadowV1LiveMarksToFirestore(localMarks);
    }

    // 5. Active Bars per record V1 non terminali
    const seedBars =
      options.seedV1Bars ??
      ((ticker: string, market: 'EU' | 'US', bars: readonly ShadowV1LiveBar[], ts: number) =>
        recordBarsForShadowV1Live(ticker, market, bars, ts, process.env, { deferDiskSave: true }));
    {
      const remoteActiveBars = await withTimeout(
        adapter.getDoc(SHADOW_V1_ACTIVE_BARS_DOC),
        'hydrate V1 active bars'
      );
      const entries = Array.isArray(remoteActiveBars?.entries)
        ? (remoteActiveBars.entries as ActiveBarsCacheEntry[])
        : [];
      for (const e of entries) {
        if (
          e &&
          typeof e.ticker === 'string' &&
          (e.market === 'EU' || e.market === 'US') &&
          Array.isArray(e.bars) &&
          e.bars.length > 0
        ) {
          seedBars(e.ticker, e.market, e.bars, nowMs);
          report.activeBarsRestored += 1;
        }
      }
      if (report.activeBarsRestored > 0 && !options.seedV1Bars) {
        if (options.activeBarsPath) {
          saveShadowV1LiveBarsToDisk(options.activeBarsPath);
        } else {
          flushShadowV1LiveBarsToDisk();
        }
      }
    }

    // 5b. Archivio durevole completo delle barre (un documento per ticker):
    // riporta anche i ticker senza posizioni aperte, che `active_bars` non
    // copre. Senza questo un riavvio riparte dalle sole barre di Yahoo.
    report.v1BarsRestored = await hydrateShadowV1LiveBarsFromFirestore(nowMs, {
      seedBars,
    });
    if (report.v1BarsRestored > 0 && !options.seedV1Bars) {
      if (options.activeBarsPath) {
        saveShadowV1LiveBarsToDisk(options.activeBarsPath);
      } else {
        flushShadowV1LiveBarsToDisk();
      }
    }

    // 6. Shadow V2 signals & summary
    const v2SignalsPath = path.join(rootDir, 'artifacts', 'shadow_v2', 'signals.jsonl');
    const v2SummaryPath = path.join(rootDir, 'artifacts', 'shadow_v2', 'summary.json');
    const localV2Load = loadShadowV2RecordsWithStats(v2SignalsPath);
    const localV2 = localV2Load.records;
    report.v2SignalsLocal = localV2.length;

    const remoteV2Docs = (await withTimeout(
      adapter.listDocs(SHADOW_V2_SIGNALS_COLLECTION),
      'hydrate V2 signals'
    )) ?? [];
    const remoteV2: ShadowV2Record[] = [];
    for (const d of remoteV2Docs) {
      if (isValidShadowV2Record(d.data)) {
        remoteV2.push(d.data);
        syncedHashByPath.set(
          `${SHADOW_V2_SIGNALS_COLLECTION}/${shadowDocIdForKey(d.data.id)}`,
          hashPayload(d.data)
        );
      }
    }
    report.v2SignalsRemote = remoteV2.length;

    const mergedV2 = mergeShadowV2RecordsMonotone(localV2, remoteV2);
    report.v2SignalsMerged = mergedV2.length;

    if (mergedV2.length > 0) {
      const summary = summarizeShadowV2(mergedV2, new Date(nowMs).toISOString(), {
        variantId: activeShadowV2Variant(process.env).id,
      });
      const jsonl = mergedV2.map((r) => JSON.stringify(r)).join('\n') + '\n';
      backupBeforeRewrite(v2SignalsPath, localV2Load.skipped, 'Shadow V2 signals', nowMs);
      writeFileAtomicSync(v2SignalsPath, jsonl);
      writeFileAtomicSync(v2SummaryPath, JSON.stringify(summary, null, 2));
      await syncShadowV2ToFirestore(mergedV2, summary);
    }

    console.log(
      `[Shadow Firestore] Idratazione completata — V1-live: ${report.v1SignalsMerged} (locale ${report.v1SignalsLocal}, cloud ${report.v1SignalsRemote}) | Near-Miss: ${report.v1NearMissMerged} | Scartati: ${report.v1RejectedMerged} | Barre: ${report.v1BarsRestored} ticker | V2: ${report.v2SignalsMerged} (locale ${report.v2SignalsLocal}, cloud ${report.v2SignalsRemote})`
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`[Shadow Firestore] Idratazione startup non bloccante fallita: ${msg}`);
  }

  return report;
}
