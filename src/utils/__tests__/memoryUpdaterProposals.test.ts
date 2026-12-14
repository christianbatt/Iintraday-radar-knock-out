/**
 * Fase 3.2 — `saveParameterProposals` e il ramo proposte di `updateAIMemory`.
 * Scrive solo su file temporanei.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { updateAIMemory, saveParameterProposals } from '../memoryUpdater';
import { parseLLMDirectives } from '../llmProposalParser';
import { DEFAULT_SYSTEM_PARAMETERS } from '../calculator';
import type { ParameterProposal } from '../../types/radar';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proposals-'));
const proposalsPath = path.join(dir, 'ai_parameter_proposals.json');
const memoryPath = path.join(dir, 'memory.json');
const params = { ...DEFAULT_SYSTEM_PARAMETERS };
const idFactory = (key: string, value: number | boolean | string) => `t-${key}-${String(value)}`;

try {
  // ---- 1. updateAIMemory con direttive: le proposte finiscono su disco.
  const first = updateAIMemory([], memoryPath, null, {
    directives: ['riduci minScoreEU a 44', 'alza RVOL US a 1.3'],
    parameters: params,
    proposalsPath,
  });
  assert.equal(first.proposalsSaved, 2);
  assert.equal(first.proposalsSkipped, 0);
  const stored = JSON.parse(fs.readFileSync(proposalsPath, 'utf8')) as ParameterProposal[];
  assert.equal(stored.length, 2);
  assert.ok(stored.every((entry) => entry.status === 'PROPOSED'));
  assert.ok(stored.some((entry) => entry.parameterKey === 'minScoreEurope'));
  assert.ok(stored.some((entry) => entry.parameterKey === 'minRvolUSA'));

  // ---- 2. Stessa direttiva di nuovo: dedupe, archivio non cresce.
  const second = updateAIMemory([], memoryPath, null, {
    directives: ['riduci minScoreEU a 44'],
    parameters: params,
    proposalsPath,
  });
  assert.equal(second.proposalsSaved, 0);
  assert.equal(second.proposalsSkipped, 1);
  assert.equal((JSON.parse(fs.readFileSync(proposalsPath, 'utf8')) as ParameterProposal[]).length, 2);

  // ---- 3. Direttiva senza parametro: nessun file nuovo, nessuna eccezione.
  const cleanPath = path.join(dir, 'vuoto.json');
  const none = updateAIMemory([], memoryPath, null, {
    directives: ['migliora la disciplina'],
    parameters: params,
    proposalsPath: cleanPath,
  });
  assert.equal(none.proposalsSaved, 0);
  assert.equal(fs.existsSync(cleanPath), false);

  // ---- 4. saveParameterProposals diretto, con proposta gia' pronta.
  const ready = parseLLMDirectives(['imposta gap EU a 0.8'], params, { idFactory });
  const directPath = path.join(dir, 'dirette.json');
  const direct = saveParameterProposals(ready, directPath);
  assert.equal(direct.saved, 1);
  assert.equal(direct.total, 1);
  assert.equal(
    (JSON.parse(fs.readFileSync(directPath, 'utf8')) as ParameterProposal[])[0].parameterKey,
    'minGapEurope'
  );

  // ---- 5. Voci sporche: contate come scartate, non lanciano.
  const dirty = saveParameterProposals(
    [null as unknown as ParameterProposal, { id: 'x' } as ParameterProposal],
    directPath
  );
  assert.equal(dirty.saved, 0);
  assert.equal(dirty.skipped, 2);

  // ---- 6. Valori diversi dallo stesso parametro convivono.
  const varied = saveParameterProposals(
    parseLLMDirectives(['imposta minScore a 44', 'imposta minScore a 46'], params, { idFactory }),
    directPath
  );
  assert.equal(varied.saved, 2, 'stesso parametro con valori diversi: due proposte distinte');

  console.log('Test memory updater + proposte (6 gruppi): PASS');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
