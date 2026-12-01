import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildAiEvidencePack, type AiEvidencePack } from '../../knowledge/aiEvidencePack';
import { validateAiReplyCitations } from '../../knowledge/aiCitationValidator';

const T0 = Date.UTC(2026, 10, 25, 12, 0, 0);

function shadowV2Payload(nResolved = 70) {
  return {
    nSignals: 80,
    nResolved,
    wins: 38,
    losses: 32,
    winRatePct: 54.29,
    meanRNet: 0.11,
    meanRNetCi95: [-0.05, 0.27],
    profitFactor: 1.24,
    maxDrawdownR: -5.5,
    dsr: 0.31,
    clusterBootstrapPValue: 0.42,
    nDayClusters: 35,
    limitations: [],
  };
}

function packWith(nResolved = 70): AiEvidencePack {
  return buildAiEvidencePack({ generatedAtMs: T0, shadowV2: shadowV2Payload(nResolved) });
}

describe('aiCitationValidator — chiavi', () => {
  it('accetta una chiave che esiste e il suo valore', () => {
    const pack = packWith();
    const report = validateAiReplyCitations(
      'Il R netto medio e shadowV2.meanRNet = 0.11, con IC95 da shadowV2.meanRNetCi95Low = -0.05 a shadowV2.meanRNetCi95High = 0.27.',
      pack
    );
    assert.equal(report.ok, true);
    assert.deepEqual([...report.citedKeys].sort(), [
      'shadowV2.meanRNet',
      'shadowV2.meanRNetCi95High',
      'shadowV2.meanRNetCi95Low',
    ]);
    assert.equal(report.violations.length, 0);
  });

  it('segnala una chiave inventata che ha il prefisso di una sezione', () => {
    const pack = packWith();
    const report = validateAiReplyCitations(
      'L intervallo e shadowV2.meanRNetCi95 = 0.3.',
      pack
    );
    assert.equal(report.ok, false);
    const kinds = report.violations.map((violation) => violation.kind);
    assert.ok(kinds.includes('unknown-key'));
    assert.ok(
      report.violations.some(
        (violation) => violation.kind === 'unknown-key' && violation.citation === 'shadowV2.meanRNetCi95'
      )
    );
  });

  it('ignora i token puntati che non sono chiavi di sezione', () => {
    const pack = packWith();
    const report = validateAiReplyCitations(
      'Vedi artifacts/audit/shadow-v2-dependence.json e github.com: non sono chiavi del fascicolo.',
      pack
    );
    assert.equal(report.ok, true);
    assert.deepEqual(report.citedKeys, []);
  });
});

describe('aiCitationValidator — numeri', () => {
  it('accetta un valore del fascicolo, anche arrotondato', () => {
    const pack = packWith();
    const report = validateAiReplyCitations(
      'Il win rate e shadowV2.winRatePct = 54,3% e il profit factor e shadowV2.profitFactor = 1.24.',
      pack
    );
    assert.equal(report.ok, true);
  });

  it('segnala un numero che non esiste in nessuna voce', () => {
    const pack = packWith();
    const report = validateAiReplyCitations(
      'Il profit factor e shadowV2.profitFactor = 3.77.',
      pack
    );
    assert.equal(report.ok, false);
    assert.ok(
      report.violations.some(
        (violation) => violation.kind === 'unsupported-number' && violation.citation === '3.77'
      )
    );
  });

  it('non lascia passare lo zero al posto di un valore negativo', () => {
    const pack = packWith();
    const report = validateAiReplyCitations(
      'Il R netto medio e circa shadowV2.meanRNet = 0.',
      pack
    );
    assert.equal(report.ok, false);
    assert.ok(report.violations.some((violation) => violation.kind === 'unsupported-number'));
  });

  it('tratta date, identificatori e quantita con unita come non-numeri', () => {
    const pack = packWith();
    const report = validateAiReplyCitations(
      'Il report del 2026-12-01 con IC95, V2, 5m di barre e 50EUR di rischio non cita altri numeri.',
      pack
    );
    assert.equal(report.ok, true);
    assert.deepEqual(report.citedNumbers, []);
  });

  it('accetta i numeri scritti nelle note del fascicolo', () => {
    const pack: AiEvidencePack = { ...packWith(), notes: [...packWith().notes, 'controllo: 4321 casi'] };
    const report = validateAiReplyCitations('Il controllo copre 4321 casi.', pack);
    assert.equal(report.ok, true);
  });

  it('non lancia su risposta vuota', () => {
    const pack = packWith();
    const report = validateAiReplyCitations('', pack);
    assert.equal(report.ok, true);
    assert.deepEqual(report.violations, []);
  });
});

describe('aiCitationValidator — campione insufficiente', () => {
  it('blocca una conclusione appoggiata a una voce sotto soglia', () => {
    const pack = packWith(12);
    const report = validateAiReplyCitations(
      'Il profit factor 1.24 (shadowV2.profitFactor) conferma l edge.',
      pack
    );
    assert.equal(report.ok, false);
    assert.ok(
      report.violations.some(
        (violation) =>
          violation.kind === 'insufficient-key-as-evidence' &&
          violation.citation === 'shadowV2.profitFactor'
      )
    );
  });

  it('accetta la stessa voce citata con la clausola di cautela', () => {
    const pack = packWith(12);
    const report = validateAiReplyCitations(
      'Profit factor 1.24 (shadowV2.profitFactor): campione insufficiente, nessuna evidenza di edge.',
      pack
    );
    assert.equal(report.ok, true);
  });

  it('non tocca una voce con campione sufficiente', () => {
    const pack = packWith(70);
    const report = validateAiReplyCitations(
      'Il profit factor 1.24 (shadowV2.profitFactor) conferma l edge.',
      pack
    );
    assert.equal(report.ok, true);
  });
});

