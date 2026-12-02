/**
 * Report del ledger delle decisioni AI (progetto §11 dell'audit).
 *
 * Sola lettura per default; con `--resolve` esegue anche il passo di
 * risoluzione sulle barre 5m e accoda i soli eventi cambiati. Non scrive
 * decisioni: quelle le registra il chiamante che ha deciso.
 *
 * Con i file assenti il report è `non valutabile` e lo dichiara: nessun errore,
 * nessun numero inventato.
 *
 * Uso:
 *   npm run ai:decision-ledger
 *   npm run ai:decision-ledger -- --resolve --month=2026-12 --now=2026-12-02T18:00:00Z
 */

import fs from 'node:fs';
import path from 'node:path';
import { buildLedgerReport } from '../src/knowledge/aiDecisionLedger';
import {
  AI_DECISION_LEDGER_DIR,
  appendResolutions,
  decisionLedgerPath,
  loadDecisionRecords,
  loadResolutions,
  resolutionLedgerPath,
  resolveLedger,
} from '../src/server/aiDecisionLedgerStore';
import { loadShadowV1LiveBarsByTicker } from '../src/server/aiTradeCostBars';
import {
  isShadowV1LiveAutofillEnabled,
  loadShadowV1LiveAutofillHeartbeat,
  SHADOW_V1_LIVE_AUTOFILL_HEARTBEAT_PATH,
} from '../src/server/shadowV1LiveAutofill';

const ROOT = process.cwd();
const BARS_PATH = path.join(ROOT, 'artifacts', 'shadow_v1_live', 'bars.json');
const OUT_DIR = path.join(ROOT, 'artifacts', 'audit');

function arg(name: string, fallback: string): string {
  const hit = process.argv.find((value) => value.startsWith(`--${name}=`));
  return hit === undefined ? fallback : hit.slice(name.length + 3);
}

function numberArg(name: string): number | null {
  const raw = arg(name, '');
  if (raw.length === 0) return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

const nowArg = arg('now', '');
const nowMs = nowArg.length > 0 ? Date.parse(nowArg) : Date.now();
if (!Number.isFinite(nowMs)) {
  console.error(`[AI Decision Ledger] --now non valido: ${nowArg}`);
  process.exit(1);
}
const month = arg('month', new Date(nowMs).toISOString().slice(0, 7));
const decisionsFile = decisionLedgerPath(ROOT, month);
const resolutionsFile = resolutionLedgerPath(ROOT);
const shouldResolve = process.argv.includes('--resolve');

const barsByTicker = loadShadowV1LiveBarsByTicker(BARS_PATH);
let lastBarTs: number | null = null;
for (const bars of barsByTicker.values()) {
  for (const bar of bars) {
    if (lastBarTs === null || bar.t > lastBarTs) lastBarTs = bar.t;
  }
}

const decisionsLoad = loadDecisionRecords(decisionsFile);
const beforeResolve = loadResolutions(resolutionsFile);

let resolutionEvents = 0;
if (shouldResolve) {
  const resolved = resolveLedger({
    decisions: decisionsLoad.rows,
    resolutions: beforeResolve.rows,
    barsFor: (ticker) =>
      (barsByTicker.get(ticker) ?? []).map((bar) => ({
        t: bar.t,
        o: bar.o,
        h: bar.h,
        l: bar.l,
        c: bar.c,
      })),
    nowMs,
  });
  resolutionEvents = appendResolutions(resolutionsFile, resolved.events);
  console.log(
    `[AI Decision Ledger] risoluzione: ${resolved.events.length} eventi nuovi, ` +
      `${resolved.kept} decisioni già chiuse, ${resolved.unresolved} ancora aperte, ${resolved.invalid} invalide`
  );
}

const resolutions = shouldResolve ? loadResolutions(resolutionsFile).rows : beforeResolve.rows;

const autofillEnabled = isShadowV1LiveAutofillEnabled(process.env);
const autofillHeartbeat = loadShadowV1LiveAutofillHeartbeat(ROOT);
const report = buildLedgerReport({
  decisions: decisionsLoad.rows,
  resolutions,
  nowMs,
  lastBarTs,
  plannedDecisions: numberArg('planned') ?? undefined,
  costPerDecisionEur: numberArg('cost-per-decision-eur'),
  valuePerR_Eur: numberArg('value-per-r-eur'),
  autofillEnabled,
  autofillHeartbeat,
});

const relative = (target: string) => path.relative(ROOT, target);
const outPath = arg(
  'out',
  path.join(OUT_DIR, `ai-decision-ledger-${new Date(nowMs).toISOString().slice(0, 10)}.json`)
);
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(
  outPath,
  `${JSON.stringify(
    {
      generatedAt: new Date(nowMs).toISOString(),
      sources: {
        decisions: relative(decisionsFile),
        resolutions: relative(resolutionsFile),
        bars: relative(BARS_PATH),
        autofillHeartbeat: relative(path.join(ROOT, SHADOW_V1_LIVE_AUTOFILL_HEARTBEAT_PATH)),
        dir: AI_DECISION_LEDGER_DIR,
      },
      files: {
        decisionsSkippedLines: decisionsLoad.skippedLines,
        decisionsInvalidRows: decisionsLoad.invalidRows,
        decisionsChainBrokenAt: decisionsLoad.chainBrokenAt,
        resolutionsSkippedLines: beforeResolve.skippedLines,
        resolutionsInvalidRows: beforeResolve.invalidRows,
      },
      resolutionEvents,
      report,
    },
    null,
    2
  )}\n`,
  'utf8'
);

const ci = report.verdict.ci95;
console.log(
  `[AI Decision Ledger] ${report.verdict.state}: ${report.pairing.pairs} coppie su ` +
    `${report.verdict.days} sessioni, differenza ${report.verdict.meanDifference ?? 'n/d'} R` +
    `${ci ? `, IC95 [${ci[0]}, ${ci[1]}]` : ''}; stop: ${report.stop.code ?? 'nessuno'} (${report.stop.action ?? '—'})`
);
console.log(
  `[AI Decision Ledger] righe: ${report.decisions} decisioni, ${report.resolutions} risoluzioni, ` +
    `${report.unresolved} non risolte, ${report.invalidDecisions} invalide, ${report.orphans} orfane`
);
if (report.collection.enabled) {
  console.log(
    `[AI Decision Ledger] raccolta barre: ${report.collection.stale ? 'FERMA' : 'attiva'}` +
      `${report.collection.note ? ` — ${report.collection.note}` : ''}`
  );
} else if (report.collection.note) {
  console.log(`[AI Decision Ledger] raccolta barre: ${report.collection.note}`);
}
console.log(`[AI Decision Ledger] report: ${relative(outPath)}`);
