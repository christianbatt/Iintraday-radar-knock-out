/**
 * Esperimenti Shadow V2: varianti pre-registrate e tetto leva KO.
 *
 * Quello che questi test devono impedire:
 * 1. che il controllo diverge dalle ipotesi di modulo senza che nessuno se ne
 *    accorga (il runner confronta le varianti col controllo);
 * 2. che una variante sbagliata entri nel percorso live per un flag dimenticato;
 * 3. che il tetto leva cambi qualcosa quando non e' chiesto.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SHADOW_V2_HYPOTHESES,
  selectShadowV2KoLeverage,
  shadowV2VariantIdOf,
} from '../../knowledge/shadowV2';
import {
  SHADOW_V2_CONCURRENCY_CAP,
  SHADOW_V2_CONCURRENCY_CAP_VARIANT_ID,
  SHADOW_V2_CONTROL_TARGET_R,
  SHADOW_V2_CONTROL_VARIANT,
  SHADOW_V2_CONTROL_VERTICAL_BARS,
  SHADOW_V2_DEDUPE_VARIANT_ID,
  SHADOW_V2_REGISTERED_VARIANTS,
  SHADOW_V2_US_SHORT_SUBSET,
  activeShadowV2Variant,
  capShadowV2ConcurrentTrades,
  dedupeShadowV2FirstSignal,
  isInShadowV2UsShortSubset,
  normalizeShadowV2Variant,
  shadowV2DedupeKey,
  shadowV2VariantById,
} from '../../knowledge/shadowV2Experiment';
import { applyKoLeverageCap, koLeverageCapFor } from '../../config/koLeverageCap';

test('il controllo coincide con le ipotesi di modulo', () => {
  assert.equal(SHADOW_V2_CONTROL_TARGET_R, SHADOW_V2_HYPOTHESES.TARGET_R);
  assert.equal(SHADOW_V2_CONTROL_VERTICAL_BARS, SHADOW_V2_HYPOTHESES.VERTICAL_BARS);
  assert.equal(SHADOW_V2_CONTROL_VARIANT.capLeverage, false);
});

test('varianti registrate: target 1,0 e 1,6, barriere 12 e 24, tetto leva', () => {
  const ids = SHADOW_V2_REGISTERED_VARIANTS.map((variant) => variant.id).sort();
  assert.deepEqual(ids, ['leverage-cap', 'target-1.0', 'target-1.6', 'vertical-12', 'vertical-24']);
  assert.equal(shadowV2VariantById('target-1.0')?.targetR, 1.0);
  assert.equal(shadowV2VariantById('target-1.6')?.targetR, 1.6);
  assert.equal(shadowV2VariantById('vertical-12')?.verticalBars, 12);
  assert.equal(shadowV2VariantById('vertical-24')?.verticalBars, 24);
  assert.equal(shadowV2VariantById('leverage-cap')?.capLeverage, true);
  assert.equal(shadowV2VariantById('inesistente'), null);
});

test('normalizzazione: limiti espliciti, niente correzioni silenziose', () => {
  assert.equal(normalizeShadowV2Variant({ id: 'x', targetR: 0.4, verticalBars: 18 }), null);
  assert.equal(normalizeShadowV2Variant({ id: 'x', targetR: 3.5, verticalBars: 18 }), null);
  assert.equal(normalizeShadowV2Variant({ id: 'x', targetR: 1.0, verticalBars: 5 }), null);
  assert.equal(normalizeShadowV2Variant({ id: 'x', targetR: 1.0, verticalBars: 49 }), null);
  assert.equal(normalizeShadowV2Variant({ id: 'x', targetR: 1.0, verticalBars: 18.5 }), null);
  assert.deepEqual(normalizeShadowV2Variant({ id: 'x', targetR: 1.0, verticalBars: 12 }), {
    id: 'x',
    targetR: 1.0,
    verticalBars: 12,
    capLeverage: false,
  });
});

test('percorso live: spento di default, serve il doppio interruttore', () => {
  assert.equal(activeShadowV2Variant({}).id, 'control');
  assert.equal(activeShadowV2Variant({ SHADOW_V2_EXPERIMENT: '1' }).id, 'control');
  assert.equal(activeShadowV2Variant({ SHADOW_V2_VARIANT: 'target-1.0' }).id, 'control');
  assert.equal(
    activeShadowV2Variant({ SHADOW_V2_EXPERIMENT: '1', SHADOW_V2_VARIANT: 'target-1.0' }).id,
    'target-1.0'
  );
  assert.equal(
    activeShadowV2Variant({ SHADOW_V2_EXPERIMENT: '1', SHADOW_V2_VARIANT: 'boh' }).id,
    'control'
  );
});

test('record storici senza variantId letti come controllo', () => {
  assert.equal(shadowV2VariantIdOf({}), 'control');
  assert.equal(shadowV2VariantIdOf({ variantId: '' }), 'control');
  assert.equal(shadowV2VariantIdOf({ variantId: 42 }), 'control');
  assert.equal(shadowV2VariantIdOf({ variantId: 'target-1.6' }), 'target-1.6');
  assert.equal(SHADOW_V2_CONTROL_VARIANT.id, 'control');
});

test('tetto leva: mappa per ticker e nessun effetto sui titoli normali', () => {
  assert.equal(koLeverageCapFor('MSTR'), 10);
  assert.equal(koLeverageCapFor(' nvda '), 15);
  assert.equal(koLeverageCapFor('SAP.DE'), null);
  assert.deepEqual(applyKoLeverageCap('MSTR', 25), { leverage: 10, cap: 10, capped: true });
  assert.deepEqual(applyKoLeverageCap('NVDA', 25), { leverage: 15, cap: 15, capped: true });
  assert.deepEqual(applyKoLeverageCap('SAP.DE', 25), { leverage: 25, cap: null, capped: false });
  assert.deepEqual(applyKoLeverageCap('MSTR', 7), { leverage: 7, cap: 10, capped: false });
  assert.deepEqual(applyKoLeverageCap('MSTR', null), { leverage: null, cap: 10, capped: false });
});

test('dedupe pre-registrato: un solo ingresso per ticker/sessione/direzione', () => {
  const mk = (ticker: string, sessionDate: string, direction: string, signalBarTs: number) => ({
    ticker,
    sessionDate,
    direction,
    signalBarTs,
  });
  const records = [
    mk('NVDA', '2026-11-05', 'LONG', 100),
    mk('NVDA', '2026-11-05', 'LONG', 300),
    mk('NVDA', '2026-11-05', 'LONG', 200),
    mk('NVDA', '2026-11-05', 'SHORT', 150),
    mk('NVDA', '2026-11-06', 'LONG', 50),
    mk('AMD', '2026-11-05', 'LONG', 120),
  ];

  assert.equal(shadowV2DedupeKey(records[0]), 'NVDA|2026-11-05|LONG');

  const { kept, dropped } = dedupeShadowV2FirstSignal(records);
  // Tiene il primo per signalBarTs dentro la chiave; direzione, ticker e sessione
  // diversi restano scommesse distinte.
  assert.deepEqual(
    kept.map((r) => `${r.ticker}|${r.sessionDate}|${r.direction}|${r.signalBarTs}`),
    [
      'NVDA|2026-11-06|LONG|50',
      'NVDA|2026-11-05|LONG|100',
      'AMD|2026-11-05|LONG|120',
      'NVDA|2026-11-05|SHORT|150',
    ]
  );
  assert.deepEqual(
    dropped.map((r) => r.signalBarTs),
    [200, 300]
  );
  assert.equal(records.length, 6, 'il dedupe non riscrive l\'input');
  assert.equal(kept.length + dropped.length, records.length, 'nessun record sparisce in silenzio');
  assert.equal(SHADOW_V2_DEDUPE_VARIANT_ID, 'dedupe-first-signal');

  const empty = dedupeShadowV2FirstSignal([] as Array<{ ticker: string; sessionDate: string; direction: string; signalBarTs: number }>);
  assert.deepEqual(empty, { kept: [], dropped: [] });
});

test('cap sulla concorrenza: scarta i segnali che entrerebbero sopra il tetto', () => {
  const mk = (id: string, start: number, end: number) => ({
    id,
    signalBarTs: start,
    entryBarTs: start,
    exitBarTs: end,
  });

  // A [0,10) e B [1,11) occupano due slot: C e D entrerebbero con due aperti.
  const records = [mk('a', 0, 10), mk('b', 1, 11), mk('c', 2, 12), mk('d', 3, 13)];
  const capped = capShadowV2ConcurrentTrades(records, 2);
  assert.deepEqual(capped.kept.map((r) => r.id), ['a', 'b']);
  assert.deepEqual(capped.dropped.map((r) => r.id), ['c', 'd']);
  assert.equal(records.length, 4, 'il cap non riscrive l\'input');

  // Chi chiude sulla barra in cui un altro entra libera lo slot: E entra a 10 con
  // B ancora aperto (chiude a 11), quindi non supera il tetto.
  const afterClose = capShadowV2ConcurrentTrades([...records, mk('e', 10, 12)], 2);
  assert.deepEqual(afterClose.kept.map((r) => r.id), ['a', 'b', 'e']);

  // Lo scarto non occupa uno slot: chi entra dopo trova ancora due aperti.
  const afterDrop = capShadowV2ConcurrentTrades([mk('a', 0, 10), mk('b', 1, 11), mk('c', 2, 12)], 2);
  assert.deepEqual(afterDrop.kept.map((r) => r.id), ['a', 'b']);

  // Trade sequenziali con cap 1: nessuno scarto.
  const sequential = capShadowV2ConcurrentTrades([mk('a', 0, 5), mk('b', 5, 9)], 1);
  assert.deepEqual(sequential.kept.map((r) => r.id), ['a', 'b']);
  assert.equal(sequential.dropped.length, 0);

  // A parita' di inizio vince l'ordine di input: la scelta non e' casuale.
  const tie = capShadowV2ConcurrentTrades([mk('x', 4, 8), mk('y', 4, 8)], 1);
  assert.deepEqual(tie.kept.map((r) => r.id), ['x']);
  assert.deepEqual(tie.dropped.map((r) => r.id), ['y']);

  assert.deepEqual(capShadowV2ConcurrentTrades([], 3), { kept: [], dropped: [] });
  assert.equal(SHADOW_V2_CONCURRENCY_CAP, 3);
  assert.equal(SHADOW_V2_CONCURRENCY_CAP_VARIANT_ID, 'cap-concurrent-3');
  // Non e' una variante del motore: non puo' entrare nel percorso live.
  assert.equal(shadowV2VariantById(SHADOW_V2_CONCURRENCY_CAP_VARIANT_ID), null);
  assert.throws(() => capShadowV2ConcurrentTrades(records, 0), /intero >= 1/);
  assert.throws(() => capShadowV2ConcurrentTrades(records, 1.5), /intero >= 1/);
});

test('sotto-analisi US SHORT: sottoinsieme dichiarato, non un default del motore', () => {
  assert.equal(SHADOW_V2_US_SHORT_SUBSET.id, 'us-short');
  assert.equal(isInShadowV2UsShortSubset({ market: 'US', direction: 'SHORT' }), true);
  assert.equal(isInShadowV2UsShortSubset({ market: 'EU', direction: 'SHORT' }), false);
  assert.equal(isInShadowV2UsShortSubset({ market: 'US', direction: 'LONG' }), false);
  // Il sottoinsieme non e' una variante registrata: non puo' finire nel percorso live.
  assert.equal(shadowV2VariantById(SHADOW_V2_US_SHORT_SUBSET.id), null);
  assert.equal(SHADOW_V2_REGISTERED_VARIANTS.some((v) => v.id === SHADOW_V2_US_SHORT_SUBSET.id), false);
});

test('selezione KO: il tetto sceglie la leva massima ammessa, senza tetto resta 25x', () => {
  const free = selectShadowV2KoLeverage(100, 98.5, 0.4, 'LONG');
  assert.equal(free.leverage, 25);
  const capped15 = selectShadowV2KoLeverage(100, 98.5, 0.4, 'LONG', { maxLeverage: 15 });
  assert.equal(capped15.leverage, 15);
  const capped10 = selectShadowV2KoLeverage(100, 98.5, 0.4, 'LONG', { maxLeverage: 10 });
  assert.equal(capped10.leverage, 10);
  assert.ok(capped10.barrier !== null && capped10.barrier < free.barrier!);
  // Tetto impossibile (sotto la leva minima che rispetta il buffer): blocca, non inventa.
  const tooTight = selectShadowV2KoLeverage(100, 98.5, 0.4, 'LONG', { maxLeverage: 3 });
  assert.equal(tooTight.leverage, null);
  assert.equal(tooTight.reason, 'KO_BARRIER_TOO_CLOSE');
});
