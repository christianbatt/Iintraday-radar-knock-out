/**
 * CONFRONTO PRE-REGISTRATO DELLE VARIANTI SHADOW V2 (2026-12-01).
 *
 * Il protocollo sta in `artifacts/audit/shadow-v2-experiment-preregistration.json`
 * e viene scritto **alla prima esecuzione**, con i parametri e la regola di
 * decisione gia' fissati. Da quel momento il confronto che conta e' solo quello
 * sulle sessioni **successive** alla registrazione: le sessioni precedenti sono
 * gia' state viste e finiscono in un blocco `inSample` dichiarato, non nel
 * verdetto.
 *
 * Varianti (id stabili, vedi `src/knowledge/shadowV2Experiment.ts`):
 * controllo 1,35 R / 18 barre; target 1,0 R; target 1,6 R; 12 barre; 24 barre;
 * tetto leva KO sui titoli alta beta (`src/config/koLeverageCap.ts`).
 *
 * Nessun default cambia: il runner passa la variante esplicitamente, il percorso
 * live resta il controllo finche' non si accende il flag.
 *
 * Uso: npx tsx scripts/audit_v2_variants.ts
 */

import fs from 'node:fs';
import path from 'node:path';

import { evaluateShadowV2OnBars } from '../src/knowledge/shadowV2';
import {
  SHADOW_V2_CONTROL_VARIANT,
  SHADOW_V2_CONTROL_TARGET_R,
  SHADOW_V2_CONTROL_VERTICAL_BARS,
  SHADOW_V2_VARIANTS,
  type ShadowV2Variant,
} from '../src/knowledge/shadowV2Experiment';
import type { IndicatorBarInput } from '../src/types/radar';
import { SHADOW_V2_HYPOTHESES } from '../src/knowledge/shadowV2';

const ROOT = process.cwd();
const BARS_PATH = path.join(ROOT, 'artifacts', 'shadow_v2', 'bars.json');
const PREREG_PATH = path.join(ROOT, 'artifacts', 'audit', 'shadow-v2-experiment-preregistration.json');
const REPORT_PATH = path.join(ROOT, 'artifacts', 'audit', 'shadow-v2-variants-2026-12-01.json');
const BAR_MS = 5 * 60_000;
const FEE_EUR = 2;
const RISKS = [25, 50] as const;
const BOOTSTRAP_REPS = 2000;

interface Row {
  variant: string;
  ticker: string;
  market: 'EU' | 'US';
  direction: 'LONG' | 'SHORT';
  sessionDate: string;
  rGross: number;
  spreadR: number;
}

