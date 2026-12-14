import {
  UnderlyingItem,
  RawQuoteData,
  NewsItem,
  GeminiCatalystAnalysis,
  SessionInfo,
  MacroCalendarState,
  AILearnedInsight,
  ExclusionCategory,
  SystemParameters,
} from '../types/radar';
import { auth } from './firebaseSync';
import { setShadowV1LiveAuthTokenGetter } from '../utils/shadowV1LiveBridge';
// ADDITIVO (P2): tipo del campo `scanCandidates` inviato agli handler AI.
import type { ScanCandidatePayload } from '../utils/scanCandidatesPayload';
import type { NewsFeed } from '../types/news';

setShadowV1LiveAuthTokenGetter(async () => {
  const user = auth?.currentUser;
  return user ? user.getIdToken() : null;
});

// IPOTESI (nessun valore preesistente): timeout espliciti lato client.
const API_TIMEOUT_MS = 20000;
const AI_TIMEOUT_MS = 45000;

function timeoutForUrl(input: RequestInfo | URL): number {
  const url = String(input);
  return /\/api\/(ai\/|analyze-catalyst)/.test(url) ? AI_TIMEOUT_MS : API_TIMEOUT_MS;
}

// AUDIT D3: una richiesta senza risposta entro il timeout fallisce con un errore esplicito,
// invece di restare appesa o restituire un payload vuoto interpretabile come dato valido.
function withTimeout(init: RequestInit, timeoutMs: number): RequestInit {
  if (init.signal) return init;
  return { ...init, signal: AbortSignal.timeout(timeoutMs) };
}

async function fetchWithFirebaseAuth(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  const currentUser = auth?.currentUser;
  if (currentUser) {
    headers.set('Authorization', `Bearer ${await currentUser.getIdToken()}`);
  }
  return fetch(input, { ...withTimeout(init, timeoutForUrl(input)), headers });
}

async function safeJson<T>(res: Response, defaultErrMsg: string): Promise<T> {
  const contentType = res.headers.get('content-type') || '';
  if (!res.ok) {
    if (contentType.includes('application/json')) {
      const errBody = await res.json().catch(() => null);
      if (errBody?.error) throw new Error(errBody.error);
    }
    throw new Error(`${defaultErrMsg} (HTTP ${res.status})`);
  }
  if (!contentType.includes('application/json')) {
    throw new Error('Il server ha restituito una risposta non JSON. Riprova tra pochi istanti.');
  }
  return res.json();
}

export async function fetchSessionInfo(): Promise<SessionInfo> {
  const res = await fetch('/api/session', withTimeout({}, timeoutForUrl('/api/session')));
  return safeJson<SessionInfo>(res, 'Errore durante il recupero della sessione');
}

export async function fetchMacroCalendar(): Promise<MacroCalendarState> {
  try {
    const res = await fetch('/api/macro-calendar', withTimeout({}, timeoutForUrl('/api/macro-calendar')));
    if (!res.ok) {
      return {
        events: [],
        activeBlackoutEvent: null,
        isBlackoutActive: false,
        spreadWarningTradeRepublic: null,
        status: 'unavailable',
      };
    }
    const data = await res.json();
    return { ...data, status: 'ok' };
  } catch {
    return {
      events: [],
      activeBlackoutEvent: null,
      isBlackoutActive: false,
      spreadWarningTradeRepublic: null,
      status: 'unavailable',
    };
  }
}

export async function fetchBenchmarkFutures(forceRefresh: boolean = false): Promise<any> {
  const url = forceRefresh ? `/api/futures?refresh=true&_=${Date.now()}` : '/api/futures';
  const res = await fetch(url, withTimeout({}, timeoutForUrl(url)));
  return safeJson<any>(res, 'Errore durante il recupero dei futures');
}

export async function fetchMarketData(
  underlyings: UnderlyingItem[],
  forceRefresh: boolean = false
): Promise<RawQuoteData[]> {
  const url = forceRefresh ? `/api/market-data?refresh=true&_=${Date.now()}` : '/api/market-data';
  const res = await fetch(url, withTimeout({
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ underlyings, refresh: forceRefresh }),
  }, timeoutForUrl(url)));
  const json = await safeJson<{ data: RawQuoteData[]; scanRunId?: string | null }>(
    res,
    'Errore durante il recupero dei dati di mercato'
  );
  // ADDITIVO (P3): il server allega il runId della scansione; il client lo
  // rinvia agli handler AI per condividere il candidateKey con le righe di
  // scansione. Nessun campo esistente cambia.
  lastMarketScanRunId =
    typeof json.scanRunId === 'string' && json.scanRunId.length > 0 ? json.scanRunId : null;
  return json.data || [];
}

