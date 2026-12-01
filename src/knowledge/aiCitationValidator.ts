/**
 * Validatore delle citazioni del desk AI (PR-B).
 *
 * Puro: legge solo la risposta e il fascicolo, nessun I/O, nessuna rete, nessun
 * orologio. Non riscrive la risposta e non lancia: descrive cosa non torna.
 *
 * Cosa controlla, e cosa non controlla (dichiarato per non fingere di piu'):
 *
 * 1. CHIAVI. Una citazione e' un token puntato che comincia con il nome di una
 *    sezione del fascicolo (`shadowV2.meanRNet`, `veto.EU...`). Ogni chiave
 *    citata deve esistere in `pack.evidence`; altrimenti `unknown-key`. Altri
 *    token puntati (percorsi, versioni, domini) non sono citazioni e restano
 *    prosa: il validatore non li giudica.
 *
 * 2. NUMERI. Ogni numero del testo deve essere ancorato a un valore del
 *    fascicolo: un `value`, un `n`, oppure un numero scritto nelle `notes` (che
 *    fanno parte del fascicolo). Altrimenti `unsupported-number`. Sono trattati
 *    come identificatori, non come numeri: date e orari, identificatori con
 *    cifre (`IC95`, `V2`, `T1`), timeframe e moltiplicatori attaccati (`5m`,
 *    `3x`). Un importo come `50EUR` resta un numero citato e va ancorato: la
 *    dimensione del rischio e' un dato, non un'unita'.
 *    L'arrotondamento e' ammesso solo se il numero citato e' il valore
 *    arrotondato alle sue cifre decimali (e con zero decimali solo per valori
 *    interi, perche' "0" al posto di -0,12 non e' un arrotondamento onesto).
 *    Le percentuali possono citare il valore cosi' com'e' o moltiplicato per
 *    100.
 *
 * 3. CAMPIONE INSUFFICIENTE. Citare una chiave marcata `insufficient` va bene
 *    per dire che il campione e' piccolo; non va bene per sostenerne una
 *    conclusione. Se la frase che cita la chiave contiene un verbo di
 *    conclusione (conferma, respinta, prova, edge, migliore...) e nessuna
 *    clausola di cautela (insufficiente, non conclusivo, nessuna evidenza,
 *    non stimabile...), la violazione e' `insufficient-key-as-evidence`.
 *
 * Il validatore non giudica la qualita' dell'argomentazione: solo che i numeri
 * e le chiavi esistano e che un campione sotto soglia non venga usato come
 * prova. Non sostituisce la revisione umana.
 */

import {
  indexAiEvidence,
  type AiEvidenceEntry,
  type AiEvidencePack,
} from './aiEvidencePack';

export type AiCitationViolationKind =
  | 'unknown-key'
  | 'unsupported-number'
  | 'insufficient-key-as-evidence';

export interface AiCitationViolation {
  kind: AiCitationViolationKind;
  /** Chiave o numero citato che ha prodotto la violazione. */
  citation: string;
  /** Frase della risposta in cui compare (troncata per leggibilita'). */
  sentence: string;
  /** Perche' e' una violazione, in una riga. */
  detail: string;
}

export interface AiCitationReport {
  ok: boolean;
  /** Chiavi di sezione citate, senza duplicati, nell'ordine di comparsa. */
  citedKeys: readonly string[];
  /** Numeri citati (non identificatori), senza duplicati. */
  citedNumbers: readonly number[];
  violations: readonly AiCitationViolation[];
}

/** Sezioni del fascicolo: solo un token con questo prefisso e' una citazione. */
const SECTION_PREFIXES: readonly string[] = [
  'calibration',
  'scan',
  'vetoOutcomes',
  'nearMiss',
  'shadowV1Live',
  'shadowV2',
  'journal',
];

