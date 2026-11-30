/**
 * Versioni dei prompt derivate dal testo (2026-11-30).
 *
 * Requisito: la calibrazione non deve dipendere da un incremento manuale. Se
 * cambia il testo delle istruzioni cambia la versione; se non cambia, la
 * versione resta. Niente hash del prompt renderizzato: i dati di una singola
 * richiesta (prezzi, punteggi, notizie) non entrano nella versione.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  AI_PROMPT_HASH_LENGTH,
  hashPromptText,
  isPromptVersionOf,
  promptVersionFor,
} from '../../server/aiPromptVersion';
import {
  AI_CATALYST_PROMPT_TEXT,
  AI_CATALYST_PROMPT_VERSION,
  AI_DESK_POSTMORTEM_PROMPT_TEXT,
  AI_DESK_POSTMORTEM_PROMPT_VERSION,
  AI_SPECIALIZE_PROMPT_TEXT,
  AI_SPECIALIZE_PROMPT_VERSION,
} from '../../server/aiPromptTexts';
import {
  AI_SHADOW_SCAN_PROMPT_VERSION,
  buildScanPromptSignature,
} from '../../server/aiScanEvaluation';
import { AI_DESK_CONTRACT_VERSION } from '../../knowledge/aiDeskContract';

const HASH_RE = /^[0-9a-f]{12}$/;

describe('versioni prompt derivate dall\'hash', () => {
  it('hash deterministico, esadecimale e lungo 12', () => {
    const a = hashPromptText('Sei un analista rigoroso.');
    const b = hashPromptText('Sei un analista rigoroso.');
    assert.equal(a, b);
    assert.match(a, HASH_RE);
    assert.equal(a.length, AI_PROMPT_HASH_LENGTH);
  });

  it('un solo carattere diverso cambia la versione', () => {
    const base = 'REGOLE: non inventare numeri.';
    const changed = 'REGOLE: non inventare numeri!';
    assert.notEqual(promptVersionFor('ai-x', base), promptVersionFor('ai-x', changed));
  });

  it('il nome base perde il vecchio suffisso manuale', () => {
    assert.match(promptVersionFor('ai-catalyst@3', 'testo'), /^ai-catalyst@[0-9a-f]{12}$/);
  });

  it('le quattro versioni corrispondono al testo che gli handler usano', () => {
    assert.equal(AI_CATALYST_PROMPT_VERSION, promptVersionFor('ai-catalyst', AI_CATALYST_PROMPT_TEXT));
    assert.equal(
      AI_SPECIALIZE_PROMPT_VERSION,
      promptVersionFor('ai-specialize', AI_SPECIALIZE_PROMPT_TEXT)
    );
    assert.equal(
      AI_DESK_POSTMORTEM_PROMPT_VERSION,
      promptVersionFor('ai-desk-postmortem', AI_DESK_POSTMORTEM_PROMPT_TEXT)
    );
    assert.equal(
      AI_SHADOW_SCAN_PROMPT_VERSION,
      promptVersionFor('ai-scan', buildScanPromptSignature())
    );
    assert.ok(isPromptVersionOf(AI_CATALYST_PROMPT_VERSION, 'ai-catalyst', AI_CATALYST_PROMPT_TEXT));
  });

  it('nessuna versione e\' piu\' la costante manuale', () => {
    for (const version of [
      AI_CATALYST_PROMPT_VERSION,
      AI_SPECIALIZE_PROMPT_VERSION,
      AI_DESK_POSTMORTEM_PROMPT_VERSION,
      AI_SHADOW_SCAN_PROMPT_VERSION,
    ]) {
      assert.match(version, /^[a-z-]+@[0-9a-f]{12}$/);
    }
    assert.notEqual(AI_CATALYST_PROMPT_VERSION, 'ai-catalyst@3');
    assert.notEqual(AI_SPECIALIZE_PROMPT_VERSION, 'ai-specialize@1');
    assert.notEqual(AI_DESK_POSTMORTEM_PROMPT_VERSION, 'ai-desk-postmortem@1');
    assert.notEqual(AI_SHADOW_SCAN_PROMPT_VERSION, 'ai-scan@1');
  });

  it('il contratto del fascicolo entra nella versione del desk', () => {
    assert.ok(AI_DESK_POSTMORTEM_PROMPT_TEXT.includes(AI_DESK_CONTRACT_VERSION));
    const withoutContract = promptVersionFor(
      'ai-desk-postmortem',
      AI_DESK_POSTMORTEM_PROMPT_TEXT.replace(AI_DESK_CONTRACT_VERSION, '')
    );
    assert.notEqual(AI_DESK_POSTMORTEM_PROMPT_VERSION, withoutContract);
  });
});