/**
 * ADDITIVO (P3): runId dell'ultima scansione eseguita dal server per questa
 * sessione client. Il valore e' quello restituito da `POST /api/market-data`.
 */
let lastMarketScanRunId: string | null = null;

/** ADDITIVO (P3): runId da inviare nel campo `scanRunId` degli handler AI. */
export function getLastMarketScanRunId(): string | null {
  return lastMarketScanRunId;
}

export async function fetchTickerNews(ticker: string, name: string): Promise<NewsItem[]> {
  const res = await fetch(
    `/api/news/${encodeURIComponent(ticker)}?name=${encodeURIComponent(name)}`,
    withTimeout({}, API_TIMEOUT_MS)
  );
  if (!res.ok) return [];
  const contentType = res.headers.get('content-type') || '';
  if (!contentType.includes('application/json')) return [];
  const json = await res.json().catch(() => ({ news: [] }));
  return json.news || [];
}

export async function fetchNewsFeed(tickers: string[]): Promise<NewsFeed | null> {
  const query = tickers.length > 0 ? `?tickers=${encodeURIComponent(tickers.join(','))}` : '';
  try {
    const res = await fetch(`/api/news/feed${query}`, withTimeout({}, API_TIMEOUT_MS));
    if (!res.ok) return null;
    return (await res.json()) as NewsFeed;
  } catch {
    return null;
  }
}

export async function analyzeCatalystWithGemini(
  candidate: RawQuoteData,
  news: NewsItem[],
  futures: any,
  options: { refreshNews?: boolean } = {}
): Promise<GeminiCatalystAnalysis> {
  const res = await fetchWithFirebaseAuth('/api/analyze-catalyst', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ candidate, news, futures, refreshNews: options.refreshNews === true }),
  });
  return safeJson<GeminiCatalystAnalysis>(res, 'Errore durante l\'analisi del catalizzatore');
}

export async function clearServerCache(): Promise<void> {
  await fetchWithFirebaseAuth('/api/cache/clear', { method: 'POST' });
}

function canUseGatewaySync(): boolean {
  if (auth?.currentUser) return true;
  return Boolean((import.meta as any)?.env?.VITE_ALLOW_LEGACY_SYNC === 'true');
}

export async function fetchSharedAppState(sinceVersion?: number): Promise<{
  hasUpdates: boolean;
  version?: number;
  updatedAt?: string;
  state?: any;
}> {
  if (!canUseGatewaySync()) {
    return { hasUpdates: false };
  }
  try {
    const url = sinceVersion ? `/api/sync/state?sinceVersion=${sinceVersion}` : '/api/sync/state';
    const res = await fetchWithFirebaseAuth(url);
    if (!res.ok) return { hasUpdates: false };
    return res.json();
  } catch {
    return { hasUpdates: false };
  }
}

export async function pushSharedAppState(patch: any): Promise<{ success: boolean; version?: number }> {
  if (!canUseGatewaySync()) {
    return { success: false };
  }
  try {
    const res = await fetchWithFirebaseAuth('/api/sync/state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    if (!res.ok) return { success: false };
    return res.json();
  } catch {
    return { success: false };
  }
}

export async function fetchAIMemory(): Promise<AILearnedInsight[]> {
  try {
    const res = await fetchWithFirebaseAuth('/api/ai/memory');
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data.memory) ? data.memory : [];
  } catch {
    return [];
  }
}

export async function triggerAISpecialization(
  trades: any[],
  excludedSetups: any[],
  scanCandidates?: ScanCandidatePayload[],
  scanRunId?: string | null
): Promise<{
  success: boolean;
  newInsightsCount: number;
  memory: AILearnedInsight[];
  message?: string;
  reason?: string;
  reasonDetail?: string;
  addedCount?: number;
  sampleDecisive?: number;
  minSample?: number;
  deskAnalysis?: DeskAnalysisPayload;
  /** Fase 3.3: da dove viene il campione (solo diario canonico server-side). */
  datasetSource?: string;
  datasetHash?: string | null;
  rejectedTrades?: { invalid?: number; duplicates?: number; futureTimestamps?: number };
  /** Fase 4: regole revocate da questo run di re-test. */
  revokedCount?: number;
  revokedTopics?: string[];
}> {
  try {
    const res = await fetchWithFirebaseAuth('/api/ai/specialize', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        trades,
        excluded: excludedSetups,
        excludedSetups,
        // ADDITIVO (P2): candidati della scansione del client e relativo runId.
        ...(Array.isArray(scanCandidates) && scanCandidates.length > 0
          ? { scanCandidates, scanRunId: scanRunId ?? null }
          : {}),
      }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      return {
        success: false,
        newInsightsCount: 0,
        memory: [],
        message: err.error || 'Errore server',
        // Campi strutturati: senza questi la UI non distingue un diario vuoto da
        // un errore di rete.
        datasetSource: typeof err.datasetSource === 'string' ? err.datasetSource : undefined,
        datasetHash: typeof err.datasetHash === 'string' ? err.datasetHash : null,
        rejectedTrades: err.rejectedTrades,
      };
    }
    return res.json();
  } catch (err: any) {
    return { success: false, newInsightsCount: 0, memory: [], message: err?.message || 'Errore di connessione' };
  }
}

