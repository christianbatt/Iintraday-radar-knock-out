/**
 * Test del ledger delle decisioni AI (progetto §11).
 *
 * Coprono il contratto (livelli, astensione, hash, catena), la risoluzione via
 * motore barre (fill, stop, target, non fill, scadenza, nessun look-ahead), il
 * confronto appaiato con il bootstrap a cluster e i criteri di stop.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  AI_DECISION_LEDGER_MIN_EFFECT_R,
  assessLedgerFreshness,
  buildLedgerReport,
  AI_DECISION_LEDGER_AUTOFILL_STALE_MS,
  assessLedgerCollection,
  computeLedgerVerdict,
  evaluateLedgerStop,
  joinLedgerDecisions,
  pairLedgerDecisions,
  validateDecisionRecord,
  type AiDecisionPair,
  type AiDecisionRecord,
  type AiDecisionResolution,
  type AiResolvedDecision,
} from '../../knowledge/aiDecisionLedger';
import {
  AI_DECISION_LEDGER_ENV,
  recordScanDecisionsInLedger,
  type ScanDecisionEntry,
} from '../../server/aiDecisionLedgerWriter';
import {
  appendDecisionRecord,
  appendResolutions,
  buildDecisionRecord,
  computeDecisionId,
  computeLevelsHash,
  loadDecisionRecords,
  loadResolutions,
  resolutionLedgerPath,
  resolveDecisionRecord,
  resolveLedger,
  type AiDecisionRecordInput,
} from '../../server/aiDecisionLedgerStore';
import {
  AI_DECISION_LEDGER_RESOLVE_ENV,
  AI_DECISION_LEDGER_RESOLVE_INTERVAL_MS,
  registerAiDecisionLedgerResolver,
  resolveLedgerOnDisk,
} from '../../server/aiDecisionLedgerResolver';
import type { ShadowV1LiveBar } from '../../knowledge/shadowV1Live';

const DAY = '2026-12-01';
const DECIDED = Date.UTC(2026, 11, 1, 9, 30, 0);
const SESSION_CLOSE = Date.UTC(2026, 11, 1, 16, 0, 0);
const AFTER_CLOSE = Date.UTC(2026, 11, 1, 16, 5, 0);

function bar(t: number, o: number, h: number, l: number, c: number): ShadowV1LiveBar {
  return { t, o, h, l, c };
}

function input(partial: Partial<AiDecisionRecordInput> = {}): AiDecisionRecordInput {
  return {
    arm: 'ai',
    runId: 'run-1',
    scanRunId: 'scan-1',
    candidateKey: 'scan-1:ENI.MI',
    ticker: 'ENI.MI',
    market: 'EU',
    sessionDate: DAY,
    decidedAtMs: DECIDED,
    action: 'TAKE',
    setupId: 'setup-1',
    direction: 'LONG',
    entryLevel: 100,
    stopLossLevel: 99,
    target1Level: 101,
    selectedLeverage: null,
    sessionCloseMs: SESSION_CLOSE,
    promptVersion: 'ai-scan@test',
    model: 'openrouter:test',
    evidencePackHash: 'pack-hash',
    memoryRuleIds: [],
    abstainReason: null,
    aiOutcomeRaw: 'BUY',
    latencyMs: 1200,
    callsUsed: 1,
    ...partial,
  };
}

function build(partial: Partial<AiDecisionRecordInput> = {}): AiDecisionRecord {
  const result = buildDecisionRecord(
    { record: input(partial), prevHash: null, createdAtMs: DECIDED },
  );
  if (!result.ok) throw new Error(result.reason);
  return result.record;
}

describe('aiDecisionLedger — contratto', () => {
  it('costruisce una riga valida con id, livelli e hash', () => {
    const record = build();
    assert.match(record.decisionId, /^[0-9a-f]{16}$/);
    assert.match(record.levelsHash, /^[0-9a-f]{32}$/);
    assert.match(record.rowHash, /^[0-9a-f]{32}$/);
    assert.equal(record.counterfactual, false);
    assert.equal(validateDecisionRecord(record).ok, true);
    assert.equal(
      computeLevelsHash({ direction: 'LONG', entryLevel: 100, stopLossLevel: 99, target1Level: 101 }),
      record.levelsHash
    );
  });

  it('stesso braccio, candidato, sessione e run danno lo stesso decisionId', () => {
    const a = computeDecisionId({ arm: 'ai', candidateKey: 'k', sessionDate: DAY, runId: 'r' });
    const b = computeDecisionId({ arm: 'ai', candidateKey: 'k', sessionDate: DAY, runId: 'r' });
    const c = computeDecisionId({ arm: 'det', candidateKey: 'k', sessionDate: DAY, runId: 'r' });
    assert.equal(a, b);
    assert.notEqual(a, c);
  });

  it('rifiuta livelli dal lato sbagliato e astensione senza motivo', () => {
    const invalid = (partial: Partial<AiDecisionRecordInput>) =>
      buildDecisionRecord({ record: input(partial), prevHash: null, createdAtMs: DECIDED });

    const wrong = invalid({ entryLevel: 100, stopLossLevel: 101, target1Level: 102 });
    assert.equal(wrong.ok, false);
    assert.match(String(wrong.ok ? '' : wrong.reason), /stop dal lato sbagliato/);

    const skipWithoutReason = invalid({ action: 'SKIP', abstainReason: null });
    assert.equal(skipWithoutReason.ok, false);
    assert.match(String(skipWithoutReason.ok ? '' : skipWithoutReason.reason), /astensione senza motivo/);

    const takeWithReason = invalid({ action: 'TAKE', abstainReason: 'gate' });
    assert.equal(takeWithReason.ok, false);
    assert.match(String(takeWithReason.ok ? '' : takeWithReason.reason), /motivo di astensione/);
  });

  it('un astensione è un controfattuale risolvibile', () => {
    const skip = build({ action: 'SKIP', abstainReason: 'gate' });
    assert.equal(skip.counterfactual, true);
    assert.equal(validateDecisionRecord(skip).ok, true);
  });
});

describe('aiDecisionLedger — storage append-only', () => {
  const file = path.join(process.cwd(), 'artifacts', '_tmp_ai_decision_ledger.jsonl');
  const resolutionsFile = path.join(process.cwd(), 'artifacts', '_tmp_ai_decision_resolutions.jsonl');

  function cleanup(): void {
    for (const target of [file, resolutionsFile]) {
      try {
        fs.rmSync(target, { force: true });
      } catch {
        /* nessun file: niente da pulire */
      }
    }
  }

  it('concatena le righe con prevHash e rifiuta i duplicati', () => {
    cleanup();
    const first = appendDecisionRecord(file, { record: input(), createdAtMs: DECIDED });
    const second = appendDecisionRecord(file, {
      record: input({ candidateKey: 'scan-1:ISP.MI', ticker: 'ISP.MI' }),
      createdAtMs: DECIDED,
    });
    assert.ok(first.ok && second.ok);
    assert.equal(first.record.prevHash, null);
    assert.equal(second.record.prevHash, first.record.rowHash);
    const loaded = loadDecisionRecords(file);
    assert.equal(loaded.rows.length, 2);
    assert.equal(loaded.invalidRows, 0);
    assert.equal(loaded.chainBrokenAt, null);

    const duplicate = appendDecisionRecord(file, { record: input(), createdAtMs: DECIDED });
    assert.equal(duplicate.ok, false);
    cleanup();
  });

  it('una riga alterata rompe la catena e viene scartata', () => {
    cleanup();
    appendDecisionRecord(file, { record: input(), createdAtMs: DECIDED });
    appendDecisionRecord(file, {
      record: input({ candidateKey: 'scan-1:ISP.MI', ticker: 'ISP.MI' }),
      createdAtMs: DECIDED,
    });
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
    const tampered = JSON.parse(lines[0]) as AiDecisionRecord;
    tampered.entryLevel = 99.5;
    fs.writeFileSync(file, `${JSON.stringify(tampered)}\n${lines[1]}\n`, 'utf8');

    const loaded = loadDecisionRecords(file);
    // La prima riga non torna con il proprio hash e la seconda non trova più
    // il `prevHash` giusto: entrambe restano fuori, la catena è rotta in 0.
    assert.equal(loaded.chainBrokenAt, 0);
    assert.equal(loaded.rows.length, 0);
    assert.equal(loaded.invalidRows, 2);
    cleanup();
  });

  it('scrive e rilegge le risoluzioni', () => {
    cleanup();
    const record = build();
    const resolution = resolveDecisionRecord({
      record,
      bars: [
        bar(DECIDED, 100, 100.4, 99.9, 100.2),
        bar(DECIDED + 300_000, 100.2, 101.5, 100.1, 101.2),
      ],
      nowMs: AFTER_CLOSE,
    });
    assert.equal(appendResolutions(resolutionsFile, [resolution]), 1);
    const loaded = loadResolutions(resolutionsFile);
    assert.equal(loaded.rows.length, 1);
    assert.equal(loaded.rows[0].status, 'TARGET');
    assert.equal(loaded.invalidRows, 0);
    cleanup();
  });
});

