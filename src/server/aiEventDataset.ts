/**
 * DATASET EVENT-BASED (punto 8.1) — `cusumEventIndices` + `tripleBarrierLabels`
 * in un artefatto riproducibile.
 *
 * Perché esiste: i campioni del desk sono per setup (una riga = un candidato),
 * non per evento di prezzo. Un dataset event-based campiona il prezzo quando si
 * muove davvero (CUSUM) e lo etichetta con la prima barriera colpita (triple
 * barrier, AFML cap. 3): è l'input che servirebbe a un meta-modello (8.2).
 *
 * Regole dichiarate:
 * - deterministico: stesso input + stessa configurazione ⇒ stesso dataset, byte
 *   per byte. Nessun orologio implicito: `nowMs` lo passa il chiamante e lo
 *   script usa l'ultima barra chiusa, non `Date.now()`;
 * - nessun look-ahead: le barre passano da `filterClosedBars` dentro
 *   `tripleBarrierLabels`, e un evento senza orizzonte verticale resta
 *   `UNRESOLVED` con label `null`, mai etichettato su un percorso parziale;
 * - nessun effetto in produzione: questo modulo non è importato da handler,
 *   scoring o gate; lo legge solo lo script che scrive `artifacts/datasets/`.
 */

import { IND_BAR_MS } from '../config/tradingParams';
import {
  TRIPLE_BARRIER_LOWER_HYPOTHESIS,
  TRIPLE_BARRIER_UPPER_HYPOTHESIS,
  TRIPLE_BARRIER_VERTICAL_BARS_HYPOTHESIS,
  cusumEventIndices,
  tripleBarrierLabels,
  type KnowledgeBar,
  type TripleBarrierConfig,
  type TripleBarrierOutcome,
  type TripleBarrierSample,
} from '../knowledge/shadowAlgorithms';

export const AI_EVENT_DATASET_VERSION = 'ai-event-dataset@1';

export interface AiEventDatasetConfig extends TripleBarrierConfig {
  /** Soglia CUSUM in frazione del prezzo di riferimento (0,01 = 1%). */
  threshold: number;
  /**
   * Orizzonti verticali (in barre) per le etichette multi-orizzonte. Additivo:
   * la colonna `label` resta quella dell'orizzonte primario `verticalBars`.
   */
  horizons?: number[];
}

/** Configurazione di partenza, tutte IPOTESI dichiarate. */
export const AI_EVENT_DATASET_DEFAULTS: AiEventDatasetConfig = {
  threshold: 0.01,
  upperFraction: TRIPLE_BARRIER_UPPER_HYPOTHESIS,
  lowerFraction: TRIPLE_BARRIER_LOWER_HYPOTHESIS,
  verticalBars: TRIPLE_BARRIER_VERTICAL_BARS_HYPOTHESIS,
  barMs: IND_BAR_MS,
  horizons: [12, 24, 48, 96],
};

/** Etichetta di un singolo orizzonte: stesso evento, orizzonte diverso. */
export interface AiEventHorizonLabel {
  bars: number;
  label: 1 | -1 | 0 | null;
  outcome: TripleBarrierOutcome;
  exitPrice: number | null;
  returnFraction: number | null;
}

export interface AiEventHorizonColumn {
  bars: number;
  /** Etichette allineate a `rows` per indice, non oggetti ripetuti per riga. */
  labels: (1 | -1 | 0 | null)[];
  outcomes: TripleBarrierOutcome[];
  exitPrices: (number | null)[];
  returnFractions: (number | null)[];
}

export interface AiEventHorizonSummary {
  bars: number;
  events: number;
  labeled: number;
  upper: number;
  lower: number;
  vertical: number;
  unresolved: number;
  upperShare: number | null;
}

export interface AiEventDatasetRow {
  ticker: string;
  eventIndex: number;
  t0: number;
  t1: number | null;
  label: 1 | -1 | 0 | null;
  outcome: TripleBarrierOutcome;
  entryPrice: number;
  exitPrice: number | null;
  returnFraction: number | null;
}

export interface AiEventDatasetTickerSummary {
  ticker: string;
  bars: number;
  closedBars: number;
  events: number;
  upper: number;
  lower: number;
  vertical: number;
  unresolved: number;
}

export interface AiEventDatasetSummary {
  tickers: number;
  bars: number;
  events: number;
  labeled: number;
  unresolved: number;
  upper: number;
  lower: number;
  vertical: number;
  /** Quota di etichette UPPER fra i soli etichettati (0..1). */
  upperShare: number | null;
}

