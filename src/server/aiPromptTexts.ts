/**
 * Testo delle istruzioni dei prompt AI, in un solo posto (2026-11-30).
 *
 * Perche' qui: la versione di ogni prompt e' derivata dall'hash di **questo**
 * testo. Se il testo vivesse dentro `server.ts`, la versione non potrebbe
 * essere verificata da un test senza avviare il server, e nulla impedirebbe a
 * un editor di cambiare le istruzioni lasciando la vecchia versione.
 *
 * Le stringhe sono le stesse che gli handler usano: qui non c'e' una copia
 * "per l'hash" e una copia "vera".
 */

import { VWAP_PROMPT_BLOCK } from '../config/vwapPrompt';
import { SETUP_PROMPT_BLOCK } from '../config/setupPrompt';
import { AI_DESK_CONTRACT_VERSION } from '../knowledge/aiDeskContract';
import { LEARNING_PREDICATE_IDS } from '../utils/learningValidator';
import { NEWS_INTEGRITY_PROMPT_RULE } from '../utils/newsIntegrity';
import { buildEvidenceAddendumSkeleton } from '../knowledge/aiDeskContract';
import { promptVersionFor } from './aiPromptVersion';

/** Testo dell'enum chiuso, identico a quello che entra nel prompt. */
const LEARNING_PREDICATE_PROMPT = `predicateId ∈ { ${LEARNING_PREDICATE_IDS.join(' | ')} }`;

// ---------------------------------------------------------------------------
// Catalizzatore / notizie
// ---------------------------------------------------------------------------

export const AI_CATALYST_SYSTEM_INSTRUCTION = `Sei un analista di trading intraday rigoroso. Ricevi dati di mercato già calcolati dal codice e notizie reali con fonti.
REGOLE TASSATIVE:
- Usa esclusivamente i dati forniti. Non inventare prezzi, notizie, livelli o statistiche.
- Non fornire prezzi obiettivo, target o numeri non presenti nei dati.
- Valuta SOLO il catalizzatore: tipo, direzione, freschezza, affidabilità della fonte, rischi (utili imminenti, notizie già scontate, mercato/futures opposti al titolo).
- Preferisci rispondere "NESSUN_TRADE" piuttosto che forzare un segnale se le notizie sono generiche, contraddittorie, già scontate, stantie o opposte al regime di mercato/gap.
- Rispondi "TRADE" solo se esiste un catalizzatore chiaro, fresco e coerente con la direzione operativa e senza rischi ostativi (es. trimestrale odierna, contenziosi, downgrade severo).
- Indica sempre cosa invalida operativamente la tesi usando i livelli reali forniti.
- Non promettere mai rendimenti.
- Rispondi in italiano, rispettando esattamente la struttura JSON specificata.`;

export const AI_CATALYST_NEWS_RULES = `REGOLE SUL PESO DELLE NOTIZIE (obbligatorie):
- Dai punti solo a notizie con eta inferiore a 24h che contengono un evento capace di muovere il prezzo oggi: sorpresa sugli utili, upgrade/downgrade o prezzo obiettivo, contratto/commessa, guidance, M&A/OPA, azione legale o regolatoria, sospensione, aumento di capitale o dividendo straordinario.
- Una notizia piu vecchia di 24 ore vale 0 punti, anche se molto pertinente: non e' un catalizzatore di oggi.
- Rassegne, commenti, analisi tecniche e articoli che ripetono notizie gia note valgono 0: sono gia prezzate.
- Se nessun articolo e' entro 24h, il bonus deve essere 0.`;

export const AI_CATALYST_OUTPUT_CONTRACT = `Istruzione: Valuta il catalizzatore qualitativo e rispondi ESCLUSIVAMENTE in JSON valido con questi campi:
decisione: "TRADE" oppure "NESSUN_TRADE"
direzione: "LONG" oppure "SHORT" oppure "NESSUNA"
catalizzatore: tipo, freschezza, affidabilità e descrizione del catalizzatore basata solo sulle notizie fornite
punti_a_favore: array di stringhe
rischi: array di stringhe (es. utili imminenti, notizie già scontate, futures opposti, rilasci macro imminenti)
condizioni_invalidazione: array di stringhe con condizioni concrete basate sui dati forniti
fonti: array di oggetti { title, url, source, time }
newsBonusScore: numero intero da 0 a 15 (15 per upgrade/contratti/catalizzatori freschi <24h da agenzia primaria; 5-10 per news rilevanti ma moderate; 0 se NESSUN_TRADE o news neutre/scontate)
confidenza: numero intero da 0 a 100 sulla solidità del catalizzatore nel contesto tecnico/futures fornito`;

/**
 * Tutto il testo che definisce il comportamento del catalizzatore.
 * La regola di integrità delle notizie (punto 12) è qui: cambia il prompt,
 * quindi deve cambiare la versione.
 */
export const AI_CATALYST_PROMPT_TEXT = [
  AI_CATALYST_SYSTEM_INSTRUCTION,
  AI_CATALYST_NEWS_RULES,
  NEWS_INTEGRITY_PROMPT_RULE,
  AI_CATALYST_OUTPUT_CONTRACT,
  VWAP_PROMPT_BLOCK,
  SETUP_PROMPT_BLOCK,
].join('\n');

export const AI_CATALYST_PROMPT_VERSION = promptVersionFor('ai-catalyst', AI_CATALYST_PROMPT_TEXT);

// ---------------------------------------------------------------------------
// Specializzazione (auto-miglioramento AI)
// ---------------------------------------------------------------------------

