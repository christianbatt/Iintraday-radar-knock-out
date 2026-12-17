import React, { useState, useEffect } from 'react';
import { specializationFailureMessage } from '../utils/specializationFailure';
import {
  X,
  Target,
  ShieldCheck,
  ShieldAlert,
  Sliders,
  TrendingUp,
  TrendingDown,
  AlertTriangle,
  CheckCircle2,
  Clock,
  Search,
  Filter,
  RefreshCw,
  Sparkles,
  ArrowRight,
  HelpCircle,
  Trash2,
  Brain,
  Bot,
  Cpu,
  Lightbulb,
} from 'lucide-react';
import {
  ExcludedSetupRecord,
  ExcludedSetupsAutoAnalysis,
  ExcludedCategoryAnalysis,
  SystemParameters,
  ExclusionCategory,
  AILearnedInsight,
} from '../types/radar';
import { getGatesForCategory, SETUP_VETO_LABELS } from '../config/setupLabels';
import {
  fetchAIMemory,
  triggerAISpecialization,
  getLastMarketScanRunId,
  fetchApprovalQueue,
  fetchApprovalHistory,
  approveMlProposal,
  rejectMlProposal,
  bulkApproveMlProposals,
  bulkRejectMlProposals,
  type DeskAnalysisPayload,
  type ApprovalQueueItem,
  type ApprovalAuditEntry,
} from '../services/api';
import { DeskPostMortemCard } from './DeskPostMortemCard';
// ADDITIVO (P2): candidati della scansione forniti da App.tsx.
import type { ScanCandidatePayload } from '../utils/scanCandidatesPayload';

interface ExcludedSetupsAnalyzerModalProps {
  isOpen: boolean;
  onClose: () => void;
  analysis: ExcludedSetupsAutoAnalysis;
  records: ExcludedSetupRecord[];
  currentParameters: SystemParameters;
  onApplyCorrection: (paramKey: keyof SystemParameters, proposedValue: any, explanation: string) => void;
  onApplyAllUrgentCorrections: () => void;
  onClearRecords: () => void;
  accountCapital: number;
  trades?: any[];
  // ADDITIVO (P2): candidati della scansione (campo additivo, opzionale).
  scanCandidates?: ScanCandidatePayload[];
}

