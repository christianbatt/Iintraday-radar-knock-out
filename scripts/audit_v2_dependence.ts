/**
 * Audit V2 — quante scommesse indipendenti ci sono davvero.
 *
 * Quattro domande che cambiano la lettura dei 131 segnali:
 * 1. duplicati: lo stesso ticker che rientra nella stessa sessione e direzione
 *    paga due volte lo stesso movimento (`dedupe-first-signal`).
 * 2. US SHORT: il sottoinsieme con il lordo migliore e' stato guardato prima di
 *    registrarlo, quindi conta solo sulle sessioni successive.
 * 3. cap sulla concorrenza: al massimo N trade aperti insieme (`cap-concurrent-3`).
 * 4. dipendenza: concorrenza intraday, correlazione tra ticker sui rendimenti
 *    giornalieri e intervallo di confidenza su cluster giorno × gruppo invece
 *    che per solo giorno.
 *
 * Le tre regole (dedupe, US SHORT, cap) passano dalla STESSA valutazione dei
 * criteri (`evaluateShadowV2Rule`): possono avere criteri diversi, non possono
 * divergere su cosa significa verdetto possibile, campione insufficiente o
 * criteri soddisfatti. Nessuna delle tre e' attiva in produzione.
 *
 * Le pre-registrazioni vengono scritte alla prima esecuzione e non riscritte.
 *
 * Uso:
 *   npm run audit:v2-dependence                    # dati reali
 *   npm run audit:v2-dependence -- --fixture=all   # prova con fixture sintetiche
 */
import fs from 'node:fs';
import path from 'node:path';

import { loadShadowV2Records } from '../src/server/shadowV2Collector';
import {
  SHADOW_V2_HYPOTHESES,
  clusterBootstrapSignFlipPValue,
  computeShadowV2ArmTotals,
  computeShadowV2ClusterMeanCi95,
  computeShadowV2ConcurrencyRisk,
  computeShadowV2LeaveOneSessionOut,
  computeShadowV2PairedSessionDifference,
  computeShadowV2TickerDependence,
  evaluateShadowV2Rule,
  shadowV2DayGroupKey,
  shadowV2VariantIdOf,
  type ShadowV2ConcurrencyRisk,
  type ShadowV2LeaveOneSessionOut,
  type ShadowV2PairedSessionDifference,
  type ShadowV2Record,
  type ShadowV2RuleEvaluation,
  type ShadowV2TickerDependence,
  type ShadowV2Verdict,
} from '../src/knowledge/shadowV2';
import {
  SHADOW_V2_CONCURRENCY_CAP,
  SHADOW_V2_CONCURRENCY_CAP_VARIANT_ID,
  SHADOW_V2_DEDUPE_VARIANT_ID,
  SHADOW_V2_US_SHORT_SUBSET,
  capShadowV2ConcurrentTrades,
  dedupeShadowV2FirstSignal,
  isInShadowV2UsShortSubset,
} from '../src/knowledge/shadowV2Experiment';

const ROOT = process.cwd();
const AUDIT_DIR = path.join(ROOT, 'artifacts', 'audit');
const DEDUPE_PREREG_PATH = path.join(AUDIT_DIR, 'shadow-v2-dedupe-preregistration.json');
const US_SHORT_PREREG_PATH = path.join(AUDIT_DIR, 'shadow-v2-us-short-preregistration.json');
const CAP_PREREG_PATH = path.join(AUDIT_DIR, 'shadow-v2-concurrency-cap-preregistration.json');
const FEE_ROUNDTRIP_EUR = 2;
const RISK_EUR = 50;
const MIN_GROUP_N = 10;
const MIN_GROUP_SESSIONS = 10;
const MIN_CAP_DROPPED = 5;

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

type DedupeCriteria = 'meanPerTradeBetter' | 'sumNetNotLower' | 'ci95DifferenceAboveZero';
type UsShortCriteria =
  | 'enoughTrades'
  | 'enoughSessions'
  | 'ci95AboveZero'
  | 'leaveOneSessionOutPositive';
type CapCriteria =
  | 'meanPerTradeBetter'
  | 'totalNetAtLeast70Pct'
  | 'ci95DifferenceAboveZero'
  | 'exposureWithinCap';

interface Selection<T> {
  kept: T[];
  dropped: T[];
}

interface WindowStarts {
  dedupe: string;
  usShort: string;
  cap: string;
}

interface DedupeResult {
  selection: { inSample: Selection<ShadowV2Record>; outOfSample: Selection<ShadowV2Record> };
  inSample: {
    control: SampleStats;
    variant: SampleStats;
    dropped: number;
    pairedDifference: ShadowV2PairedSessionDifference;
  };
  outOfSample: {
    control: SampleStats;
    variant: SampleStats;
    dropped: number;
    pairedDifference: ShadowV2PairedSessionDifference;
    evaluation: ShadowV2RuleEvaluation<DedupeCriteria>;
  };
}

interface UsShortResult {
  inSample: SampleStats & { leaveOneSessionOut: ShadowV2LeaveOneSessionOut };
  outOfSample: {
    stats: SampleStats;
    leaveOneSessionOut: ShadowV2LeaveOneSessionOut;
    evaluation: ShadowV2RuleEvaluation<UsShortCriteria>;
  };
}

interface CapResult {
  selection: { inSample: Selection<ShadowV2Record>; outOfSample: Selection<ShadowV2Record> };
  inSample: {
    control: SampleStats;
    capped: SampleStats;
    dropped: number;
    exposure: { before: ShadowV2ConcurrencyRisk; after: ShadowV2ConcurrencyRisk };
    pairedDifference: ShadowV2PairedSessionDifference;
  };
  outOfSample: {
    control: SampleStats;
    capped: SampleStats;
    dropped: number;
    exposure: { before: ShadowV2ConcurrencyRisk; after: ShadowV2ConcurrencyRisk };
    pairedDifference: ShadowV2PairedSessionDifference;
    evaluation: ShadowV2RuleEvaluation<CapCriteria>;
  };
}

