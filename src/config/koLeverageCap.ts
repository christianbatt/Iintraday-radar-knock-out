/**
 * TETTO DI LEVA KO SUI TITOLI AD ALTA BETA (esperimento, spento di default).
 *
 * Il desk sceglie systematicamente la leva massima ammessa (25x, barriera al 4%)
 * anche su titoli che si muovono del 4% in pochi minuti. Su Lang & Schwarz /
 * Trade Republic la barriera al 4% su NVDA/TSLA/MSTR/COIN/SMCI non e' un
 * cuscinetto: e' dentro il rumore, e lo spread del market maker si allarga
 * proprio quando il titolo corre.
 *
 * Questo modulo NON cambia nulla da solo: fornisce il tetto per ticker e la
 * funzione di taglio. Lo applica solo chi lo chiede esplicitamente, cioe' la
 * variante pre-registrata `leverage-cap` dell'esperimento Shadow V2
 * (`src/knowledge/shadowV2Experiment.ts`), che a sua volta si attiva con
 * `SHADOW_V2_EXPERIMENT=1` e `SHADOW_V2_VARIANT=leverage-cap`. Non esiste un
 * interruttore separato per il solo tetto. Default: nessun tetto, comportamento
 * identico a prima.
 *
 * Nessun accesso a `process`: il modulo e' importabile anche dal client.
 */

/** Beta molto alta, barriera 25x (4%) troppo vicina: tetto 10x. */
export const KO_CAP_10_TICKERS: readonly string[] = ['MSTR', 'COIN', 'SMCI', 'MARA', 'HOOD'];

/** Beta alta, barriera 25x ancora troppo vicina ma 10x taglia troppo: tetto 15x. */
export const KO_CAP_15_TICKERS: readonly string[] = [
  'NVDA',
  'TSLA',
  'AMD',
  'ARM',
  'MU',
  'PLTR',
  'AVGO',
  'NFLX',
];

export type KoLeverageCap = 10 | 15 | null;

/** Tetto per ticker, `null` quando il titolo non e' nella lista. */
export function koLeverageCapFor(ticker: string | null | undefined): KoLeverageCap {
  if (typeof ticker !== 'string') return null;
  const normalized = ticker.trim().toUpperCase();
  if (KO_CAP_10_TICKERS.includes(normalized)) return 10;
  if (KO_CAP_15_TICKERS.includes(normalized)) return 15;
  return null;
}

/** Leva effettiva col tetto: `null` in ingresso resta `null`. */
export function applyKoLeverageCap(
  ticker: string | null | undefined,
  leverage: number | null | undefined
): { leverage: number | null; cap: KoLeverageCap; capped: boolean } {
  const cap = koLeverageCapFor(ticker);
  if (leverage == null || cap == null || leverage <= cap) {
    return { leverage: leverage ?? null, cap, capped: false };
  }
  return { leverage: cap, cap, capped: true };
}
