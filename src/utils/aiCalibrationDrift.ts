/**
 * MONITORAGGIO DEL DRIFT DELLA CALIBRAZIONE (punto 6 del follow-up dell'audit).
 *
 * Perché esiste: la calibrazione dice com'è andata, non se sta peggiorando. Un
 * desk può restare "verde" per settimane e degradare lentamente; senza una serie
 * temporale e una soglia, il peggioramento si vede solo quando è grande.
 *
 * Metodo dichiarato, nessuna soglia nascosta:
 * - si ordina la serie per data (stringhe ISO, ordine lessicografico = cronologico);
 * - per ogni punto si confronta il valore con la media e la deviazione standard
 *   dei `window` punti precedenti (solo passato: niente look-ahead);
 * - il punteggio è uno z-score; `drift` scatta quando |z| >= `thresholdZ` e ci
 *   sono almeno `minPoints` punti precedenti utili.
 *
 * Limiti dichiarati: è un test a due code su una sola metrica, senza correzione
 * per confronti multipli; con serie corte la deviazione è rumorosa (e il codice
 * lo dice invece di allarmare). Non è un test statistico formale: è un allarme
 * operativo con soglie esplicite.
 */

export const AI_DRIFT_DEFAULT_WINDOW = 10;
export const AI_DRIFT_DEFAULT_THRESHOLD_Z = 2;
export const AI_DRIFT_DEFAULT_MIN_POINTS = 3;

export interface AiDriftSeriesPoint {
  /** Data ISO (es. `2026-11-29`): l'ordine della serie è questo. */
  at: string;
  /** Metrica monitorata (AUC, o `null` se il periodo non era valutabile). */
  value: number | null;
  /** Numerosità del periodo, solo informativa. */
  n?: number | null;
}

export interface AiDriftPointResult {
  at: string;
  value: number;
  baselineMean: number | null;
  baselineSd: number | null;
  zScore: number | null;
  /** `true` solo con abbastanza storia e |z| oltre soglia. */
  drift: boolean;
  direction: 'up' | 'down' | 'none';
}

export interface AiDriftResult {
  points: number;
  used: number;
  window: number;
  thresholdZ: number;
  minPoints: number;
  /** Ultimo punto utile: quello su cui si decide l'allarme corrente. */
  latest: AiDriftPointResult | null;
  /** Tutti i punti valutabili, in ordine cronologico. */
  evaluated: AiDriftPointResult[];
  /** Allarme sull'ultimo punto. */
  drift: boolean;
  note: string;
}

function mean(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0) / values.length;
}

function sd(values: readonly number[]): number | null {
  if (values.length < 2) return null;
  const mu = mean(values);
  const variance = values.reduce((total, value) => total + (value - mu) ** 2, 0) / values.length;
  return Math.sqrt(variance);
}

const round4 = (value: number) => Math.round(value * 10_000) / 10_000;

/**
 * Serie ordinata e filtrata: i punti senza valore numerico non entrano nella
 * storia (un periodo non valutabile non è uno zero).
 */
export function normalizeDriftSeries(series: readonly AiDriftSeriesPoint[]): AiDriftSeriesPoint[] {
  return [...series]
    .filter((point) => typeof point.value === 'number' && Number.isFinite(point.value))
    .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
}

export function detectCalibrationDrift(
  series: readonly AiDriftSeriesPoint[],
  options: { window?: number; thresholdZ?: number; minPoints?: number } = {}
): AiDriftResult {
  const window = Math.max(1, Math.floor(options.window ?? AI_DRIFT_DEFAULT_WINDOW));
  const thresholdZ = options.thresholdZ ?? AI_DRIFT_DEFAULT_THRESHOLD_Z;
  const minPoints = Math.max(2, Math.floor(options.minPoints ?? AI_DRIFT_DEFAULT_MIN_POINTS));
  const points = normalizeDriftSeries(series);
  const evaluated: AiDriftPointResult[] = [];

  for (let index = 0; index < points.length; index += 1) {
    const point = points[index];
    const history = points
      .slice(Math.max(0, index - window), index)
      .map((previous) => previous.value as number);
    if (history.length < minPoints) {
      evaluated.push({
        at: point.at,
        value: point.value as number,
        baselineMean: null,
        baselineSd: null,
        zScore: null,
        drift: false,
        direction: 'none',
      });
      continue;
    }
    const baselineMean = mean(history);
    const baselineSd = sd(history);
    const value = point.value as number;
    // Deviazione nulla: nessuno z-score inventato (divisione per zero evitata),
    // ma un salto netto da una storia completamente piatta è comunque un drift:
    // senza questo caso un peggioramento dopo N periodi identici non allarmerebbe.
    const flatBaseline = baselineSd === null || baselineSd < 1e-9;
    const zScore = flatBaseline ? null : (value - baselineMean) / baselineSd;
    const drift = flatBaseline
      ? Math.abs(value - baselineMean) > 1e-9
      : zScore !== null && Math.abs(zScore) >= thresholdZ;
    evaluated.push({
      at: point.at,
      value,
      baselineMean: round4(baselineMean),
      baselineSd: baselineSd === null ? null : round4(baselineSd),
      zScore: zScore === null ? null : round4(zScore),
      drift,
      direction: drift ? (value > baselineMean ? 'up' : 'down') : 'none',
    });
  }

  const latest = evaluated.length > 0 ? evaluated[evaluated.length - 1] : null;
  return {
    points: series.length,
    used: points.length,
    window,
    thresholdZ,
    minPoints,
    latest,
    evaluated,
    drift: latest?.drift === true,
    note:
      'Confronto con i soli punti precedenti (finestra mobile), z-score a due code. ' +
      'Con serie corte la deviazione è rumorosa: sotto minPoints non si allarma. ' +
      'Un allarme dice che la metrica è cambiata, non perché.',
  };
}
