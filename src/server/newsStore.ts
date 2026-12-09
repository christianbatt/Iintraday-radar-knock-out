/**
 * Archivio delle notizie: una scheda per ticker, condivisa fra istanze.
 *
 * Il feed deve sopravvivere a un riavvio e deve mostrare la stessa notizia a
 * chi apre l'app da un'altra istanza. Stessa forma delle barre Shadow V1-live:
 * un documento per ticker, merge per chiave dell'articolo (URL canonica, in
 * mancanza il titolo), niente sovrascrittura dell'etichetta già data.
 *
 * Tre implementazioni: memoria (test), file (sviluppo e ripiego) e Firestore
 * (produzione). La logica di merge è pura e vive qui: `mergeStoredItems`.
 */

import fs from 'node:fs';
import path from 'node:path';
import type {
  NewsConfirmationState,
  NewsSentimentLabel,
} from '../utils/newsEvent';
import { canonicalNewsUrl } from '../utils/newsEvent';

export interface StoredNewsItem {
  id: string;
  ticker: string;
  title: string;
  summary: string;
  source: string;
  url: string;
  publishedAt: string;
  publishedAtMs: number;
  label: NewsSentimentLabel;
  strength: 1 | 2 | 3;
  reason: string;
  impactScore: number;
  confirmation: NewsConfirmationState;
  /** Fonti dell'evento, nell'ordine di pubblicazione. */
  sources: string[];
  firstSeenAtMs: number;
  classifiedBy: 'deterministic' | 'ai';
}

export interface StoredTickerNews {
  ticker: string;
  updatedAtMs: number;
  items: StoredNewsItem[];
}

export interface NewsMergeOptions {
  nowMs: number;
  maxItems?: number;
  maxAgeHours?: number;
}

export interface NewsMergeResult {
  items: StoredNewsItem[];
  added: number;
}

export interface NewsStorePort {
  loadAll(): Promise<StoredTickerNews[]>;
  load(ticker: string): Promise<StoredTickerNews | null>;
  save(doc: StoredTickerNews): Promise<void>;
  /**
   * Legge, unisce e scrive **nella stessa operazione**: due istanze che
   * raccolgono lo stesso ticker non si cancellano le notizie a vicenda. Con
   * Firestore è una transazione; su file e memoria è la coppia lettura+scrittura
   * dello stesso processo, che basta perché non c'è un secondo scrittore.
   */
  merge(
    ticker: string,
    incoming: readonly StoredNewsItem[],
    options: NewsMergeOptions
  ): Promise<NewsMergeResult>;
}

/** Merge attraverso il port: unico punto in cui il giro scrive l'archivio. */
export async function mergeNewsIntoStore(
  store: NewsStorePort,
  ticker: string,
  incoming: readonly StoredNewsItem[],
  options: NewsMergeOptions
): Promise<NewsMergeResult> {
  return store.merge(ticker, incoming, options);
}

