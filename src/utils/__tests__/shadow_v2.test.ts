import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  clusterBootstrapSignFlipPValue,
  computeShadowV2ArmTotals,
  computeShadowV2ClusterMeanCi95,
  computeShadowV2ConcurrencyRisk,
  computeShadowV2Freshness,
  computeShadowV2LeaveOneSessionOut,
  computeShadowV2PairedSessionDifference,
  computeShadowV2TickerDependence,
  evaluateShadowV2OnBars,
  evaluateShadowV2Rule,
  filterClosedBarsV2,
  mulberry32,
  readShadowV2NetCi95,
  selectShadowV2KoLeverage,
  SHADOW_V2_BAR_MS,
  SHADOW_V2_HYPOTHESES,
  SHADOW_V2_PROMOTION_GATE,
  shadowV2DayGroupKey,
  shadowV2Verdict,
  summarizeShadowV2,
  type ShadowV2Record,
} from '../../knowledge/shadowV2';
import {
  assessCostEfficiency,
  calculateImpliedVolatilityMetrics,
  calculateIntradaySeasonality,
  calculateOrbFromIntradayBars,
  DEFAULT_SYSTEM_PARAMETERS,
  generateFilteringAuditReport,
} from '../calculator';
import type { IndicatorBarInput, RawQuoteData, ScoredCandidate } from '../../types/radar';

// ---------------------------------------------------------------------------
// Helper per costruire serie sintetiche realistiche su barre 5m chiuse (US ET)
// 2026-11-05 e 2026-11-06 sono in EST (UTC-5): 09:30 NY = 14:30 UTC.
// ---------------------------------------------------------------------------

function makeBar(ts: number, o: number, h: number, l: number, c: number, v: number): IndicatorBarInput {
  return { t: ts, o, h, l, c, v };
}

/** Record sintetico per il bootstrap: contano solo sessionDate (cluster) e rNet (effetto). */
function mkRecord(id: string, sessionDate: string, rNet: number): ShadowV2Record {
  return {
    id,
    ticker: 'SYNTH',
    market: 'US',
    sessionDate,
    direction: 'LONG',
    triggerType: 'CUSUM_DISPLACEMENT',
    signalBarTs: Date.UTC(2026, 10, 5, 14, 30),
    signalTimeIso: '2026-11-05T14:30:00.000Z',
    entryBarTs: Date.UTC(2026, 10, 5, 14, 35),
    refSignalClose: 100,
    entryPrice: 100,
    structuralStop: 99,
    target1: 102,
    riskDist: 1,
    leverage: 1,
    koBarrier: 98,
    status: 'RESOLVED',
    outcome: 'TARGET_1',
    blockedReason: null,
    exitBarTs: Date.UTC(2026, 10, 5, 14, 40),
    exitPrice: 102,
    barsHeld: 1,
    rGross: rNet,
    rNet,
    csSpreadPct: 0,
    amihud: 0,
    varSpreadR: 0,
    totalFrictionR: 0,
    totalFrictionR2500: 0,
    diagnostics: {
      vwapAtSignal: 100,
      atr5mAtSignal: 1,
      adxAtSignal: 20,
      pullbackDistAtr: 0,
      pullbackVolRatio: 1,
      reclaimVolRatio: 1,
      cusumZ: 2,
      gapPct: 0,
    },
  };
}

/**
 * Costruisce:
 * - Giorno 1 (2026-11-05): 30 barre di trend morbido per warm-up ATR/ADX/Supertrend/VolSMA20.
 * - Giorno 2 (2026-11-06): impulso direzionale CUSUM (+ oppure -), poi pullback a basso volume vicino VWAP,
 *   poi reclaim ad alto volume con CLV favorevole, seguito da ingresso all'apertura successiva e hit su TARGET_1.
 */
function buildDirectionalSeries(direction: 'LONG' | 'SHORT'): {
  bars: IndicatorBarInput[];
  lastClosedBarEndMs: number;
} {
  const dir = direction === 'LONG' ? 1 : -1;
  const bars: IndicatorBarInput[] = [];

  // Giorno 1: warm-up (30 barre a partire dalle 09:30 NY = 14:30 UTC)
  const day1Open = Date.UTC(2026, 10, 5, 14, 30);
  let price = 100;
  for (let i = 0; i < 30; i++) {
    const t = day1Open + i * SHADOW_V2_BAR_MS;
    const step = dir * 0.12;
    const o = price;
    const c = +(price + step).toFixed(4);
    const h = +(Math.max(o, c) + 0.15).toFixed(4);
    const l = +(Math.min(o, c) - 0.12).toFixed(4);
    bars.push(makeBar(t, o, h, l, c, 10_000));
    price = c;
  }

  // Giorno 2: 2026-11-06 09:30 NY = 14:30 UTC
  const day2Open = Date.UTC(2026, 10, 6, 14, 30);

  // Barre 0..3 (09:30..09:45): impulso iniziale direzionale con espansione volume -> CUSUM >= 1.5 e Supertrend allineato
  for (let i = 0; i < 4; i++) {
    const t = day2Open + i * SHADOW_V2_BAR_MS;
    const o = price;
    const c = +(price + dir * 0.65).toFixed(4);
    const h = +(Math.max(o, c) + 0.1).toFixed(4);
    const l = +(Math.min(o, c) - 0.1).toFixed(4);
    bars.push(makeBar(t, o, h, l, c, 16_000));
    price = c;
  }

  // Barre 4..5 (09:50..09:55): pullback verso VWAP a BASSO volume (<= 0.95 * VolSMA20)
  // Scende fino a ~105.05 (entro [-0.35, +0.40] ATR dalla VWAP ~104.95) senza invertire Supertrend
  const pbBase = price;
  const pullTargets = [pbBase - dir * 0.65, pbBase - dir * 1.15];
  for (let j = 0; j < pullTargets.length; j++) {
    const t = day2Open + (4 + j) * SHADOW_V2_BAR_MS;
    const o = price;
    const c = +pullTargets[j].toFixed(4);
    const h = +(Math.max(o, c) + 0.08).toFixed(4);
    const l = +(Math.min(o, c) - 0.08).toFixed(4);
    bars.push(makeBar(t, o, h, l, c, 6_000)); // 60% del volume medio -> pullback quieto
    price = c;
  }

  // Barra 6 (10:00 NY = 15:00 UTC, dentro finestra US 09:45-15:30): Reclaim sopra/sotto VWAP ad ALTO volume (>= 1.35x)
  const tSignal = day2Open + 6 * SHADOW_V2_BAR_MS;
  const sigOpen = price;
  const sigClose = +(pbBase + dir * 0.55).toFixed(4);
  const sigHigh = dir === 1 ? sigClose : +(sigOpen + 0.05).toFixed(4);
  const sigLow = dir === 1 ? +(sigOpen - 0.05).toFixed(4) : sigClose;
  bars.push(makeBar(tSignal, sigOpen, sigHigh, sigLow, sigClose, 25_000));
  price = sigClose;

  // Barra 7 (10:05 NY): Fill su O_{t*+1} e proseguimento fino a TARGET_1
  const tEntry = day2Open + 7 * SHADOW_V2_BAR_MS;
  const entryOpen = +(price + dir * 0.02).toFixed(4);
  bars.push(
    makeBar(
      tEntry,
      entryOpen,
      dir === 1 ? +(entryOpen + 0.6).toFixed(4) : +(entryOpen + 0.1).toFixed(4),
      dir === 1 ? +(entryOpen - 0.1).toFixed(4) : +(entryOpen - 0.6).toFixed(4),
      +(entryOpen + dir * 0.4).toFixed(4),
      18_000
    )
  );

  // Barra 8 (10:10 NY): ampia estensione a Target
  const tFollow = day2Open + 8 * SHADOW_V2_BAR_MS;
  bars.push(
    makeBar(
      tFollow,
      +(entryOpen + dir * 0.4).toFixed(4),
      dir === 1 ? +(entryOpen + 6.0).toFixed(4) : +(entryOpen + 0.2).toFixed(4),
      dir === 1 ? +(entryOpen - 0.1).toFixed(4) : +(entryOpen - 6.0).toFixed(4),
      +(entryOpen + dir * 4.0).toFixed(4),
      20_000
    )
  );

  return { bars, lastClosedBarEndMs: tFollow + SHADOW_V2_BAR_MS };
}

