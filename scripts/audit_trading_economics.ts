/**
 * ECONOMIA DEL TRADE: quanto vale il rischio unitario (punto 6 del piano).
 *
 * Le stesse righe, gli stessi esiti, tre dimensioni del conto: rischio 10 EUR
 * (1.000 EUR al 1%), 25 EUR (2.500 EUR all'1%) e 50 EUR (5.000 EUR all'1%). La
 * commissione Trade Republic e' un costo FISSO di 2 EUR round-trip, quindi in R
 * vale 0,20 / 0,08 / 0,04: e' l'unico termine che cambia con la taglia.
 *
 * Fonti, nessuna formula duplicata per il costo:
 * - V1-live (`signals`, `near_miss`, `rejected`): R lordo registrato +
 *   `resolveTradeCost` per lo spread stimato sulle barre;
 * - Shadow V2 (`artifacts/shadow_v2/signals.jsonl`): `rGross` e `varSpreadR`
 *   gia' calcolati dal modulo, con la stessa convenzione (fee = 2 EUR / rischio).
 *
 * Intervalli: bootstrap a cluster per sessione (un giorno = un cluster), seed
 * fissa, perche' righe dello stesso giorno non sono indipendenti.
 *
 * Sola lettura. Uso: npx tsx scripts/audit_trading_economics.ts
 */

import fs from 'node:fs';
import path from 'node:path';

import type { KnowledgeBar } from '../src/knowledge/shadowAlgorithms';
import { resolveTradeCost } from '../src/server/aiTradeCost';

const ROOT = process.cwd();
const OUT_PATH = path.join(ROOT, 'artifacts', 'audit', 'trading-economics-2026-12-01.json');
const REGISTRIES = [
  { name: 'signals', file: 'artifacts/shadow_v1_live/signals.jsonl' },
  { name: 'near_miss', file: 'artifacts/shadow_v1_live/near_miss.jsonl' },
  { name: 'rejected', file: 'artifacts/shadow_v1_live/rejected.jsonl' },
] as const;
const V2_PATH = 'artifacts/shadow_v2/signals.jsonl';
const BARS_PATH = 'artifacts/shadow_v1_live/bars.json';
const FEE_ROUNDTRIP_EUR = 2;
const RISKS = [10, 25, 50] as const;
const BOOTSTRAP_REPS = 2000;
const TERMINAL = new Set(['TARGET', 'STOP', 'EXPIRED']);

interface Row {
  ticker: string;
  market: 'EU' | 'US';
  direction: 'LONG' | 'SHORT';
  sessionDate: string;
  rGross: number;
  spreadR: number | null;
}

interface GroupStats {
  label: string;
  n: number;
  days: number;
  winRatePct: number;
  meanGross: number;
  sumGross: number;
  meanNet: Record<string, number>;
  medianNet: Record<string, number>;
  meanNetCi95: Record<string, [number, number]> | null;
  breakEvenWinRatePct: Record<string, number>;
}