/** Chiave stabile di un articolo: URL canonica, altrimenti titolo normalizzato. */
export function newsItemKey(item: {
  ticker?: string;
  title?: string;
  url?: string | null;
  publishedAt?: string | null;
}): string {
  const canonical = canonicalNewsUrl(item.url ?? null);
  if (canonical) return canonical;
  const title = (item.title ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  return `${title}|${item.publishedAt ?? ''}`;
}

export interface MergeStoredItemsOptions {
  nowMs: number;
  /** Tetto di articoli per ticker (i più recenti). */
  maxItems?: number;
  /** Oltre questa età un articolo esce dall'archivio. */
  maxAgeHours?: number;
}

/**
 * Unisce gli articoli nuovi a quelli già archiviati. Regole:
 * - la chiave è l'URL canonica (o il titolo), quindi lo stesso link non entra
 *   due volte;
 * - l'etichetta già data **non** viene riscritta da un articolo arrivato dopo
 *   con la stessa chiave: è la stessa notizia, e la classificazione è costata;
 * - gli articoli più vecchi di `maxAgeHours` escono, i più recenti restano
 *   fino a `maxItems`.
 */
export function mergeStoredItems(
  existing: readonly StoredNewsItem[] | null | undefined,
  incoming: readonly StoredNewsItem[] | null | undefined,
  options: MergeStoredItemsOptions
): { items: StoredNewsItem[]; added: number } {
  const maxItems = Math.max(1, options.maxItems ?? 40);
  const maxAgeHours = Math.max(1, options.maxAgeHours ?? 7 * 24);
  const byKey = new Map<string, StoredNewsItem>();
  for (const item of existing ?? []) {
    byKey.set(newsItemKey(item), item);
  }
  let added = 0;
  for (const item of incoming ?? []) {
    const key = newsItemKey(item);
    if (byKey.has(key)) continue;
    byKey.set(key, item);
    added += 1;
  }
  const cutoffMs = options.nowMs - maxAgeHours * 3_600_000;
  const items = [...byKey.values()]
    .filter((item) => item.publishedAtMs >= cutoffMs)
    .sort((a, b) => b.publishedAtMs - a.publishedAtMs)
    .slice(0, maxItems);
  return { items, added };
}

/** Archivio in memoria: per i test e per un processo senza disco. */
export function createMemoryNewsStore(seed: readonly StoredTickerNews[] = []): NewsStorePort {
  const docs = new Map<string, StoredTickerNews>();
  for (const doc of seed) docs.set(doc.ticker, doc);
  return {
    async loadAll() {
      return [...docs.values()];
    },
    async load(ticker) {
      return docs.get(ticker) ?? null;
    },
    async save(doc) {
      docs.set(doc.ticker, doc);
    },
    async merge(ticker, incoming, options) {
      const merged = mergeStoredItems(docs.get(ticker)?.items, incoming, options);
      docs.set(ticker, { ticker, updatedAtMs: options.nowMs, items: merged.items });
      return merged;
    },
  };
}

function safeFileName(ticker: string): string {
  return `${ticker.replace(/[^A-Za-z0-9._-]+/g, '_')}.json`;
}

/**
 * Archivio su disco, un file per ticker. Serve allo sviluppo e fa da ripiego
 * quando Firestore non è configurato: i dati restano, ma solo su quell'istanza.
 */
export function createFileNewsStore(rootDir: string): NewsStorePort {
  const dir = path.join(rootDir, 'artifacts', 'news');
  const readDoc = (ticker: string): StoredTickerNews | null => {
    try {
      const raw = fs.readFileSync(path.join(dir, safeFileName(ticker)), 'utf8');
      const parsed: unknown = JSON.parse(raw);
      const doc = parsed as Partial<StoredTickerNews>;
      if (typeof doc.ticker !== 'string' || !Array.isArray(doc.items)) return null;
      return {
        ticker: doc.ticker,
        updatedAtMs: typeof doc.updatedAtMs === 'number' ? doc.updatedAtMs : 0,
        items: doc.items as StoredNewsItem[],
      };
    } catch {
      return null;
    }
  };
  const writeDoc = (doc: StoredTickerNews): void => {
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, safeFileName(doc.ticker));
    const tmp = `${target}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, target);
  };
  return {
    async loadAll() {
      let names: string[] = [];
      try {
        names = fs.readdirSync(dir).filter((name) => name.endsWith('.json'));
      } catch {
        return [];
      }
      const docs: StoredTickerNews[] = [];
      for (const name of names) {
        const ticker = name.replace(/\.json$/, '');
        const doc = readDoc(ticker);
        if (doc) docs.push(doc);
      }
      return docs;
    },
    async load(ticker) {
      return readDoc(ticker);
    },
    async save(doc) {
      writeDoc(doc);
    },
    async merge(ticker, incoming, options) {
      const merged = mergeStoredItems(readDoc(ticker)?.items, incoming, options);
      writeDoc({ ticker, updatedAtMs: options.nowMs, items: merged.items });
      return merged;
    },
  };
}

interface FirestoreDocRef {
  get: () => Promise<{ exists: boolean; data: () => Record<string, unknown> | undefined }>;
  set: (data: Record<string, unknown>, options?: { merge?: boolean }) => Promise<unknown>;
}

/** Transaction di Firestore: solo `get` e `set`, quel che serve al merge. */
export interface FirestoreTransactionLike {
  get: (ref: FirestoreDocRef) => Promise<{
    exists: boolean;
    data: () => Record<string, unknown> | undefined;
  }>;
  set: (ref: FirestoreDocRef, data: Record<string, unknown>, options?: { merge?: boolean }) => void;
}

/** Sottoinsieme di Firestore usato qui: niente SDK completo, solo ciò che serve. */
export interface FirestoreLike {
  collection: (collectionPath: string) => {
    doc: (id: string) => FirestoreDocRef;
    get: () => Promise<{
      docs: Array<{ id: string; data: () => Record<string, unknown> | undefined }>;
    }>;
  };
  /**
   * Transazione: quando c'è, il merge è atomico. Firestore ritenta da solo in
   * caso di scrittura concorrente sullo stesso documento, quindi due istanze
   * che raccolgono lo stesso ticker finiscono una dopo l'altra e non perdono
   * notizie.
   */
  runTransaction?: <T>(fn: (tx: FirestoreTransactionLike) => Promise<T>) => Promise<T>;
}

export const NEWS_COLLECTION = '_system/news_v1';

export function createFirestoreNewsStore(firestore: FirestoreLike): NewsStorePort {
  const collection = () => firestore.collection(NEWS_COLLECTION);
  const toDoc = (id: string, data: Record<string, unknown> | undefined): StoredTickerNews | null => {
    if (!data) return null;
    const ticker = typeof data.ticker === 'string' ? data.ticker : id;
    const items = Array.isArray(data.items) ? (data.items as StoredNewsItem[]) : [];
    const updatedAtMs = typeof data.updatedAtMs === 'number' ? data.updatedAtMs : 0;
    return { ticker, updatedAtMs, items };
  };
  return {
    async loadAll() {
      const snap = await collection().get();
      const docs: StoredTickerNews[] = [];
      for (const doc of snap.docs) {
        const parsed = toDoc(doc.id, doc.data());
        if (parsed) docs.push(parsed);
      }
      return docs;
    },
    async load(ticker) {
      const snap = await collection().doc(ticker).get();
      if (!snap.exists) return null;
      return toDoc(ticker, snap.data());
    },
    async save(doc) {
      await collection()
        .doc(doc.ticker)
        .set({ ticker: doc.ticker, updatedAtMs: doc.updatedAtMs, items: doc.items }, { merge: true });
    },
    async merge(ticker, incoming, options) {
      const ref = collection().doc(ticker);
      const toWrite = (items: StoredNewsItem[]) =>
        ({ ticker, updatedAtMs: options.nowMs, items }) as Record<string, unknown>;

      if (firestore.runTransaction) {
        // Lettura e scrittura nella stessa transazione: se un'altra istanza ha
        // scritto nel frattempo, Firestore rilegge e riapplica il merge invece
        // di sovrascrivere la sua lista di notizie.
        return firestore.runTransaction(async (tx) => {
          const snap = await tx.get(ref);
          const current = snap.exists ? toDoc(ticker, snap.data()) : null;
          const merged = mergeStoredItems(current?.items, incoming, options);
          tx.set(ref, toWrite(merged.items), { merge: true });
          return merged;
        });
      }

      // Adapter senza transazioni (test o Firestore minimale): stessa forma del
      // documento, ma senza la garanzia atomica. Il chiamante lo sa.
      const snap = await ref.get();
      const current = snap.exists ? toDoc(ticker, snap.data()) : null;
      const merged = mergeStoredItems(current?.items, incoming, options);
      await ref.set(toWrite(merged.items), { merge: true });
      return merged;
    },
  };
}
