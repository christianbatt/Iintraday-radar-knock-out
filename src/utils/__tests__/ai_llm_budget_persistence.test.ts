/**
 * Test della persistenza del budget LLM per utente (2026-11-30).
 *
 * Il difetto che questi test chiudono: la finestra oraria viveva solo in
 * memoria, quindi un riavvio restituiva quota piena a tutti. Qui il file e'
 * reale (in `artifacts/`, rimosso a fine test), il tempo e' iniettato e nessuna
 * rete viene toccata.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import {
  AI_LLM_BUDGET_MAX_TRACKED_USERS,
  AI_LLM_BUDGET_STATE_VERSION,
  createPersistentAiLlmBudgetLedger,
  readAiLlmBudgetUsers,
  sanitizeAiLlmBudgetUsers,
  writeAiLlmBudgetUsers,
} from '../../server/aiLlmBudgetStore';

const TMP_DIR = path.join(process.cwd(), 'artifacts', '_tmp_budget_persistence');
const TMP_FILE = path.join(TMP_DIR, 'ai_llm_budget.json');

function freshPath(name: string): string {
  mkdirSync(TMP_DIR, { recursive: true });
  const file = path.join(TMP_DIR, name);
  rmSync(file, { force: true });
  rmSync(`${file}.tmp`, { force: true });
  return file;
}

test.after(() => {
  rmSync(TMP_DIR, { recursive: true, force: true });
});

test('P10-bis il conteggio sopravvive al riavvio e continua a bloccare', () => {
  let now = 1_000_000;
  const file = freshPath('restart.json');
  const options = { now: () => now, maxCallsPerRequest: 10, maxCallsPerUser: 2, userWindowMs: 60_000 };

  const first = createPersistentAiLlmBudgetLedger(file, options);
  assert.equal(first.openRequest('u1').tryConsume().ok, true);
  assert.equal(first.openRequest('u1').tryConsume().ok, true);
  assert.ok(existsSync(file), 'il file viene scritto al primo consumo');

  // "Riavvio": un registro nuovo che legge lo stesso file.
  const second = createPersistentAiLlmBudgetLedger(file, options);
  assert.equal(second.userCallsInWindow('u1'), 2);
  const denied = second.openRequest('u1').tryConsume();
  assert.equal(denied.ok, false);
  assert.equal(denied.ok === false && denied.scope, 'user');
  assert.equal(denied.ok === false && denied.limit, 2);

  // Un utente diverso resta libero: il file e' per utente, non globale.
  assert.equal(second.openRequest('u2').tryConsume().ok, true);

  // Dopo la finestra la quota torna anche dopo un riavvio.
  now += 60_001;
  const third = createPersistentAiLlmBudgetLedger(file, options);
  assert.equal(third.userCallsInWindow('u1'), 0, 'gli istanti vecchi vengono potati al caricamento');
  assert.equal(third.openRequest('u1').tryConsume().ok, true);
});

test('P10-bis file assente o corrotto: finestra vuota, nessuna eccezione', () => {
  const missing = freshPath('missing.json');
  assert.deepEqual(readAiLlmBudgetUsers(missing), {});
  assert.deepEqual(readAiLlmBudgetUsers(missing, { nowMs: 5 }), {});

  const broken = freshPath('broken.json');
  writeFileSync(broken, '{ non json', 'utf8');
  assert.deepEqual(readAiLlmBudgetUsers(broken), {});

  const wrongShape = freshPath('wrong.json');
  writeFileSync(wrongShape, JSON.stringify({ version: 999, users: { u1: [1] } }), 'utf8');
  assert.deepEqual(readAiLlmBudgetUsers(wrongShape), {}, 'versione diversa: file ignorato');

  const notAnObject = freshPath('array.json');
  writeFileSync(notAnObject, JSON.stringify([1, 2, 3]), 'utf8');
  assert.deepEqual(readAiLlmBudgetUsers(notAnObject), {});

  // Il registro su un file corrotto parte comunque e continua a funzionare.
  const ledger = createPersistentAiLlmBudgetLedger(broken, { maxCallsPerUser: 1 });
  assert.equal(ledger.openRequest('u1').tryConsume().ok, true);
});

test('P10-bis scrittura atomica: JSON valido, nessun file temporaneo residuo', () => {
  const file = freshPath('atomic.json');
  const ok = writeAiLlmBudgetUsers(file, { u1: [10, 20] }, { nowMs: 1000 });
  assert.equal(ok, true);
  assert.equal(existsSync(`${file}.tmp`), false);
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as {
    version: number;
    savedAtMs: number;
    windowMs: number;
    users: Record<string, number[]>;
  };
  assert.equal(parsed.version, AI_LLM_BUDGET_STATE_VERSION);
  assert.equal(parsed.savedAtMs, 1000);
  assert.ok(parsed.windowMs > 0);
  assert.deepEqual(parsed.users, { u1: [10, 20] });
});

test('P10-bis la sanitizzazione limita istanti, utenti e chiavi pericolose', () => {
  const nowMs = 10_000_000;
  const userWindowMs = 60_000;
  const users = {
    u1: [nowMs - 1, nowMs - 2, nowMs - 3, nowMs - userWindowMs - 1, 'x', Number.NaN],
    u2: [nowMs - 5],
    '  ': [nowMs - 1],
    '': [nowMs - 1],
    [`k${'x'.repeat(200)}`]: [nowMs - 1],
    __proto__: [nowMs - 1],
  };
  const clean = sanitizeAiLlmBudgetUsers(users, { nowMs, userWindowMs, maxCallsPerUser: 2 });
  assert.deepEqual(clean.u1, [nowMs - 2, nowMs - 1], 'tiene i due istanti piu recenti dentro finestra');
  assert.deepEqual(clean.u2, [nowMs - 5]);
  assert.equal(Object.keys(clean).length, 2);
  assert.equal(Object.hasOwn(clean, '__proto__'), false, 'chiave pericolosa scartata');
  assert.equal(({} as Record<string, unknown>).polluted, undefined, 'nessun inquinamento del prototipo');

  const many: Record<string, number[]> = {};
  for (let index = 0; index < 5; index += 1) many[`u${index}`] = [nowMs - 100 + index];
  const capped = sanitizeAiLlmBudgetUsers(many, { nowMs, userWindowMs, maxCallsPerUser: 2, maxTrackedUsers: 3 });
  assert.equal(Object.keys(capped).length, 3, 'tetto degli utenti tracciati');
  assert.deepEqual(Object.keys(capped).sort(), ['u2', 'u3', 'u4'], 'restano i piu recenti');

  assert.ok(AI_LLM_BUDGET_MAX_TRACKED_USERS >= 100, 'il tetto di default non e minuscolo');
});

test('P10-bis un file manomesso non blocca l utente oltre il tetto ne lo lascia senza quota', () => {
  const file = freshPath('tampered.json');
  const nowMs = 5_000_000;
  const userWindowMs = 60_000;
  // Molti istanti validi: la finestra viene troncata al tetto per utente.
  writeFileSync(
    file,
    JSON.stringify({
      version: AI_LLM_BUDGET_STATE_VERSION,
      savedAtMs: nowMs,
      windowMs: userWindowMs,
      users: { u1: Array.from({ length: 50 }, (_, index) => nowMs - userWindowMs + index) },
    }),
    'utf8'
  );
  const ledger = createPersistentAiLlmBudgetLedger(file, {
    now: () => nowMs,
    maxCallsPerRequest: 5,
    maxCallsPerUser: 3,
    userWindowMs,
  });
  assert.equal(ledger.userCallsInWindow('u1'), 3);
  const denied = ledger.openRequest('u1').tryConsume();
  assert.equal(denied.ok, false);
  assert.equal(denied.ok === false && denied.limit, 3);

  // Un istante nel futuro (orologio arretrato) non vale come consumo.
  writeFileSync(
    file,
    JSON.stringify({
      version: AI_LLM_BUDGET_STATE_VERSION,
      savedAtMs: nowMs,
      windowMs: userWindowMs,
      users: { u2: [nowMs + 10 * userWindowMs] },
    }),
    'utf8'
  );
  const future = createPersistentAiLlmBudgetLedger(file, {
    now: () => nowMs,
    maxCallsPerRequest: 5,
    maxCallsPerUser: 3,
    userWindowMs,
  });
  assert.equal(future.userCallsInWindow('u2'), 0);
});
