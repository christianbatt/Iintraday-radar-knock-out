/**
 * Fase 3.2 — direttive testuali della LLM -> proposte parametriche.
 *
 * Il parser e' puro: non legge file, non scrive nulla, non lancia mai per un
 * testo sporco. Prende frasi come "riduci minScoreEU a 44" o "alza RVOL US a
 * 1.3" e restituisce `ParameterProposal` gia' validati sul range del parametro.
 *
 * Regole:
 * - verbo: riduci/alza/imposta/abilita/disabilita (e sinonimi inglesi);
 * - parametro: alias italiani e inglesi, con mercato EU/US dedotto dal testo;
 * - valore: assoluto ("a 44", "1.3x", "0.8%") oppure relativo ("del 10%");
 * - senza numero si applica il passo del parametro (o il toggle per i boolean);
 * - valore fuori range: la direttiva viene scartata con un motivo, mai clampata.
 */
import { randomUUID } from 'node:crypto';
import type {
  ExclusionCategory,
  ParameterProposal,
  SystemParameters,
} from '../types/radar';
import { LEARNING_PREDICATE_IDS } from './learningValidator';
import type { LearningPredicateId } from './learningValidator';
import { PARAMETER_RANGES, validateParameterRange } from './paramCorrections';

export type MarketScope = 'EU' | 'US' | 'GLOBAL';

/** Chiavi parametriche che il parser puo' proporre. */
export type ProposalParameterKey =
  | 'minScore'
  | 'minScoreEurope'
  | 'minScoreUSA'
  | 'minGapEurope'
  | 'minGapUSA'
  | 'minRvol'
  | 'minRvolEurope'
  | 'minRvolUSA'
  | 'minAvgVolume'
  | 'normalRiskMultiplier'
  | 'target1Multiplier'
  | 'target2Multiplier'
  | 'triggerOffsetPercent'
  | 'rsiFilterActive';

export interface RejectedDirective {
  directive: string;
  reason: string;
}

export interface ParseLLMResult {
  proposals: ParameterProposal[];
  rejected: RejectedDirective[];
}

export interface ParseLLMOptions {
  now?: Date;
  /** Confidenza quando la LLM non ne fornisce una (default 0.7). */
  defaultConfidence?: number;
  /** Confidenze allineate per indice alle direttive ricevute. */
  confidences?: readonly number[];
  source?: ParameterProposal['source'];
  /** Per test deterministici; default: uuid. */
  idFactory?: (parameterKey: string, proposedValue: number | boolean | string) => string;
}

type ParameterBase =
  | 'score'
  | 'rvol'
  | 'gap'
  | 'volume'
  | 'risk'
  | 'target1'
  | 'target2'
  | 'offset'
  | 'rsi';

type Direction = 'increase' | 'decrease' | 'set' | 'enable' | 'disable';

interface BaseSpec {
  base: ParameterBase;
  aliases: readonly string[];
  category: ExclusionCategory;
  /** Gate che meglio descrive la categoria; assente se non c'e' un gate adatto. */
  gate?: string;
  /** Passo applicato quando la direttiva non dichiara un numero. */
  step: number;
  /** Chiave numerica per mercato; null per il filtro booleano RSI. */
  numericKey: ((market: MarketScope) => ProposalParameterKey) | null;
}

const DEFAULT_CONFIDENCE = 0.7;

/**
 * L'ordine conta: le basi piu' specifiche stanno prima. Gli alias sono cercati
 * come sottostringa del testo normalizzato; vince la corrispondenza piu' lunga.
 */