describe('Shadow V2 — Strategia Parallela & Regressioni Critiche', () => {
  it('T1: guardia anti look-ahead e fill onesto solo all’apertura della barra successiva chiusa', () => {
    const { bars } = buildDirectionalSeries('LONG');
    const signalBar = bars[bars.length - 3]; // barra 6 giorno 2

    // Se nowMs coincide con chiusura barra segnale (entryBar non ancora chiusa): record resta PENDING_OPEN
    const atSignalClose = signalBar.t + SHADOW_V2_BAR_MS;
    assert.equal(filterClosedBarsV2(bars, atSignalClose).length, bars.length - 2);

    const pending = evaluateShadowV2OnBars('NVDA', 'US', bars, { nowMs: atSignalClose });
    assert.ok(pending.length >= 1, 'Deve rilevare almeno un segnale alla chiusura della barra signal');
    const lastPending = pending[pending.length - 1];
    assert.equal(lastPending.status, 'PENDING_OPEN');
    assert.equal(lastPending.entryPrice, null);

    // Se barra segnale non è ancora chiusa (nowMs = signalBar.t + 60_000): NON deve apparire affatto
    const midSignalBar = evaluateShadowV2OnBars('NVDA', 'US', bars, { nowMs: signalBar.t + 60_000 });
    assert.equal(
      midSignalBar.some((r) => r.signalBarTs === signalBar.t),
      false,
      'Nessun segnale prima che la barra t* sia effettivamente chiusa'
    );
  });

  it('T2: rilevazione simmetrica LONG e SHORT con CUSUM + Pullback-Reclaim + Triple Barrier + Costi Reali', () => {
    for (const dir of ['LONG', 'SHORT'] as const) {
      const { bars, lastClosedBarEndMs } = buildDirectionalSeries(dir);
      const recs = evaluateShadowV2OnBars(dir === 'LONG' ? 'NVDA' : 'AMD', 'US', bars, {
        nowMs: lastClosedBarEndMs,
      });
      const hit = recs.find((r) => r.direction === dir && r.status === 'RESOLVED');
      assert.ok(hit, `Deve produrre un trade ${dir} risolto su barre sintetiche controllate`);
      assert.equal(hit.outcome, 'TARGET_1');
      assert.ok(hit.entryPrice != null && hit.structuralStop > 0 && hit.target1 != null);
      assert.ok(hit.leverage != null && hit.koBarrier != null);
      assert.ok((hit.rGross ?? 0) > 1.3, `rGross atteso > 1.3R, ottenuto ${hit.rGross}`);
      assert.ok(hit.totalFrictionR != null && hit.totalFrictionR > 0.15 && hit.totalFrictionR <= 0.35);
      assert.ok((hit.rNet ?? 0) < (hit.rGross ?? 0), 'rNet deve scontare commissioni e spread');
      assert.ok((hit.rNet ?? 0) > 0.9, `rNet atteso positivo dopo costi, ottenuto ${hit.rNet}`);
      assert.equal(hit.variantId, 'control', 'senza variante il record dichiara il controllo');
    }
  });

  it('T2-ter: summarizeShadowV2 non mescola varianti (default controllo, storici compresi)', () => {
    const { bars, lastClosedBarEndMs } = buildDirectionalSeries('LONG');
    const control = evaluateShadowV2OnBars('NVDA', 'US', bars, { nowMs: lastClosedBarEndMs });
    const variant = evaluateShadowV2OnBars('NVDA', 'US', bars, {
      nowMs: lastClosedBarEndMs,
      variant: { id: 'target-1.6', targetR: 1.6, verticalBars: 18, capLeverage: false },
    });
    assert.ok(control.length > 0 && variant.length > 0);
    // Righe storiche senza campo: devono contare come controllo, non sparire.
    const legacy = control.map(({ variantId: _drop, ...rest }) => rest as typeof control[number]);
    const mixed = [...legacy, ...variant];

    const def = summarizeShadowV2(mixed, '2026-12-01T00:00:00.000Z');
    assert.equal(def.variantId, 'control');
    assert.equal(def.nSignals, legacy.length);
    assert.equal(def.excludedOtherVariantRecords, variant.length);
    assert.deepEqual(def.variantsPresent, { control: legacy.length, 'target-1.6': variant.length });
    assert.ok(def.recentSignals.every((r) => (r.variantId ?? 'control') === 'control'));

    const onlyVariant = summarizeShadowV2(mixed, '2026-12-01T00:00:00.000Z', { variantId: 'target-1.6' });
    assert.equal(onlyVariant.nSignals, variant.length);
    assert.equal(onlyVariant.excludedOtherVariantRecords, legacy.length);
    assert.equal(onlyVariant.variantId, 'target-1.6');
  });

  it('T2-quater: freschezza barre e distanza dalla soglia di promozione', () => {
    const fridayBar = Date.parse('2026-11-27T20:55:00.000Z');

    // Sabato: l'ultima sessione conclusa e' venerdi', nessun ritardo.
    const saturday = computeShadowV2Freshness({ lastBarTs: fridayBar, nowMs: Date.parse('2026-11-28T12:00:00.000Z') });
    assert.equal(saturday.expectedLastSessionDate, '2026-11-27');
    assert.equal(saturday.businessDaysBehind, 0);
    assert.equal(saturday.stale, false);

    // Lunedi' a meta' giornata: la sessione USA non e' chiusa, vale ancora venerdi'.
    const mondayMorning = computeShadowV2Freshness({ lastBarTs: fridayBar, nowMs: Date.parse('2026-11-30T12:00:00.000Z') });
    assert.equal(mondayMorning.stale, false);
    assert.equal(mondayMorning.businessDaysBehind, 0);

    // Martedi' a meta' giornata senza barre di lunedi': un giorno di borsa indietro.
    const tuesdayMidday = computeShadowV2Freshness({ lastBarTs: fridayBar, nowMs: Date.parse('2026-12-01T12:00:00.000Z') });
    assert.equal(tuesdayMidday.expectedLastSessionDate, '2026-11-30');
    assert.equal(tuesdayMidday.businessDaysBehind, 1);
    assert.equal(tuesdayMidday.stale, true);
    assert.match(tuesdayMidday.note, /non avanza/);

    // Stessa data, dopo la chiusura USA: due giorni di borsa indietro.
    const tuesdayClose = computeShadowV2Freshness({ lastBarTs: fridayBar, nowMs: Date.parse('2026-12-01T22:00:00.000Z') });
    assert.equal(tuesdayClose.businessDaysBehind, 2);

    const noBars = computeShadowV2Freshness({ lastBarTs: null, nowMs: Date.parse('2026-12-01T12:00:00.000Z') });
    assert.equal(noBars.lastBarIso, null);
    assert.equal(noBars.stale, true);

    const { bars, lastClosedBarEndMs } = buildDirectionalSeries('LONG');
    const recs = evaluateShadowV2OnBars('NVDA', 'US', bars, { nowMs: lastClosedBarEndMs });
    const summary = summarizeShadowV2(recs, '2026-12-01T00:00:00.000Z', {
      freshness: computeShadowV2Freshness({ lastBarTs: fridayBar, nowMs: Date.parse('2026-12-01T12:00:00.000Z') }),
    });
    assert.equal(summary.freshness?.stale, true);
    assert.equal(summary.promotion.minResolvedSignals, SHADOW_V2_PROMOTION_GATE.minResolvedSignals);
    assert.equal(summary.promotion.minDistinctSessions, SHADOW_V2_PROMOTION_GATE.minDistinctSessions);
    assert.equal(summary.promotion.nResolved, summary.nResolved);
    assert.equal(summary.promotion.nSessions, summary.nSessions);
    assert.equal(summary.promotion.ready, false);
    assert.equal(
      summary.promotion.missingSessions,
      Math.max(0, SHADOW_V2_PROMOTION_GATE.minDistinctSessions - summary.nSessions)
    );
    assert.equal(summarizeShadowV2(recs).freshness, null);
  });

  it('T2-nonies: il riepilogo espone l IC95 a cluster del R netto medio', () => {
    const rows = ['2026-11-05', '2026-11-06', '2026-11-09', '2026-11-10'].map((d, i) =>
      mkRecord(`ci-${i}`, d, 0.25)
    );
    const summary = summarizeShadowV2(rows, '2026-11-10T22:00:00.000Z');
    assert.deepEqual(summary.meanRNetCi95, [0.25, 0.25]);
    // Stessa funzione del runner di audit: UI e audit non possono divergere.
    assert.deepEqual(
      summary.meanRNetCi95,
      computeShadowV2ClusterMeanCi95(rows, (r) => r.rNet)
    );

    // Sotto le 3 sessioni l'intervallo e' null, non zero.
    const twoSessions = summarizeShadowV2(
      ['2026-11-05', '2026-11-06'].map((d, i) => mkRecord(`ci-short-${i}`, d, 0.25))
    );
    assert.equal(twoSessions.meanRNetCi95, null);
    assert.equal(twoSessions.meanRNet, 0.25);
  });

  it('T2-undecies: lettura unica dell IC95 — un solo testo per pannello e fascicolo', () => {
    const inside = readShadowV2NetCi95([-0.34, 0.06]);
    assert.equal(inside.state, 'contains-zero');
    assert.ok(inside.text.includes('Nessuna evidenza di edge'));

    const outside = readShadowV2NetCi95([0.02, 0.4]);
    assert.equal(outside.state, 'excludes-zero');
    assert.ok(outside.text.includes('fuori'));
    assert.ok(!outside.text.includes('evidenza di edge'));

    for (const missing of [null, undefined, [Number.NaN, 0.1] as [number, number]]) {
      const reading = readShadowV2NetCi95(missing);
      assert.equal(reading.state, 'not-estimable');
      assert.ok(reading.text.includes('non stimabile'));
    }
  });

  it('T2-decies: il pannello rende la card IC95 del R netto medio', async () => {
    const React = await import('react');
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { ShadowResearchPanel } = await import('../../components/ShadowResearchPanel');

    const rows = ['2026-11-05', '2026-11-06', '2026-11-09', '2026-11-10'].map((d, i) =>
      mkRecord(`ci-panel-${i}`, d, 0.25)
    );
    const summary = summarizeShadowV2(rows, '2026-11-10T22:00:00.000Z');
    assert.deepEqual(summary.meanRNetCi95, [0.25, 0.25]);

    const html = renderToStaticMarkup(
      React.createElement(ShadowResearchPanel, {
        data: { available: true, shadowV2: summary } as never,
      })
    );
    assert.ok(html.includes('data-testid="shadow-v2-net-ci"'));
    assert.ok(html.includes('IC95 R Netto'));
    assert.ok(html.includes('[0.25, 0.25]R'));
    assert.ok(html.includes('data-testid="shadow-v2-net-ci-verdict"'));
    assert.ok(html.includes('Lo zero'));
    assert.ok(!html.includes('Nessuna evidenza di edge'));

    // Con lo zero dentro la card lo dice a parole, non lascia il solo p-value.
    const sessions = ['2026-11-05', '2026-11-06', '2026-11-09', '2026-11-10'];
    const zeroInside = summarizeShadowV2(
      Array.from({ length: 8 }, (_, i) =>
        mkRecord(`ci-panel-zero-${i}`, sessions[i % 4], i % 2 === 0 ? 0.5 : -0.5)
      )
    );
    assert.ok(zeroInside.meanRNetCi95 != null);
    assert.ok(zeroInside.meanRNetCi95[0] <= 0 && zeroInside.meanRNetCi95[1] >= 0);
    const zeroHtml = renderToStaticMarkup(
      React.createElement(ShadowResearchPanel, {
        data: { available: true, shadowV2: zeroInside } as never,
      })
    );
    assert.ok(zeroHtml.includes('Nessuna evidenza di edge'));

    const twoSessions = summarizeShadowV2([
      mkRecord('ci-panel-short-a', '2026-11-05', 0.25),
      mkRecord('ci-panel-short-b', '2026-11-06', 0.25),
    ]);
    const shortHtml = renderToStaticMarkup(
      React.createElement(ShadowResearchPanel, {
        data: { available: true, shadowV2: twoSessions } as never,
      })
    );
    assert.ok(shortHtml.includes('Intervallo non stimabile'));
    assert.ok(!shortHtml.includes('Nessuna evidenza di edge'));
  });

  it('T2-quinquies: concorrenza, dipendenza tra ticker e IC su cluster giorno × gruppo', () => {
    const sessionStart = Date.UTC(2026, 10, 5, 14, 30);
    const bar = SHADOW_V2_BAR_MS;
    const timed = (id: string, ticker: string, startBar: number, barsHeld: number, rNet: number, sessionDate = '2026-11-05') => ({
      ...mkRecord(id, sessionDate, rNet),
      ticker,
      signalBarTs: sessionStart + startBar * bar,
      entryBarTs: sessionStart + startBar * bar,
      exitBarTs: sessionStart + (startBar + barsHeld) * bar,
    });

    // A e B si sovrappongono per 4 barre, C e' sequenziale: max 2 aperti insieme.
    const overlapping = [
      timed('a', 'NVDA', 0, 6, 0.5),
      timed('b', 'AMD', 2, 6, -0.2),
      timed('c', 'MSTR', 10, 2, 0.3),
    ];
    const concurrency = computeShadowV2ConcurrencyRisk(overlapping);
    assert.equal(concurrency.nTrades, 3);
    assert.equal(concurrency.maxConcurrent, 2);
    assert.equal(concurrency.tradesWithOverlap, 2);
    assert.equal(concurrency.meanConcurrent, +(5 / 3).toFixed(3));
    assert.equal(concurrency.sameEntryBarPairs, 0);

    // Intervalli semiaperti: chi chiude sulla barra k non e' contemporaneo a chi apre su k.
    const touching = computeShadowV2ConcurrencyRisk([
      timed('x', 'NVDA', 0, 4, 0.1),
      timed('y', 'AMD', 4, 4, 0.1),
    ]);
    assert.equal(touching.maxConcurrent, 1);
    assert.equal(touching.tradesWithOverlap, 0);

    // Stessa barra di ingresso: due ticker mossi dallo stesso movimento.
    const sameBar = computeShadowV2ConcurrencyRisk([
      timed('p', 'NVDA', 0, 4, 0.1),
      timed('q', 'AMD', 0, 4, 0.1),
    ]);
    assert.equal(sameBar.sameEntryBarPairs, 1);

    // Correlazione perfetta su 6 sessioni comuni: 2 ticker, 1 scommessa indipendente.
    const dates = ['2026-11-05', '2026-11-06', '2026-11-09', '2026-11-10', '2026-11-11', '2026-11-12'];
    const correlated = dates.flatMap((date, i) => [
      { ...mkRecord(`x-${i}`, date, 1 + i), ticker: 'AAA' },
      { ...mkRecord(`y-${i}`, date, 2 + 2 * i), ticker: 'BBB' },
    ]);
    const dependence = computeShadowV2TickerDependence(correlated);
    assert.equal(dependence.nTickers, 2);
    assert.equal(dependence.nPairs, 1);
    assert.equal(dependence.maxCommonSessions, 6);
    assert.equal(dependence.meanPairCorrelation, 1);
    assert.deepEqual(dependence.maxPairTickers, { a: 'AAA', b: 'BBB' });
    assert.equal(dependence.effectiveIndependentTickers, 1);
    assert.equal(dependence.topTickerSharePct, 50);
    assert.equal(dependence.hhi, 0.5);

    // Con meno di 5 sessioni in comune non si inventa una correlazione.
    const tooShort = computeShadowV2TickerDependence([
      { ...mkRecord('s1', '2026-11-05', 1), ticker: 'AAA' },
      { ...mkRecord('s2', '2026-11-05', 2), ticker: 'BBB' },
    ]);
    assert.equal(tooShort.nPairs, 0);
    assert.equal(tooShort.maxCommonSessions, 1);
    assert.match(tooShort.note, /massimo osservato 1/);
    assert.equal(tooShort.meanPairCorrelation, null);
    assert.equal(tooShort.effectiveIndependentTickers, null);

    // Cluster giorno × gruppo: lo stesso giorno con LONG e SHORT sono due cluster, non uno.
    const mixed = [
      { ...mkRecord('long', '2026-11-05', 1.0), market: 'US' as const, direction: 'LONG' as const },
      { ...mkRecord('short', '2026-11-05', -1.0), market: 'EU' as const, direction: 'SHORT' as const },
      { ...mkRecord('next', '2026-11-06', 0.4), market: 'US' as const, direction: 'LONG' as const },
    ];
    const bySession = clusterBootstrapSignFlipPValue(mixed, 500, 7);
    assert.equal(bySession.nDayClusters, 2);
    assert.ok(bySession.pValue != null, 'con 2 cluster giornalieri il bootstrap resta calcolabile');
    const byGroup = clusterBootstrapSignFlipPValue(mixed, 500, 7, shadowV2DayGroupKey);
    // Se la chiave di cluster venisse ignorata questo resterebbe 2: e\' l\'asserzione che
    // distingue il raggruppamento giorno × gruppo da un alias di quello per giorno.
    assert.equal(byGroup.nDayClusters, 3);
    assert.ok(byGroup.pValue != null && byGroup.pValue > 0 && byGroup.pValue <= 1);

    const byGroupDefault = clusterBootstrapSignFlipPValue(
      mixed,
      SHADOW_V2_HYPOTHESES.BOOTSTRAP_ITERATIONS,
      SHADOW_V2_HYPOTHESES.BOOTSTRAP_SEED,
      shadowV2DayGroupKey
    );
    const summary = summarizeShadowV2(mixed, '2026-11-06T22:00:00.000Z');
    assert.equal(summary.riskConcentration.nDayGroupClusters, byGroupDefault.nDayClusters);
    assert.equal(summary.riskConcentration.nDayGroupClusters, 3);
    assert.equal(summary.riskConcentration.clusterBootstrapPValueByGroup, byGroupDefault.pValue);
    assert.equal(summary.riskConcentration.concurrency.nTrades, 3);
    assert.equal(summary.riskConcentration.tickerDependence.nTickers, 1);
    assert.ok(summary.riskConcentration.note.length > 0);
  });

  it('T2-sexies: criteri pre-registrati calcolabili — differenza appaiata e leave-one-session-out', () => {
    const dates = ['2026-11-05', '2026-11-06', '2026-11-09', '2026-11-10'];
    const control = dates.map((date, i) => mkRecord(`c-${i}`, date, 0.1));
    const better = dates.map((date, i) => mkRecord(`v-${i}`, date, 0.5));
    const paired = computeShadowV2PairedSessionDifference(control, better, {
      pick: (r) => r.rNet,
      iterations: 500,
      seed: 11,
    });
    assert.equal(paired.nSessions, 4);
    assert.equal(paired.nControlTrades, 4);
    assert.equal(paired.nVariantTrades, 4);
    assert.equal(paired.meanDifference, 0.4);
    assert.equal(paired.sessionsBetter, 4);
    assert.equal(paired.sessionsWorse, 0);
    assert.ok(paired.ci95 != null && paired.ci95[0] > 0, 'differenza costante positiva: IC tutto sopra 0');

    // Una sessione in cui il ramo peggiora: l'IC non sta piu' tutto sopra 0.
    const mixedVariant = dates.map((date, i) => mkRecord(`m-${i}`, date, i === 2 ? -0.3 : 0.5));
    const mixed = computeShadowV2PairedSessionDifference(control, mixedVariant, {
      pick: (r) => r.rNet,
      iterations: 500,
      seed: 11,
    });
    assert.equal(mixed.sessionsWorse, 1);
    assert.equal(mixed.meanDifference, 0.2);
    assert.ok(mixed.ci95 != null && mixed.ci95[0] < 0, 'con una sessione negativa l\'IC deve includere lo zero');

    // Le sessioni presenti in un solo ramo non entrano nella differenza appaiata.
    const extraControl = [...control, mkRecord('extra', '2026-11-11', 9)];
    const stillFour = computeShadowV2PairedSessionDifference(extraControl, better, {
      pick: (r) => r.rNet,
      iterations: 200,
      seed: 12,
    });
    assert.equal(stillFour.nSessions, 4);
    assert.equal(stillFour.meanDifference, 0.4);

    // Con meno di 3 sessioni comuni l'intervallo e' null, non zero: non e' un criterio superato.
    const few = computeShadowV2PairedSessionDifference(control.slice(0, 2), better.slice(0, 2), {
      pick: (r) => r.rNet,
    });
    assert.equal(few.meanDifference, 0.4);
    assert.equal(few.ci95, null);

    // IC a cluster di un singolo ramo: stessa funzione di bootstrap del modulo.
    const singleArm = computeShadowV2ClusterMeanCi95(control, (r) => r.rNet, {
      iterations: 500,
      seed: 11,
    });
    assert.deepEqual(singleArm, [0.1, 0.1]);
    assert.equal(
      computeShadowV2ClusterMeanCi95(control.slice(0, 2), (r) => r.rNet),
      null,
      'sotto 3 sessioni l\'intervallo non esiste, non vale zero'
    );

    // Leave-one-session-out: un vantaggio che sparisce togliendo la sessione migliore.
    const fragile = [1.0, -0.1, -0.1].map((value, i) => mkRecord(`l-${i}`, dates[i], value));
    const loo = computeShadowV2LeaveOneSessionOut(fragile, (r) => r.rNet);
    assert.equal(loo.nSessions, 3);
    assert.equal(loo.mean, 0.2667);
    assert.equal(loo.bestSessionDate, '2026-11-05');
    assert.equal(loo.meanWithoutBestSession, -0.1);
    assert.equal(loo.allSessionsRemovedPositive, false);
    assert.match(loo.note, /dipende da quella sessione/);

    // Stesso ordine di grandezza ma distribuito: il vantaggio regge alla rimozione.
    const stable = computeShadowV2LeaveOneSessionOut(
      [0.5, 0.4, -0.2, 0.3].map((value, i) => mkRecord(`s-${i}`, dates[i], value)),
      (r) => r.rNet
    );
    assert.equal(stable.bestSessionDate, '2026-11-05');
    assert.equal(stable.meanWithoutBestSession, 0.1667);
    assert.equal(stable.allSessionsRemovedPositive, true);

    const empty = computeShadowV2LeaveOneSessionOut([], (r) => r.rNet);
    assert.equal(empty.nSessions, 0);
    assert.equal(empty.allSessionsRemovedPositive, null);
  });

  it('T2-octies: valutazione unica dei criteri condivisa da dedupe, US SHORT e cap', () => {
    const totals = computeShadowV2ArmTotals(
      [mkRecord('a', '2026-11-05', 0.4), mkRecord('b', '2026-11-06', -0.2)],
      (r) => r.rNet
    );
    assert.deepEqual(totals, { n: 2, sessions: 2, mean: 0.1, sum: 0.2 });
    assert.equal(computeShadowV2ArmTotals([], (r) => r.rNet).mean, null);

    // Un criterio non calcolabile blocca il verdetto, qualunque sia il resto.
    const notCalculable = evaluateShadowV2Rule({
      criteria: { meanPerTradeBetter: true, ci95DifferenceAboveZero: null },
      sampleSufficient: true,
      comparable: true,
    });
    assert.equal(notCalculable.decisionPossible, false);
    assert.equal(notCalculable.allCriteriaMet, false);
    assert.equal(notCalculable.verdict, 'non valutabile');

    // Ramo non comparabile (zero record su un lato): nemmeno la media esiste.
    const notComparable = evaluateShadowV2Rule({
      criteria: { meanPerTradeBetter: true, ci95DifferenceAboveZero: true },
      sampleSufficient: true,
      comparable: false,
    });
    assert.equal(notComparable.verdict, 'non valutabile');

    // Campione sotto i minimi: i criteri possono essere tutti veri, la conferma no.
    const insufficient = evaluateShadowV2Rule({
      criteria: { enoughTrades: false, ci95AboveZero: true },
      sampleSufficient: false,
      comparable: true,
    });
    assert.equal(insufficient.decisionPossible, true);
    assert.equal(insufficient.allCriteriaMet, false);
    assert.equal(insufficient.verdict, 'campione insufficiente');

    const rejected = evaluateShadowV2Rule({
      criteria: { meanPerTradeBetter: true, sumNetNotLower: false },
      sampleSufficient: true,
      comparable: true,
    });
    assert.equal(rejected.decisionPossible, true);
    assert.equal(rejected.allCriteriaMet, false);
    assert.equal(rejected.verdict, 'respinta');

    const confirmed = evaluateShadowV2Rule({
      criteria: { meanPerTradeBetter: true, sumNetNotLower: true },
      sampleSufficient: true,
      comparable: true,
    });
    assert.equal(confirmed.allCriteriaMet, true);
    assert.equal(confirmed.verdict, 'confermata');
  });

  it('T2-septies: verdetto — campione insufficiente non e una confutazione', () => {
    // Criteri non stimabili: nessun verdetto, qualunque sia il resto.
    assert.equal(
      shadowV2Verdict({ evaluable: false, sampleSufficient: false, allCriteriaMet: false }),
      'non valutabile'
    );
    assert.equal(
      shadowV2Verdict({ evaluable: false, sampleSufficient: true, allCriteriaMet: true }),
      'non valutabile'
    );
    // IC calcolabile ma campione sotto i minimi: assenza di prova, non respinta.
    assert.equal(
      shadowV2Verdict({ evaluable: true, sampleSufficient: false, allCriteriaMet: false }),
      'campione insufficiente'
    );
    assert.equal(
      shadowV2Verdict({ evaluable: true, sampleSufficient: false, allCriteriaMet: true }),
      'campione insufficiente'
    );
    assert.equal(
      shadowV2Verdict({ evaluable: true, sampleSufficient: true, allCriteriaMet: false }),
      'respinta'
    );
    assert.equal(
      shadowV2Verdict({ evaluable: true, sampleSufficient: true, allCriteriaMet: true }),
      'confermata'
    );
  });

  it('T2-bis: la variante scelta e scritta su ogni record, controllo compreso', () => {
    const { bars, lastClosedBarEndMs } = buildDirectionalSeries('LONG');
    const variantRecs = evaluateShadowV2OnBars('NVDA', 'US', bars, {
      nowMs: lastClosedBarEndMs,
      variant: { id: 'target-1.0', targetR: 1.0, verticalBars: 18, capLeverage: false },
    });
    assert.ok(variantRecs.length > 0);
    assert.ok(variantRecs.every((rec) => rec.variantId === 'target-1.0'));
    const controlRecs = evaluateShadowV2OnBars('NVDA', 'US', bars, { nowMs: lastClosedBarEndMs });
    assert.ok(controlRecs.every((rec) => rec.variantId === 'control'));
  });

  it('T3: barriera tripla pessimistica — Stop vince su Target nella stessa barra, gap su apertura blocca o fa KO_HIT', () => {
    const { bars } = buildDirectionalSeries('LONG');
    const entryBarIdx = bars.length - 2;

    // Modifica barra di ingresso per toccare sia high molto alto (sopra T1) sia low molto basso (sotto structuralStop)
    const poisoned = bars.map((b, idx) =>
      idx === entryBarIdx
        ? { ...b, h: b.o + 15.0, l: b.o - 15.0, c: b.o + 5.0 } // tocca BOTH stop/KO e Target nella stessa barra!
        : b
    );

    const recs = evaluateShadowV2OnBars('NVDA', 'US', poisoned, {
      nowMs: poisoned[poisoned.length - 1].t + SHADOW_V2_BAR_MS,
    });
    const last = recs[recs.length - 1];
    assert.ok(last, 'Record deve esistere');
    assert.notEqual(last.outcome, 'TARGET_1', 'Con violazione Stop e Target sulla stessa barra non puo vincere TARGET_1');
    assert.ok(last.outcome === 'KO_HIT' || last.outcome === 'STOP', `Esito pessimistico atteso KO_HIT/STOP, ricevuto ${last.outcome}`);
    assert.ok((last.rGross ?? 0) < 0);

    // Verifica selectShadowV2KoLeverage: rispetta distanza sicurezza dKO >= 1.25 * dS
    const ko = selectShadowV2KoLeverage(100, 98.5, 0.4, 'LONG'); // dS = 1.5 (1.5%), minDist = 1.875% -> 1/25 = 4% -> leva 25 ok
    assert.equal(ko.leverage, 25);
    assert.equal(ko.barrier, 96);
    const tooTight = selectShadowV2KoLeverage(100, 80, 1.0, 'LONG'); // dS = 20% -> nemmeno leva 5 (20%) copre 1.25*20% = 25%
    assert.equal(tooTight.leverage, null);
    assert.equal(tooTight.reason, 'KO_BARRIER_TOO_CLOSE');
  });

  it('T4: summarizeShadowV2 onesto su DSR e Cluster Bootstrap (null quando cluster < 2 o n < 5)', () => {
    const { bars, lastClosedBarEndMs } = buildDirectionalSeries('LONG');
    const oneTrade = evaluateShadowV2OnBars('NVDA', 'US', bars, { nowMs: lastClosedBarEndMs });
    const summaryOne = summarizeShadowV2(oneTrade);
    assert.equal(summaryOne.dsr, null, 'Con n < 5 il DSR non va inventato');
    assert.equal(summaryOne.clusterBootstrapPValue, null, 'Con < 2 cluster giornalieri il bootstrap non va calcolato');
    assert.ok(summaryOne.limitations.length >= 3);
  });

  it('T5: fix calculateOrbFromIntradayBars su serie 60d — barre storiche rotte e pre-market null non corrompono ORB di oggi', () => {
    // Simuliamo giorno 2026-11-06 US: apertura 14:30 UTC (09:30 NY)
    const todayOpen = Date.UTC(2026, 10, 6, 14, 30);
    const yesterdayOpen = Date.UTC(2026, 10, 5, 14, 30);

    const bars = [
      // Barra corrotta di IERI (high < low) che prima del fix avvelenava tutto lo storico ORB!
      { timestamp: Math.floor(yesterdayOpen / 1000), open: 90, high: 88, low: 92, close: 89, volume: 1000 },
      // Placeholder null pre-market di oggi alle 08:00 NY (13:00 UTC)
      { timestamp: Math.floor((todayOpen - 90 * 60_000) / 1000), open: null as unknown as number, high: null as unknown as number, low: null as unknown as number, close: null as unknown as number, volume: 0 },
      // 3 barre ORB regolari valide di OGGI (09:30, 09:35, 09:40 NY)
      { timestamp: Math.floor(todayOpen / 1000), open: 100, high: 102, low: 99.5, close: 101, volume: 50_000 },
      { timestamp: Math.floor((todayOpen + 5 * 60_000) / 1000), open: 101, high: 103, low: 100.5, close: 102.5, volume: 45_000 },
      { timestamp: Math.floor((todayOpen + 10 * 60_000) / 1000), open: 102.5, high: 103.5, low: 101.8, close: 103.0, volume: 40_000 },
    ];

    const orb = calculateOrbFromIntradayBars(bars, 'US', new Date(todayOpen + 20 * 60_000), 'LONG');
    assert.equal(orb.orbHigh, 103.5);
    assert.equal(orb.orbLow, 99.5);
  });

  it('T6: zero benchmark inventati in Audit Report, Seasonality e IV Gauge', () => {
    // 6a. generateFilteringAuditReport: rvol null -> RVOL_INSUFFICIENT (nessun 1.0x inventato) + secondo qualificato non etichettato CUTOFF_PASSED
    const makeQuote = (ticker: string, price: number, rvol: number | null, gapPercent: number): RawQuoteData => ({
      ticker,
      name: ticker,
      market: 'US',
      currency: 'USD',
      prevClose: price / (1 + gapPercent / 100),
      currentPrice: price,
      preMarketPrice: price,
      prevHigh: price + 1,
      prevLow: price - 1,
      preMarketHigh: null,
      preMarketLow: null,
      avgVolume20d: 1_000_000,
      preMarketVolume: null,
      atr14: 2.0,
      gapPercent,
      rvol,
      rsi5m: 58,
      setupIndicators: {
        barsUsed: 40,
        priorSessionsUsed: 2,
        rangeUsed: '5d',
        atr: { status: 'OK', reason: null, value: 0.45 },
        supertrend: { status: 'OK', reason: null, direction: 1, barsSinceFlip: 4, value: price - 1.5 },
        adx: { status: 'OK', reason: null, value: 28, plusDI: 30, minusDI: 12 },
        stochRsi: { status: 'OK', reason: null, k: 65, d: 55, lastCross: 'LONG', barsSinceCross: 2 },
        psar: { status: 'OK', reason: null, direction: 1, value: price - 1.2, barsSinceFlip: 4 },
      },
      timestamp: new Date().toISOString(),
      source: 'test',
    });

    const qNoRvol = makeQuote('NORVOL', 100, null, 3.0);
    const qTop1 = makeQuote('TOP1', 100, 2.5, 4.0);
    const qTop2 = makeQuote('TOP2', 100, 2.4, 3.8);

    const fakeScore = {
      gapScore: 20,
      rvolScore: 20,
      liquidityScore: 15,
      futuresScore: 10,
      levelScore: 10,
      total: 80,
      details: [],
      veto: null,
      warmupIncomplete: false,
    };
    const top1Scored: ScoredCandidate = {
      quote: qTop1,
      score: fakeScore,
      rank: 1,
    };

    const audit = generateFilteringAuditReport(
      [qNoRvol, qTop1, qTop2],
      { topEU: null, topUS: top1Scored },
      { EU: 0.2, US: 0.3 },
      DEFAULT_SYSTEM_PARAMETERS,
      {},
      true,
      new Date(Date.UTC(2026, 10, 6, 15, 0)) // 10:00 NY (finestra US attiva)
    );

    const noRvolEntry = audit.excludedList.find((e) => e.ticker === 'NORVOL');
    assert.ok(noRvolEntry, 'Ticker con rvol null deve comparire negli esclusi');
    assert.equal(noRvolEntry.primaryReasonCategory, 'RVOL_INSUFFICIENT');

    // TOP2 con score 80, RVOL 2.4, gap 3.8 è qualificato anche se secondo: non deve finire in CUTOFF_PASSED!
    const top2Excluded = audit.excludedList.find((e) => e.ticker === 'TOP2');
    assert.equal(top2Excluded, undefined, 'Secondo ticker qualificato non deve mai essere scartato con motivo CUTOFF_PASSED');
    assert.equal(audit.qualifiedCount, 2);

    // 6b. Seasonality con 0 trade -> 0 e INSUFFICIENT_DATA (solo pausa pranzo strutturale 11:30-14:30 resta CHOP_RISK con 0 metriche), nessun benchmark inventato (62.0 / 1.5)
    const seas = calculateIntradaySeasonality([]);
    assert.equal(seas.isJournalDataAvailable, false);
    assert.equal(seas.averageWinRate, 0);
    assert.ok(
      seas.hourlySlots.every(
        (s) =>
          s.winRate === 0 &&
          s.profitFactor === 0 &&
          (s.slotKey === '11:30 - 14:30' ? s.status === 'CHOP_RISK' : s.status === 'INSUFFICIENT_DATA')
      )
    );

    // 6c. IV Metrics senza HV30/ATR14 -> dataAvailable: false (nessun 22.0 / 22.5 inventato)
    const ivMissing = calculateImpliedVolatilityMetrics({ ...qTop1, atr14: null, historicalVolatility30d: null, impliedVolatility: null });
    assert.equal(ivMissing.dataAvailable, false);
    assert.equal(ivMissing.impliedVol, 0);
    assert.equal(ivMissing.avg30dVol, 0);
  });

  it('T7: isolamento rigoroso — nessuna importazione di shadowAlgorithms o ai_knowledge_rules in Shadow V2', () => {
    const v2Source = fs.readFileSync(fileURLToPath(new URL('../../knowledge/shadowV2.ts', import.meta.url)), 'utf8');
    const collectorSource = fs.readFileSync(fileURLToPath(new URL('../../server/shadowV2Collector.ts', import.meta.url)), 'utf8');
    assert.equal(v2Source.includes('shadowAlgorithms'), false);
    assert.equal(v2Source.includes('ai_knowledge_rules'), false);
    assert.equal(collectorSource.includes('shadowAlgorithms'), false);
    assert.equal(collectorSource.includes('ai_knowledge_rules'), false);
  });

  it('T8: pipeline end-to-end collector su disco temporaneo -> getShadowLatest -> ShadowResearchPanel', async () => {
    const os = await import('node:os');
    const path = await import('node:path');
    const React = await import('react');
    const { renderToStaticMarkup } = await import('react-dom/server');
    const {
      clearShadowV2BarsForTest,
      observeShadowV2Scan,
      recordClosedBarsForShadowV2,
    } = await import('../../server/shadowV2Collector');
    const { getShadowLatest } = await import('../../server/shadowRoute');
    const { ShadowResearchPanel } = await import('../../components/ShadowResearchPanel');

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-v2-e2e-'));
    try {
      clearShadowV2BarsForTest();
      const { bars, lastClosedBarEndMs } = buildDirectionalSeries('LONG');
      recordClosedBarsForShadowV2('NVDA', 'US', bars, lastClosedBarEndMs);

      const summary = observeShadowV2Scan([{ ticker: 'NVDA', market: 'US' }], tmpRoot, lastClosedBarEndMs);
      assert.ok(summary && summary.nSignals >= 1, 'Collector deve persistere summary.json');
      assert.ok(fs.existsSync(path.join(tmpRoot, 'artifacts/shadow_v2/signals.jsonl')));
      assert.ok(fs.existsSync(path.join(tmpRoot, 'artifacts/shadow_v2/summary.json')));

      const resp = getShadowLatest({
        fs: {
          existsSync: (p) => fs.existsSync(p),
          readFileSync: (p, e) => fs.readFileSync(p, e),
          readdirSync: (p) => fs.readdirSync(p),
        },
        artifactDir: path.join(tmpRoot, 'artifacts'),
        registryPath: path.join(tmpRoot, 'registry/ai_registry.jsonl'),
        deathcheckPath: path.join(tmpRoot, 'artifacts/ai_deathcheck.json'),
        flags: { SETUP_SELECTOR_LIVE: 'off', STALENESS_USE_MARKET_TS: 'off' },
      });

      assert.equal(resp.status, 200);
      assert.ok(resp.body.shadowV2 != null, 'getShadowLatest deve propagare shadowV2 anche se shadow V1 assente');

      const html = renderToStaticMarkup(React.createElement(ShadowResearchPanel, { data: resp.body as never }));
      assert.ok(html.includes('data-section="shadow-v2"'));
      assert.ok(html.includes('NVDA'));
      assert.ok(html.includes('TARGET_1'));
    } finally {
      clearShadowV2BarsForTest();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('T9: bootstrap sign-flip deterministico a parità di input e seed', () => {
    const recs = [
      mkRecord('a', '2026-11-05', 0.9),
      mkRecord('b', '2026-11-05', 0.1),
      mkRecord('c', '2026-11-06', -0.4),
      mkRecord('d', '2026-11-07', 0.7),
      mkRecord('e', '2026-11-08', -0.2),
      mkRecord('f', '2026-11-09', 0.3),
    ];
    const first = clusterBootstrapSignFlipPValue(recs);
    const second = clusterBootstrapSignFlipPValue(recs);
    assert.equal(first.pValue, second.pValue);
    // 'a' e 'b' cadono lo stesso giorno: i cluster sono 5 sessioni distinte, non 6 record.
    assert.equal(first.nDayClusters, 5);
    assert.ok(first.pValue != null && first.pValue > 0 && first.pValue <= 1);

    // Il generatore è deterministico: due istanze con lo stesso seed danno la stessa sequenza.
    const g1 = mulberry32(SHADOW_V2_HYPOTHESES.BOOTSTRAP_SEED);
    const g2 = mulberry32(SHADOW_V2_HYPOTHESES.BOOTSTRAP_SEED);
    const seq1 = Array.from({ length: 50 }, () => g1());
    const seq2 = Array.from({ length: 50 }, () => g2());
    assert.deepEqual(seq1, seq2);
    assert.equal(new Set(seq1).size, 50, 'Nessuna collisione su 50 estrazioni consecutive');
  });

  it('T10: i segni del bootstrap sono bilanciati (|media| < 0.1 su 2000 estrazioni)', () => {
    const rng = mulberry32(SHADOW_V2_HYPOTHESES.BOOTSTRAP_SEED);
    const n = 2000;
    let sum = 0;
    for (let i = 0; i < n; i++) sum += rng() < 0.5 ? 1 : -1;
    const mean = sum / n;
    assert.ok(Math.abs(mean) < 0.1, `media dei segni = ${mean}`);
  });

  it('T11: nessuna alternanza forzata — autocorrelazione lag-1 dei segni |r| < 0.1', () => {
    const rng = mulberry32(SHADOW_V2_HYPOTHESES.BOOTSTRAP_SEED);
    const n = 2000;
    const signs: number[] = [];
    for (let i = 0; i < n; i++) signs.push(rng() < 0.5 ? 1 : -1);
    const mean = signs.reduce((a, b) => a + b, 0) / n;
    let num = 0;
    let den = 0;
    for (let i = 0; i < n; i++) {
      const d = signs[i] - mean;
      den += d * d;
      if (i > 0) num += d * (signs[i - 1] - mean);
    }
    const r = num / den;
    assert.ok(Math.abs(r) < 0.1, `autocorrelazione lag-1 = ${r}`);
  });

  it('T12: dati nulli simmetrici attorno a 0 — il p-value non è estremo (> 0.05)', () => {
    const recs: ShadowV2Record[] = [];
    for (let d = 0; d < 20; d++) {
      recs.push(mkRecord(`n${d}`, `2026-11-${String(d + 1).padStart(2, '0')}`, d % 2 === 0 ? 0.5 : -0.5));
    }
    const { pValue, nDayClusters } = clusterBootstrapSignFlipPValue(recs);
    assert.equal(nDayClusters, 20);
    assert.ok(pValue != null && pValue > 0.05, `p-value su dati nulli = ${pValue}`);
  });

  it('T13: effetto positivo netto e coerente su molti cluster — p-value < 0.05', () => {
    const recs: ShadowV2Record[] = [];
    for (let d = 0; d < 20; d++) {
      recs.push(mkRecord(`p${d}`, `2026-11-${String(d + 1).padStart(2, '0')}`, 1.0));
    }
    const { pValue, nDayClusters } = clusterBootstrapSignFlipPValue(recs);
    assert.equal(nDayClusters, 20);
    assert.ok(pValue != null && pValue < 0.05, `p-value su effetto reale = ${pValue}`);
  });

  it('T14: riallinea summary.json desincronizzato (nSignals: 0) con signals.jsonl anche se changed=false', async () => {
    const os = await import('node:os');
    const path = await import('node:path');
    const {
      clearShadowV2BarsForTest,
      observeShadowV2Scan,
      syncShadowV2SummaryFromDisk,
    } = await import('../../server/shadowV2Collector');

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-v2-sync-'));
    try {
      clearShadowV2BarsForTest();
      const outDir = path.join(tmpRoot, 'artifacts', 'shadow_v2');
      fs.mkdirSync(outDir, { recursive: true });
      const rec = mkRecord('sync-1', '2026-11-12', 1.2);
      fs.writeFileSync(path.join(outDir, 'signals.jsonl'), `${JSON.stringify(rec)}\n`, 'utf8');
      fs.writeFileSync(
        path.join(outDir, 'summary.json'),
        JSON.stringify({ nSignals: 0, nResolved: 0, nOpen: 0, nPendingOpen: 0, nBlocked: 0, nSessions: 0 }),
        'utf8'
      );

      // observeShadowV2Scan senza nuove barre (changed=false) deve comunque rigenerare summary.json
      const afterObserve = observeShadowV2Scan([], tmpRoot, Date.UTC(2026, 10, 17, 12, 0));
      assert.equal(afterObserve?.nSignals, 1);
      const onDisk = JSON.parse(fs.readFileSync(path.join(outDir, 'summary.json'), 'utf8'));
      assert.equal(onDisk.nSignals, 1);
      assert.equal(onDisk.nResolved, 1);

      // Idem syncShadowV2SummaryFromDisk
      fs.writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify({ nSignals: 0 }), 'utf8');
      const synced = syncShadowV2SummaryFromDisk(tmpRoot, Date.UTC(2026, 10, 17, 12, 0));
      assert.equal(synced?.nSignals, 1);
      const onDisk2 = JSON.parse(fs.readFileSync(path.join(outDir, 'summary.json'), 'utf8'));
      assert.equal(onDisk2.nSignals, 1);
    } finally {
      clearShadowV2BarsForTest();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('T15: Shadow V2 calcola esperimenti A/B (trailBe120m + sizing 2.5k + filtro costi) e persiste le barre su disco al riavvio', async () => {
    const os = await import('node:os');
    const path = await import('node:path');
    const {
      clearShadowV2BarsForTest,
      loadShadowV2BarsFromDisk,
      observeShadowV2Scan,
      recordClosedBarsForShadowV2,
    } = await import('../../server/shadowV2Collector');

    const { bars, lastClosedBarEndMs } = buildDirectionalSeries('LONG');
    const recs = evaluateShadowV2OnBars('NVDA', 'US', bars, { nowMs: lastClosedBarEndMs });
    const resolved = recs.filter((r) => r.status === 'RESOLVED');
    assert.ok(resolved.length >= 1);
    assert.ok(resolved[0].altOutcomes?.trailBe120m, 'altOutcomes.trailBe120m deve essere popolato sui risolti');

    const sum = summarizeShadowV2(recs, '2026-11-06T16:00:00.000Z');
    assert.ok(sum.experiments, 'experiments deve essere definito');
    assert.equal(sum.experiments.length, 4);
    assert.deepEqual(
      sum.experiments.map((e) => e.id),
      ['BASE_1K', 'CAPITAL_2500', 'COST_AWARE_FILTER', 'TRAIL_BE_120M']
    );
    const expCap = sum.experiments.find((e) => e.id === 'CAPITAL_2500')!;
    const expBase = sum.experiments.find((e) => e.id === 'BASE_1K')!;
    assert.ok((expCap.meanRNet ?? 0) > (expBase.meanRNet ?? 0), 'sizing €2.500 migliora il R netto riducendo incidenza fee €2');

    // Verifica persistenza bars.json su disco + riavvio
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-v2-bars-'));
    try {
      clearShadowV2BarsForTest();
      recordClosedBarsForShadowV2('NVDA', 'US', bars, lastClosedBarEndMs);
      observeShadowV2Scan([], tmpRoot, lastClosedBarEndMs);

      const barsFile = path.join(tmpRoot, 'artifacts', 'shadow_v2', 'bars.json');
      assert.equal(fs.existsSync(barsFile), true, 'artifacts/shadow_v2/bars.json deve essere salvato');

      // Simula riavvio server svuotando RAM e ricaricando da disco
      clearShadowV2BarsForTest();
      const restoredCount = loadShadowV2BarsFromDisk(tmpRoot, lastClosedBarEndMs);
      assert.equal(restoredCount, 1);
      const parsedBarsFile = JSON.parse(fs.readFileSync(barsFile, 'utf8')) as {
        entries: Array<{ bars: unknown[] }>;
      };
      assert.equal(parsedBarsFile.entries[0]?.bars.length, bars.length);
    } finally {
      clearShadowV2BarsForTest();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  // Fixture: qui `target1Multiplier` vale 1.5 esplicitamente, mentre `TRADING_PARAMS.T1_R`
  // vale 1.6 (il default usato quando il moltiplicatore non viene passato). La differenza è
  // voluta: il test isola la classificazione del cost guard sulle soglie 25%/12% con un
  // target dichiarato, senza dipendere dal valore di config.
  it('T16: assessCostEfficiency classifica correttamente EROSIVE / HEAVY / OPTIMAL rispetto alla fee fissa €2', () => {
    const erosive = assessCostEfficiency({ riskEur: 5, target1Multiplier: 1.5 });
    assert.equal(erosive.status, 'EROSIVE');
    assert.equal(erosive.feeImpactR, 0.4);
    assert.equal(erosive.netTarget1R, 1.1);

    const heavy = assessCostEfficiency({ riskEur: 10, target1Multiplier: 1.5 });
    assert.equal(heavy.status, 'HEAVY');
    assert.equal(heavy.feeImpactR, 0.2);
    assert.equal(heavy.netTarget1R, 1.3);
    assert.equal(heavy.minRecommendedRiskEur, 20);

    const optimal = assessCostEfficiency({ riskEur: 25, target1Multiplier: 1.5 });
    assert.equal(optimal.status, 'OPTIMAL');
    assert.equal(optimal.feeImpactR, 0.08);
    assert.equal(optimal.netTarget1R, 1.42);
  });

  it('T17: Shadow V2 scarta tick disallineati da 5m, pulisce bars.json al load e bilancia recentSignals EU/US', async () => {
    const os = await import('node:os');
    const path = await import('node:path');
    const {
      clearShadowV2BarsForTest,
      loadShadowV2BarsFromDisk,
    } = await import('../../server/shadowV2Collector');

    const alignedTs = Date.UTC(2026, 10, 20, 14, 30, 0);
    const unalignedTs = alignedTs + 47_000;
    const filtered = filterClosedBarsV2(
      [
        makeBar(alignedTs, 100, 101, 99.5, 100.5, 1000),
        makeBar(unalignedTs, 100.5, 100.5, 100.5, 100.5, 0),
      ],
      alignedTs + SHADOW_V2_BAR_MS * 2
    );
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0].t, alignedTs);

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-v2-align-'));
    try {
      clearShadowV2BarsForTest();
      const barsFile = path.join(tmpRoot, 'artifacts', 'shadow_v2', 'bars.json');
      fs.mkdirSync(path.dirname(barsFile), { recursive: true });
      fs.writeFileSync(
        barsFile,
        JSON.stringify({
          version: 1,
          entries: [
            {
              ticker: 'ASML.AS',
              market: 'EU',
              updatedAt: alignedTs,
              bars: [
                makeBar(alignedTs, 700, 705, 699, 702, 500),
                makeBar(unalignedTs, 702, 702, 702, 702, 0),
              ],
            },
          ],
        }),
        'utf8'
      );
      const count = loadShadowV2BarsFromDisk(tmpRoot, alignedTs + SHADOW_V2_BAR_MS * 2);
      assert.equal(count, 1);
      const cleaned = JSON.parse(fs.readFileSync(barsFile, 'utf8')) as {
        entries: Array<{ bars: IndicatorBarInput[] }>;
      };
      assert.equal(cleaned.entries[0].bars.length, 1, 'bars.json deve essere ripulito dai tick spuri');
    } finally {
      clearShadowV2BarsForTest();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }

    // Verifica bilanciamento EU/US in recentSignals anche con molti segnali EU recenti
    const euMany = Array.from({ length: 25 }, (_, i) =>
      mkRecord(`eu-${i}`, '2026-11-20', 1.0)
    ).map((r, i) => ({ ...r, ticker: 'ENI.MI', market: 'EU' as const, signalBarTs: alignedTs + i * SHADOW_V2_BAR_MS }));
    const usFew = Array.from({ length: 5 }, (_, i) =>
      mkRecord(`us-${i}`, '2026-11-19', 1.0)
    ).map((r, i) => ({ ...r, ticker: 'NVDA', market: 'US' as const, signalBarTs: alignedTs - (i + 1) * SHADOW_V2_BAR_MS }));
    const balanced = summarizeShadowV2([...euMany, ...usFew], '2026-11-20T16:00:00.000Z');
    assert.equal(balanced.recentSignals.length, 25);
    assert.ok(balanced.recentSignals.some((r) => r.market === 'US'), 'i segnali US devono restare visibili in recentSignals');
  });
});
