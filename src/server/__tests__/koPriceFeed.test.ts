/**
 * Test del feed prezzi Knock-Out (Sprint 1: solo mock, nessuna rete).
 *
 * Il repo non usa vitest: qui si usa `node:test` come gli altri test.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { MockKOPriceFeed, createKOPriceFeed, defaultKOPriceFeed } from '../koPriceFeed';

test('MockKOPriceFeed.getPrice: bid < ask e spread positivo', async () => {
  const feed = new MockKOPriceFeed();
  const price = await feed.getPrice('ASML.AS', 600, 20);
  assert.ok(price.bid < price.ask, 'il bid deve stare sotto l ask');
  assert.ok(price.spread > 0, 'lo spread deve essere positivo');
});

test('MockKOPriceFeed.getPrice: bid e ask simmetrici sul mid price', async () => {
  const feed = new MockKOPriceFeed();
  const price = await feed.getPrice('ASML.AS', 600, 20);
  const mid = (price.bid + price.ask) / 2;
  assert.ok(Math.abs(price.bid - (mid - price.spread / 2)) < 0.001);
  assert.ok(Math.abs(price.ask - (mid + price.spread / 2)) < 0.001);
});

test('MockKOPriceFeed.getPrice: lo spread è circa lo 0,2% del mid price', async () => {
  const feed = new MockKOPriceFeed();
  const price = await feed.getPrice('ASML.AS', 600, 20);
  const mid = (price.bid + price.ask) / 2;
  const spreadPct = price.spread / mid;
  // toBeCloseTo(0.002, 3): differenza entro 0,0005.
  assert.ok(Math.abs(spreadPct - 0.002) < 0.0005, `spread ${spreadPct} non vicino a 0.002`);
});

test('MockKOPriceFeed.getPrice: stessa chiave, stessa reference (cache)', async () => {
  const feed = new MockKOPriceFeed();
  const first = await feed.getPrice('ASML.AS', 600, 20);
  const second = await feed.getPrice('ASML.AS', 600, 20);
  assert.equal(first, second, 'la cache deve restituire lo stesso oggetto');
});

test('MockKOPriceFeed.getPrice: barriere diverse danno prezzi diversi', async () => {
  const feed = new MockKOPriceFeed();
  const a = await feed.getPrice('ASML.AS', 600, 20);
  const b = await feed.getPrice('ASML.AS', 580, 20);
  assert.notEqual(a.bid, b.bid);
  assert.notEqual(a.ask, b.ask);
});

test('MockKOPriceFeed.getPrice: leve diverse danno prezzi diversi', async () => {
  const feed = new MockKOPriceFeed();
  const a = await feed.getPrice('ASML.AS', 600, 20);
  const b = await feed.getPrice('ASML.AS', 600, 15);
  assert.notEqual(a.bid, b.bid);
});

test('MockKOPriceFeed.getPrice: source MOCK e timestamp nell intervallo della chiamata', async () => {
  const feed = new MockKOPriceFeed();
  const before = Date.now();
  const price = await feed.getPrice('ASML.AS', 600, 20);
  const after = Date.now();
  assert.equal(price.source, 'MOCK');
  assert.ok(price.timestamp >= before);
  assert.ok(price.timestamp <= after);
});

test('MockKOPriceFeed.getPrices: un prezzo per ogni ticker', async () => {
  const feed = new MockKOPriceFeed();
  const prices = await feed.getPrices(
    ['ASML.AS', 'SAP.DE', 'AAPL'],
    [600, 180, 170],
    [20, 15, 10]
  );
  assert.equal(prices.length, 3);
  for (const price of prices) {
    assert.equal(typeof price.bid, 'number');
    assert.equal(typeof price.ask, 'number');
    assert.equal(typeof price.spread, 'number');
  }
});

test('MockKOPriceFeed.getPrices: array di lunghezza diversa -> errore', async () => {
  const feed = new MockKOPriceFeed();
  await assert.rejects(
    () => feed.getPrices(['ASML.AS'], [600, 580], [20]),
    /Arrays length mismatch/
  );
});

test('MockKOPriceFeed.getPrices: ogni prezzo porta il suo ticker', async () => {
  const feed = new MockKOPriceFeed();
  const prices = await feed.getPrices(['ASML.AS', 'SAP.DE'], [600, 180], [20, 15]);
  assert.equal(prices[0].ticker, 'ASML.AS');
  assert.equal(prices[1].ticker, 'SAP.DE');
});

test('MockKOPriceFeed.setMockPrice: sostituisce il prezzo calcolato', async () => {
  const feed = new MockKOPriceFeed();
  feed.setMockPrice('ASML.AS', 600, 20, 5.0, 5.1);
  const price = await feed.getPrice('ASML.AS', 600, 20);
  assert.equal(price.bid, 5.0);
  assert.equal(price.ask, 5.1);
  assert.equal(price.spread, 0.1);
});

test('MockKOPriceFeed.clearCache: la chiamata dopo svuota la cache è un oggetto nuovo', async () => {
  const feed = new MockKOPriceFeed();
  const first = await feed.getPrice('ASML.AS', 600, 20);
  feed.clearCache();
  const second = await feed.getPrice('ASML.AS', 600, 20);
  assert.notEqual(first, second);
});

test('createKOPriceFeed: restituisce un MockKOPriceFeed nuovo a ogni chiamata', () => {
  const first = createKOPriceFeed();
  const second = createKOPriceFeed();
  assert.ok(first instanceof MockKOPriceFeed);
  assert.ok(second instanceof MockKOPriceFeed);
  assert.notEqual(first, second);
});

test('defaultKOPriceFeed: singleton di tipo MockKOPriceFeed', () => {
  assert.ok(defaultKOPriceFeed instanceof MockKOPriceFeed);
});