describe('aiDecisionLedger — risoluzione via motore barre', () => {
  it('risolve un target e applica il costo per riga', () => {
    const record = build();
    const resolution = resolveDecisionRecord({
      record,
      bars: [
        bar(DECIDED, 100, 100.4, 99.9, 100.2),
        bar(DECIDED + 300_000, 100.2, 101.5, 100.1, 101.2),
      ],
      nowMs: AFTER_CLOSE,
    });
    assert.equal(resolution.status, 'TARGET');
    assert.equal(resolution.rGross, 1);
    assert.equal(resolution.fillBarTs, DECIDED);
    assert.ok(resolution.costR !== null && resolution.costR > 0);
    assert.ok(resolution.rNet !== null && resolution.rNet < 1);
    assert.equal(resolution.decisionHash, record.rowHash);
  });

  it('risolve uno stop', () => {
    const record = build();
    const resolution = resolveDecisionRecord({
      record,
      bars: [
        bar(DECIDED, 100, 100.3, 99.8, 100.1),
        bar(DECIDED + 300_000, 100.1, 100.2, 98.5, 98.8),
      ],
      nowMs: AFTER_CLOSE,
    });
    assert.equal(resolution.status, 'STOP');
    assert.equal(resolution.rGross, -1);
  });

  it('non inventa un fill che non c è: NOT_FILLED a 0 R', () => {
    const record = build();
    const resolution = resolveDecisionRecord({
      record,
      bars: [
        bar(DECIDED, 98, 99.2, 97.5, 99),
        bar(DECIDED + 300_000, 99, 99.4, 98.7, 99.1),
      ],
      nowMs: AFTER_CLOSE,
    });
    assert.equal(resolution.status, 'NOT_FILLED');
    assert.equal(resolution.rGross, 0);
    assert.equal(resolution.rNet, 0);
  });

  it('scade a fine sessione al close dell ultima barra', () => {
    const record = build();
    const resolution = resolveDecisionRecord({
      record,
      bars: [
        bar(DECIDED, 100, 100.5, 99.9, 100.3),
        bar(DECIDED + 300_000, 100.3, 100.8, 100.1, 100.6),
      ],
      nowMs: AFTER_CLOSE,
    });
    assert.equal(resolution.status, 'EXPIRED');
    assert.equal(resolution.exitPrice, 100.6);
    assert.ok(resolution.rGross !== null && resolution.rGross > 0);
  });

  it('resta OPEN prima della chiusura e senza toccare gli estremi', () => {
    const record = build();
    const resolution = resolveDecisionRecord({
      record,
      bars: [bar(DECIDED, 100, 100.5, 99.9, 100.3)],
      nowMs: DECIDED + 600_000,
    });
    assert.equal(resolution.status, 'OPEN');
    assert.equal(resolution.rNet, null);
  });

  it('non guarda le barre precedenti alla decisione', () => {
    const record = build();
    const resolution = resolveDecisionRecord({
      record,
      bars: [
        bar(DECIDED - 300_000, 100, 105, 95, 104),
        bar(DECIDED, 100, 100.2, 99.95, 100.1),
      ],
      nowMs: DECIDED + 600_000,
    });
    assert.equal(resolution.status, 'OPEN');
    assert.equal(resolution.fillBarTs, DECIDED);
  });

  it('non riscrive una decisione terminale e risolve una OPEN quando arrivano barre', () => {
    const record = build();
    const open = resolveDecisionRecord({
      record,
      bars: [bar(DECIDED, 100, 100.2, 99.95, 100.1)],
      nowMs: DECIDED + 600_000,
    });
    const barsFor = () => [
      bar(DECIDED, 100, 100.2, 99.95, 100.1),
      bar(DECIDED + 300_000, 100.1, 101.4, 100.0, 101.1),
    ];
    const second = resolveLedger({
      decisions: [record],
      resolutions: [open],
      barsFor,
      nowMs: DECIDED + 1_200_000,
    });
    assert.equal(second.events.length, 1);
    assert.equal(second.events[0].status, 'TARGET');

    const third = resolveLedger({
      decisions: [record],
      resolutions: [...[open], ...second.events],
      barsFor,
      nowMs: AFTER_CLOSE,
    });
    assert.equal(third.events.length, 0);
    assert.equal(third.kept, 1);
  });
});

