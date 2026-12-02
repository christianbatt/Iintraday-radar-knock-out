/**
 * Orchestratore AI desk (PR-B).
 *
 * Due responsabilita', entrambe isolanti:
 * 1. `collectDeskEvidenceInput`: raccoglie le fonti gia' esistenti (diario,
 *    istantanea della scansione, log dei veti, near-miss, summary Shadow V2) e
 *    le consegna al pack. Ogni fonte e' in un try/catch indipendente: una fonte
 *    rotta non impedisce alle altre di entrare nel fascicolo, e il pack dichiara
 *    da solo le sezioni mancanti.
 * 2. `analyzeDeskEvidence`: valida la risposta GIA' ottenuta dall'endpoint
 *    contro il fascicolo (nessuna seconda chiamata LLM). Non lancia mai e non
 *    decide nulla: restituisce l'analisi ancorata e ciò che e' stato scartato.
 *
 * Il percorso e' attivo solo con `AI_DESK_EVIDENCE=1`: con il flag spento
 * nessuna di queste funzioni viene chiamata dagli endpoint.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  buildAiEvidencePack,
  type AiEvidenceJournalSection,
  type AiEvidencePack,
  type AiEvidencePackInput,
} from '../knowledge/aiEvidencePack';
import { validateDeskAnalysis, type AiDeskAnalysis } from '../knowledge/aiDeskContract';
import {
  validateAiReplyCitations,
  type AiCitationViolation,
} from '../knowledge/aiCitationValidator';
import type { ExcludedSetupRecord, TradeJournalEntry } from '../types/radar';
import { getLastScanCandidates, getLastScanRunId } from './aiScanEvaluation';
import {
  loadNearMissRecords,
  summarizeNearMissRecords,
  SHADOW_V1_NEAR_MISS_PATH,
} from './shadowV1LiveNearMiss';
import { loadRecords, SHADOW_V1_LIVE_SIGNALS_PATH } from './shadowV1LiveStore';
import { listArchivePaths, mergeRecordFiles } from './shadowV1LiveRetention';
import { buildShadowV1LiveView } from './shadowV1LiveView';
import { foldVetoLog, summarizeVetoOutcomes, VETO_LOG_RELATIVE_PATH } from './vetoOutcomeLog';

/** Percorso del summary gia' prodotto da Shadow V2. */
export const SHADOW_V2_SUMMARY_RELATIVE_PATH = path.join('artifacts', 'shadow_v2', 'summary.json');
/**
 * Tetto di sicurezza per le fonti su disco: oltre questa dimensione la sezione
 * viene saltata invece di rallentare la risposta del pulsante.
 */
export const AI_DESK_MAX_EVIDENCE_FILE_BYTES = 2 * 1024 * 1024;

function isReadableEvidenceFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    return stat.isFile() && stat.size <= AI_DESK_MAX_EVIDENCE_FILE_BYTES;
  } catch {
    return false;
  }
}

export interface DeskEvidenceSources {
  nowMs: number;
  trades?: readonly TradeJournalEntry[] | null;
  excluded?: readonly ExcludedSetupRecord[] | null;
  rootDir?: string;
  /**
   * Risposta gia' calcolata di `/api/shadow/ai-calibration`. Arriva dal
   * chiamante perche' aiDesk non deve leggere log ne' esiti: il fascicolo
   * normalizza, non ricalcola.
   */
  calibration?: unknown;
}

