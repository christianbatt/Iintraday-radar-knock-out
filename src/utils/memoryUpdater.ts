import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AILearnedInsight, ParameterProposal, SystemParameters } from '../types/radar';
import { LearningResult, MIN_REAL_TRADE_SAMPLE } from './learningValidator';
import { applyLifecycleDefaults } from '../server/aiMemoryLifecycle';
import { parseLLMDirectives } from './llmProposalParser';

const DEFAULT_MEMORY_FILE = fileURLToPath(new URL('../../ai_specialization_memory.json', import.meta.url));

/** Fase 3.2: archivio delle proposte parametriche, accanto alla memoria. */
export const DEFAULT_PROPOSALS_FILE = fileURLToPath(
  new URL('../../ai_parameter_proposals.json', import.meta.url)
);

/** Massimo numero di proposte conservate: le piu' vecchie cadono. */
const MAX_PROPOSALS = 200;

/** Opzioni additive: chi non le passa ottiene il comportamento di prima. */
export interface AIMemoryUpdateOptions {
  /** Proposte gia' pronte da salvare. */
  proposals?: readonly ParameterProposal[];
  /** Direttive testuali della LLM: il parser le trasforma in proposte. */
  directives?: readonly string[];
  /** Parametri correnti, necessari per calcolare il valore proposto. */
  parameters?: SystemParameters;
  proposalsPath?: string;
  now?: Date;
}

/**
 * Salva le proposte su disco in modo atomico (file temporaneo + rename).
 * Deduplica per `parameterKey` + valore ancora `PROPOSED`: una direttiva
 * ripetuta a ogni run non riempie l'archivio. Non lancia sul contenuto sporco.
 */
