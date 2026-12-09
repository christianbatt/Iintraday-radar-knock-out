/**
 * Eventi e valore delle notizie: cluster, conferma, etichetta deterministica.
 *
 * Sono le regole che decidono cosa il feed mostra come "una notizia", cosa è
 * confermato e quanto vale. Qui si verifica che non inventino nulla: niente
 * data, niente notizia; un'indiscrezione non diventa confermata perché due
 * siti la copiano; l'AI non può superare la soglia di confidenza bassa.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  NEWS_FLASH_MAX_MINUTES,
  canonicalNewsUrl,
  clusterNewsItems,
  hasRumorLanguage,
  isOfficialNewsSource,
  newsConfirmationState,
  newsFreshnessBand,
  newsTitleSimilarity,
} from '../newsEvent';
import {
  NEWS_AI_MIN_CONFIDENCE,
  classifyNewsSentiment,
  newsImpactScore,
  resolveNewsSentiment,
} from '../newsSentiment';

const NOW = Date.parse('2026-12-09T10:00:00.000Z');
const iso = (minutesAgo: number) => new Date(NOW - minutesAgo * 60_000).toISOString();

const item = (over: Record<string, unknown> = {}) => ({
  title: 'Intesa Sanpaolo: utile trimestrale in crescita del 12%',
  summary: 'La banca conferma la guidance sui ricavi.',
  source: 'Reuters',
  url: 'https://example.com/articolo',
  publishedAt: iso(10),
  ...over,
});

describe('eventi di notizie — freschezza e identificazione', () => {
  it('le bande di freschezza hanno bordi espliciti', () => {
    assert.equal(newsFreshnessBand(-5000), 'flash');
    assert.equal(newsFreshnessBand(NEWS_FLASH_MAX_MINUTES * 60_000), 'flash');
    assert.equal(newsFreshnessBand((NEWS_FLASH_MAX_MINUTES + 1) * 60_000), 'fresh');
    assert.equal(newsFreshnessBand(60 * 60_000), 'fresh');
    assert.equal(newsFreshnessBand(5 * 60 * 60_000), 'today');
    assert.equal(newsFreshnessBand(30 * 60 * 60_000), 'recent');
    assert.equal(newsFreshnessBand(80 * 60 * 60_000), 'stale');
    assert.equal(newsFreshnessBand(Number.NaN), 'stale');
  });

  it("l'URL canonica toglie tracce e barra finale, e rifiuta schemi non http", () => {
    assert.equal(
      canonicalNewsUrl('https://www.ansa.it/eni/2026/12/09/a.html?utm_source=rss&utm_medium=feed'),
      'www.ansa.it/eni/2026/12/09/a.html'
    );
    assert.equal(
      canonicalNewsUrl('https://example.com/a/?b=2&a=1'),
      'example.com/a?a=1&b=2'
    );
    assert.equal(canonicalNewsUrl('javascript:alert(1)'), null);
    assert.equal(canonicalNewsUrl('  '), null);
    assert.ok(newsTitleSimilarity('Eni vende asset in Norvegia', 'Eni vende gli asset in Norvegia') > 0.7);
    assert.ok(newsTitleSimilarity('Eni vende asset', 'Poste assume 200 portalettere') < 0.2);
  });

  it('un articolo senza data leggibile non entra nel feed', () => {
    const clusters = clusterNewsItems([item({ publishedAt: 'ieri mattina' })], { ticker: 'ISP.MI', nowMs: NOW });
    assert.equal(clusters.length, 0);
  });
});

describe('eventi di notizie — cluster e conferma', () => {
  it('lo stesso fatto da due fonti è un evento confermato', () => {
    const clusters = clusterNewsItems(
      [
        item({ source: 'Reuters', url: 'https://reuters.com/a', publishedAt: iso(12) }),
        item({ source: 'ANSA', url: 'https://ansa.it/a', publishedAt: iso(20) }),
      ],
      { ticker: 'ISP.MI', nowMs: NOW }
    );
    assert.equal(clusters.length, 1);
    assert.equal(clusters[0].items.length, 2);
    assert.deepEqual(clusters[0].sources, ['Reuters', 'ANSA']);
    assert.equal(clusters[0].confirmation, 'confirmed');
    assert.equal(clusters[0].ticker, 'ISP.MI');
  });

  it('due notizie diverse restano due eventi', () => {
    const clusters = clusterNewsItems(
      [
        item({ title: 'Enel: dividendo straordinario da 0,45 euro', source: 'Borsa News', url: 'https://borsanews.it/a' }),
        item({
          title: 'Enel: sciopero nei call center per il contratto',
          summary: 'I sindacati annunciano quattro ore di fermo.',
          source: 'Finanza Live',
          url: 'https://finanzalive.it/b',
        }),
      ],
      { ticker: 'ENEL.MI', nowMs: NOW }
    );
    assert.equal(clusters.length, 2);
    assert.ok(clusters.every((cluster) => cluster.confirmation === 'single_source'));
  });

  it("un'indiscrezione resta rumor anche se due testate la copiano", () => {
    const clusters = clusterNewsItems(
      [
        item({
          title: 'Leonardo starebbe preparando un\'acquisizione negli Stati Uniti',
          summary: 'Secondo fonti vicine alla trattativa, non confermata dall\'azienda.',
          source: 'Il Sole 24 Ore',
          url: 'https://sole24ore.com/a',
        }),
        item({
          title: 'Leonardo starebbe preparando un\'acquisizione negli Stati Uniti',
          summary: 'Secondo fonti vicine alla trattativa.',
          source: 'Milano Finanza',
          url: 'https://milanofinanza.it/a',
        }),
      ],
      { ticker: 'LDO.MI', nowMs: NOW }
    );
    assert.equal(clusters.length, 1);
    assert.equal(clusters[0].confirmation, 'rumor');
    assert.ok(hasRumorLanguage(clusters[0].lead));
  });

  it('un comunicato ufficiale conferma anche da solo', () => {
    const clusters = clusterNewsItems(
      [
        item({
          title: 'Eni: informativa privilegiata ai sensi dell\'art. 17 MAR',
          summary: 'Diffusione del comunicato tramite SDIR.',
          source: 'eMarket Storage',
          url: 'https://emarketstorage.it/a',
        }),
      ],
      { ticker: 'ENI.MI', nowMs: NOW }
    );
    assert.equal(clusters[0].confirmation, 'confirmed');
    assert.ok(isOfficialNewsSource('eMarket Storage'));
    assert.ok(isOfficialNewsSource('SEC EDGAR'));
    assert.equal(isOfficialNewsSource('Blog di finanza'), false);
  });

  it('la conferma non sale con una sola fonte e un testo condizionale la abbassa', () => {
    assert.equal(newsConfirmationState({ sources: ['Blog'] }), 'single_source');
    assert.equal(newsConfirmationState({ sources: ['Blog'], rumorLanguage: true }), 'rumor');
    assert.equal(newsConfirmationState({ sources: ['Blog', 'blog'], rumorLanguage: false }), 'single_source');
    assert.equal(newsConfirmationState({ sources: ['Blog'], hasPrimaryWire: true }), 'confirmed');
  });
});

describe('eventi di notizie — valore bullish, bearish, neutrale', () => {
  it('un upgrade con prezzo obiettivo alzato è bullish forte', () => {
    const verdict = classifyNewsSentiment(
      item({
        title: 'Intesa Sanpaolo: upgrade a buy, prezzo obiettivo alzato a 5,80 euro',
        summary: 'Gli analisti alzano il target price dopo i conti.',
      })
    );
    assert.equal(verdict.label, 'bullish');
    assert.equal(verdict.strength, 3);
    assert.ok(verdict.signals.length > 0);
    assert.equal(verdict.origin, 'deterministic');
  });

  it('un profit warning è bearish forte', () => {
    const verdict = classifyNewsSentiment(
      item({
        title: 'Stellantis: profit warning sul secondo semestre',
        summary: 'Il gruppo taglia la guidance sui margini.',
      })
    );
    assert.equal(verdict.label, 'bearish');
    assert.equal(verdict.strength, 3);
  });

  it('una rassegna di mercato resta neutrale anche con parole forti', () => {
    const verdict = classifyNewsSentiment(
      item({
        title: 'Borsa oggi: rassegna dei titoli da comprare dopo il downgrade di ieri',
        summary: 'Analisi tecnica con supporti e resistenze.',
      })
    );
    assert.equal(verdict.label, 'neutral');
    assert.equal(verdict.strength, 1);
    assert.match(verdict.reason, /rassegna/i);
  });

  it('segnali opposti non producono una direzione', () => {
    const verdict = classifyNewsSentiment(
      item({
        title: 'Enel: upgrade a buy ma indagine antitrust sui prezzi',
        summary: 'Gli analisti alzano il target price, l\'autorità apre un probe.',
      })
    );
    assert.equal(verdict.label, 'neutral');
  });

  it("l'AI corregge solo sopra la soglia di confidenza", () => {
    const deterministic = classifyNewsSentiment(
      item({ title: 'Eni: accordo pluriennale con un cliente industriale', summary: '' })
    );
    const low = resolveNewsSentiment(deterministic, {
      label: 'bearish',
      strength: 3,
      confidence: NEWS_AI_MIN_CONFIDENCE - 0.05,
    });
    assert.equal(low.label, deterministic.label);
    assert.equal(low.origin, 'deterministic');

    const high = resolveNewsSentiment(deterministic, {
      label: 'bearish',
      strength: 2,
      confidence: 0.8,
      reason: 'il cliente è in amministrazione controllata',
    });
    assert.equal(high.label, 'bearish');
    assert.equal(high.strength, 2);
    assert.equal(high.origin, 'ai');
    assert.match(high.reason, /amministrazione controllata/);
  });

  it('il valore cresce con forza e freschezza, e un rumor vale meno', () => {
    const strong = newsImpactScore({ label: 'bullish', strength: 3, ageMs: 2 * 60_000, confirmation: 'confirmed' });
    const late = newsImpactScore({ label: 'bullish', strength: 3, ageMs: 40 * 60 * 60_000, confirmation: 'confirmed' });
    const rumor = newsImpactScore({ label: 'bullish', strength: 3, ageMs: 2 * 60_000, confirmation: 'rumor' });
    const stale = newsImpactScore({ label: 'bullish', strength: 3, ageMs: 80 * 60 * 60_000, confirmation: 'confirmed' });
    const neutral = newsImpactScore({ label: 'neutral', strength: 3, ageMs: 2 * 60_000, confirmation: 'confirmed' });

    assert.equal(strong, 15);
    assert.ok(late < strong);
    assert.ok(rumor < strong);
    assert.equal(stale, 0);
    assert.equal(neutral, 0);
  });
});
