/**
 * HARNESS DI REPLAY OFFLINE PER CHAMPION/CHALLENGER (punto 3 del follow-up).
 *
 * Perché esiste: il confronto fra due versioni di prompt (9.7) richiede traffico
 * shadow che oggi non c'è. Questo modulo non chiama nessun modello: prende le
 * righe del catalizzatore **già registrate** (decisione, prompt, R netto) e le
 * ripartisce fra due varianti, calcolando per ognuna l'edge e confrontando le
 * medie con un intervallo bootstrap deterministico.
 *
 * Cosa non è: non rigenera le risposte dell'LLM. Un "replay" che inventasse le
 * risposte non sarebbe un confronto fra prompt, sarebbe un confronto fra
 * fantasie. Il harness risponde a: "sui casi registrati, la variante B ha fatto
 * meglio di A oltre il rumore?".
 *
 * Regole: nessun I/O, nessun orologio, seed fissa; stesso input ⇒ stesso output.
 */

import { bootstrapMeanDifferenceInterval } from './aiMeanInterval';

export const AI_CHAMPION_CHALLENGER_VERSION = 'ai-champion-challenger@1';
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

export interface ChampionChallengerDifference {
  /** Challenger meno champion, sul R netto medio di tutte le righe. */
  difference: number;
  lower: number;
  upper: number;
  nChampion: number;
  nChallenger: number;
  iterations: number;
  confidence: number;
}

export interface ChampionChallengerResult {
  version: typeof AI_CHAMPION_CHALLENGER_VERSION;
  minRows: number;
  champion: ReplayVariantStats;
  challenger: ReplayVariantStats;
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
 * l'intervallo della differenza, non il punto: un +0,2 R con IC che copre lo
 * zero è un pareggio, non una vittoria.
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
  // Le due varianti possono sovrapporsi (una riga può soddisfare entrambi i
  // predicati): il harness non le rende disgiunte, lo dichiara. Per un confronto
  // A/B pulito i predicati devono essere complementari (es. prompt diversi).
  const overlap = championRows.filter((row) => challengerRows.includes(row)).length;

  const champion = statsFor(championRows, input.champion.label);
  const challenger = statsFor(challengerRows, input.challenger.label);
  const interval = bootstrapMeanDifferenceInterval(
    challengerRows.map((row) => row.rNet),
    championRows.map((row) => row.rNet),
    input.iterations === undefined ? {} : { iterations: input.iterations }
  );
  const difference: ChampionChallengerDifference | null = interval
    ? {
        difference: interval.difference,
        lower: interval.lower,
        upper: interval.upper,
        nChampion: interval.nB,
        nChallenger: interval.nA,
        iterations: interval.iterations,
        confidence: interval.confidence,
      }
    : null;

  const tooSmall =
    champion.rows < minRows || challenger.rows < minRows || difference === null;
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
      'Confronto sulle righe registrate, non su risposte LLM rigenerate. ' +
      'Il verdetto lo decide l\'intervallo bootstrap della differenza, non il punto.',
  };
}
