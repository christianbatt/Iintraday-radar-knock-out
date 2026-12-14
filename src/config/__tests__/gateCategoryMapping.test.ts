/**
 * Fase 2.4 — il mapping gate ↔ categoria deve restare completo e coerente.
 * Test puri: nessun file, nessun server.
 */
import assert from 'node:assert/strict';
import {
  EXCLUSION_CATEGORY_TO_GATES,
  GATE_LABELS,
  GATE_ORDER,
  GATE_TO_EXCLUSION_CATEGORY,
  GATE_VETO_CODES,
  getExclusionCategory,
  getGatesForCategory,
  validateGateCategoryMapping,
} from '../setupLabels';
import type { ExclusionCategory } from '../../types/radar';

// 1. Ogni gate G1..G14 ha categoria ed etichetta.
const missingCategory = GATE_ORDER.filter((gate) => !getExclusionCategory(gate));
const missingLabel = GATE_ORDER.filter((gate) => !GATE_LABELS[gate]);
assert.deepEqual(missingCategory, [], `gate senza categoria: ${missingCategory.join(', ')}`);
assert.deepEqual(missingLabel, [], `gate senza etichetta: ${missingLabel.join(', ')}`);
assert.equal(GATE_ORDER.length, 14);

// 2. Validazione centrale: nessun errore.
const check = validateGateCategoryMapping();
assert.equal(check.valid, true, `mapping incoerente: ${check.errors.join('; ')}`);
assert.deepEqual(check.errors, []);
assert.equal(check.gates, 14);
assert.equal(check.vetoes, 4);
assert.equal(check.categories, 8);

// 3. Ogni veto tecnico ha una categoria.
const missingVeto = GATE_VETO_CODES.filter((code) => !GATE_TO_EXCLUSION_CATEGORY[code]);
assert.deepEqual(missingVeto, [], `veti senza categoria: ${missingVeto.join(', ')}`);

// 4. Mapping diretto e reverse mapping dicono la stessa cosa.
for (const gate of [...GATE_ORDER, ...GATE_VETO_CODES]) {
  const category = getExclusionCategory(gate);
  assert.ok(category, `${gate} senza categoria`);
  assert.ok(
    getGatesForCategory(category as ExclusionCategory).includes(gate),
    `${category} non elenca ${gate} nel mapping inverso`
  );
}

// 5. Nessuna categoria orfana.
for (const category of Object.keys(EXCLUSION_CATEGORY_TO_GATES) as ExclusionCategory[]) {
  assert.ok(getGatesForCategory(category).length > 0, `${category} senza gate`);
}

// 6. Valori attesi dei casi principali.
assert.equal(getExclusionCategory('G11'), 'SCORE_BELOW_MIN');
assert.equal(getExclusionCategory('G4'), 'GAP_INSUFFICIENT');
assert.equal(getExclusionCategory('G14'), 'CATALYST_UNVERIFIED');
assert.equal(getExclusionCategory('SUPERTREND_OPPOSED'), 'ATR_INSUFFICIENT');
assert.equal(getExclusionCategory('CODICE_INESISTENTE'), null);
assert.equal(getExclusionCategory(null), null);
assert.ok(getGatesForCategory('SCORE_BELOW_MIN').includes('G11'));
assert.ok(getGatesForCategory('CUTOFF_PASSED').includes('G3'));
assert.deepEqual(getGatesForCategory('CATEGORIA_INESISTENTE' as ExclusionCategory), []);

console.log('Test gate ↔ categoria (6 gruppi di controlli): PASS');