function resolved(
  arm: 'ai' | 'det',
  candidateKey: string,
  sessionDate: string,
  rNet: number,
  action: 'TAKE' | 'SKIP' = 'TAKE'
): AiResolvedDecision {
  const record = {
    ...build({
      arm,
      candidateKey,
      ticker: 'ENI.MI',
      sessionDate,
      decidedAtMs: Date.parse(`${sessionDate}T09:30:00.000Z`),
      action,
      abstainReason: action === 'SKIP' ? 'gate' : null,
    }),
  } as AiDecisionRecord;
  return {
    ...record,
    resolution: {
      v: 1,
      decisionId: record.decisionId,
      decisionHash: record.rowHash,
      status: 'TARGET',
      fillBarTs: record.decidedAtMs,
      exitBarTs: record.decidedAtMs + 300_000,
      exitPrice: 101,
      rGross: rNet + 0.2,
      costR: 0.2,
      rNet,
      costSource: 'declared',
      resolverVersion: 'test',
      resolvedAtMs: record.decidedAtMs + 600_000,
      dataLagMs: 0,
      rowHash: 'resolution-hash',
    } satisfies AiDecisionResolution,
    rNet,
  };
}

function pairs(count: number, days: number, difference: number): AiDecisionPair[] {
  const out: AiDecisionPair[] = [];
  for (let day = 0; day < days; day += 1) {
    const sessionDate = `2026-12-${String(day + 1).padStart(2, '0')}`;
    for (let i = 0; i < count; i += 1) {
      out.push({
        candidateKey: `${sessionDate}:${i}`,
        sessionDate,
        ticker: 'ENI.MI',
        aiNet: difference,
        detNet: 0,
        difference,
        aiAction: 'TAKE',
        detAction: 'TAKE',
        counterfactual: false,
      });
    }
  }
  return out;
}

