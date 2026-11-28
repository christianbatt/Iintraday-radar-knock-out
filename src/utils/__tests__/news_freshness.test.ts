/**
 * Test della freschezza delle notizie e del tetto del bonus (P11).
 *
 * Tutto puro: `nowMs` iniettato, nessuna rete, nessun file.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  filterRelevantFreshNews,
  formatNewsAge,
  hasNewsWithinHours,
  isIntradayMovingHeadline,
  mergeNewsByRecency,
  NEWS_BONUS_CEILING,
  NEWS_ENRICH_BACKOFF_MINUTES,
  NEWS_INTRADAY_AGE_HOURS,
  NEWS_MAX_AGE_HOURS,
  NEWS_TODAY_AGE_HOURS,
  newsAgeHours,
  newsBonusPolicy,
  newsEnrichmentCooldownMinutes,
  canForceNewsRefresh,
  shouldForceNewsRefresh,
  NEWS_FORCED_REFRESH_MIN_MINUTES,
  parseNewsRefreshFlag,
  newsRecencyBand,
} from '../newsFilter';

const NOW = Date.parse('2026-11-28T10:00:00.000Z');
const hoursAgo = (h: number) => new Date(NOW - h * 3_600_000).toISOString();

function item(over: Record<string, unknown> = {}) {
  return {
    title: 'Intesa Sanpaolo: upgrade a buy da Deutsche Bank',
    summary: 'Prezzo obiettivo alzato a 5,20 euro.',
    source: 'Reuters',
    url: 'https://example.com/a',
    publishedAt: hoursAgo(2),
    ...over,
  };
}

test('P11 freschezza: le bande hanno bordi inclusivi e dichiarati', () => {
  assert.equal(newsRecencyBand(0), 'intraday');
  assert.equal(newsRecencyBand(NEWS_INTRADAY_AGE_HOURS), 'intraday');
  assert.equal(newsRecencyBand(NEWS_INTRADAY_AGE_HOURS + 0.01), 'today');
  assert.equal(newsRecencyBand(NEWS_TODAY_AGE_HOURS), 'today');
  assert.equal(newsRecencyBand(NEWS_TODAY_AGE_HOURS + 0.01), 'recent');
  assert.equal(newsRecencyBand(NEWS_MAX_AGE_HOURS), 'recent');
  assert.equal(newsRecencyBand(NEWS_MAX_AGE_HOURS + 0.01), 'stale');
  assert.equal(newsRecencyBand(Number.POSITIVE_INFINITY), 'stale');
});

test('P11 eta: etichetta leggibile e null senza data', () => {
  assert.equal(newsAgeHours({ title: 'x' }, NOW), null);
  assert.equal(newsAgeHours({ title: 'x', publishedAt: 'non una data' }, NOW), null);
  assert.equal(formatNewsAge(null), 'età non dichiarata');
  assert.equal(formatNewsAge(0.5), '30 min');
  assert.equal(formatNewsAge(2.44), '2,4h');
  assert.equal(formatNewsAge(60), '2,5 giorni');
});

test('P11 importanza: solo gli eventi che muovono il prezzo contano', () => {
  assert.equal(isIntradayMovingHeadline(item()), true);
  assert.equal(isIntradayMovingHeadline(item({ title: 'Leonardo si aggiudica una commessa da 200 mln', summary: '' })), true);
  assert.equal(isIntradayMovingHeadline(item({ title: 'Stellantis alza la guidance 2026', summary: '' })), true);
  assert.equal(isIntradayMovingHeadline(item({ title: 'Banca, indagine della Consob sul titolo', summary: '' })), true);
  // Contesto, non catalizzatore.
  assert.equal(isIntradayMovingHeadline(item({ title: 'Rassegna stampa: i titoli da seguire oggi', summary: '' })), false);
  assert.equal(isIntradayMovingHeadline(item({ title: 'Analisi tecnica: Enel sopra la media mobile', summary: '' })), false);
  assert.equal(isIntradayMovingHeadline(null), false);
});

test('P11 rilevatore: conta solo il titolo, non il sommario', () => {
  // Il sommario delle news aggregate cita spesso "upgrade" di altri articoli.
  const summaryOnly = item({
    title: 'Enel, presentazione della nuova campagna commerciale',
    summary: 'Upgrade a buy e prezzo obiettivo alzato da Banca Akros.',
  });
  assert.equal(isIntradayMovingHeadline(summaryOnly), false);
  assert.equal(newsBonusPolicy([summaryOnly], NOW).hasIntradayMover, false);
  assert.equal(newsBonusPolicy([summaryOnly], NOW).ceiling, NEWS_BONUS_CEILING.intradayContext);
});

test('P11 rilevatore: "fine", "utili" e "fire" generici non alzano il tetto a 15', () => {
  const falsePositives = [
    'Enel: a fine giornata il titolo chiude poco mosso',
    'Strumenti utili per orientarsi nella Borsa di oggi',
    'Fire safety: nuove norme per gli impianti industriali',
    'Utili indicazioni dalla rassegna dei broker',
    'Il consiglio di amministrazione si riunisce a fine mese',
  ];
  for (const title of falsePositives) {
    const headline = item({ title, summary: '' });
    assert.equal(isIntradayMovingHeadline(headline), false, title);
    const policy = newsBonusPolicy([headline], NOW);
    assert.equal(policy.hasIntradayMover, false, title);
    assert.equal(policy.ceiling, NEWS_BONUS_CEILING.intradayContext, title);
  }

  // Gli eventi veri restano riconosciuti, comprese le accezioni corrette.
  const truePositives = [
    'Antitrust, multa da 100 mln a Stellantis',
    'Enel, utili in calo nel trimestre',
    'Enel, utili del semestre sopra le attese',
    'Incendio in un impianto di Enel: produzione ferma',
    'Stellantis, un dipendente su tre in sciopero',
    'Banca X, multa da 2 mln della Consob',
  ];
  for (const title of truePositives) {
    assert.equal(isIntradayMovingHeadline(item({ title, summary: '' })), true, title);
  }
});

test('P11 arricchimento: il raffreddamento cresce sui giri a vuoto e si ferma a 30 minuti', () => {
  assert.equal(newsEnrichmentCooldownMinutes(0), 10);
  assert.equal(newsEnrichmentCooldownMinutes(1), 10);
  assert.equal(newsEnrichmentCooldownMinutes(2), 20);
  assert.equal(newsEnrichmentCooldownMinutes(3), 30);
  assert.equal(newsEnrichmentCooldownMinutes(4), 30);
  assert.equal(newsEnrichmentCooldownMinutes(99), 30);
  assert.equal(newsEnrichmentCooldownMinutes(Number.POSITIVE_INFINITY), 30);
  const top = NEWS_ENRICH_BACKOFF_MINUTES[NEWS_ENRICH_BACKOFF_MINUTES.length - 1];
  assert.equal(top, 30, 'il tetto e\' 30 minuti: oltre, una notizia vera arriverebbe troppo tardi');
  for (let attempt = 1; attempt <= 20; attempt++) {
    const minutes = newsEnrichmentCooldownMinutes(attempt);
    assert.ok(minutes >= 10 && minutes <= 30, `cooldown ${minutes} fuori scala al giro ${attempt}`);
    // mai piu' corto del giro precedente
    if (attempt > 1) {
      assert.ok(minutes >= newsEnrichmentCooldownMinutes(attempt - 1));
    }
  }
});

test('P11 refresh forzato: il flag e\' esplicito e il pool aggiornato conta subito', () => {
  for (const value of [true, 1, '1', 'true', ' TRUE ']) {
    assert.equal(parseNewsRefreshFlag(value), true, String(value));
  }
  for (const value of [false, 0, '', 'no', null, undefined, {}, []]) {
    assert.equal(parseNewsRefreshFlag(value), false, String(value));
  }
  // Ticker fermo al raffreddamento: il pool del client e' vecchio, quello letto
  // adesso porta un catalizzatore vero che deve valere gia' per questa analisi.
  const stalePool = [
    item({ title: 'Enel: presentazione della campagna commerciale', summary: '', publishedAt: hoursAgo(40) }),
  ];
  assert.equal(newsBonusPolicy(stalePool, NOW).ceiling, 0);
  const refreshed = mergeNewsByRecency(stalePool, [item({ publishedAt: hoursAgo(1) })], 5);
  const policy = newsBonusPolicy(refreshed, NOW);
  assert.equal(policy.ceiling, NEWS_BONUS_CEILING.intradayMover);
  assert.equal(policy.hasIntradayMover, true);
  assert.equal(policy.freshestAgeHours, 1);
});

test('P11 refresh forzato: il server lo concede una volta ogni 3 minuti per ticker', () => {
  assert.equal(NEWS_FORCED_REFRESH_MIN_MINUTES, 3);
  // primo refresh: nessun precedente registrato
  assert.equal(canForceNewsRefresh(null, NOW), true);
  assert.equal(canForceNewsRefresh(undefined, NOW), true);
  assert.equal(canForceNewsRefresh(Number.NaN, NOW), true);
  // refresh troppo ravvicinati: il client insiste, il server no
  assert.equal(canForceNewsRefresh(NOW, NOW), false);
  assert.equal(canForceNewsRefresh(NOW - 30_000, NOW), false);
  assert.equal(canForceNewsRefresh(NOW - 2 * 60_000, NOW), false);
  // passati i 3 minuti si puo' rileggere
  assert.equal(canForceNewsRefresh(NOW - NEWS_FORCED_REFRESH_MIN_MINUTES * 60_000, NOW), true);
  assert.equal(canForceNewsRefresh(NOW - 10 * 60_000, NOW), true);
  // orologio indietro o `now` non valido: non si blocca per sempre ne' si sblocca a caso
  assert.equal(canForceNewsRefresh(NOW + 60_000, NOW), true);
  assert.equal(canForceNewsRefresh(NOW, Number.NaN), false);
  // La condizione con cui il client manda il flag: pool senza nulla entro 24h.
  assert.equal(!hasNewsWithinHours([item({ publishedAt: hoursAgo(40) })], NOW, NEWS_TODAY_AGE_HOURS), true);
  assert.equal(!hasNewsWithinHours([item({ publishedAt: hoursAgo(2) })], NOW, NEWS_TODAY_AGE_HOURS), false);
});

test('P11 refresh forzato: i guardrail gratuiti vengono prima dei feed', () => {
  const base = { requested: true, hasTodayEarnings: false, feedBlocked: false, nowMs: NOW };
  // Nessun veto: il refresh parte (primo tentativo).
  assert.equal(shouldForceNewsRefresh(base), true);
  // Trimestrale odierna: il candidato sarebbe vetato comunque, non si scarica nulla.
  assert.equal(shouldForceNewsRefresh({ ...base, hasTodayEarnings: true }), false);
  // Feed in errore o warm-up incompleto: stesso veto immediato, nessun HTTP.
  assert.equal(shouldForceNewsRefresh({ ...base, feedBlocked: true }), false);
  // Veto e richiesta insieme: resta falso, l'ordine non dipende dai flag.
  assert.equal(shouldForceNewsRefresh({ ...base, hasTodayEarnings: true, feedBlocked: true }), false);
  // Senza richiesta del client il refresh non parte mai, nemmeno se tutto e' pulito.
  assert.equal(shouldForceNewsRefresh({ ...base, requested: false }), false);
  // Chi passa i guardrail resta comunque limitato dal throttle per ticker.
  assert.equal(shouldForceNewsRefresh({ ...base, lastForcedAtMs: NOW - 60_000 }), false);
  assert.equal(shouldForceNewsRefresh({ ...base, lastForcedAtMs: NOW - 5 * 60_000 }), true);
});

test('P11 tetto del bonus: decide eta e importanza, non la buona volonta del modello', () => {
  // Evento rilevante entro 6h: tetto pieno.
  const fresh = newsBonusPolicy([item()], NOW);
  assert.equal(fresh.ceiling, NEWS_BONUS_CEILING.intradayMover);
  assert.equal(fresh.hasIntradayMover, true);
  assert.equal(fresh.hasPrimaryWire, true);

  // Evento rilevante di oggi (8h): alto ma non pieno.
  assert.equal(newsBonusPolicy([item({ publishedAt: hoursAgo(8) })], NOW).ceiling, NEWS_BONUS_CEILING.todayMover);

  // Notizia fresca senza evento: solo contesto.
  const context = newsBonusPolicy([item({ title: 'Enel: presentazione della nuova campagna', summary: '' })], NOW);
  assert.equal(context.ceiling, NEWS_BONUS_CEILING.intradayContext);
  assert.equal(context.hasIntradayMover, false);

  // Notizia di oggi senza evento.
  const todayContext = newsBonusPolicy(
    [item({ title: 'Enel: presentazione della nuova campagna', summary: '', publishedAt: hoursAgo(20) })],
    NOW
  );
  assert.equal(todayContext.ceiling, NEWS_BONUS_CEILING.todayContext);

  // Solo notizie vecchie (30h e 60h): la notizia non e' piu' un catalizzatore.
  const stale = newsBonusPolicy(
    [item({ publishedAt: hoursAgo(30) }), item({ title: 'Enel: commessa', publishedAt: hoursAgo(60) })],
    NOW
  );
  assert.equal(stale.ceiling, 0, 'un evento vecchio non deve poter muovere il punteggio');
  assert.equal(stale.bandCounts.recent, 2);
  assert.equal(stale.freshestAgeHours, 30);

  // Pool vuoto: tetto 0, nessuna eccezione.
  const empty = newsBonusPolicy([], NOW);
  assert.equal(empty.ceiling, 0);
  assert.equal(empty.freshestAgeHours, null);
});

test('P11 tetto del bonus: un articolo vecchio non alza il tetto di uno fresco', () => {
  const mixed = newsBonusPolicy(
    [item({ publishedAt: hoursAgo(40) }), item({ publishedAt: hoursAgo(1) })],
    NOW
  );
  assert.equal(mixed.ceiling, NEWS_BONUS_CEILING.intradayMover);
  assert.equal(mixed.freshestAgeHours, 1);
  assert.equal(mixed.bandCounts.recent, 1);
  assert.equal(mixed.bandCounts.intraday, 1);
});

test('P11 pool di notizie: il filtro tiene solo notizie pertinenti e non future', () => {
  const pool = filterRelevantFreshNews(
    [
      item(),
      item({ title: 'Apple presenta il nuovo iPhone', publishedAt: hoursAgo(1) }),
      item({ title: 'Intesa Sanpaolo: upgrade a buy da Deutsche Bank', publishedAt: hoursAgo(100) }),
    ],
    'ISP.MI',
    'Intesa Sanpaolo',
    NOW,
    72
  );
  assert.equal(pool.fresh.length, 1);
  assert.equal(pool.offTickerCount, 1);
  assert.equal(pool.staleCount, 1);
});

test('P11 merge: tiene la piu fresca per titolo e mette in cima le nuove', () => {
  const merged = mergeNewsByRecency(
    [item({ publishedAt: hoursAgo(20) })],
    [
      item({ publishedAt: hoursAgo(1) }),
      item({ title: 'Leonardo: commessa da 200 mln', summary: '', publishedAt: hoursAgo(3) }),
    ],
    5
  );
  assert.equal(merged.length, 2);
  assert.equal(merged[0].publishedAt, hoursAgo(1));
  assert.equal(merged[1].publishedAt, hoursAgo(3));

  // Duplicato con data piu' fresca: vince la piu' fresca, una sola riga.
  const dedup = mergeNewsByRecency(
    [item({ publishedAt: hoursAgo(20) })],
    [item({ publishedAt: hoursAgo(2) })],
    5
  );
  assert.equal(dedup.length, 1);
  assert.equal(dedup[0].publishedAt, hoursAgo(2));

  // Il limite si applica dopo l'ordinamento.
  const limited = mergeNewsByRecency([], [item(), item({ title: 'Altro', summary: '' })], 1);
  assert.equal(limited.length, 1);
});

test('P11 merge e freschezza: il pool si arricchisce quando quello esistente e vecchio', () => {
  const stalePool = [item({ publishedAt: hoursAgo(30) })];
  assert.equal(hasNewsWithinHours(stalePool, NOW, NEWS_TODAY_AGE_HOURS), false);
  const enriched = mergeNewsByRecency(stalePool, [item({ publishedAt: hoursAgo(2) })], 5);
  assert.equal(hasNewsWithinHours(enriched, NOW, NEWS_TODAY_AGE_HOURS), true);
  // Il vecchio resta nel pool (e' contesto), ma non e' quello che decide il tetto.
  assert.equal(newsBonusPolicy(enriched, NOW).freshestAgeHours, 2);
});
