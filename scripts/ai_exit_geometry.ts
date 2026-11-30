/**
 * ESPERIMENTO SULLA GEOMETRIA DI USCITA (follow-up #2 della sezione 9).
 *
 * Domanda: con lo stesso ingresso e lo stesso stop, cambiare il target cambia il
 * risultato? Il desk emette con T1 = 1,6 R e ha un break-even del 38,5% a quel
 * target; il win rate osservato è intorno al 28,6%. Qui si rifà il conto **col
 * motore vero** (`evaluateShadowV1Live`, zero look-ahead) su tutte le righe
 * rigiocabili, spostando solo il livello di uscita.
 *
 * Cosa NON è: non è una simulazione del desk (non cambia ingresso, stop, filtri
 * né timing), non è una promozione di un nuovo parametro e non tocca la
 * selezione. È un controfattuale sul solo livello di target, misurato sui dati
 * reali già registrati.
 *
 * Popolazione: le righe dichiarate rigiocabili dal report di rigiocabilità
 * (`artifacts/audit/signals-replayability-*.json`). Se il report manca, si usa
 * la copertura stretta e lo script lo dichiara. Le righe non coperte non
 * entrano nel campione, mai sostituite.
 *
 * Uso:
 *   npx tsx scripts/ai_exit_geometry.ts
 *   npx tsx scripts/ai_exit_geometry.ts --targets=0.8,1.0,1.6 --json
 */

import fs from 'node:fs';

import {
  barsForShadowV1Live,
  loadShadowV1LiveBarsFromDisk,
  SHADOW_V1_LIVE_BARS_PATH,
} from '../src/server/shadowV1LiveCollector';
import { evaluateShadowV1Live } from '../src/knowledge/shadowV1Live';
import path from 'node:path';

const REPORT_PATH = 'artifacts/audit/exit-geometry-2026-11-30.json';
const REPLAYABILITY_REPORT = 'artifacts/audit/signals-replayability-2026-11-30.json';
const REGISTRIES = [
  { name: 'signals', file: 'artifacts/shadow_v1_live/signals.jsonl' },
  { name: 'near_miss', file: 'artifacts/shadow_v1_live/near_miss.jsonl' },
  { name: 'rejected', file: 'artifacts/shadow_v1_live/rejected.jsonl' },
] as const;

const DEFAULT_TARGETS = [0.8, 1.0, 1.6];
/** Costi per riga misurati il 28/11 (`cost-per-row-2026-11-28.json`) e dichiarati nel modello. */
const COST_MEASURED_R = 0.2889;
const COST_DECLARED_R = 0.36;
const TERMINAL_WITH_R = new Set(['TARGET', 'STOP', 'EXPIRED']);

type Market = 'EU' | 'US';

interface Row {
  file: string;
  id: string;
  ticker: string;
  market: Market;
  direction: 'LONG' | 'SHORT';
  decidedAtMs: number;
  sessionCloseMs: number;
  status: string;
  r: number | null;
  entry: number;
  stop: number;
}

interface Outcome {
  status: string;
  r: number | null;
}

interface TargetStats {
  targetR: number;
  n: number;
  statuses: Record<string, number>;
  resolved: number;
  meanR: number | null;
  medianR: number | null;
  winRatePct: number | null;
  sumR: number | null;
  meanRNetMeasured: number | null;
  meanRNetDeclared: number | null;
  breakEvenWinRatePct: number;
}

interface PopulationStats {
  label: string;
  rows: number;
  byTarget: TargetStats[];
}