describe('aiDecisionLedger — accoppiamento e verdetto', () => {
  it('accoppia i bracci per candidato e sessione e scarta le coppie incomplete', () => {
    const joined = [
      resolved('ai', 'a', DAY, 0.4),
      resolved('det', 'a', DAY, 0.1),
      resolved('ai', 'b', DAY, 0.2),
    ];
    const pairing = pairLedgerDecisions(joined);
    assert.equal(pairing.pairs.length, 1);
    assert.equal(pairing.pairs[0].difference, 0.4 - 0.1);
    assert.equal(pairing.excluded.unpaired, 1);
  });

  it('senza coppie il verdetto è non valutabile', () => {
    const verdict = computeLedgerVerdict([]);
    assert.equal(verdict.state, 'non_valutabile');
    assert.equal(verdict.ci95, null);
  });

  it('sotto la numerosità pianificata è campione insufficiente', () => {
    const verdict = computeLedgerVerdict(pairs(5, 2, 0.5));
    assert.equal(verdict.state, 'campione_insufficiente');
    assert.equal(verdict.days, 2);
  });

  it('con differenza positiva sopra soglia e IC sopra zero è confermata', () => {
    const verdict = computeLedgerVerdict(pairs(12, 5, 0.5));
    assert.equal(verdict.state, 'confermata');
    assert.ok((verdict.ci95?.[0] ?? -1) > 0);
    assert.ok((verdict.meanDifference ?? 0) >= AI_DECISION_LEDGER_MIN_EFFECT_R);
  });

  it('con differenza negativa e IC tutto sotto zero è respinta', () => {
    const verdict = computeLedgerVerdict(pairs(12, 5, -0.5));
    assert.equal(verdict.state, 'respinta');
  });

  it('con IC che copre lo zero è indistinguibile, non respinta', () => {
    const mixed: AiDecisionPair[] = [];
    for (let day = 0; day < 5; day += 1) {
      const sessionDate = `2026-12-0${day + 1}`;
      for (let i = 0; i < 12; i += 1) {
        const value = i % 2 === 0 ? 0.5 : -0.5;
        mixed.push({
          candidateKey: `${sessionDate}:${i}`,
          sessionDate,
          ticker: 'ENI.MI',
          aiNet: value,
          detNet: 0,
          difference: value,
          aiAction: 'TAKE',
          detAction: 'TAKE',
          counterfactual: false,
        });
      }
    }
    const verdict = computeLedgerVerdict(mixed);
    assert.equal(verdict.state, 'indistinguibile');
  });

  it('con dati fermi il verdetto non si emette', () => {
    const verdict = computeLedgerVerdict(pairs(12, 5, 0.5), { dataStale: true });
    assert.equal(verdict.state, 'non_valutabile');
  });

  it('il bootstrap è deterministico', () => {
    const a = computeLedgerVerdict(pairs(12, 5, 0.3));
    const b = computeLedgerVerdict(pairs(12, 5, 0.3));
    assert.deepEqual(a.ci95, b.ci95);
  });
});

