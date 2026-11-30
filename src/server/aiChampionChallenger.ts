/**
 * HARNESS DI REPLAY OFFLINE PER CHAMPION/CHALLENGER (punto 3 del follow-up).
 *
 * Perché esiste: il confronto fra due versioni di prompt (9.7) richiede traffico
 * shadow che oggi non c'è. Questo modulo non chiama nessun modello: prende le
 * righe del catalizzatore **già registrate** (decisione, prompt, R netto) e le
 * ripartisce fra due varianti.
 *
 * Metrica: si confronta l'**edge** di ogni variante, cioè
 * `meanRNet(AZIONE) − meanRNet(SCARTO)`, non la media di tutte le righe. La
 * domanda di 9.7 è "quale prompt separa meglio i trade buoni dai cattivi",
 * non "quale ha il R medio più alto": una variante che prende tutti i trade
 * può avere la media migliore e l'edge peggiore. La differenza fra i due edge
 * arriva con un bootstrap deterministico sui quattro gruppi (AZIONE/SCARTO per
 * variante).
 *
 * Cosa non è: non rigenera le risposte dell'LLM. Un "replay" che inventasse le
 * risposte non sarebbe un confronto fra prompt, sarebbe un confronto fra
 * fantasie. Il harness risponde a: "sui casi registrati, B separa meglio di A
 * oltre il rumore?".
 *
 * Regole: nessun I/O, nessun orologio, seed fissa; stesso input ⇒ stesso output.
 */

import { bootstrapEdgeDifferenceInterval, type EdgeDifferenceInterval } from './aiMeanInterval';

export const AI_CHAMPION_CHALLENGER_VERSION = 'ai-champion-challenger@2';
/** Sotto questa numerosità per variante il confronto è `insufficient`. */
export const AI_CHAMPION_CHALLENGER_MIN_ROWS = 10;

export type ReplayDecision = 'AZIONE' | 'ATTESA' | 'SCARTO' | 'SCONOSCIUTO';

export interface CatalystReplayRow {
  ticker: string;
  atMs: number;
  decision: ReplayDecision;
  rNet: number;
  promptVersion?: string | null;
  model?: string | null;
}

export interface ReplayVariant {
  label: string;
  /** Predicato sulle righe registrate (es. `row.promptVersion === 'ai-catalyst@3'`). */
  select: (row: CatalystReplayRow) => boolean;
}

export interface ReplayVariantStats {
  label: string;
  rows: number;
  actionN: number;
  skipN: number;
  /** meanRNet(AZIONE) − meanRNet(SCARTO), `null` se manca un lato. */
  edgeRNet: number | null;
  meanRNet: number | null;
}

export interface ChampionChallengerDifference extends EdgeDifferenceInterval {
  nChampion: number;
  nChallenger: number;
}

export interface ChampionChallengerResult {
  version: typeof AI_CHAMPION_CHALLENGER_VERSION;
  minRows: number;
  champion: ReplayVariantStats;
  challenger: ReplayVariantStats;
  /** Differenza fra i due edge (challenger meno champion), `null` se non calcolabile. */
  difference: ChampionChallengerDifference | null;
  verdict: 'challenger_better' | 'champion_better' | 'indistinguishable' | 'insufficient';
  note: string;
}

function mean(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0) / values.length;
}

const round4 = (value: number) => Math.round(value * 10_000) / 10_000;

function statsFor(rows: readonly CatalystReplayRow[], label: string): ReplayVariantStats {
  const action = rows.filter((row) => row.decision === 'AZIONE').map((row) => row.rNet);
  const skip = rows.filter((row) => row.decision === 'SCARTO').map((row) => row.rNet);
  const net = rows.map((row) => row.rNet).filter((value) => Number.isFinite(value));
  return {
    label,
    rows: rows.length,
    actionN: action.length,
    skipN: skip.length,
    edgeRNet:
      action.length > 0 && skip.length > 0 ? round4(mean(action) - mean(skip)) : null,
    meanRNet: net.length > 0 ? round4(mean(net)) : null,
  };
}

/**
 * Confronto fra due varianti sulle righe registrate. Il verdetto lo decide
 * l'intervallo della differenza **fra edge**, non il punto e non la media
 * complessiva: un edge migliore con IC che copre lo zero è un pareggio.
 */
export function buildChampionChallenger(input: {
  rows: readonly CatalystReplayRow[];
  champion: ReplayVariant;
  challenger: ReplayVariant;
  minRows?: number;
  iterations?: number;
}): ChampionChallengerResult {
  const minRows = Math.max(2, Math.floor(input.minRows ?? AI_CHAMPION_CHALLENGER_MIN_ROWS));
  const championRows = input.rows.filter((row) => input.champion.select(row));
  const challengerRows = input.rows.filter((row) => input.challenger.select(row));
  // Overlap in tempo lineare: le righe sono gli stessi riferimenti dell'input,
  // quindi un Set basta. Prima era `includes` dentro un filter, O(n²).
  const challengerSet = new Set(challengerRows);
  const overlap = championRows.filter((row) => challengerSet.has(row)).length;

  const champion = statsFor(championRows, input.champion.label);
  const challenger = statsFor(challengerRows, input.challenger.label);
  const edgeInterval = bootstrapEdgeDifferenceInterval({
    challengerAction: challengerRows.filter((row) => row.decision === 'AZIONE').map((row) => row.rNet),
    challengerSkip: challengerRows.filter((row) => row.decision === 'SCARTO').map((row) => row.rNet),
    championAction: championRows.filter((row) => row.decision === 'AZIONE').map((row) => row.rNet),
    championSkip: championRows.filter((row) => row.decision === 'SCARTO').map((row) => row.rNet),
    options: input.iterations === undefined ? undefined : { iterations: input.iterations },
  });
  const difference: ChampionChallengerDifference | null = edgeInterval
    ? {
        ...edgeInterval,
        nChampion: championRows.length,
        nChallenger: challengerRows.length,
      }
    : null;

  const tooSmall =
    champion.rows < minRows ||
    challenger.rows < minRows ||
    champion.edgeRNet === null ||
    challenger.edgeRNet === null ||
    difference === null;
  const verdict: ChampionChallengerResult['verdict'] = tooSmall
    ? 'insufficient'
    : difference.lower > 0
      ? 'challenger_better'
      : difference.upper < 0
        ? 'champion_better'
        : 'indistinguishable';

  return {
    version: AI_CHAMPION_CHALLENGER_VERSION,
    minRows,
    champion,
    challenger,
    difference,
    verdict,
    note:
      (overlap > 0
        ? `${overlap} righe soddisfano entrambe le varianti: per un A/B pulito i predicati dovrebbero essere disgiunti. `
        : '') +
      'Confronto sull\'edge (AZIONE meno SCARTO) delle righe registrate, non su risposte LLM rigenerate. ' +
      'Il verdetto lo decide l\'intervallo bootstrap della differenza fra edge, non il punto.',
  };
}
