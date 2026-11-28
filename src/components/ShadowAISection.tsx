import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  SHADOW_AI_SECTION,
  isShadowAiSectionEnabled,
  type ShadowAiSectionFlag,
} from '../config/shadowAiSection';
import { formatPowerLine } from '../utils/aiPowerAnalysis';

export interface AiShadowLogEntry {
  id: string;
  timestamp: string;
  ticker: string | null;
  market: string;
  direction: string | null;
  setup: string | null;
  aiOutcome: string | null;
  aiCategory: string | null;
  source: 'scan' | 'specialize' | 'desk' | 'catalyst';
  status: 'NON_VALIDATO';
  outcome: null | unknown;
  evaluated?: boolean;
  discarded?: boolean;
  discardReason?: string | null;
  /** ADDITIVO (P3): `runId:ticker`, condiviso fra riga di scansione e riga handler. */
  candidateKey?: string | null;
  /** ADDITIVO (P2): origine dei candidati. */
  candidateSource?: 'body' | 'snapshot' | 'none' | null;
  /** Decisione chiusa scritta dall'handler; assente o `null` nelle righe in prosa. */
  decision?: 'AZIONE' | 'ATTESA' | 'SCARTO' | null;
  /** ADDITIVO (P6): versione del prompt che ha prodotto la valutazione. */
  promptVersion?: string | null;
  /** ADDITIVO (P6): modello che ha risposto (`openrouter:<id>` / `gemini:<id>`). */
  model?: string | null;
}

export interface ShadowLogSummary {
  knownOutcomeCount: number;
  discardedCount: number;
  notEvaluatedCount: number;
  evaluatedCount: number;
}

/**
 * ADDITIVO (P3): conteggio per `candidateKey` distinto, con la riga piu'
 * recente come stato del candidato. Le righe senza `candidateKey` (direttive
 * LLM e voci storiche) restano contate singolarmente per `id`.
 *
 * Cosi' una riga `source: 'scan'` con NON_INVIATO_ALLA_LLM non viene piu'
 * contata come "non valutata" quando lo stesso candidato e' stato poi
 * valutato dall'handler.
 */
export function summarizeShadowLogEntries(
  entries: ReadonlyArray<AiShadowLogEntry> | null | undefined
): ShadowLogSummary {
  if (!Array.isArray(entries)) {
    return { knownOutcomeCount: 0, discardedCount: 0, notEvaluatedCount: 0, evaluatedCount: 0 };
  }
  const latestByCandidate = new Map<string, AiShadowLogEntry>();
  entries.forEach((entry, index) => {
    const key =
      typeof entry?.candidateKey === 'string' && entry.candidateKey.length > 0
        ? `candidate:${entry.candidateKey}`
        : `raw:${entry?.id ?? index}`;
    latestByCandidate.set(key, entry);
  });
  const latest = [...latestByCandidate.values()];
  return {
    knownOutcomeCount: entries.filter((e) => e.outcome !== null && e.outcome !== undefined).length,
    discardedCount: entries.filter((e) => e.discarded === true).length,
    notEvaluatedCount: latest.filter((e) => e.evaluated === false).length,
    evaluatedCount: latest.filter((e) => e.evaluated === true).length,
  };
}

/**
 * Vista di calibrazione (PR-C): solo aggregati, nessun ricalcolo nel client.
 * Dichiarata qui invece di importare il modulo server, che resta fuori dal bundle.
 */
