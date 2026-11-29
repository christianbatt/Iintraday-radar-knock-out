/**
 * REPLAY DETERMINISTICO DI UNA GIORNATA (punto 5 del follow-up dell'audit).
 *
 * Perché esiste: il dataset di 8.1 e il meta-modello di 8.2 sono riproducibili
 * pezzo per pezzo, ma non c'era un comando che ricostruisse "cosa succede in una
 * data giornata" con dati fissati. Questo modulo prende le barre reali, costruisce
 * il dataset event-based fino a fine giornata (+ l'orizzonte massimo, che è
 * passato e quindi noto) e restituisce solo gli eventi con `t0` dentro il giorno.
 *
 * Cosa NON è: non rilancia le chiamate LLM (catalizzatore, specializzazione). Il
 * replay è sul prezzo e sulle etichette, non sulle decisioni dell'AI: senza chiavi
 * e senza un modello deterministico, un "replay" delle risposte LLM sarebbe
 * un'invenzione. Il modulo è dichiaratamente la parte pura del pipeline.
 *
 * Regole: nessun orologio implicito (`nowMs` deriva dal giorno), nessun I/O,
 * nessun `generatedAt`; stesso input ⇒ stesso oggetto, byte per byte.
 */

import { IND_BAR_MS } from '../config/tradingParams';
import type { KnowledgeBar } from '../knowledge/shadowAlgorithms';
import {
  AI_EVENT_DATASET_DEFAULTS,
  buildAiEventDataset,
  type AiEventDatasetConfig,
  type AiEventDatasetRow,
  type AiEventHorizonSummary,
} from './aiEventDataset';

export const AI_DAY_REPLAY_VERSION = 'ai-day-replay@1';

const MS_PER_DAY = 86_400_000;

export interface AiDayReplayConfig {
  barMs: number;
  threshold: number;
  upperFraction: number;
  lowerFraction: number;
  verticalBars: number;
  horizons: number[];
}

export const AI_DAY_REPLAY_DEFAULTS: AiDayReplayConfig = {
  barMs: IND_BAR_MS,
  threshold: AI_EVENT_DATASET_DEFAULTS.threshold,
  upperFraction: AI_EVENT_DATASET_DEFAULTS.upperFraction,
  lowerFraction: AI_EVENT_DATASET_DEFAULTS.lowerFraction,
  verticalBars: AI_EVENT_DATASET_DEFAULTS.verticalBars,
  horizons: AI_EVENT_DATASET_DEFAULTS.horizons ?? [12, 24, 48, 96],
};

export interface AiDayReplaySummary {
  events: number;
  labeled: number;
  unresolved: number;
  upper: number;
  lower: number;
  vertical: number;
  upperShare: number | null;
  byHorizon: AiEventHorizonSummary[];
}

export interface AiDayReplay {
  version: typeof AI_DAY_REPLAY_VERSION;
  /** Giorno UTC ricostruito (`YYYY-MM-DD`). */
  day: string;
  dayStartMs: number;
  dayEndMs: number;
  /**
   * Istante "di fine dati" usato per chiudere le etichette: fine giornata più
   * l'orizzonte massimo. È passato rispetto al giorno, quindi non è look-ahead.
   */
  nowMs: number;
  config: AiDayReplayConfig;
  rows: AiEventDatasetRow[];
  summary: AiDayReplaySummary;
  note: string;
}