function readJsonl(file: string): Array<Record<string, unknown>> {
  const full = path.join(ROOT, file);
  if (!fs.existsSync(full)) return [];
  return fs
    .readFileSync(full, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function readBars(): Map<string, KnowledgeBar[]> {
  const full = path.join(ROOT, BARS_PATH);
  const byTicker = new Map<string, KnowledgeBar[]>();
  if (!fs.existsSync(full)) return byTicker;
  const parsed = JSON.parse(fs.readFileSync(full, 'utf8')) as { entries?: unknown };
  const entries = Array.isArray(parsed.entries)
    ? parsed.entries
    : parsed.entries && typeof parsed.entries === 'object'
      ? Object.values(parsed.entries)
      : [];
  for (const entry of entries as Array<{ ticker?: unknown; bars?: unknown }>) {
    if (typeof entry?.ticker === 'string' && Array.isArray(entry.bars)) {
      byTicker.set(entry.ticker, entry.bars as KnowledgeBar[]);
    }
  }
  return byTicker;
}

/** Barre attorno al fill, stessa finestra del costo per riga (5m + tolleranza). */
function barsAround(
  bars: readonly KnowledgeBar[] | undefined,
  fillBarTs: unknown
): KnowledgeBar[] | null {
  if (!bars || typeof fillBarTs !== 'number' || !Number.isFinite(fillBarTs)) return null;
  const window = 15 * 60 * 1000;
  const slice = bars.filter((bar) => Math.abs(bar.t - fillBarTs) <= window);
  return slice.length >= 2 ? slice : null;
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function v1Rows(barsByTicker: Map<string, KnowledgeBar[]>): Record<string, Row[]> {
  const out: Record<string, Row[]> = {};
  for (const registry of REGISTRIES) {
    const rows: Row[] = [];
    for (const raw of readJsonl(registry.file)) {
      const status = str(raw.status);
      const r = num(raw.r);
      const ticker = str(raw.ticker);
      const market = raw.market === 'EU' || raw.market === 'US' ? raw.market : null;
      const direction = raw.direction === 'LONG' || raw.direction === 'SHORT' ? raw.direction : null;
      const entry = num(raw.entry) ?? num(raw.entryLevel);
      const stop = num(raw.stop) ?? num(raw.stopLossLevel);
      const decidedAtMs = num(raw.decidedAtMs);
      if (!status || !TERMINAL.has(status) || r === null || !ticker || !market || !direction) continue;
      if (entry === null || stop === null) continue;
      const cost = resolveTradeCost({
        entry,
        stop,
        bars: barsAround(barsByTicker.get(ticker), raw.fillBarTs),
      });
      rows.push({
        ticker,
        market,
        direction,
        sessionDate: decidedAtMs !== null ? new Date(decidedAtMs).toISOString().slice(0, 10) : '?',
        rGross: r,
        spreadR: cost.spreadR,
      });
    }
    out[registry.name] = rows;
  }
  return out;
}

function v2Rows(): Row[] {
  const rows: Row[] = [];
  for (const raw of readJsonl(V2_PATH)) {
    const rGross = num(raw.rGross);
    const ticker = str(raw.ticker);
    const market = raw.market === 'EU' || raw.market === 'US' ? raw.market : null;
    const direction = raw.direction === 'LONG' || raw.direction === 'SHORT' ? raw.direction : null;
    const sessionDate = str(raw.sessionDate);
    const spread = num(raw.varSpreadR);
    if (rGross === null || !ticker || !market || !direction || !sessionDate || spread === null) continue;
    rows.push({ ticker, market, direction, sessionDate, rGross, spreadR: spread });
  }
  return rows;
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
  return row.rGross - (row.spreadR ?? 0) - FEE_ROUNDTRIP_EUR / risk;
}

function clusterCi(
  rows: readonly Row[],
  pick: (row: Row) => number,
  seed: number
): [number, number] | null {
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
  const lo = means[Math.floor(0.025 * means.length)];
  const hi = means[Math.min(means.length - 1, Math.ceil(0.975 * means.length) - 1)];
  return [+lo.toFixed(4), +hi.toFixed(4)];
}

function statsOf(label: string, rows: readonly Row[], seed: number): GroupStats {
  const nets: Record<string, number[]> = {};
  for (const risk of RISKS) nets[String(risk)] = rows.map((row) => netOf(row, risk));
  const netMeans: Record<string, number> = {};
  const netMedians: Record<string, number> = {};
  const ci: Record<string, [number, number]> = {};
  const breakEven: Record<string, number> = {};
  for (const risk of RISKS) {
    const key = String(risk);
    const values = [...nets[key]].sort((a, b) => a - b);
    netMeans[key] = +mean(values).toFixed(4);
    netMedians[key] =
      values.length === 0
        ? 0
        : values.length % 2 === 1
          ? +values[(values.length - 1) / 2].toFixed(4)
          : +((values[values.length / 2 - 1] + values[values.length / 2]) / 2).toFixed(4);
    const interval = clusterCi(rows, (row) => netOf(row, risk), seed);
    if (interval) ci[key] = interval;
    // payoff 1,6 R per vittoria, -1 R per perdita, costo = spread + fee(risk)
    const cost = mean(rows.map((row) => (row.spreadR ?? 0) + FEE_ROUNDTRIP_EUR / risk));
    breakEven[key] = +(((1 + cost) / 2.6) * 100).toFixed(1);
  }
  const gross = rows.map((row) => row.rGross);
  const days = new Set(rows.map((row) => row.sessionDate)).size;
  return {
    label,
    n: rows.length,
    days,
    winRatePct: +(100 * rows.filter((row) => row.rGross > 0).length / Math.max(1, rows.length)).toFixed(1),
    meanGross: +mean(gross).toFixed(4),
    sumGross: +gross.reduce((a, b) => a + b, 0).toFixed(4),
    meanNet: netMeans,
    medianNet: netMedians,
    meanNetCi95: Object.keys(ci).length > 0 ? ci : null,
    breakEvenWinRatePct: breakEven,
  };
}

function groupBy(rows: readonly Row[], keyOf: (row: Row) => string): Map<string, Row[]> {
  const map = new Map<string, Row[]>();
  for (const row of rows) {
    const key = keyOf(row);
    const bucket = map.get(key);
    if (bucket) bucket.push(row);
    else map.set(key, [row]);
  }
  return map;
}

function main(): number {
  const barsByTicker = readBars();
  const v1 = v1Rows(barsByTicker);
  const v2 = v2Rows();

  const sections: Array<{ label: string; groups: GroupStats[] }> = [];
  let seed = 20261201;
  for (const registry of REGISTRIES) {
    const rows = v1[registry.name] ?? [];
    const groups = [statsOf(`${registry.name} · totale`, rows, (seed += 1))];
    for (const [key, bucket] of groupBy(rows, (row) => `${row.market}:${row.direction}`)) {
      groups.push(statsOf(`${registry.name} · ${key}`, bucket, (seed += 1)));
    }
    sections.push({ label: registry.name, groups });
  }

  const v2Groups = [statsOf('shadow_v2 · totale', v2, (seed += 1))];
  for (const [key, bucket] of groupBy(v2, (row) => `${row.market}:${row.direction}`)) {
    v2Groups.push(statsOf(`shadow_v2 · ${key}`, bucket, (seed += 1)));
  }
  // Multi-segnali sullo stesso concetto: un trade per ticker/giorno/direzione.
  // La deduplica tiene il primo segnale della giornata, che e' quello che il desk
  // avrebbe potuto prendere davvero.
  const seen = new Set<string>();
  const v2Dedup: Row[] = [];
  for (const row of v2) {
    const key = `${row.ticker}|${row.sessionDate}|${row.direction}`;
    if (seen.has(key)) continue;
    seen.add(key);
    v2Dedup.push(row);
  }
  const dedupGroups = [statsOf('shadow_v2 dedup · totale', v2Dedup, (seed += 1))];
  for (const [key, bucket] of groupBy(v2Dedup, (row) => `${row.market}:${row.direction}`)) {
    dedupGroups.push(statsOf(`shadow_v2 dedup · ${key}`, bucket, (seed += 1)));
  }
  sections.push({ label: 'shadow_v2', groups: v2Groups });
  sections.push({ label: 'shadow_v2 (un trade per ticker/giorno/direzione)', groups: dedupGroups });

  const report = {
    version: 1,
    generatedAt: new Date().toISOString(),
    assumptions: {
      fee: `${FEE_ROUNDTRIP_EUR} EUR round-trip / rischio in EUR (0,20 R a 10 EUR, 0,08 R a 25 EUR, 0,04 R a 50 EUR)`,
      spread:
        'V1: resolveTradeCost (fee esclusa). V2: varSpreadR del record. Nessuna stima aggiunta qui.',
      net: 'rGross - spread - fee(rischio)',
      bootstrap: `cluster per sessione, ${BOOTSTRAP_REPS} repliche, seed deterministica`,
      breakEven:
        'payoff target 1,6 R, perdita -1 R: w = (1 + costo) / 2,6. Con costo che dipende dal rischio.',
      v1Population:
        'solo esiti terminali (TARGET/STOP/EXPIRED) con R numerico. Le righe senza ORB sono state rimosse dal registro prima di questo report.',
    },
    risks: RISKS,
    multiSignal: {
      rowsBefore: v2.length,
      rowsAfterDedupe: v2Dedup.length,
      duplicatesRemoved: v2.length - v2Dedup.length,
      rule: 'stesso ticker, stessa sessione, stessa direzione: vale solo il primo segnale della giornata',
    },
    sections,
  };

  fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
  fs.writeFileSync(OUT_PATH, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  for (const section of sections) {
    console.log(`\n${section.label}`);
    for (const group of section.groups) {
      const net = RISKS.map((risk) => `${risk}€=${group.meanNet[String(risk)].toFixed(3)}`).join(' ');
      const ci = group.meanNetCi95?.[String(RISKS[0])];
      console.log(
        `  ${group.label.padEnd(24)} n=${String(group.n).padStart(3)} giorni=${String(group.days).padStart(2)} ` +
          `win=${group.winRatePct.toFixed(1)}% lordo=${group.meanGross.toFixed(3)}R  netto ${net}` +
          (ci ? `  IC95(10€)=[${ci[0]}, ${ci[1]}]` : '') +
          `  BE(10€)=${group.breakEvenWinRatePct['10'].toFixed(1)}%`
      );
    }
  }
  console.log(`\nreport: ${path.relative(ROOT, OUT_PATH)}`);
  return 0;
}

process.exitCode = main();