const BASE_SPECS: readonly BaseSpec[] = [
  {
    base: 'target2',
    aliases: ['secondo target', 'target 2', 'target2', 't2'],
    category: 'ATR_INSUFFICIENT',
    gate: 'G12',
    step: 0.25,
    numericKey: () => 'target2Multiplier',
  },
  {
    base: 'target1',
    aliases: ['primo target', 'target 1', 'target1', 't1'],
    category: 'ATR_INSUFFICIENT',
    gate: 'G12',
    step: 0.25,
    numericKey: () => 'target1Multiplier',
  },
  {
    base: 'offset',
    aliases: ['offset trigger', 'trigger offset', 'offset di ingresso', 'offset percentuale', 'offset'],
    category: 'GAP_INSUFFICIENT',
    gate: 'G4',
    step: 0.25,
    numericKey: () => 'triggerOffsetPercent',
  },
  {
    base: 'volume',
    aliases: ['volume medio', 'volumi medi', 'avg volume', 'volume minimo', 'liquidita'],
    category: 'ATR_INSUFFICIENT',
    gate: 'G1',
    step: 500_000,
    numericKey: () => 'minAvgVolume',
  },
  {
    base: 'rvol',
    aliases: ['volume relativo', 'volumi relativi', 'relative volume', 'minrvol', 'rvol'],
    category: 'RVOL_INSUFFICIENT',
    step: 0.1,
    numericKey: (market) =>
      market === 'EU' ? 'minRvolEurope' : market === 'US' ? 'minRvolUSA' : 'minRvol',
  },
  {
    base: 'gap',
    aliases: ['min gap', 'gap minimo', 'soglia gap', 'gap'],
    category: 'GAP_INSUFFICIENT',
    gate: 'G4',
    step: 0.1,
    // Non esiste un gap globale: EU e US hanno soglie separate.
    numericKey: (market) => (market === 'US' ? 'minGapUSA' : 'minGapEurope'),
  },
  {
    base: 'risk',
    aliases: ['moltiplicatore rischio', 'moltiplicatore di rischio', 'rischio per trade', 'normalrisk', 'rischio', 'risk'],
    category: 'ATR_INSUFFICIENT',
    gate: 'G8',
    step: 0.1,
    numericKey: () => 'normalRiskMultiplier',
  },
  {
    base: 'score',
    aliases: ['punteggio minimo', 'minimo punteggio', 'soglia punteggio', 'soglia score', 'minscore', 'min score', 'score minimo', 'punteggio', 'score'],
    category: 'SCORE_BELOW_MIN',
    gate: 'G11',
    step: 2,
    numericKey: (market) =>
      market === 'EU' ? 'minScoreEurope' : market === 'US' ? 'minScoreUSA' : 'minScore',
  },
  {
    base: 'rsi',
    aliases: ['filtro rsi', 'rsi'],
    category: 'RSI_EXTREME',
    step: 0,
    numericKey: null,
  },
];

const MARKET_EU = /\b(eu|europa|europe|europeo|europea|euro)\b/;
const MARKET_US = /\b(us|usa|stati uniti|america|americano|americana)\b/;
// Sui token compattati ("minScoreEU" -> "minscoreeu") non c'e' confine di parola:
// si cerca il suffisso attaccato al nome del parametro.
const MARKET_EU_COMPACT = /(score|rvol|gap|punteggio)(eu|europe|europa)/;
const MARKET_US_COMPACT = /(score|rvol|gap|punteggio)(us|usa)/;

const VERB_DISABLE = /\b(disabilita\w*|disattiva\w*|spegni\w*|spegnere|disable|turn off|off)\b/;
const VERB_ENABLE = /\b(abilita\w*|attiva\w*|accendi\w*|enable|turn on|on)\b/;
const VERB_DECREASE = /\b(riduci\w*|ridurre|riduzion\w*|abbassa\w*|diminuisci\w*|diminuire|calare|calo|reduce|lower|decrease)\b/;
const VERB_INCREASE = /\b(alza\w*|alzare|aumenta\w*|aumento|innalza\w*|maggiora\w*|raise|increase|higher)\b/;
const VERB_SET = /\b(imposta\w*|impostare|fissa\w*|porta\w*|sposta\w*|set|usa|use|portare)\b/;
const RELATIVE_HINT = /\b(del|dello|della|dei|degli|delle|di un|di una|by)\b/;

const NUMBER_RE = /(-?\d+(?:[.,]\d+)?)\s*(%|x|punti|punto|pts|pt)?/;

/** Predicati con soglia: solo se il valore coincide esattamente. */
const PREDICATE_THRESHOLDS: Partial<
  Record<ParameterBase, ReadonlyArray<{ threshold: number; predicate: LearningPredicateId }>>
> = {
  score: [
    { threshold: 40, predicate: 'SCORE_ABOVE_40' },
    { threshold: 50, predicate: 'SCORE_ABOVE_50' },
    { threshold: 60, predicate: 'SCORE_ABOVE_60' },
  ],
  rvol: [
    { threshold: 1, predicate: 'RVOL_ABOVE_1_0' },
    { threshold: 1.2, predicate: 'RVOL_ABOVE_1_2' },
  ],
  gap: [
    { threshold: 0.5, predicate: 'GAP_ABOVE_0_5' },
    { threshold: 1, predicate: 'GAP_ABOVE_1_0' },
  ],
};

