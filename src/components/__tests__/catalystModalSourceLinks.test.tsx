/**
 * Punto 12 — i link alle fonti nel pannello del catalizzatore.
 *
 * Il server puo' restituire `fonti` con URL scartata (vuota): la card non deve
 * produrre `<a href="">` (che ricarica la pagina) ne' un `href` non http(s).
 * Render statico, nessun effetto di rete.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { CatalystModal } from '../CatalystModal';
import type { NewsItem, ScoredCandidate } from '../../types/radar';

const candidate = {
  quote: { ticker: 'ENI.MI', name: 'Eni', currency: 'EUR' },
  rank: 1,
} as unknown as ScoredCandidate;

function news(partial: Partial<NewsItem>): NewsItem {
  return {
    id: 'n1',
    title: 'Eni: commessa da 2 miliardi',
    summary: 'Contratto pluriennale.',
    source: 'Reuters',
    url: 'https://example.com/a',
    publishedAt: '2026-11-29T08:00:00.000Z',
    ...partial,
  } as NewsItem;
}

function render(items: NewsItem[]): string {
  return renderToStaticMarkup(
    <CatalystModal
      isOpen
      onClose={() => {}}
      candidate={candidate}
      news={items}
      catalyst={null}
      isLoading={false}
      onReanalyze={() => {}}
    />
  );
}

describe('CatalystModal — link alle fonti', () => {
  it('URL valida: il link c\'e\' ed e\' quello giusto', () => {
    const html = render([news({})]);
    assert.ok(html.includes('href="https://example.com/a"'));
    assert.ok(html.includes('Apri fonte notizia'));
  });

  it('URL vuota: nessun href vuoto e nessuna icona', () => {
    const html = render([news({ url: '' })]);
    assert.equal(html.includes('href=""'), false);
    assert.equal(html.includes('Apri fonte notizia'), false);
    // La notizia resta visibile: si perde il link, non il contenuto.
    assert.ok(html.includes('Eni: commessa da 2 miliardi'));
    assert.ok(html.includes('Reuters'));
  });

  it('URL non http(s): scartata, nessun href javascript:', () => {
    const html = render([news({ url: 'javascript:alert(1)' })]);
    assert.equal(html.includes('javascript:'), false);
    assert.equal(html.includes('href=""'), false);
    assert.ok(html.includes('Eni: commessa da 2 miliardi'));
  });
});