/** `true` solo per una data `YYYY-MM-DD` valida e realmente esistente. */
export function isReplayDay(day: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const parsed = Date.parse(`${day}T00:00:00.000Z`);
  if (!Number.isFinite(parsed)) return false;
  return new Date(parsed).toISOString().slice(0, 10) === day;
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

export function buildDayReplay(input: {
  barsByTicker: Record<string, readonly KnowledgeBar[]> | Map<string, readonly KnowledgeBar[]>;
  day: string;
  config?: Partial<AiDayReplayConfig>;
}): AiDayReplay {
  const config: AiDayReplayConfig = { ...AI_DAY_REPLAY_DEFAULTS, ...(input.config ?? {}) };
  if (!isReplayDay(input.day)) {
    return {
      version: AI_DAY_REPLAY_VERSION,
      day: input.day,
      dayStartMs: Number.NaN,
      dayEndMs: Number.NaN,
      nowMs: Number.NaN,
      config,
      rows: [],
      summary: {
        events: 0,
        labeled: 0,
        unresolved: 0,
        upper: 0,
        lower: 0,
        vertical: 0,
        upperShare: null,
        byHorizon: [],
      },
      note: `Giorno non valido ("${input.day}"): nessun evento, nessun esito inventato.`,
    };
  }

  const dayStartMs = Date.parse(`${input.day}T00:00:00.000Z`);
  const dayEndMs = dayStartMs + MS_PER_DAY;
  const maxHorizonBars = Math.max(1, ...config.horizons.map((bars) => Math.max(1, Math.floor(bars))));
  // Le etichette di un evento di fine giornata possono chiudersi fino a
  // `max(maxOrizzonte, verticalBars)` barre dopo: `nowMs` le include tutte.
  const labelWindowMs = Math.max(maxHorizonBars, Math.max(1, config.verticalBars)) * config.barMs;
  const nowMs = dayEndMs + labelWindowMs;

  const datasetConfig: Partial<AiEventDatasetConfig> = {
    threshold: config.threshold,
    upperFraction: config.upperFraction,
    lowerFraction: config.lowerFraction,
    verticalBars: config.verticalBars,
    barMs: config.barMs,
    horizons: config.horizons,
  };
  const dataset = buildAiEventDataset({
    barsByTicker: input.barsByTicker,
    nowMs: dayEndMs + labelWindowMs,
    config: datasetConfig,
  });

  const positions = dataset.rows
    .map((row, index) => ({ row, index }))
    .filter(({ row }) => row.t0 >= dayStartMs && row.t0 < dayEndMs);
  const rows = positions.map(({ row }) => row);
  const indexes = positions.map(({ index }) => index);
  const labels = rows.map((row) => row.label);
  const upper = rows.filter((row) => row.outcome === 'UPPER').length;
  const labeled = labels.filter((label) => label !== null).length;
  const byHorizon: AiEventHorizonSummary[] = dataset.horizonLabels.map((column) => {
    const values = indexes.map((index) => column.labels[index] ?? null);
    const outcomes = indexes.map((index) => column.outcomes[index]);
    const labeledHere = values.filter((value) => value !== null).length;
    const upperHere = outcomes.filter((outcome) => outcome === 'UPPER').length;
    return {
      bars: column.bars,
      events: rows.length,
      labeled: labeledHere,
      upper: upperHere,
      lower: outcomes.filter((outcome) => outcome === 'LOWER').length,
      vertical: outcomes.filter((outcome) => outcome === 'VERTICAL').length,
      unresolved: outcomes.filter((outcome) => outcome === 'UNRESOLVED').length,
      upperShare: labeledHere > 0 ? round4(upperHere / labeledHere) : null,
    };
  });

  return {
    version: AI_DAY_REPLAY_VERSION,
    day: input.day,
    dayStartMs,
    dayEndMs,
    nowMs,
    config,
    rows,
    summary: {
      events: rows.length,
      labeled,
      unresolved: rows.length - labeled,
      upper,
      lower: rows.filter((row) => row.outcome === 'LOWER').length,
      vertical: rows.filter((row) => row.outcome === 'VERTICAL').length,
      upperShare: labeled > 0 ? round4(upper / labeled) : null,
      byHorizon,
    },
    note:
      'Replay della parte pura del pipeline (eventi, barriere, etichette multi-orizzonte) ' +
      'sul giorno indicato. Non rilancia le chiamate LLM: le decisioni del catalizzatore ' +
      'richiedono un modello e non sono deterministiche. nowMs = fine giornata + orizzonte ' +
      'massimo, quindi nessuna etichetta usa dati futuri rispetto a quel punto.',
  };
}
