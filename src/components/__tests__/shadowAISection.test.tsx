import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ShadowAISection from '../ShadowAISection';
import { SHADOW_AI_SECTION, isShadowAiSectionEnabled } from '../../config/shadowAiSection';

describe('ShadowAISection — flag', () => {
  it('flag off: non renderizza nulla', () => {
    const out = renderToStaticMarkup(React.createElement(ShadowAISection, { flag: 'off' }));
    assert.equal(out, '');
  });

  it('flag on: renderizza sezione', () => {
    const out = renderToStaticMarkup(React.createElement(ShadowAISection, { flag: 'on', entries: [] }));
    assert.ok(out.includes('data-testid=\"shadow-ai-section\"'));
    assert.ok(out.includes('NON VALIDATO') === false || out.includes('shadow-ai-empty'));
  });
});

describe('ShadowAISection — flag di config', () => {
  it("default 'on' come deciso dall'utente", () => {
    assert.equal(SHADOW_AI_SECTION, 'on');
    assert.equal(isShadowAiSectionEnabled(), true);
    assert.equal(isShadowAiSectionEnabled('off'), false);
  });
});

describe('ShadowAISection — catalizzatore (2.4)', () => {
  it('mostra bande, alto-vs-zero, falsi veti e quota text-legacy con n visibile', () => {
    const out = renderToStaticMarkup(
      React.createElement(ShadowAISection, {
        flag: 'on',
        entries: [],
        calibration: {
          available: true,
          catalystLift: {
            matchedCatalysts: 6,
            verdict: 'insufficient',
            bands: [
              { band: '0', n: 3, meanRNet: -0.4 },
              { band: '8-15', n: 2, meanRNet: 1.1 },
            ],
            highVsZero: { nHigh: 2, nZero: 3, edgeRNet: 1.5, lower: 0.2, upper: 2.8, confidence: 0.95 },
            falseVetoes: { vetoed: 3, n: 1, sharePct: 33.3, meanRNet: 0.14 },
            vetoSourceMix: {
              vetoed: 3,
              deterministic: 1,
              llm: 1,
              textLegacy: 1,
              textLegacyPct: 33.3,
            },
          },
        },
      })
    );
    assert.ok(out.includes('shadow-ai-calibration-catalyst-bands'));
    assert.ok(out.includes('0 n=3'));
    assert.ok(out.includes('alto (8-15) vs zero'));
    assert.ok(out.includes('IC95% [0.2, 2.8]'));
    assert.ok(out.includes('n=2 vs 3'));
    assert.ok(out.includes('veti che avrebbero pagato'));
    assert.ok(out.includes('33.3'));
    assert.ok(out.includes('solo prosa (text-legacy)'));
  });
});

describe('ShadowAISection — nuovi casi', () => {
  it('flag off: non renderizza e non fa fetch', () => {
    let called = false;
    const fetchImpl = async () => {
      called = true;
      return { ok: true, json: async () => ({ entries: [] }) } as any;
    };
    const out = renderToStaticMarkup(
      React.createElement(ShadowAISection, { flag: 'off', fetchImpl })
    );
    assert.equal(out, '');
    assert.equal(called, false);
  });

  it('stato caricamento', () => {
    const out = renderToStaticMarkup(
      React.createElement(ShadowAISection, { flag: 'on', loading: true, entries: null })
    );
    assert.ok(out.includes('data-testid=\"shadow-ai-loading\"'));
  });

  it('stato errore', () => {
    const out = renderToStaticMarkup(
      React.createElement(ShadowAISection, { flag: 'on', error: 'boom', entries: null })
    );
    assert.ok(out.includes('data-testid=\"shadow-ai-error\"'));
    assert.ok(out.includes('boom'));
  });

  it('stato vuoto', () => {
    const out = renderToStaticMarkup(
      React.createElement(ShadowAISection, { flag: 'on', entries: [] })
    );
    assert.ok(out.includes('data-testid=\"shadow-ai-empty\"'));
  });

  it('stato dati: mostra NON VALIDATO e conteggi', () => {
    const out = renderToStaticMarkup(
      React.createElement(ShadowAISection, {
        flag: 'on',
        entries: [
          { id: '1', timestamp: 't', ticker: 'AAA', market: 'EU', direction: 'LONG', setup: 'X', aiOutcome: 'd', aiCategory: 'C', source: 'specialize', status: 'NON_VALIDATO', outcome: null, discarded: false, discardReason: null },
          { id: '2', timestamp: 't', ticker: 'BBB', market: 'US', direction: null, setup: 'Y', aiOutcome: 'e', aiCategory: 'D', source: 'desk', status: 'NON_VALIDATO', outcome: null, discarded: true, discardReason: 'shape: missing topic' },
        ],
      })
    );
    assert.ok(out.includes('NON VALIDATO'));
    assert.ok(out.includes('data-testid=\"shadow-ai-list\"'));
    assert.ok(out.includes('scartate: 1'));
    assert.ok(out.includes('esiti noti: 0'));
    assert.ok(out.includes('non valutate: 0'));
  });

  it('conteggio proposte non valutate dall\'LLM', () => {
    const out = renderToStaticMarkup(
      React.createElement(ShadowAISection, {
        flag: 'on',
        entries: [
          { id: '1', timestamp: 't', ticker: null, market: 'US', direction: null, setup: null, aiOutcome: null, aiCategory: null, source: 'desk', status: 'NON_VALIDATO', outcome: null, evaluated: false, discarded: true, discardReason: 'llm: nessuna direttiva restituita' },
          { id: '2', timestamp: 't', ticker: 'AAA', market: 'EU', direction: 'LONG', setup: 'X', aiOutcome: 'd', aiCategory: 'C', source: 'specialize', status: 'NON_VALIDATO', outcome: null, evaluated: true, discarded: false, discardReason: null },
        ],
      })
    );
    assert.ok(out.includes('non valutate: 1'));
    assert.ok(out.includes('scartate: 1'));
    assert.ok(out.includes('esiti noti: 0'));
  });
});