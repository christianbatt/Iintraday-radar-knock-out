/**
 * MISURA DELLA LATENZA AGGIUNTA DAL BUDGET LLM CONDIVISO (follow-up #3).
 *
 * Il follow-up #3 aveva un criterio di stop dichiarato: "se Firestore aggiunge
 * latenza al percorso caldo". Qui si misura cosa e' misurabile in questo
 * ambiente, e si dichiara cosa non lo e'.
 *
 * Misure:
 * 1. `local_only` — `tryReserve()` senza store condiviso (baseline del ledger
 *    locale persistente, che include la scrittura del file).
 * 2. `shared_memory_adapter` — `reserveSharedLlmBudget` con un adapter
 *    transazionale in memoria: e' il costo del NOSTRO codice (sanitizzazione,
 *    decisione, wrapper, timer), non il round-trip Firestore.
 * 3. `wrapper_shared` — lo stesso passaggio attraverso `tryReserve()`, quindi
 *    include il wrapper del budget di richiesta e lo specchio locale.
 * 4. `timeout_path` — un adapter che non risponde mai: misura il costo del
 *    degrado fail-open (attesa del timeout + decisione locale).
 *
 * 5. `firestore` — solo con `--firestore`: transazione reale su un documento di
 *    prova (uid dedicato, cancellato alla fine). Progetto e database si
 *    risolvono con la stessa precedenza di `server.ts`
 *    (`src/server/firebaseTarget.ts`), incluso `firebase-applet-config.json`.
 *
 * In questo ambiente non ci sono credenziali Firebase
 * (`GOOGLE_APPLICATION_CREDENTIALS`, `FIREBASE_*`) ne' un emulator: il report lo
 * dichiara con `firestore.measured = false` e il motivo, invece di inventare un
 * numero. Con le credenziali si rilancia con `--firestore` e il p95 misurato e'
 * il criterio di stop del follow-up #3.
 *
 * Uso:
 *   npx tsx scripts/ai_budget_latency.ts
 *   npx tsx scripts/ai_budget_latency.ts --n=500
 *   npx tsx scripts/ai_budget_latency.ts --json
 *   npx tsx scripts/ai_budget_latency.ts --firestore --n=100
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  createPersistentAiLlmBudgetLedger,
  createSharedAwareRequestBudget,
  openPersistentAiLlmRequest,
  resetAiLlmBudgetSharedStatsForTest,
} from '../src/server/aiLlmBudgetStore';
import {
  aiLlmBudgetSharedDocPath,
  reserveSharedLlmBudget,
  type AiLlmBudgetSharedAdapter,
  type AiLlmBudgetTransaction,
} from '../src/server/aiLlmBudgetShared';
import { createAdminFirestoreAdapter } from '../src/server/shadowFirestoreSync';
import {
  FIREBASE_APPLET_CONFIG_FILE,
  resolveFirebaseTarget,
} from '../src/server/firebaseTarget';

const REPORT_PATH = 'artifacts/audit/ai-budget-latency-2026-11-30.json';

interface Stats {
  n: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
  mean: number;
}

function argValue(name: string): string | null {
  const prefix = `--${name}=`;
  const hit = process.argv.find((arg) => arg.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : null;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

function stats(samples: number[]): Stats {
  const sorted = [...samples].sort((a, b) => a - b);
  const mean = samples.reduce((acc, value) => acc + value, 0) / samples.length;
  return {
    n: samples.length,
    p50: +percentile(sorted, 50).toFixed(3),
    p95: +percentile(sorted, 95).toFixed(3),
    p99: +percentile(sorted, 99).toFixed(3),
    max: +Math.max(...samples).toFixed(3),
    mean: +mean.toFixed(3),
  };
}

function memoryAdapter(): AiLlmBudgetSharedAdapter {
  const docs = new Map<string, Record<string, unknown>>();
  let chain: Promise<unknown> = Promise.resolve();
  return {
    runTransaction<T>(fn: (tx: AiLlmBudgetTransaction) => Promise<T>): Promise<T> {
      const run = async (): Promise<T> => {
        const writes: Array<{ path: string; data: Record<string, unknown> }> = [];
        const tx: AiLlmBudgetTransaction = {
          async get(docPath: string) {
            const doc = docs.get(docPath);
            return doc ? JSON.parse(JSON.stringify(doc)) : null;
          },
          set(docPath: string, data: Record<string, unknown>) {
            writes.push({ path: docPath, data: JSON.parse(JSON.stringify(data)) });
          },
        };
        const out = await fn(tx);
        for (const write of writes) docs.set(write.path, write.data);
        return out;
      };
      const result = chain.then(run, run);
      chain = result.then(
        () => undefined,
        () => undefined
      );
      return result;
    },
  };
}

function hangingAdapter(): AiLlmBudgetSharedAdapter {
  return { runTransaction: () => new Promise(() => {}) };
}

interface FirestoreMeasurement {
  measured: boolean;
  reason: string;
  projectId?: string;
  databaseId?: string;
  projectIdSource?: string;
  databaseIdSource?: string;
  configFileFound?: boolean;
  configFileError?: string | null;
  coldTransactionMs?: number;
  samples?: Stats;
  cleanup?: string;
}

function firebaseTarget() {
  return resolveFirebaseTarget({
    env: process.env,
    configPath: path.join(process.cwd(), FIREBASE_APPLET_CONFIG_FILE),
  });
}

/**
 * Misura il round-trip di una transazione Firestore reale.
 *
 * Va attivata con `--firestore` e richiede credenziali ADC
 * (`GOOGLE_APPLICATION_CREDENTIALS`, Workload Identity o `gcloud auth
 * application-default login`) piu' il progetto. Usa un uid di prova unico, non
 * tocca documenti di utenti reali, e cancella il proprio documento alla fine.
 * Non lancia: ogni impedimento diventa `measured: false` con il motivo.
 */