function argValue(name: string): string | null {
  const prefix = `--${name}=`;
  const hit = process.argv.find((arg) => arg.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : null;
}

function readJsonl(file: string): Array<Record<string, unknown>> {
  if (!fs.existsSync(file)) return [];
  const out: Array<Record<string, unknown>> = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const text = line.trim();
    if (!text) continue;
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        out.push(parsed as Record<string, unknown>);
      }
    } catch {
      // riga corrotta: si salta
    }
  }
  return out;
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function toRow(file: string, raw: Record<string, unknown>): Row | null {
  const ticker = str(raw.ticker);
  const market = raw.market === 'EU' || raw.market === 'US' ? (raw.market as Market) : null;
  const direction = raw.direction === 'LONG' || raw.direction === 'SHORT' ? raw.direction : null;
  const decidedAtMs = num(raw.decidedAtMs);
  const sessionCloseMs = num(raw.sessionCloseMs);
  const status = str(raw.status);
  const entry = num(raw.entry) ?? num(raw.entryLevel);
  const stop = num(raw.stop) ?? num(raw.stopLossLevel);
  if (
    !ticker ||
    !market ||
    !direction ||
    decidedAtMs === null ||
    sessionCloseMs === null ||
    !status ||
    entry === null ||
    stop === null
  ) {
    return null;
  }
  const id = str(raw.id) ?? str(raw.key) ?? '';
  return {
    file,
    id,
    ticker,
    market,
    direction,
    decidedAtMs,
    sessionCloseMs,
    status,
    r: num(raw.r),
    entry,
    stop,
  };
}

/** Rigiocabilità dichiarata dal report: `file|id` delle righe ammesse. */
function replayableKeys(): Set<string> | null {
  if (!fs.existsSync(REPLAYABILITY_REPORT)) return null;
  try {
    const report = JSON.parse(fs.readFileSync(REPLAYABILITY_REPORT, 'utf8')) as {
      rows?: Array<{ file?: unknown; id?: unknown; replayable?: unknown }>;
    };
    if (!Array.isArray(report.rows)) return null;
    const keys = new Set<string>();
    for (const row of report.rows) {
      if (row.replayable !== true) continue;
      if (typeof row.file !== 'string' || typeof row.id !== 'string') continue;
      keys.add(`${row.file}|${row.id}`);
    }
    return keys.size > 0 ? keys : null;
  } catch {
    return null;
  }
}

function statsOf(targetR: number, outcomes: Outcome[]): TargetStats {
  const statuses: Record<string, number> = {};
  for (const outcome of outcomes) statuses[outcome.status] = (statuses[outcome.status] ?? 0) + 1;
  const resolved = outcomes.filter(
    (outcome) => TERMINAL_WITH_R.has(outcome.status) && outcome.r !== null
  );
  const rs = resolved.map((outcome) => outcome.r as number).sort((a, b) => a - b);
  const sumR = rs.reduce((acc, value) => acc + value, 0);
  const meanR = rs.length > 0 ? sumR / rs.length : null;
  const medianR =
    rs.length === 0
      ? null
      : rs.length % 2 === 1
        ? rs[(rs.length - 1) / 2]
        : (rs[rs.length / 2 - 1] + rs[rs.length / 2]) / 2;
  const wins = rs.filter((value) => value > 0).length;
  const round = (value: number | null) => (value === null ? null : +value.toFixed(4));
  return {
    targetR,
    n: outcomes.length,
    statuses,
    resolved: resolved.length,
    meanR: round(meanR),
    medianR: round(medianR),
    winRatePct: resolved.length > 0 ? +((wins / resolved.length) * 100).toFixed(1) : null,
    sumR: round(sumR),
    meanRNetMeasured: round(meanR === null ? null : meanR - COST_MEASURED_R),
    meanRNetDeclared: round(meanR === null ? null : meanR - COST_DECLARED_R),
    // Con payoff targetR e perdita 1 R: w*target - (1-w)*1 - cost = 0.
    breakEvenWinRatePct: +(((1 + COST_MEASURED_R) / (1 + targetR)) * 100).toFixed(1),
  };
}

function runPopulation(label: string, rows: Row[], targets: number[]): PopulationStats {
  const byTarget: TargetStats[] = [];
  for (const targetR of targets) {
    const outcomes: Outcome[] = [];
    for (const row of rows) {
      const bars = barsForShadowV1Live(row.ticker, row.market);
      const risk = Math.abs(row.entry - row.stop);
      if (!(risk > 0)) continue;
      const sign = row.direction === 'LONG' ? 1 : -1;
      const target = +(row.entry + sign * targetR * risk).toFixed(6);
      const res = evaluateShadowV1Live({
        setup: {
          candidate: { ticker: row.ticker },
          decision: 'TRADE',
          direction: row.direction,
          triggerLevel: row.entry,
          entryLevel: row.entry,
          stopLossLevel: row.stop,
          target1Level: target,
        },
        decidedAtMs: row.decidedAtMs,
        sessionCloseMs: row.sessionCloseMs,
        nowMs: Math.max(Date.now(), row.sessionCloseMs + 1),
        bars,
        seenKeys: [],
      });
      outcomes.push({ status: res.status, r: res.r });
    }
    byTarget.push(statsOf(targetR, outcomes));
  }
  return { label, rows: rows.length, byTarget };
}