describe('aiDecisionLedger — stop e report', () => {
  it('verdetto positivo propone, negativo archivia, inconcludente congela', () => {
    const positive = computeLedgerVerdict(pairs(12, 5, 0.5));
    const negative = computeLedgerVerdict(pairs(12, 5, -0.5));
    const inconclusive = computeLedgerVerdict(pairs(12, 5, 0));
    assert.equal(evaluateLedgerStop({ verdict: positive }).action, 'proponi');
    assert.equal(evaluateLedgerStop({ verdict: negative }).action, 'archivia');
    assert.equal(evaluateLedgerStop({ verdict: inconclusive }).action, 'congela');
    assert.equal(evaluateLedgerStop({ verdict: positive }).stop, true);
  });

  it('con campione insufficiente non si ferma: si continua a raccogliere', () => {
    const stop = evaluateLedgerStop({ verdict: computeLedgerVerdict(pairs(5, 2, 0.5)) });
    assert.equal(stop.stop, false);
    assert.equal(stop.action, 'continua');
  });

  it('il costo pianificato ferma prima della statistica', () => {
    const stop = evaluateLedgerStop({
      verdict: computeLedgerVerdict(pairs(12, 5, 0.5)),
      plannedDecisions: 60,
      costPerDecisionEur: 20,
      valuePerR_Eur: 100,
    });
    assert.equal(stop.stop, true);
    assert.equal(stop.code, 'costo');
  });

  it('troppe righe invalide fermano per igiene', () => {
    const stop = evaluateLedgerStop({
      verdict: computeLedgerVerdict(pairs(12, 5, 0.5)),
      invalidRate: 0.3,
    });
    assert.equal(stop.code, 'igiene');
    assert.equal(stop.action, 'ferma');
  });

  it('la freschezza dichiara ferme le barre oltre la soglia', () => {
    assert.equal(assessLedgerFreshness({ lastBarTs: null, nowMs: AFTER_CLOSE }).stale, true);
    assert.equal(
      assessLedgerFreshness({ lastBarTs: AFTER_CLOSE - 60_000, nowMs: AFTER_CLOSE }).stale,
      false
    );
    assert.equal(
      assessLedgerFreshness({ lastBarTs: AFTER_CLOSE - 100 * 60 * 60 * 1000, nowMs: AFTER_CLOSE }).stale,
      true
    );
  });

  it('con zero righe il report è non valutabile e non inventa numeri', () => {
    const report = buildLedgerReport({
      decisions: [],
      resolutions: [],
      nowMs: AFTER_CLOSE,
      lastBarTs: AFTER_CLOSE,
    });
    assert.equal(report.decisions, 0);
    assert.equal(report.pairing.pairs, 0);
    assert.equal(report.verdict.state, 'non_valutabile');
    assert.equal(report.stop.action, 'non_valutabile');
  });

  it('conta risoluzioni orfane e conflitti senza gonfiare le coppie', () => {
    const record = build();
    const orphan: AiDecisionResolution = {
      v: 1,
      decisionId: 'ffffffffffffffff',
      decisionHash: 'x',
      status: 'TARGET',
      fillBarTs: DECIDED,
      exitBarTs: DECIDED + 300_000,
      exitPrice: 101,
      rGross: 1,
      costR: 0.2,
      rNet: 0.8,
      costSource: 'declared',
      resolverVersion: 'test',
      resolvedAtMs: AFTER_CLOSE,
      dataLagMs: 0,
      rowHash: 'orphan-hash',
    };
    const join = joinLedgerDecisions([record], [orphan]);
    assert.equal(join.joined.length, 0);
    assert.equal(join.orphans, 1);
    assert.equal(join.unresolved, 1);
  });
});