async function measureFirestore(n: number): Promise<FirestoreMeasurement> {
  if (!process.argv.includes('--firestore')) {
    return {
      measured: false,
      reason:
        'modalita\' Firestore non attiva: rilanciare con --firestore quando ci sono credenziali ADC e un progetto.',
    };
  }
  const target = firebaseTarget();
  const projectId = target.projectId;
  if (!projectId) {
    return {
      measured: false,
      reason:
        'nessun progetto Firebase: variabili FIREBASE_PROJECT_ID / GOOGLE_CLOUD_PROJECT / GCLOUD_PROJECT / VITE_FIREBASE_PROJECT_ID assenti e firebase-applet-config.json non utilizzabile.' +
        (target.configFileError ? ` (${target.configFileError})` : ''),
    };
  }
  const databaseId = target.databaseId;
  const uid = `latency-probe-${process.pid}-${Date.now()}`;
  const docPath = aiLlmBudgetSharedDocPath(uid);
  let cleanup: string | undefined;

  try {
    const { getApps, initializeApp } = await import('firebase-admin/app');
    const { getFirestore } = await import('firebase-admin/firestore');
    const app =
      getApps().find((candidate) => candidate.name === 'ai-budget-latency-probe') ??
      initializeApp({ projectId }, 'ai-budget-latency-probe');
    const firestore = getFirestore(app, databaseId);
    const shadowAdapter = createAdminFirestoreAdapter(firestore);
    if (!shadowAdapter.runTransaction) {
      return {
        measured: false,
        reason: 'l\'adapter Firestore creato non espone runTransaction: misura impossibile.',
        projectId,
        databaseId,
      };
    }
    const adapter: AiLlmBudgetSharedAdapter = {
      runTransaction: shadowAdapter.runTransaction.bind(shadowAdapter),
    };

    // Transazione a freddo: include la prima connessione e la creazione del doc.
    const coldStart = performance.now();
    const cold = await reserveSharedLlmBudget(adapter, uid, {
      maxCallsPerUser: n + 10,
      windowMs: 60 * 60 * 1000,
    });
    const coldTransactionMs = +(performance.now() - coldStart).toFixed(3);
    if (cold === null) {
      return {
        measured: false,
        reason:
          'la transazione a freddo non ha risposto: credenziali assenti/non valide, progetto errato o rete bloccata.',
        projectId,
        databaseId,
      };
    }

    const samples: number[] = [];
    for (let i = 0; i < n; i += 1) {
      const t0 = performance.now();
      const decision = await reserveSharedLlmBudget(adapter, uid, {
        maxCallsPerUser: n + 10,
        windowMs: 60 * 60 * 1000,
      });
      samples.push(performance.now() - t0);
      if (decision === null) {
        return {
          measured: false,
          reason: 'una transazione a caldo non ha risposto: misura interrotta.',
          projectId,
          databaseId,
          coldTransactionMs,
        };
      }
    }

    try {
      await firestore.doc(docPath).delete();
      cleanup = 'documento di prova eliminato';
    } catch (error) {
      cleanup = `documento di prova non eliminato: ${error instanceof Error ? error.message : String(error)}`;
    }

    return {
      measured: true,
      reason: 'transazione reale Firestore su un documento di prova dedicato',
      projectId,
      databaseId,
      projectIdSource: target.projectIdSource,
      databaseIdSource: target.databaseIdSource,
      configFileFound: target.configFileFound,
      configFileError: target.configFileError,
      coldTransactionMs,
      samples: stats(samples),
      cleanup,
    };
  } catch (error) {
    return {
      measured: false,
      reason: `inizializzazione Firestore non riuscita: ${error instanceof Error ? error.message : String(error)}`,
      projectId,
      databaseId,
    };
  }
}