function main(): number {
  const targetsRaw = argValue('targets');
  const targets = (targetsRaw ? targetsRaw.split(',') : DEFAULT_TARGETS.map(String))
    .map((value) => Number(value))
    .filter((value) => Number.isFinite(value) && value > 0);
  if (targets.length === 0) {
    console.error('Nessun target valido.');
    return 2;
  }
  const uniqueTargets = [...new Set(targets)].sort((a, b) => a - b);

  loadShadowV1LiveBarsFromDisk(path.join(process.cwd(), SHADOW_V1_LIVE_BARS_PATH), Date.now());
  const allowed = replayableKeys();

  const rowsByFile: Record<string, Row[]> = {};
  const allRows: Row[] = [];
  for (const registry of REGISTRIES) {
    const rows = readJsonl(registry.file)
      .map((raw) => toRow(registry.name, raw))
      .filter((row): row is Row => row !== null)
      .filter((row) => (allowed === null ? true : allowed.has(`${row.file}|${row.id}`)));
    rowsByFile[registry.name] = rows;
    allRows.push(...rows);
  }

  const populations: PopulationStats[] = [
    runPopulation('totale', allRows, uniqueTargets),
    ...REGISTRIES.map((registry) => runPopulation(registry.name, rowsByFile[registry.name], uniqueTargets)),
  ];

  const report = {
    version: 1,
    generatedAt: new Date().toISOString(),
    design: {
      question:
        'Stessi ingresso, stop e timing; cambia solo il livello di target. Motore evaluateShadowV1Live su barre 5m reali, zero look-ahead.',
      population:
        allowed === null
          ? 'tutte le righe dei registri (report di rigiocabilità assente: nessun filtro applicato)'
          : 'solo le righe dichiarate rigiocabili dal report di rigiocabilità',
      excluded:
        'righe non rigiocabili, righe senza entry/stop coerenti, righe con risk nullo: non sostituite, fuori dal campione.',
      costs: {
        measuredR: COST_MEASURED_R,
        declaredR: COST_DECLARED_R,
        source: 'artifacts/audit/cost-per-row-2026-11-28.json (medio 57 esiti) e 0,36 R dichiarato',
      },
      breakEven:
        'w*T1 - (1-w) - costo = 0, con perdita piena a -1 R; riportato per ogni target al costo misurato.',
      notAStrategyChange:
        'Nessuna modifica a selezione, gate o parametri: nessun target di questo esperimento è attivo.',
    },
    targets: uniqueTargets,
    populations,
    rows: allRows.length,
    byFile: Object.fromEntries(
      REGISTRIES.map((registry) => [registry.name, rowsByFile[registry.name].length])
    ),
  };

  fs.mkdirSync(path.dirname(REPORT_PATH), { recursive: true });
  fs.writeFileSync(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  for (const population of populations) {
    console.log(`\n${population.label} (n=${population.rows})`);
    for (const entry of population.byTarget) {
      const statuses = Object.entries(entry.statuses)
        .map(([key, value]) => `${key}:${value}`)
        .join(' ');
      console.log(
        `  T1=${entry.targetR.toFixed(1)}R  risolti=${entry.resolved}  ` +
          `R medio=${entry.meanR === null ? '-' : entry.meanR.toFixed(3)}  ` +
          `mediana=${entry.medianR === null ? '-' : entry.medianR.toFixed(3)}  ` +
          `win=${entry.winRatePct === null ? '-' : entry.winRatePct.toFixed(1)}%  ` +
          `netto(0,2889)=${entry.meanRNetMeasured === null ? '-' : entry.meanRNetMeasured.toFixed(3)}  ` +
          `BE=${entry.breakEvenWinRatePct.toFixed(1)}%  [${statuses}]`
      );
    }
  }
  console.log(`\nreport: ${REPORT_PATH}`);
  return 0;
}

process.exitCode = main();