export const ExcludedSetupsAnalyzerModal: React.FC<ExcludedSetupsAnalyzerModalProps> = ({
  isOpen,
  onClose,
  analysis,
  records,
  currentParameters,
  onApplyCorrection,
  onApplyAllUrgentCorrections,
  onClearRecords,
  accountCapital,
  trades = [],
  scanCandidates,
}) => {
  const [activeTab, setActiveTab] = useState<
    'CATEGORIES' | 'CANDIDATES' | 'AI_SPECIALIZATION' | 'ML_PROPOSALS'
  >('CATEGORIES');
  const [selectedCategoryFilter, setSelectedCategoryFilter] = useState<string>('ALL');
  const [selectedStatusFilter, setSelectedStatusFilter] = useState<string>('ALL');
  const [searchQuery, setSearchQuery] = useState<string>('');

  // AI Specialization state
  const [aiMemory, setAiMemory] = useState<AILearnedInsight[]>([]);
  const [isLoadingAIMemory, setIsLoadingAIMemory] = useState<boolean>(false);
  const [isSpecializeRunning, setIsSpecializeRunning] = useState<boolean>(false);
  const [specializeFeedback, setSpecializeFeedback] = useState<string | null>(null);
  const [specializeReason, setSpecializeReason] = useState<string | null>(null);
  // ADDITIVO (v6, Parte 5): conteggio reale del campione decisivo.
  const [specializeSample, setSpecializeSample] = useState<string | null>(null);
  const [specializeDeskAnalysis, setSpecializeDeskAnalysis] = useState<DeskAnalysisPayload>(null);

  // Fase 3.3 (HITL): coda di approvazione delle proposte ML.
  const [approvalItems, setApprovalItems] = useState<ApprovalQueueItem[]>([]);
  const [approvalHistory, setApprovalHistory] = useState<ApprovalAuditEntry[]>([]);
  const [approvalSelected, setApprovalSelected] = useState<string[]>([]);
  const [isLoadingApproval, setIsLoadingApproval] = useState<boolean>(false);
  const [approvalError, setApprovalError] = useState<string | null>(null);
  const [approvalFeedback, setApprovalFeedback] = useState<string | null>(null);
  const [isApprovalBusy, setIsApprovalBusy] = useState<boolean>(false);
  // Rifiuto in linea: niente finestra del browser, il motivo si scrive nel tab.
  const [rejectTarget, setRejectTarget] = useState<string[] | null>(null);
  const [rejectReason, setRejectReason] = useState<string>('');

  useEffect(() => {
    if (isOpen) {
      loadAIMemory();
    }
  }, [isOpen]);

  useEffect(() => {
    if (isOpen && activeTab === 'ML_PROPOSALS') {
      loadApprovalData();
    }
  }, [isOpen, activeTab]);

  const loadApprovalData = async () => {
    setIsLoadingApproval(true);
    setApprovalError(null);
    try {
      const [queue, history] = await Promise.all([fetchApprovalQueue(), fetchApprovalHistory()]);
      setApprovalItems(queue);
      setApprovalHistory(history);
      setApprovalSelected((selected) => selected.filter((id) => queue.some((item) => item.id === id)));
    } catch (error) {
      setApprovalError(error instanceof Error ? error.message : 'Errore di connessione');
    } finally {
      setIsLoadingApproval(false);
    }
  };

  const handleApproveOne = async (id: string) => {
    setIsApprovalBusy(true);
    setApprovalFeedback(null);
    try {
      const result = await approveMlProposal(id);
      setApprovalFeedback(
        result.success
          ? `Proposta applicata. Parametri ora alla versione V${result.version}.`
          : `Approvazione non riuscita: ${result.error ?? 'motivo non dichiarato'}`
      );
      await loadApprovalData();
    } catch (error) {
      setApprovalFeedback(error instanceof Error ? error.message : 'Errore di connessione');
    } finally {
      setIsApprovalBusy(false);
    }
  };

  const startReject = (ids: string[]) => {
    if (ids.length === 0) return;
    setRejectTarget(ids);
    setRejectReason('');
    setApprovalFeedback(null);
  };

  const cancelReject = () => {
    setRejectTarget(null);
    setRejectReason('');
  };

  const confirmReject = async () => {
    if (rejectTarget === null || rejectTarget.length === 0) return;
    const reason = rejectReason.trim();
    if (reason.length === 0) {
      setApprovalFeedback('Il rifiuto richiede un motivo.');
      return;
    }
    setIsApprovalBusy(true);
    setApprovalFeedback(null);
    try {
      if (rejectTarget.length === 1) {
        const result = await rejectMlProposal(rejectTarget[0], reason);
        setApprovalFeedback(result.success ? 'Proposta rifiutata.' : `Rifiuto non riuscito: ${result.error ?? 'motivo non dichiarato'}`);
      } else {
        const result = await bulkRejectMlProposals(rejectTarget, reason);
        setApprovalFeedback(`Rifiutate ${result.rejected ?? 0} proposte.`);
        setApprovalSelected([]);
      }
      setRejectTarget(null);
      setRejectReason('');
      await loadApprovalData();
    } catch (error) {
      setApprovalFeedback(error instanceof Error ? error.message : 'Errore di connessione');
    } finally {
      setIsApprovalBusy(false);
    }
  };

  const handleBulkApprove = async () => {
    if (approvalSelected.length === 0) return;
    setIsApprovalBusy(true);
    setApprovalFeedback(null);
    try {
      const result = await bulkApproveMlProposals(approvalSelected);
      setApprovalFeedback(
        `Approvate ${result.applied ?? 0} proposte. Parametri alla versione V${result.version ?? 0}.`
      );
      setApprovalSelected([]);
      await loadApprovalData();
    } catch (error) {
      setApprovalFeedback(error instanceof Error ? error.message : 'Errore di connessione');
    } finally {
      setIsApprovalBusy(false);
    }
  };

  const handleBulkReject = () => {
    startReject(approvalSelected);
  };

  const toggleApprovalSelected = (id: string) => {
    setApprovalSelected((current) =>
      current.includes(id) ? current.filter((entry) => entry !== id) : [...current, id]
    );
  };

  const approvalStats = {
    pending: approvalItems.length,
    applied: approvalHistory.filter((entry) => entry.action === 'APPLIED').length,
    rejected: approvalHistory.filter((entry) => entry.action === 'REJECTED').length,
    expired: approvalHistory.filter((entry) => entry.action === 'EXPIRED').length,
  };

  const loadAIMemory = async () => {
    setIsLoadingAIMemory(true);
    try {
      const memory = await fetchAIMemory();
      setAiMemory(memory);
    } catch {
      // ignore
    } finally {
      setIsLoadingAIMemory(false);
    }
  };

  const handleRunAISpecialization = async () => {
    setIsSpecializeRunning(true);
    setSpecializeFeedback(null);
    setSpecializeReason(null);
    setSpecializeSample(null);
    setSpecializeDeskAnalysis(null);
    try {
      const res = await triggerAISpecialization(
        trades,
        records,
        scanCandidates,
        getLastMarketScanRunId()
      );
      if (res.success && res.memory) {
        setAiMemory(res.memory);
        setSpecializeDeskAnalysis(res.deskAnalysis ?? null);
        setSpecializeReason(
          res.reason
            ? `${res.reason}${res.reasonDetail ? `: ${res.reasonDetail}` : ''}`
            : null
        );
        setSpecializeSample(
          typeof res.sampleDecisive === 'number'
            ? `${res.sampleDecisive}/${res.minSample ?? 30} trade decisivi`
            : null
        );
        setSpecializeFeedback(
          (res.message ||
            'Eventuali proposte LLM non sono state persistite; la memoria richiede validazione statistica sui trade reali.') +
            (typeof res.revokedCount === 'number' && res.revokedCount > 0
              ? ` Revocate ${res.revokedCount} regole che non superano più i gate: ${(res.revokedTopics ?? []).join(', ')}.`
              : '')
        );
      } else {
        // Fase 3.3: se il campione non viene dal diario canonico il messaggio lo
        // dice, invece di sembrare un errore di rete.
        setSpecializeFeedback(specializationFailureMessage(res));
      }
    } catch (e: any) {
      setSpecializeFeedback(`Errore durante la sintesi AI: ${e.message}`);
    } finally {
      setIsSpecializeRunning(false);
    }
  };

  if (!isOpen) return null;

  const filteredRecords = records.filter((rec) => {
    if (selectedCategoryFilter !== 'ALL' && rec.primaryReasonCategory !== selectedCategoryFilter) {
      return false;
    }
    if (selectedStatusFilter !== 'ALL' && rec.outcomeStatus !== selectedStatusFilter) {
      return false;
    }
    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase();
      return rec.ticker.toLowerCase().includes(q) || rec.name.toLowerCase().includes(q);
    }
    return true;
  });

  return (
    <div className="fixed inset-0 z-50 flex items-start sm:items-center justify-center p-2 sm:p-4 bg-black/85 backdrop-blur-md overflow-y-auto overscroll-contain animate-in fade-in duration-200">
      <div className="bg-slate-900 border border-slate-800 rounded-2xl max-w-5xl w-full h-[95dvh] sm:h-auto sm:max-h-[92vh] flex flex-col shadow-2xl overflow-hidden text-slate-100 font-mono my-auto min-h-0">
        
        {/* Header */}
        <div className="flex items-center justify-between px-4 sm:px-6 py-3 sm:py-4 border-b border-slate-800 bg-slate-950 shrink-0">
          <div className="flex items-center gap-2.5 sm:gap-3">
            <div className="w-9 h-9 sm:w-10 sm:h-10 rounded-xl bg-purple-500/10 border border-purple-500/30 flex items-center justify-center text-purple-400 shrink-0">
              <Sparkles className="w-4 h-4 sm:w-5 sm:h-5 animate-pulse" />
            </div>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <h3 className="text-sm sm:text-base font-bold text-white uppercase tracking-wider">
                  Autoanalisi Setup Esclusi & Counterfactual Tracking
                </h3>
                <span className="text-[10px] px-2 py-0.5 rounded bg-purple-950 text-purple-300 border border-purple-800 font-bold">
                  {analysis.totalTracked} Monitorati
                </span>
              </div>
              <p className="text-[11px] sm:text-xs text-slate-400 font-sans mt-0.5 line-clamp-2 sm:line-clamp-none">
                Verifica se i titoli esclusi dai filtri sono poi andati a profitto e calibra i parametri per la prossima sessione
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-1.5 rounded-lg hover:bg-slate-800 text-slate-400 hover:text-white transition-colors cursor-pointer shrink-0"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Global KPI Summary Banner */}
        <div className="p-3 sm:p-5 border-b border-slate-800 bg-slate-950/70 grid grid-cols-2 sm:grid-cols-4 gap-2 sm:gap-3 text-xs shrink-0">
          <div className="bg-slate-900/90 p-3 rounded-xl border border-slate-800">
            <span className="text-slate-400 block text-[10px] uppercase">Esclusi a Profitto 🎯</span>
            <div className="flex items-baseline gap-2 mt-0.5">
              <span className="text-xl font-bold text-emerald-400">{analysis.totalProfitable}</span>
              <span className="text-[11px] text-emerald-500/80">({analysis.overallMissedWinRate}% win rate)</span>
            </div>
            <span className="text-[10px] text-slate-500 block mt-0.5">
              +{analysis.totalMissedPnlEur} € persi per filtri severi
            </span>
          </div>

          <div className="bg-slate-900/90 p-3 rounded-xl border border-slate-800">
            <span className="text-slate-400 block text-[10px] uppercase">Stop Evitati 🛡️</span>
            <div className="flex items-baseline gap-2 mt-0.5">
              <span className="text-xl font-bold text-indigo-400">{analysis.totalStopped}</span>
              <span className="text-[11px] text-indigo-300">Falsi segnali</span>
            </div>
            <span className="text-[10px] text-indigo-400/80 block mt-0.5">
              +{analysis.totalCapitalSavedEur} € di perdite scampate
            </span>
          </div>

          <div className="bg-slate-900/90 p-3 rounded-xl border border-slate-800">
            <span className="text-slate-400 block text-[10px] uppercase">In Monitoraggio Live ⏳</span>
            <div className="flex items-baseline gap-2 mt-0.5">
              <span className="text-xl font-bold text-amber-400">{analysis.totalMonitoring}</span>
              <span className="text-[11px] text-slate-400">/{analysis.totalTracked}</span>
            </div>
            <span className="text-[10px] text-slate-500 block mt-0.5">
              {analysis.totalExpired} scaduti al cutoff
            </span>
          </div>

          <div className="bg-slate-900/90 p-3 rounded-xl border border-slate-800">
            <span className="text-slate-400 block text-[10px] uppercase">Diagnosi Filtri ⚙️</span>
            <div className="flex items-baseline gap-1.5 mt-0.5">
              {analysis.urgentCorrections.length > 0 ? (
                <>
                  <span className="text-xl font-bold text-amber-400">{analysis.urgentCorrections.length}</span>
                  <span className="text-[11px] text-amber-300 font-bold">Troppo severi</span>
                </>
              ) : (
                <>
                  <span className="text-lg font-bold text-emerald-400">Ottimale</span>
                  <span className="text-[10px] text-emerald-500">Nessun abuso</span>
                </>
              )}
            </div>
            <span className="text-[10px] text-slate-500 block mt-0.5">
              Calibrazione adattiva attiva
            </span>
          </div>
        </div>

        {/* Urgent Corrections Notification & One-Click Apply */}
        {analysis.urgentCorrections.length > 0 && (
          <div className="shrink-0 mx-3 sm:mx-6 mt-3 sm:mt-4 p-3 sm:p-4 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-200">
            <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
              <div className="flex items-start gap-2.5">
                <AlertTriangle className="w-5 h-5 text-amber-400 shrink-0 mt-0.5" />
                <div>
                  <h4 className="text-xs font-bold text-amber-300 uppercase tracking-wide">
                    Rilevati {analysis.urgentCorrections.length} filtri troppo severi: scartati setup che sono andati a target!
                  </h4>
                  <p className="text-[11px] text-slate-300 font-sans mt-0.5">
                    Il sistema suggerisce di allentare le soglie per la sessione successiva, permettendo di includere più opportunità ad alta probabilità senza sacrificare la sicurezza.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  onApplyAllUrgentCorrections();
                  onClose();
                }}
                className="w-full sm:w-auto justify-center px-3 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-xs flex items-center gap-1.5 shadow-lg shadow-amber-500/20 shrink-0 cursor-pointer transition-all"
              >
                <Sliders className="w-3.5 h-3.5" />
                <span>Applica Tutte le Correzioni</span>
              </button>
            </div>
          </div>
        )}

        {/* Legenda veti di setup (IPOTESI): reason code del payload -> etichetta italiana */}
        <div className="shrink-0 mx-3 sm:mx-6 mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] font-mono text-slate-400">
          <span className="text-slate-500">Veti setup:</span>
          {Object.entries(SETUP_VETO_LABELS).map(([code, label]) => (
            <span key={code} title={label}>
              <span className="text-rose-300">{code}</span> = {label}
            </span>
          ))}
        </div>

        {/* Tab Selector */}
        <div className="shrink-0 flex flex-wrap sm:flex-nowrap items-center justify-between gap-2 px-3 sm:px-6 pt-3 sm:pt-4 pb-2 border-b border-slate-800">
          <div className="flex items-center gap-1.5 sm:gap-2 overflow-x-auto max-w-full pb-1 sm:pb-0">
            <button
              type="button"
              onClick={() => setActiveTab('CATEGORIES')}
              className={`shrink-0 px-2.5 sm:px-3 py-1.5 rounded-lg text-xs font-bold transition-colors cursor-pointer ${
                activeTab === 'CATEGORIES'
                  ? 'bg-purple-600 text-white shadow-md'
                  : 'text-slate-400 hover:text-white hover:bg-slate-800'
              }`}
            >
              Matrice per Categoria ({analysis.categories.length})
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('CANDIDATES')}
              className={`shrink-0 px-2.5 sm:px-3 py-1.5 rounded-lg text-xs font-bold transition-colors cursor-pointer ${
                activeTab === 'CANDIDATES'
                  ? 'bg-purple-600 text-white shadow-md'
                  : 'text-slate-400 hover:text-white hover:bg-slate-800'
              }`}
            >
              Registro Setup ({records.length})
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('AI_SPECIALIZATION')}
              className={`shrink-0 px-2.5 sm:px-3 py-1.5 rounded-lg text-xs font-bold transition-colors cursor-pointer flex items-center gap-1.5 ${
                activeTab === 'AI_SPECIALIZATION'
                  ? 'bg-purple-600 text-white shadow-md'
                  : 'text-slate-400 hover:text-white hover:bg-slate-800'
              }`}
            >
              <Brain className="w-3.5 h-3.5 text-purple-300" />
              <span>Specializzazione AI ({aiMemory.length})</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('ML_PROPOSALS')}
              className={`shrink-0 px-2.5 sm:px-3 py-1.5 rounded-lg text-xs font-bold transition-colors cursor-pointer flex items-center gap-1.5 ${
                activeTab === 'ML_PROPOSALS'
                  ? 'bg-purple-600 text-white shadow-md'
                  : 'text-slate-400 hover:text-white hover:bg-slate-800'
              }`}
            >
              <ShieldCheck className="w-3.5 h-3.5 text-emerald-300" />
              <span>ML Proposals ({approvalStats.pending})</span>
            </button>
          </div>

          {records.length > 0 && (
            <button
              type="button"
              onClick={onClearRecords}
              className="text-[11px] text-slate-400 hover:text-rose-400 flex items-center gap-1 cursor-pointer transition-colors ml-auto sm:ml-0"
              title="Azzera storico esclusioni"
            >
              <Trash2 className="w-3 h-3" />
              <span>Azzera Registro</span>
            </button>
          )}
        </div>

        {/* Content Body */}
        <div className="flex-1 min-h-0 overflow-y-auto p-3 sm:p-6 space-y-4 overscroll-contain touch-pan-y">
          
          {/* TAB 1: Matrice per Categoria di Esclusione */}
          {activeTab === 'CATEGORIES' && (
            <div className="space-y-4">
              {analysis.categories.length === 0 ? (
                <div className="p-8 text-center text-slate-400">
                  <Clock className="w-8 h-8 mx-auto mb-2 text-slate-500 animate-spin" />
                  <p className="text-xs">Nessun titolo escluso al momento. Esegui uno screening per popolare il registro.</p>
                </div>
              ) : (
                analysis.categories.map((cat) => {
                  const resolved = cat.profitCount + cat.lossCount + cat.expiredCount;
                  const profitPct = resolved > 0 ? (cat.profitCount / resolved) * 100 : 0;
                  const lossPct = resolved > 0 ? (cat.lossCount / resolved) * 100 : 0;
                  const expiredPct = resolved > 0 ? (cat.expiredCount / resolved) * 100 : 0;

                  return (
                    <div
                      key={cat.category}
                      className="p-4 rounded-xl bg-slate-950/80 border border-slate-800 hover:border-slate-700 transition-all space-y-3"
                    >
                      {/* Category Header & Verdict */}
                      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                        <div>
                          <div className="flex items-center gap-2">
                            <span className="text-sm font-bold text-white">{cat.label}</span>
                            <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-300 font-bold">
                              {cat.totalExcluded} Esclusi
                            </span>
                          </div>
                          <p className="text-xs text-slate-400 font-sans mt-0.5">
                            {cat.verdictDescription}
                          </p>
                          <p className="text-[10px] text-slate-500 font-mono mt-0.5">
                            Gate: {(cat.gates ?? getGatesForCategory(cat.category)).join(', ') || 'n.d.'}
                          </p>
                        </div>

                        {/* Verdict Badge */}
                        <div className="shrink-0">
                          {cat.verdict === 'CALIBRATED' && (
                            <span className="px-2.5 py-1 rounded-lg text-xs font-bold bg-cyan-950/80 text-cyan-300 border border-cyan-800 flex items-center gap-1.5">
                              <CheckCircle2 className="w-3.5 h-3.5 text-cyan-400" />
                              <span>Filtro Calibrato & A Regime</span>
                            </span>
                          )}
                          {cat.verdict === 'TOO_RESTRICTIVE' && (
                            <span className="px-2.5 py-1 rounded-lg text-xs font-bold bg-amber-950/80 text-amber-300 border border-amber-800 flex items-center gap-1.5">
                              <AlertTriangle className="w-3.5 h-3.5" />
                              <span>Filtro Troppo Severo</span>
                            </span>
                          )}
                          {cat.verdict === 'EFFECTIVE_SHIELD' && (
                            <span className="px-2.5 py-1 rounded-lg text-xs font-bold bg-emerald-950/80 text-emerald-300 border border-emerald-800 flex items-center gap-1.5">
                              <ShieldCheck className="w-3.5 h-3.5" />
                              <span>Scudo Efficace (+{cat.savedPnlEur} €)</span>
                            </span>
                          )}
                          {cat.verdict === 'BALANCED' && (
                            <span className="px-2.5 py-1 rounded-lg text-xs font-bold bg-slate-800 text-slate-300 border border-slate-700">
                              Bilanciato
                            </span>
                          )}
                          {cat.verdict === 'INSUFFICIENT_SAMPLE' && (
                            <span className="px-2.5 py-1 rounded-lg text-xs font-medium bg-slate-800/60 text-slate-400 border border-slate-700/60">
                              Dati in accumulazione
                            </span>
                          )}
                        </div>
                      </div>

                      {/* Distribution Bar */}
                      <div>
                        <div className="flex items-center justify-between text-[11px] mb-1.5 text-slate-400">
                          <span className="text-emerald-400 font-bold">
                            {cat.profitCount} a Profitto ({profitPct.toFixed(1)}%)
                          </span>
                          <span className="text-rose-400 font-bold">
                            {cat.lossCount} in Stop ({lossPct.toFixed(1)}%)
                          </span>
                          <span className="text-amber-400 font-bold">
                            {cat.expiredCount} Scaduti
                          </span>
                          {cat.monitoringCount > 0 && (
                            <span className="text-indigo-400 font-bold">
                              {cat.monitoringCount} in Monitoraggio
                            </span>
                          )}
                        </div>
                        <div className="w-full h-2 bg-slate-800 rounded-full overflow-hidden flex">
                          <div
                            style={{ width: `${profitPct}%` }}
                            className="bg-emerald-500 h-full transition-all"
                            title={`A Profitto: ${cat.profitCount}`}
                          />
                          <div
                            style={{ width: `${lossPct}%` }}
                            className="bg-rose-500 h-full transition-all"
                            title={`In Stop Loss: ${cat.lossCount}`}
                          />
                          <div
                            style={{ width: `${expiredPct}%` }}
                            className="bg-amber-500 h-full transition-all"
                            title={`Scaduti: ${cat.expiredCount}`}
                          />
                        </div>
                      </div>

                      {/* Calibrated Notice if already optimal */}
                      {cat.verdict === 'CALIBRATED' && (
                        <div className="p-3 rounded-lg bg-cyan-950/40 border border-cyan-800/40 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-2 text-xs">
                          <div className="flex items-center gap-2">
                            <CheckCircle2 className="w-4 h-4 text-cyan-400 shrink-0" />
                            <span className="text-cyan-200 font-sans">
                              La correzione per questo filtro è già attiva nei parametri del sistema ({cat.currentParamValue}). Il sistema opera al regime ottimale e manterrà questi parametri finché non emergeranno nuove discrepanze dai dati storici.
                            </span>
                          </div>
                          <span className="text-[10px] px-2 py-0.5 rounded bg-cyan-900/60 text-cyan-300 font-mono shrink-0">
                            Stato: OTTIMIZZATO
                          </span>
                        </div>
                      )}

                      {/* Proposal Action Box if TOO_RESTRICTIVE */}
                      {cat.correctionProposal && (
                        <div className="p-3 rounded-lg bg-amber-500/10 border border-amber-500/30 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 text-xs">
                          <div>
                            <span className="text-[10px] uppercase font-bold text-amber-300 block">
                              Miglioramento Consigliato per la Prossima Sessione:
                            </span>
                            <p className="text-slate-200 font-sans mt-0.5">
                              {cat.correctionProposal.explanation}
                            </p>
                            <div className="flex items-center gap-2 mt-1 text-[11px] font-mono">
                              <span className="text-slate-400">Attuale: {cat.correctionProposal.currentValue}</span>
                              <ArrowRight className="w-3 h-3 text-amber-400" />
                              <span className="text-amber-300 font-bold">Proposto: {cat.correctionProposal.proposedValue}</span>
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() => {
                              onApplyCorrection(
                                cat.correctionProposal!.parameterKey,
                                cat.correctionProposal!.proposedValue,
                                cat.correctionProposal!.explanation
                              );
                              onClose();
                            }}
                            className="px-3 py-1.5 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 text-amber-300 border border-amber-500/50 font-bold text-xs shrink-0 cursor-pointer transition-colors"
                          >
                            Applica Correzione
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          )}

          {/* TAB 2: Registro Dettagliato Setup Esclusi */}
          {activeTab === 'CANDIDATES' && (
            <div className="space-y-3">
              {/* Filter controls */}
              <div className="flex flex-col sm:flex-row items-center justify-between gap-2 text-xs">
                <div className="flex items-center gap-2 w-full sm:w-auto">
                  <div className="relative flex-1 sm:w-64">
                    <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                    <input
                      type="text"
                      placeholder="Cerca ticker o nome..."
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      className="w-full pl-8 pr-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-slate-200 placeholder-slate-500 text-xs focus:outline-none focus:border-purple-500"
                    />
                  </div>

                  <select
                    value={selectedStatusFilter}
                    onChange={(e) => setSelectedStatusFilter(e.target.value)}
                    className="px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-slate-200 text-xs focus:outline-none"
                  >
                    <option value="ALL">Tutti gli Esiti</option>
                    <option value="THEORETICAL_PROFIT">A Profitto 🎯</option>
                    <option value="THEORETICAL_STOP">In Stop 🛑</option>
                    <option value="MONITORING">In Monitoraggio ⏳</option>
                    <option value="THEORETICAL_EXPIRED">Scaduti ⏰</option>
                  </select>
                </div>

                <div className="text-[11px] text-slate-400">
                  Visualizzati: {filteredRecords.length} su {records.length}
                </div>
              </div>

              {/* Records Table */}
              <div className="border border-slate-800 rounded-xl overflow-x-auto bg-slate-950">
                <table className="w-full min-w-[700px] text-left text-xs">
                  <thead className="bg-slate-900/90 text-slate-400 uppercase text-[10px] border-b border-slate-800">
                    <tr>
                      <th className="p-3">Ticker & Mercato</th>
                      <th className="p-3">Causa di Esclusione</th>
                      <th className="p-3">Direzione</th>
                      <th className="p-3">Prezzo / Trigger</th>
                      <th className="p-3">Target / Stop</th>
                      <th className="p-3">Esito Live</th>
                      <th className="p-3 text-right">P&L Teorico</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/60 font-mono">
                    {filteredRecords.length === 0 ? (
                      <tr>
                        <td colSpan={7} className="p-6 text-center text-slate-500">
                          Nessun record corrispondente ai filtri impostati.
                        </td>
                      </tr>
                    ) : (
                      filteredRecords.map((r) => {
                        return (
                          <tr key={r.id} className="hover:bg-slate-900/40 transition-colors">
                            <td className="p-3">
                              <span className="font-bold text-white block">{r.ticker}</span>
                              <span className="text-[10px] text-slate-400 block truncate max-w-[140px] font-sans">
                                {r.name}
                              </span>
                            </td>
                            <td className="p-3">
                              <span className="text-amber-300 font-semibold text-[11px] block">
                                {r.primaryReasonLabel}
                              </span>
                              <span className="text-[10px] text-slate-400 font-sans block max-w-xs truncate">
                                {r.detail}
                              </span>
                            </td>
                            <td className="p-3">
                              <span
                                className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
                                  r.direction === 'LONG'
                                    ? 'bg-emerald-950 text-emerald-400 border border-emerald-800'
                                    : 'bg-rose-950 text-rose-400 border border-rose-800'
                                }`}
                              >
                                {r.direction}
                              </span>
                            </td>
                            <td className="p-3">
                              <span className="text-slate-200 block">
                                Iniziale: {r.initialPrice.toFixed(2)} {r.currency}
                              </span>
                              <span className="text-[10px] text-slate-400 block">
                                Trigger: {r.entryTrigger.toFixed(2)}
                              </span>
                            </td>
                            <td className="p-3">
                              <span className="text-emerald-400 block text-[11px]">
                                T1: {r.target1.toFixed(2)}
                              </span>
                              <span className="text-rose-400 block text-[10px]">
                                SL: {r.stopLoss.toFixed(2)}
                              </span>
                            </td>
                            <td className="p-3">
                              {r.outcomeStatus === 'THEORETICAL_PROFIT' && (
                                <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-950 text-emerald-300 border border-emerald-800 flex items-center gap-1 w-max">
                                  <CheckCircle2 className="w-3 h-3 text-emerald-400" />
                                  <span>TARGET RAGGIUNTO</span>
                                </span>
                              )}
                              {r.outcomeStatus === 'THEORETICAL_STOP' && (
                                <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-rose-950 text-rose-300 border border-rose-800 flex items-center gap-1 w-max">
                                  <ShieldAlert className="w-3 h-3 text-rose-400" />
                                  <span>STOP LOSS TOCCATO</span>
                                </span>
                              )}
                              {r.outcomeStatus === 'MONITORING' && (
                                <span
                                  className={`px-2 py-0.5 rounded text-[10px] font-bold flex items-center gap-1 w-max ${
                                    r.softCutoffExtended
                                      ? 'bg-amber-950/90 text-amber-300 border border-amber-700 shadow-sm'
                                      : 'bg-indigo-950 text-indigo-300 border border-indigo-800'
                                  }`}
                                >
                                  <Clock className={`w-3 h-3 ${r.softCutoffExtended ? 'text-amber-400' : 'animate-spin text-indigo-400'}`} />
                                  <span>{r.softCutoffExtended ? 'SOFT CUTOFF (BE LOCK)' : 'IN MONITORAGGIO'}</span>
                                </span>
                              )}
                              {r.outcomeStatus === 'THEORETICAL_EXPIRED' && (
                                <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-slate-800 text-slate-300 border border-slate-700 w-max">
                                  SCADUTO AL CUTOFF
                                </span>
                              )}
                            </td>
                            <td className="p-3 text-right">
                              {r.outcomeStatus === 'THEORETICAL_PROFIT' && (
                                <div>
                                  <span className="text-emerald-400 font-bold block">
                                    +{r.theoreticalRMultiple}R
                                  </span>
                                  <span className="text-[10px] text-emerald-500 block">
                                    +{r.theoreticalPnlEur} €
                                  </span>
                                </div>
                              )}
                              {r.outcomeStatus === 'THEORETICAL_STOP' && (
                                <div>
                                  <span className="text-rose-400 font-bold block">
                                    -1.00R
                                  </span>
                                  <span className="text-[10px] text-rose-500 block">
                                    {r.theoreticalPnlEur} €
                                  </span>
                                </div>
                              )}
                              {r.outcomeStatus === 'MONITORING' && (
                                <span className="text-slate-500 text-[10px]">In corso...</span>
                              )}
                              {r.outcomeStatus === 'THEORETICAL_EXPIRED' && (
                                <span className="text-slate-500 text-[10px]">0.0R (BE)</span>
                              )}
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* TAB 3: Auto-Specializzazione AI Continua (OpenRouter / DeepSeek / Gemini) */}
          {activeTab === 'AI_SPECIALIZATION' && (
            <div className="space-y-4">
              {/* Architecture & Feedback Loop Info Banner */}
              <div className="p-4 rounded-xl bg-purple-950/40 border border-purple-800/60 text-xs space-y-2">
                <div className="flex items-center gap-2">
                  <Brain className="w-4 h-4 text-purple-400" />
                  <span className="font-bold text-white uppercase tracking-wider text-xs">
                    Ciclo di Auto-Miglioramento & Specializzazione Continua delle AI
                  </span>
                  <span className="text-[10px] px-2 py-0.5 rounded bg-purple-900/60 text-purple-300 font-mono">
                    Validazione Statistica Rigorosa (n &ge; 30)
                  </span>
                </div>
                <p className="text-slate-300 font-sans leading-relaxed">
                  I modelli AI (OpenRouter NVIDIA Nemotron 3 Ultra 550B / OpenRouter Free con fallback Gemini 4 Hydrogen) ricevono il fascicolo probatorio ancorato ai dati reali del sistema e propongono direttive su un enum chiuso di predicati. Solo le regole che superano la validazione statistica deterministica sui trade reali (<code className="text-purple-300">n &ge; 30</code>, correzione FDR Benjamini-Hochberg) vengono salvate in <code className="text-purple-300">ai_specialization_memory.json</code> e iniettate nell&apos;analisi dei catalizzatori.
                </p>
              </div>

              {/* Action & Stats Control Bar */}
              <div className="p-4 rounded-xl bg-slate-950 border border-slate-800 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
                <div className="grid grid-cols-3 gap-3 text-xs w-full sm:w-auto">
                  <div className="p-2.5 rounded-lg bg-slate-900 border border-slate-800">
                    <span className="text-[10px] text-slate-400 uppercase block">Direttive Validate</span>
                    <span className="text-lg font-bold text-purple-400">
                      {aiMemory.filter((d) => d.confidence != null).length}
                      <span className="text-[10px] text-slate-500 font-normal ml-1">/ {aiMemory.length}</span>
                    </span>
                  </div>
                  <div className="p-2.5 rounded-lg bg-slate-900 border border-slate-800">
                    <span className="text-[10px] text-slate-400 uppercase block">Trade a Diario</span>
                    <span className="text-lg font-bold text-emerald-400">{trades.length}</span>
                  </div>
                  <div className="p-2.5 rounded-lg bg-slate-900 border border-slate-800">
                    <span className="text-[10px] text-slate-400 uppercase block">Setup Esclusi</span>
                    <span className="text-lg font-bold text-amber-400">{records.length}</span>
                  </div>
                </div>

                <div className="flex items-center gap-2 w-full sm:w-auto justify-end">
                  <button
                    type="button"
                    onClick={loadAIMemory}
                    disabled={isLoadingAIMemory}
                    className="p-2 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-800 text-slate-400 hover:text-white transition-colors cursor-pointer"
                    title="Ricarica memoria"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${isLoadingAIMemory ? 'animate-spin' : ''}`} />
                  </button>
                  <button
                    type="button"
                    onClick={handleRunAISpecialization}
                    disabled={isSpecializeRunning}
                    className="px-3.5 py-2 rounded-lg bg-purple-600 hover:bg-purple-500 text-white font-bold text-xs flex items-center gap-2 shadow-lg shadow-purple-600/30 cursor-pointer transition-all disabled:opacity-50"
                  >
                    <Sparkles className={`w-3.5 h-3.5 ${isSpecializeRunning ? 'animate-spin' : ''}`} />
                    <span>{isSpecializeRunning ? 'Sintesi AI in corso...' : 'Esegui Auto-Specializzazione AI'}</span>
                  </button>
                </div>
              </div>

              {/* Feedback Alert if present */}
              {specializeFeedback && (
                <div className="p-3.5 rounded-xl bg-purple-950/60 border border-purple-800/80 text-xs text-purple-200 flex items-start gap-2.5 animate-in fade-in">
                  <Lightbulb className="w-4 h-4 text-purple-400 shrink-0 mt-0.5" />
                  <span className="font-sans leading-relaxed">{specializeFeedback}</span>
                </div>
              )}

              {/* ADDITIVO (R2): motivo esplicito del ramo, mai una frase generica senza causa. */}
              {specializeReason && (
                <div className="p-3 rounded-xl bg-slate-950 border border-purple-800/60 text-[11px] text-slate-300 font-mono">
                  Motivo: {specializeReason}
                </div>
              )}

              {specializeSample && (
                <div className="p-3 rounded-xl bg-slate-950 border border-slate-800 text-[11px] text-slate-300 font-mono">
                  Campione: {specializeSample} (sotto 30 nessuna regola viene scritta)
                </div>
              )}

              {/* Analisi ancorata al fascicolo probatorio (`ai-desk@1`) quando restituita dal server */}
              {specializeDeskAnalysis && (
                <DeskPostMortemCard
                  report={{
                    executiveSummary:
                      specializeDeskAnalysis.available && specializeDeskAnalysis.analysis?.summary
                        ? specializeDeskAnalysis.analysis.summary
                        : 'Analisi ancorata al fascicolo probatorio.',
                    strengths: [],
                    failurePatterns: [],
                    tacticalAdvice: '',
                    generatedAt: new Date().toISOString(),
                    deskAnalysis: specializeDeskAnalysis,
                  }}
                />
              )}

              {/* Directives List */}
              <div className="space-y-3">
                <div className="flex items-center justify-between text-xs text-slate-400">
                  <span className="font-bold text-slate-300 uppercase tracking-wide">
                    Memoria Direttive AI (solo quelle validate vengono iniettate nei prompt)
                  </span>
                  <span>
                    {aiMemory.filter((d) => d.confidence != null).length} attive / {aiMemory.length} totali
                  </span>
                </div>

                {aiMemory.length === 0 ? (
                  <div className="p-8 text-center text-slate-500 rounded-xl bg-slate-950 border border-slate-800 text-xs">
                    Nessuna direttiva registrata al momento. Clicca su &quot;Esegui Auto-Specializzazione AI&quot; per distillare le prime regole dai trade chiusi.
                  </div>
                ) : (
                  aiMemory.map((d, idx) => (
                    <div
                      key={d.id || idx}
                      className="p-4 rounded-xl bg-slate-950/90 border border-slate-800/90 hover:border-purple-800/50 transition-all space-y-2 text-xs"
                    >
                      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <span className="px-2 py-0.5 rounded bg-purple-950 text-purple-300 font-bold border border-purple-800 text-[10px]">
                            {d.topic}
                          </span>
                          <span
                            className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
                              d.market === 'EU'
                                ? 'bg-blue-950 text-blue-300 border border-blue-800'
                                : d.market === 'US'
                                ? 'bg-amber-950 text-amber-300 border border-amber-800'
                                : 'bg-slate-800 text-slate-300 border border-slate-700'
                            }`}
                          >
                            {d.market === 'GLOBAL' ? 'MERCATO GLOBALE' : `SESSIONE ${d.market}`}
                          </span>
                          <span className="text-[10px] text-slate-500 font-mono">
                            {new Date(d.learnedAt).toLocaleDateString('it-IT')}
                          </span>
                          {d.archivedAt && (
                            <span
                              className="px-1.5 py-0.5 rounded bg-slate-800 text-slate-400 border border-slate-700 text-[10px] font-bold"
                              title={d.archiveReason ?? 'Regola archiviata: non validabile con la pipeline attuale.'}
                            >
                              ARCHIVIATA
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-1.5 text-[11px]">
                          <span className="text-slate-400">{d.confidence == null ? 'Stato:' : '1 − q (non è una probabilità):'}</span>
                          <span className={`font-bold font-mono ${d.confidence == null ? 'text-amber-300' : 'text-emerald-400'}`}>
                            {d.confidence == null ? 'IPOTESI NON VALIDATA' : `${d.confidence}%`}
                          </span>
                        </div>
                      </div>

                      <div className="p-3 rounded-lg bg-slate-900/80 border border-slate-800/60 font-sans text-slate-200 leading-relaxed">
                        <span className="text-purple-400 font-bold block mb-1 font-mono text-[11px] uppercase tracking-wider">
                          Direttiva Operativa:
                        </span>
                        {d.directive}
                      </div>

                      <div className="flex items-start gap-2 text-[11px] text-slate-400 font-sans">
                        <span className="text-slate-500 font-mono shrink-0">Evidenza Empirica:</span>
                        <span className="text-slate-400">{d.sampleEvidence}</span>
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>
          )}

          {/* TAB 4: ML Proposals — approvazione umana (HITL, Fase 3.3) */}
          {activeTab === 'ML_PROPOSALS' && (
            <div className="space-y-4">
              <div className="p-4 rounded-xl bg-emerald-950/40 border border-emerald-800/60 text-xs space-y-2">
                <div className="flex items-center gap-2">
                  <ShieldCheck className="w-4 h-4 text-emerald-400" />
                  <span className="font-bold text-white uppercase tracking-wider text-xs">
                    Approvazione umana delle proposte ML
                  </span>
                </div>
                <p className="text-slate-300 font-sans leading-relaxed">
                  Nessuna soglia cambia senza una decisione esplicita. Approvare applica la proposta ai
                  parametri in modo atomico e incrementa la versione; le proposte non decise scadono dopo
                  24 ore.
                </p>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
                <div className="p-2.5 rounded-lg bg-slate-900 border border-slate-800">
                  <span className="text-[10px] text-slate-400 uppercase block">In attesa</span>
                  <span className="text-lg font-bold text-amber-400">{approvalStats.pending}</span>
                </div>
                <div className="p-2.5 rounded-lg bg-slate-900 border border-slate-800">
                  <span className="text-[10px] text-slate-400 uppercase block">Applicate</span>
                  <span className="text-lg font-bold text-emerald-400">{approvalStats.applied}</span>
                </div>
                <div className="p-2.5 rounded-lg bg-slate-900 border border-slate-800">
                  <span className="text-[10px] text-slate-400 uppercase block">Rifiutate</span>
                  <span className="text-lg font-bold text-rose-400">{approvalStats.rejected}</span>
                </div>
                <div className="p-2.5 rounded-lg bg-slate-900 border border-slate-800">
                  <span className="text-[10px] text-slate-400 uppercase block">Scadute</span>
                  <span className="text-lg font-bold text-slate-400">{approvalStats.expired}</span>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={loadApprovalData}
                  disabled={isLoadingApproval}
                  className="px-3 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-800 text-slate-300 text-xs font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${isLoadingApproval ? 'animate-spin' : ''}`} />
                  Ricarica
                </button>
                <button
                  type="button"
                  onClick={handleBulkApprove}
                  disabled={isApprovalBusy || approvalSelected.length === 0}
                  className="px-3 py-1.5 rounded-lg bg-emerald-700 hover:bg-emerald-600 text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  Approva selezionate ({approvalSelected.length})
                </button>
                <button
                  type="button"
                  onClick={handleBulkReject}
                  disabled={isApprovalBusy || approvalSelected.length === 0}
                  className="px-3 py-1.5 rounded-lg bg-rose-800 hover:bg-rose-700 text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  <X className="w-3.5 h-3.5" />
                  Rifiuta selezionate ({approvalSelected.length})
                </button>
              </div>

              {rejectTarget !== null && (
                <div className="p-3 rounded-xl bg-slate-900 border border-rose-800/60 space-y-2">
                  <label
                    htmlFor="ml-reject-reason"
                    className="block text-[11px] font-bold text-rose-200"
                  >
                    Motivo del rifiuto ({rejectTarget.length === 1 ? 'obbligatorio' : `${rejectTarget.length} proposte`})
                  </label>
                  <input
                    id="ml-reject-reason"
                    type="text"
                    value={rejectReason}
                    onChange={(event) => setRejectReason(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') void confirmReject();
                      if (event.key === 'Escape') cancelReject();
                    }}
                    autoFocus
                    maxLength={500}
                    placeholder="Scrivi il motivo del rifiuto"
                    className="w-full px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-xs text-white placeholder:text-slate-500 focus:outline-none focus:border-rose-600"
                  />
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => void confirmReject()}
                      disabled={isApprovalBusy || rejectReason.trim().length === 0}
                      className="px-3 py-1.5 rounded-lg bg-rose-800 hover:bg-rose-700 text-white text-xs font-bold cursor-pointer disabled:opacity-50"
                    >
                      Conferma rifiuto
                    </button>
                    <button
                      type="button"
                      onClick={cancelReject}
                      disabled={isApprovalBusy}
                      className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-bold cursor-pointer disabled:opacity-50"
                    >
                      Annulla
                    </button>
                  </div>
                </div>
              )}

              {approvalFeedback && (
                <div className="p-3 rounded-xl bg-slate-950 border border-emerald-800/60 text-[11px] text-emerald-200 font-mono">
                  {approvalFeedback}
                </div>
              )}

              {approvalError && (
                <div className="p-3 rounded-xl bg-slate-950 border border-rose-800/60 text-[11px] text-rose-300 font-mono">
                  Errore: {approvalError}
                </div>
              )}

              {isLoadingApproval && approvalItems.length === 0 ? (
                <div className="p-8 text-center text-slate-400">
                  <RefreshCw className="w-8 h-8 mx-auto mb-2 text-slate-500 animate-spin" />
                  <p className="text-xs">Caricamento coda ML...</p>
                </div>
              ) : approvalItems.length === 0 ? (
                <div className="p-8 text-center text-slate-400">
                  <CheckCircle2 className="w-8 h-8 mx-auto mb-2 text-emerald-600" />
                  <p className="text-xs">Nessuna proposta in attesa. La pipeline notturna crea la coda.</p>
                </div>
              ) : (
                <div className="space-y-2">
                  {approvalItems.map((item) => (
                    <div
                      key={item.id}
                      className="p-3 rounded-xl bg-slate-900/70 border border-slate-800 space-y-2"
                    >
                      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                        <div className="flex items-center gap-2 flex-wrap">
                          <input
                            type="checkbox"
                            checked={approvalSelected.includes(item.id)}
                            onChange={() => toggleApprovalSelected(item.id)}
                            className="w-3.5 h-3.5 accent-emerald-500 cursor-pointer"
                            aria-label={`Seleziona proposta ${item.parameterKey}`}
                          />
                          <span className="px-2 py-0.5 rounded bg-purple-950 text-purple-300 font-bold border border-purple-800 text-[10px] font-mono">
                            {item.parameterKey}
                          </span>
                          <span className="text-[11px] text-slate-300 font-mono">
                            {String(item.currentValue)} &rarr; {String(item.proposedValue)}
                          </span>
                          <span className="px-1.5 py-0.5 rounded bg-slate-800 text-slate-300 border border-slate-700 text-[10px] font-bold">
                            {item.category}
                          </span>
                          {item.gate && (
                            <span className="px-1.5 py-0.5 rounded bg-amber-950 text-amber-300 border border-amber-800 text-[10px] font-mono">
                              {item.gate}
                            </span>
                          )}
                          {item.predicate && (
                            <span className="px-1.5 py-0.5 rounded bg-blue-950 text-blue-300 border border-blue-800 text-[10px] font-mono">
                              {item.predicate}
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-1.5 text-[11px] text-slate-400">
                          <Clock className="w-3 h-3" />
                          <span className="font-mono">
                            scade {new Date(item.expiresAt).toLocaleString('it-IT')}
                          </span>
                        </div>
                      </div>

                      <div className="text-[11px] text-slate-300 font-sans">{item.reason}</div>

                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-[10px] text-slate-500 font-mono">
                          confidenza {(item.confidence * 100).toFixed(0)}% · origine {item.source}
                        </span>
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => handleApproveOne(item.id)}
                            disabled={isApprovalBusy}
                            className="px-3 py-1.5 rounded-lg bg-emerald-700 hover:bg-emerald-600 text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                          >
                            <CheckCircle2 className="w-3.5 h-3.5" />
                            Approva
                          </button>
                          <button
                            type="button"
                            onClick={() => startReject([item.id])}
                            disabled={isApprovalBusy}
                            className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-rose-800 text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                          >
                            <X className="w-3.5 h-3.5" />
                            Rifiuta
                          </button>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              <div className="space-y-2">
                <h4 className="text-[11px] font-bold text-slate-300 uppercase tracking-wider">
                  Storico decisioni ({approvalHistory.length})
                </h4>
                {approvalHistory.length === 0 ? (
                  <p className="text-[11px] text-slate-500">Nessuna decisione registrata.</p>
                ) : (
                  <div className="overflow-x-auto rounded-lg border border-slate-800">
                    <table className="w-full text-[11px] font-mono">
                      <thead className="bg-slate-900 text-slate-400">
                        <tr>
                          <th className="text-left px-2 py-1.5">Quando</th>
                          <th className="text-left px-2 py-1.5">Chi</th>
                          <th className="text-left px-2 py-1.5">Azione</th>
                          <th className="text-left px-2 py-1.5">Parametro</th>
                          <th className="text-left px-2 py-1.5">Da &rarr; A</th>
                          <th className="text-left px-2 py-1.5">Conf.</th>
                          <th className="text-left px-2 py-1.5">V</th>
                        </tr>
                      </thead>
                      <tbody className="text-slate-300">
                        {[...approvalHistory].reverse().slice(0, 50).map((entry) => (
                          <tr key={entry.id} className="border-t border-slate-800/70">
                            <td className="px-2 py-1.5 whitespace-nowrap">
                              {new Date(entry.at).toLocaleString('it-IT')}
                            </td>
                            <td className="px-2 py-1.5">{entry.actor}</td>
                            <td className="px-2 py-1.5">{entry.action}</td>
                            <td className="px-2 py-1.5">{entry.parameterKey}</td>
                            <td className="px-2 py-1.5 whitespace-nowrap">
                              {String(entry.fromValue)} &rarr; {String(entry.toValue)}
                            </td>
                            <td className="px-2 py-1.5">{(entry.confidence * 100).toFixed(0)}%</td>
                            <td className="px-2 py-1.5">{entry.version ?? '-'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </div>
          )}

        </div>

        {/* Footer */}
        <div className="shrink-0 flex flex-col sm:flex-row items-center justify-between gap-3 px-3 sm:px-6 py-3 sm:py-4 border-t border-slate-800 bg-slate-950 text-xs">
          <div className="flex items-center gap-2 text-slate-400 text-center sm:text-left">
            <HelpCircle className="w-4 h-4 text-slate-500 shrink-0" />
            <span className="text-[11px]">
              L'autoanalisi registra regole dai trade chiusi. Una regola non cambia soglie né filtri finché il validatore deterministico non la conferma su esiti reali; fino ad allora resta un'ipotesi dichiarata.
            </span>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="w-full sm:w-auto justify-center px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-white font-bold cursor-pointer transition-colors"
          >
            Chiudi
          </button>
        </div>

      </div>
    </div>
  );
};