export interface DeskPostMortemMetrics {
  total: number;
  wins: number;
  losses: number;
  breakevens: number;
  expired: number;
  winRatePct: number;
  netPnlEur: number;
  avgR: number;
}

/** Affermazione ancorata a chiavi del fascicolo probatorio. */
export interface DeskEvidenceClaim {
  statement: string;
  evidenceRefs: string[];
  /** Tutte le chiavi citate sono sotto soglia di campione. */
  insufficient: boolean;
}

/** Affermazione scartata dal validatore (codice stabile, non prosa). */
export interface DeskEvidenceRejection {
  kind: 'claim' | 'directive';
  index: number;
  code: string;
  detail: string;
}

/** Citazione rifiutata dal validatore della prosa (PR-B). */
export interface DeskCitationViolation {
  kind: 'unknown-key' | 'unsupported-number' | 'insufficient-key-as-evidence' | string;
  citation: string;
  sentence: string;
  detail: string;
}

/** Esito del validatore delle citazioni sulla prosa del post-mortem. */
export interface DeskCitationAudit {
  ok: boolean;
  /** `true` quando il server ha usato il riepilogo deterministico: nulla da verificare. */
  skipped?: boolean;
  reason?: string | null;
  checkedChars: number;
  citedKeys: string[];
  citedNumbers: number[];
  violationsTotal: number;
  violations: DeskCitationViolation[];
}

/** Risposta del contratto `ai-desk@1` gia' validata dal server. */
export interface DeskEvidenceAnalysisPayload {
  available: true;
  contractVersion: string;
  evidencePackVersion: string;
  analysis: {
    summary: string;
    summaryVerified: boolean;
    claims: DeskEvidenceClaim[];
    dataGaps: string[];
    rejected: DeskEvidenceRejection[];
    complete: boolean;
    verified: boolean;
  };
  rejectedCount: number;
  summaryVerified: boolean;
  evidenceKeys: number;
  missingSections: string[];
  /** ADDITIVO: chiavi e numeri citati nella prosa, verificati contro il fascicolo. */
  citationAudit?: DeskCitationAudit;
}

/** `null` quando il flag e' spento; forma `available: false` in errore interno. */
export type DeskAnalysisPayload =
  | DeskEvidenceAnalysisPayload
  | { available: false; error?: string }
  | null;

export interface DeskPostMortemReport {
  executiveSummary: string;
  strengths: string[];
  failurePatterns: string[];
  tacticalAdvice: string;
  generatedAt: string;
  /** ADDITIVO: true quando nessun modello ha risposto e il testo e' deterministico. */
  llmUnavailable?: boolean;
  /** ADDITIVO: metriche gia' calcolate dal server, sempre presenti. */
  metrics?: DeskPostMortemMetrics;
  /**
   * ADDITIVO (P7): analisi ancorata al fascicolo restituita dal server. Prima
   * veniva scartata dal client e l'utente vedeva solo la prosa non verificata.
   */
  deskAnalysis?: DeskAnalysisPayload;
}

export async function fetchDeskPostMortem(
  trades: any[],
  market: 'EU' | 'US' | 'GLOBAL',
  scanCandidates?: ScanCandidatePayload[],
  scanRunId?: string | null
): Promise<{
  success: boolean;
  market: string;
  postMortem: DeskPostMortemReport;
  newDirectivesAdded: number;
  totalRules: number;
  /** ADDITIVO (P7): contratto `ai-desk@1` validato dal server. */
  deskAnalysis?: DeskAnalysisPayload;
  error?: string;
  reason?: string;
  reasonDetail?: string;
  sampleDecisive?: number;
  minSample?: number;
}> {
  try {
    const res = await fetchWithFirebaseAuth('/api/ai/desk-post-mortem', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        trades,
        market,
        // ADDITIVO (P2): candidati della scansione del client e relativo runId.
        ...(Array.isArray(scanCandidates) && scanCandidates.length > 0
          ? { scanCandidates, scanRunId: scanRunId ?? null }
          : {}),
      }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || 'Errore durante la generazione del post-mortem');
    }
    return res.json();
  } catch (err: any) {
    return {
      success: false,
      market,
      postMortem: {
        executiveSummary: '',
        strengths: [],
        failurePatterns: [],
        tacticalAdvice: '',
        generatedAt: '',
      },
      newDirectivesAdded: 0,
      totalRules: 0,
      error: err?.message || 'Errore di connessione',
    };
  }
}

