/**
 * Test del budget LLM condiviso fra istanze (follow-up #3, 2026-11-30).
 *
 * Il difetto che questi test chiudono: il tetto orario era per processo (prima
 * in RAM, poi su file locale), quindi due istanze vedevano `60 + 60` chiamate.
 * Qui l'adapter e' in memoria con transazione serializzata: nessuna rete, nessun
 * Firestore reale, tempo iniettato.
 *
 * Si verifica anche il degrado: se lo store condiviso non risponde, il budget
 * ricade sul ledger locale (fail-open) e lo conta, invece di bloccare il desk.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createAiLlmBudgetLedger } from '../../server/aiLlmBudget';
import {
  decideSharedBudgetWindow,
  reserveSharedLlmBudget,
  sanitizeSharedBudgetCalls,
  aiLlmBudgetSharedDocPath,
  type AiLlmBudgetSharedAdapter,
  type AiLlmBudgetTransaction,
} from '../../server/aiLlmBudgetShared';
import {
  aiLlmBudgetSharedStats,
  createPersistentAiLlmBudgetLedger,
  createSharedAwareRequestBudget,
  isSharedLlmBudgetEnabled,
  openPersistentAiLlmRequest,
  resetAiLlmBudgetSharedStatsForTest,
} from '../../server/aiLlmBudgetStore';

function deepCopy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** Adapter in memoria: una transazione alla volta, come Firestore. */
function memoryAdapter(): {
  docs: Map<string, Record<string, unknown>>;
  adapter: AiLlmBudgetSharedAdapter;
  calls: () => number;
} {
  const docs = new Map<string, Record<string, unknown>>();
  let chain: Promise<unknown> = Promise.resolve();
  let calls = 0;
  const adapter: AiLlmBudgetSharedAdapter = {
    runTransaction<T>(fn: (tx: AiLlmBudgetTransaction) => Promise<T>): Promise<T> {
      calls += 1;
      const run = async (): Promise<T> => {
        const writes: Array<{ path: string; data: Record<string, unknown> }> = [];
        const tx: AiLlmBudgetTransaction = {
          async get(docPath: string) {
            const doc = docs.get(docPath);
            return doc ? deepCopy(doc) : null;
          },
          set(docPath: string, data: Record<string, unknown>) {
            writes.push({ path: docPath, data: deepCopy(data) });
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
  return { docs, adapter, calls: () => calls };
}

const tmpDirs: string[] = [];

function freshLedgerPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v1budgetshared-'));
  tmpDirs.push(dir);
  return path.join(dir, 'ai_llm_budget.json');
}

function localLedger(now: () => number, maxCallsPerUser: number) {
  return createPersistentAiLlmBudgetLedger(freshLedgerPath(), {
    now,
    maxCallsPerRequest: 100,
    maxCallsPerUser,
    userWindowMs: 60_000,
  });
}

test.after(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

test.beforeEach(() => {
  resetAiLlmBudgetSharedStatsForTest();
});

// --- 1. Decisione pura sulla finestra ---------------------------------------

test('finestra condivisa: pota gli istanti vecchi, rifiuta quelli futuri e taglia al tetto', () => {
  const nowMs = 1_000_000;
  const windowMs = 60_000;
  const calls = [nowMs - 1, nowMs - 2, nowMs - windowMs - 1, nowMs + 5_000, 'x', Number.NaN];

  const clean = sanitizeSharedBudgetCalls(calls, { nowMs, windowMs, maxCallsPerUser: 5 });
  assert.deepEqual(clean, [nowMs - 2, nowMs - 1], 'fuori finestra e futuro scartati');

  const allowed = decideSharedBudgetWindow({ calls: [nowMs - 10], nowMs, windowMs, maxCallsPerUser: 3 });
  assert.deepEqual(allowed.decision, { ok: true });
  assert.deepEqual(allowed.calls, [nowMs - 10, nowMs]);

  const denied = decideSharedBudgetWindow({
    calls: [nowMs - 3, nowMs - 2, nowMs - 1],
    nowMs,
    windowMs,
    maxCallsPerUser: 3,
  });
  assert.deepEqual(denied.decision, { ok: false, scope: 'user', limit: 3 });
  assert.deepEqual(denied.calls, [nowMs - 3, nowMs - 2, nowMs - 1], 'il rifiuto non scrive un consumo');

  const malformed = decideSharedBudgetWindow({ calls: 'non un array', nowMs, windowMs, maxCallsPerUser: 2 });
  assert.deepEqual(malformed.decision, { ok: true });
  assert.deepEqual(malformed.calls, [nowMs]);
});

test('id del documento: hash stabile, nessun uid nel path', () => {
  const docPath = aiLlmBudgetSharedDocPath('utente/con/slash');
  assert.match(docPath, /^_system\/ai_llm_budget\/users\/[0-9a-f]{64}$/);
  assert.equal(docPath, aiLlmBudgetSharedDocPath('utente/con/slash'), 'stesso uid, stesso doc');
  assert.equal(docPath.includes('utente'), false, 'nessun uid in chiaro');
});

// --- 2. Tetto valido fra istanze -------------------------------------------

test('due istanze condividono lo stesso tetto: la quarta chiamata e\' negata a entrambe', async () => {
  const { adapter } = memoryAdapter();
  let now = 5_000_000;
  const options = { nowMs: now, maxCallsPerUser: 3, windowMs: 60_000 };

  // Due "istanze" diverse, stesso store condiviso.
  for (let index = 0; index < 3; index += 1) {
    const decision = await reserveSharedLlmBudget(adapter, 'u1', { ...options, nowMs: now });
    assert.deepEqual(decision, { ok: true });
  }
  const denied = await reserveSharedLlmBudget(adapter, 'u1', { ...options, nowMs: now });
  assert.deepEqual(denied, { ok: false, scope: 'user', limit: 3 });

  // Un altro utente resta libero.
  assert.deepEqual(await reserveSharedLlmBudget(adapter, 'u2', { ...options, nowMs: now }), { ok: true });

  // Dopo la finestra la quota torna.
  now += 60_001;
  assert.deepEqual(await reserveSharedLlmBudget(adapter, 'u1', { ...options, nowMs: now }), { ok: true });
});

test('richieste concorrenti: esattamente il tetto viene concesso, non di piu\'', async () => {
  const { adapter } = memoryAdapter();
  const nowMs = 7_000_000;
  const decisions = await Promise.all(
    Array.from({ length: 10 }, () =>
      reserveSharedLlmBudget(adapter, 'u3', { nowMs, maxCallsPerUser: 5, windowMs: 60_000 })
    )
  );
  assert.equal(decisions.filter((d) => d?.ok === true).length, 5);
  assert.equal(decisions.filter((d) => d?.ok === false).length, 5);
});

// --- 3. Fail-open -----------------------------------------------------------

test('store che lancia: reserve ritorna null (il chiamante ricade sul locale)', async () => {
  const broken: AiLlmBudgetSharedAdapter = {
    runTransaction: async () => {
      throw new Error('firestore down');
    },
  };
  assert.equal(await reserveSharedLlmBudget(broken, 'u1', { nowMs: 1 }), null);
  assert.equal(await reserveSharedLlmBudget(null, 'u1', { nowMs: 1 }), null);
});

test('store che non risponde entro il timeout: reserve ritorna null', async () => {
  const hanging: AiLlmBudgetSharedAdapter = {
    runTransaction: () => new Promise(() => {}),
  };
  const started = Date.now();
  const decision = await reserveSharedLlmBudget(hanging, 'u1', { nowMs: 1, timeoutMs: 25 });
  assert.equal(decision, null);
  assert.ok(Date.now() - started < 1000, 'il timeout non lascia la chiamata appesa');
});

// --- 4. Budget della richiesta ---------------------------------------------

test('budget condiviso attivo: il rifiuto dello store arriva alla chiamata e il locale resta intatto', async () => {
  const { adapter } = memoryAdapter();
  let now = 9_000_000;
  const ledger = localLedger(() => now, 2);
  const options = {
    adapter,
    localLedger: ledger,
    now: () => now,
    maxCallsPerUser: 2,
    maxCallsPerRequest: 10,
    userWindowMs: 60_000,
  };

  // Due "istanze" con budget distinti ma stesso store.
  const instanceA = openPersistentAiLlmRequest('u9', options);
  const instanceB = openPersistentAiLlmRequest('u9', options);
  assert.deepEqual(await instanceA.tryReserve(), { ok: true });
  assert.deepEqual(await instanceB.tryReserve(), { ok: true });

  const denied = await instanceA.tryReserve();
  assert.deepEqual(denied, { ok: false, scope: 'user', limit: 2 });
  assert.equal(aiLlmBudgetSharedStats().denied, 1);

  now += 60_001;
  assert.deepEqual(await instanceA.tryReserve(), { ok: true });
});

test('budget condiviso non disponibile: fallback sul ledger locale, contato', async () => {
  const broken: AiLlmBudgetSharedAdapter = {
    runTransaction: async () => {
      throw new Error('firestore down');
    },
  };
  const now = 11_000_000;
  const ledger = localLedger(() => now, 2);
  const budget = openPersistentAiLlmRequest('u10', {
    adapter: broken,
    localLedger: ledger,
    now: () => now,
    maxCallsPerUser: 2,
    maxCallsPerRequest: 10,
    userWindowMs: 60_000,
  });

  assert.deepEqual(await budget.tryReserve(), { ok: true });
  assert.deepEqual(await budget.tryReserve(), { ok: true });
  const denied = await budget.tryReserve();
  assert.deepEqual(denied, { ok: false, scope: 'user', limit: 2 });
  assert.equal(aiLlmBudgetSharedStats().fallback, 3);
  assert.equal(ledger.userCallsInWindow('u10'), 2);
});

test('tetto per richiesta: vale anche quando lo store concede', async () => {
  const { adapter } = memoryAdapter();
  const now = 13_000_000;
  const budget = openPersistentAiLlmRequest('u11', {
    adapter,
    localLedger: localLedger(() => now, 100),
    now: () => now,
    maxCallsPerUser: 100,
    maxCallsPerRequest: 2,
    userWindowMs: 60_000,
  });
  assert.deepEqual(await budget.tryReserve(), { ok: true });
  assert.deepEqual(await budget.tryReserve(), { ok: true });
  assert.deepEqual(await budget.tryReserve(), { ok: false, scope: 'request', limit: 2 });
  assert.equal(budget.used(), 2);
});

test('uid null (percorsi automatici): solo ledger locale, nessuna transazione', async () => {
  const { adapter, calls } = memoryAdapter();
  const now = 15_000_000;
  const budget = openPersistentAiLlmRequest(null, {
    adapter,
    localLedger: localLedger(() => now, 100),
    now: () => now,
    maxCallsPerUser: 100,
    maxCallsPerRequest: 3,
    userWindowMs: 60_000,
  });
  assert.deepEqual(await budget.tryReserve(), { ok: true });
  assert.equal(calls(), 0, 'nessuno store condiviso per uid null');
});

test('un permesso condiviso tiene caldo il fallback locale', async () => {
  const { adapter } = memoryAdapter();
  const now = 17_000_000;
  const ledger = localLedger(() => now, 5);
  const budget = openPersistentAiLlmRequest('u12', {
    adapter,
    localLedger: ledger,
    now: () => now,
    maxCallsPerUser: 5,
    maxCallsPerRequest: 10,
    userWindowMs: 60_000,
  });
  await budget.tryReserve();
  assert.equal(ledger.userCallsInWindow('u12'), 1, 'il consumo condiviso viene rispecchiato in locale');
});

test('flag di emergenza: con AI_LLM_BUDGET_SHARED=0 si usa solo il ledger locale', async () => {
  const { adapter, calls } = memoryAdapter();
  const now = 19_000_000;
  const budget = openPersistentAiLlmRequest('u13', {
    env: { AI_LLM_BUDGET_SHARED: '0' },
    adapter,
    localLedger: localLedger(() => now, 100),
    now: () => now,
    maxCallsPerRequest: 10,
    userWindowMs: 60_000,
  });
  assert.deepEqual(await budget.tryReserve(), { ok: true });
  assert.equal(calls(), 0);
  assert.equal(isSharedLlmBudgetEnabled({}), true, 'acceso di default');
  assert.equal(isSharedLlmBudgetEnabled({ AI_LLM_BUDGET_SHARED: ' false ' }), false);
  assert.equal(isSharedLlmBudgetEnabled({ AI_LLM_BUDGET_SHARED: '1' }), true);
});

test('budget locale puro: tryReserve e tryConsume consumano lo stesso contatore', async () => {
  const ledger = createAiLlmBudgetLedger({ maxCallsPerRequest: 2, maxCallsPerUser: 100 });
  const budget = ledger.openRequest('u14');
  assert.deepEqual(await budget.tryReserve(), { ok: true });
  assert.equal(budget.tryConsume().ok, true);
  assert.equal(budget.used(), 2);
  assert.deepEqual(await budget.tryReserve(), { ok: false, scope: 'request', limit: 2 });
});

test('il wrapper non tocca lo store condiviso con un tetto di richiesta gia\' superato', async () => {
  const { adapter, calls } = memoryAdapter();
  const now = 21_000_000;
  const budget = createSharedAwareRequestBudget(
    createAiLlmBudgetLedger({ maxCallsPerRequest: 1, maxCallsPerUser: 100 }).openRequest('u15'),
    'u15',
    { adapter, now: () => now, maxCallsPerRequest: 1 }
  );
  assert.deepEqual(await budget.tryReserve(), { ok: true });
  assert.equal(calls(), 1);
  assert.deepEqual(await budget.tryReserve(), { ok: false, scope: 'request', limit: 1 });
  assert.equal(calls(), 1, 'oltre il tetto per richiesta nessuna nuova transazione');
});