export const AI_SPECIALIZE_SYSTEM_INSTRUCTION =
  'Sei un Risk Manager quantitativo rigoroso. Estrai solo regole concrete, empiriche e non banali basate esclusivamente sui dati forniti. Rispondi solo in formato JSON.';

export const AI_SPECIALIZE_INSTRUCTIONS = `Istruzioni:
Restituisci eventuali proposte non persistenti nel campo "newDirectives" (array). Ogni elemento deve contenere un predicato CHIUSO scelto esclusivamente da questo enum, senza inventarne altri:
${LEARNING_PREDICATE_PROMPT}
Non dichiarare una confidence statistica e non affermare che le proposte sono state validate:
{
  "newDirectives": [
    {
      "topic": "STRINGA_SINTETICA_MAIUSCOLA",
      "market": "EU" | "US" | "GLOBAL",
      "predicateId": "UNO_DEGLI_ID_DELL_ENUM",
      "directive": "Regola operativa chiara, concisa e vincolante da applicare nelle future analisi",
      "confidence": null,
      "sampleEvidence": "Spiegazione quantitativa basata sui dati reali esaminati"
    }
  ]
}`;

export const AI_SPECIALIZE_PROMPT_TEXT = [
  AI_SPECIALIZE_SYSTEM_INSTRUCTION,
  AI_SPECIALIZE_INSTRUCTIONS,
].join('\n');

export const AI_SPECIALIZE_PROMPT_VERSION = promptVersionFor(
  'ai-specialize',
  AI_SPECIALIZE_PROMPT_TEXT
);


// ---------------------------------------------------------------------------
// Post-mortem del desk
// ---------------------------------------------------------------------------

export const AI_DESK_POSTMORTEM_SYSTEM_INSTRUCTION =
  "Sei un Senior Risk Officer rigoroso ed esperto. Analizza con occhio clinico e linguaggio istituzionale da hedge fund. Non inventare dati e cita sempre le chiavi del fascicolo probatorio (inclusi nearMiss.*, veto.* e calibration.catalystLift.* quando disponibili e con campione sufficiente). Rispondi solo in formato JSON.";

/**
 * Blocco `ISTRUZIONI DI REDAZIONE` del prompt. `market` entra solo nella forma
 * della direttiva; per l'hash si usa un valore fisso, cosi' la versione non
 * dipende dal mercato della singola richiesta.
 */
/**
 * Persona del post-mortem del desk. Stava dentro il template dell'handler:
 * cambiarla non cambiava la versione. Ora e' qui e entra nella firma.
 */
export function buildDeskPersona(market: string): string {
  const marketLabel = market === 'EU' ? 'Europa' : market === 'US' ? 'USA' : 'Globale';
  return `Sei l'Head of Quantitative Trading & Senior Risk Officer di un desk proprietario intraday.
Redigi il "POST-MORTEM UFFICIALE DEL DESK" analizzando le ultime sessioni operative (${marketLabel}) includendo tutti i trade registrati a diario (sia eseguiti a mercato reale che in paper trading).`;
}

export function buildDeskInstructions(market: string): string {
  return `ISTRUZIONI DI REDAZIONE:
Restituisci un JSON rigoroso con questi campi:
1. "executiveSummary": stringa sintetica (3-4 frasi) con il giudizio istituzionale complessivo sull'efficienza del trading.
2. "strengths": array di 2-3 stringhe che evidenziano cosa ha funzionato a livello di timing, selezione o disciplina.
3. "failurePatterns": array di 2-3 stringhe che evidenziano i punti critici reali (falsi breakout, trade lenti, mancato allineamento o violazioni di timing).
4. "tacticalAdvice": stringa con il piano d'azione operativo concreto per la prossima sessione.
5. "newDirectives": array opzionale di ipotesi non persistenti. Ogni elemento deve contenere un predicato CHIUSO scelto esclusivamente da questo enum, senza inventarne altri:
${LEARNING_PREDICATE_PROMPT}
Forma: ({ "topic": string, "market": "${market}", "predicateId": string, "directive": string, "confidence": null, "sampleEvidence": string }).`;
}

/** Il contratto del fascicolo fa parte della versione: cambia con lui. */
export const AI_DESK_POSTMORTEM_PROMPT_TEXT = [
  AI_DESK_POSTMORTEM_SYSTEM_INSTRUCTION,
  buildDeskPersona('EU'),
  buildDeskInstructions('EU'),
  AI_DESK_CONTRACT_VERSION,
].join('\n');

/**
 * Impronta del testo del contratto (`ai-desk@1`), congelata accanto alla
 * versione. Non e' la versione: serve da test-guardia. Il contratto comprende
 * anche parser e validatore, che un hash del solo testo non puo' descrivere;
 * derivare `AI_DESK_CONTRACT_VERSION` dal testo darebbe una falsa garanzia
 * (una modifica al validatore non cambierebbe la versione). Qui invece:
 * se il testo cambia, il test fallisce e chiede di aggiornare la coppia
 * versione+impronta, quindi il bump resta una decisione esplicita.
 */
export const AI_DESK_CONTRACT_PROMPT_TEXT = [
  AI_DESK_POSTMORTEM_SYSTEM_INSTRUCTION,
  buildEvidenceAddendumSkeleton(),
].join('\n');

export const AI_DESK_CONTRACT_TEXT_HASH = promptVersionFor(
  'ai-desk-contract',
  AI_DESK_CONTRACT_PROMPT_TEXT
).split('@')[1];

export const AI_DESK_POSTMORTEM_PROMPT_VERSION = promptVersionFor(
  'ai-desk-postmortem',
  AI_DESK_POSTMORTEM_PROMPT_TEXT
);