describe('aiDecisionLedger — scrittore dalla scansione', () => {
  const root = path.join(process.cwd(), 'artifacts', '_tmp_ledger_root');
  const nearMissPath = path.join(root, 'artifacts', 'shadow_v1_live', 'near_miss.jsonl');
  const decisionsPath = path.join(root, 'artifacts', 'ai_decision_ledger', `decisions-${DAY.slice(0, 7)}.jsonl`);

  function nearMiss(partial: Record<string, unknown> = {}) {
    return {
      id: 'n1',
      ticker: 'ENI.MI',
      market: 'EU',
      sessionDate: DAY,
      direction: 'LONG',
      nearMissGate: 'G11',
      gateDetail: 'score sotto soglia',
      score: 45,
      adxValue: null,
      extensionPct: null,
      entryLevel: 100,
      stopLossLevel: 99,
      target1Level: 101,
      decidedAtMs: DECIDED,
      sessionCloseMs: SESSION_CLOSE,
      status: 'OPEN',
      r: null,
      fillBarTs: null,
      exitBarTs: null,
      exitPrice: null,
      updatedAtMs: DECIDED,
      ...partial,
    };
  }

  function writeRoot(records: unknown[]): void {
    fs.mkdirSync(path.dirname(nearMissPath), { recursive: true });
    fs.writeFileSync(nearMissPath, records.map((row) => JSON.stringify(row)).join('\n') + '\n', 'utf8');
  }

  function cleanupRoot(): void {
    fs.rmSync(root, { recursive: true, force: true });
  }

  function entry(partial: Partial<ScanDecisionEntry> = {}): ScanDecisionEntry {
    return {
      ticker: 'ENI.MI',
      market: 'EU',
      direction: 'LONG',
      decision: 'AZIONE',
      aiOutcome: 'BUY: momentum con catalizzatore',
      candidateKey: 'run-1:ENI.MI',
      runId: 'run-1',
      durationMs: 850,
      promptVersion: 'ai-scan@test',
      model: 'openrouter:test',
      ...partial,
    };
  }

  it('a flag spento non legge e non scrive nulla', () => {
    writeRoot([nearMiss()]);
    const result = recordScanDecisionsInLedger({
      entries: [entry()],
      runId: 'run-1',
      nowMs: DECIDED + 3_600_000,
      rootDir: root,
      env: {},
    });
    assert.equal(result.enabled, false);
    assert.equal(result.written, 0);
    assert.equal(fs.existsSync(decisionsPath), false);
    cleanupRoot();
  });

  it('registra i due bracci sullo stesso setup, scartando chi non ha setup', () => {
    writeRoot([nearMiss()]);
    const result = recordScanDecisionsInLedger({
      entries: [entry(), entry({ ticker: 'ISP.MI', decision: 'SCARTO', candidateKey: 'run-1:ISP.MI' })],
      runId: 'run-1',
      nowMs: DECIDED + 3_600_000,
      rootDir: root,
      env: { [AI_DECISION_LEDGER_ENV]: '1' },
    });
    assert.equal(result.enabled, true);
    assert.equal(result.written, 2);
    assert.equal(result.skippedNoSetup, 1);

    const loaded = loadDecisionRecords(decisionsPath);
    assert.equal(loaded.rows.length, 2);
    const ai = loaded.rows.find((row) => row.arm === 'ai');
    const det = loaded.rows.find((row) => row.arm === 'det');
    assert.ok(ai && det);
    assert.equal(ai.action, 'TAKE');
    assert.equal(ai.counterfactual, false);
    assert.equal(det.action, 'SKIP');
    assert.equal(det.abstainReason, 'gate');
    assert.equal(det.counterfactual, true);
    assert.equal(ai.setupId, det.setupId);
    assert.equal(ai.entryLevel, 100);
    assert.equal(ai.stopLossLevel, 99);
    assert.equal(ai.target1Level, 101);
    assert.equal(ai.sessionDate, DAY);
    assert.equal(ai.promptVersion, 'ai-scan@test');
    cleanupRoot();
  });

  it('due setup sullo stesso ticker sono ambigui e non entrano', () => {
    writeRoot([nearMiss(), nearMiss({ id: 'n2', entryLevel: 100.5, stopLossLevel: 99.5 })]);
    const result = recordScanDecisionsInLedger({
      entries: [entry()],
      runId: 'run-1',
      nowMs: DECIDED + 3_600_000,
      rootDir: root,
      env: { [AI_DECISION_LEDGER_ENV]: '1' },
    });
    assert.equal(result.written, 0);
    assert.equal(result.skippedAmbiguous, 1);
    cleanupRoot();
  });

  it('le righe scritte escono da non valutabile una volta risolte', () => {
    writeRoot([nearMiss()]);
    recordScanDecisionsInLedger({
      entries: [entry()],
      runId: 'run-1',
      nowMs: DECIDED + 3_600_000,
      rootDir: root,
      env: { [AI_DECISION_LEDGER_ENV]: '1' },
    });
    const decisions = loadDecisionRecords(decisionsPath).rows;
    const bars = [
      bar(DECIDED, 100, 100.4, 99.9, 100.2),
      bar(DECIDED + 300_000, 100.2, 101.5, 100.1, 101.2),
    ];
    const resolutions = decisions.map((record) =>
      resolveDecisionRecord({ record, bars, nowMs: AFTER_CLOSE })
    );
    const report = buildLedgerReport({
      decisions,
      resolutions,
      nowMs: AFTER_CLOSE,
      lastBarTs: DECIDED,
    });
    assert.equal(report.pairing.pairs, 1);
    assert.notEqual(report.verdict.state, 'non_valutabile');
    assert.equal(report.verdict.state, 'campione_insufficiente');
    cleanupRoot();
  });
  it('legge anche i setup emessi: livelli e leva da signals.jsonl, in un solo append', () => {
    cleanupRoot();
    const signalsPath = path.join(root, 'artifacts', 'shadow_v1_live', 'signals.jsonl');
    fs.mkdirSync(path.dirname(signalsPath), { recursive: true });
    fs.writeFileSync(
      signalsPath,
      JSON.stringify({
        v: 1,
        key: 'ENI.MI|LONG|100|99',
        ticker: 'ENI.MI',
        market: 'EU',
        direction: 'LONG',
        entry: 100,
        stop: 99,
        target: 101,
        decidedAtMs: DECIDED,
        sessionCloseMs: SESSION_CLOSE,
        firstSeenAtMs: DECIDED,
        updatedAtMs: DECIDED,
        status: 'OPEN',
        r: null,
        reason: null,
        fillBarTs: null,
        exitBarTs: null,
        exitPrice: null,
        selectedLeverage: 5,
        moduleVersion: 'shadowV1Live@3',
        source: 'server-scanner',
      }) + '\n',
      'utf8'
    );

    const result = recordScanDecisionsInLedger({
      entries: [entry({ decision: 'ATTESA', aiOutcome: 'WAIT: nessun catalizzatore' })],
      runId: 'run-1',
      nowMs: DECIDED + 3_600_000,
      rootDir: root,
      env: { [AI_DECISION_LEDGER_ENV]: '1' },
    });
    assert.equal(result.written, 2);

    const loaded = loadDecisionRecords(decisionsPath);
    assert.equal(loaded.rows.length, 2);
    assert.equal(loaded.chainBrokenAt, null);
    const [first, second] = loaded.rows;
    // Un solo append: la seconda riga è concatenata alla prima nello stesso file.
    assert.equal(second.prevHash, first.rowHash);
    const ai = loaded.rows.find((row) => row.arm === 'ai');
    const det = loaded.rows.find((row) => row.arm === 'det');
    assert.ok(ai && det);
    assert.equal(ai.action, 'SKIP');
    assert.equal(ai.abstainReason, 'sample');
    assert.equal(ai.counterfactual, true);
    assert.equal(det.action, 'TAKE');
    assert.equal(det.counterfactual, false);
    assert.ok(det.setupId.startsWith('signals:'));
    assert.equal(ai.selectedLeverage, 5);
    assert.equal(det.selectedLeverage, 5);
    assert.equal(det.entryLevel, 100);
    assert.equal(det.stopLossLevel, 99);
    assert.equal(det.target1Level, 101);
    cleanupRoot();
  });
  it('trova nell archivio mensile il setup emesso a cavallo del mese', () => {
    cleanupRoot();
    const liveDir = path.join(root, 'artifacts', 'shadow_v1_live');
    fs.mkdirSync(liveDir, { recursive: true });
    const decided = Date.UTC(2026, 10, 30, 21, 30); // ultima seduta US di novembre
    const sessionClose = Date.UTC(2026, 10, 30, 22, 0);
    const archived = {
      v: 1,
      key: 'ENI.MI|LONG|100|99',
      ticker: 'ENI.MI',
      market: 'EU',
      direction: 'LONG',
      entry: 100,
      stop: 99,
      target: 101,
      decidedAtMs: decided,
      sessionCloseMs: sessionClose,
      firstSeenAtMs: decided,
      updatedAtMs: decided,
      status: 'OPEN',
      r: null,
      reason: null,
      fillBarTs: null,
      exitBarTs: null,
      exitPrice: null,
      selectedLeverage: 5,
      moduleVersion: 'shadowV1Live@3',
      source: 'server-scanner',
    };
    fs.writeFileSync(path.join(liveDir, 'signals-2026-11.jsonl'), JSON.stringify(archived));
    // Scansione dopo mezzanotte UTC: il file attivo è già del mese nuovo e vuoto.
    fs.writeFileSync(path.join(liveDir, 'signals.jsonl'), '');

    const result = recordScanDecisionsInLedger({
      entries: [entry()],
      runId: 'run-1',
      nowMs: Date.UTC(2026, 11, 1, 0, 30),
      rootDir: root,
      env: { [AI_DECISION_LEDGER_ENV]: '1' },
    });
    assert.equal(result.skippedNoSetup, 0);
    assert.equal(result.written, 2);

    const loaded = loadDecisionRecords(
      path.join(root, 'artifacts', 'ai_decision_ledger', 'decisions-2026-11.jsonl')
    );
    assert.equal(loaded.rows.length, 2);
    assert.equal(loaded.rows[0].sessionDate, '2026-11-30');
    assert.equal(loaded.rows[0].selectedLeverage, 5);
    cleanupRoot();
  });
});