// Fase 1.3: correzioni parametriche applicate dal server, tutte o nessuna.
export interface ParameterCorrectionPayload {
  parameterKey: keyof SystemParameters;
  proposedValue: number | boolean | string;
  reason: string;
  category: ExclusionCategory;
  gate?: string;
  source?: 'autoanalysis' | 'manual' | 'ml';
}

export interface ApplyCorrectionsResponse {
  success: boolean;
  applied: Array<{
    parameterKey: string;
    from: number | boolean | string;
    to: number | boolean | string;
    version: number;
  }>;
  rejected: Array<{ parameterKey: string; reason: string }>;
  newVersion: number;
  /** Parametri completi dopo l'applicazione, pronti per il client. */
  parameters?: SystemParameters;
  message: string;
}

export async function applyParameterCorrections(
  corrections: ParameterCorrectionPayload[],
  appliedBy: 'cron' | 'user' = 'user'
): Promise<ApplyCorrectionsResponse> {
  const res = await fetchWithFirebaseAuth('/api/params/apply-corrections', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ corrections, appliedBy, timestamp: new Date().toISOString() }),
  });
  return safeJson<ApplyCorrectionsResponse>(res, 'Errore durante l\'applicazione delle correzioni');
}

// Fase 3.3 (HITL): coda di approvazione delle proposte ML.
// Il tipo arriva dal modulo del workflow: `import type` sparisce a runtime, quindi
// il client non trascina `node:fs` nel bundle.
export type { ApprovalQueueItem, ApprovalAuditEntry } from '../utils/mlApprovalWorkflow';
import type { ApprovalQueueItem, ApprovalAuditEntry } from '../utils/mlApprovalWorkflow';

export interface ApprovalDecisionResponse {
  success: boolean;
  version?: number;
  error?: string;
}

export interface BulkApprovalResponse {
  success: boolean;
  applied?: number;
  version?: number;
  rejected?: number;
  errors?: string[];
}

/** Voci in attesa di approvazione umana. */
export async function fetchApprovalQueue(): Promise<ApprovalQueueItem[]> {
  const res = await fetchWithFirebaseAuth('/api/ml/approval-queue');
  const items = await safeJson<ApprovalQueueItem[]>(res, 'Errore durante il recupero della coda ML');
  return Array.isArray(items) ? items : [];
}

/** Storico delle decisioni, dalla piu' recente. */
export async function fetchApprovalHistory(): Promise<ApprovalAuditEntry[]> {
  const res = await fetchWithFirebaseAuth('/api/ml/approval-history');
  const entries = await safeJson<ApprovalAuditEntry[]>(res, 'Errore durante il recupero dello storico ML');
  return Array.isArray(entries) ? entries : [];
}

export async function approveMlProposal(itemId: string): Promise<ApprovalDecisionResponse> {
  const res = await fetchWithFirebaseAuth(`/api/ml/approval-queue/${encodeURIComponent(itemId)}/approve`, {
    method: 'POST',
  });
  return safeJson<ApprovalDecisionResponse>(res, 'Errore durante l\'approvazione della proposta');
}

export async function rejectMlProposal(itemId: string, reason: string): Promise<ApprovalDecisionResponse> {
  const res = await fetchWithFirebaseAuth(`/api/ml/approval-queue/${encodeURIComponent(itemId)}/reject`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reason }),
  });
  return safeJson<ApprovalDecisionResponse>(res, 'Errore durante il rifiuto della proposta');
}

export async function bulkApproveMlProposals(itemIds: string[]): Promise<BulkApprovalResponse> {
  const res = await fetchWithFirebaseAuth('/api/ml/approval-queue/bulk-approve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ itemIds }),
  });
  return safeJson<BulkApprovalResponse>(res, 'Errore durante l\'approvazione multipla');
}

export async function bulkRejectMlProposals(itemIds: string[], reason: string): Promise<BulkApprovalResponse> {
  const res = await fetchWithFirebaseAuth('/api/ml/approval-queue/bulk-reject', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ itemIds, reason }),
  });
  return safeJson<BulkApprovalResponse>(res, 'Errore durante il rifiuto multiplo');
}


