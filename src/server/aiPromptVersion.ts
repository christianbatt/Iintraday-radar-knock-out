/**
 * Versioni dei prompt derivate dal testo (2026-11-30).
 *
 * Prima erano costanti incrementate a mano (`ai-catalyst@3`,
 * `ai-specialize@1`): la calibrazione raggruppa per `promptVersion`, quindi
 * dimenticare l'incremento mescolava valutazioni prodotte da istruzioni
 * diverse. Ora la versione e' l'impronta SHA-256 del testo delle istruzioni:
 * se il testo cambia, cambia la versione; se non cambia, la versione resta.
 *
 * Cosa si hasha: solo il **testo delle istruzioni** (persona, regole, contratto
 * di output), non i dati interpolati a ogni richiesta (prezzi, punteggi,
 * notizie, stato). Un hash sul prompt renderizzato cambierebbe a ogni chiamata
 * e la calibrazione non avrebbe piu' gruppi.
 *
 * Puro: nessun I/O, nessun orologio.
 */

import { createHash } from 'node:crypto';

/** Lunghezza dichiarata dell'impronta: 48 bit, sufficienti per distinguere i testi. */
export const AI_PROMPT_HASH_LENGTH = 12;

/** Impronta esadecimale del testo, troncata a `AI_PROMPT_HASH_LENGTH`. */
export function hashPromptText(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, AI_PROMPT_HASH_LENGTH);
}

/**
 * Versione leggibile e derivata: `ai-catalyst@<hash>`.
 * Un eventuale suffisso `@...` nel nome base viene ignorato, cosi' passare
 * `ai-catalyst@3` non produce doppi `@`.
 */
export function promptVersionFor(base: string, text: string): string {
  const name = String(base).split('@')[0].trim();
  return `${name}@${hashPromptText(text)}`;
}

/** Vero quando `version` e' la versione derivata da `text` per quel nome base. */
export function isPromptVersionOf(version: string, base: string, text: string): boolean {
  return version === promptVersionFor(base, text);
}
