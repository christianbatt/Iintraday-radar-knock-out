/**
 * Il giro notizie: fonti, filtro, evento, classificazione, archivio, feed.
 *
 * Prova quello che si può provare senza la rete vera: un feed RSS finto, una
 * fonte che fallisce, un articolo vecchio o di un altro titolo, due fonti sullo
 * stesso fatto, una notizia classificata dall'AI e una che resta deterministica.
 * La regola che conta: il secondo giro non riclassifica, e niente entra senza
 * data.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { parseRssFeed, collectTickerNews, type NewsSource, type NewsFetch } from '../../server/newsSources';
import {
  buildNewsFeed,
  isNewsIngestEnabled,
  readNewsHeartbeat,
  registerNewsRoutes,
  runNewsIngest,
  NEWS_FEED_PATH,
  NEWS_REFRESH_PATH,
  NEWS_STATUS_PATH,
} from '../../server/newsFeed';
import {
  createFirestoreNewsStore,
  createMemoryNewsStore,
  mergeNewsIntoStore,
  type FirestoreLike,
  type StoredNewsItem,
} from '../../server/newsStore';
import { createNewsClassification } from '../../server/newsLlm';
import {
  NEWS_JOB_BUDGET_UID,
  NEWS_LLM_MAX_CALLS_PER_HOUR,
  createCachedNewsHourlyUsageReader,
  newsLlmMaxCallsPerHour,
  newsStatusCacheMs,
  openNewsJobBudget,
  readNewsJobHourlyUsage,
  summarizeNewsHourlyUsage,
} from '../../server/newsBudget';
import {
  createPersistentAiLlmBudgetLedger,
  openPersistentAiLlmRequest,
} from '../../server/aiLlmBudgetStore';
import { aiLlmBudgetSharedDocPath } from '../../server/aiLlmBudgetShared';
import { AI_LLM_ENDPOINT_MAX_TOKENS, type AiLlmRequestBudget } from '../../server/aiLlmBudget';
import {
  classifyNewsItems,
  classificationKey,
  createMemoryClassifierCache,
  parseClassificationResponse,
} from '../../server/newsClassifier';

const NOW = Date.parse('2026-12-09T10:00:00.000Z');

const rss = (items: Array<{ title: string; link: string; source: string; pubDate: string; description: string }>) =>
  `<?xml version="1.0"?><rss><channel>${items
    .map(
      (item) =>
        `<item><title><![CDATA[${item.title}]]></title><link>${item.link}</link><source>${item.source}</source><pubDate>${item.pubDate}</pubDate><description><![CDATA[${item.description}]]></description></item>`
    )
    .join('')}</channel></rss>`;

const SOURCES: readonly NewsSource[] = [
  {
    id: 'notizie-uno',
    label: 'Notizie Uno',
    kind: 'wire',
    buildUrl: () => 'https://feed.uno/rss',
  },
  {
    id: 'notizie-due',
    label: 'Notizie Due',
    kind: 'aggregator',
    buildUrl: () => 'https://feed.due/rss',
  },
];

function fakeFetch(routes: Record<string, string | number>): NewsFetch {
  return async (url: string) => {
    for (const [prefix, body] of Object.entries(routes)) {
      if (url.startsWith(prefix)) {
        if (typeof body === 'number') return new Response('', { status: body });
        return new Response(body, { status: 200, headers: { 'content-type': 'text/xml' } });
      }
    }
    return new Response('', { status: 404 });
  };
}

const tempRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), 'news-ingest-'));

describe('fonti — lettura RSS e isolamento degli errori', () => {
  it('legge titolo, fonte, link e data; scarta le date illeggibili', () => {
    const xml = rss([
      {
        title: 'Intesa Sanpaolo: utile in crescita',
        link: 'https://uno.example/a',
        source: 'Reuters',
        pubDate: 'Wed, 09 Dec 2026 09:50:00 GMT',
        description: '<p>La banca conferma la guidance.</p>',
      },
      {
        title: 'Intesa Sanpaolo: data rotta',
        link: 'https://uno.example/b',
        source: 'Reuters',
        pubDate: 'ieri',
        description: 'senza data non è notizia',
      },
    ]);
    const items = parseRssFeed(xml, 'Fonte');
    assert.equal(items.length, 1);
    assert.equal(items[0].title, 'Intesa Sanpaolo: utile in crescita');
    assert.equal(items[0].source, 'Reuters');
    assert.equal(items[0].summary, 'La banca conferma la guidance.');
    assert.equal(items[0].publishedAt, '2026-12-09T09:50:00.000Z');
  });

  it('una fonte in errore non ferma le altre e gli articoli vecchi non entrano', async () => {
    const result = await collectTickerNews(
      { ticker: 'ISP.MI', name: 'Intesa Sanpaolo', nowMs: NOW },
      {
        fetchImpl: fakeFetch({
          'https://feed.uno/rss': rss([
            {
              title: 'Intesa Sanpaolo: upgrade a buy',
              link: 'https://uno.example/a',
              source: 'Reuters',
              pubDate: 'Wed, 09 Dec 2026 09:40:00 GMT',
              description: 'Target price alzato.',
            },
            {
              title: 'Intesa Sanpaolo: notizia di tre giorni fa',
              link: 'https://uno.example/old',
              source: 'Reuters',
              pubDate: 'Sun, 06 Dec 2026 09:40:00 GMT',
              description: 'vecchia',
            },
          ]),
          'https://feed.due/rss': 503,
        }),
        sources: SOURCES,
      }
    );
    assert.equal(result.items.length, 1);
    assert.equal(result.answered.includes('notizie-uno'), true);
    assert.deepEqual(result.errors.map((entry) => entry.sourceId), ['notizie-due']);
  });
});

describe('giro notizie — evento, archivio, feed', () => {
  it('due fonti sullo stesso fatto sono un evento confermato, e il testo fuori ticker non entra', async () => {
    const rootDir = tempRoot();
    const store = createMemoryNewsStore();
    const fetchImpl = fakeFetch({
      'https://feed.uno/rss': rss([
        {
          title: 'Intesa Sanpaolo: prezzo obiettivo alzato da Deutsche Bank',
          link: 'https://uno.example/isp',
          source: 'Reuters',
          pubDate: 'Wed, 09 Dec 2026 09:55:00 GMT',
          description: 'Gli analisti alzano il target price.',
        },
        {
          title: 'Enel: dividendo straordinario',
          link: 'https://uno.example/enel',
          source: 'Reuters',
          pubDate: 'Wed, 09 Dec 2026 09:56:00 GMT',
          description: 'Fuori ticker.',
        },
      ]),
      'https://feed.due/rss': rss([
        {
          title: 'Intesa Sanpaolo: prezzo obiettivo alzato da Deutsche Bank',
          link: 'https://due.example/isp',
          source: 'ANSA',
          pubDate: 'Wed, 09 Dec 2026 09:58:00 GMT',
          description: 'Il target price sale.',
        },
      ]),
    });

    const result = await runNewsIngest({
      nowMs: NOW,
      rootDir,
      targets: [{ ticker: 'ISP.MI', name: 'Intesa Sanpaolo' }],
      store,
      fetchImpl,
      sources: SOURCES,
    });

    assert.equal(result.status, 'ok');
    assert.equal(result.newItems, 1, 'una notizia fuori ticker non entra');
    assert.equal(result.confirmed, 1);
    const doc = await store.load('ISP.MI');
    assert.equal(doc?.items.length, 1);
    const stored = doc!.items[0];
    assert.equal(stored.confirmation, 'confirmed');
    assert.deepEqual(stored.sources.sort(), ['ANSA', 'Reuters']);
    assert.equal(stored.label, 'bullish');
    assert.ok(stored.impactScore > 0);
    assert.ok(readNewsHeartbeat(rootDir), 'il giro lascia un heartbeat');
  });

  it("l'AI corregge l'etichetta una volta sola: il secondo giro non chiama il modello", async () => {
    const rootDir = tempRoot();
    const store = createMemoryNewsStore();
    const fetchImpl = fakeFetch({
      'https://feed.uno/rss': rss([
        {
          title: 'Intesa Sanpaolo: accordo con un partner industriale',
          link: 'https://uno.example/accordo',
          source: 'Notizie Uno',
          pubDate: 'Wed, 09 Dec 2026 09:52:00 GMT',
          description: 'L\'intesa riguarda la cessione di un ramo.',
        },
      ]),
      'https://feed.due/rss': rss([]),
    });

    let calls = 0;
    const cache = createMemoryClassifierCache();
    const callLlm = async (_system: string, user: string) => {
      calls += 1;
      const keys = [...user.matchAll(/key=([a-f0-9]+)/g)].map((match) => match[1]);
      return JSON.stringify({
        results: keys.map((key) => ({
          key,
          label: 'bearish',
          strength: 2,
          confidence: 0.9,
          reason: 'cessione di un ramo con impatto negativo sui ricavi',
        })),
      });
    };
    const classify = async (items: Parameters<typeof classifyNewsItems>[0]) => {
      const out = await classifyNewsItems(items, { callLlm, cache });
      return out.verdicts;
    };

    const first = await runNewsIngest({
      nowMs: NOW,
      rootDir,
      targets: [{ ticker: 'ISP.MI', name: 'Intesa Sanpaolo' }],
      store,
      fetchImpl,
      sources: SOURCES,
      classify,
    });
    assert.equal(first.classified, 1);
    assert.equal(calls, 1);
    const doc = await store.load('ISP.MI');
    assert.equal(doc!.items[0].label, 'bearish');
    assert.equal(doc!.items[0].classifiedBy, 'ai');

    const second = await runNewsIngest({
      nowMs: NOW + 5 * 60_000,
      rootDir,
      targets: [{ ticker: 'ISP.MI', name: 'Intesa Sanpaolo' }],
      store,
      fetchImpl,
      sources: SOURCES,
      classify,
    });
    assert.equal(second.newItems, 0, 'la stessa notizia non rientra');
    assert.equal(calls, 1, "l'articolo già classificato non costa una seconda chiamata");
  });

  it('il feed dice età, banda e conteggi per direzione', async () => {
    const store = createMemoryNewsStore([
      {
        ticker: 'ISP.MI',
        updatedAtMs: NOW,
        items: [
          {
            id: 'a',
            ticker: 'ISP.MI',
            title: 'Intesa Sanpaolo: upgrade a buy',
            summary: 'Target alzato.',
            source: 'Reuters',
            url: 'https://example.com/a',
            publishedAt: new Date(NOW - 3 * 60_000).toISOString(),
            publishedAtMs: NOW - 3 * 60_000,
            label: 'bullish',
            strength: 3,
            reason: 'segnali: upgrade, target_alzato',
            impactScore: 14,
            confirmation: 'confirmed',
            sources: ['Reuters', 'ANSA'],
            firstSeenAtMs: NOW - 3 * 60_000,
            classifiedBy: 'deterministic',
          },
          {
            id: 'b',
            ticker: 'ISP.MI',
            title: 'Intesa Sanpaolo: utili in calo',
            summary: 'Conti sotto le attese.',
            source: 'Blog',
            url: 'https://example.com/b',
            publishedAt: new Date(NOW - 40 * 60_000).toISOString(),
            publishedAtMs: NOW - 40 * 60_000,
            label: 'bearish',
            strength: 2,
            reason: 'segnali: utili_in_calo',
            impactScore: 8,
            confirmation: 'single_source',
            sources: ['Blog'],
            firstSeenAtMs: NOW - 40 * 60_000,
            classifiedBy: 'deterministic',
          },
        ],
      },
    ]);

    const feed = await buildNewsFeed({ store, nowMs: NOW, tickers: ['ISP.MI', 'ENI.MI'] });
    assert.equal(feed.tickers.length, 2);
    const isp = feed.tickers[0];
    assert.equal(isp.items.length, 2);
    assert.equal(isp.items[0].band, 'flash');
    assert.equal(isp.items[1].band, 'fresh');
    assert.deepEqual(isp.counts, { bullish: 1, bearish: 1, neutral: 0 });
    assert.deepEqual(isp.confirmationCounts, { confirmed: 1, single_source: 1, rumor: 0 });
    assert.equal(isp.freshestAgeMs, 3 * 60_000);
    assert.equal(feed.tickers[1].items.length, 0, 'un ticker senza archivio resta vuoto, non inventato');
  });
});

describe('classificazione AI — forma della risposta e limiti', () => {
  it('tiene solo le voci valide e ignora chiavi estranee', () => {
    const verdicts = parseClassificationResponse(
      '```json\n{"results":[{"key":"k1","label":"bullish","strength":3,"confidence":0.9},{"key":"altro","label":"bearish","strength":2,"confidence":0.9},{"key":"k1","label":"forse"}]}\n```',
      ['k1']
    );
    assert.equal(verdicts.size, 1);
    assert.equal(verdicts.get('k1')?.label, 'bullish');
  });

  it('usa la cache e rispetta il tetto di spesa', async () => {
    const items = [
      { key: 'k1', ticker: 'ISP.MI', title: 'Notizia uno', summary: '', publishedAt: '2026-12-09T09:00:00.000Z' },
      { key: 'k2', ticker: 'ISP.MI', title: 'Notizia due', summary: '', publishedAt: '2026-12-09T09:10:00.000Z' },
    ];
    const cache = createMemoryClassifierCache({
      k1: { label: 'neutral', strength: 1, confidence: 0.8 },
    });
    let calls = 0;
    const out = await classifyNewsItems(items, {
      cache,
      callLlm: async (_system, user) => {
        calls += 1;
        const keys = [...user.matchAll(/key=([a-f0-9]+|k\d)/g)].map((match) => match[1]);
        return JSON.stringify({
          results: keys.map((key) => ({ key, label: 'bullish', strength: 2, confidence: 0.7 })),
        });
      },
    });
    assert.equal(out.cached, 1);
    assert.equal(calls, 1);
    assert.equal(out.verdicts.get('k1')?.label, 'neutral', 'la cache vince');

    const noBudget = await classifyNewsItems(items, {
      cache: createMemoryClassifierCache(),
      callLlm: async () => {
        throw new Error('non deve essere chiamato');
      },
      canSpend: () => false,
    });
    assert.equal(noBudget.calls, 0);
    assert.equal(noBudget.verdicts.size, 0);
    assert.equal(noBudget.skipped, 2);
  });

  it('la chiave di classificazione dipende solo dall\'articolo', () => {
    const base = { ticker: 'ISP.MI', title: 'Intesa: upgrade', publishedAt: '2026-12-09T09:00:00.000Z' };
    assert.equal(classificationKey(base), classificationKey({ ...base }));
    assert.notEqual(classificationKey(base), classificationKey({ ...base, title: 'Intesa: downgrade' }));
  });
});

describe('rotte notizie — flag e sola lettura', () => {
  const fakeApp = () => {
    const routes: string[] = [];
    return {
      routes,
      app: {
        get: (routePath: string) => routes.push(`GET ${routePath}`),
        post: (routePath: string) => routes.push(`POST ${routePath}`),
      },
    };
  };

  it('a flag spento il refresh non esiste, il feed sì', () => {
    const { app, routes } = fakeApp();
    const result = registerNewsRoutes(app, {
      rootDir: tempRoot(),
      env: {},
      store: createMemoryNewsStore(),
      targets: () => [],
    });
    assert.equal(result.enabled, false);
    // La diagnostica resta: non legge fonti e non consuma quota.
    assert.deepEqual(routes, [`GET ${NEWS_FEED_PATH}`, `GET ${NEWS_STATUS_PATH}`]);
    assert.equal(isNewsIngestEnabled({ NEWS_INGEST: '1' }), true);
    assert.equal(isNewsIngestEnabled({ NEWS_INGEST: 'true' }), false);
  });

  it('a flag acceso il refresh esiste', () => {
    const { app, routes } = fakeApp();
    const result = registerNewsRoutes(app, {
      rootDir: tempRoot(),
      env: { NEWS_INGEST: '1' },
      store: createMemoryNewsStore(),
      targets: () => [],
    });
    assert.equal(result.enabled, true);
    assert.ok(routes.includes(`POST ${NEWS_REFRESH_PATH}`));
  });
});

describe('job notizie — definizione e script', () => {
  const definitionPath = path.join(process.cwd(), 'deploy', 'cloud-scheduler', 'news-refresh.json');

  it('la definizione chiede il refresh ogni 5 minuti sulla route giusta', () => {
    const def = JSON.parse(fs.readFileSync(definitionPath, 'utf8'));
    assert.equal(def.schedule, '*/5 7-22 * * 1-5');
    assert.equal(def.httpTarget.httpMethod, 'POST');
    assert.match(def.httpTarget.uri, /\/api\/news\/refresh$/);
    assert.equal(def.timeZone, 'Europe/Rome');
    assert.ok(def.attemptDeadline);
    // Il body arriva al server così com'è e con `Content-Type: application/json`:
    // se non è JSON valido il parser globale risponde 400 prima della route, e
    // il job fallirebbe a ogni giro. `e30=` (base64 di `{}`) NON è JSON.
    assert.doesNotThrow(() => JSON.parse(def.httpTarget.body), 'httpTarget.body deve essere JSON valido');
    assert.equal(def.httpTarget.headers['Content-Type'], 'application/json');
  });

  it('gli script sono sintatticamente validi e nessuna CI crea il job', () => {
    for (const script of [
      'scripts/create_cloud_scheduler_news.sh',
      'scripts/diagnose_news_feed.sh',
      'scripts/diagnose_cloud_scheduler_news.sh',
      'scripts/diagnose_news_all.sh',
      'scripts/run_news_check.sh',
    ]) {
      const out = spawnSync('bash', ['-n', script], { encoding: 'utf8' });
      assert.equal(out.status, 0, `${script}: ${out.stderr}`);
    }
    const ci = fs.readFileSync(path.join(process.cwd(), '.github', 'workflows', 'param-sync-test.yml'), 'utf8');
    assert.ok(!ci.includes('create_cloud_scheduler_news'), 'la CI non crea il job');
  });

  it('la rotta generica /api/news/:ticker lascia passare /api/news/feed', () => {
    // Senza questa guardia Express servirebbe il feed come notizie del ticker
    // "feed": la rotta specifica è registrata dopo quella generica.
    const server = fs.readFileSync(path.join(process.cwd(), 'server.ts'), 'utf8');
    assert.ok(
      /req\.params\.ticker === 'feed'/.test(server),
      'manca la guardia: /api/news/feed verrebbe letto come ticker'
    );
  });
});