export interface ShadowAiCalibrationView {
  available?: boolean;
  verdict?: 'insufficient' | 'evidence';
  edgeR?: number | null;
  edgeRNet?: number | null;
  costR?: number;
  netModel?: { feeR?: number; spreadR?: number; totalR?: number; source?: string; perRow?: boolean };
  /** Fase 6.1: riepilogo del costo per riga (quante righe misurate, quante al tetto). */
  costSummary?: {
    rows?: number;
    perRow?: number;
    declared?: number;
    meanR?: number | null;
    minR?: number | null;
    maxR?: number | null;
    atFloor?: number;
  } | null;
  minSample?: number;
  counts?: {
    matched?: number;
    classified?: number;
    remoteEntries?: number;
    nearMissMatched?: number;
    rejectedMatched?: number;
  };
  buckets?: { decision: string; n: number; meanRNet?: number | null; winRateNetPct?: number | null }[];
  skippedWinners?: unknown[];
  /** Fonte effettiva del log (`sources.aiLog`) e degli esiti (`sources.forward`). */
  sources?: { aiLog?: string; forward?: string };
  /** Lettura fermata al tetto: il campione puo' essere incompleto. */
  truncated?: boolean;
  readLimit?: number;
  /** Allarmi di formato calcolati dal server (vuoto = nessun degrado). */
  alerts?: { code: string; message: string }[];
  /** Verdetto del validatore deterministico (`ai-desk-validation@2`). */
  validation?: {
    version?: string;
    verdict?: string;
    deskStatus?: string;
    headline?: string;
  };
  /** Intervalli bootstrap deterministici sul R netto (diagnostica). */
  uncertainty?: {
    confidence?: number;
    iterations?: number;
    edgeR?: { lower: number; upper: number } | null;
    winRateGapPct?: { lower: number; upper: number } | null;
    /** Fase 5.1: quanti trade servono per rilevare l'effetto target. */
    power?: { effectR?: number; requiredN?: number | null; observedN?: number } | null;
    /** Fase 5.2: intervallo bootstrap sulla media netta di AZIONE. */
    avgRNet?: { lower: number; upper: number; mean?: number; n?: number } | null;
  } | null;
  /** Copertura della pipeline LLM sui candidati del log. */
  coverage?: {
    candidates?: number;
    evaluated?: number;
    evaluatedSharePct?: number | null;
    parseErrorRatePct?: number | null;
  } | null;
  /** Ordinalita' di ATTESA fra SCARTO e AZIONE. */
  ordinality?: { status?: string; detail?: string } | null;
  /** R netto per trade delle tre policy di selezione (Fase 6.2). */
  policies?: {
    code?: string;
    trades?: number;
    meanRNet?: number | null;
    sumRNet?: number | null;
    belowCostPct?: number | null;
  }[];
  /** Edge per mercato/direzione e contraddizioni dichiarate. */
  strata?: { dimension?: string; value?: string; contradicts?: boolean }[];
  /** Calibrazione separata per versione di prompt (diagnostica). */
  byPromptVersion?: ShadowAiCalibrationSlice[];
  /** Calibrazione separata per modello (diagnostica). */
  byModel?: ShadowAiCalibrationSlice[];
  /** Lift empirico dei catalizzatori abbinati a esiti forward reali. */
  catalystLift?: {
    matchedCatalysts?: number;
    withBonus?: { n?: number; meanRNet?: number | null };
    withoutBonus?: { n?: number; meanRNet?: number | null };
    bonusLiftRNet?: number | null;
    alignmentLiftRNet?: number | null;
    verdict?: 'insufficient' | 'evidence';
    /** ADDITIVO (2.4): R netto per banda dichiarata del bonus. */
    bands?: {
      band?: string;
      n?: number;
      meanRNet?: number | null;
    }[];
    /** ADDITIVO (2.4): edge alto (8-15) meno zero, con IC bootstrap. */
    highVsZero?: {
      nHigh?: number;
      nZero?: number;
      edgeRNet?: number;
      lower?: number;
      upper?: number;
      confidence?: number;
    } | null;
    /** ADDITIVO (2.4): veti su righe che poi sono andate in positivo. */
    falseVetoes?: {
      vetoed?: number;
      n?: number;
      sharePct?: number | null;
      meanRNet?: number | null;
    } | null;
    /** ADDITIVO (2.4): quota di veti decisi dalla sola prosa (`text-legacy`). */
    vetoSourceMix?: {
      vetoed?: number;
      deterministic?: number;
      llm?: number;
      textLegacy?: number;
      textLegacyPct?: number | null;
    } | null;
  } | null;
}

