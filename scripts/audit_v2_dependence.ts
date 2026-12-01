/**
 * Audit V2 — quante scommesse indipendenti ci sono davvero.
 *
 * Tre domande che cambiano la lettura dei 131 segnali:
 * 1. duplicati: lo stesso ticker che rientra nella stessa sessione e direzione
 *    paga due volte lo stesso movimento. La regola "primo segnale" e' registrata
 *    qui (`artifacts/audit/shadow-v2-dedupe-preregistration.json`) e confrontata
 *    con il controllo **sulle stesse sessioni**: non cambia il motore e non e'
 *    attiva in produzione.
 * 2. US SHORT: il sottoinsieme con il lordo migliore e' stato guardato prima di
 *    registrarlo, quindi conta solo sulle sessioni successive
 *    (`artifacts/audit/shadow-v2-us-short-preregistration.json`).
 * 3. dipendenza: concorrenza intraday, correlazione tra ticker sui rendimenti
 *    giornalieri e intervallo di confidenza su cluster giorno × gruppo invece
 *    che per solo giorno.
 *
 * Le pre-registrazioni vengono scritte alla prima esecuzione e non riscritte.
 *
 * Uso: npm run audit:v2-dependence
 */
import fs from 'node:fs';
import path from 'node:path';

import { loadShadowV2Records } from '../src/server/shadowV2Collector';
import {
  SHADOW_V2_HYPOTHESES,
  clusterBootstrapSignFlipPValue,
  computeShadowV2ConcurrencyRisk,
  computeShadowV2TickerDependence,
  shadowV2DayGroupKey,
  shadowV2VariantIdOf,
  type ShadowV2Record,
} from '../src/knowledge/shadowV2';
import {
  SHADOW_V2_DEDUPE_VARIANT_ID,
  SHADOW_V2_US_SHORT_SUBSET,
  dedupeShadowV2FirstSignal,
  isInShadowV2UsShortSubset,
} from '../src/knowledge/shadowV2Experiment';

const ROOT = process.cwd();
const AUDIT_DIR = path.join(ROOT, 'artifacts', 'audit');
const DEDUPE_PREREG_PATH = path.join(AUDIT_DIR, 'shadow-v2-dedupe-preregistration.json');
const US_SHORT_PREREG_PATH = path.join(AUDIT_DIR, 'shadow-v2-us-short-preregistration.json');
const FEE_ROUNDTRIP_EUR = 2;
const RISK_EUR = 50;
const BOOTSTRAP_REPS = 2000;
const MIN_GROUP_N = 10;