function normalize(raw: string): string {
  return raw
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9%.,/+\-\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function clampConfidence(value: unknown, fallback: number): number {
  const numeric = typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  return Math.min(1, Math.max(0, numeric));
}

function detectMarket(text: string): MarketScope {
  const compact = text.replace(/\s+/g, '');
  if (MARKET_EU.test(text) || MARKET_EU_COMPACT.test(compact)) return 'EU';
  if (MARKET_US.test(text) || MARKET_US_COMPACT.test(compact)) return 'US';
  return 'GLOBAL';
}

interface BaseMatch {
  spec: BaseSpec;
  alias: string;
  index: number;
}

function detectBase(text: string): BaseMatch | null {
  let best: BaseMatch | null = null;
  for (const spec of BASE_SPECS) {
    for (const alias of spec.aliases) {
      const index = text.indexOf(alias);
      if (index < 0) continue;
      if (best === null || alias.length > best.alias.length) best = { spec, alias, index };
    }
  }
  return best;
}

function detectDirection(text: string, base: ParameterBase): Direction | null {
  if (base === 'rsi') {
    if (VERB_DISABLE.test(text)) return 'disable';
    if (VERB_ENABLE.test(text)) return 'enable';
  }
  if (VERB_DISABLE.test(text)) return 'disable';
  if (VERB_ENABLE.test(text)) return 'enable';
  if (VERB_DECREASE.test(text)) return 'decrease';
  if (VERB_INCREASE.test(text)) return 'increase';
  if (VERB_SET.test(text)) return 'set';
  return null;
}

function detectNumber(text: string): { value: number; unit: string | null } | null {
  const match = NUMBER_RE.exec(text);
  if (!match) return null;
  const value = Number(match[1].replace(',', '.'));
  if (!Number.isFinite(value)) return null;
  return { value, unit: match[2] ?? null };
}

function roundTo(value: number, integer: boolean): number {
  return integer ? Math.round(value) : Math.round(value * 100) / 100;
}

function currentOf(parameters: SystemParameters, key: ProposalParameterKey): number | boolean | string {
  const value = parameters[key];
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'string') return value;
  return 0;
}

function inferPredicate(
  base: ParameterBase,
  value: number
): { predicate: LearningPredicateId; threshold: number } | null {
  const table = PREDICATE_THRESHOLDS[base];
  if (!table) return null;
  for (const entry of table) {
    if (Math.abs(entry.threshold - value) < 1e-9 && LEARNING_PREDICATE_IDS.includes(entry.predicate)) {
      return { predicate: entry.predicate, threshold: entry.threshold };
    }
  }
  return null;
}

/**
 * Converte le direttive testuali in proposte. Restituisce solo le direttive
 * valide; quelle scartate si leggono con `parseLLMDirectivesDetailed`.
 */
export function parseLLMDirectives(
  directives: readonly string[],
  currentParams: SystemParameters,
  options: ParseLLMOptions = {}
): ParameterProposal[] {
  return parseLLMDirectivesDetailed(directives, currentParams, options).proposals;
}