/** Riga "alto vs zero" del catalizzatore: ΔR netto con il suo intervallo. */
export function formatCatalystHighVsZero(
  edge: NonNullable<NonNullable<ShadowAiCalibrationView['catalystLift']>['highVsZero']>
): string {
  const delta = typeof edge.edgeRNet === 'number' ? edge.edgeRNet : null;
  const width = typeof edge.confidence === 'number' ? Math.round(edge.confidence * 100) : 95;
  const ci =
    typeof edge.lower === 'number' && typeof edge.upper === 'number'
      ? `IC${width}% [${edge.lower}, ${edge.upper}]`
      : 'IC non calcolabile';
  return `alto (8-15) vs zero: ΔR netto ${delta === null ? '—' : delta} · ${ci} · n=${edge.nHigh ?? 0} vs ${edge.nZero ?? 0}`;
}

/** Taglio diagnostico della calibrazione: prompt o modello, mai verdetto. */
export interface ShadowAiCalibrationSlice {
  value?: string | null;
  matched?: number;
  actionN?: number;
  skipN?: number;
  edgeRNet?: number | null;
  contradicts?: boolean;
}

/** Riga di un taglio per prompt/model: `n.d.` per le righe senza il campo. */
export function formatCalibrationSlice(slice: ShadowAiCalibrationSlice): string {
  const value = typeof slice.value === 'string' && slice.value.length > 0 ? slice.value : 'n.d.';
  const edge =
    slice.edgeRNet === null || slice.edgeRNet === undefined ? '—' : String(slice.edgeRNet);
  const flag = slice.contradicts === true ? ' ⚠' : '';
  return `${value} n=${slice.matched ?? 0} edgeR=${edge}${flag}`;
}

/**
 * Blocco di calibrazione (PR-C), separato dal componente con fetch per poter
 * essere reso e verificato con `renderToStaticMarkup`, senza effetti.
 */
/**
 * Conteggi coerenti con il verdetto: la soglia si applica ai CLASSIFICATI
 * (`AZIONE`+`ATTESA`+`SCARTO`). Gli abbinamenti finiti in `SCONOSCIUTO` sono
 * mostrati a parte, mai sommati alla soglia.
 *
 * `classified` manca nei payload prodotti prima di questo campo: in quel caso
 * si ricava dai bucket, cosi' la vista non mostra numeri incoerenti con il
 * verdetto (che il server calcola gia' sui classificati).
 */
function calibrationCounts(calibration: ShadowAiCalibrationView) {
  const matched = calibration.counts?.matched ?? 0;
  const sconosciuto = calibration.buckets?.find((bucket) => bucket.decision === 'SCONOSCIUTO')?.n ?? 0;
  const classified =
    typeof calibration.counts?.classified === 'number'
      ? calibration.counts.classified
      : Math.max(0, matched - sconosciuto);
  // Il fallback si dichiara sulle voci REMOTE davvero usate, non sul flag.
  const remoteEntries = calibration.counts?.remoteEntries ?? 0;
  // Esiti controfattuali (near-miss e altri scarti) davvero usati negli abbinamenti.
  const nearMissMatched = calibration.counts?.nearMissMatched ?? 0;
  const rejectedMatched = calibration.counts?.rejectedMatched ?? 0;
  return {
    matched,
    classified,
    excluded: Math.max(0, matched - classified),
    remoteEntries: remoteEntries > 0 ? remoteEntries : 0,
    nearMissMatched: nearMissMatched > 0 ? nearMissMatched : 0,
    rejectedMatched: rejectedMatched > 0 ? rejectedMatched : 0,
  };
}

