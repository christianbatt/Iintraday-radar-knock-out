/**
 * Valore di una notizia: bullish, bearish o neutrale, con la forza dichiarata.
 *
 * Due livelli, in quest'ordine:
 * 1. **Deterministico** (qui): parole ed eventi riconosciuti nel titolo e nel
 *    sommario, con un peso. È sempre disponibile, non costa nulla e non può
 *    inventare un fatto che non c'è: se non trova segnali, risponde `neutral`
 *    con forza 1 e lo dice.
 * 2. **AI** (in `src/server/newsClassifier.ts`): può correggere l'etichetta
 *    quando il testo è scritto in modo insolito, ma non può toccare lo stato di
 *    conferma, che dipende solo dalle fonti.
 *
 * `newsImpactScore` traduce etichetta, forza, freschezza e conferma in un
 * numero 0-15, lo stesso ordine di grandezza del bonus del catalizzatore: così
 * il feed e il punteggio parlano la stessa lingua.
 *
 * Funzioni pure: nessuna rete, nessun file.
 */

import { newsFreshnessBand, type NewsConfirmationState, type NewsFreshnessBand, type NewsSentimentLabel } from './newsEvent';
import type { FilterableNewsItem } from './newsFilter';

export interface NewsSentimentSignal {
  /** Il testo che ha fatto scattare il segnale. */
  match: string;
  weight: number;
}

export interface NewsSentimentVerdict {
  label: NewsSentimentLabel;
  /** 1 = debole, 2 = chiaro, 3 = forte. */
  strength: 1 | 2 | 3;
  bullishScore: number;
  bearishScore: number;
  signals: NewsSentimentSignal[];
  /** Frase breve, in italiano, da mostrare accanto all'etichetta. */
  reason: string;
  origin: 'deterministic' | 'ai';
}

interface WeightedPattern {
  pattern: RegExp;
  weight: number;
  label: Exclude<NewsSentimentLabel, 'neutral'>;
  /** Etichetta del segnale, per il log e per la UI. */
  name: string;
}

/**
 * Eventi che alzano il prezzo. Il peso 3 è riservato a ciò che cambia i numeri
 * (giudizio, guidance, commessa, buyback); il peso 2 a ciò che li sostiene; il
 * peso 1 al contesto favorevole, che da solo non muove nulla.
 */
