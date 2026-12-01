/**
 * ESPERIMENTI SHADOW V2 — varianti pre-registrate, spente di default.
 *
 * Perche' esiste questo file: cambiare `TARGET_R` o la barriera verticale dentro
 * `SHADOW_V2_HYPOTHESES` cambierebbe il comportamento live e storico, e con 14
 * giorni di dati ogni confronto fatto e disfatto sugli stessi numeri e'
 * overfitting. Qui le varianti sono **dichiarate una volta**, con un id stabile,
 * e il runner (`scripts/audit_v2_variants.ts`) le valuta solo su sessioni
 * successive alla registrazione (`artifacts/audit/shadow-v2-experiment-preregistration.json`).
 *
 * Regole:
 * - il default resta il controllo (`TARGET_R` 1,35 · 18 barre · nessun tetto);
 * - il live usa una variante solo con `SHADOW_V2_EXPERIMENT=1` **e**
 *   `SHADOW_V2_VARIANT=<id registrato>`; senza entrambi non cambia nulla;
 * - una variante sconosciuta o fuori intervallo viene ignorata, non corretta in
 *   silenzio.
 */

export interface ShadowV2Variant {
  id: string;
  /** Multiplo di rischio del target 1. */
  targetR: number;
  /** Barriera verticale in barre 5m. */
  verticalBars: number;
  /** Applica il tetto di leva KO per i titoli ad alta beta (src/config/koLeverageCap.ts). */
  capLeverage: boolean;
}

// I valori del controllo sono scritti qui per non creare un ciclo di import con
// `shadowV2.ts` (che importa questo modulo). `shadow_v2.test.ts` verifica che
// coincidano con `SHADOW_V2_HYPOTHESES`: se qualcuno cambia l'ipotesi base senza
// toccare il controllo, il test diventa rosso.
export const SHADOW_V2_CONTROL_TARGET_R = 1.35;
export const SHADOW_V2_CONTROL_VERTICAL_BARS = 18;

export const SHADOW_V2_CONTROL_VARIANT: ShadowV2Variant = {
  id: 'control',
  targetR: SHADOW_V2_CONTROL_TARGET_R,
  verticalBars: SHADOW_V2_CONTROL_VERTICAL_BARS,
  capLeverage: false,
};

/**
 * Varianti registrate il 2026-12-01, prima di guardare i risultati. Gli id non
 * cambiano: un confronto futuro con lo stesso id e' lo stesso esperimento.
 */
export const SHADOW_V2_REGISTERED_VARIANTS: readonly ShadowV2Variant[] = [
  { id: 'target-1.0', targetR: 1.0, verticalBars: SHADOW_V2_CONTROL_VERTICAL_BARS, capLeverage: false },
  { id: 'target-1.6', targetR: 1.6, verticalBars: SHADOW_V2_CONTROL_VERTICAL_BARS, capLeverage: false },
  { id: 'vertical-12', targetR: SHADOW_V2_CONTROL_TARGET_R, verticalBars: 12, capLeverage: false },
  { id: 'vertical-24', targetR: SHADOW_V2_CONTROL_TARGET_R, verticalBars: 24, capLeverage: false },
  { id: 'leverage-cap', targetR: SHADOW_V2_CONTROL_TARGET_R, verticalBars: SHADOW_V2_CONTROL_VERTICAL_BARS, capLeverage: true },
] as const;

export const SHADOW_V2_VARIANTS: readonly ShadowV2Variant[] = [
  SHADOW_V2_CONTROL_VARIANT,
  ...SHADOW_V2_REGISTERED_VARIANTS,
];

/** Validazione: una variante fuori da questi limiti non e' ammessa. */
export function normalizeShadowV2Variant(
  input: Partial<ShadowV2Variant> & { id: string }
): ShadowV2Variant | null {
  const targetR = Number(input.targetR);
  const verticalBars = Number(input.verticalBars);
  if (!Number.isFinite(targetR) || targetR < 0.5 || targetR > 3) return null;
  if (!Number.isInteger(verticalBars) || verticalBars < 6 || verticalBars > 48) return null;
  return {
    id: input.id,
    targetR,
    verticalBars,
    capLeverage: input.capLeverage === true,
  };
}

export function shadowV2VariantById(id: string | null | undefined): ShadowV2Variant | null {
  if (typeof id !== 'string') return null;
  return SHADOW_V2_VARIANTS.find((variant) => variant.id === id) ?? null;
}

/**
 * REGOLA DI PORTAFOGLIO PRE-REGISTRATA — un solo ingresso per ticker/sessione/direzione.
 *
 * Perche' non e' una variante del motore: il motore genera un segnale per ogni
 * reclaim utile, quindi lo stesso ticker puo' entrare piu' volte nella stessa
 * sessione e nella stessa direzione. Sono ingressi veri, ma non sono scommesse
 * indipendenti: il secondo pagherebbe due volte lo stesso movimento. La regola
 * tiene il primo segnale della chiave `ticker|sessione|direzione` e scarta i
 * successivi, senza toccare ingressi, stop, target o barriera (che restano quelli
 * del controllo).
 *
 * Non e' applicata in produzione: la usa solo il runner `audit:v2-dependence`,
 * sulle sessioni successive alla registrazione (`artifacts/audit/shadow-v2-dedupe-preregistration.json`).
 */
export const SHADOW_V2_DEDUPE_VARIANT_ID = 'dedupe-first-signal';

export type ShadowV2DedupeFields = {
  ticker: string;
  sessionDate: string;
  direction: string;
  signalBarTs: number;
};