function freshLedger(tmpDir: string, name: string, n: number) {
  return createPersistentAiLlmBudgetLedger(path.join(tmpDir, `${name}.json`), {
    maxCallsPerRequest: n + 10,
    maxCallsPerUser: n + 10,
    userWindowMs: 60 * 60 * 1000,
  });
}

async function main(): Promise<void> {
  const n = Math.max(20, Math.min(2000, Number(argValue('n') ?? '300') || 300));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-budget-latency-'));
  try {
    resetAiLlmBudgetSharedStatsForTest();
    const adapter = memoryAdapter();
    let localOnly: Stats;
    let sharedMemory: Stats;
    let wrapperShared: Stats;
    let timeoutPath: Stats;

    // 1. Baseline: solo ledger locale.
    {
      const ledger = freshLedger(tmpDir, 'local', n);
      const budget = openPersistentAiLlmRequest('latency-local', {
        adapter: null,
        localLedger: ledger,
        maxCallsPerRequest: n + 10,
        maxCallsPerUser: n + 10,
      });
      const samples: number[] = [];
      for (let i = 0; i < n; i += 1) {
        const t0 = performance.now();
        await budget.tryReserve();
        samples.push(performance.now() - t0);
      }
      localOnly = stats(samples);
    }

    // 2. reserveSharedLlmBudget con adapter in memoria (costo del nostro codice).
    {
      const samples: number[] = [];
      for (let i = 0; i < n; i += 1) {
        const t0 = performance.now();
        await reserveSharedLlmBudget(adapter, 'latency-shared', {
          maxCallsPerUser: n + 10,
          windowMs: 60 * 60 * 1000,
        });
        samples.push(performance.now() - t0);
      }
      sharedMemory = stats(samples);
    }

    // 3. Percorso completo tryReserve con store condiviso.
    {
      const ledger = freshLedger(tmpDir, 'wrapper', n);
      const budget = createSharedAwareRequestBudget(
        ledger.openRequest('latency-wrapper'),
        'latency-wrapper',
        {
          adapter,
          localLedger: ledger,
          maxCallsPerRequest: n + 10,
          maxCallsPerUser: n + 10,
          userWindowMs: 60 * 60 * 1000,
        }
      );
      const samples: number[] = [];
      for (let i = 0; i < n; i += 1) {
        const t0 = performance.now();
        await budget.tryReserve();
        samples.push(performance.now() - t0);
      }
      wrapperShared = stats(samples);
    }

    // 4. Degrado fail-open: adapter che non risponde, timeout dichiarato.
    {
      const ledger = freshLedger(tmpDir, 'timeout', 5);
      const budget = openPersistentAiLlmRequest('latency-timeout', {
        adapter: hangingAdapter(),
        localLedger: ledger,
        maxCallsPerRequest: 5,
        maxCallsPerUser: 5,
      });
      const samples: number[] = [];
      for (let i = 0; i < 3; i += 1) {
        // Il timer del timeout in produzione e' `unref()` (non tiene vivo il
        // processo): qui serve un keep-alive, altrimenti Node uscirebbe prima
        // che il degrado si misuri.
        const keepAlive = setTimeout(() => {}, 5_000);
        const t0 = performance.now();
        const decision = await budget.tryReserve();
        samples.push(performance.now() - t0);
        clearTimeout(keepAlive);
        if (!decision.ok) throw new Error('fallback inatteso: il ledger locale deve concedere');
      }
      timeoutPath = stats(samples);
    }

    const report = {
      version: 1,
      generatedAt: new Date().toISOString(),
      iterations: n,
      unit: 'millisecondi',
      what: {
        local_only:
          'tryReserve con solo ledger locale persistente (include la scrittura del file a ogni consumo).',
        shared_memory_adapter:
          'reserveSharedLlmBudget con adapter transazionale in memoria: costo del nostro codice, NON del round-trip Firestore.',
        wrapper_shared:
          'tryReserve completo con store condiviso in memoria: wrapper del budget di richiesta + specchio locale.',
        timeout_path:
          'adapter che non risponde: attesa del timeout (1.5 s) + fallback locale. E\' il caso peggiore dichiarato.',
        firestore:
          'transazione reale su Firestore (solo con --firestore e credenziali): e\' il numero che chiude il criterio di stop del follow-up #3. Progetto e database si risolvono come in server.ts, incluso firebase-applet-config.json.',
      },
      results: { local_only: localOnly, shared_memory_adapter: sharedMemory, wrapper_shared: wrapperShared, timeout_path: timeoutPath },
      firestore: await measureFirestore(n),
    };

    fs.mkdirSync(path.dirname(REPORT_PATH), { recursive: true });
    fs.writeFileSync(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

    if (process.argv.includes('--json')) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      const print = (label: string, value: Stats) =>
        console.log(
          `${label.padEnd(26)} n=${String(value.n).padStart(4)}  p50=${value.p50.toFixed(3)}ms  p95=${value.p95.toFixed(3)}ms  p99=${value.p99.toFixed(3)}ms  max=${value.max.toFixed(3)}ms`
        );
      print('local_only', localOnly);
      print('shared_memory_adapter', sharedMemory);
      print('wrapper_shared', wrapperShared);
      print('timeout_path', timeoutPath);
      const fsReport = report.firestore;
      if (fsReport.measured && fsReport.samples) {
        console.log(
          `firestore_reale           n=${fsReport.samples.n}  p50=${fsReport.samples.p50.toFixed(3)}ms  p95=${fsReport.samples.p95.toFixed(3)}ms  p99=${fsReport.samples.p99.toFixed(3)}ms  max=${fsReport.samples.max.toFixed(3)}ms  freddo=${fsReport.coldTransactionMs?.toFixed(3)}ms`
        );
      } else {
        console.log(`firestore reale: NON misurato — ${fsReport.reason}`);
      }
      console.log(`report: ${REPORT_PATH}`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