export function saveParameterProposals(
  proposals: readonly ParameterProposal[],
  proposalsPath: string = DEFAULT_PROPOSALS_FILE
): { saved: number; skipped: number; total: number } {
  let existing: ParameterProposal[] = [];
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(proposalsPath, 'utf8'));
    if (Array.isArray(parsed)) {
      existing = parsed.filter(
        (entry): entry is ParameterProposal =>
          Boolean(entry) && typeof entry === 'object' && typeof (entry as ParameterProposal).id === 'string'
      );
    }
  } catch {
    existing = [];
  }

  const seen = new Set(
    existing
      .filter((entry) => entry.status === 'PROPOSED')
      .map((entry) => `${String(entry.parameterKey)}|${String(entry.proposedValue)}`)
  );
  let saved = 0;
  let skipped = 0;
  for (const proposal of proposals) {
    if (
      !proposal ||
      typeof proposal !== 'object' ||
      typeof proposal.id !== 'string' ||
      typeof proposal.parameterKey !== 'string' ||
      typeof proposal.status !== 'string'
    ) {
      skipped += 1;
      continue;
    }
    const key = `${String(proposal.parameterKey)}|${String(proposal.proposedValue)}`;
    if (seen.has(key)) {
      skipped += 1;
      continue;
    }
    seen.add(key);
    existing.push(proposal);
    saved += 1;
  }

  const capped = existing.length > MAX_PROPOSALS ? existing.slice(-MAX_PROPOSALS) : existing;
  const directory = path.dirname(proposalsPath);
  const temporaryPath = `${proposalsPath}.tmp-${process.pid}-${randomUUID()}`;
  fs.mkdirSync(directory, { recursive: true });
  try {
    fs.writeFileSync(temporaryPath, JSON.stringify(capped, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(temporaryPath, proposalsPath);
  } finally {
    if (fs.existsSync(temporaryPath)) fs.unlinkSync(temporaryPath);
  }
  return { saved, skipped, total: capped.length };
}

/**
 * Fase 3: chi scrive. Quando presente, la regola dichiara il proprietario e
 * l'autore, e il campione su cui è stata validata (`datasetHash`).
 */
export interface AIMemoryOwner {
  ownerUid: string;
  datasetHash: string | null;
  runId: string | null;
}

export function updateAIMemory(
  results: LearningResult[],
  memoryPath: string = DEFAULT_MEMORY_FILE,
  owner: AIMemoryOwner | null = null,
  options: AIMemoryUpdateOptions = {}
): { proposalsSaved: number; proposalsSkipped: number } {
  let memory: AILearnedInsight[] = [];
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(memoryPath, 'utf8'));
    if (Array.isArray(parsed)) memory = parsed as AILearnedInsight[];
  } catch {
    memory = [];
  }

  for (const result of results) {
    if (
      result.stats.n < MIN_REAL_TRADE_SAMPLE ||
      result.stats.adjustedPValue >= 0.05 ||
      result.stats.avgR <= 0 ||
      result.stats.profitFactor <= 1
    ) {
      continue;
    }

    // ADDITIVO (P8): provenienza sanificata (nessuna eccezione su input sporchi).
    // Si conserva solo cio' che il chiamante ha davvero: niente valori dedotti.
    const rawProvenance = result.provenance;
    const provenance =
      rawProvenance && typeof rawProvenance === 'object'
        ? {
            promptVersion:
              typeof rawProvenance.promptVersion === 'string' &&
              rawProvenance.promptVersion.trim().length > 0
                ? rawProvenance.promptVersion.trim()
                : null,
            model:
              typeof rawProvenance.model === 'string' && rawProvenance.model.trim().length > 0
                ? rawProvenance.model.trim()
                : null,
            evidenceRefs: Array.isArray(rawProvenance.evidenceRefs)
              ? [...new Set(
                  rawProvenance.evidenceRefs.filter(
                    (ref): ref is string => typeof ref === 'string' && ref.trim().length > 0
                  )
                )].slice(0, 8)
              : [],
            // ADDITIVO (Fase 3): autore e campione, sanificati come il resto.
            writerUid:
              typeof rawProvenance.writerUid === 'string' && rawProvenance.writerUid.trim().length > 0
                ? rawProvenance.writerUid.trim()
                : null,
            datasetHash:
              typeof rawProvenance.datasetHash === 'string' &&
              /^[a-f0-9]{64}$/.test(rawProvenance.datasetHash.trim())
                ? rawProvenance.datasetHash.trim()
                : null,
            runId:
              typeof rawProvenance.runId === 'string' && rawProvenance.runId.trim().length > 0
                ? rawProvenance.runId.trim()
                : null,
          }
        : null;

    const insight: AILearnedInsight = {
      id: `ai-${result.topic.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
      learnedAt: new Date().toISOString(),
      market: result.market,
      topic: result.topic,
      directive: result.directive,
      confidence: Math.round(result.confidence * 100),
      sampleEvidence:
        `Trade analizzati (reali e paper): ${result.stats.n}; IDs: ${result.evidence.slice(0, 10).join(', ')}` +
        `${result.evidence.length > 10 ? ', ...' : ''}. ` +
        `Win rate ${(result.stats.winRate * 100).toFixed(1)}%, avg R ${result.stats.avgR.toFixed(2)}, ` +
        `profit factor ${result.stats.profitFactor.toFixed(2)}, p=${result.stats.pValue.toFixed(4)}, ` +
        `BH q=${result.stats.adjustedPValue.toFixed(4)}. ` +
        `Esclusi controfattuali separati: ${result.stats.counterfactual.n} ` +
        `(WIN ${result.stats.counterfactual.wins}, LOSS ${result.stats.counterfactual.losses}, ` +
        `EXPIRED ${result.stats.counterfactual.expired}); non inclusi nel campione statistico.`,
    };
    // Fase 4: campione dichiarato nella regola, così il prompt può mostrare n
    // senza dedurlo dal testo di `sampleEvidence`.
    insight.sampleSize = result.stats.n;

    // Presente solo quando c'e' una provenienza reale: le regole storiche non
    // cambiano forma e chi legge non deve distinguere due schemi.
    if (provenance !== null) insight.provenance = provenance;

    // Fase 3: proprietà e autore. Senza `owner` la regola resta com'era
    // (regola storica/globale), quindi nessun comportamento cambia per i
    // chiamanti che non passano il nuovo argomento.
    if (owner !== null) {
      insight.ownerUid = owner.ownerUid;
      insight.legacy = false;
      const base = insight.provenance ?? { promptVersion: null, model: null, evidenceRefs: [] };
      insight.provenance = {
        ...base,
        writerUid: owner.ownerUid,
        datasetHash: owner.datasetHash,
        runId: owner.runId,
      };
    }

    // Fase 4: una regola nasce con scadenza (90 giorni), data di test e contatore.
    // Se la regola esiste, il contatore cresce invece di ripartire da 1: un
    // re-test superato non deve sembrare il primo.
    const existingIndex = memory.findIndex((entry) => entry.topic === result.topic);
    const previousTestCount =
      existingIndex >= 0 && typeof memory[existingIndex].testCount === 'number'
        ? memory[existingIndex].testCount
        : 0;
    const withLifecycle = applyLifecycleDefaults({ ...insight, testCount: Math.max(1, previousTestCount + 1) });
    if (existingIndex >= 0) memory[existingIndex] = withLifecycle;
    else memory.push(withLifecycle);
  }

  if (memory.length > 50) memory = memory.slice(-50);

  const directory = path.dirname(memoryPath);
  const temporaryPath = `${memoryPath}.tmp-${process.pid}-${randomUUID()}`;
  fs.mkdirSync(directory, { recursive: true });
  try {
    fs.writeFileSync(temporaryPath, JSON.stringify(memory, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(temporaryPath, memoryPath);
  } finally {
    if (fs.existsSync(temporaryPath)) fs.unlinkSync(temporaryPath);
  }

  // Fase 3.2: le direttive della LLM diventano proposte parametriche.
  const parsed =
    options.parameters && Array.isArray(options.directives) && options.directives.length > 0
      ? parseLLMDirectives(options.directives, options.parameters, { now: options.now })
      : [];
  const proposals = [...(options.proposals ?? []), ...parsed];
  if (proposals.length === 0) return { proposalsSaved: 0, proposalsSkipped: 0 };
  const written = saveParameterProposals(proposals, options.proposalsPath ?? DEFAULT_PROPOSALS_FILE);
  return { proposalsSaved: written.saved, proposalsSkipped: written.skipped };
}