describe('aiDecisionLedger — risoluzione periodica nel server', () => {
  const root = path.join(process.cwd(), 'artifacts', '_tmp_ledger_resolver');
  const decisionsFile = path.join(
    root,
    'artifacts',
    'ai_decision_ledger',
    `decisions-${DAY.slice(0, 7)}.jsonl`
  );
  const barsFile = path.join(root, 'artifacts', 'shadow_v1_live', 'bars.json');

  function seed(records: AiDecisionRecordInput[]): void {
    fs.rmSync(root, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(barsFile), { recursive: true });
    fs.writeFileSync(
      barsFile,
      JSON.stringify({
        entries: [
          {
            ticker: 'ENI.MI',
            bars: [
              bar(DECIDED, 100, 100.4, 99.9, 100.2),
              bar(DECIDED + 300_000, 100.2, 101.5, 100.1, 101.2),
            ],
          },
        ],
      })
    );
    for (const record of records) {
      appendDecisionRecord(decisionsFile, { record, createdAtMs: DECIDED });
    }
  }

  function cleanup(): void {
    fs.rmSync(root, { recursive: true, force: true });
  }

  it('a flag spento non registra timer e non tocca il disco', () => {
    fs.rmSync(root, { recursive: true, force: true });
    let scheduled = 0;
    const handle = registerAiDecisionLedgerResolver({
      rootDir: root,
      env: {},
      timers: {
        setInterval: () => {
          scheduled += 1;
          return 1;
        },
        clearInterval: () => {},
      },
    });
    assert.equal(handle, null);
    assert.equal(scheduled, 0);
    // Nessuna directory creata: il flag spento esce prima di ogni I/O.
    assert.equal(fs.existsSync(root), false);
  });

  it('senza decisioni da chiudere non legge le barre e non crea file', () => {
    fs.rmSync(root, { recursive: true, force: true });
    const result = resolveLedgerOnDisk({ rootDir: root, nowMs: AFTER_CLOSE });
    assert.equal(result.error, null);
    assert.equal(result.events, 0);
    assert.equal(fs.existsSync(root), false);
  });

  it('chiude le righe aperte del mese e non duplica al giro successivo', () => {
    seed([input(), input({ arm: 'det' })]);
    const first = resolveLedgerOnDisk({ rootDir: root, nowMs: AFTER_CLOSE });
    assert.equal(first.error, null);
    assert.deepEqual(first.months, [DAY.slice(0, 7), '2026-11']);
    assert.equal(first.events, 2);
    assert.equal(loadResolutions(resolutionLedgerPath(root)).rows.length, 2);

    const second = resolveLedgerOnDisk({ rootDir: root, nowMs: AFTER_CLOSE });
    assert.equal(second.events, 0);
    assert.equal(loadResolutions(resolutionLedgerPath(root)).rows.length, 2);
    cleanup();
  });

  it('il timer registrato esegue un giro e stop lo cancella', async () => {
    seed([input()]);
    const seen: { tick: (() => void) | null; intervalMs: number } = {
      tick: null,
      intervalMs: 0,
    };
    let cleared = 0;
    const handle = registerAiDecisionLedgerResolver({
      rootDir: root,
      env: { [AI_DECISION_LEDGER_RESOLVE_ENV]: '1' },
      now: () => AFTER_CLOSE,
      timers: {
        setInterval: (fn, ms) => {
          seen.tick = fn;
          seen.intervalMs = ms;
          return 7;
        },
        clearInterval: (id) => {
          cleared += 1;
          assert.equal(id, 7);
        },
      },
    });
    assert.ok(handle);
    assert.equal(seen.intervalMs, AI_DECISION_LEDGER_RESOLVE_INTERVAL_MS);
    assert.ok(seen.tick);
    await seen.tick?.();
    assert.equal(loadResolutions(resolutionLedgerPath(root)).rows.length, 1);
    handle.stop();
    assert.equal(cleared, 1);
    cleanup();
  });
});

