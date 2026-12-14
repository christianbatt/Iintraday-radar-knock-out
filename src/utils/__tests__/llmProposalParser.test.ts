/**
 * Fase 3.2 — direttive LLM -> proposte parametriche.
 * Test puri: nessun file, nessun server.
 */
import assert from 'node:assert/strict';
import {
  parseLLMDirectives,
  parseLLMDirectivesDetailed,
} from '../llmProposalParser';
import { DEFAULT_SYSTEM_PARAMETERS } from '../calculator';

const params = { ...DEFAULT_SYSTEM_PARAMETERS };
let counter = 0;
const idFactory = (key: string, value: number | boolean | string) => `p-${++counter}-${key}-${String(value)}`;
const parse = (directives: string[], confidences?: number[]) =>
  parseLLMDirectivesDetailed(directives, params, { idFactory, confidences });

// ---- 1. "riduci minScoreEU a 44": parametro, valore, categoria, gate.
const score = parse(['riduci minScoreEU a 44']);
assert.equal(score.rejected.length, 0, `scarti inattesi: ${JSON.stringify(score.rejected)}`);
assert.equal(score.proposals.length, 1);
const scoreProposal = score.proposals[0];
assert.equal(scoreProposal.parameterKey, 'minScoreEurope');
assert.equal(scoreProposal.proposedValue, 44);
assert.equal(scoreProposal.currentValue, params.minScoreEurope);
assert.equal(scoreProposal.category, 'SCORE_BELOW_MIN');
assert.equal(scoreProposal.gate, 'G11');
assert.equal(scoreProposal.source, 'llm');
assert.equal(scoreProposal.status, 'PROPOSED');
assert.equal(scoreProposal.confidence, 0.7, 'confidenza default 0.7');
assert.ok(scoreProposal.reason.includes('riduci minScoreEU a 44'), 'il motivo cita la direttiva');
assert.ok(typeof scoreProposal.createdAt === 'string' && scoreProposal.createdAt.length > 0);
assert.ok(scoreProposal.id.length > 0);

// ---- 2. "alza RVOL US a 1.3": mercato US, nessun gate adatto per RVOL.
const rvol = parse(['alza RVOL US a 1.3']).proposals[0];
assert.equal(rvol.parameterKey, 'minRvolUSA');
assert.equal(rvol.proposedValue, 1.3);
assert.equal(rvol.category, 'RVOL_INSUFFICIENT');
assert.equal(rvol.gate, undefined, 'RVOL non ha un gate proprio: il gate resta assente');

// ---- 3. "imposta gap EU a 0.8": gap solo per mercato, gate G4.
const gap = parse(['imposta gap EU a 0.8']).proposals[0];
assert.equal(gap.parameterKey, 'minGapEurope');
assert.equal(gap.proposedValue, 0.8);
assert.equal(gap.gate, 'G4');
assert.equal(gap.category, 'GAP_INSUFFICIENT');

// ---- 4. Gap senza mercato: scartato con motivo.
const gapGlobal = parse(['alza il gap a 0.8']);
assert.equal(gapGlobal.proposals.length, 0);
assert.equal(gapGlobal.rejected.length, 1);
assert.ok(gapGlobal.rejected[0].reason.includes('EU o US'));

// ---- 5. Senza numero si applica il passo del parametro.
const stepDown = parse(['riduci il punteggio minimo']).proposals[0];
assert.equal(stepDown.parameterKey, 'minScore');
assert.equal(stepDown.proposedValue, Math.max(0, params.minScore - 2), 'passo score = 2 punti');

// ---- 6. Variazione relativa: "del 10%".
const relative = parse(['aumenta del 10% il punteggio minimo USA']).proposals[0];
assert.equal(relative.parameterKey, 'minScoreUSA');
assert.equal(relative.proposedValue, Math.round(params.minScoreUSA * 1.1));

// ---- 7. Range: valore fuori intervallo -> scarto, mai clamp.
const outOfRange = parse(['imposta minScore a 150']);
assert.equal(outOfRange.proposals.length, 0);
assert.equal(outOfRange.rejected.length, 1);
assert.ok(outOfRange.rejected[0].reason.includes('massimo'), outOfRange.rejected[0].reason);
const negative = parse(['imposta minScore a -5']);
assert.equal(negative.proposals.length, 0);
assert.ok(negative.rejected[0].reason.includes('minimo'), negative.rejected[0].reason);