export const ShadowAiCalibrationBlock: React.FC<{ calibration: ShadowAiCalibrationView }> = ({
  calibration,
}) => {
  const { matched, classified, excluded, remoteEntries, nearMissMatched, rejectedMatched } =
    calibrationCounts(calibration);
  return (
  <div data-testid="shadow-ai-calibration" className="border-t border-slate-700 pt-2 space-y-1">
    <p className="text-[10px] font-bold text-slate-300">
      Calibrazione AI (esplorativa) —{' '}
      {calibration.verdict === 'evidence' ? 'campione sufficiente' : 'campione insufficiente'}
    </p>
    <p className="text-[10px] text-slate-400" data-testid="shadow-ai-calibration-classified">
      classificati: {classified} / min {calibration.minSample ?? 0}
    </p>
    {calibration.validation?.verdict && (
      <p
        data-testid="shadow-ai-calibration-validator"
        className={`text-[10px] font-bold ${
          calibration.validation.verdict === 'CONFERMATO' ? 'text-emerald-300' : 'text-slate-400'
        }`}
      >
        validatore {calibration.validation.version ?? 'ai-desk-validation@2'}:{' '}
        {calibration.validation.verdict} · desk {calibration.validation.deskStatus ?? 'NON_VALIDATO'}
      </p>
    )}
    {calibration.validation?.headline && (
      <p className="text-[10px] text-slate-500" data-testid="shadow-ai-calibration-validator-detail">
        {calibration.validation.headline}
      </p>
    )}
    <p className="text-[10px] text-slate-500" data-testid="shadow-ai-calibration-source">
      fonte: {calibration.sources?.aiLog ?? 'shadow_ai_log.jsonl'}
      {remoteEntries > 0 ? ` · fallback attivo (${remoteEntries} voci)` : ''}
    </p>
    {nearMissMatched > 0 && (
      <p className="text-[10px] text-slate-500" data-testid="shadow-ai-calibration-near-miss">
        esiti controfattuali (near-miss): {nearMissMatched} su {matched} — setup mai emessi, R di
        prezzo
      </p>
    )}
    {rejectedMatched > 0 && (
      <p className="text-[10px] text-slate-500" data-testid="shadow-ai-calibration-rejected">
        esiti controfattuali (altri scartati): {rejectedMatched} su {matched} — due o più gate,
        mai emessi, R di prezzo
      </p>
    )}
    {calibration.truncated === true && (      <p className="text-[10px] text-amber-300" data-testid="shadow-ai-calibration-truncated">
        lettura troncata a {calibration.readLimit ?? '—'} voci: il campione può essere incompleto
      </p>
    )}
    {excluded > 0 && (
      <p className="text-[10px] text-slate-500" data-testid="shadow-ai-calibration-excluded">
        abbinamenti esclusi (SCONOSCIUTO): {excluded} su {matched}
      </p>
    )}
    <p className="text-[10px] text-slate-400">
      {calibration.buckets?.map((b) => `${b.decision} ${b.n}`).join(' · ')}
    </p>
    <p className="text-[10px] text-slate-400" data-testid="shadow-ai-calibration-edge">
      edgeR: {calibration.edgeR === null || calibration.edgeR === undefined
        ? 'non calcolabile'
        : calibration.edgeR}
      {calibration.verdict === 'evidence' ? '' : ' (non un risultato)'}
    </p>
    {calibration.uncertainty?.edgeR && (
      <p className="text-[10px] text-slate-500" data-testid="shadow-ai-calibration-uncertainty">
        IC{Math.round((calibration.uncertainty.confidence ?? 0.95) * 100)}% R netto: edgeR [
        {calibration.uncertainty.edgeR.lower}, {calibration.uncertainty.edgeR.upper}]
        {calibration.uncertainty.winRateGapPct
          ? ` · divario [${calibration.uncertainty.winRateGapPct.lower}, ${calibration.uncertainty.winRateGapPct.upper}] punti`
          : ''}
      </p>
    )}
    {calibration.uncertainty?.power && (
      <p className="text-[10px] text-slate-500" data-testid="shadow-ai-calibration-power">
        {formatPowerLine({
          requiredN: calibration.uncertainty.power.requiredN ?? null,
          observedN: calibration.uncertainty.power.observedN ?? 0,
          effectR: calibration.uncertainty.power.effectR,
        })}
      </p>
    )}
    {calibration.uncertainty?.avgRNet && (
      <p className="text-[10px] text-slate-500" data-testid="shadow-ai-calibration-avg-r">
        IC{Math.round((calibration.uncertainty.confidence ?? 0.95) * 100)}% R netto medio di AZIONE:
        {' '}
        {calibration.uncertainty.avgRNet.mean ?? '—'} [
        {calibration.uncertainty.avgRNet.lower}, {calibration.uncertainty.avgRNet.upper}]
        {typeof calibration.uncertainty.avgRNet.n === 'number'
          ? ` · n ${calibration.uncertainty.avgRNet.n}`
          : ''}
        {' '}· diagnostica, non entra nel verdetto
      </p>
    )}
    {calibration.uncertainty?.edgeR === null && calibration.uncertainty && (
      <p className="text-[10px] text-slate-500" data-testid="shadow-ai-calibration-uncertainty">
        IC: non calcolabile (meno di 2 esiti per lato)
      </p>
    )}
    {calibration.costSummary && (calibration.costSummary.rows ?? 0) > 0 && (
      <p className="text-[10px] text-slate-500" data-testid="shadow-ai-calibration-cost">
        costo per trade:{' '}
        {calibration.costSummary.meanR === null || calibration.costSummary.meanR === undefined
          ? '—'
          : calibration.costSummary.meanR}{' '}
        R medio ({calibration.costSummary.perRow ?? 0} righe con costo misurato,{' '}
        {calibration.costSummary.declared ?? 0} al tetto dichiarato
        {(calibration.costSummary.atFloor ?? 0) > 0
          ? `, ${calibration.costSummary.atFloor} con spread al pavimento 0: costo limite inferiore`
          : ''}
        )
      </p>
    )}
    {typeof calibration.costR === 'number' && (
      <p className="text-[10px] text-slate-500" data-testid="shadow-ai-calibration-net">
        R netto: costi {calibration.costR} R per trade (fee{' '}
        {calibration.netModel?.feeR ?? '—'} + spread {calibration.netModel?.spreadR ?? '—'}); edgeR
        netto{' '}
        {calibration.edgeRNet === null || calibration.edgeRNet === undefined
          ? 'non calcolabile'
          : calibration.edgeRNet}
      </p>
    )}
    {calibration.coverage && typeof calibration.coverage.evaluatedSharePct === 'number' && (
      <p
        className={`text-[10px] ${
          calibration.coverage.evaluatedSharePct < 50 ? 'text-amber-300' : 'text-slate-500'
        }`}
        data-testid="shadow-ai-calibration-coverage"
      >
        copertura LLM: {calibration.coverage.evaluated ?? 0}/{
          calibration.coverage.candidates ?? 0
        } candidati valutati ({calibration.coverage.evaluatedSharePct}%)
        {typeof calibration.coverage.parseErrorRatePct === 'number' &&
        calibration.coverage.parseErrorRatePct > 0
          ? ` · errori di parsing ${calibration.coverage.parseErrorRatePct}%`
          : ''}
      </p>
    )}
    {calibration.ordinality?.status && calibration.ordinality.status !== 'non_valutabile' && (
      <p className="text-[10px] text-slate-500" data-testid="shadow-ai-calibration-ordinality">
        ATTESA fra SCARTO e AZIONE: {calibration.ordinality.status}
      </p>
    )}
    {(calibration.policies ?? []).some((policy) => (policy.trades ?? 0) > 0) && (
      <p className="text-[10px] text-slate-500" data-testid="shadow-ai-calibration-policies">
        policy (R netto):{' '}
        {(calibration.policies ?? [])
          .map((policy) => {
            const mean =
              policy.meanRNet === null || policy.meanRNet === undefined ? '—' : policy.meanRNet;
            const sum =
              policy.sumRNet === null || policy.sumRNet === undefined ? '—' : policy.sumRNet;
            const below =
              policy.belowCostPct === null || policy.belowCostPct === undefined
                ? '—'
                : `${policy.belowCostPct}%`;
            return `${policy.code ?? '—'} n=${policy.trades ?? 0} media ${mean} · somma ${sum} · sotto costo ${below}`;
          })
          .join(' · ')}
      </p>
    )}
    {(calibration.byPromptVersion ?? []).some((slice) => (slice.matched ?? 0) > 0) && (
      <p className="text-[10px] text-slate-500" data-testid="shadow-ai-calibration-prompt-versions">
        per prompt (R netto):{' '}
        {(calibration.byPromptVersion ?? [])
          .filter((slice) => (slice.matched ?? 0) > 0)
          .map(formatCalibrationSlice)
          .join(' · ')}
      </p>
    )}
    {(calibration.byModel ?? []).some((slice) => (slice.matched ?? 0) > 0) && (
      <p className="text-[10px] text-slate-500" data-testid="shadow-ai-calibration-models">
        per modello (R netto):{' '}
        {(calibration.byModel ?? [])
          .filter((slice) => (slice.matched ?? 0) > 0)
          .map(formatCalibrationSlice)
          .join(' · ')}
      </p>
    )}
    {(calibration.catalystLift?.matchedCatalysts ?? 0) > 0 && (
      <p className="text-[10px] text-slate-500" data-testid="shadow-ai-calibration-catalyst-lift">
        lift catalizzatore (n={calibration.catalystLift?.matchedCatalysts ?? 0},{' '}
        {calibration.catalystLift?.verdict === 'evidence' ? 'campione sufficiente' : 'esplorativo'}):{' '}
        bonus ΔR netto{' '}
        {calibration.catalystLift?.bonusLiftRNet == null
          ? '—'
          : calibration.catalystLift.bonusLiftRNet}{' '}
        · allineamento ΔR netto{' '}
        {calibration.catalystLift?.alignmentLiftRNet == null
          ? '—'
          : calibration.catalystLift.alignmentLiftRNet}
      </p>
    )}
    {(calibration.catalystLift?.bands ?? []).some((band) => (band.n ?? 0) > 0) && (
      <p className="text-[10px] text-slate-500" data-testid="shadow-ai-calibration-catalyst-bands">
        bande bonus catalizzatore:{' '}
        {(calibration.catalystLift?.bands ?? [])
          .filter((band) => (band.n ?? 0) > 0)
          .map(
            (band) =>
              `${band.band ?? '?'} n=${band.n ?? 0} R netto ${band.meanRNet ?? '—'}`
          )
          .join(' · ')}
      </p>
    )}
    {calibration.catalystLift?.highVsZero && (
      <p className="text-[10px] text-slate-500" data-testid="shadow-ai-calibration-catalyst-high-vs-zero">
        catalizzatore {formatCatalystHighVsZero(calibration.catalystLift.highVsZero)}
      </p>
    )}
    {(calibration.catalystLift?.falseVetoes?.vetoed ?? 0) > 0 && (
      <p className="text-[10px] text-slate-500" data-testid="shadow-ai-calibration-catalyst-false-vetoes">
        veti che avrebbero pagato: n={calibration.catalystLift?.falseVetoes?.n ?? 0} su{' '}
        {calibration.catalystLift?.falseVetoes?.vetoed ?? 0} (
        {calibration.catalystLift?.falseVetoes?.sharePct == null
          ? '—'
          : calibration.catalystLift.falseVetoes.sharePct}
        %) · R netto medio{' '}
        {calibration.catalystLift?.falseVetoes?.meanRNet == null
          ? '—'
          : calibration.catalystLift.falseVetoes.meanRNet}
      </p>
    )}
    {(calibration.catalystLift?.vetoSourceMix?.vetoed ?? 0) > 0 && (
      <p className="text-[10px] text-slate-500" data-testid="shadow-ai-calibration-catalyst-veto-source">
        fonte del veto (n={calibration.catalystLift?.vetoSourceMix?.vetoed ?? 0}): deterministico{' '}
        {calibration.catalystLift?.vetoSourceMix?.deterministic ?? 0} · llm{' '}
        {calibration.catalystLift?.vetoSourceMix?.llm ?? 0} · solo prosa (text-legacy){' '}
        {calibration.catalystLift?.vetoSourceMix?.textLegacy ?? 0} (
        {calibration.catalystLift?.vetoSourceMix?.textLegacyPct == null
          ? '—'
          : calibration.catalystLift.vetoSourceMix.textLegacyPct}
        %)
      </p>
    )}
    {(calibration.strata ?? []).some((stratum) => stratum.contradicts === true) && (
      <p className="text-[10px] text-amber-300" data-testid="shadow-ai-calibration-strata">
        strati in contraddizione:{' '}
        {(calibration.strata ?? [])
          .filter((stratum) => stratum.contradicts === true)
          .map((stratum) => `${stratum.dimension} ${stratum.value}`)
          .join(', ')}
      </p>
    )}
    {(calibration.alerts ?? []).map((alert) => (
      <p
        key={alert.code}
        data-testid="shadow-ai-calibration-alert"
        className="text-[10px] text-rose-300 font-bold"
      >
        ⚠ {alert.message}
      </p>
    ))}
    {(calibration.skippedWinners?.length ?? 0) > 0 && (
      <p className="text-[10px] text-amber-300">
        scarti andati in positivo: {calibration.skippedWinners?.length}
      </p>
    )}
  </div>
  );
};