/** Chiave della regola: stesso ticker, stessa sessione, stessa direzione. */
export function shadowV2DedupeKey(record: Pick<ShadowV2DedupeFields, 'ticker' | 'sessionDate' | 'direction'>): string {
  return `${record.ticker}|${record.sessionDate}|${record.direction}`;
}

/**
 * Tiene il primo segnale di ogni chiave (per `signalBarTs`, a parita' l'ordine
 * di input) e restituisce anche gli scarti, cosi' il report puo' dichiararli.
 */
export function dedupeShadowV2FirstSignal<T extends ShadowV2DedupeFields>(
  records: readonly T[]
): { kept: T[]; dropped: T[] } {
  const ordered = records
    .map((record, index) => ({ record, index }))
    .sort((a, b) => a.record.signalBarTs - b.record.signalBarTs || a.index - b.index);
  const seen = new Set<string>();
  const kept: T[] = [];
  const dropped: T[] = [];
  for (const entry of ordered) {
    const key = shadowV2DedupeKey(entry.record);
    if (seen.has(key)) {
      dropped.push(entry.record);
      continue;
    }
    seen.add(key);
    kept.push(entry.record);
  }
  return { kept, dropped };
}

/**
 * REGOLA DI PORTAFOGLIO PRE-REGISTRATA — tetto ai trade aperti contemporaneamente.
 *
 * Perche' serve: il motore genera un segnale per ogni ticker che rispetta le
 * condizioni, quindi lo stesso pomeriggio puo' avere fino a 11 posizioni aperte
 * insieme. A rischio fisso per trade il rischio di sessione diventa 11 volte
 * quello nominale, e un solo movimento di mercato le muove tutte.
 *
 * La regola scarta (non mette in coda) il segnale che entrerebbe con `cap`
 * posizioni gia' aperte; lo scarto non occupa slot. Ingressi, stop, target e
 * barriera restano quelli del controllo, e non e' attiva in produzione: la usa
 * solo `audit:v2-dependence` sulle sessioni successive alla registrazione
 * (`artifacts/audit/shadow-v2-concurrency-cap-preregistration.json`).
 */
export const SHADOW_V2_CONCURRENCY_CAP_VARIANT_ID = 'cap-concurrent-3';
export const SHADOW_V2_CONCURRENCY_CAP = 3;

export type ShadowV2ConcurrencyCappable = {
  signalBarTs: number;
  entryBarTs?: number | null;
  exitBarTs?: number | null;
};

/**
 * Tiene i trade in ordine cronologico finche' le posizioni aperte restano sotto
 * il tetto. Intervalli semiaperti `[entry, exit)`, coerenti con il diagnostico
 * di concorrenza del riepilogo: chi chiude sulla barra k libera lo slot per chi
 * entra sulla stessa barra.
 */
export function capShadowV2ConcurrentTrades<T extends ShadowV2ConcurrencyCappable>(
  records: readonly T[],
  cap: number = SHADOW_V2_CONCURRENCY_CAP
): { kept: T[]; dropped: T[] } {
  if (!Number.isInteger(cap) || cap < 1) {
    throw new RangeError('capShadowV2ConcurrentTrades: il cap deve essere un intero >= 1');
  }
  const ordered = records
    .map((record, index) => ({ record, index }))
    .sort((a, b) => {
      const startA = a.record.entryBarTs ?? a.record.signalBarTs;
      const startB = b.record.entryBarTs ?? b.record.signalBarTs;
      return startA - startB || a.index - b.index;
    });

  const kept: T[] = [];
  const dropped: T[] = [];
  const openEnds: number[] = [];
  for (const { record } of ordered) {
    const start = record.entryBarTs ?? record.signalBarTs;
    const end = Math.max(start + 1, record.exitBarTs ?? start);
    for (let i = openEnds.length - 1; i >= 0; i -= 1) {
      if (openEnds[i] <= start) openEnds.splice(i, 1);
    }
    if (openEnds.length >= cap) {
      dropped.push(record);
      continue;
    }
    kept.push(record);
    openEnds.push(end);
  }
  return { kept, dropped };
}

/**
 * SOTTO-ANALISI PRE-REGISTRATA — solo US SHORT.
 *
 * Il sottoinsieme e' stato guardato in-sample (37 righe, +0,263 R lordo medio)
 * prima di scrivere questa regola: per questo conta solo sulle sessioni
 * successive alla registrazione (`artifacts/audit/shadow-v2-us-short-preregistration.json`).
 * Il criterio di conferma e' fissato qui, non dopo aver visto l'esito.
 */
export const SHADOW_V2_US_SHORT_SUBSET = {
  id: 'us-short',
  market: 'US',
  direction: 'SHORT',
} as const;

export function isInShadowV2UsShortSubset(record: { market: string; direction: string }): boolean {
  return record.market === SHADOW_V2_US_SHORT_SUBSET.market && record.direction === SHADOW_V2_US_SHORT_SUBSET.direction;
}

/**
 * Variante attiva nel percorso live. Doppia chiave: il flag generale
 * (`SHADOW_V2_EXPERIMENT=1`) e l'id esplicito. Senza, e' il controllo.
 */
export function activeShadowV2Variant(
  env: Record<string, string | undefined>
): ShadowV2Variant {
  if (env.SHADOW_V2_EXPERIMENT !== '1') return SHADOW_V2_CONTROL_VARIANT;
  const variant = shadowV2VariantById(env.SHADOW_V2_VARIANT);
  return variant ?? SHADOW_V2_CONTROL_VARIANT;
}
