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