export interface ShadowAISectionProps {
  entries?: AiShadowLogEntry[] | null;
  loading?: boolean;
  error?: string | null;
  refreshSignal?: string | null;
  fetchImpl?: typeof fetch;
  flag?: ShadowAiSectionFlag;
  /** Iniettabile: vince sul fetch (usato nei test di render server-side). */
  calibration?: ShadowAiCalibrationView | null;
}

export const ShadowAISection: React.FC<ShadowAISectionProps> = ({
  entries: entriesProp,
  loading: loadingProp,
  error: errorProp,
  refreshSignal = null,
  fetchImpl,
  flag,
  calibration: calibrationProp,
}) => {
  const enabled = isShadowAiSectionEnabled(flag ?? SHADOW_AI_SECTION);
  const live = entriesProp === undefined;

  const [fetched, setFetched] = useState<AiShadowLogEntry[] | null>(null);
  const [netError, setNetError] = useState<string | null>(null);
  const [loading, setLoading] = useState<boolean>(live && enabled);
  const [tick, setTick] = useState(0);
  const [fetchedCalibration, setFetchedCalibration] = useState<ShadowAiCalibrationView | null>(null);
  const prevRefreshSignalRef = useRef(refreshSignal);

  const refresh = useCallback(() => setTick((n) => n + 1), []);

  useEffect(() => {
    if (prevRefreshSignalRef.current === refreshSignal) return;
    prevRefreshSignalRef.current = refreshSignal;
    if (enabled && live && refreshSignal) {
      refresh();
    }
  }, [refreshSignal, enabled, live, refresh]);

  useEffect(() => {
    if (!enabled || !live) return;
    let alive = true;
    const doFetch = fetchImpl ?? fetch;
    setLoading(true);
    setNetError(null);
    doFetch('/api/shadow/ai-log')
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      })
      .then((d: { entries?: AiShadowLogEntry[] }) => {
        if (!alive) return;
        setFetched(Array.isArray(d?.entries) ? d.entries : []);
        setLoading(false);
      })
      .catch(() => {
        if (!alive) return;
        setNetError('errore di rete: impossibile leggere il log AI shadow');
        setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [enabled, live, fetchImpl, tick]);

  useEffect(() => {
    if (!enabled || !live) return;
    let alive = true;
    const doFetch = fetchImpl ?? fetch;
    doFetch('/api/shadow/ai-calibration')
      .then((r) => (r.ok ? r.json() : null))
      .then((d: ShadowAiCalibrationView | null) => {
        if (!alive) return;
        // Nessun placeholder: si mostra solo quando c'e' qualcosa di reale.
        setFetchedCalibration(d && d.available === true ? d : null);
      })
      .catch(() => {
        if (!alive) return;
        setFetchedCalibration(null);
      });
    return () => {
      alive = false;
    };
  }, [enabled, live, fetchImpl, tick]);

  if (!enabled) return null;

  const entries = live ? fetched : (entriesProp ?? null);
  const shownError = errorProp ?? netError;
  const shownLoading = loadingProp !== undefined ? loadingProp : loading;

  // La prop vince sullo stato: permette il render server-side nei test.
  const calibrationValue =
    calibrationProp !== undefined ? calibrationProp : fetchedCalibration;
  // Solo dati reali: nessuna sezione vuota o dichiarata tale.
  const shownCalibration =
    calibrationValue && calibrationValue.available === true ? calibrationValue : null;

  const summary = summarizeShadowLogEntries(entries);
  const knownOutcomeCount = summary.knownOutcomeCount;
  const discardedCount = summary.discardedCount;
  const notEvaluatedCount = summary.notEvaluatedCount;

  return (
    <div data-testid="shadow-ai-section" data-section="shadow-ai" className="rounded border border-slate-700 bg-slate-900/40 p-3 space-y-2">
      <div className="flex items-center justify-between">
        <span className="text-xs font-bold text-slate-200">Osservazioni AI shadow (NON VALIDATO)</span>
        <button
          type="button"
          onClick={refresh}
          data-testid="shadow-ai-refresh"
          className="text-[10px] px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer"
        >
          Aggiorna
        </button>
      </div>
      {shownLoading && <p className="text-xs text-slate-400" data-testid="shadow-ai-loading">caricamento…</p>}
      {shownError && (
        <p className="text-xs text-rose-300" data-testid="shadow-ai-error">
          {shownError}
        </p>
      )}
      {!shownLoading && !shownError && (
        <>
          {/* La calibrazione va prima dell'elenco: e' l'aggregato che si legge per primo. */}
          {shownCalibration && <ShadowAiCalibrationBlock calibration={shownCalibration} />}
          {(!entries || entries.length === 0) ? (
            <p className="text-xs text-slate-400" data-testid="shadow-ai-empty">nessuna osservazione</p>
          ) : (
            <ul className="space-y-1" data-testid="shadow-ai-list">
              {entries.map((e) => (
                <li key={e.id} className="text-[11px] text-slate-300 flex items-center gap-2">
                  <span className="px-1.5 py-0.5 rounded bg-amber-900/40 text-amber-300 font-bold">NON VALIDATO</span>
                  <span
                    data-testid="shadow-ai-row-decision"
                    className="px-1.5 py-0.5 rounded bg-slate-800 text-slate-200"
                    title="decision (campo chiuso scritto dall'handler)"
                  >
                    {e.decision ?? '—'}
                  </span>
                  <span>{e.ticker ?? '—'} · {e.market} · {e.aiCategory ?? '—'}</span>
                  {(e.promptVersion ?? null) !== null && (
                    <span
                      data-testid="shadow-ai-row-prompt-version"
                      className="px-1.5 py-0.5 rounded bg-slate-800 text-slate-300 font-mono"
                      title="promptVersion: versione del prompt che ha prodotto la riga"
                    >
                      {e.promptVersion}
                    </span>
                  )}
                  {(e.model ?? null) !== null && (
                    <span
                      data-testid="shadow-ai-row-model"
                      className="px-1.5 py-0.5 rounded bg-slate-800 text-slate-300 font-mono truncate"
                      title="model: modello che ha risposto"
                    >
                      {e.model}
                    </span>
                  )}
                  <span className="text-slate-500 truncate">{e.aiOutcome ?? '—'}</span>
                </li>
              ))}
            </ul>
          )}
          <p className="text-[10px] text-slate-500" data-testid="shadow-ai-known-outcome-count">
            esiti noti: {knownOutcomeCount}
          </p>
          <p className="text-[10px] text-slate-500" data-testid="shadow-ai-discarded-count">
            scartate: {discardedCount}
          </p>
          <p className="text-[10px] text-slate-500" data-testid="shadow-ai-not-evaluated-count">
            non valutate: {notEvaluatedCount}
          </p>
        </>
      )}
    </div>
  );
};

export default ShadowAISection;