export function parseLLMDirectivesDetailed(
  directives: readonly string[],
  currentParams: SystemParameters,
  options: ParseLLMOptions = {}
): ParseLLMResult {
  const now = options.now ?? new Date();
  const createdAt = now.toISOString();
  const source = options.source ?? 'llm';
  const defaultConfidence = clampConfidence(options.defaultConfidence, DEFAULT_CONFIDENCE);
  const idFactory =
    options.idFactory ?? ((key: string, value: number | boolean | string) => `prop-${key}-${String(value)}-${randomUUID()}`);

  const proposals: ParameterProposal[] = [];
  const rejected: RejectedDirective[] = [];
  const seen = new Set<string>();

  const list = Array.isArray(directives) ? directives : [];
  list.forEach((raw, index) => {
    const directive = typeof raw === 'string' ? raw.trim() : '';
    if (directive.length === 0) {
      rejected.push({ directive: '', reason: 'Direttiva vuota' });
      return;
    }
    const text = normalize(directive);
    const baseMatch = detectBase(text);
    if (!baseMatch) {
      rejected.push({ directive, reason: 'Nessun parametro riconosciuto nel testo' });
      return;
    }
    const spec = baseMatch.spec;
    const direction = detectDirection(text, spec.base);
    if (direction === null) {
      rejected.push({ directive, reason: 'Verbo non riconosciuto: usa riduci, alza, imposta, abilita o disabilita' });
      return;
    }

    const confidence = clampConfidence(options.confidences?.[index], defaultConfidence);

    // Boolean toggle: nessun numero, solo lo stato.
    if (spec.numericKey === null) {
      const proposed = direction === 'disable' ? false : direction === 'enable' ? true : null;
      if (proposed === null) {
        rejected.push({ directive, reason: 'Il filtro RSI accetta solo abilita o disabilita' });
        return;
      }
      const current = currentOf(currentParams, 'rsiFilterActive');
      const key = 'rsiFilterActive';
      const dedupeKey = `${key}|${String(proposed)}`;
      if (seen.has(dedupeKey)) return;
      seen.add(dedupeKey);
      proposals.push({
        id: idFactory(key, proposed),
        parameterKey: key,
        proposedValue: proposed,
        currentValue: current,
        reason: `Direttiva LLM: "${directive.slice(0, 240)}"`,
        category: spec.category,
        ...(spec.gate ? { gate: spec.gate } : {}),
        confidence,
        source,
        createdAt,
        status: 'PROPOSED',
      });
      return;
    }

    const market = detectMarket(text);
    if (spec.base === 'gap' && market === 'GLOBAL') {
      rejected.push({ directive, reason: 'Il gap non ha una soglia globale: indica EU o US' });
      return;
    }
    const key = spec.numericKey(market);
    const current = currentOf(currentParams, key);
    const currentNumber = typeof current === 'number' && Number.isFinite(current) ? current : 0;
    // Il numero si cerca DOPO l'alias: "target 1 a 2.5" non deve leggere 1.
    const afterAlias = text.slice(baseMatch.index + baseMatch.alias.length).trim();
    const numeric = detectNumber(afterAlias) ?? detectNumber(text);
    const relative = numeric !== null && numeric.unit === '%' && RELATIVE_HINT.test(text);

    let target: number;
    if (numeric !== null) {
      if (relative && (direction === 'increase' || direction === 'decrease')) {
        const factor = direction === 'increase' ? 1 + numeric.value / 100 : 1 - numeric.value / 100;
        target = currentNumber * factor;
      } else {
        target = numeric.value;
      }
    } else if (direction === 'increase') {
      target = currentNumber + spec.step;
    } else if (direction === 'decrease') {
      target = currentNumber - spec.step;
    } else {
      rejected.push({ directive, reason: 'Valore numerico assente: "imposta" richiede un numero' });
      return;
    }

    if (!Number.isFinite(target)) {
      rejected.push({ directive, reason: 'Valore proposto non numerico' });
      return;
    }

    // Si arrotonda prima di validare: un parametro intero non deve fallire per
    // una variazione relativa che produce decimali.
    const integer = PARAMETER_RANGES[String(key)]?.integer === true;
    const proposedValue = roundTo(target, integer);
    const range = validateParameterRange(key, proposedValue);
    if (!range.valid) {
      rejected.push({ directive, reason: range.reason ?? 'Valore fuori range' });
      return;
    }
    if (Math.abs(proposedValue - currentNumber) < 1e-9) {
      rejected.push({ directive, reason: 'Il valore proposto coincide con quello attuale' });
      return;
    }

    const dedupeKey = `${key}|${String(proposedValue)}`;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);

    const predicate = inferPredicate(spec.base, proposedValue);
    proposals.push({
      id: idFactory(key, proposedValue),
      parameterKey: key,
      proposedValue,
      currentValue: current,
      reason: `Direttiva LLM: "${directive.slice(0, 240)}"`,
      category: spec.category,
      ...(spec.gate ? { gate: spec.gate } : {}),
      ...(predicate
        ? { predicate: predicate.predicate, predicateThreshold: predicate.threshold }
        : {}),
      confidence,
      source,
      createdAt,
      status: 'PROPOSED',
    });
  });

  return { proposals, rejected };
}
