import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildAiEvidencePack, type AiEvidencePack } from '../../knowledge/aiEvidencePack';
import { validateAiReplyCitations } from '../../knowledge/aiCitationValidator';
import {
  analyzeDeskEvidencePack,
  auditDeskPostMortemCitations,
  buildDeterministicDeskPostMortem,
  deskPostMortemProse,
  DESK_CITATION_SKIP_REASON,
} from '../../server/aiDesk';
import type { TradeJournalEntry } from '../../types/radar';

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

  it('tratta date, identificatori e timeframe come non-numeri', () => {
    const pack = packWith();
    const report = validateAiReplyCitations(
      'Il report del 2026-12-01 con IC95, V2 e 5m di barre non cita altri numeri.',
      pack
    );
    assert.equal(report.ok, true);
    assert.deepEqual(report.citedNumbers, []);
  });

  it('un importo con unita resta un numero da ancorare', () => {
    const pack = packWith();
    const report = validateAiReplyCitations('Rischio fisso di 50EUR a trade.', pack);
    assert.equal(report.ok, false);
    assert.ok(report.violations.some((violation) => violation.kind === 'unsupported-number'));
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

describe('aiCitationValidator — percorso del post-mortem', () => {
  const response = {
    executiveSummary: 'Il R netto medio e shadowV2.meanRNet = 0.11 su 70 risolti.',
    strengths: ['Il win rate e shadowV2.winRatePct = 54,3%'],
    failurePatterns: [],
    tacticalAdvice: 'Nessuna azione: campione da allargare.',
    claims: [{ statement: 'Profit factor 1.24', evidenceRefs: ['shadowV2.profitFactor'] }],
    dataGaps: [],
  };

  it('assembla solo la prosa, non i campi strutturati', () => {
    const prose = deskPostMortemProse(response);
    assert.ok(prose.includes('shadowV2.meanRNet = 0.11'));
    assert.ok(prose.includes('Profit factor 1.24'));
    assert.equal(prose.includes('evidenceRefs'), false);
  });

  it('accetta una prosa ancorata al fascicolo', () => {
    const pack = packWith();
    const audit = auditDeskPostMortemCitations(pack, response);
    assert.equal(audit.ok, true);
    assert.ok(audit.checkedChars > 0);
    assert.equal(audit.violationsTotal, 0);
  });

  it('segnala chiavi e numeri non ancorati nella prosa', () => {
    const pack = packWith();
    const audit = auditDeskPostMortemCitations(pack, {
      executiveSummary: 'Il desk ha shadowV2.meanRNetCi95 = 0.42 e un edge solido.',
      strengths: [],
      failurePatterns: ['Drawdown 99R'],
      tacticalAdvice: '',
    });
    assert.equal(audit.ok, false);
    assert.ok(audit.violationsTotal >= 2);
    const kinds = audit.violations.map((violation) => violation.kind);
    assert.ok(kinds.includes('unknown-key'));
    assert.ok(kinds.includes('unsupported-number'));
  });

  it('arriva nella risposta del post-mortem, non solo nel log', () => {
    const pack = packWith();
    const result = analyzeDeskEvidencePack({
      pack,
      predicateIds: [],
      response: { executiveSummary: 'R medio shadowV2.meanRNet = 0.99 su 70 risolti.' },
    });
    assert.equal(result.citationAudit.ok, false);
    assert.ok(
      result.citationAudit.violations.some((violation) => violation.kind === 'unsupported-number')
    );
  });
});

describe('aiCitationValidator — riepilogo deterministico del server', () => {
  function closedTrade(partial: Partial<TradeJournalEntry>): TradeJournalEntry {
    return {
      id: 't',
      timestamp: '2026-11-25T09:00:00.000Z',
      date: '2026-11-25',
      session: 'EU',
      market: 'EU',
      ticker: 'ENI.MI',
      direction: 'LONG',
      strategy: 'ORB',
      entryPrice: 100,
      exitPrice: 101,
      stopLoss: 99,
      target1: 102,
      pnlEur: 0,
      rMultiple: 0,
      outcome: 'WIN',
      notes: '',
      isPaper: false,
      ...partial,
    } as TradeJournalEntry;
  }

  it('il riepilogo deterministico passa il validatore contro il pack', () => {
    const pack = buildAiEvidencePack({
      generatedAtMs: T0,
      journal: {
        trades: [
          closedTrade({ id: 'a', outcome: 'WIN', rMultiple: 2, pnlEur: 100 }),
          closedTrade({ id: 'b', outcome: 'LOSS', rMultiple: -1, pnlEur: -50 }),
          closedTrade({ id: 'c', outcome: 'WIN', rMultiple: 1.5, pnlEur: 75 }),
          closedTrade({ id: 'd', outcome: 'BREAKEVEN', rMultiple: 0, pnlEur: 0 }),
          closedTrade({ id: 'e', outcome: 'EXPIRED', rMultiple: 0, pnlEur: 0 }),
        ],
      },
    });
    const journal = pack.sections.journal;
    assert.ok(journal, 'il pack ha la sezione journal');

    const report = buildDeterministicDeskPostMortem({
      market: 'EU',
      journal,
      totals: {
        total: journal.n,
        wins: journal.wins,
        losses: journal.losses,
        breakevens: journal.breakevens,
        expired: journal.expired,
        winRatePct: journal.winRatePct ?? 0,
        netPnlEur: journal.netPnlEur ?? 0,
        avgR: journal.avgR ?? 0,
      },
    });

    assert.equal('llmUnavailable' in report, false);
    assert.ok(report.summary.includes(`${journal.n} trade chiusi analizzati`));
    const audit = validateAiReplyCitations(deskPostMortemProse(report), pack);
    assert.equal(
      audit.ok,
      true,
      `citazioni non ancorate: ${JSON.stringify(audit.violations)}`
    );
    assert.equal(audit.violations.length, 0);
  });
});

describe('aiCitationValidator — riepilogo deterministico senza journal', () => {
  function totals() {
    return {
      total: 12,
      wins: 6,
      losses: 4,
      breakevens: 1,
      expired: 1,
      winRatePct: 60,
      netPnlEur: 123.4,
      avgR: 0.35,
    };
  }

  it('non accende l avviso su una risposta del server, anche senza journal nel pack', () => {
    // Pack senza sezione journal: i totali del riepilogo non sono voci del
    // fascicolo. E' esattamente il caso che accendeva l'avviso per sbaglio.
    const pack = buildAiEvidencePack({ generatedAtMs: T0 });
    assert.equal(pack.sections.journal, null);
    const report = buildDeterministicDeskPostMortem({
      market: 'EU',
      journal: null,
      totals: totals(),
    });
    const prose = deskPostMortemProse(report);

    // Il testo cita numeri che il pack non contiene: il validatore, da solo,
    // li segnalerebbe.
    const raw = validateAiReplyCitations(prose, pack);
    assert.equal(raw.ok, false);

    // Ma la risposta e' del server: l'audit la salta, e lo dichiara. A dirlo e'
    // la provenienza passata dal chiamante, non il campo della risposta.
    const audit = auditDeskPostMortemCitations(pack, report, 'server');
    assert.equal(audit.ok, true);
    assert.equal(audit.skipped, true);
    assert.equal(audit.reason, DESK_CITATION_SKIP_REASON);
    assert.equal(audit.violationsTotal, 0);
  });

  it('una risposta del modello resta verificata, non saltata', () => {
    const pack = buildAiEvidencePack({ generatedAtMs: T0 });
    const audit = auditDeskPostMortemCitations(pack, {
      executiveSummary: 'R medio 0.35R sui trade chiusi.',
    });
    assert.equal(audit.skipped, false);
    assert.equal(audit.ok, false);
  });

  it('un modello non puo evitare il controllo dichiarandosi risposta del server', () => {
    // `llmUnavailable` e' solo un campo della risposta: il modello puo'
    // scriverlo, e prima di questa modifica bastava a spegnere l'audit.
    const pack = buildAiEvidencePack({ generatedAtMs: T0 });
    const audit = auditDeskPostMortemCitations(pack, {
      executiveSummary: 'R medio 0.35R sui trade chiusi, edge confermato.',
      llmUnavailable: true,
    });
    assert.equal(audit.skipped, false);
    assert.equal(audit.ok, false);
    assert.ok(audit.violationsTotal > 0);
  });

  it('il riepilogo deterministico non porta un campo che spenga l audit', () => {
    // Lo skip non e' un campo della risposta: e' la provenienza passata dal
    // chiamante, quindi il riepilogo non ha nulla da dichiarare.
    const pack = buildAiEvidencePack({ generatedAtMs: T0 });
    const report = buildDeterministicDeskPostMortem({
      market: 'EU',
      journal: null,
      totals: totals(),
    });
    assert.equal('llmUnavailable' in report, false);

    const audit = auditDeskPostMortemCitations(pack, report, 'server');
    assert.equal(audit.skipped, true);
    assert.equal(audit.ok, true);
    assert.equal(audit.violationsTotal, 0);

    // Gli stessi numeri, attribuiti al modello, restano fuori fascicolo.
    const asModel = auditDeskPostMortemCitations(pack, report);
    assert.equal(asModel.skipped, false);
    assert.equal(asModel.ok, false);

    // Il percorso completo (analyzeDeskEvidencePack) inoltra la provenienza.
    const result = analyzeDeskEvidencePack({
      pack,
      predicateIds: [],
      response: report,
      responseOrigin: 'server',
    });
    assert.equal(result.citationAudit.skipped, true);
    assert.equal(result.citationAudit.ok, true);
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

describe('aiCitationValidator — risposte realistiche', () => {
  function realisticPack(): AiEvidencePack {
    return buildAiEvidencePack({
      generatedAtMs: T0,
      shadowV2: shadowV2Payload(70),
      journal: {
        trades: [
          closedTrade({ id: 'r1', outcome: 'WIN', rMultiple: 2, pnlEur: 100 }),
          closedTrade({ id: 'r2', outcome: 'LOSS', rMultiple: -1, pnlEur: -50 }),
          closedTrade({ id: 'r3', outcome: 'WIN', rMultiple: 1.5, pnlEur: 75 }),
          closedTrade({ id: 'r4', outcome: 'BREAKEVEN', rMultiple: 0, pnlEur: 0 }),
          closedTrade({ id: 'r5', outcome: 'EXPIRED', rMultiple: 0, pnlEur: 0 }),
        ],
      },
    });
  }

  function closedTrade(partial: Partial<TradeJournalEntry>): TradeJournalEntry {
    return {
      id: 't',
      timestamp: '2026-11-25T09:00:00.000Z',
      date: '2026-11-25',
      session: 'EU',
      market: 'EU',
      ticker: 'ENI.MI',
      direction: 'LONG',
      strategy: 'ORB',
      entryPrice: 100,
      exitPrice: 101,
      stopLoss: 99,
      target1: 102,
      pnlEur: 0,
      rMultiple: 0,
      outcome: 'WIN',
      notes: '',
      isPaper: false,
      ...partial,
    } as TradeJournalEntry;
  }

  it('non segnala arrotondamenti e percentuali legittime', () => {
    const pack = realisticPack();
    const journal = pack.sections.journal;
    assert.ok(journal, 'il pack ha la sezione journal');
    // Prosa come la scriverebbe il modello: percentuali, virgole decimali,
    // arrotondamenti a una cifra e percentuali intere arrotondate dal valore.
    const replies: readonly (readonly [string, string])[] = [
      [
        'intervallo',
        "Il R netto medio e 0,11R (shadowV2.meanRNet) su 70 risolti, con IC95 da -0,05 a 0,27: l'intervallo include lo zero, quindi nessuna evidenza di edge.",
      ],
      [
        'win rate arrotondato',
        "Win rate 54,3% (shadowV2.winRatePct) e profit factor 1,24: il campione e sufficiente, ma l'IC95 resta largo.",
      ],
      [
        'diario',
        `Diario: ${journal.n} trade chiusi, ${journal.wins} win, ${journal.losses} loss, ${journal.breakevens} BE e ${journal.expired} scaduto, P&L netto ${journal.netPnlEur} €, R medio ${journal.avgR}R e win rate ${Math.round(journal.winRateAllPct ?? 0)}%.`,
      ],
      [
        'rischio',
        'Drawdown massimo -5,5R (shadowV2.maxDrawdownR), DSR 0,31 e p-value 0,42 su 35 cluster: nessuna conclusione stabile.',
      ],
      [
        'conteggi',
        'Su 80 segnali registrati 70 sono risolti (shadowV2.nResolved): 38 win e 32 loss, win rate 54,29%.',
      ],
    ];
    for (const [label, reply] of replies) {
      const report = validateAiReplyCitations(reply, pack);
      assert.equal(
        report.ok,
        true,
        `${label}: citazioni non ancorate ${JSON.stringify(report.violations)}`
      );
      assert.equal(report.citedNumbers.length > 0, true, `${label}: nessun numero citato`);
    }
  });
});
