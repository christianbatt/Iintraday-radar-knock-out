/**
 * Fase 3.3 — coda di approvazione ML. Solo file temporanei, nessun server.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  approveApprovalItem,
  bulkApproveItems,
  bulkRejectItems,
  cleanupExpiredItems,
  computeApprovalStats,
  createApprovalQueue,
  loadApprovalHistory,
  loadApprovalQueue,
  loadApprovalNotifications,
  pendingApprovalItems,
  rejectApprovalItem,
} from '../mlApprovalWorkflow';
import { parseLLMDirectives } from '../llmProposalParser';
import { DEFAULT_SYSTEM_PARAMETERS } from '../calculator';
import type { ApprovalQueueItem } from '../mlApprovalWorkflow';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ml-approval-'));
const queuePath = path.join(dir, 'queue.json');
const historyPath = path.join(dir, 'history.json');
const notificationsPath = path.join(dir, 'notifications.jsonl');
const params = { ...DEFAULT_SYSTEM_PARAMETERS };
const paths = { queuePath, historyPath, notificationsPath };
const proposals = parseLLMDirectives(['imposta minScore a 44', 'alza RVOL US a 1.3'], params);

try {
  // ---- 1. Coda creata da proposte, con audit e notifica.
  const created = createApprovalQueue(proposals.slice(), { ...paths, userId: 'u1' });
  assert.equal(created.queued, 2);
  assert.equal(created.skipped, 0);
  const queue = loadApprovalQueue(queuePath);
  assert.equal(queue.length, 2);
  assert.ok(queue.every((item) => item.status === 'PENDING_APPROVAL'));
  assert.ok(queue.every((item) => item.userId === 'u1'));
  assert.ok(queue.every((item) => Date.parse(item.expiresAt) > Date.parse(item.createdAt)));
  assert.equal(loadApprovalHistory(historyPath).filter((entry) => entry.action === 'CREATED').length, 2);
  assert.equal(loadApprovalNotifications(notificationsPath).length, 2);
  assert.equal(pendingApprovalItems(queuePath).length, 2);

  // ---- 2. Duplicato: non entra due volte.
  const duplicate = createApprovalQueue(proposals.slice(), { ...paths, userId: 'u1' });
  assert.equal(duplicate.queued, 0);
  assert.equal(duplicate.skipped, 2);
  assert.equal(loadApprovalQueue(queuePath).length, 2);

  // ---- 3. Confidenza sotto soglia: scartata.
  const strict = createApprovalQueue(proposals.slice(), { ...paths, userId: 'u2', minConfidence: 0.95 });
  assert.equal(strict.queued, 0);
  assert.equal(strict.skipped, 2);

  // ---- 4. Approvazione: applica con l'applier passato e scrive lo storico.
  let appliedUser = '';
  let appliedKey = '';
  const firstId = queue[0].id;
  const approved = approveApprovalItem(firstId, {
    ...paths,
    actor: 'tester',
    apply: (userId, corrections) => {
      appliedUser = userId;
      appliedKey = String(corrections[0]?.parameterKey);
      return { applied: corrections.length, rejected: 0, version: 7 };
    },
  });
  assert.equal(approved.success, true);
  assert.equal(approved.version, 7);
  assert.equal(appliedUser, 'u1');
  assert.equal(appliedKey, queue[0].parameterKey);
  const afterApprove = loadApprovalQueue(queuePath).find((item) => item.id === firstId) as ApprovalQueueItem;
  assert.equal(afterApprove.status, 'APPLIED');
  assert.equal(afterApprove.appliedVersion, 7);
  assert.equal(afterApprove.decidedBy, 'tester');
  const history = loadApprovalHistory(historyPath);
  assert.ok(history.some((entry) => entry.itemId === firstId && entry.action === 'APPLIED' && entry.version === 7));
  assert.ok(history.some((entry) => entry.itemId === firstId && entry.action === 'APPROVED'));

  // ---- 5. Applicazione fallita: la voce resta APPROVED con l'errore.
  const secondId = queue[1].id;
  const failing = approveApprovalItem(secondId, {
    ...paths,
    actor: 'tester',
    apply: () => {
      throw new Error('stato assente');
    },
  });
  assert.equal(failing.success, false);
  assert.equal(failing.error, 'stato assente');
  const afterFailure = loadApprovalQueue(queuePath).find((item) => item.id === secondId) as ApprovalQueueItem;
  assert.equal(afterFailure.status, 'APPROVED');
  assert.equal(afterFailure.error, 'stato assente');
  assert.ok(loadApprovalHistory(historyPath).some((entry) => entry.itemId === secondId && entry.action === 'FAILED'));

  // ---- 6. Rifiuto: nessuna applicazione, motivo registrato.
  const third = createApprovalQueue(parseLLMDirectives(['imposta gap EU a 0.8'], params), {
    ...paths,
    userId: 'u1',
  }).items.at(-1) as ApprovalQueueItem;
  const rejected = rejectApprovalItem(third.id, { ...paths, actor: 'tester', reason: 'Troppo rischioso' });
  assert.equal(rejected.success, true);
  const afterReject = loadApprovalQueue(queuePath).find((item) => item.id === third.id) as ApprovalQueueItem;
  assert.equal(afterReject.status, 'REJECTED');
  assert.equal(afterReject.decisionReason, 'Troppo rischioso');
  assert.equal(rejectApprovalItem(third.id, paths).success, false, 'una voce già decisa non si rifiuta di nuovo');

  // ---- 7. Bulk: approva e rifiuta più voci.
  const bulkSource = createApprovalQueue(
    parseLLMDirectives(['imposta minScore a 52', 'imposta target 1 a 2.5', 'alza RVOL a 1.2'], params),
    { ...paths, userId: 'u3' }
  );
  const bulkIds = bulkSource.items.filter((item) => item.userId === 'u3').map((item) => item.id);
  assert.equal(bulkIds.length, 3);
  const bulkOk = bulkApproveItems(bulkIds.slice(0, 2), {
    ...paths,
    actor: 'tester',
    apply: (_userId, corrections) => ({ applied: corrections.length, rejected: 0, version: 9 }),
  });
  assert.equal(bulkOk.applied, 2);
  assert.equal(bulkOk.failed, 0);
  assert.equal(bulkOk.newVersion, 9);
  const bulkNo = bulkRejectItems([bulkIds[2]], { ...paths, actor: 'tester', reason: 'Bulk' });
  assert.equal(bulkNo.rejected, 1);
  assert.equal(bulkNo.failed, 0);

  // ---- 8. Scadenza: una voce vecchia diventa EXPIRED.
  const fresh = createApprovalQueue(parseLLMDirectives(['imposta target 2 a 4.5'], params), {
    ...paths,
    userId: 'u4',
  }).items.at(-1) as ApprovalQueueItem;
  const raw = JSON.parse(fs.readFileSync(queuePath, 'utf8')) as ApprovalQueueItem[];
  const victim = raw.find((item) => item.id === fresh.id);
  assert.ok(victim && victim.status === 'PENDING_APPROVAL', 'serve una voce ancora in attesa');
  victim.expiresAt = new Date(Date.now() - 3_600_000).toISOString();
  fs.writeFileSync(queuePath, JSON.stringify(raw, null, 2), 'utf8');
  const cleanup = cleanupExpiredItems({ ...paths });
  assert.equal(cleanup.expired, 1);
  assert.equal(
    (loadApprovalQueue(queuePath).find((item) => item.id === victim.id) as ApprovalQueueItem).status,
    'EXPIRED'
  );
  assert.equal(cleanupExpiredItems({ ...paths }).expired, 0, 'idempotente');
  assert.ok(loadApprovalHistory(historyPath).some((entry) => entry.action === 'EXPIRED'));

  // ---- 9. Dry-run: nessun file scritto.
  const dryDir = path.join(dir, 'dry');
  const dry = createApprovalQueue(proposals.slice(), {
    queuePath: path.join(dryDir, 'q.json'),
    historyPath: path.join(dryDir, 'h.json'),
    notificationsPath: path.join(dryDir, 'n.jsonl'),
    dryRun: true,
  });
  assert.equal(dry.queued, 2, 'il conteggio si vede anche in dry-run');
  assert.equal(fs.existsSync(dryDir), false, 'dry-run non crea file');

  // ---- 10. Conteggi finali.
  const stats = computeApprovalStats(paths);
  assert.equal(stats.total, loadApprovalQueue(queuePath).length);
  assert.equal(stats.applied, 3);
  assert.equal(stats.rejected, 2);
  assert.equal(stats.expired, 1);
  assert.equal(stats.pending + stats.approved + stats.applied + stats.rejected + stats.expired, stats.total);
  assert.ok(stats.historyEntries > 0);

  // ---- 11. targetUserId: la correzione va all'utente indicato, non a quello della voce.
  const targetDir = path.join(dir, 'target');
  const targetPaths = {
    queuePath: path.join(targetDir, 'q.json'),
    historyPath: path.join(targetDir, 'h.json'),
    notificationsPath: path.join(targetDir, 'n.jsonl'),
  };
  const targetItem = createApprovalQueue(parseLLMDirectives(['imposta minScore a 49'], params), {
    ...targetPaths,
    userId: 'system',
  }).items[0] as ApprovalQueueItem;
  let targetApplied = '';
  const targetResult = approveApprovalItem(targetItem.id, {
    ...targetPaths,
    actor: 'uid-vero',
    targetUserId: 'uid-vero',
    apply: (userId, corrections) => {
      targetApplied = userId;
      return { applied: corrections.length, rejected: 0, version: 4 };
    },
  });
  assert.equal(targetResult.success, true);
  assert.equal(targetApplied, 'uid-vero', 'la correzione va al targetUserId');
  const targetHistory = loadApprovalHistory(targetPaths.historyPath).filter((entry) => entry.action === 'APPLIED');
  assert.equal(targetHistory.length, 1);
  assert.equal(targetHistory[0].userId, 'uid-vero', 'lo storico registra l\'utente che ha ricevuto la correzione');
  assert.equal(targetHistory[0].actor, 'uid-vero');

  console.log('Test approvazione ML (11 gruppi): PASS');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