function readJsonFile(filePath: string): unknown {
  try {
    if (!isReadableEvidenceFile(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`[AI Desk Evidence] lettura non riuscita (${filePath}): ${message}`);
    return null;
  }
}

/**
 * Fonti incluse in PR-B: diario, scansione, veti, near-miss, Shadow V2.
 * Shadow V1-live resta fuori: la sua vista richiede il bar store del collector
 * e verra' aggiunta in PR-C. Il pack la dichiara come sezione mancante.
 */
export function collectDeskEvidenceInput(sources: DeskEvidenceSources): AiEvidencePackInput {
  const rootDir = typeof sources.rootDir === 'string' && sources.rootDir.length > 0 ? sources.rootDir : process.cwd();
  const input: AiEvidencePackInput = {
    generatedAtMs: sources.nowMs,
    journal: { trades: sources.trades ?? [], excluded: sources.excluded ?? [] },
  };
  if (sources.calibration && typeof sources.calibration === 'object') {
    input.calibration = sources.calibration;
  }

  try {
    const candidates = getLastScanCandidates();
    if (candidates.length > 0) {
      input.scan = {
        runId: getLastScanRunId(),
        tradeCount: candidates.filter((candidate) => candidate.decision === 'TRADE').length,
        candidates: candidates.map((candidate) => ({
          ticker: candidate.ticker,
          market: candidate.market,
          direction: candidate.direction,
          score: candidate.scoreTotal,
          veto: candidate.veto,
          gate: candidate.gate,
          gateReason: candidate.gateReason,
          decision: candidate.decision,
        })),
      };
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`[AI Desk Evidence] scansione non disponibile: ${message}`);
  }

  try {
    const filePath = path.join(rootDir, VETO_LOG_RELATIVE_PATH);
    if (isReadableEvidenceFile(filePath)) {
      const rows = summarizeVetoOutcomes(foldVetoLog(fs.readFileSync(filePath, 'utf8')));
      if (rows.length > 0) input.vetoOutcomes = rows;
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`[AI Desk Evidence] veto outcome non disponibili: ${message}`);
  }

  try {
    const filePath = path.join(rootDir, SHADOW_V1_NEAR_MISS_PATH);
    if (isReadableEvidenceFile(filePath)) {
      const records = loadNearMissRecords(filePath);
      if (records.length > 0) {
        const summary = summarizeNearMissRecords(records, sources.nowMs);
        input.nearMiss = {
          totalRecords: summary.totalRecords,
          byGate: summary.byGate.map((bucket) => ({
            gate: bucket.gate,
            total: bucket.total,
            resolved: bucket.resolved,
            winRatePct: bucket.winRatePct,
            meanR: bucket.meanR,
          })),
        };
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`[AI Desk Evidence] near-miss non disponibili: ${message}`);
  }

  try {
    const signalsPath = path.join(rootDir, SHADOW_V1_LIVE_SIGNALS_PATH);
    const archives = listArchivePaths(signalsPath).filter(isReadableEvidenceFile);
    const files = [...(isReadableEvidenceFile(signalsPath) ? [signalsPath] : []), ...archives];
    if (files.length > 0) {
      const loaded = mergeRecordFiles(files, loadRecords);
      if (loaded.records.length > 0) {
        input.shadowV1Live = buildShadowV1LiveView({
          records: loaded.records,
          skippedLines: loaded.skipped,
          nowMs: sources.nowMs,
          generatedAt: new Date(sources.nowMs).toISOString(),
          limit: loaded.records.length,
        });
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`[AI Desk Evidence] Shadow V1-live non disponibile: ${message}`);
  }

  const shadowV2 = readJsonFile(path.join(rootDir, SHADOW_V2_SUMMARY_RELATIVE_PATH));
  if (shadowV2 !== null) input.shadowV2 = shadowV2;

  return input;
}

/** Pack pronto per il prompt, costruito dalle fonti disponibili a runtime. */
export function buildDeskEvidencePack(sources: DeskEvidenceSources): AiEvidencePack {
  return buildAiEvidencePack(collectDeskEvidenceInput(sources));
}

export interface DeskEvidenceAnalysis {
  analysis: AiDeskAnalysis;
  evidenceKeys: number;
  missingSections: readonly string[];
  insufficientKeys: number;
  packGeneratedAt: string;
  /** Citazioni della prosa verificate contro il fascicolo (PR-B). */
  citationAudit: DeskCitationAudit;
}

/** Totali del diario gia' calcolati dal server (fallback senza modello). */
export interface DeskPostMortemTotals {
  total: number;
  wins: number;
  losses: number;
  breakevens: number;
  expired: number;
  winRatePct: number;
  netPnlEur: number;
  avgR: number;
}

export interface DeterministicDeskPostMortem {
  summary: string;
  executiveSummary: string;
  summaryRefs: string[];
  claims: unknown[];
  dataGaps: string[];
  strengths: unknown[];
  failurePatterns: unknown[];
  tacticalAdvice: string;
  newDirectives: unknown[];
}

/**
 * Riepilogo deterministico usato quando nessun modello risponde.
 *
 * Esiste come funzione per una ragione precisa: e' una risposta generata dal
 * server, quindi l'avviso sulle citazioni non deve accendersi. I numeri vengono
 * dal fascicolo (sezione `journal`) o dai totali gia' calcolati, e restano
 * arrotondati alla precisione con cui il fascicolo li espone. Non porta alcun
 * campo che spenga l'audit: la provenienza la dichiara il chiamante.
 */
export function buildDeterministicDeskPostMortem(args: {
  market: string;
  journal: AiEvidenceJournalSection | null;
  totals: DeskPostMortemTotals;
}): DeterministicDeskPostMortem {
  const { journal, totals } = args;
  const n = journal ? journal.n : totals.total;
  const wins = journal ? journal.wins : totals.wins;
  const losses = journal ? journal.losses : totals.losses;
  const breakevens = journal ? journal.breakevens : totals.breakevens;
  const expired = journal ? journal.expired : totals.expired;
  const winRateAllPct =
    journal && journal.winRateAllPct !== null ? journal.winRateAllPct : totals.winRatePct;
  const netPnlEur = journal && journal.netPnlEur !== null ? journal.netPnlEur : totals.netPnlEur;
  const avgR = journal && journal.avgR !== null ? Number(journal.avgR.toFixed(2)) : totals.avgR;
  const summary =
    `LLM non disponibile: riepilogo deterministico delle sessioni ${args.market}. ` +
    `${n} trade chiusi analizzati (${wins} win, ${losses} loss, ${breakevens} BE, ${expired} scaduti), ` +
    `win rate ${winRateAllPct}% sui trade chiusi, P&L netto ${netPnlEur} €, R medio ${avgR}R. ` +
    `Nessuna interpretazione qualitativa: da soli questi aggregati non identificano le cause.`;
  return {
    summary,
    executiveSummary: summary,
    summaryRefs: journal
      ? ['journal.n', 'journal.winRateAllPct', 'journal.netPnlEur', 'journal.avgR']
      : [],
    claims: [],
    dataGaps: ['Modello LLM temporaneamente non disponibile o in cooldown di quota API.'],
    strengths: [],
    failurePatterns: [],
    tacticalAdvice:
      'Rilanciare il post-mortem quando il modello AI e\' disponibile; nel frattempo attenersi esclusivamente alle metriche verificate dal diario e dai gate deterministici.',
    newDirectives: [],
  };
}

/**
 * Chi ha prodotto la risposta: il modello o il riepilogo deterministico del
 * server. Non e' un campo della risposta — lo decide il chiamante nel punto in
 * cui sceglie il fallback, cosi' un modello non puo' dichiararsi "del server"
 * per evitare il controllo.
 */
export type DeskResponseOrigin = 'model' | 'server';

/** Motivo dichiarato quando l'audit e' saltato per una risposta del server. */
export const DESK_CITATION_SKIP_REASON =
  'riepilogo deterministico del server: nessuna citazione del modello da verificare';

/** Esito del validatore delle citazioni, nella forma che viaggia col post-mortem. */
export interface DeskCitationAudit {
  ok: boolean;
  /**
   * `true` solo quando il chiamante dichiara che la risposta viene dal
   * riepilogo deterministico (`DeskResponseOrigin === 'server'`): non c'e'
   * nulla da ancorare e l'avviso non deve accendersi. `ok` resta `true` perche'
   * non e' una citazione non ancorata, ma il payload lo dice, cosi' "saltato"
   * non si confonde con "verificato".
   */
  skipped: boolean;
  reason: string | null;
  /** Caratteri di prosa effettivamente verificati (0 = nulla da verificare). */
  checkedChars: number;
  citedKeys: readonly string[];
  citedNumbers: readonly number[];
  violationsTotal: number;
  /** Tetto difensivo: il payload non deve crescere con la lunghezza della risposta. */
  violations: readonly AiCitationViolation[];
}

const MAX_CITATION_VIOLATIONS = 20;

function plainRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : [];
}

/**
 * Prosa della risposta del post-mortem: solo i campi narrativi. I numeri
 * strutturati (metrics) li calcola il server e non passano dal modello.
 */
export function deskPostMortemProse(response: unknown): string {
  const record = plainRecord(response);
  if (record === null) return '';
  const parts: string[] = [];
  for (const field of ['executiveSummary', 'summary', 'tacticalAdvice']) {
    const value = record[field];
    if (typeof value === 'string' && value.trim().length > 0) parts.push(value);
  }
  for (const field of ['strengths', 'failurePatterns', 'dataGaps']) {
    parts.push(...stringList(record[field]));
  }
  if (Array.isArray(record.claims)) {
    for (const claim of record.claims) {
      const statement = plainRecord(claim)?.statement;
      if (typeof statement === 'string' && statement.trim().length > 0) parts.push(statement);
    }
  }
  return parts.join('\n');
}

/**
 * Verifica che la prosa del post-mortem citi solo chiavi e numeri del fascicolo.
 *
 * Non lancia, non riscrive la risposta: se qualcosa non e' ancorato lo dice, e
 * la risposta arriva all'utente con il segnale accanto invece che liscia.
 *
 * Lo skip dipende dalla provenienza dichiarata dal chiamante (`origin`), non da
 * un campo della risposta: `llmUnavailable` e' testo che il modello puo'
 * scrivere, quindi non puo' decidere se il controllo gira. Il default e'
 * `'model'`, cioe' la risposta si controlla.
 */
export function auditDeskPostMortemCitations(
  pack: AiEvidencePack,
  response: unknown,
  origin: DeskResponseOrigin = 'model'
): DeskCitationAudit {
  if (origin === 'server') {
    // Il riepilogo deterministico cita i totali gia' calcolati dal server, non
    // il modello: anche senza sezione `journal` nel fascicolo non e' una
    // citazione non ancorata, e l'avviso su una risposta del server sarebbe un
    // falso positivo. Il motivo viaggia col payload.
    return {
      ok: true,
      skipped: true,
      reason: DESK_CITATION_SKIP_REASON,
      checkedChars: 0,
      citedKeys: [],
      citedNumbers: [],
      violationsTotal: 0,
      violations: [],
    };
  }
  const text = deskPostMortemProse(response);
  const report = validateAiReplyCitations(text, pack);
  return {
    ok: report.ok,
    skipped: false,
    reason: null,
    checkedChars: text.length,
    citedKeys: report.citedKeys,
    citedNumbers: report.citedNumbers,
    violationsTotal: report.violations.length,
    violations: report.violations.slice(0, MAX_CITATION_VIOLATIONS),
  };
}

/**
 * Valida una risposta GIA ottenuta contro il fascicolo probatorio.
 *
 * Nessuna seconda chiamata LLM e nessuna attesa aggiuntiva: il pulsante paga
 * un solo round-trip verso il modello. Le fonti su disco hanno un tetto di
 * dimensione (`AI_DESK_MAX_EVIDENCE_FILE_BYTES`) per non rallentare la risposta.
 */
export function analyzeDeskEvidence(args: {
  sources: DeskEvidenceSources;
  response: unknown;
  predicateIds: readonly string[];
  responseOrigin?: DeskResponseOrigin;
}): DeskEvidenceAnalysis {
  return analyzeDeskEvidencePack({
    pack: buildDeskEvidencePack(args.sources),
    response: args.response,
    predicateIds: args.predicateIds,
    responseOrigin: args.responseOrigin,
  });
}

/**
 * Variante che riceve il pack gia' costruito: l'endpoint lo usa una sola volta,
 * sia per il prompt sia per la validazione (nessuna lettura duplicata).
 */
export function analyzeDeskEvidencePack(args: {
  pack: AiEvidencePack;
  response: unknown;
  predicateIds: readonly string[];
  /** Provenienza dichiarata dal chiamante; default `'model'` (audit attivo). */
  responseOrigin?: DeskResponseOrigin;
}): DeskEvidenceAnalysis {
  const analysis = validateDeskAnalysis(args.response, {
    pack: args.pack,
    predicateIds: args.predicateIds,
  });
  return {
    analysis,
    evidenceKeys: args.pack.evidence.length,
    missingSections: [...args.pack.missing],
    insufficientKeys: args.pack.insufficient.length,
    packGeneratedAt: args.pack.generatedAt,
    // Le citazioni si controllano sulla PROSA: il contratto copre claims e
    // direttive, non la sintesi che l'utente legge per prima. La provenienza la
    // passa il chiamante: mai un campo della risposta.
    citationAudit: auditDeskPostMortemCitations(
      args.pack,
      args.response,
      args.responseOrigin ?? 'model'
    ),
  };
}