const KEY_TOKEN = /\b[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+\b/g;
const DATE_TOKEN = /\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z?)?\b/g;
/** Identificatori con cifre: IC95, V2, T1, R50 — non sono numeri citati. */
const IDENTIFIER_TOKEN = /\b[A-Za-z][A-Za-z0-9]*[-_]?\d+[A-Za-z0-9]*\b/g;
/** Timeframe e moltiplicatori attaccati: 5m, 15min, 2h, 3x — non sono valori. */
const TIMEFRAME_NUMBER_TOKEN = /\b\d+(?:ms|min|m|h|s|d|x)\b/g;
const NUMBER_TOKEN = /(?<![\d.,])-?\d+(?:[.,]\d+)?/g;

const CONCLUSION_MARKER =
  /\b(conferma(?:ta|to|no)?|respint[ao]|significativ[ao]|dimostra(?:no)?|prov(?:a|ano|ato)|evidenza di edge|edge|funziona|efficace|miglior[ae]|promuov\w*)\b/i;

const HEDGE_MARKER =
  /(insufficien|non conclusiv|non (?:e'|e)\s+una prova|non prova|non dimostra|troppo poch|sotto soglia|nessuna evidenza|non c'e' evidenza|assenza di evidenza|non stimabile|nessun giudizio|da verificare|non valutabile)/i;

const MAX_SENTENCE_CHARS = 240;

function isSectionKey(token: string): boolean {
  const dot = token.indexOf('.');
  return dot > 0 && SECTION_PREFIXES.includes(token.slice(0, dot));
}

function splitSentences(reply: string): string[] {
  return reply
    .split(/\n+/)
    .flatMap((line) => line.split(/(?<=[.!?;])\s+/))
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length > 0);
}

function truncate(sentence: string): string {
  return sentence.length <= MAX_SENTENCE_CHARS
    ? sentence
    : `${sentence.slice(0, MAX_SENTENCE_CHARS - 1)}…`;
}

/** Numeri di un testo libero: stessa estrazione usata su risposta e note. */
function extractNumbers(text: string): { value: number; decimals: number; percent: boolean }[] {
  const masked = text
    .replace(/[−–]/g, '-')
    .replace(KEY_TOKEN, ' ')
    .replace(DATE_TOKEN, ' ')
    .replace(IDENTIFIER_TOKEN, ' ')
    .replace(TIMEFRAME_NUMBER_TOKEN, ' ');
  const out: { value: number; decimals: number; percent: boolean }[] = [];
  NUMBER_TOKEN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = NUMBER_TOKEN.exec(masked)) !== null) {
    const raw = match[0];
    const after = masked.slice(match.index + raw.length);
    const value = parseNumber(raw);
    if (value === null) continue;
    out.push({
      value,
      decimals: decimalsOf(raw),
      percent: /^\s*%/.test(after),
    });
  }
  return out;
}

function parseNumber(raw: string): number | null {
  // Virgola o punto come separatore decimale; piu' separatori: l'ultimo e' il
  // decimale, gli altri migliaia.
  const separators = raw.match(/[.,]/g);
  if (separators && separators.length > 1) {
    const lastIndex = Math.max(raw.lastIndexOf('.'), raw.lastIndexOf(','));
    const integerPart = raw.slice(0, lastIndex).replace(/[.,]/g, '');
    const decimalPart = raw.slice(lastIndex + 1);
    const combined = `${integerPart}.${decimalPart}`;
    const parsed = Number(combined);
    return Number.isFinite(parsed) ? parsed : null;
  }
  const parsed = Number(raw.replace(',', '.'));
  return Number.isFinite(parsed) ? parsed : null;
}

function decimalsOf(raw: string): number {
  const match = raw.match(/[.,](\d+)$/);
  return match ? match[1].length : 0;
}

/** Valori del fascicolo: `value`, `n` e i numeri scritti nelle note. */
function packNumbers(pack: AiEvidencePack): number[] {
  const numbers: number[] = [];
  for (const item of pack.evidence) {
    if (typeof item.value === 'number' && Number.isFinite(item.value)) numbers.push(item.value);
    if (typeof item.n === 'number' && Number.isFinite(item.n)) numbers.push(item.n);
  }
  for (const note of pack.notes) {
    for (const parsed of extractNumbers(note)) numbers.push(parsed.value);
  }
  return numbers;
}