interface SampleStats {
  n: number;
  sessions: number;
  winRatePct: number | null;
  meanGross: number | null;
  sumNet50: number | null;
  meanNet50: number | null;
  ci95Net50: [number, number] | null;
  groups: Record<string, { n: number; meanNet50: number | null; positive: boolean | null }>;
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

function mean(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  return values.reduce((a, b) => a + b, 0) / values.length;
}

function round(value: number | null, digits = 4): number | null {
  return value == null ? null : +value.toFixed(digits);
}

/** R netto a rischio 50 EUR, ricostruito da lordo e spread del motore (fee 2 EUR = 0,04 R). */
function net50(record: ShadowV2Record): number | null {
  if (record.rGross == null || record.varSpreadR == null) return null;
  if (!Number.isFinite(record.rGross) || !Number.isFinite(record.varSpreadR)) return null;
  return record.rGross - Math.max(0, record.varSpreadR) - FEE_ROUNDTRIP_EUR / RISK_EUR;
}

function resolvedRows(records: readonly ShadowV2Record[]): ShadowV2Record[] {
  return records.filter((r) => r.status === 'RESOLVED' && net50(r) != null);
}

function clusterCiNet50(rows: readonly ShadowV2Record[], seed: number): [number, number] | null {
  const bySession = new Map<string, number[]>();
  for (const row of rows) {
    const value = net50(row);
    if (value == null) continue;
    const bucket = bySession.get(row.sessionDate);
    if (bucket) bucket.push(value);
    else bySession.set(row.sessionDate, [value]);
  }
  const sessions = [...bySession.values()];
  if (sessions.length < 3) return null;
  const rand = mulberry32(seed);
  const means: number[] = [];
  for (let rep = 0; rep < BOOTSTRAP_REPS; rep += 1) {
    const sample: number[] = [];
    for (let k = 0; k < sessions.length; k += 1) {
      const session = sessions[Math.floor(rand() * sessions.length)];
      for (const value of session) sample.push(value);
    }
    const m = mean(sample);
    if (m != null) means.push(m);
  }
  means.sort((a, b) => a - b);
  return [
    +means[Math.floor(0.025 * means.length)].toFixed(4),
    +means[Math.min(means.length - 1, Math.ceil(0.975 * means.length) - 1)].toFixed(4),
  ];
}

function statsOf(rows: readonly ShadowV2Record[], seed: number): SampleStats {
  const nets = rows.map(net50).filter((v): v is number => v != null);
  const gross = rows.map((r) => r.rGross).filter((v): v is number => v != null);
  const groups: SampleStats['groups'] = {};
  for (const key of ['EU|LONG', 'EU|SHORT', 'US|LONG', 'US|SHORT']) {
    const [market, direction] = key.split('|');
    const subset = rows.filter((r) => r.market === market && r.direction === direction);
    const subsetMean = mean(subset.map(net50).filter((v): v is number => v != null));
    groups[key] = {
      n: subset.length,
      meanNet50: round(subsetMean),
      positive: subsetMean == null ? null : subsetMean > 0,
    };
  }
  return {
    n: rows.length,
    sessions: new Set(rows.map((r) => r.sessionDate)).size,
    winRatePct: rows.length > 0 ? round((100 * rows.filter((r) => (r.rGross ?? 0) > 0).length) / rows.length, 1) : null,
    meanGross: round(mean(gross)),
    sumNet50: round(nets.reduce((a, b) => a + b, 0), 2),
    meanNet50: round(mean(nets)),
    ci95Net50: clusterCiNet50(rows, seed),
    groups,
  };
}

function readOrWritePreregistration(
  filePath: string,
  build: (registeredAt: string) => unknown
): { registeredAt: string; created: boolean } {
  const nowIso = new Date().toISOString();
  if (fs.existsSync(filePath)) {
    const existing = JSON.parse(fs.readFileSync(filePath, 'utf8')) as { registeredAt?: unknown };
    return {
      registeredAt: typeof existing.registeredAt === 'string' ? existing.registeredAt : nowIso,
      created: false,
    };
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(build(nowIso), null, 2)}\n`, 'utf8');
  return { registeredAt: nowIso, created: true };
}

function main(): number {
  const signalsPath = path.join(ROOT, 'artifacts', 'shadow_v2', 'signals.jsonl');
  const all = loadShadowV2Records(signalsPath);
  if (all.length === 0) {
    console.error(`Nessun record Shadow V2 in ${path.relative(ROOT, signalsPath)}.`);
    return 2;
  }
  const control = resolvedRows(all.filter((r) => shadowV2VariantIdOf(r) === 'control'));

  // -------------------------------------------------------------------------
  // 1. Regola di portafoglio: primo segnale per ticker/sessione/direzione
  // -------------------------------------------------------------------------
  const dedupe = dedupeShadowV2FirstSignal(control);
  const dedupePrereg = readOrWritePreregistration(DEDUPE_PREREG_PATH, (registeredAt) => ({
    version: 1,
    registeredAt,
    kind: 'portfolio-rule',
    variantId: SHADOW_V2_DEDUPE_VARIANT_ID,
    engineUnchanged: true,
    liveActive: false,
    rule:
      'stesso ticker + sessione + direzione: si tiene solo il primo segnale per signalBarTs, i successivi sono scartati. Ingressi, stop, target e barriera restano quelli del controllo.',
    origin: 'follow-up n.4 della lista Shadow V2 del 2026-12-01: i duplicati non sono scommesse indipendenti',
    primaryMetric: 'R netto medio per trade a rischio 50 EUR (fee 2 EUR = 0,04 R) sul motore del controllo',
    decisionRule: [
      'la regola si adotta solo se sulle sessioni successive alla registrazione il netto medio a 50 EUR per trade e superiore a quello del controllo senza dedupe',
      'e la somma R netta non e inferiore: il dedupe riduce il numero di trade, quindi una media migliore non basta',
      "e l IC95 a cluster per sessione della differenza (dedupe - controllo) sta tutto sopra 0",
    ],
    evaluationWindow:
      'solo sessioni con sessionDate successiva al giorno di registeredAt; le sessioni precedenti sono inSample e non decidono',
    leakageNote:
      'i duplicati sono stati contati prima di questa registrazione: quel conteggio e inSample e non entra nel verdetto',
    inSampleObservation: {
      resolvedBeforeRegistration: control.length,
      resolvedAfterDedupe: dedupe.kept.length,
      dropped: dedupe.dropped.length,
      note: 'osservazione descrittiva scritta alla registrazione, non un risultato',
    },
    seed: SHADOW_V2_HYPOTHESES.BOOTSTRAP_SEED,
  }));

  // -------------------------------------------------------------------------
  // 2. Sotto-analisi pre-registrata US SHORT
  // -------------------------------------------------------------------------
  const usShortPrereg = readOrWritePreregistration(US_SHORT_PREREG_PATH, (registeredAt) => {
    const subset = control.filter(isInShadowV2UsShortSubset);
    const observed = statsOf(subset, SHADOW_V2_HYPOTHESES.BOOTSTRAP_SEED);
    return {
      version: 1,
      registeredAt,
      kind: 'subgroup',
      subset: SHADOW_V2_US_SHORT_SUBSET,
      origin:
        'follow-up n.5 della lista Shadow V2 del 2026-12-01: il sottoinsieme US SHORT e stato guardato in-sample prima di scrivere questa regola',
      hypothesis:
        'sui titoli USA i segnali SHORT di Shadow V2 hanno un R lordo medio migliore dei LONG; se e vero out-of-sample il gruppo merita una lettura separata, non un peso maggiore',
      primaryMetric: 'R netto medio per trade a rischio 50 EUR sul sottoinsieme US SHORT',
      confirmationCriteria: [
        `almeno ${MIN_GROUP_N} trade risolti e almeno 10 sessioni distinte nel sottoinsieme out-of-sample`,
        "IC95 a cluster per sessione del netto a 50 EUR tutto sopra 0",
        'il segno resta positivo anche togliendo il giorno migliore (leave-one-session-out)',
      ],
      decisionRule: [
        'se i criteri si avverano, il gruppo resta una sotto-analisi dichiarata e non una variante attiva',
        'se non si avverano, la differenza in-sample era rumore e il gruppo non si rilegge piu',
      ],
      evaluationWindow:
        'solo sessioni con sessionDate successiva al giorno di registeredAt; le sessioni precedenti sono inSample e non decidono',
      leakageNote:
        'la differenza in-sample e gia stata osservata: per questo il verdetto si legge solo sulle sessioni successive',
      inSampleObservation: {
        n: observed.n,
        sessions: observed.sessions,
        meanGross: observed.meanGross,
        meanNet50: observed.meanNet50,
        ci95Net50: observed.ci95Net50,
        note: 'osservazione descrittiva scritta alla registrazione, non un risultato',
      },
      seed: SHADOW_V2_HYPOTHESES.BOOTSTRAP_SEED,
    };
  });

  const dedupeWindowStart = dedupePrereg.registeredAt.slice(0, 10);
  const usShortWindowStart = usShortPrereg.registeredAt.slice(0, 10);

  const dedupeInSample = control.filter((r) => r.sessionDate <= dedupeWindowStart);
  const dedupeInSampleKept = dedupeShadowV2FirstSignal(dedupeInSample).kept;
  const dedupeOutSample = control.filter((r) => r.sessionDate > dedupeWindowStart);
  const dedupeOutSampleKept = dedupeShadowV2FirstSignal(dedupeOutSample).kept;

  const usShortInSample = control.filter(
    (r) => r.sessionDate <= usShortWindowStart && isInShadowV2UsShortSubset(r)
  );
  const usShortOutSample = control.filter(
    (r) => r.sessionDate > usShortWindowStart && isInShadowV2UsShortSubset(r)
  );

  // -------------------------------------------------------------------------
  // 3. Dipendenza: concorrenza, correlazione tra ticker, cluster giorno × gruppo
  // -------------------------------------------------------------------------
  const concurrency = computeShadowV2ConcurrencyRisk(control);
  const tickerDependence = computeShadowV2TickerDependence(control);
  const bootBySession = clusterBootstrapSignFlipPValue(control);
  const bootByGroup = clusterBootstrapSignFlipPValue(
    control,
    SHADOW_V2_HYPOTHESES.BOOTSTRAP_ITERATIONS,
    SHADOW_V2_HYPOTHESES.BOOTSTRAP_SEED,
    shadowV2DayGroupKey
  );

  const seed = SHADOW_V2_HYPOTHESES.BOOTSTRAP_SEED;
  const report = {
    version: 1,
    generatedAt: new Date().toISOString(),
    source: path.relative(ROOT, signalsPath),
    population: {
      recordsInFile: all.length,
      controlResolved: control.length,
      sessions: new Set(control.map((r) => r.sessionDate)).size,
      note: 'Solo record della variante control con status RESOLVED e rGross/varSpreadR finiti.',
    },
    dedupe: {
      preregistration: path.relative(ROOT, DEDUPE_PREREG_PATH),
      registeredAt: dedupePrereg.registeredAt,
      windowStartDate: dedupeWindowStart,
      inSample: {
        control: statsOf(dedupeInSample, seed),
        dedupe: statsOf(dedupeInSampleKept, seed),
        dropped: dedupeInSample.length - dedupeInSampleKept.length,
      },
      outOfSample: {
        decisionPossible: dedupeOutSample.length > 0,
        control: statsOf(dedupeOutSample, seed + 1),
        dedupe: statsOf(dedupeOutSampleKept, seed + 2),
        dropped: dedupeOutSample.length - dedupeOutSampleKept.length,
      },
    },
    usShort: {
      preregistration: path.relative(ROOT, US_SHORT_PREREG_PATH),
      registeredAt: usShortPrereg.registeredAt,
      windowStartDate: usShortWindowStart,
      subset: SHADOW_V2_US_SHORT_SUBSET,
      inSample: statsOf(usShortInSample, seed + 3),
      outOfSample: {
        decisionPossible: usShortOutSample.length >= MIN_GROUP_N,
        stats: statsOf(usShortOutSample, seed + 4),
      },
    },
    dependence: {
      concurrency,
      tickerDependence,
      clusterBootstrap: {
        bySession: bootBySession,
        byDayGroup: bootByGroup,
        note: 'Stesso campione: se il p-value peggiora passando ai cluster giorno × gruppo, i gruppi non sono indipendenti tra loro.',
      },
      groups: statsOf(control, seed + 5).groups,
    },
  };

  fs.mkdirSync(AUDIT_DIR, { recursive: true });
  const outPath = path.join(AUDIT_DIR, `shadow-v2-dependence-${new Date().toISOString().slice(0, 10)}.json`);
  fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  const fmt = (value: number | string | null | undefined) => (value == null ? 'n/d' : String(value));
  console.log(`V2 dependence audit — ${control.length} record control risolti · ${report.population.sessions} sessioni`);
  console.log(
    `\ndedupe ${SHADOW_V2_DEDUPE_VARIANT_ID}: ${dedupe.kept.length} tenuti / ${dedupe.dropped.length} scartati ` +
      `(pre-registrazione ${dedupePrereg.created ? 'creata' : 'esistente'} ${dedupeWindowStart})`
  );
  console.log(
    `  in-sample   controllo n=${fmt(report.dedupe.inSample.control.n)} netto50=${fmt(report.dedupe.inSample.control.meanNet50)} ` +
      `| dedupe n=${fmt(report.dedupe.inSample.dedupe.n)} netto50=${fmt(report.dedupe.inSample.dedupe.meanNet50)}`
  );
  console.log(
    report.dedupe.outOfSample.decisionPossible
      ? `  out-sample  controllo n=${fmt(report.dedupe.outOfSample.control.n)} netto50=${fmt(report.dedupe.outOfSample.control.meanNet50)} ` +
          `| dedupe n=${fmt(report.dedupe.outOfSample.dedupe.n)} netto50=${fmt(report.dedupe.outOfSample.dedupe.meanNet50)}`
      : '  out-sample  nessuna sessione successiva alla registrazione: verdetto non disponibile.'
  );

  console.log(
    `\nUS SHORT: in-sample n=${fmt(report.usShort.inSample.n)} sessioni=${fmt(report.usShort.inSample.sessions)} ` +
      `lordo=${fmt(report.usShort.inSample.meanGross)} netto50=${fmt(report.usShort.inSample.meanNet50)} ` +
      `IC95=${report.usShort.inSample.ci95Net50 ? `[${report.usShort.inSample.ci95Net50.join(', ')}]` : 'n/d'}`
  );
  console.log(
    report.usShort.outOfSample.decisionPossible
      ? `  out-sample n=${fmt(report.usShort.outOfSample.stats.n)} netto50=${fmt(report.usShort.outOfSample.stats.meanNet50)}`
      : `  out-sample n=${fmt(report.usShort.outOfSample.stats.n)} (< ${MIN_GROUP_N}): verdetto non disponibile.`
  );

  console.log('\ndipendenza');
  console.log(`  concorrenza   max=${concurrency.maxConcurrent} media=${fmt(concurrency.meanConcurrent)} ` +
    `trade sovrapposti=${fmt(concurrency.tradesWithOverlapPct)}% coppie stessa barra=${concurrency.sameEntryBarPairs}`);
  console.log(`  ticker        ${tickerDependence.nTickers} ticker · top ${fmt(tickerDependence.topTicker)} ` +
    `${fmt(tickerDependence.topTickerSharePct)}% · HHI ${fmt(tickerDependence.hhi)}`);
  console.log(`  correlazione  media=${fmt(tickerDependence.meanPairCorrelation)} max=${fmt(tickerDependence.maxPairCorrelation)} ` +
    `(${tickerDependence.maxPairTickers ? `${tickerDependence.maxPairTickers.a}/${tickerDependence.maxPairTickers.b}` : 'n/d'}) ` +
    `· scommesse indipendenti equivalenti=${fmt(tickerDependence.effectiveIndependentTickers)}`);
  console.log(`  IC            giorno: p=${fmt(bootBySession.pValue)} (${bootBySession.nDayClusters} cluster) ` +
    `· giorno × gruppo: p=${fmt(bootByGroup.pValue)} (${bootByGroup.nDayClusters} cluster)`);
  console.log(`report: ${path.relative(ROOT, outPath)}`);
  return 0;
}

process.exitCode = main();