describe('archivio notizie — merge atomico', () => {
  const storedItem = (url: string, title: string): StoredNewsItem => ({
    id: url,
    ticker: 'ISP.MI',
    title,
    summary: '',
    source: 'Reuters',
    url,
    publishedAt: '2026-12-09T09:50:00.000Z',
    publishedAtMs: Date.parse('2026-12-09T09:50:00.000Z'),
    label: 'bullish',
    strength: 2,
    reason: '',
    impactScore: 5,
    confirmation: 'single_source',
    sources: ['Reuters'],
    firstSeenAtMs: NOW,
    classifiedBy: 'deterministic',
  });

  /**
   * Firestore finto con transazioni serializzate: è la proprietà che serve al
   * test. Una `set` fuori transazione scriverebbe subito e la seconda istanza
   * cancellerebbe la lista della prima, come succedeva con `save`.
   */
  function fakeFirestore(): { firestore: FirestoreLike; docs: Map<string, Record<string, unknown>> } {
    const docs = new Map<string, Record<string, unknown>>();
    let queue: Promise<unknown> = Promise.resolve();
    const doc = (id: string) => ({
      get: async () => ({ exists: docs.has(id), data: () => docs.get(id) }),
      set: async (data: Record<string, unknown>, options?: { merge?: boolean }) => {
        const previous = options?.merge ? docs.get(id) ?? {} : {};
        docs.set(id, { ...previous, ...data });
      },
    });
    return {
      docs,
      firestore: {
        collection: () => ({
          doc,
          get: async () => ({
            docs: [...docs.entries()].map(([id, data]) => ({ id, data: () => data })),
          }),
        }),
        runTransaction: <T,>(fn: (tx: any) => Promise<T>): Promise<T> => {
          const run = queue.then(() =>
            fn({
              get: (ref: any) => ref.get(),
              set: (ref: any, data: Record<string, unknown>, options?: { merge?: boolean }) => {
                void ref.set(data, options);
              },
            })
          );
          queue = run.catch(() => undefined);
          return run;
        },
      },
    };
  }

  it('due istanze che scrivono lo stesso ticker non si cancellano le notizie', async () => {
    const { firestore, docs } = fakeFirestore();
    const store = createFirestoreNewsStore(firestore);
    const [first, second] = await Promise.all([
      store.merge('ISP.MI', [storedItem('https://uno.example/a', 'Intesa: upgrade')], { nowMs: NOW }),
      store.merge('ISP.MI', [storedItem('https://due.example/b', 'Intesa: dividendo')], { nowMs: NOW }),
    ]);
    assert.equal(first.added + second.added, 2);
    const items = docs.get('ISP.MI')?.['items'] as StoredNewsItem[];
    assert.deepEqual(
      items.map((item) => item.url).sort(),
      ['https://due.example/b', 'https://uno.example/a']
    );
  });

  it('il merge passa dal port e non riscrive un fatto già archiviato', async () => {
    const store = createMemoryNewsStore();
    await mergeNewsIntoStore(store, 'ISP.MI', [storedItem('https://uno.example/a', 'Intesa: upgrade')], {
      nowMs: NOW,
    });
    const again = await mergeNewsIntoStore(
      store,
      'ISP.MI',
      [storedItem('https://uno.example/a?utm_source=x', 'Intesa: upgrade')],
      { nowMs: NOW + 60_000 }
    );
    assert.equal(again.added, 0, 'la stessa URL canonica non entra due volte');
    assert.equal(again.items.length, 1);
  });
});

