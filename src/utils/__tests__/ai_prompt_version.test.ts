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
  AI_DESK_ADDENDUM_SIGNATURE,
  AI_DESK_POSTMORTEM_PROMPT_TEXT,
  AI_DESK_POSTMORTEM_PROMPT_VERSION,
  AI_SPECIALIZE_PROMPT_TEXT,
  AI_SPECIALIZE_PROMPT_VERSION,
  buildDeskPersona,
} from '../../server/aiPromptTexts';
import { NEWS_INTEGRITY_PROMPT_RULE } from '../newsIntegrity';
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

  it('testo renderizzato fissato: qualsiasi modifica cambia la versione', () => {
    // Se questo test fallisce, il testo delle istruzioni e' cambiato: e' voluto
    // che la versione cambi. Aggiornare i valori qui sotto e verificare che la
    // calibrazione debba davvero separare le nuove righe dalle vecchie.
    assert.equal(AI_CATALYST_PROMPT_VERSION, 'ai-catalyst@c231c05b846b');
    assert.equal(AI_SPECIALIZE_PROMPT_VERSION, 'ai-specialize@ab3deb929b9b');
    assert.equal(AI_DESK_POSTMORTEM_PROMPT_VERSION, 'ai-desk-postmortem@cdd485604198');
    // Il vincolo sull'IC95 V2 fa parte del testo: senza, il desk tornerebbe a
    // leggere solo il p-value.
    assert.ok(
      AI_DESK_POSTMORTEM_PROMPT_TEXT.includes("non c'e' evidenza di edge") &&
        AI_DESK_POSTMORTEM_PROMPT_TEXT.includes('shadowV2.meanRNetCi95Low')
    );
    assert.equal(AI_SHADOW_SCAN_PROMPT_VERSION, 'ai-scan@33dd1f627d18');
    // Il vincolo sulle citazioni: chiavi esistenti e numeri dal fascicolo.
    assert.ok(AI_DESK_POSTMORTEM_PROMPT_TEXT.includes('VINCOLO SULLE CITAZIONI'));
    assert.ok(
      AI_DESK_POSTMORTEM_PROMPT_TEXT.includes("una chiave con un altro nome o inventata non e' citabile")
    );
    assert.ok(AI_DESK_POSTMORTEM_PROMPT_TEXT.includes('Ogni numero che scrivi deve venire dal fascicolo'));
  });

  it('la regola sulle citazioni entra nella firma della versione', () => {
    const rule = 'VINCOLO SULLE CITAZIONI (obbligatorio):';
    assert.ok(AI_DESK_POSTMORTEM_PROMPT_TEXT.includes(rule));
    const withoutRule = AI_DESK_POSTMORTEM_PROMPT_TEXT.replace(rule, '');
    assert.notEqual(
      AI_DESK_POSTMORTEM_PROMPT_VERSION,
      promptVersionFor('ai-desk-postmortem', withoutRule)
    );
  });

  it('la regola di integrità delle notizie entra nella firma del catalizzatore', () => {
    assert.ok(AI_CATALYST_PROMPT_TEXT.includes(NEWS_INTEGRITY_PROMPT_RULE));
    const withoutRule = AI_CATALYST_PROMPT_TEXT.replace(NEWS_INTEGRITY_PROMPT_RULE, '');
    assert.notEqual(
      AI_CATALYST_PROMPT_VERSION,
      promptVersionFor('ai-catalyst', withoutRule)
    );
  });

  it('la persona del desk entra nella firma, e non dipende dal mercato', () => {
    assert.ok(AI_DESK_POSTMORTEM_PROMPT_TEXT.includes(buildDeskPersona('EU')));
    assert.ok(AI_DESK_POSTMORTEM_PROMPT_TEXT.includes('Head of Quantitative Trading'));
    assert.notEqual(buildDeskPersona('EU'), buildDeskPersona('US'));
    // La firma usa il sentinella 'EU': la variante US non ci deve essere.
    assert.equal(AI_DESK_POSTMORTEM_PROMPT_TEXT.includes(buildDeskPersona('US')), false);
    const withoutPersona = AI_DESK_POSTMORTEM_PROMPT_TEXT.replace(buildDeskPersona('EU'), '');
    assert.notEqual(
      AI_DESK_POSTMORTEM_PROMPT_VERSION,
      promptVersionFor('ai-desk-postmortem', withoutPersona)
    );
  });

  it('il contratto del fascicolo entra nella versione del desk', () => {
    // `AI_DESK_CONTRACT_VERSION` resta manuale (parser e validatore non stanno
    // nel testo), ma entra nell'hash: un bump esplicito separa i gruppi di
    // calibrazione invece di mescolarli in silenzio.
    assert.ok(AI_DESK_POSTMORTEM_PROMPT_TEXT.includes(AI_DESK_CONTRACT_VERSION));
    const withoutContract = promptVersionFor(
      'ai-desk-postmortem',
      AI_DESK_POSTMORTEM_PROMPT_TEXT.replace(AI_DESK_CONTRACT_VERSION, '')
    );
    assert.notEqual(AI_DESK_POSTMORTEM_PROMPT_VERSION, withoutContract);
  });

  it('il testo dell addendum del fascicolo entra in entrambe le firme', () => {
    // Il difetto che questo test chiude: l'addendum veniva accodato al prompt
    // dall'handler, quindi modificarlo cambiava le istruzioni senza cambiare la
    // versione. Ora lo scheletro statico e' dentro la firma di desk e
    // specializzazione.
    assert.ok(AI_DESK_ADDENDUM_SIGNATURE.includes('FASCICOLO PROBATORIO'));
    assert.ok(AI_DESK_ADDENDUM_SIGNATURE.includes('REGOLE VINCOLANTI'));
    assert.ok(AI_DESK_ADDENDUM_SIGNATURE.includes('predicateId ammessi'));
    for (const [base, text, version] of [
      ['ai-specialize', AI_SPECIALIZE_PROMPT_TEXT, AI_SPECIALIZE_PROMPT_VERSION],
      ['ai-desk-postmortem', AI_DESK_POSTMORTEM_PROMPT_TEXT, AI_DESK_POSTMORTEM_PROMPT_VERSION],
    ] as const) {
      assert.ok(text.includes(AI_DESK_ADDENDUM_SIGNATURE), `${base}: addendum assente`);
      const withoutAddendum = promptVersionFor(
        base,
        text.replace(AI_DESK_ADDENDUM_SIGNATURE, '')
      );
      assert.notEqual(version, withoutAddendum, `${base}: una modifica all addendum non cambia la versione`);
    }
  });
});
