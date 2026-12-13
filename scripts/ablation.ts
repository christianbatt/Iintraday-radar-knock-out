#!/usr/bin/env bun
/**
 * scripts/ablation.ts — Task 2.5 (Sprint 2): ablation studies A-H.
 *
 * Cosa misura: la pipeline REALE (scripts/headless_pipeline.ts -> src/) sugli
 * stessi punti di decisione, cambiando UNA variabile per volta. I punti sono
 * costruiti da barre Yahoo reali (60 giorni di 5m + 6 mesi di 1d, cache in
 * artifacts/universe/). Per ogni lato sono stampati: valutazioni, trade emessi,
 * Return%, R medio, hit rate, ProfitFactor, i gate che hanno bloccato e i veti.
 *
 * Ipotesi comuni (vedi scripts/baseline_sprint2.ts): 1% di capitale a rischio
 * per trade, equity composta, R realizzato su stop/T1 con orizzonte 3600 s,
 * Sharpe = media/DS per trade (non annualizzato). Nessun costo, nessuna leva.
 *
 * Limite dichiarato: il replay non ha catalizzatore ne' notizie, quindi il
 * contributo news (W_NEWS = 10 punti) vale sempre zero. I punteggi sono percio'
 * piu' bassi della pipeline live e le soglie di score pesano piu' che in produzione.
 *
 * Varianti:
 *   A  T1_R 1.35 (attuale) vs 1.60
 *   B  MIN_SCORE 60/70 (attuali) vs 48/58 (baseline Sprint 1)
 *   C  MIN_RVOL 1.10/1.40 (attuali) vs 0.85/1.15
 *   D  VWAP_HARD_GATE true (attuale) vs false
 *   E  rimozione gate G1/G3/G5/G6: il codice attuale li ha gia' rimossi, quindi
 *      il lato "prima" NON e' misurabile senza il vecchio codice. Nessun numero
 *      inventato: il lato prima resta non misurato.
 *   F  non definito nel piano: nessuna variante eseguita.
 *   G  LEVE_US [5,7,10,15,20,25] (attuale) vs [10,15,20,25] (griglia LEVE)
 *   H  non definito nel piano: nessuna variante eseguita.
 *
 * Uso:
 *   npx tsx scripts/ablation.ts
 *   npx tsx scripts/ablation.ts --days=42 --step=5 --refresh
 */
import { TRADING_PARAMS } from '../src/config/tradingParams';
import { DEFAULT_TRADE_REPUBLIC_UNDERLYINGS } from '../src/data/defaultUnderlyings';
import {
  BASELINE_SYMBOLS,
  arg,
  applyOverrides,
  blockedHistogram,
  buildDataset,
  hasFlag,
  loadSeries,
  metrics,
  runEngine,
  type Metrics,
  type Overrides,
  type Series,
  type TradeRow,
} from './baseline_sprint2';

interface Side {
  label: string;
  overrides: Overrides;
  /** true = nessun run possibile: si stampa il motivo al posto dei numeri. */
  notMeasurable?: string;
}

interface Variant {
  id: string;
  title: string;
  sides: Side[];
  /** Override comuni a tutti i lati (es. soglia di score che sblocca il segnale). */
  base?: Overrides;
  note?: string;
}

const VARIANTS: Variant[] = [
  {
    id: 'A',
    title: 'T1_R',
    base: { MIN_SCORE_EU: 48, MIN_SCORE_US: 58 },
    note: 'base MIN_SCORE 48/58: con 60/70 il segnale e zero e la variante non e misurabile',
    sides: [
      { label: 'T1_R 1.35 (attuale)', overrides: {} },
      { label: 'T1_R 1.60', overrides: { T1_R: 1.6 } },
    ],
  },
  {
    id: 'B',
    title: 'MIN_SCORE EU/US',
    sides: [
      { label: '60/70 (attuali)', overrides: {} },
      { label: '48/58 (Sprint 1)', overrides: { MIN_SCORE_EU: 48, MIN_SCORE_US: 58 } },
    ],
  },
  {
    id: 'C',
    title: 'MIN_RVOL EU/US',
    base: { MIN_SCORE_EU: 48, MIN_SCORE_US: 58 },
    note: 'base MIN_SCORE 48/58: con 60/70 il segnale e zero e la variante non e misurabile',
    sides: [
      { label: '1.10/1.40 (attuali)', overrides: {} },
      { label: '0.85/1.15', overrides: { MIN_RVOL_EU: 0.85, MIN_RVOL_US: 1.15 } },
    ],
  },
  {
    id: 'D',
    title: 'VWAP_HARD_GATE',
    base: { MIN_SCORE_EU: 48, MIN_SCORE_US: 58 },
    note: 'base MIN_SCORE 48/58: con 60/70 il segnale e zero e la variante non e misurabile',
    sides: [
      { label: 'true (attuale)', overrides: {} },
      { label: 'false', overrides: { VWAP_HARD_GATE: false } },
    ],
  },
  {
    id: 'E',
    title: 'Gate G1/G3/G5/G6',
    sides: [
      {
        label: 'con G1/G3/G5/G6',
        overrides: {},
        notMeasurable: 'non misurabile: il codice attuale non li calcola piu (nessun interruttore)',
      },
      { label: 'senza G1/G3/G5/G6 (attuale)', overrides: {} },
    ],
  },
  {
    id: 'F',
    title: 'non definito nel piano',
    sides: [{ label: 'F', overrides: {}, notMeasurable: 'non definito nel piano: nessuna variante eseguita' }],
  },
  {
    id: 'G',
    title: 'LEVE_US',
    base: { MIN_SCORE_EU: 48, MIN_SCORE_US: 58 },
    note: 'base MIN_SCORE 48/58: con 60/70 il segnale e zero e la variante non e misurabile',
    sides: [
      { label: '[5,7,10,15,20,25] (attuale)', overrides: {} },
      { label: '[10,15,20,25] (griglia LEVE)', overrides: { LEVE_US: TRADING_PARAMS.LEVE } },
    ],
  },
  {
    id: 'H',
    title: 'non definito nel piano',
    sides: [{ label: 'H', overrides: {}, notMeasurable: 'non definito nel piano: nessuna variante eseguita' }],
  },
];