describe('classificazione AI — budget e tetto per giro', () => {
  const classifierItems = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      key: `k${index}`,
      ticker: 'ISP.MI',
      title: `Notizia ${index}`,
      summary: '',
      publishedAt: '2026-12-09T09:00:00.000Z',
    }));

  function fakeLlm() {
    const bodies: any[] = [];
    return {
      bodies,
      impl: async (_url: string, init?: RequestInit): Promise<Response> => {
        const body = JSON.parse(String(init?.body));
        bodies.push(body);
        const prompt: string = body.messages?.[1]?.content ?? '';
        const keys = [...prompt.matchAll(/key=([A-Za-z0-9]+)/g)].map((match) => match[1]);
        const content = JSON.stringify({
          results: keys.map((key) => ({ key, label: 'bullish', strength: 2, confidence: 0.9 })),
        });
        return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    };
  }

  function budgetStub(allow: number): AiLlmRequestBudget {
    let used = 0;
    const denied = { ok: false as const, scope: 'request' as const, limit: allow };
    return {
      uid: null,
      tryConsume: () => (used < allow ? { ok: true } : denied),
      tryReserve: async () => {
        if (used >= allow) return denied;
        used += 1;
        return { ok: true };
      },
      peek: () => (used < allow ? { ok: true } : denied),
      used: () => used,
    };
  }

  it('il tetto per giro ferma i blocchi oltre il limite', async () => {
    const llm = fakeLlm();
    const classify = createNewsClassification({
      apiKey: 'chiave-di-prova',
      fetchImpl: llm.impl,
      maxCallsPerRun: 1,
    });
    assert.ok(classify);
    const verdicts = await classify!(classifierItems(25));
    assert.equal(llm.bodies.length, 1, 'una sola chiamata: gli altri blocchi restano deterministici');
    assert.equal(verdicts.size, 10);
    assert.equal(
      llm.bodies[0].max_tokens,
      AI_LLM_ENDPOINT_MAX_TOKENS['ai-news-classifier'],
      'il tetto di token viene dalla tabella unica'
    );
  });

  it('il budget condiviso nega la chiamata e nessuna quota viene spesa', async () => {
    const llm = fakeLlm();
    const budget = budgetStub(0);
    const classify = createNewsClassification({
      apiKey: 'chiave-di-prova',
      fetchImpl: llm.impl,
      maxCallsPerRun: 10,
      openBudget: () => budget,
    });
    assert.ok(classify);
    const verdicts = await classify!(classifierItems(12));
    assert.equal(llm.bodies.length, 0);
    assert.equal(verdicts.size, 0);
    assert.equal(budget.used(), 0);
  });

  it('il budget vale una unità per chiamata, come gli altri endpoint AI', async () => {
    const llm = fakeLlm();
    const budget = budgetStub(2);
    const classify = createNewsClassification({
      apiKey: 'chiave-di-prova',
      fetchImpl: llm.impl,
      maxCallsPerRun: 10,
      openBudget: () => budget,
    });
    assert.ok(classify);
    const verdicts = await classify!(classifierItems(25));
    assert.equal(llm.bodies.length, 2, 'la terza chiamata la nega il budget');
    assert.equal(verdicts.size, 20);
    assert.equal(budget.used(), 2);
  });
});