interface RulesEvaluation {
  dedupe: DedupeResult;
  usShort: UsShortResult;
  cap: CapResult;
  dependence: {
    concurrency: ShadowV2ConcurrencyRisk;
    tickerDependence: ShadowV2TickerDependence;
    clusterBootstrap: {
      bySession: { pValue: number | null; nDayClusters: number };
      byDayGroup: { pValue: number | null; nDayClusters: number };
    };
    groups: SampleStats['groups'];
  };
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

/**
 * Totali e intervallo di un ramo. Media/somma vengono da computeShadowV2ArmTotals
 * e l'IC da computeShadowV2ClusterMeanCi95: la stessa funzione di bootstrap del
 * modulo, non una copia locale.
 */
function statsOf(rows: readonly ShadowV2Record[], seed: number): SampleStats {
  const totals = computeShadowV2ArmTotals(rows, net50);
  const grossTotals = computeShadowV2ArmTotals(rows, (r) => r.rGross);
  const groups: SampleStats['groups'] = {};
  for (const key of ['EU|LONG', 'EU|SHORT', 'US|LONG', 'US|SHORT']) {
    const [market, direction] = key.split('|');
    const subset = rows.filter((r) => r.market === market && r.direction === direction);
    const subsetTotals = computeShadowV2ArmTotals(subset, net50);
    groups[key] = {
      n: subsetTotals.n,
      meanNet50: subsetTotals.mean,
      positive: subsetTotals.mean == null ? null : subsetTotals.mean > 0,
    };
  }
  return {
    n: totals.n,
    sessions: totals.sessions,
    winRatePct:
      rows.length > 0
        ? +((100 * rows.filter((r) => (r.rGross ?? 0) > 0).length) / rows.length).toFixed(1)
        : null,
    meanGross: grossTotals.mean,
    sumNet50: totals.sum,
    meanNet50: totals.mean,
    ci95Net50: computeShadowV2ClusterMeanCi95(rows, net50, { seed }),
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

/**
 * Valutazione delle tre regole sullo stesso campione, con la valutazione dei
 * criteri condivisa. Nessun I/O: la usano sia il percorso su disco sia le fixture.
 */
function evaluateRules(
  control: readonly ShadowV2Record[],
  windows: WindowStarts,
  seed: number
): RulesEvaluation {
  // --- dedupe: primo segnale per ticker/sessione/direzione -------------------
  const dedupeInRows = control.filter((r) => r.sessionDate <= windows.dedupe);
  const dedupeOutRows = control.filter((r) => r.sessionDate > windows.dedupe);
  const dedupeInSelection = dedupeShadowV2FirstSignal(dedupeInRows);
  const dedupeOutSelection = dedupeShadowV2FirstSignal(dedupeOutRows);
  const dedupeInPaired = computeShadowV2PairedSessionDifference(
    dedupeInRows,
    dedupeInSelection.kept,
    { pick: net50, seed }
  );
  const dedupeOutPaired = computeShadowV2PairedSessionDifference(
    dedupeOutRows,
    dedupeOutSelection.kept,
    { pick: net50, seed: seed + 6 }
  );
  const dedupeControlOut = statsOf(dedupeOutRows, seed + 1);
  const dedupeVariantOut = statsOf(dedupeOutSelection.kept, seed + 2);
  const dedupeEvaluation = evaluateShadowV2Rule<DedupeCriteria>({
    criteria: {
      meanPerTradeBetter:
        dedupeControlOut.meanNet50 != null &&
        dedupeVariantOut.meanNet50 != null &&
        dedupeVariantOut.meanNet50 > dedupeControlOut.meanNet50,
      sumNetNotLower:
        dedupeControlOut.sumNet50 != null &&
        dedupeVariantOut.sumNet50 != null &&
        dedupeVariantOut.sumNet50 >= dedupeControlOut.sumNet50,
      ci95DifferenceAboveZero: dedupeOutPaired.ci95 == null ? null : dedupeOutPaired.ci95[0] > 0,
    },
    // La registrazione del dedupe non fissa minimi di campione oltre alle 3
    // sessioni comuni che servono all'IC (gia' dentro `comparable` + CI).
    sampleSufficient: true,
    comparable: dedupeOutRows.length > 0 && dedupeOutSelection.kept.length > 0,
  });

  // --- US SHORT: campione minimo, IC e leave-one-session-out -----------------
  const usShortInRows = control.filter(
    (r) => r.sessionDate <= windows.usShort && isInShadowV2UsShortSubset(r)
  );
  const usShortOutRows = control.filter(
    (r) => r.sessionDate > windows.usShort && isInShadowV2UsShortSubset(r)
  );
  const usShortOutStats = statsOf(usShortOutRows, seed + 4);
  const usShortOutLoo = computeShadowV2LeaveOneSessionOut(usShortOutRows, net50);
  const usShortSampleSufficient =
    usShortOutStats.n >= MIN_GROUP_N && usShortOutStats.sessions >= MIN_GROUP_SESSIONS;
  const usShortEvaluation = evaluateShadowV2Rule<UsShortCriteria>({
    criteria: {
      enoughTrades: usShortOutStats.n >= MIN_GROUP_N,
      enoughSessions: usShortOutStats.sessions >= MIN_GROUP_SESSIONS,
      ci95AboveZero: usShortOutStats.ci95Net50 == null ? null : usShortOutStats.ci95Net50[0] > 0,
      leaveOneSessionOutPositive: usShortOutLoo.allSessionsRemovedPositive,
    },
    sampleSufficient: usShortSampleSufficient,
    comparable: usShortOutStats.n > 0,
  });

  // --- cap sulla concorrenza -------------------------------------------------
  const capInRows = control.filter((r) => r.sessionDate <= windows.cap);
  const capOutRows = control.filter((r) => r.sessionDate > windows.cap);
  const capInSelection = capShadowV2ConcurrentTrades(capInRows, SHADOW_V2_CONCURRENCY_CAP);
  const capOutSelection = capShadowV2ConcurrentTrades(capOutRows, SHADOW_V2_CONCURRENCY_CAP);
  const capControlOut = statsOf(capOutRows, seed + 7);
  const capVariantOut = statsOf(capOutSelection.kept, seed + 8);
  const capOutPaired = computeShadowV2PairedSessionDifference(
    capOutRows,
    capOutSelection.kept,
    { pick: net50, seed: seed + 9 }
  );
  const capOutExposureAfter = computeShadowV2ConcurrencyRisk(capOutSelection.kept);
  const capEvaluation = evaluateShadowV2Rule<CapCriteria>({
    criteria: {
      meanPerTradeBetter:
        capControlOut.meanNet50 != null &&
        capVariantOut.meanNet50 != null &&
        capVariantOut.meanNet50 > capControlOut.meanNet50,
      totalNetAtLeast70Pct:
        capControlOut.sumNet50 != null &&
        capVariantOut.sumNet50 != null &&
        capVariantOut.sumNet50 >= 0.7 * capControlOut.sumNet50,
      ci95DifferenceAboveZero: capOutPaired.ci95 == null ? null : capOutPaired.ci95[0] > 0,
      exposureWithinCap: capOutExposureAfter.maxConcurrent <= SHADOW_V2_CONCURRENCY_CAP,
    },
    // Il cap e' una regola di rischio: senza abbastanza trade scartati non si sta
    // misurando nulla di diverso dal controllo.
    sampleSufficient: capOutSelection.dropped.length >= MIN_CAP_DROPPED,
    comparable: capOutRows.length > 0 && capOutSelection.kept.length > 0,
  });

  return {
    dedupe: {
      selection: { inSample: dedupeInSelection, outOfSample: dedupeOutSelection },
      inSample: {
        control: statsOf(dedupeInRows, seed),
        variant: statsOf(dedupeInSelection.kept, seed),
        dropped: dedupeInSelection.dropped.length,
        pairedDifference: dedupeInPaired,
      },
      outOfSample: {
        control: dedupeControlOut,
        variant: dedupeVariantOut,
        dropped: dedupeOutSelection.dropped.length,
        pairedDifference: dedupeOutPaired,
        evaluation: dedupeEvaluation,
      },
    },
    usShort: {
      inSample: {
        ...statsOf(usShortInRows, seed + 3),
        leaveOneSessionOut: computeShadowV2LeaveOneSessionOut(usShortInRows, net50),
      },
      outOfSample: {
        stats: usShortOutStats,
        leaveOneSessionOut: usShortOutLoo,
        evaluation: usShortEvaluation,
      },
    },
    cap: {
      selection: { inSample: capInSelection, outOfSample: capOutSelection },
      inSample: {
        control: statsOf(capInRows, seed + 10),
        capped: statsOf(capInSelection.kept, seed + 11),
        dropped: capInSelection.dropped.length,
        exposure: {
          before: computeShadowV2ConcurrencyRisk(capInRows),
          after: computeShadowV2ConcurrencyRisk(capInSelection.kept),
        },
        pairedDifference: computeShadowV2PairedSessionDifference(
          capInRows,
          capInSelection.kept,
          { pick: net50, seed }
        ),
      },
      outOfSample: {
        control: capControlOut,
        capped: capVariantOut,
        dropped: capOutSelection.dropped.length,
        exposure: { before: computeShadowV2ConcurrencyRisk(capOutRows), after: capOutExposureAfter },
        pairedDifference: capOutPaired,
        evaluation: capEvaluation,
      },
    },
    dependence: {
      concurrency: computeShadowV2ConcurrencyRisk(control),
      tickerDependence: computeShadowV2TickerDependence(control),
      clusterBootstrap: {
        bySession: clusterBootstrapSignFlipPValue(control),
        byDayGroup: clusterBootstrapSignFlipPValue(
          control,
          SHADOW_V2_HYPOTHESES.BOOTSTRAP_ITERATIONS,
          SHADOW_V2_HYPOTHESES.BOOTSTRAP_SEED,
          shadowV2DayGroupKey
        ),
      },
      groups: statsOf(control, seed + 5).groups,
    },
  };
}

function main(): number {
  const signalsPath = path.join(ROOT, 'artifacts', 'shadow_v2', 'signals.jsonl');
  const all = loadShadowV2Records(signalsPath);
  if (all.length === 0) {
    console.error(`Nessun record Shadow V2 in ${path.relative(ROOT, signalsPath)}.`);
    return 2;
  }
  const control = resolvedRows(all.filter((r) => shadowV2VariantIdOf(r) === 'control'));
  const seed = SHADOW_V2_HYPOTHESES.BOOTSTRAP_SEED;

  const dedupePrereg = readOrWritePreregistration(DEDUPE_PREREG_PATH, (registeredAt) => {
    const selection = dedupeShadowV2FirstSignal(control);
    return {
      version: 1,
      registeredAt,
      kind: 'portfolio-rule',
      variantId: SHADOW_V2_DEDUPE_VARIANT_ID,
      engineUnchanged: true,
      liveActive: false,
      rule:
        'stesso ticker + sessione + direzione: si tiene solo il primo segnale per signalBarTs, i successivi sono scartati. Ingressi, stop, target e barriera restano quelli del controllo.',
      origin:
        'follow-up n.4 della lista Shadow V2 del 2026-12-01: i duplicati non sono scommesse indipendenti',
      primaryMetric:
        'R netto medio per trade a rischio 50 EUR (fee 2 EUR = 0,04 R) sul motore del controllo',
      decisionRule: [
        'la regola si adotta solo se sulle sessioni successive alla registrazione il netto medio a 50 EUR per trade e superiore a quello del controllo senza dedupe',
        'e la somma R netta non e inferiore: il dedupe riduce il numero di trade, quindi una media migliore non basta',
        'e l IC95 a cluster per sessione della differenza (dedupe - controllo) sta tutto sopra 0',
      ],
      evaluationWindow:
        'solo sessioni con sessionDate successiva al giorno di registeredAt; le sessioni precedenti sono inSample e non decidono',
      leakageNote:
        'i duplicati sono stati contati prima di questa registrazione: quel conteggio e inSample e non entra nel verdetto',
      inSampleObservation: {
        resolvedBeforeRegistration: control.length,
        resolvedAfterDedupe: selection.kept.length,
        dropped: selection.dropped.length,
        note: 'osservazione descrittiva scritta alla registrazione, non un risultato',
      },
      seed: SHADOW_V2_HYPOTHESES.BOOTSTRAP_SEED,
    };
  });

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
        `almeno ${MIN_GROUP_N} trade risolti e almeno ${MIN_GROUP_SESSIONS} sessioni distinte nel sottoinsieme out-of-sample`,
        'IC95 a cluster per sessione del netto a 50 EUR tutto sopra 0',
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

  const capPrereg = readOrWritePreregistration(CAP_PREREG_PATH, (registeredAt) => {
    const capped = capShadowV2ConcurrentTrades(control, SHADOW_V2_CONCURRENCY_CAP);
    const before = computeShadowV2ConcurrencyRisk(control);
    const after = computeShadowV2ConcurrencyRisk(capped.kept);
    return {
      version: 1,
      registeredAt,
      kind: 'portfolio-rule',
      variantId: SHADOW_V2_CONCURRENCY_CAP_VARIANT_ID,
      engineUnchanged: true,
      liveActive: false,
      rule:
        `al massimo ${SHADOW_V2_CONCURRENCY_CAP} trade aperti contemporaneamente: il segnale che entrerebbe con il tetto raggiunto viene scartato (non messo in coda) e non occupa uno slot. Ingressi, stop, target e barriera restano quelli del controllo.`,
      origin:
        'follow-up della lista Shadow V2 del 2026-12-01: la concorrenza misurata rende il rischio di sessione molto maggiore della somma dei rischi per trade',
      threshold: {
        cap: SHADOW_V2_CONCURRENCY_CAP,
        chosenAfterObservingConcurrency: true,
        note:
          'la soglia 3 e scelta dopo aver visto il massimo di 11 trade contemporanei: per questo conta solo l out-of-sample, e il criterio sull esposizione verifica che il ramo cappato rispetti davvero il tetto',
      },
      primaryMetric: `R netto medio per trade a rischio ${RISK_EUR} EUR (fee ${FEE_ROUNDTRIP_EUR} EUR = ${(FEE_ROUNDTRIP_EUR / RISK_EUR).toFixed(2)} R)`,
      decisionRule: [
        'R netto medio per trade superiore al controllo senza cap',
        'R netto totale non inferiore al 70% del controllo: il cap riduce il numero di trade, una media migliore da sola non basta',
        'IC95 a cluster per sessione della differenza appaiata (cap meno controllo) tutto sopra 0',
        `l esposizione contemporanea massima del ramo cappato resta <= ${SHADOW_V2_CONCURRENCY_CAP}`,
      ],
      minimumSample: `almeno ${MIN_CAP_DROPPED} trade scartati dal cap sulle sessioni out-of-sample: sotto questa soglia il verdetto e campione insufficiente`,
      evaluationWindow:
        'solo sessioni con sessionDate successiva al giorno di registeredAt; le sessioni precedenti sono inSample e non decidono',
      leakageNote:
        'la concorrenza e stata osservata prima di registrare la regola: i numeri inSampleObservation sono descrittivi e non decidono',
      inSampleObservation: {
        resolvedBefore: control.length,
        resolvedAfterCap: capped.kept.length,
        dropped: capped.dropped.length,
        maxConcurrentBefore: before.maxConcurrent,
        maxConcurrentAfter: after.maxConcurrent,
        meanNet50Before: computeShadowV2ArmTotals(control, net50).mean,
        meanNet50After: computeShadowV2ArmTotals(capped.kept, net50).mean,
        note: 'osservazione descrittiva scritta alla registrazione, non un risultato',
      },
      seed: SHADOW_V2_HYPOTHESES.BOOTSTRAP_SEED,
    };
  });

  const windows: WindowStarts = {
    dedupe: dedupePrereg.registeredAt.slice(0, 10),
    usShort: usShortPrereg.registeredAt.slice(0, 10),
    cap: capPrereg.registeredAt.slice(0, 10),
  };
  const evaluation = evaluateRules(control, windows, seed);

  // Campione su cui e' calcolato ogni verdetto: senza, un "confermata" su tre
  // sessioni si legge come se fosse solido.
  const samples = {
    dedupe: {
      nControl: evaluation.dedupe.outOfSample.control.n,
      nRule: evaluation.dedupe.outOfSample.variant.n,
      sessions: evaluation.dedupe.outOfSample.control.sessions,
      dropped: evaluation.dedupe.outOfSample.dropped,
    },
    usShort: {
      n: evaluation.usShort.outOfSample.stats.n,
      sessions: evaluation.usShort.outOfSample.stats.sessions,
    },
    cap: {
      nControl: evaluation.cap.outOfSample.control.n,
      nRule: evaluation.cap.outOfSample.capped.n,
      sessions: evaluation.cap.outOfSample.control.sessions,
      dropped: evaluation.cap.outOfSample.dropped,
      maxConcurrentAfter: evaluation.cap.outOfSample.exposure.after.maxConcurrent,
    },
  };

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
    criteriaEvaluation:
      'dedupe, US SHORT e cap passano da evaluateShadowV2Rule: stessa definizione di verdetto possibile, campione insufficiente e criteri soddisfatti',
    dedupe: {
      preregistration: path.relative(ROOT, DEDUPE_PREREG_PATH),
      registeredAt: dedupePrereg.registeredAt,
      windowStartDate: windows.dedupe,
      inSample: {
        ...evaluation.dedupe.inSample,
        note: 'verifica di calcolabilita dei criteri su sessioni gia viste: descrittiva, non decide',
      },
      outOfSample: {
        ...evaluation.dedupe.outOfSample,
        sample: samples.dedupe,
        criteria: evaluation.dedupe.outOfSample.evaluation.criteria,
        sampleSufficient: evaluation.dedupe.outOfSample.evaluation.sampleSufficient,
        comparable: evaluation.dedupe.outOfSample.evaluation.comparable,
        decisionPossible: evaluation.dedupe.outOfSample.evaluation.decisionPossible,
        allCriteriaMet: evaluation.dedupe.outOfSample.evaluation.allCriteriaMet,
        verdict: evaluation.dedupe.outOfSample.evaluation.verdict,
      },
    },
    usShort: {
      preregistration: path.relative(ROOT, US_SHORT_PREREG_PATH),
      registeredAt: usShortPrereg.registeredAt,
      windowStartDate: windows.usShort,
      subset: SHADOW_V2_US_SHORT_SUBSET,
      inSample: {
        ...evaluation.usShort.inSample,
        note: 'verifica di calcolabilita dei criteri su sessioni gia viste: descrittiva, non decide',
      },
      outOfSample: {
        stats: evaluation.usShort.outOfSample.stats,
        leaveOneSessionOut: evaluation.usShort.outOfSample.leaveOneSessionOut,
        sample: samples.usShort,
        criteria: evaluation.usShort.outOfSample.evaluation.criteria,
        sampleSufficient: evaluation.usShort.outOfSample.evaluation.sampleSufficient,
        comparable: evaluation.usShort.outOfSample.evaluation.comparable,
        decisionPossible: evaluation.usShort.outOfSample.evaluation.decisionPossible,
        allCriteriaMet: evaluation.usShort.outOfSample.evaluation.allCriteriaMet,
        verdict: evaluation.usShort.outOfSample.evaluation.verdict,
      },
    },
    concurrencyCap: {
      preregistration: path.relative(ROOT, CAP_PREREG_PATH),
      registeredAt: capPrereg.registeredAt,
      windowStartDate: windows.cap,
      cap: SHADOW_V2_CONCURRENCY_CAP,
      inSample: {
        ...evaluation.cap.inSample,
        note: 'verifica di calcolabilita dei criteri su sessioni gia viste: descrittiva, non decide',
      },
      outOfSample: {
        control: evaluation.cap.outOfSample.control,
        capped: evaluation.cap.outOfSample.capped,
        sample: samples.cap,
        dropped: evaluation.cap.outOfSample.dropped,
        exposure: evaluation.cap.outOfSample.exposure,
        pairedDifference: evaluation.cap.outOfSample.pairedDifference,
        criteria: evaluation.cap.outOfSample.evaluation.criteria,
        sampleSufficient: evaluation.cap.outOfSample.evaluation.sampleSufficient,
        comparable: evaluation.cap.outOfSample.evaluation.comparable,
        decisionPossible: evaluation.cap.outOfSample.evaluation.decisionPossible,
        allCriteriaMet: evaluation.cap.outOfSample.evaluation.allCriteriaMet,
        verdict: evaluation.cap.outOfSample.evaluation.verdict,
      },
    },
    dependence: {
      concurrency: evaluation.dependence.concurrency,
      tickerDependence: evaluation.dependence.tickerDependence,
      clusterBootstrap: {
        ...evaluation.dependence.clusterBootstrap,
        note: 'Stesso campione: se il p-value peggiora passando ai cluster giorno × gruppo, i gruppi non sono indipendenti tra loro.',
      },
      groups: evaluation.dependence.groups,
    },
  };

  fs.mkdirSync(AUDIT_DIR, { recursive: true });
  const outPath = path.join(
    AUDIT_DIR,
    `shadow-v2-dependence-${new Date().toISOString().slice(0, 10)}.json`
  );
  fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  const fmt = (value: number | string | boolean | null | undefined) =>
    value == null ? 'n/d' : String(value);
  // Larghezza dell'intervallo di ciascun ramo: senza questi numeri accanto al
  // verdetto resta solo la differenza appaiata, che da sola non dice quanto e'
  // rumoroso ogni braccio. Stessa funzione del modulo (statsOf → cluster CI).
  const fmtCi = (value: readonly [number, number] | null | undefined) =>
    value ? `[${value[0]}, ${value[1]}]R` : 'n/d';
  console.log(
    `V2 dependence audit — ${control.length} record control risolti · ${report.population.sessions} sessioni`
  );

  const dedupeIn = evaluation.dedupe.inSample;
  const dedupeOut = evaluation.dedupe.outOfSample;
  console.log(
    `\ndedupe ${SHADOW_V2_DEDUPE_VARIANT_ID}: ${dedupeIn.variant.n} tenuti / ${dedupeIn.dropped} scartati in-sample ` +
      `(pre-registrazione ${dedupePrereg.created ? 'creata' : 'esistente'} ${windows.dedupe})`
  );
  console.log(
    `  in-sample   controllo n=${fmt(dedupeIn.control.n)} netto50=${fmt(dedupeIn.control.meanNet50)} IC95=${fmtCi(dedupeIn.control.ci95Net50)} ` +
      `| dedupe n=${fmt(dedupeIn.variant.n)} netto50=${fmt(dedupeIn.variant.meanNet50)} IC95=${fmtCi(dedupeIn.variant.ci95Net50)} ` +
      `| IC differenza ${dedupeIn.pairedDifference.ci95 ? `[${dedupeIn.pairedDifference.ci95.join(', ')}]` : 'n/d'} (solo verifica)`
  );
  console.log(
    `  out-sample  controllo n=${fmt(dedupeOut.control.n)} netto50=${fmt(dedupeOut.control.meanNet50)} IC95=${fmtCi(dedupeOut.control.ci95Net50)} somma=${fmt(dedupeOut.control.sumNet50)} ` +
      `| dedupe n=${fmt(dedupeOut.variant.n)} netto50=${fmt(dedupeOut.variant.meanNet50)} IC95=${fmtCi(dedupeOut.variant.ci95Net50)} somma=${fmt(dedupeOut.variant.sumNet50)} ` +
      `| IC diff ${dedupeOut.pairedDifference.ci95 ? `[${dedupeOut.pairedDifference.ci95.join(', ')}]` : 'n/d'} ` +
      `(${dedupeOut.pairedDifference.nSessions} sessioni comuni) → ${dedupeOut.evaluation.verdict}`
  );
  console.log(
    `  campione    ${samples.dedupe.nControl} trade / ${samples.dedupe.sessions} sessioni · ${samples.dedupe.dropped} scartati`
  );

  const usShortIn = evaluation.usShort.inSample;
  const usShortOut = evaluation.usShort.outOfSample;
  console.log(
    `\nUS SHORT: in-sample n=${fmt(usShortIn.n)} sessioni=${fmt(usShortIn.sessions)} ` +
      `lordo=${fmt(usShortIn.meanGross)} netto50=${fmt(usShortIn.meanNet50)} IC95=${fmtCi(usShortIn.ci95Net50)} ` +
      `LOO=${fmt(usShortIn.leaveOneSessionOut.allSessionsRemovedPositive)} (solo verifica)`
  );
  console.log(
    `  out-sample n=${fmt(usShortOut.stats.n)} sessioni=${fmt(usShortOut.stats.sessions)} netto50=${fmt(usShortOut.stats.meanNet50)} ` +
      `IC95=${usShortOut.stats.ci95Net50 ? `[${usShortOut.stats.ci95Net50.join(', ')}]` : 'n/d'} ` +
      `LOO=${fmt(usShortOut.leaveOneSessionOut.allSessionsRemovedPositive)} ` +
      `(peggiore senza ${fmt(usShortOut.leaveOneSessionOut.worstSessionDate)}: ${fmt(usShortOut.leaveOneSessionOut.meanWithoutWorstCase)}) ` +
      `→ ${usShortOut.evaluation.verdict}`
  );
  console.log(`  campione    ${samples.usShort.n} trade / ${samples.usShort.sessions} sessioni`);

  const capIn = evaluation.cap.inSample;
  const capOut = evaluation.cap.outOfSample;
  console.log(
    `\ncap concorrenza ${SHADOW_V2_CONCURRENCY_CAP_VARIANT_ID}: max ${SHADOW_V2_CONCURRENCY_CAP} trade insieme ` +
      `(pre-registrazione ${capPrereg.created ? 'creata' : 'esistente'} ${windows.cap})`
  );
  console.log(
    `  in-sample   controllo n=${fmt(capIn.control.n)} netto50=${fmt(capIn.control.meanNet50)} IC95=${fmtCi(capIn.control.ci95Net50)} somma=${fmt(capIn.control.sumNet50)} ` +
      `| capped n=${fmt(capIn.capped.n)} netto50=${fmt(capIn.capped.meanNet50)} IC95=${fmtCi(capIn.capped.ci95Net50)} somma=${fmt(capIn.capped.sumNet50)} ` +
      `| concorrenza ${capIn.exposure.before.maxConcurrent} → ${capIn.exposure.after.maxConcurrent} ` +
      `| IC diff ${capIn.pairedDifference.ci95 ? `[${capIn.pairedDifference.ci95.join(', ')}]` : 'n/d'} (solo verifica)`
  );
  console.log(
    `  out-sample  controllo n=${fmt(capOut.control.n)} netto50=${fmt(capOut.control.meanNet50)} IC95=${fmtCi(capOut.control.ci95Net50)} ` +
      `| capped n=${fmt(capOut.capped.n)} netto50=${fmt(capOut.capped.meanNet50)} IC95=${fmtCi(capOut.capped.ci95Net50)} scartati=${capOut.dropped} ` +
      `| concorrenza ${capOut.exposure.before.maxConcurrent} → ${capOut.exposure.after.maxConcurrent} ` +
      `| IC diff ${capOut.pairedDifference.ci95 ? `[${capOut.pairedDifference.ci95.join(', ')}]` : 'n/d'} → ${capOut.evaluation.verdict}`
  );
  console.log(
    `  campione    ${samples.cap.nControl} trade / ${samples.cap.sessions} sessioni · ${samples.cap.dropped} scartati ` +
      `· max ${samples.cap.maxConcurrentAfter} insieme`
  );

  const { concurrency, tickerDependence, clusterBootstrap } = evaluation.dependence;
  console.log('\ndipendenza');
  console.log(
    `  concorrenza   max=${concurrency.maxConcurrent} media=${fmt(concurrency.meanConcurrent)} ` +
      `trade sovrapposti=${fmt(concurrency.tradesWithOverlapPct)}% coppie stessa barra=${concurrency.sameEntryBarPairs}`
  );
  console.log(
    `  ticker        ${tickerDependence.nTickers} ticker · top ${fmt(tickerDependence.topTicker)} ` +
      `${fmt(tickerDependence.topTickerSharePct)}% · HHI ${fmt(tickerDependence.hhi)}`
  );
  console.log(
    `  correlazione  media=${fmt(tickerDependence.meanPairCorrelation)} max=${fmt(tickerDependence.maxPairCorrelation)} ` +
      `(${tickerDependence.maxPairTickers ? `${tickerDependence.maxPairTickers.a}/${tickerDependence.maxPairTickers.b}` : 'n/d'}) ` +
      `· scommesse indipendenti equivalenti=${fmt(tickerDependence.effectiveIndependentTickers)}`
  );
  console.log(
    `  IC            giorno: p=${fmt(clusterBootstrap.bySession.pValue)} (${clusterBootstrap.bySession.nDayClusters} cluster) ` +
      `· giorno × gruppo: p=${fmt(clusterBootstrap.byDayGroup.pValue)} (${clusterBootstrap.byDayGroup.nDayClusters} cluster)`
  );
  console.log(`report: ${path.relative(ROOT, outPath)}`);
  return 0;
}

// ---------------------------------------------------------------------------
// Fixture out-of-sample sintetiche: esercitano end-to-end i rami del verdetto
// senza toccare artifacts/ (nessuna pre-registrazione, nessun report scritto).
// ---------------------------------------------------------------------------

const FIXTURE_WINDOW_START = '2026-12-01';
const FIXTURE_BAR_MS = 5 * 60_000;

type FixtureProfile = 'empty' | 'sparse' | 'supportive' | 'adverse';
type RuleKey = 'dedupe' | 'usShort' | 'cap';

interface FixtureCase {
  profile: FixtureProfile;
  expect: Record<RuleKey, ShadowV2Verdict>;
}

/**
 * I quattro casi coprono tutti i rami del verdetto:
 * - empty      → criteri non calcolabili (`non valutabile`);
 * - sparse     → 3 sessioni: dedupe decide, US SHORT e cap sono sotto i minimi;
 * - supportive → 10 sessioni in cui le tre regole migliorano il controllo;
 * - adverse    → 10 sessioni in cui nessuna delle tre migliora.
 */
const FIXTURE_CASES: readonly FixtureCase[] = [
  {
    profile: 'empty',
    expect: { dedupe: 'non valutabile', usShort: 'non valutabile', cap: 'non valutabile' },
  },
  {
    profile: 'sparse',
    expect: {
      dedupe: 'confermata',
      usShort: 'campione insufficiente',
      cap: 'campione insufficiente',
    },
  },
  {
    profile: 'supportive',
    expect: { dedupe: 'confermata', usShort: 'confermata', cap: 'confermata' },
  },
  {
    profile: 'adverse',
    expect: { dedupe: 'respinta', usShort: 'respinta', cap: 'respinta' },
  },
];

function fixtureRecord(params: {
  ticker: string;
  market: 'EU' | 'US';
  direction: 'LONG' | 'SHORT';
  sessionDate: string;
  startBar: number;
  barsHeld: number;
  rGross: number;
}): ShadowV2Record {
  const start = Date.parse(`${params.sessionDate}T14:30:00.000Z`) + params.startBar * FIXTURE_BAR_MS;
  return {
    id: `${params.ticker}|${params.sessionDate}|${start}|${params.direction}`,
    variantId: 'control',
    ticker: params.ticker,
    market: params.market,
    sessionDate: params.sessionDate,
    direction: params.direction,
    triggerType: 'CUSUM_DISPLACEMENT',
    signalBarTs: start,
    signalTimeIso: new Date(start).toISOString(),
    entryBarTs: start,
    refSignalClose: 100,
    entryPrice: 100,
    structuralStop: 99,
    target1: 101,
    riskDist: 1,
    leverage: 10,
    koBarrier: 90,
    status: 'RESOLVED',
    outcome: 'TARGET_1',
    blockedReason: null,
    exitBarTs: start + params.barsHeld * FIXTURE_BAR_MS,
    exitPrice: 101,
    barsHeld: params.barsHeld,
    rGross: params.rGross,
    rNet: +(params.rGross - FEE_ROUNDTRIP_EUR / RISK_EUR).toFixed(4),
    csSpreadPct: 0,
    amihud: 0,
    varSpreadR: 0,
    totalFrictionR: FEE_ROUNDTRIP_EUR / RISK_EUR,
    totalFrictionR2500: FEE_ROUNDTRIP_EUR / RISK_EUR,
    diagnostics: {
      vwapAtSignal: 100,
      atr5mAtSignal: 1,
      adxAtSignal: 25,
      pullbackDistAtr: 0,
      pullbackVolRatio: 1,
      reclaimVolRatio: 1.3,
      cusumZ: 2,
      gapPct: null,
    },
  };
}

function fixtureRecords(profile: FixtureProfile): ShadowV2Record[] {
  if (profile === 'empty') return [];
  const sessions =
    profile === 'sparse'
      ? ['2026-12-02', '2026-12-03', '2026-12-04']
      : [
          '2026-12-02',
          '2026-12-03',
          '2026-12-04',
          '2026-12-07',
          '2026-12-08',
          '2026-12-09',
          '2026-12-10',
          '2026-12-11',
          '2026-12-14',
          '2026-12-15',
        ];
  const records: ShadowV2Record[] = [];
  for (const sessionDate of sessions) {
    // `sparse` usa lo stesso schema di `supportive`: cambia solo il numero di
    // sessioni, cosi' il caso isola il ramo "campione insufficiente".
    const supportiveLayout = profile === 'supportive' || profile === 'sparse';
    const lastLongR = supportiveLayout ? -0.5 : 0.5;
    const shortR = supportiveLayout ? 0.6 : -0.2;
    const longR = supportiveLayout ? 0.5 : -0.5;
    // Tre rientri dello stesso ticker + un secondo ticker, tutti sovrapposti:
    // il dedupe tiene il primo AAA, il cap (3) scarta l'ultimo ingresso (barra 2).
    records.push(
      fixtureRecord({ ticker: 'AAA', market: 'EU', direction: 'LONG', sessionDate, startBar: 0, barsHeld: 6, rGross: longR }),
      fixtureRecord({ ticker: 'BBB', market: 'EU', direction: 'LONG', sessionDate, startBar: 0, barsHeld: 6, rGross: longR }),
      fixtureRecord({ ticker: 'AAA', market: 'EU', direction: 'LONG', sessionDate, startBar: 1, barsHeld: 6, rGross: longR }),
      fixtureRecord({ ticker: 'AAA', market: 'EU', direction: 'LONG', sessionDate, startBar: 2, barsHeld: 6, rGross: lastLongR }),
      // Fuori dalla finestra di sovrapposizione: non entra nel cap e non collide col dedupe.
      fixtureRecord({ ticker: 'ZZZ', market: 'US', direction: 'SHORT', sessionDate, startBar: 20, barsHeld: 4, rGross: shortR })
    );
  }
  return records;
}

function runFixtures(selection: string): number {
  const cases = FIXTURE_CASES.filter((c) => selection === 'all' || c.profile === selection);
  if (cases.length === 0) {
    console.error(
      `Fixture sconosciuta: ${selection}. Disponibili: ${FIXTURE_CASES.map((c) => c.profile).join(', ')}, all`
    );
    return 2;
  }
  const fmt = (value: number | string | boolean | null | undefined) =>
    value == null ? 'n/d' : String(value);
  const fmtCi = (value: readonly [number, number] | null | undefined) =>
    value ? `[${value[0]}, ${value[1]}]R` : 'n/d';
  let failures = 0;

  for (const fixtureCase of cases) {
    const records = fixtureRecords(fixtureCase.profile);
    const evaluation = evaluateRules(
      records,
      {
        dedupe: FIXTURE_WINDOW_START,
        usShort: FIXTURE_WINDOW_START,
        cap: FIXTURE_WINDOW_START,
      },
      SHADOW_V2_HYPOTHESES.BOOTSTRAP_SEED
    );
    const observed: Record<RuleKey, ShadowV2Verdict> = {
      dedupe: evaluation.dedupe.outOfSample.evaluation.verdict,
      usShort: evaluation.usShort.outOfSample.evaluation.verdict,
      cap: evaluation.cap.outOfSample.evaluation.verdict,
    };

    const fixtureSample: Record<RuleKey, string> = {
      dedupe:
        `${evaluation.dedupe.outOfSample.control.n} trade / ` +
        `${evaluation.dedupe.outOfSample.control.sessions} sessioni`,
      usShort:
        `${evaluation.usShort.outOfSample.stats.n} trade / ` +
        `${evaluation.usShort.outOfSample.stats.sessions} sessioni`,
      cap:
        `${evaluation.cap.outOfSample.control.n} trade / ` +
        `${evaluation.cap.outOfSample.control.sessions} sessioni · ` +
        `${evaluation.cap.outOfSample.dropped} scartati`,
    };

    console.log(`\nfixture ${fixtureCase.profile}: ${records.length} record sintetici out-of-sample`);
    for (const rule of ['dedupe', 'usShort', 'cap'] as const) {
      const expected = fixtureCase.expect[rule];
      const ok = observed[rule] === expected;
      if (!ok) failures += 1;
      console.log(
        `  ${rule.padEnd(7)} ${observed[rule].padEnd(22)} campione ${fixtureSample[rule].padEnd(36)} ` +
          `atteso ${expected.padEnd(22)} ${ok ? 'ok' : 'DIVERSO'}`
      );
    }
    const dedupeOut = evaluation.dedupe.outOfSample;
    const capOut = evaluation.cap.outOfSample;
    const usShortOut = evaluation.usShort.outOfSample;
    console.log(
      `  numeri  dedupe n=${fmt(dedupeOut.control.n)}→${fmt(dedupeOut.variant.n)} ` +
        `IC controllo=${fmtCi(dedupeOut.control.ci95Net50)} dedupe=${fmtCi(dedupeOut.variant.ci95Net50)} ` +
        `IC diff=${dedupeOut.pairedDifference.ci95 ? `[${dedupeOut.pairedDifference.ci95.join(', ')}]` : 'n/d'} ` +
        `· US SHORT n=${fmt(usShortOut.stats.n)}/s${fmt(usShortOut.stats.sessions)} IC=${fmtCi(usShortOut.stats.ci95Net50)} ` +
        `· cap scartati=${capOut.dropped} IC controllo=${fmtCi(capOut.control.ci95Net50)} capped=${fmtCi(capOut.capped.ci95Net50)} ` +
        `IC diff=${capOut.pairedDifference.ci95 ? `[${capOut.pairedDifference.ci95.join(', ')}]` : 'n/d'}`
    );
  }

  console.log(
    `\n${cases.length} fixture, ${failures === 0 ? 'tutti rami come atteso' : `${failures} divergenze`}`
  );
  return failures === 0 ? 0 : 1;
}

const fixtureArg = process.argv.find((arg) => arg.startsWith('--fixture'));
process.exitCode = fixtureArg
  ? runFixtures(fixtureArg.includes('=') ? fixtureArg.split('=')[1] : 'all')
  : main();