function matchesPackNumber(
  cited: { value: number; decimals: number; percent: boolean },
  packNumbersList: readonly number[]
): boolean {
  for (const candidate of packNumbersList) {
    const expanded = cited.percent
      ? [candidate, candidate * 100]
      : [candidate];
    for (const base of expanded) {
      if (!Number.isFinite(base)) continue;
      if (Math.abs(cited.value - base) <= 1e-9) return true;
      // Con zero decimali l'arrotondamento vale solo per le percentuali: uno "0"
      // al posto di -0,12 non e' un arrotondamento onesto.
      if (cited.decimals === 0 && !cited.percent) continue;
      const factor = 10 ** cited.decimals;
      if (Math.round(base * factor) / factor === cited.value) return true;
    }
  }
  return false;
}

function insufficientKeys(pack: AiEvidencePack): Set<string> {
  const keys = new Set<string>(pack.insufficient);
  for (const item of pack.evidence) {
    if (item.insufficient) keys.add(item.key);
  }
  return keys;
}

function entryLabel(entry: AiEvidenceEntry): string {
  return entry.n === null ? 'senza numerosita' : `n=${entry.n}`;
}

/**
 * Valida le citazioni di una risposta del desk contro il fascicolo (PR-B).
 *
 * Non lancia e non modifica nulla: a risposta vuota restituisce `ok: true`
 * (non c'e' nulla da verificare).
 */
export function validateAiReplyCitations(reply: string, pack: AiEvidencePack): AiCitationReport {
  const text = typeof reply === 'string' ? reply : '';
  const index = indexAiEvidence(pack);
  const insufficient = insufficientKeys(pack);
  const numbersInPack = packNumbers(pack);
  const violations: AiCitationViolation[] = [];
  const citedKeys: string[] = [];
  const citedNumbers: number[] = [];

  for (const sentence of splitSentences(text)) {
    const keysHere: string[] = [];
    KEY_TOKEN.lastIndex = 0;
    let keyMatch: RegExpExecArray | null;
    while ((keyMatch = KEY_TOKEN.exec(sentence)) !== null) {
      const token = keyMatch[0];
      if (!isSectionKey(token)) continue;
      if (!citedKeys.includes(token)) citedKeys.push(token);
      keysHere.push(token);
      const entry = index.get(token);
      if (!entry) {
        violations.push({
          kind: 'unknown-key',
          citation: token,
          sentence: truncate(sentence),
          detail: `chiave assente dal fascicolo (${pack.evidence.length} voci): non e' citabile`,
        });
      }
    }

    if (keysHere.length > 0) {
      const flagged = keysHere.filter((key) => insufficient.has(key));
      if (flagged.length > 0) {
        const hedge = HEDGE_MARKER.test(sentence);
        const conclusion = CONCLUSION_MARKER.test(sentence);
        if (!hedge && conclusion) {
          for (const key of flagged) {
            const entry = index.get(key);
            violations.push({
              kind: 'insufficient-key-as-evidence',
              citation: key,
              sentence: truncate(sentence),
              detail: `campione sotto soglia (${entry ? entryLabel(entry) : 'n/d'}) usato come prova senza clausola di cautela`,
            });
          }
        }
      }
    }

    const numbersHere = extractNumbers(sentence);
    for (const cited of numbersHere) {
      if (!citedNumbers.includes(cited.value)) citedNumbers.push(cited.value);
      if (!matchesPackNumber(cited, numbersInPack)) {
        violations.push({
          kind: 'unsupported-number',
          citation: String(cited.value),
          sentence: truncate(sentence),
          detail: 'numero non presente nel fascicolo: nessun value, n o nota lo contiene',
        });
      }
    }
  }

  return {
    ok: violations.length === 0,
    citedKeys,
    citedNumbers,
    violations,
  };
}