describe('budget orario del giro notizie', () => {
  const items = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      key: `h${index}`,
      ticker: 'ISP.MI',
      title: `Notizia ${index}`,
      summary: '',
      publishedAt: '2026-12-09T09:00:00.000Z',
    }));

  function countingLlm() {
    const calls: string[] = [];
    return {
      calls,
      impl: async (_url: string, init?: RequestInit): Promise<Response> => {
        const body = JSON.parse(String(init?.body));
        calls.push(String(body.messages?.[0]?.content ?? ''));
        return new Response(
          JSON.stringify({ choices: [{ message: { content: JSON.stringify({ results: [] }) } }] }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      },
    };
  }

  /** Ledger locale in una cartella temporanea: nessuno store condiviso nei test. */
  function localLedger() {
    return createPersistentAiLlmBudgetLedger(path.join(tempRoot(), 'budget.json'), {
      now: () => NOW,
      nowMs: NOW,
      maxCallsPerUser: 100,
    });
  }

  function localOpener(ledger: ReturnType<typeof localLedger>) {
    return (uid: string | null, options: Parameters<typeof openPersistentAiLlmRequest>[1] = {}) =>
      openPersistentAiLlmRequest(uid, {
        ...options,
        localLedger: ledger,
        env: { AI_LLM_BUDGET_SHARED: '0' },
        now: () => NOW,
      });
  }

  it('la finestra è del job (uid fisso) e legge il tetto dall\'ambiente', () => {
    assert.equal(NEWS_LLM_MAX_CALLS_PER_HOUR, 12);
    assert.equal(newsLlmMaxCallsPerHour({}), NEWS_LLM_MAX_CALLS_PER_HOUR);
    assert.equal(newsLlmMaxCallsPerHour({ NEWS_LLM_MAX_CALLS_PER_HOUR: '5' }), 5);
    assert.equal(newsLlmMaxCallsPerHour({ NEWS_LLM_MAX_CALLS_PER_HOUR: '0' }), NEWS_LLM_MAX_CALLS_PER_HOUR);
    assert.equal(newsLlmMaxCallsPerHour({ NEWS_LLM_MAX_CALLS_PER_HOUR: 'tanti' }), NEWS_LLM_MAX_CALLS_PER_HOUR);

    const budget = openNewsJobBudget({
      env: { NEWS_LLM_MAX_CALLS_PER_HOUR: '5' },
      openRequest: (uid) => {
        assert.equal(uid, NEWS_JOB_BUDGET_UID, 'uid fisso: la finestra è del job, non della richiesta');
        return {
          uid,
          tryConsume: () => ({ ok: true }),
          tryReserve: async () => ({ ok: true }),
          peek: () => ({ ok: true }),
          used: () => 0,
        };
      },
    });
    assert.equal(budget.uid, NEWS_JOB_BUDGET_UID);
  });

  it('ripetere il refresh a mano chiude la finestra oraria, anche con posti nel giro', async () => {
    const ledger = localLedger();
    const llm = countingLlm();
    const classify = createNewsClassification({
      apiKey: 'chiave-di-prova',
      fetchImpl: llm.impl,
      maxCallsPerRun: 4,
      // Due chiamate all'ora: ogni giro apre un budget nuovo, la finestra è la
      // stessa perché l'uid è fisso.
      openBudget: () =>
        openNewsJobBudget({ env: { NEWS_LLM_MAX_CALLS_PER_HOUR: '2' }, openRequest: localOpener(ledger) }),
    });
    assert.ok(classify);

    await classify!(items(10));
    await classify!(items(10));
    const third = await classify!(items(10));

    assert.equal(llm.calls.length, 2, 'la terza chiamata non parte: l\'ora è chiusa');
    assert.equal(third.size, 0, 'senza AI resta l\'etichetta deterministica');
    assert.equal(ledger.userCallsInWindow(NEWS_JOB_BUDGET_UID), 2, 'la finestra è la stessa per ogni giro');
  });

  it('il giro usa la cache della quota e non prenota quando l\'ora è chiusa', async () => {
    let transactions = 0;
    let stored: number[] = [NOW - 60_000, NOW - 30_000];
    const adapter = {
      runTransaction: async <T>(
        fn: (tx: {
          get: (p: string) => Promise<Record<string, unknown> | null>;
          set: (p: string, d: Record<string, unknown>) => void;
        }) => Promise<T>
      ): Promise<T> => {
        transactions += 1;
        return fn({
          get: async () => ({ calls: stored }),
          set: (_p, data) => {
            stored = (data.calls as number[]) ?? [];
          },
        });
      },
    };
    const env = { AI_LLM_BUDGET_SHARED: '1', NEWS_LLM_MAX_CALLS_PER_HOUR: '2' };
    const ledger = createPersistentAiLlmBudgetLedger(path.join(tempRoot(), 'budget-job-cache.json'), {
      now: () => NOW,
      nowMs: NOW,
      maxCallsPerUser: 100,
    });
    const usage = createCachedNewsHourlyUsageReader(
      { env, adapter, localLedger: ledger, now: () => NOW },
      { cacheMs: 5_000, now: () => NOW }
    );

    // La diagnostica ha già letto: la cache sa che l'ora è chiusa.
    const before = await usage.read();
    assert.equal(before.used, 2);
    assert.equal(transactions, 1);

    const budget = openNewsJobBudget({ env, adapter, localLedger: ledger, usage, now: () => NOW });
    const denied = await budget.tryReserve();
    assert.equal(denied.ok, false);
    assert.equal(budget.tryConsume().ok, false);
    assert.equal(transactions, 1, 'quota nota come chiusa: nessuna transazione in più');

    // Con posto libero la prenotazione resta autorevole, e la cache si aggiorna.
    stored = [];
    const roomy = createCachedNewsHourlyUsageReader(
      { env, adapter, localLedger: ledger, now: () => NOW },
      { cacheMs: 5_000, now: () => NOW }
    );
    const roomyBudget = openNewsJobBudget({ env, adapter, localLedger: ledger, usage: roomy, now: () => NOW });
    assert.equal(roomy.peek(), null, 'cache vuota: il giro non legge per decidere');
    assert.equal((await roomyBudget.tryReserve()).ok, true);
    assert.equal(transactions, 2);
    assert.equal(stored.length, 1, 'la prenotazione ha scritto il contatore vero');

    assert.equal((await roomy.read()).used, 1);
    assert.equal(transactions, 3);
    assert.equal((await roomyBudget.tryReserve()).ok, true);
    assert.equal(transactions, 4);
    assert.equal(roomy.peek()!.remaining, 0, 'la copia in cache conta il consumo appena fatto');

    assert.equal((await roomyBudget.tryReserve()).ok, false);
    assert.equal(transactions, 4, 'quota chiusa in cache: il terzo tentativo non tocca Firestore');
  });
});