function fmt(value: number | null, digits = 2): string {
  return value === null ? 'n/d' : value.toFixed(digits);
}

function line(side: Side, m: Metrics | null, rowCount: number | null): string {
  if (side.notMeasurable !== undefined) {
    return `${side.label.padEnd(28)} ${side.notMeasurable}`;
  }
  if (m === null || rowCount === null) return `${side.label.padEnd(28)} dati insufficienti`;
  return (
    `${side.label.padEnd(28)} valutazioni=${String(m.evaluations).padStart(5)} trade=${String(m.trades).padStart(4)} ` +
    `Return%=${fmt(m.returnPct).padStart(7)} meanR=${fmt(m.meanR, 3).padStart(7)} hit%=${fmt(m.winRatePct, 1).padStart(5)} ` +
    `PF=${fmt(m.profitFactor).padStart(5)} MaxDD%=${fmt(m.maxDdPct).padStart(5)}`
  );
}

function topBlocks(rows: readonly TradeRow[]): string {
  const hist = blockedHistogram(rows).slice(0, 5);
  return hist.length === 0 ? 'nessun blocco' : hist.map(([k, n]) => `${k}=${n}`).join(' ');
}

async function main(): Promise<void> {
  const days = Number(arg('days', '42'));
  const stepMin = Number(arg('step', '5'));
  const refresh = hasFlag('refresh');
  const symbolsArg = arg('symbols', BASELINE_SYMBOLS.join(','));
  const symbols =
    symbolsArg === 'all'
      ? DEFAULT_TRADE_REPUBLIC_UNDERLYINGS.map((u) => u.ticker)
      : symbolsArg
          .split(',')
          .map((s) => s.trim())
          .filter((s) => s.length > 0);

  const seriesBySymbol = new Map<string, Series>();
  const errors: string[] = [];
  for (const symbol of symbols) {
    try {
      seriesBySymbol.set(symbol, await loadSeries(symbol, refresh));
    } catch (e) {
      errors.push(`${symbol}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  const dataset = buildDataset(symbols, seriesBySymbol, days, stepMin);
  console.log(
    `Ablation Sprint 2 | simboli ${symbols.length} | ${days} sedute | passo ${stepMin} min | ` +
      `punti di decisione ${dataset.points.length}`
  );
  console.log(
    'Ipotesi: 1% di capitale a rischio per trade, equity composta, R su stop/T1 con orizzonte 3600 s, nessun costo.\n' +
      'Limite: il replay non ha catalizzatore/news (W_NEWS = 0), quindi i punteggi sono piu bassi del live.\n'
  );
  for (const note of [...dataset.missing, ...errors]) console.log(`nota: ${note}`);

  const reference = runEngine(dataset);
  console.log(
    `\nRiferimento con i parametri correnti del repo: ${line({ label: 'attuale', overrides: {} }, metrics(reference), reference.length)}`
  );
  console.log(`  blocchi: ${topBlocks(reference)}`);

  for (const variant of VARIANTS) {
    console.log(`\n=== ${variant.id} — ${variant.title} ===`);
    if (variant.note !== undefined) console.log(`nota: ${variant.note}`);
    for (const side of variant.sides) {
      if (side.notMeasurable !== undefined) {
        console.log(line(side, null, null));
        continue;
      }
      const restore = applyOverrides({ ...variant.base, ...side.overrides });
      let rows: TradeRow[] = [];
      try {
        rows = runEngine(dataset);
      } finally {
        restore();
      }
      const m = metrics(rows);
      console.log(line(side, m, rows.length));
      console.log(`  blocchi: ${topBlocks(rows)}`);
    }
  }

  console.log('\nNessun numero e inventato: "n/d" = nessun trade, "non misurabile" = variante non eseguibile sul codice attuale.');
}

main().catch((error) => {
  console.error('Errore:', error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
