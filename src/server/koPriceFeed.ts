/**
 * KO Price Feed — Interfaccia e implementazioni per i prezzi dei certificati
 * Knock-Out.
 *
 * Sprint 1: `MockKOPriceFeed` per sviluppo e test (nessuna rete).
 * Sprint 3: `RealKOPriceFeed` con API Trade Republic / Lang & Schwarz.
 *
 * Il codice sorgente dipende solo dall'interfaccia `KOPriceFeed`: la
 * simulazione sta in una classe separata e non entra nella logica di trading.
 */

export type KOPriceSource = 'TR_API' | 'LS_API' | 'WEB_SCRAPE' | 'MOCK';

export interface KOPriceSnapshot {
  ticker: string;
  barrier: number;
  leverage: number;
  bid: number;
  ask: number;
  spread: number;
  timestamp: number;
  source: KOPriceSource;
}

export interface KOPriceFeed {
  getPrice(ticker: string, barrier: number, leverage: number): Promise<KOPriceSnapshot>;
  getPrices(
    tickers: string[],
    barriers: number[],
    leverages: number[]
  ): Promise<KOPriceSnapshot[]>;
}

/**
 * Mock implementation per sviluppo e test.
 * Simula spread bid/ask realistico (0.2% mid price).
 */
export class MockKOPriceFeed implements KOPriceFeed {
  private cache = new Map<string, KOPriceSnapshot>();
  private readonly baseSpreadPct = 0.002; // 0.2% spread simulato

  async getPrice(ticker: string, barrier: number, leverage: number): Promise<KOPriceSnapshot> {
    const key = `${ticker}|${barrier}|${leverage}`;
    const cached = this.cache.get(key);
    if (cached) return cached;

    const underlyingPrice = await this.fetchUnderlyingPrice(ticker);
    const certPrice = this.calculateCertPrice(underlyingPrice, barrier, leverage);
    const halfSpread = (certPrice * this.baseSpreadPct) / 2;

    const snapshot: KOPriceSnapshot = {
      ticker,
      barrier,
      leverage,
      bid: Number((certPrice - halfSpread).toFixed(4)),
      ask: Number((certPrice + halfSpread).toFixed(4)),
      spread: Number((2 * halfSpread).toFixed(4)),
      timestamp: Date.now(),
      source: 'MOCK',
    };

    this.cache.set(key, snapshot);
    return snapshot;
  }

  async getPrices(
    tickers: string[],
    barriers: number[],
    leverages: number[]
  ): Promise<KOPriceSnapshot[]> {
    if (tickers.length !== barriers.length || tickers.length !== leverages.length) {
      throw new Error(
        'Arrays length mismatch: tickers, barriers, leverages must have same length'
      );
    }
    const promises = tickers.map((t, i) => this.getPrice(t, barriers[i], leverages[i]));
    return Promise.all(promises);
  }

  /** Override per test con prezzi noti */
  setMockPrice(
    ticker: string,
    barrier: number,
    leverage: number,
    bid: number,
    ask: number
  ): void {
    const key = `${ticker}|${barrier}|${leverage}`;
    this.cache.set(key, {
      ticker,
      barrier,
      leverage,
      bid,
      ask,
      spread: Number((ask - bid).toFixed(4)),
      timestamp: Date.now(),
      source: 'MOCK',
    });
  }

  clearCache(): void {
    this.cache.clear();
  }

  private async fetchUnderlyingPrice(ticker: string): Promise<number> {
    // TODO: [SPRINT-3] Integrare con la cache Yahoo Finance esistente (yahooCrumbCache.ts)
    const mockPrices: Record<string, number> = {
      'ASML.AS': 650,
      'SAP.DE': 200,
      AAPL: 180,
      NVDA: 140,
      TSLA: 250,
      MSFT: 400,
      AMZN: 180,
      META: 500,
      GOOGL: 140,
      AMD: 160,
      ARM: 120,
      MU: 100,
    };
    return mockPrices[ticker] || 100;
  }

  private calculateCertPrice(underlying: number, barrier: number, leverage: number): number {
    // Formula standard Turbo: |underlying - barrier| * parity / fxRate
    // Parity = 1 per azionario, fxRate = 1 per EUR denominated
    const distance = Math.abs(underlying - barrier);
    return Number((distance / leverage).toFixed(4));
  }
}

/**
 * Factory per ottenere l'istanza adatta all'ambiente.
 * La produzione userà `RealKOPriceFeed` quando sarà disponibile.
 */
export function createKOPriceFeed(): KOPriceFeed {
  if (process.env.NODE_ENV === 'production' && process.env.TR_API_KEY) {
    // TODO: [SPRINT-3] return new RealKOPriceFeed(process.env.TR_API_KEY);
    console.warn(
      '[koPriceFeed] TR_API_KEY set but RealKOPriceFeed not implemented, falling back to MOCK'
    );
  }
  return new MockKOPriceFeed();
}

// Export singleton per uso conveniente (test only)
export const defaultKOPriceFeed = createKOPriceFeed();