describe('quota oraria nella diagnostica', () => {
  const HOUR = 60 * 60 * 1000;

  it('il conteggio usa la finestra scorrevole e dice quando si libera un posto', () => {
    const nowMs = NOW;
    const usage = summarizeNewsHourlyUsage(
      [nowMs - 2 * HOUR, nowMs - 30 * 60_000, 'x', nowMs + 1000, nowMs - 5 * 60_000],
      { nowMs, limit: 12, windowMs: HOUR, source: 'shared' }
    );
    assert.equal(usage.used, 2, 'fuori finestra, non numerici e istanti futuri non contano');
    assert.equal(usage.remaining, 10);
    assert.equal(usage.source, 'shared');
    assert.equal(usage.resetsAtMs, nowMs - 30 * 60_000 + HOUR, 'il posto si libera quando esce la più vecchia');

    const closed = summarizeNewsHourlyUsage(
      Array.from({ length: 14 }, (_, index) => nowMs - index * 60_000),
      { nowMs, limit: 12, windowMs: HOUR, source: 'local' }
    );
    assert.equal(closed.used, 14);
    assert.equal(closed.remaining, 0, 'un tetto abbassato dopo non produce un resto negativo');

    const empty = summarizeNewsHourlyUsage([], { nowMs, limit: 12, windowMs: HOUR, source: 'local' });
    assert.equal(empty.used, 0);
    assert.equal(empty.resetsAtMs, null);
  });

  it('legge lo store condiviso senza consumare e ricade sul locale', async () => {
    const calls = [NOW - 10 * 60_000, NOW - 5 * 60_000];
    const reads: string[] = [];
    const adapter = {
      runTransaction: async <T>(fn: (tx: { get: (p: string) => Promise<Record<string, unknown> | null>; set: (p: string, d: Record<string, unknown>) => void }) => Promise<T>): Promise<T> =>
        fn({
          get: async (docPath) => {
            reads.push(docPath);
            return { calls };
          },
          set: () => {
            throw new Error('la diagnostica non deve scrivere');
          },
        }),
    };

    const shared = await readNewsJobHourlyUsage({
      env: { AI_LLM_BUDGET_SHARED: '1', NEWS_LLM_MAX_CALLS_PER_HOUR: '12' },
      adapter,
      now: () => NOW,
    });
    assert.deepEqual(reads, [aiLlmBudgetSharedDocPath(NEWS_JOB_BUDGET_UID)]);
    assert.equal(shared.used, 2);
    assert.equal(shared.remaining, 10);
    assert.equal(shared.source, 'shared');

    const ledger = createPersistentAiLlmBudgetLedger(path.join(tempRoot(), 'budget.json'), {
      now: () => NOW,
      nowMs: NOW,
      maxCallsPerUser: 100,
    });
    const budget = ledger.openRequest(NEWS_JOB_BUDGET_UID);
    assert.equal(budget.tryConsume().ok, true);
    const local = await readNewsJobHourlyUsage({
      env: { AI_LLM_BUDGET_SHARED: '0', NEWS_LLM_MAX_CALLS_PER_HOUR: '12' },
      localLedger: ledger,
      now: () => NOW,
    });
    assert.equal(local.used, 1);
    assert.equal(local.source, 'local', 'senza store condiviso il numero è parziale e lo dichiara');

    const broken = await readNewsJobHourlyUsage({
      env: { AI_LLM_BUDGET_SHARED: '1' },
      adapter: {
        runTransaction: async () => {
          throw new Error('firestore giù');
        },
      },
      localLedger: ledger,
      now: () => NOW,
    });
    assert.equal(broken.source, 'local', 'store che fallisce: si dichiara la fonte locale');
  });

  it('GET /api/news/status espone la quota senza chiamare il modello', async () => {
    const handlers = new Map<string, (req: unknown, res: unknown) => void>();
    const app = {
      get: (routePath: string, ...fns: any[]) => void handlers.set(routePath, fns[fns.length - 1]),
      post: (routePath: string, ...fns: any[]) => void handlers.set(routePath, fns[fns.length - 1]),
    };
    registerNewsRoutes(app, {
      rootDir: tempRoot(),
      env: { NEWS_INGEST: '1' },
      // Una scheda già scritta: `updatedAtMs` è l'ora dell'ultimo giro.
      store: createMemoryNewsStore([
        { ticker: 'ISP.MI', updatedAtMs: NOW - 5 * 60_000, items: [] },
      ]),
      targets: () => [],
      now: () => NOW,
      hourlyUsage: async () => ({
        used: 9,
        limit: 12,
        remaining: 3,
        windowMs: HOUR,
        resetsAtMs: NOW + 20 * 60_000,
        source: 'shared',
      }),
    });

    let body: any = null;
    let status = 200;
    const res = {
      status: (code: number) => {
        status = code;
        return { json: (value: unknown) => void (body = value) };
      },
      json: (value: unknown) => void (body = value),
    };
    handlers.get(NEWS_STATUS_PATH)!({}, res);
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(status, 200);
    assert.equal(body.ingestEnabled, true);
    assert.deepEqual(
      body.lastRun,
      { atMs: NOW - 5 * 60_000, ageMs: 5 * 60_000, staleMs: 15 * 60_000, source: 'store' },
      'l ora dell ultimo giro arriva dall archivio condiviso'
    );
    assert.deepEqual(body.hourly, {
      used: 9,
      limit: 12,
      remaining: 3,
      windowMs: HOUR,
      resetsAtMs: NOW + 20 * 60_000,
      source: 'shared',
    });
  });

  it('GET /api/news/status ricade sull\'heartbeat quando l\'archivio è vuoto', async () => {
    const root = tempRoot();
    fs.mkdirSync(path.join(root, 'artifacts', 'news'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'artifacts', 'news', 'heartbeat.json'),
      JSON.stringify({ version: 1, runAtMs: NOW - 2 * 60_000, status: 'ok' }),
      'utf8'
    );
    const handlers = new Map<string, (req: unknown, res: unknown) => void>();
    const app = {
      get: (routePath: string, ...fns: any[]) => void handlers.set(routePath, fns[fns.length - 1]),
      post: (routePath: string, ...fns: any[]) => void handlers.set(routePath, fns[fns.length - 1]),
    };
    registerNewsRoutes(app, {
      rootDir: root,
      env: { NEWS_INGEST: '1' },
      store: createMemoryNewsStore(),
      targets: () => [],
      now: () => NOW,
    });

    let body: any = null;
    const res = {
      status: () => ({ json: (value: unknown) => void (body = value) }),
      json: (value: unknown) => void (body = value),
    };
    handlers.get(NEWS_STATUS_PATH)!({}, res);
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(body.lastRun.source, 'heartbeat', 'senza archivio resta il file dell istanza');
    assert.equal(body.lastRun.atMs, NOW - 2 * 60_000);
    assert.equal(body.lastRun.ageMs, 2 * 60_000);
    assert.equal(body.hourly, null);
  });

  it('GET /api/news/status tiene in cache lastRun e ricalcola l\'età', async () => {
    const inner = createMemoryNewsStore([
      { ticker: 'ISP.MI', updatedAtMs: NOW - 5 * 60_000, items: [] },
    ]);
    let loadAllCalls = 0;
    const store = {
      ...inner,
      loadAll: async () => {
        loadAllCalls += 1;
        return inner.loadAll();
      },
    };
    const handlers = new Map<string, (req: unknown, res: unknown) => void>();
    const app = {
      get: (routePath: string, ...fns: any[]) => void handlers.set(routePath, fns[fns.length - 1]),
      post: (routePath: string, ...fns: any[]) => void handlers.set(routePath, fns[fns.length - 1]),
    };
    let nowMs = NOW;
    registerNewsRoutes(app, {
      rootDir: tempRoot(),
      env: { NEWS_INGEST: '1' },
      store,
      targets: () => [],
      now: () => nowMs,
    });

    const call = async () => {
      let body: any = null;
      const res = {
        status: () => ({ json: (value: unknown) => void (body = value) }),
        json: (value: unknown) => void (body = value),
      };
      handlers.get(NEWS_STATUS_PATH)!({}, res);
      await new Promise((resolve) => setImmediate(resolve));
      return body;
    };

    const first = await call();
    nowMs += 2_000; // dentro la finestra della cache (5s)
    const second = await call();

    assert.equal(loadAllCalls, 1, 'due letture ravvicinate fanno una sola scansione dell archivio');
    assert.equal(second.lastRun.atMs, first.lastRun.atMs, 'l ora del giro non cambia dentro la cache');
    assert.equal(first.lastRun.ageMs, 5 * 60_000);
    assert.equal(second.lastRun.ageMs, 5 * 60_000 + 2_000, 'l età si ricalcola a ogni risposta');

    nowMs += 10_000; // oltre il TTL
    const third = await call();
    assert.equal(loadAllCalls, 2, 'scaduta la cache si rilegge l archivio');
    assert.equal(third.lastRun.ageMs, 5 * 60_000 + 12_000);
  });

  it('lo script mostra la quota locale e avvisa quando è chiusa', () => {
    const dir = tempRoot();
    const budgetFile = path.join(dir, 'ai_llm_budget.json');
    fs.writeFileSync(
      budgetFile,
      JSON.stringify({
        version: 1,
        savedAtMs: Date.now(),
        windowMs: HOUR,
        users: { [NEWS_JOB_BUDGET_UID]: Array.from({ length: 12 }, (_, index) => Date.now() - index * 60_000) },
      }),
      'utf8'
    );
    const run = spawnSync('bash', ['scripts/diagnose_news_feed.sh'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        APP_URL: '',
        HEARTBEAT: path.join(dir, 'assente.json'),
        BUDGET_FILE: budgetFile,
        NEWS_LLM_MAX_CALLS_PER_HOUR: '12',
      },
    });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /quota oraria: 12\/12 chiamate AI \(0 restanti\)/);
    assert.match(run.stdout, /registro locale, solo questa istanza/);
    assert.match(run.stdout, /quota CHIUSA/);
  });

  it('la cache della quota riusa la lettura per pochi secondi', async () => {
    let reads = 0;
    let nowMs = NOW;
    const usage = (used: number) => ({
      used,
      limit: 12,
      remaining: 12 - used,
      windowMs: HOUR,
      resetsAtMs: null,
      source: 'local' as const,
    });
    const reader = createCachedNewsHourlyUsageReader(
      { env: {} },
      {
        cacheMs: 5_000,
        now: () => nowMs,
        read: async () => {
          reads += 1;
          return usage(reads);
        },
      }
    );

    assert.equal(newsStatusCacheMs({}), 5_000, 'default dichiarato');
    assert.equal(newsStatusCacheMs({ NEWS_STATUS_CACHE_MS: '0' }), 0, '0 spegne la cache');
    assert.equal(newsStatusCacheMs({ NEWS_STATUS_CACHE_MS: 'x' }), 5_000, 'env non valido: default');

    const [first, second] = await Promise.all([reader.read(), reader.read()]);
    assert.equal(reads, 1, 'due letture concorrenti fanno una transazione');
    assert.equal(first.used, 1);
    assert.equal(second.used, 1);

    nowMs += 4_999;
    assert.equal((await reader.read()).used, 1, 'dentro il TTL resta la lettura vecchia');
    assert.equal(reads, 1);

    nowMs += 1;
    assert.equal((await reader.read()).used, 2, 'scaduto il TTL si rilegge');
    assert.equal(reads, 2);

    reader.clear();
    assert.equal((await reader.read()).used, 3, 'clear butta la cache');

    let failures = 0;
    const broken = createCachedNewsHourlyUsageReader(
      { env: {} },
      {
        cacheMs: 5_000,
        now: () => nowMs,
        read: async () => {
          failures += 1;
          if (failures === 1) throw new Error('firestore giù');
          return usage(0);
        },
      }
    );
    await assert.rejects(broken.read(), /firestore giù/);
    assert.equal((await broken.read()).used, 0, 'un errore non resta in cache');
    assert.equal(failures, 2);
  });
});