const BULLISH_PATTERNS: readonly WeightedPattern[] = [
  { pattern: /\bupgrade\b|\bporta\s+a\s+(?:buy|comprare)\b|\boutperform\b/i, weight: 3, label: 'bullish', name: 'upgrade' },
  // Il giro italiano più comune è "prezzo obiettivo alzato": il participio
  // segue il sostantivo, quindi servono tutte e due le forme.
  { pattern: /\balza(?:to|no|ta)?\s+(?:il\s+|la\s+)?(?:prezzo\s+obiettivo|target)\b|\b(?:prezzo\s+obiettivo|target\s+price|target)\s+(?:alzato|aumentato|rivisto\s+al\s+rialzo|raised|hiked)\b/i, weight: 3, label: 'bullish', name: 'target_alzato' },
  { pattern: /\bguidance\s+(?:alzata|aumentata|rivista\s+al\s+rialzo)\b|\braises?\s+(?:its\s+)?(?:guidance|outlook|forecast)\b|\bguidance\s+raise\b/i, weight: 3, label: 'bullish', name: 'guidance_alzata' },
  { pattern: /\b(?:utile|utili|profitto)\s+(?:in\s+)?(?:forte\s+)?(?:crescita|aumento|rialzo)\b|\bprofit\s+(?:jump|surge|soar\w*)\b|\brecord\s+(?:profit|utile)\b/i, weight: 3, label: 'bullish', name: 'utili_in_crescita' },
  { pattern: /\bsupera\s+le\s+stime\b|\bbeats?\s+(?:the\s+)?(?:estimates|expectations)\b|\babove\s+expectations\b/i, weight: 3, label: 'bullish', name: 'sopra_stime' },
  { pattern: /\bcommessa\b|\bcontract\s+(?:win|wins|award|awarded|worth|valued|signed)\b|\bordine\s+(?:record|pluriennale|maxi)\b|\bsi\s+aggiudica\b|\bwins?\s+(?:a\s+)?(?:contract|order|tender)\b/i, weight: 3, label: 'bullish', name: 'commessa' },
  { pattern: /\bbuyback\b|\briacquisto\s+di\s+azioni\b|\bdividendo\s+(?:straordinario|sopra\s+le\s+attese)\b|\bspecial\s+dividend\b/i, weight: 3, label: 'bullish', name: 'ritorno_cassa' },
  { pattern: /\bacquisizione\s+(?:strategica|completata)\b|\bcompleta\s+l['’]acquisizione\b|\bcloses?\s+(?:the\s+)?acquisition\b/i, weight: 2, label: 'bullish', name: 'acquisizione' },
  { pattern: /\bpartnership\b|\baccordo\s+(?:commerciale|strategico|di\s+fornitura)\b|\bjoint\s+venture\b|\bcollaborazione\b/i, weight: 2, label: 'bullish', name: 'accordo' },
  { pattern: /\bpromozione\b|\bnuovo\s+massimo\b|\brecord\s+di\s+(?:ricavi|ordini|produzione)\b|\ball[- ]time\s+high\b/i, weight: 2, label: 'bullish', name: 'record' },
  { pattern: /\bavvio\s+(?:della\s+)?produzione\b|\bapprovazione\s+(?:regolatoria|dell['’]autorità)\b|\bvia\s+libera\b|\bapproval\b/i, weight: 1, label: 'bullish', name: 'via_libera' },
  { pattern: /\bespansione\b|\bnuovo\s+stabilimento\b|\binvestimento\b|\bexpansion\b/i, weight: 1, label: 'bullish', name: 'investimento' },
];

/**
 * Eventi che abbassano il prezzo. Stessa scala: 3 per ciò che cambia i numeri,
 * 2 per ciò che li mette a rischio, 1 per il contesto sfavorevole.
 */
const BEARISH_PATTERNS: readonly WeightedPattern[] = [
  { pattern: /\bdowngrade\b|\bporta\s+a\s+(?:sell|vendere)\b|\bunderperform\b/i, weight: 3, label: 'bearish', name: 'downgrade' },
  { pattern: /\btaglia(?:to|no|ta)?\s+(?:il\s+|la\s+)?(?:prezzo\s+obiettivo|target)\b|\b(?:prezzo\s+obiettivo|target\s+price|target)\s+(?:tagliato|ridotto|rivisto\s+al\s+ribasso|cut|lowered)\b/i, weight: 3, label: 'bearish', name: 'target_tagliato' },
  { pattern: /\bprofit\s+warning\b|\bguidance\s+(?:tagliata|ridotta|rivista\s+al\s+ribasso)\b|\bcuts?\s+(?:its\s+)?(?:guidance|outlook|forecast)\b/i, weight: 3, label: 'bearish', name: 'guidance_tagliata' },
  { pattern: /\b(?:utile|utili|profitto)\s+(?:in\s+)?(?:calo|flessione|contrazione)\b|\bprofit\s+(?:fall|drop|plunge|slump)\w*\b|\bperdita\s+(?:netta|trimestrale|record)\b/i, weight: 3, label: 'bearish', name: 'utili_in_calo' },
  { pattern: /\bsotto\s+le\s+stime\b|\bmisses?\s+(?:the\s+)?(?:estimates|expectations)\b|\bbelow\s+expectations\b/i, weight: 3, label: 'bearish', name: 'sotto_stime' },
  { pattern: /\bindagine\b|\bantitrust\b|\bconsob\b|\bprobe\b|\binvestigation\b|\benforcement\s+action\b/i, weight: 3, label: 'bearish', name: 'indagine' },
  { pattern: /\bmulta\b|\bsanzione\b|\bfine\s+(?:of|by|for|imposed|levied)\b|\bpenalty\b/i, weight: 3, label: 'bearish', name: 'sanzione' },
  { pattern: /\bsospensione\s+(?:del\s+)?(?:titolo|contrattazioni)\b|\btrading\s+halt\b|\bdelisting\b|\brevoca\b/i, weight: 3, label: 'bearish', name: 'sospensione' },
  { pattern: /\baumento\s+di\s+capitale\b|\bcapital\s+increase\b|\bdiluizione\b|\bshare\s+issue\b|\bcollocamento\s+(?:azionario|accelerato)\b/i, weight: 3, label: 'bearish', name: 'aumento_capitale' },
  { pattern: /\bdimissioni\b|\bresigns?\b|\bsteps?\s+down\b|\bdismissed\b|\bceo\s+(?:lascia|via)\b/i, weight: 2, label: 'bearish', name: 'dimissioni' },
  { pattern: /\bsciopero\b|\bstrike\s+(?:action|at\s+the|over)\b|\b(?:workers?|staff)\s+strike\b/i, weight: 2, label: 'bearish', name: 'sciopero' },
  { pattern: /\brichiamo\b|\brecall\b|\bincendio\b|\bon\s+fire\b|\boutage\b|\bguasto\b/i, weight: 2, label: 'bearish', name: 'incidente' },
  { pattern: /\bcausa\s+(?:legale|collettiva)\b|\blawsuit\b|\bclass\s+action\b|\bcontenzioso\b/i, weight: 2, label: 'bearish', name: 'causa' },
  { pattern: /\btaglio\s+(?:dei\s+)?posti\s+di\s+lavoro\b|\blayoffs?\b|\bristrutturazione\b|\brestructuring\b/i, weight: 1, label: 'bearish', name: 'ristrutturazione' },
  { pattern: /\bcalo\s+(?:dei\s+)?(?:ricavi|ordini|volumi)\b|\brevenues?\s+(?:fall|drop|decline)\b/i, weight: 2, label: 'bearish', name: 'ricavi_in_calo' },
];

/**
 * Titoli che non sono notizie: rassegne, guide, commenti di mercato. Valgono
 * `neutral` anche se contengono una parola della lista, perché non portano un
 * fatto nuovo sul titolo.
 */
const NOISE_PATTERNS: readonly RegExp[] = [
  /\brassegna\b|\bcome\s+investire\b|\bguida\s+(?:al|alla)\b|\bcosa\s+(?:fare|sapere)\b/i,
  /\b(?:analisi\s+tecnica|supporti?\s+e\s+resistenze?)\b/i,
  /\bborsa\s+oggi\b|\bpiazza\s+affari\b|\bfutures\b|\bpreapertura\b|\bchiusura\s+dei\s+mercati\b/i,
  /\b(?:i\s+)?migliori\s+(?:titoli|azioni)\b|\bwatchlist\b|\bda\s+comprare\b/i,
];

function collectSignals(
  text: string,
  patterns: readonly WeightedPattern[]
): { score: number; signals: NewsSentimentSignal[] } {
  let score = 0;
  const signals: NewsSentimentSignal[] = [];
  for (const entry of patterns) {
    const match = entry.pattern.exec(text);
    if (!match) continue;
    score += entry.weight;
    signals.push({ match: entry.name, weight: entry.weight });
  }
  return { score, signals };
}

export interface ClassifyNewsOptions {
  /** Se vero, il testo è una rassegna: resta `neutral` anche con segnali. */
  ignoreNoise?: boolean;
}

/**
 * Etichetta deterministica di una notizia. Il titolo pesa più del sommario:
 * si classificano insieme, ma un segnale che compare solo nel sommario non
 * basta per la forza massima.
 */
export function classifyNewsSentiment(
  item: FilterableNewsItem | null | undefined,
  options: ClassifyNewsOptions = {}
): NewsSentimentVerdict {
  const title = typeof item?.title === 'string' ? item.title : '';
  const summary = typeof item?.summary === 'string' ? item.summary : '';
  const titleText = title;
  const fullText = `${title} ${summary}`;

  const titleBull = collectSignals(titleText, BULLISH_PATTERNS);
  const titleBear = collectSignals(titleText, BEARISH_PATTERNS);
  const fullBull = collectSignals(fullText, BULLISH_PATTERNS);
  const fullBear = collectSignals(fullText, BEARISH_PATTERNS);

  const bullishScore = titleBull.score * 2 + fullBull.score;
  const bearishScore = titleBear.score * 2 + fullBear.score;
  const signals = [...fullBull.signals, ...fullBear.signals];

  const isNoise =
    options.ignoreNoise === false ? false : NOISE_PATTERNS.some((pattern) => pattern.test(fullText));
  if (isNoise) {
    return {
      label: 'neutral',
      strength: 1,
      bullishScore,
      bearishScore,
      signals,
      reason: 'rassegna o commento: nessun fatto nuovo sul titolo',
      origin: 'deterministic',
    };
  }

  // Due eventi forti di segno opposto (un upgrade e un'indagine, per esempio)
  // non hanno una direzione: il mercato li prezza insieme, e dire "bullish"
  // sarebbe una scelta arbitraria. Resta `neutral` e lo dice.
  const strongConflict =
    fullBull.signals.some((signal) => signal.weight === 3) &&
    fullBear.signals.some((signal) => signal.weight === 3);
  if (strongConflict) {
    return {
      label: 'neutral',
      strength: 1,
      bullishScore,
      bearishScore,
      signals,
      reason: `eventi forti opposti (${[...new Set([...fullBull.signals, ...fullBear.signals].map((signal) => signal.match))].join(', ')}): nessuna direzione`,
      origin: 'deterministic',
    };
  }

  const diff = bullishScore - bearishScore;
  if (Math.abs(diff) < 3) {
    return {
      label: 'neutral',
      strength: 1,
      bullishScore,
      bearishScore,
      signals,
      reason:
        signals.length === 0
          ? 'nessun evento riconosciuto nel testo'
          : 'segnali opposti o deboli: nessuna direzione chiara',
      origin: 'deterministic',
    };
  }

  const label: NewsSentimentLabel = diff > 0 ? 'bullish' : 'bearish';
  const magnitude = Math.abs(diff);
  const strength: 1 | 2 | 3 = magnitude >= 8 ? 3 : magnitude >= 5 ? 2 : 1;
  const names = signals
    .filter((signal) => (label === 'bullish' ? BULLISH_PATTERNS : BEARISH_PATTERNS).some((entry) => entry.name === signal.match))
    .map((signal) => signal.match);
  return {
    label,
    strength,
    bullishScore,
    bearishScore,
    signals,
    reason: names.length > 0 ? `segnali: ${[...new Set(names)].join(', ')}` : 'segnale nel testo',
    origin: 'deterministic',
  };
}

export interface AiNewsVerdict {
  label: NewsSentimentLabel;
  strength: 1 | 2 | 3;
  /** 0-1: sotto 0,55 l'etichetta deterministica resta. */
  confidence: number;
  reason?: string;
}

/** Soglia sotto la quale l'AI non corregge il livello deterministico. */
export const NEWS_AI_MIN_CONFIDENCE = 0.55;

/**
 * Unisce i due livelli. L'AI può cambiare etichetta e forza, mai lo stato di
 * conferma (che non le viene chiesto). Con confidenza bassa o risposta
 * incompleta vince il deterministico: meglio un'etichetta spiegabile che una
 * correzione incerta.
 */
export function resolveNewsSentiment(
  deterministic: NewsSentimentVerdict,
  ai: AiNewsVerdict | null | undefined
): NewsSentimentVerdict {
  if (!ai) return deterministic;
  if (ai.label !== 'bullish' && ai.label !== 'bearish' && ai.label !== 'neutral') return deterministic;
  if (!Number.isFinite(ai.confidence) || ai.confidence < NEWS_AI_MIN_CONFIDENCE) return deterministic;
  const strength: 1 | 2 | 3 = ai.strength === 3 ? 3 : ai.strength === 2 ? 2 : 1;
  return {
    label: ai.label,
    strength,
    bullishScore: deterministic.bullishScore,
    bearishScore: deterministic.bearishScore,
    signals: deterministic.signals,
    reason:
      typeof ai.reason === 'string' && ai.reason.trim().length > 0
        ? ai.reason.trim().slice(0, 160)
        : deterministic.reason,
    origin: 'ai',
  };
}

export interface NewsImpactInput {
  label: NewsSentimentLabel;
  strength: 1 | 2 | 3;
  ageMs: number;
  confirmation: NewsConfirmationState;
}

/**
 * Valore 0-15 di una notizia, nella stessa scala del bonus del catalizzatore.
 * Una notizia vecchia vale zero; un'indiscrezione non arriva mai al massimo.
 */
export function newsImpactScore(input: NewsImpactInput): number {
  const band: NewsFreshnessBand = newsFreshnessBand(input.ageMs);
  if (band === 'stale') return 0;
  if (input.label === 'neutral') return 0;
  const base = input.strength === 3 ? 12 : input.strength === 2 ? 8 : 4;
  const freshnessBonus = band === 'flash' ? 3 : band === 'fresh' ? 2 : band === 'today' ? 1 : 0;
  const confirmationBonus =
    input.confirmation === 'confirmed' ? 2 : input.confirmation === 'rumor' ? -4 : 0;
  return Math.max(0, Math.min(15, base + freshnessBonus + confirmationBonus));
}

/** Regola da mettere nel prompt dell'AI: dice cosa può e cosa non può fare. */
export const NEWS_SENTIMENT_AI_RULE =
  'Classifica ogni notizia come bullish, bearish o neutral guardando solo il testo fornito. ' +
  'Non inventare fatti, non dedurre notizie assenti e non giudicare la conferma: quella dipende dalle fonti e la decide il server. ' +
  'Se il testo non basta, rispondi neutral con confidenza bassa.';