// ---- 8. Inferenza del predicato: solo con soglia identica.
const scorePredicate = parse(['imposta minScore a 50']).proposals[0];
assert.equal(scorePredicate.predicate, 'SCORE_ABOVE_50');
assert.equal(scorePredicate.predicateThreshold, 50);
const rvolPredicate = parse(['alza RVOL a 1.2']).proposals[0];
assert.equal(rvolPredicate.predicate, 'RVOL_ABOVE_1_2');
assert.equal(rvolPredicate.predicateThreshold, 1.2);
const gapPredicate = parse(['imposta gap USA a 0.5']).proposals[0];
assert.equal(gapPredicate.predicate, 'GAP_ABOVE_0_5');
assert.equal(gapPredicate.predicateThreshold, 0.5);
const noPredicate = parse(['imposta minScore a 47']).proposals[0];
assert.equal(noPredicate.predicate, undefined, '47 non ha un predicato con quella soglia');
assert.equal(noPredicate.predicateThreshold, undefined);

// ---- 9. Boolean toggle RSI.
const rsiOff = parse(['disabilita il filtro RSI']).proposals[0];
assert.equal(rsiOff.parameterKey, 'rsiFilterActive');
assert.equal(rsiOff.proposedValue, false);
assert.equal(rsiOff.category, 'RSI_EXTREME');
const rsiOn = parse(['abilita il filtro RSI']).proposals[0];
assert.equal(rsiOn.proposedValue, true);
const rsiSet = parse(['imposta il filtro RSI']);
assert.equal(rsiSet.proposals.length, 0);
assert.ok(rsiSet.rejected[0].reason.includes('abilita'));

// ---- 10. Alias diversi, stesso parametro.
const aliasIt = parse(['abbassa il punteggio minimo europeo a 42']).proposals[0];
assert.equal(aliasIt.parameterKey, 'minScoreEurope');
assert.equal(aliasIt.proposedValue, 42);
const aliasEn = parse(['lower the min score to 48']).proposals[0];
assert.equal(aliasEn.parameterKey, 'minScore');
assert.equal(aliasEn.proposedValue, 48);

// ---- 11. Il numero si legge dopo l'alias: "target 1" non e' il valore.
const target1 = parse(['alza target 1 a 2.5']).proposals[0];
assert.equal(target1.parameterKey, 'target1Multiplier');
assert.equal(target1.proposedValue, 2.5);

// ---- 12. Testo libero non riconosciuto: nessuna eccezione, nessuna proposta.
const noise = parse(['migliora la disciplina operativa', '', '   ']);
assert.equal(noise.proposals.length, 0);
assert.equal(noise.rejected.length, 3);
for (const entry of noise.rejected) assert.ok(entry.reason.length > 0);

// ---- 13. Verbo assente: scartato.
const noVerb = parse(['minScore EU a 44']);
assert.equal(noVerb.proposals.length, 0);
assert.ok(noVerb.rejected[0].reason.includes('Verbo'));

// ---- 14. Confidenza dalla LLM, clamps 0..1.
const confidences = parse(['riduci minScore a 44', 'alza RVOL a 1.3'], [0.95, 4]).proposals;
assert.equal(confidences[0].confidence, 0.95);
assert.equal(confidences[1].confidence, 1, 'confidenza fuori scala limitata a 1');

// ---- 15. Duplicati nella stessa chiamata: una sola proposta.
const duplicates = parse(['imposta minScore a 44', 'porta minScore a 44']);
assert.equal(duplicates.proposals.length, 1);

// ---- 16. Input non stringa tollerato.
const dirty = parseLLMDirectives([null as unknown as string, 42 as unknown as string], params);
assert.equal(dirty.length, 0);

// ---- 17. La versione semplice restituisce solo le proposte.
const simple = parseLLMDirectives(['riduci minScoreEU a 44'], params, { idFactory });
assert.equal(simple.length, 1);
assert.equal(simple[0].parameterKey, 'minScoreEurope');

console.log('Test parser proposte LLM (17 gruppi): PASS');