interface VariantStats {
  id: string;
  targetR: number;
  verticalBars: number;
  capLeverage: boolean;
  n: number;
  days: number;
  winRatePct: number;
  meanGross: number;
  meanNet: Record<string, number>;
  meanNetCi95: Record<string, [number, number]>;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function mean(values: readonly number[]): number {
  return values.length === 0 ? 0 : values.reduce((a, b) => a + b, 0) / values.length;
}

function netOf(row: Row, risk: number): number {
  return row.rGross - row.spreadR - FEE_EUR / risk;
}

function clusterCi(rows: readonly Row[], pick: (row: Row) => number, seed: number): [number, number] | null {
  const byDay = new Map<string, Row[]>();
  for (const row of rows) {
    const bucket = byDay.get(row.sessionDate);
    if (bucket) bucket.push(row);
    else byDay.set(row.sessionDate, [row]);
  }
  const days = [...byDay.values()];
  if (days.length < 3) return null;
  const rand = mulberry32(seed);
  const means: number[] = [];
  for (let rep = 0; rep < BOOTSTRAP_REPS; rep += 1) {
    const sample: number[] = [];
    for (let k = 0; k < days.length; k += 1) {
      const day = days[Math.floor(rand() * days.length)];
      for (const row of day) sample.push(pick(row));
    }
    means.push(mean(sample));
  }
  means.sort((a, b) => a - b);
  return [
    +means[Math.floor(0.025 * means.length)].toFixed(4),
    +means[Math.min(means.length - 1, Math.ceil(0.975 * means.length) - 1)].toFixed(4),
  ];
}

function statsOf(variant: ShadowV2Variant, rows: readonly Row[], seed: number): VariantStats {
  const nets: Record<string, number> = {};
  const ci: Record<string, [number, number]> = {};
  for (const risk of RISKS) {
    const key = String(risk);
    nets[key] = +mean(rows.map((row) => netOf(row, risk))).toFixed(4);
    const interval = clusterCi(rows, (row) => netOf(row, risk), seed);
    if (interval) ci[key] = interval;
  }
  const gross = rows.map((row) => row.rGross);
  return {
    id: variant.id,
    targetR: variant.targetR,
    verticalBars: variant.verticalBars,
    capLeverage: variant.capLeverage,
    n: rows.length,
    days: new Set(rows.map((row) => row.sessionDate)).size,
    winRatePct: +(100 * rows.filter((row) => row.rGross > 0).length / Math.max(1, rows.length)).toFixed(1),
    meanGross: +mean(gross).toFixed(4),
    meanNet: nets,
    meanNetCi95: ci,
  };
}

function readBars(): Array<{ ticker: string; market: 'EU' | 'US'; bars: IndicatorBarInput[] }> {
  if (!fs.existsSync(BARS_PATH)) return [];
  const parsed = JSON.parse(fs.readFileSync(BARS_PATH, 'utf8')) as { entries?: unknown };
  const entries = Array.isArray(parsed.entries)
    ? parsed.entries
    : parsed.entries && typeof parsed.entries === 'object'
      ? Object.values(parsed.entries)
      : [];
  const out: Array<{ ticker: string; market: 'EU' | 'US'; bars: IndicatorBarInput[] }> = [];
  for (const entry of entries as Array<{ ticker?: unknown; market?: unknown; bars?: unknown }>) {
    if (typeof entry?.ticker !== 'string' || !Array.isArray(entry.bars)) continue;
    if (entry.market !== 'EU' && entry.market !== 'US') continue;
    out.push({ ticker: entry.ticker, market: entry.market, bars: entry.bars as IndicatorBarInput[] });
  }
  return out;
}

function buildRows(
  bars: ReturnType<typeof readBars>,
  variant: ShadowV2Variant,
  nowMs: number
): Row[] {
  const rows: Row[] = [];
  for (const entry of bars) {
    const records = evaluateShadowV2OnBars(entry.ticker, entry.market, entry.bars, {
      nowMs,
      variant,
    });
    for (const rec of records) {
      if (rec.status !== 'RESOLVED') continue;
      if (rec.rGross == null || rec.varSpreadR == null) continue;
      if (rec.direction !== 'LONG' && rec.direction !== 'SHORT') continue;
      rows.push({
        variant: variant.id,
        ticker: rec.ticker,
        market: rec.market,
        direction: rec.direction,
        sessionDate: rec.sessionDate,
        rGross: rec.rGross,
        spreadR: rec.varSpreadR,
      });
    }
  }
  return rows;
}

function writePreregistrationIfMissing(nowIso: string): { registeredAt: string; created: boolean } {
  if (fs.existsSync(PREREG_PATH)) {
    const existing = JSON.parse(fs.readFileSync(PREREG_PATH, 'utf8')) as { registeredAt?: unknown };
    return {
      registeredAt: typeof existing.registeredAt === 'string' ? existing.registeredAt : nowIso,
      created: false,
    };
  }
  const prereg = {
    version: 1,
    registeredAt: nowIso,
    registeredBeforeLooking: true,
    origin: 'richiesta esplicita del 2026-12-01: parametrizzare V2 e confrontare senza cambiare i default',
    control: SHADOW_V2_CONTROL_VARIANT,
    controlMatchesHypotheses: {
      targetR: SHADOW_V2_CONTROL_TARGET_R === SHADOW_V2_HYPOTHESES.TARGET_R,
      verticalBars: SHADOW_V2_CONTROL_VERTICAL_BARS === SHADOW_V2_HYPOTHESES.VERTICAL_BARS,
    },
    variants: SHADOW_V2_VARIANTS,
    primaryMetric:
      'R netto medio per trade risolto a rischio 50 EUR (fee 2 EUR = 0,04 R) su barre 5m reali',
    secondaryMetrics: [
      'R lordo medio',
      'win rate',
      'R netto a rischio 25 EUR',
      'intervallo bootstrap a cluster per sessione (2000 repliche, seed 20261201)',
    ],
    decisionRule: [
      'la variante si promuove solo se l IC95 per sessione del R netto a 50 EUR sta tutto sopra 0',
      'e se il segno e coerente in almeno due dei gruppi EU/US × LONG/SHORT con n >= 10',
      'altrimenti resta spenta: con meno di 8 settimane di dati il confronto e descrittivo',
    ],
    evaluationWindow:
      'solo sessioni con sessionDate successiva al giorno di registeredAt; le sessioni precedenti sono inSample e non decidono',
    leakageNote:
      'le barre disponibili coprono le sessioni gia osservate: fino a quando non esistono sessioni successive, outOfSample ha 0 righe',
    seed: 20261201,
  };
  fs.mkdirSync(path.dirname(PREREG_PATH), { recursive: true });
  fs.writeFileSync(PREREG_PATH, `${JSON.stringify(prereg, null, 2)}\n`, 'utf8');
  return { registeredAt: nowIso, created: true };
}

function main(): number {
  const bars = readBars();
  if (bars.length === 0) {
    console.error('bars.json di Shadow V2 assente: niente da valutare.');
    return 2;
  }
  const lastBarMs = Math.max(
    ...bars.flatMap((entry) => entry.bars.map((bar) => bar.t)).filter((t) => Number.isFinite(t))
  );
  const nowMs = lastBarMs + BAR_MS;
  const nowIso = new Date().toISOString();
  const prereg = writePreregistrationIfMissing(nowIso);
  const windowStartDate = prereg.registeredAt.slice(0, 10);

  const allRows: Row[] = [];
  let seed = 20261201;
  for (const variant of SHADOW_V2_VARIANTS) {
    allRows.push(...buildRows(bars, variant, nowMs));
    seed += 1;
  }

  const inSample: VariantStats[] = [];
  const outOfSample: VariantStats[] = [];
  seed = 20261201;
  for (const variant of SHADOW_V2_VARIANTS) {
    const rows = allRows.filter((row) => row.variant === variant.id);
    inSample.push(statsOf(variant, rows.filter((row) => row.sessionDate <= windowStartDate), (seed += 1)));
    outOfSample.push(statsOf(variant, rows.filter((row) => row.sessionDate > windowStartDate), (seed += 1)));
  }

  const report = {
    version: 1,
    generatedAt: nowIso,
    preregistration: path.relative(ROOT, PREREG_PATH),
    registeredAt: prereg.registeredAt,
    windowStartDate,
    bars: {
      tickers: bars.length,
      lastBarIso: new Date(lastBarMs).toISOString(),
      evaluatedAtIso: new Date(nowMs).toISOString(),
      source: path.relative(ROOT, BARS_PATH),
    },
    flags: {
      liveDefault: 'control (SHADOW_V2_EXPERIMENT non impostato)',
      liveSwitch: 'SHADOW_V2_EXPERIMENT=1 + SHADOW_V2_VARIANT=<id>',
    },
    decisionPossible: outOfSample.some((entry) => entry.n > 0),
    outOfSampleNote:
      'Le sessioni successive alla registrazione non esistono ancora: il verdetto si legge qui, e per ora e vuoto per costruzione.',
    outOfSample,
    inSample,
  };

  fs.mkdirSync(path.dirname(REPORT_PATH), { recursive: true });
  fs.writeFileSync(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  console.log(`pre-registrazione: ${prereg.created ? 'creata' : 'esistente'} · finestra > ${windowStartDate}`);
  console.log(`barre: ${bars.length} ticker, ultima ${report.bars.lastBarIso}`);
  console.log('\nIN-SAMPLE (descrittivo, non decide)');
  for (const entry of inSample) {
    const net = RISKS.map((risk) => `${risk}€=${entry.meanNet[String(risk)].toFixed(3)}`).join(' ');
    const ci = entry.meanNetCi95['50'];
    console.log(
      `  ${entry.id.padEnd(13)} t=${entry.targetR} barre=${String(entry.verticalBars).padStart(2)} ` +
        `cap=${entry.capLeverage ? 'si' : 'no'} n=${String(entry.n).padStart(3)} giorni=${String(entry.days).padStart(2)} ` +
        `win=${entry.winRatePct.toFixed(1)}% lordo=${entry.meanGross.toFixed(3)}R netto ${net}` +
        (ci ? `  IC95(50€)=[${ci[0]}, ${ci[1]}]` : '')
    );
  }
  console.log('\nOUT-OF-SAMPLE (decide)');
  const evaluated = outOfSample.filter((entry) => entry.n > 0);
  if (evaluated.length === 0) {
    console.log('  nessuna sessione successiva alla registrazione: verdetto non disponibile.');
  } else {
    for (const entry of evaluated) {
      const ci = entry.meanNetCi95['50'];
      console.log(
        `  ${entry.id.padEnd(13)} n=${entry.n} netto50=${entry.meanNet['50'].toFixed(3)}` +
          (ci ? ` IC95=[${ci[0]}, ${ci[1]}]` : '')
      );
    }
  }
  console.log(`\nreport: ${path.relative(ROOT, REPORT_PATH)}`);
  return 0;
}

process.exitCode = main();