export interface AiEventDataset {
  version: typeof AI_EVENT_DATASET_VERSION;
  config: AiEventDatasetConfig;
  nowMs: number;
  /** SHA-256 del contenuto di bars.json: provenienza delle barre sorgente. */
  barsHash: string | null;
  /** Orizzonti valutati (barre), in ordine crescente. */
  horizons: number[];
  byTicker: AiEventDatasetTickerSummary[];
  /** Etichette multi-orizzonte in colonne (allineate a `rows`), non per riga. */
  horizonLabels: AiEventHorizonColumn[];
  byHorizon: AiEventHorizonSummary[];
  rows: AiEventDatasetRow[];
  summary: AiEventDatasetSummary;
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function countBy<T extends string>(rows: readonly { outcome: T }[], value: T): number {
  return rows.filter((row) => row.outcome === value).length;
}

/**
 * Costruisce il dataset. `barsByTicker` è un record o una `Map`: l'ordine dei
 * ticker viene normalizzato in ordine alfabetico, così due chiamate con gli
 * stessi dati producono lo stesso JSON anche se l'input arriva in ordine diverso.
 */
export const AI_EVENT_DATASET_ARTIFACT_SOURCE = 'artifacts/shadow_v1_live/bars.json';

/**
 * Il payload non porta `generatedAt`: un timestamp dentro il file lo rende
 * diverso a ogni esecuzione anche quando i dati e la configurazione sono
 * identici. La data la mette il commit, non il dataset.
 */
export const AI_EVENT_DATASET_ARTIFACT_NOTE =
  'Dataset diagnostico: nessun effetto su selezione, gate o punteggi. `nowMs` è l\'ultima barra chiusa, ' +
  'non l\'orologio della macchina, così il file è riproducibile.';

export const AI_EVENT_DATASET_LIMITATIONS: readonly string[] = [
  'Le barre disponibili coprono solo i ticker presenti nello shadow V1-live, non un universo completo.',
  'La soglia CUSUM è una frazione del prezzo medio del ticker: è un\'ipotesi, non una calibrazione.',
  'Le barriere triple sono le ipotesi del modulo (2% / 2% / 48 barre), non i livelli reali dei setup.',
  'Gli eventi senza orizzonte verticale restano UNRESOLVED e non sono etichettati: non si inventa un esito.',
];

export interface AiEventDatasetArtifact extends AiEventDataset {
  source: string;
  note: string;
  limitations: string[];
}

/** Payload del file: identico a parità di dati, senza campi che cambiano da soli. */
/**
 * Riepilogo di un set di colonne multi-orizzonte. `indexes` limita il conteggio
 * alle righe volute (per esempio un solo giorno nel replay): un solo punto che
 * sa fare la somma, invece di una copia in ogni chiamante.
 */
export function summarizeHorizonColumns(
  columns: readonly AiEventHorizonColumn[],
  indexes?: readonly number[]
): AiEventHorizonSummary[] {
  return columns.map((column) => {
    const positions = indexes ?? column.labels.map((_, index) => index);
    const values = positions.map((index) => column.labels[index] ?? null);
    const outcomes = positions.map((index) => column.outcomes[index]);
    const labeledHere = values.filter((value) => value !== null).length;
    const upperHere = outcomes.filter((outcome) => outcome === 'UPPER').length;
    return {
      bars: column.bars,
      events: positions.length,
      labeled: labeledHere,
      upper: upperHere,
      lower: outcomes.filter((outcome) => outcome === 'LOWER').length,
      vertical: outcomes.filter((outcome) => outcome === 'VERTICAL').length,
      unresolved: outcomes.filter((outcome) => outcome === 'UNRESOLVED').length,
      upperShare: labeledHere > 0 ? round4(upperHere / labeledHere) : null,
    };
  });
}

export function buildAiEventDatasetArtifact(input: {
  barsByTicker: Record<string, readonly KnowledgeBar[]> | Map<string, readonly KnowledgeBar[]>;
  nowMs: number;
  barsHash?: string | null;
  config?: Partial<AiEventDatasetConfig>;
}): AiEventDatasetArtifact {
  return {
    source: AI_EVENT_DATASET_ARTIFACT_SOURCE,
    note: AI_EVENT_DATASET_ARTIFACT_NOTE,
    limitations: [...AI_EVENT_DATASET_LIMITATIONS],
    ...buildAiEventDataset(input),
  };
}

export function buildAiEventDataset(input: {
  barsByTicker: Record<string, readonly KnowledgeBar[]> | Map<string, readonly KnowledgeBar[]>;
  nowMs: number;
  barsHash?: string | null;
  config?: Partial<AiEventDatasetConfig>;
}): AiEventDataset {
  const config: AiEventDatasetConfig = { ...AI_EVENT_DATASET_DEFAULTS, ...(input.config ?? {}) };
  const barMs = config.barMs ?? IND_BAR_MS;
  const source =
    input.barsByTicker instanceof Map
      ? [...input.barsByTicker.entries()]
      : Object.entries(input.barsByTicker ?? {});
  const tickers = [...source].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const horizons = [...new Set(
    (config.horizons ?? AI_EVENT_DATASET_DEFAULTS.horizons ?? [])
      .map((bars) => Math.max(1, Math.floor(bars)))
  )].sort((a, b) => a - b);

  const rows: AiEventDatasetRow[] = [];
  const byTicker: AiEventDatasetTickerSummary[] = [];
  const horizonColumns: AiEventHorizonColumn[] = horizons.map((bars) => ({
    bars,
    labels: [],
    outcomes: [],
    exitPrices: [],
    returnFractions: [],
  }));
  let bars = 0;

  for (const [ticker, tickerBars] of tickers) {
    const list = Array.isArray(tickerBars) ? [...tickerBars] : [];
    bars += list.length;
    const closedBars = list.filter(
      (bar) => Number.isFinite(bar.t) && bar.t + barMs <= input.nowMs
    ).length;
    // La soglia CUSUM è in frazione: si applica al prezzo medio delle barre del
    // ticker, così non dipende dall'unità di misura del titolo.
    // Gli indici CUSUM appartengono all'array su cui il CUSUM gira: qui si
    // calcolano sulle sole barre con close valido e si riportano agli indici di
    // `list`, che è l'array dato alle barriere. Senza questa mappatura una barra
    // scartata all'inizio sposta ogni evento di una posizione e l'etichetta
    // finisce sulla barra sbagliata.
    const working: KnowledgeBar[] = [];
    const originalIndexByWorking: number[] = [];
    list.forEach((bar, index) => {
      if (Number.isFinite(bar.c) && bar.c > 0) {
        working.push(bar);
        originalIndexByWorking.push(index);
      }
    });
    const closes = working.map((bar) => bar.c);
    const reference =
      closes.length > 0 ? closes.reduce((total, value) => total + value, 0) / closes.length : null;
    const threshold = reference === null ? 0 : reference * config.threshold;
    const eventIndices =
      threshold > 0
        ? cusumEventIndices(closes, threshold).map((index) => originalIndexByWorking[index])
        : [];
    const samples = tripleBarrierLabels(list, eventIndices, config, input.nowMs);
    // Stesso evento, orizzonti diversi: il campione primario resta quello di
    // `config.verticalBars`, gli altri si affiancano in `horizonLabels`.
    const horizonSamples = new Map<number, Map<number, TripleBarrierSample>>();
    for (const bars of horizons) {
      const labeled = tripleBarrierLabels(list, eventIndices, { ...config, verticalBars: bars }, input.nowMs);
      const byEvent = new Map<number, TripleBarrierSample>();
      for (const sample of labeled) byEvent.set(sample.eventIndex, sample);
      horizonSamples.set(bars, byEvent);
    }

    for (const sample of samples) {
      rows.push({
        ticker,
        eventIndex: sample.eventIndex,
        t0: sample.t0,
        t1: sample.t1,
        label: sample.label,
        outcome: sample.outcome,
        entryPrice: Number.isFinite(sample.entryPrice) ? round4(sample.entryPrice) : Number.NaN,
        exitPrice: sample.exitPrice === null ? null : round4(sample.exitPrice),
        returnFraction:
          sample.returnFraction === null ? null : Math.round(sample.returnFraction * 100_000) / 100_000,
      });
      // Etichette dello stesso evento nelle colonne per orizzonte, allineate a
      // `rows` per indice: niente oggetti ripetuti per riga.
      for (let horizonIndex = 0; horizonIndex < horizons.length; horizonIndex += 1) {
        const horizon = horizonSamples.get(horizons[horizonIndex])?.get(sample.eventIndex);
        const column = horizonColumns[horizonIndex];
        column.labels.push(horizon?.label ?? null);
        column.outcomes.push(horizon?.outcome ?? ('UNRESOLVED' as const));
        column.exitPrices.push(horizon?.exitPrice == null ? null : round4(horizon.exitPrice));
        column.returnFractions.push(
          horizon?.returnFraction == null ? null : Math.round(horizon.returnFraction * 100_000) / 100_000
        );
      }
    }

    byTicker.push({
      ticker,
      bars: list.length,
      closedBars,
      events: samples.length,
      upper: countBy(samples, 'UPPER'),
      lower: countBy(samples, 'LOWER'),
      vertical: countBy(samples, 'VERTICAL'),
      unresolved: countBy(samples, 'UNRESOLVED'),
    });
  }

  const labeled = rows.filter((row) => row.label !== null).length;
  const upper = rows.filter((row) => row.outcome === 'UPPER').length;
  const byHorizon = summarizeHorizonColumns(horizonColumns);
  return {
    version: AI_EVENT_DATASET_VERSION,
    config,
    nowMs: input.nowMs,
    barsHash: input.barsHash ?? null,
    horizons,
    byTicker,
    horizonLabels: horizonColumns,
    byHorizon,
    rows,
    summary: {
      tickers: byTicker.length,
      bars,
      events: rows.length,
      labeled,
      unresolved: rows.length - labeled,
      upper,
      lower: rows.filter((row) => row.outcome === 'LOWER').length,
      vertical: rows.filter((row) => row.outcome === 'VERTICAL').length,
      upperShare: labeled > 0 ? round4(upper / labeled) : null,
    },
  };
}
