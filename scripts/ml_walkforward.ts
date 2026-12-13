#!/usr/bin/env bun
/**
 * scripts/ml_walkforward.ts — Sprint 7.3: validazione del selector ML.
 *
 * Flusso: dataset temporale -> walk-forward 4-fold con selezione feature per
 * fold -> modello dell'ultimo fold sul holdout 20% -> confronto con la
 * migliore configurazione rule-based dello Sprint 6 (score 40/50 + veto
 * Supertrend off).
 *
 * Il modello e' un gradient boosting di alberi in TypeScript (src/ml/gbdt.ts):
 * il pacchetto npm `lightgbm` non si compila su questa macchina (manca cmake).
 * Stessa famiglia di algoritmo, nessuna dipendenza esterna.
 *
 * Uso:
 *   npx tsx scripts/ml_walkforward.ts
 *   npx tsx scripts/ml_walkforward.ts --symbols=all --days=60 --step=30 --refresh
 */
import { DEFAULT_TRADE_REPUBLIC_UNDERLYINGS } from '../src/data/defaultUnderlyings';
import { calculateCandidateScore } from '../src/utils/calculator';
import { extractFeatures } from '../src/ml/features';
import { temporalSplit, type MLSample } from '../src/ml/dataset';
import { trainWalkForward, simulateMetrics } from '../src/ml/trainer';
import { DEFAULT_GBDT_CONFIG } from '../src/ml/gbdt';
import { applyEmissionGuard } from './emission_guard';
import {
  BASELINE_SYMBOLS,
  arg,
  applyOverrides,
  buildDataset,
  hasFlag,
  loadSeries,
  metrics,
  runEngine,
  trailingBars,
  type Series,
  type TradeRow,
} from './baseline_sprint2';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const DAYS = Number(arg('days', '60'));
const STEP = Number(arg('step', '30'));
const REFRESH = hasFlag('refresh');
const CACHE = arg('cache', '/tmp/ml_dataset.json');
const FOLDS = Number(arg('folds', '4'));
const HOLDOUT_PCT = 0.2;
const symbolsArg = arg('symbols', 'all');
const SYMBOLS =
  symbolsArg === 'all'
    ? DEFAULT_TRADE_REPUBLIC_UNDERLYINGS.map((u) => u.ticker)
    : symbolsArg
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0);

/** Configurazione rule-based migliore dello Sprint 6. */
const RULE_BEST = { MIN_SCORE_EU: 40, MIN_SCORE_US: 50, SUPERTREND_VETO_ENABLED: false };

interface CacheRow {
  symbol: string;
  day: string;
  decisionTs: number;
  features: number[];
  label: number;
  emitted: boolean;
}