describe('aiDecisionLedger — stato della raccolta barre', () => {
  it('senza heartbeat lo stato è sconosciuto, non "spenta"', () => {
    const collection = assessLedgerCollection({ nowMs: AFTER_CLOSE, heartbeat: null });
    assert.equal(collection.heartbeatAtMs, null);
    assert.equal(collection.ageMs, null);
    assert.equal(collection.stale, false);
    assert.match(String(collection.note), /sconosciuto/);
    assert.doesNotMatch(String(collection.note), /spenta/);
    assert.equal(AI_DECISION_LEDGER_AUTOFILL_STALE_MS, 20 * 60_000);
  });

  it('un heartbeat recente tiene la raccolta attiva', () => {
    const collection = assessLedgerCollection({
      nowMs: AFTER_CLOSE,
      heartbeat: { runAtMs: AFTER_CLOSE - 5 * 60_000, status: 'ok' },
    });
    assert.equal(collection.stale, false);
    assert.equal(collection.ageMs, 5 * 60_000);
    assert.equal(collection.heartbeatStatus, 'ok');
    assert.equal(collection.note, null);
  });

  it('oltre due giri persi (20 min) la raccolta è ferma', () => {
    const collection = assessLedgerCollection({
      nowMs: AFTER_CLOSE,
      heartbeat: { runAtMs: AFTER_CLOSE - AI_DECISION_LEDGER_AUTOFILL_STALE_MS - 1_000, status: 'ok' },
    });
    assert.equal(collection.stale, true);
    assert.match(String(collection.note), /raccolta ferma/);
    assert.match(String(collection.note), /soglia 20 min/);
  });

  it('il report legge solo l\'heartbeat, non il flag locale', () => {
    const stale = buildLedgerReport({
      decisions: [],
      resolutions: [],
      nowMs: AFTER_CLOSE,
      lastBarTs: null,
      autofillHeartbeat: { runAtMs: AFTER_CLOSE - AI_DECISION_LEDGER_AUTOFILL_STALE_MS - 1_000 },
    });
    assert.equal(stale.collection.stale, true);
    assert.equal(stale.verdict.state, 'non_valutabile');

    const unknown = buildLedgerReport({
      decisions: [],
      resolutions: [],
      nowMs: AFTER_CLOSE,
      lastBarTs: null,
    });
    assert.equal(unknown.collection.heartbeatAtMs, null);
    assert.match(String(unknown.collection.note), /sconosciuto/);
  });
});