async function buildSamples(): Promise<{ samples: MLSample[]; notes: string[] }> {
  const seriesBySymbol = new Map<string, Series>();
  const notes: string[] = [];
  for (const symbol of SYMBOLS) {
    try {
      seriesBySymbol.set(symbol, await loadSeries(symbol, REFRESH));
    } catch (e) {
      notes.push(`${symbol}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  const dataset = buildDataset(SYMBOLS, seriesBySymbol, DAYS, STEP);
  for (const note of dataset.missing) notes.push(note);

  const restore = applyOverrides(RULE_BEST);
  let rows: TradeRow[] = [];
  try {
    rows = runEngine(dataset);
  } finally {
    restore();
  }
  const byKey = new Map<string, TradeRow>();
  for (const row of rows) byKey.set(`${row.symbol}|${row.decisionTs}`, row);

  const samples: MLSample[] = [];
  let noLevels = 0;
  for (const point of dataset.points) {
    const row = byKey.get(`${point.symbol}|${point.decisionTs}`);
    if (row === undefined || row.entry === null || row.stop === null || row.target === null || row.r === null) {
      noLevels += 1;
      continue;
    }
    // Solo ingressi ancora validi: G4 (trigger gia' superato) e G10 (stop gia'
    // toccato) descrivono un livello che il mercato ha lasciato indietro. Il
    // loro esito e' +1.35R "gratis" e insegnerebbe al modello a comprare prezzi
    // che non esistono piu'. Restano fuori dal dataset.
    if (row.gates.includes('G4') || row.gates.includes('G10')) {
      noLevels += 1;
      continue;
    }
    const bars = trailingBars(dataset.barsBySymbol.get(point.symbol) ?? [], point.decisionTs);
    const score = calculateCandidateScore(point.quote, 0, null).total;
    samples.push({
      symbol: point.symbol,
      day: point.day,
      decisionTs: point.decisionTs,
      features: extractFeatures({
        quote: point.quote,
        bars,
        setup: { entry: row.entry, stop: row.stop, target: row.target },
        score,
      }),
      label: row.r,
      emitted: row.emitted,
    });
  }
  notes.push(`punti senza livelli o senza esito: ${noLevels}`);
  return { samples, notes };
}

function loadCached(): MLSample[] | null {
  if (REFRESH || !existsSync(CACHE)) return null;
  try {
    const raw: unknown = JSON.parse(readFileSync(CACHE, 'utf8'));
    if (!Array.isArray(raw)) return null;
    const rows = raw as CacheRow[];
    return rows.map((row) => ({
      symbol: row.symbol,
      day: row.day,
      decisionTs: row.decisionTs,
      features: row.features,
      label: row.label,
      emitted: row.emitted,
    }));
  } catch {
    return null;
  }
}

function saveCache(samples: readonly MLSample[]): void {
  const rows: CacheRow[] = samples.map((s) => ({
    symbol: s.symbol,
    day: s.day,
    decisionTs: s.decisionTs,
    features: s.features,
    label: s.label,
    emitted: s.emitted,
  }));
  writeFileSync(CACHE, JSON.stringify(rows));
}

const cached = loadCached();
let samples: MLSample[];
if (cached !== null) {
  samples = cached;
  console.log(`dataset dalla cache ${CACHE}: ${samples.length} campioni`);
} else {
  const built = await buildSamples();
  samples = built.samples;
  for (const note of built.notes) console.log(`nota: ${note}`);
  saveCache(samples);
  console.log(`dataset costruito: ${samples.length} campioni -> ${CACHE}`);
}

const days = [...new Set(samples.map((s) => s.day))].sort();
const labels = samples.map((s) => s.label);
const meanLabel = labels.reduce((a, b) => a + b, 0) / Math.max(1, labels.length);
const positive = labels.filter((v) => v > 0).length;
console.log(
  `campioni ${samples.length} | ${samples[0]?.features.length ?? 0} feature | ${days.length} sedute | ` +
    `label media ${meanLabel.toFixed(3)}R | positivi ${((positive / Math.max(1, labels.length)) * 100).toFixed(1)}%`
);

const split = temporalSplit(samples, 1 - HOLDOUT_PCT);
console.log(
  `split temporale: walk-forward ${split.train.length} campioni (${new Set(split.train.map((s) => s.day)).size} sedute) | ` +
    `holdout ${split.test.length} campioni (${new Set(split.test.map((s) => s.day)).size} sedute da ${split.cutDay ?? '-'})`
);

const wf = trainWalkForward(split.train, { folds: FOLDS, config: DEFAULT_GBDT_CONFIG });
console.log(`\nWalk-forward ${FOLDS} fold | feature selezionate per fold (solo train)`);
for (const fold of wf.folds) {
  console.log(
    `  fold ${fold.fold} train ${fold.trainDays[0]}..${fold.trainDays[1]} test ${fold.testDays[0]}..${fold.testDays[1]} ` +
      `| feature ${fold.features.length} | alberi ${fold.nTrees} | soglia ${fold.threshold} | ` +
      `trade ${fold.test.nTrades} NetR ${fold.test.netR} WR ${fold.test.winRatePct}% PF ${fold.test.profitFactor} ` +
      `RMSE ${fold.test.rmse} signAcc ${fold.test.signAccuracyPct}%`
  );
}
if (wf.folds.length === 0) {
  console.log('  nessun fold addestrabile: dati insufficienti');
  process.exit(1);
}

const last = wf.folds[wf.folds.length - 1];
const holdoutDays = [...new Set(split.test.map((s) => s.day))].length;
const mlHoldout = simulateMetrics(split.test, last.model, last.threshold, holdoutDays);
console.log(
  `\nML sul holdout (modello fold ${last.fold}, soglia ${last.threshold}): trade ${mlHoldout.nTrades} ` +
    `NetR ${mlHoldout.netR} meanR ${mlHoldout.meanR} WR ${mlHoldout.winRatePct}% PF ${mlHoldout.profitFactor} ` +
    `MaxDD ${mlHoldout.maxDdPct}% trade/sett ${mlHoldout.tradesPerWeek} RMSE ${mlHoldout.rmse}`
);

// ------------------------------------------------- rule-based sullo stesso holdout
console.log('\nBaseline rule-based sugli stessi giorni (score 40/50 + veto Supertrend off)');
const wfDays = new Set([...new Set(split.train.map((s) => s.day))]);
const holdoutDaySet = new Set([...new Set(split.test.map((s) => s.day))]);
void wfDays;
const seriesBySymbol = new Map<string, Series>();
const notes: string[] = [];
for (const symbol of SYMBOLS) {
  try {
    seriesBySymbol.set(symbol, await loadSeries(symbol, false));
  } catch (e) {
    notes.push(`${symbol}: ${e instanceof Error ? e.message : String(e)}`);
  }
}
const dataset = buildDataset(SYMBOLS, seriesBySymbol, DAYS, STEP);
const holdoutPoints = dataset.points.filter((p) => holdoutDaySet.has(p.day));
const restore = applyOverrides(RULE_BEST);
let ruleRows: TradeRow[] = [];
try {
  ruleRows = applyEmissionGuard(runEngine({ points: holdoutPoints, barsBySymbol: dataset.barsBySymbol, missing: [] }));
} finally {
  restore();
}
const rule = metrics(ruleRows);
const rulePerWeek = rule.trades / Math.max(1, holdoutDaySet.size / 5);
console.log(
  `  trade ${rule.trades} NetR ${rule.sumR ?? 0} meanR ${rule.meanR ?? 0} WR ${rule.winRatePct ?? 0}% ` +
    `PF ${rule.profitFactor ?? 0} MaxDD ${rule.maxDdPct ?? 0}% trade/sett ${rulePerWeek.toFixed(1)}`
);

// ------------------------------------------------------- latenza di serving
const latencies: number[] = [];
for (const point of holdoutPoints.slice(0, 300)) {
  const bars = trailingBars(dataset.barsBySymbol.get(point.symbol) ?? [], point.decisionTs);
  const start = process.hrtime.bigint();
  extractFeatures({ quote: point.quote, bars, setup: null, score: 60 });
  latencies.push(Number(process.hrtime.bigint() - start) / 1e6);
}
latencies.sort((a, b) => a - b);
if (latencies.length > 0) {
  console.log(
    `\nServing (stessa funzione del FeatureStore) su ${latencies.length} quote reali: ` +
      `p50 ${latencies[Math.floor(latencies.length * 0.5)].toFixed(3)} ms | ` +
      `p95 ${latencies[Math.floor(latencies.length * 0.95)].toFixed(3)} ms | ` +
      `max ${latencies[latencies.length - 1].toFixed(3)} ms`
  );
}

// ------------------------------------------------------------------------ gate
const mlNetR = mlHoldout.netR;
const beats = rule.sumR !== null && mlNetR > rule.sumR * 1.2;
const passes =
  mlNetR > 0.15 && mlHoldout.profitFactor > 1.3 && mlHoldout.winRatePct > 50 && beats;
console.log('\nGATE:');
console.log(`  NetR > 0.15          ${mlNetR > 0.15 ? 'si' : 'no'} (${mlNetR})`);
console.log(`  PF > 1.3             ${mlHoldout.profitFactor > 1.3 ? 'si' : 'no'} (${mlHoldout.profitFactor})`);
console.log(`  WR > 50%             ${mlHoldout.winRatePct > 50 ? 'si' : 'no'} (${mlHoldout.winRatePct}%)`);
console.log(
  `  NetR > rule-based+20% ${beats ? 'si' : 'no'} (ML ${mlNetR} vs rule ${rule.sumR ?? 0})`
);
console.log(`\nESITO: ${passes ? 'ML VALIDATO' : 'ML NON VALIDATO'}`);
