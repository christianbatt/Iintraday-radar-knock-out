import React, { useState } from 'react';
import {
  ExecutionSetup,
  KnockOutCalculatorInput,
  KnockOutSafetyCheck,
  ScoredCandidate,
  MarketFreezeState,
} from '../types/radar';
import {
  assessCostEfficiency,
  calculateKnockOutSafety,
  computeKoPresetFromLeverage,
  createDefaultSafetyCheck,
  DEFAULT_MAX_RISK_PERCENT,
  TRADE_REPUBLIC_KO_LEVERAGE_GRID,
} from '../utils/calculator';
import { TRADING_PARAMS } from '../config/tradingParams';
import { ImpliedVolatilityGauge } from './ImpliedVolatilityGauge';
import { IndicatorBadges, ScoreBreakdownPanel } from './IndicatorsPanel';
import { tradingAudio } from '../utils/audioAlert';
import {
  ShieldAlert,
  ShieldCheck,
  ArrowUpRight,
  ArrowDownRight,
  Clock,
  Ban,
  Activity,
  Target,
  Sparkles,
  ExternalLink,
  Sliders,
  CheckCircle2,
  AlertTriangle,
  Globe,
  TrendingUp,
  Scale,
  Layers,
  Lock,
  Unlock,
  ChevronDown,
  ChevronUp,
  Info,
  Volume2,
  VolumeX,
  Copy,
  Check,
  Compass,
  Calendar,
} from 'lucide-react';

export function getHeroMinScore(market: 'EU' | 'US'): number {
  return market === 'EU' ? TRADING_PARAMS.MIN_SCORE_EU : TRADING_PARAMS.MIN_SCORE_US;
}

interface SingleMarketHeroCardProps {
  market: 'EU' | 'US';
  marketLabel: string;
  flag: string;
  benchmarkLabel: string;
  setup: ExecutionSetup | null;
  candidate: ScoredCandidate | null;
  accountCapital: number;
  onUpdateAccountCapital: (val: number) => void;
  onSaveToJournal: (tradeData: any) => void;
  onViewCatalyst: (candidate: ScoredCandidate) => void;
  isPaperMode: boolean;
  circuitBreakerActive: boolean;
  isPreferredSession?: boolean;
  freezeState?: MarketFreezeState;
  onToggleFreeze?: () => void;
  /** ADDITIVO (v7, Parte 5.1): motivo reale se il commento AI non è disponibile. */
  catalystError?: string | null;
}

export const SingleMarketHeroCard: React.FC<SingleMarketHeroCardProps> = ({
  market,
  marketLabel,
  flag,
  benchmarkLabel,
  setup,
  candidate,
  accountCapital,
  onUpdateAccountCapital,
  onSaveToJournal,
  onViewCatalyst,
  isPaperMode,
  circuitBreakerActive,
  isPreferredSession,
  freezeState,
  onToggleFreeze,
  catalystError,
}) => {
  const isNoTrade = !setup || setup.decision === 'NESSUN_TRADE';
  const quote = setup?.candidate || candidate?.quote;

  const trigger = setup?.triggerLevel ?? quote?.preMarketPrice ?? quote?.currentPrice ?? 0;
  const stop = setup?.stopLossLevel ?? 0;
  const dist = Math.abs(trigger - stop);
  const barrierFromSetup = setup?.barrierRecommended ?? setup?.suggestedKoBarrier ?? null;
  const t1R = setup?.riskRewardRatio ?? TRADING_PARAMS.T1_R;
  const t2R = setup?.target2Level != null && dist > 0
    ? +(Math.abs(setup.target2Level - trigger) / dist).toFixed(2)
    : TRADING_PARAMS.T2_R;

  const [barrierStrike, setBarrierStrike] = useState<number>(barrierFromSetup ?? 0);
  // Nessun fallback fisso a 10x: se il setup non ha una leva compatibile si parte
  // dalla leva minima della griglia del mercato (5x USA, 10x EU).
  const [leverage, setLeverage] = useState<number>(
    setup?.selectedLeverage ?? (market === 'US' ? TRADING_PARAMS.LEVE_US[0] : TRADING_PARAMS.LEVE[0])
  );
  // Prezzo del certificato: se l'utente non lo tocca si calcola dal setup
  // (barriera implicita della leva scelta, ratio, FX), non da un default fisso.
  // Il vecchio 2,5 EUR su un titolo da 300 EUR sbagliava la taglia di 10-25x.
  const [certPrice, setCertPrice] = useState<number>(0);
  const [certPriceManual, setCertPriceManual] = useState<boolean>(false);
  const [ratio, setRatio] = useState<number>(market === 'US' ? 0.1 : 1);
  const [fxRateEurUsd, setFxRateEurUsd] = useState<number>(
    market === 'US' && typeof quote?.fxRate === 'number' && quote.fxRate > 0 ? +quote.fxRate.toFixed(4) : 1.08
  );
  const [fxManualOverride, setFxManualOverride] = useState<boolean>(false);
  const [audioEnabled, setAudioEnabled] = useState<boolean>(tradingAudio.getEnabled());
  const [copiedTicket, setCopiedTicket] = useState<boolean>(false);
  const [target1MovedToBE, setTarget1MovedToBE] = useState<boolean>(false);
  const triggerAudioRef = React.useRef<{ playedBreakout?: string; playedT1?: string }>({});

  const [maxRiskPercent] = useState<number>(DEFAULT_MAX_RISK_PERCENT);
  const [spreadEur, setSpreadEur] = useState<number>(0.02);
  const [brokerFeeEur, setBrokerFeeEur] = useState<number>(1.0);
  const [tradeSaved, setTradeSaved] = useState<boolean>(false);
  const [tradeSavedLabel, setTradeSavedLabel] = useState<string>('Registrato a Giornale!');
  const [showLogMenu, setShowLogMenu] = useState<boolean>(false);
  const [showKoCalculator, setShowKoCalculator] = useState<boolean>(false);
  const [showScenarios, setShowScenarios] = useState<boolean>(false);
  const [showFrictionExplainer, setShowFrictionExplainer] = useState<boolean>(false);

  React.useEffect(() => {
    setBarrierStrike(barrierFromSetup ?? 0);
    if (setup?.selectedLeverage != null) setLeverage(setup.selectedLeverage);
  }, [barrierFromSetup, setup?.selectedLeverage, setup?.direction, setup?.triggerLevel]);

  // Prezzo teorico coerente con setup, leva, ratio e cambio: stessa formula del
  // calcolatore (`computeKoPresetFromLeverage`), cosi' UI e safety non divergono.
  // Un prezzo scritto a mano (`certPriceManual`) resta com'e'.
  React.useEffect(() => {
    if (certPriceManual) return;
    const preset = computeKoPresetFromLeverage(
      trigger,
      setup?.direction === 'SHORT' ? 'SHORT' : 'LONG',
      leverage,
      ratio,
      market === 'US',
      fxRateEurUsd
    );
    if (preset.theoreticalCertPriceEur > 0) setCertPrice(preset.theoreticalCertPriceEur);
  }, [certPriceManual, trigger, setup?.direction, leverage, ratio, market, fxRateEurUsd]);

  React.useEffect(() => {
    if (!fxManualOverride && market === 'US' && typeof quote?.fxRate === 'number' && quote.fxRate > 0) {
      setFxRateEurUsd(+quote.fxRate.toFixed(4));
    }
  }, [quote?.fxRate, market, fxManualOverride]);

  const koInput: KnockOutCalculatorInput = {
    barrierStrike,
    leverage,
    certificatePrice: certPrice,
    accountCapital,
    maxRiskPercent,
    spreadEur,
    brokerFeeEur,
    ratio,
    fxRateEurUsd,
  };

  const koSafety: KnockOutSafetyCheck = setup
    ? calculateKnockOutSafety(setup, koInput)
    : createDefaultSafetyCheck(accountCapital, maxRiskPercent);

  const currentRiskEur = Math.max(1, accountCapital * (maxRiskPercent / 100));
  const liveCostEfficiency = assessCostEfficiency({
    riskEur: currentRiskEur,
    target1Multiplier: t1R,
    brokerFeeEur: brokerFeeEur * 2,
  });

  const dynamicBreakeven = koSafety.breakeven || setup?.dynamicBreakeven;
  const stressReport = koSafety.stressReport;
  const isBlockedByStress = stressReport && stressReport.filterStatus === 'CRITICAL_BLOCKED';

  const handleLogTrade = (chosenOutcome: 'OPEN' | 'WIN' | 'LOSS' | 'BREAKEVEN' | 'EXPIRED' = 'OPEN') => {
    if ((chosenOutcome === 'OPEN' && circuitBreakerActive) || isBlockedByStress) {
      return;
    }
    if (!setup) return;

    const outcomeScenarioId = chosenOutcome === 'WIN'
      ? 't1'
      : chosenOutcome === 'LOSS'
      ? 'stop'
      : chosenOutcome === 'OPEN'
      ? null
      : 'be';
    const outcomeScenario = outcomeScenarioId
      ? koSafety.scenarios.find((scenario) => scenario.id === outcomeScenarioId)
      : undefined;
    const frictionEur = koSafety.breakeven.totalFrictionEur;
    const realizedPnl = chosenOutcome === 'OPEN'
      ? undefined
      : outcomeScenario?.netPnlEur ?? (
          chosenOutcome === 'WIN'
            ? koSafety.potentialGainT1Eur - frictionEur
            : chosenOutcome === 'LOSS'
            ? -koSafety.potentialLossEur - frictionEur
            : -frictionEur
        );

    onSaveToJournal({
      session: market,
      ticker: quote?.ticker,
      direction: setup.direction,
      strategy: setup.strategy,
      entryPrice: setup.triggerLevel,
      stopLoss: setup.stopLossLevel,
      target1: setup.target1Level,
      target2: setup.target2Level,
      barrierStrike,
      leverage,
      suggestedCertificates: koSafety.suggestedCertificates,
      maxRiskEur: koSafety.maxRiskEur,
      potentialLossEur: koSafety.potentialLossEur,
      potentialGainT1Eur: koSafety.potentialGainT1Eur,
      potentialGainT2Eur: koSafety.potentialGainT2Eur,
      frictionEur,
      pnlEur: realizedPnl,
      rMultiple: chosenOutcome === 'WIN' ? t1R : chosenOutcome === 'LOSS' ? -1 : 0,
      investedEur: koSafety.totalInvestedEur,
      isPaper: isNoTrade ? true : isPaperMode,
      outcome: chosenOutcome,
      entryMode: setup.entryMode,
      triggerLevel: setup.triggerLevel,
      entryLevel: setup.triggerLevel,
      stopLossLevel: setup.stopLossLevel,
      barrierRecommended: setup.barrierRecommended,
      selectedLeverage: setup.selectedLeverage,
      gateResults: setup.gateResults,
      // Fase 3.1: fotografia dei valori al momento dell'ingresso per il learning.
      score: candidate?.score?.total,
      rvol: quote?.rvol,
      adx: quote?.setupIndicators?.adx?.status === 'OK' ? quote.setupIndicators.adx.value : undefined,
      supertrendDir:
        quote?.setupIndicators?.supertrend?.status === 'OK'
          ? quote.setupIndicators.supertrend.direction
          : undefined,
      supertrendDist:
        quote?.setupIndicators?.supertrend?.status === 'OK' &&
        typeof quote.setupIndicators.supertrend.value === 'number' &&
        quote.setupIndicators.supertrend.value > 0 &&
        typeof setup.triggerLevel === 'number'
          ? +(((setup.triggerLevel - quote.setupIndicators.supertrend.value) / quote.setupIndicators.supertrend.value) * 100).toFixed(2)
          : undefined,
      vwapDist:
        quote?.vwapState &&
        typeof quote.vwapState.vwapLevel === 'number' &&
        quote.vwapState.vwapLevel > 0 &&
        typeof setup.triggerLevel === 'number'
          ? +(((setup.triggerLevel - quote.vwapState.vwapLevel) / quote.vwapState.vwapLevel) * 100).toFixed(2)
          : undefined,
      orbBreakout:
        quote && typeof quote.orbHigh === 'number' && typeof quote.orbLow === 'number' && typeof quote.currentPrice === 'number'
          ? quote.currentPrice >= quote.orbHigh
            ? 'HIGH'
            : quote.currentPrice <= quote.orbLow
            ? 'LOW'
            : 'INSIDE'
          : undefined,
      gapPercent: quote?.gapPercent,
      notes: isNoTrade
        ? `Setup NESSUN_TRADE (${setup.reasonNoTrade || 'Non conforme'}). Registrato a scopo didattico / osservazione.`
        : undefined,
    });

    const label =
      chosenOutcome === 'WIN'
        ? 'Registrato come WIN (+Target 1)!'
        : chosenOutcome === 'LOSS'
        ? 'Registrato come LOSS (-Stop Loss)!'
        : chosenOutcome === 'EXPIRED'
        ? 'Registrato come EXPIRED!'
        : chosenOutcome === 'BREAKEVEN'
        ? 'Registrato come Pareggio!'
        : 'Registrato a Giornale (In Corso)!';

    setTradeSavedLabel(label);
    setTradeSaved(true);
    setShowLogMenu(false);
    setTimeout(() => setTradeSaved(false), 4000);
  };

  const refPrice = quote?.preMarketPrice ?? quote?.currentPrice ?? 0;
  const gapVal = quote?.gapPercent ?? 0;
  const atrVal = quote?.atr14 ?? null;
  const atrPct = atrVal && refPrice > 0 ? ((atrVal / refPrice) * 100).toFixed(1) : null;

  const isEU = market === 'EU';
  const minScore = getHeroMinScore(market);
  const minRvol = isEU ? TRADING_PARAMS.MIN_RVOL_EU : TRADING_PARAMS.MIN_RVOL_US;
  const minGap = isEU ? 0.5 : 0.8;
  const currentScore = candidate?.score?.total;
  const currentRvol = quote?.rvol ?? null;
  const currentGap = Math.abs(quote?.gapPercent ?? 0);
  const isScorePass = currentScore != null ? currentScore >= minScore : false;
  const isRvolPass = currentRvol != null ? currentRvol >= minRvol : false;
  const isGapPass = currentGap >= minGap;

  const isTarget1Reached = Boolean(
    setup &&
    setup.decision === 'TRADE' &&
    setup.target1Level &&
    refPrice > 0 &&
    (setup.direction === 'LONG' ? refPrice >= setup.target1Level : refPrice <= setup.target1Level)
  );

  React.useEffect(() => {
    if (!setup || setup.decision !== 'TRADE' || !setup.triggerLevel || refPrice <= 0) return;
    const isBreakout =
      setup.direction === 'LONG' ? refPrice >= setup.triggerLevel : refPrice <= setup.triggerLevel;

    if (isBreakout && triggerAudioRef.current.playedBreakout !== quote?.ticker) {
      triggerAudioRef.current.playedBreakout = quote?.ticker;
      tradingAudio.playTriggerBreakoutAlert();
    }
    if (isTarget1Reached && triggerAudioRef.current.playedT1 !== quote?.ticker) {
      triggerAudioRef.current.playedT1 = quote?.ticker;
      tradingAudio.playTargetReachedAlert();
    }
  }, [refPrice, setup, quote?.ticker, isTarget1Reached]);

  const handleCopyTicket = () => {
    if (!setup || !quote) return;
    const ticketText = `📋 TICKET ORDINE TURBO KNOCK-OUT
Sottostante: ${quote.ticker} (${quote.name}) | Mercato: ${market}
Direzione: ${setup.direction}
Strategia: ${setup.strategy}
Trigger Ingresso: ${setup.triggerLevel?.toFixed(2)} ${quote.currency} (Breakout confermato + VWAP)
Stop Loss: ${setup.stopLossLevel?.toFixed(2)} ${quote.currency} (${setup.structuralLevels?.explanation || 'Stop protettivo'})
Barriera KO Suggerita: ${barrierStrike.toFixed(2)} ${quote.currency} (Leva ${leverage}x | Parità ${ratio})
Prezzo Certificato Stimato: ${(koSafety.theoreticalCertPriceEur || certPrice).toFixed(2)} €
N. Quote Consigliate (1% Rischio): ${koSafety.suggestedCertificates} quote (~${koSafety.totalInvestedEur.toFixed(2)} €)
Target 1 (${t1R}R): ${setup.target1Level?.toFixed(2)} ${quote.currency} (Monetizza 65-70% della posizione)
Target 2 (${t2R}R): ${setup.target2Level?.toFixed(2)} ${quote.currency} (Runner finale)
Breakeven Reale: ${dynamicBreakeven?.underlyingBreakevenPrice.toFixed(2)} ${quote.currency}
Regola Ferrea: Chiusura entro orario limite (${setup.cutoffTime}) - Nessun Turbo Overnight.`;

    navigator.clipboard.writeText(ticketText).then(() => {
      setCopiedTicket(true);
      setTimeout(() => setCopiedTicket(false), 2500);
    });
  };

  const handleToggleAudio = () => {
    const next = !audioEnabled;
    setAudioEnabled(next);
    tradingAudio.setEnabled(next);
    if (next) {
      tradingAudio.playTriggerBreakoutAlert();
    }
  };

  return (
    <div
      className={`relative flex flex-col justify-between rounded-2xl border transition-all duration-200 overflow-hidden shadow-2xl ${
        isNoTrade
          ? 'bg-slate-900/90 border-slate-800'
          : setup?.direction === 'LONG'
          ? 'bg-gradient-to-b from-slate-900 via-slate-900 to-emerald-950/20 border-emerald-500/50 shadow-emerald-950/20'
          : 'bg-gradient-to-b from-slate-900 via-slate-900 to-rose-950/20 border-rose-500/50 shadow-rose-950/20'
      }`}
    >
      {/* Top Header Badge */}
      <div className="px-5 py-4 border-b border-slate-800/80 bg-slate-950/70 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <span className="text-xl select-none">{flag}</span>
          <div>
            <div className="flex items-center gap-2">
              <span className="text-xs font-bold uppercase tracking-wider text-slate-100 font-mono">
                {marketLabel}
              </span>
              {isPreferredSession && (
                <span className="text-[10px] uppercase font-mono px-2 py-0.5 rounded bg-sky-500/20 text-sky-300 border border-sky-500/40 font-semibold animate-pulse">
                  Sessione Attiva
                </span>
              )}
            </div>
            <div className="text-[11px] text-slate-400 font-mono">
              Benchmark: {benchmarkLabel}
            </div>
          </div>
        </div>

        {/* Actions & Trade Decision Badge */}
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handleToggleAudio}
            className={`p-1.5 rounded-lg border transition-colors cursor-pointer ${
              audioEnabled
                ? 'bg-emerald-950/80 border-emerald-700/80 text-emerald-300'
                : 'bg-slate-800/80 border-slate-700 text-slate-500 hover:text-slate-300'
            }`}
            title={audioEnabled ? 'Audio Alert Attivo (Suono alla rottura del trigger e a T1)' : 'Audio Alert Disattivato'}
          >
            {audioEnabled ? <Volume2 className="w-3.5 h-3.5" /> : <VolumeX className="w-3.5 h-3.5" />}
          </button>

          {isNoTrade ? (
            <span
              className="px-2 py-1 rounded-lg border border-slate-800 bg-slate-900/60 text-slate-500 text-xs font-mono flex items-center gap-1 cursor-not-allowed select-none"
              title="Ticket d'ordine disabilitato: le condizioni operative minime non sono soddisfatte (Preservazione del Capitale)"
            >
              <Lock className="w-3.5 h-3.5 text-slate-500" />
              <span>Ticket Bloccato</span>
            </span>
          ) : (
            <button
              type="button"
              onClick={handleCopyTicket}
              className={`px-2 py-1 rounded-lg border text-xs font-mono font-semibold flex items-center gap-1 transition-colors cursor-pointer ${
                copiedTicket
                  ? 'bg-emerald-500 text-slate-950 border-emerald-400 font-bold'
                  : 'bg-slate-800 hover:bg-slate-700 text-slate-200 border-slate-700'
              }`}
              title="Copia negli appunti il ticket ordine formattato per il broker"
            >
              {copiedTicket ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
              <span>{copiedTicket ? 'Copiato!' : 'Ticket'}</span>
            </button>
          )}

          {isNoTrade ? (
            <div className="flex items-center gap-1.5 px-3 py-1 rounded-full bg-slate-800/80 border border-slate-700 text-slate-300 text-xs font-mono font-semibold">
              <Ban className="w-3.5 h-3.5 text-slate-400" />
              <span>NESSUN TRADE</span>
            </div>
          ) : (
            <div
              className={`flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-mono font-bold shadow-md ${
                setup?.direction === 'LONG'
                  ? 'bg-emerald-500 text-slate-950 border border-emerald-400'
                  : 'bg-rose-500 text-white border border-rose-400'
              }`}
            >
              {setup?.direction === 'LONG' ? (
                <ArrowUpRight className="w-4 h-4" />
              ) : (
                <ArrowDownRight className="w-4 h-4" />
              )}
              <span>TOP SETUP {setup?.direction}</span>
            </div>
          )}
        </div>
      </div>

      {/* Main Body */}
      <div className="p-5 flex-1 flex flex-col justify-between space-y-4">
        {/* Selection Freeze / Snapshot Bar */}
        <div
          className={`px-3 py-2 rounded-xl border text-xs font-mono flex items-center justify-between gap-2.5 transition-all ${
            freezeState?.isFrozen
              ? 'bg-sky-950/60 border-sky-500/60 text-sky-200 shadow-md shadow-sky-950/30'
              : 'bg-slate-950/60 border-slate-800 text-slate-300'
          }`}
        >
          <div className="flex items-center gap-2 min-w-0">
            {freezeState?.isFrozen ? (
              <>
                <span className="w-2 h-2 rounded-full bg-sky-400 shrink-0 shadow-[0_0_8px_rgba(56,189,248,0.9)] animate-pulse" />
                <div className="truncate">
                  <span className="font-bold text-sky-300">Candidato Congelato</span>
                  <span className="text-[11px] text-sky-300/80 ml-1.5 hidden sm:inline">
                    ({freezeState.frozenTimeFormatted || 'Snapshot ORB 15m'} • Scelta Stabile)
                  </span>
                </div>
              </>
            ) : (
              <>
                <span className="w-2 h-2 rounded-full bg-emerald-400 shrink-0 animate-ping" />
                <div className="truncate">
                  <span className="font-bold text-slate-200">Radar Dinamico Live</span>
                  <span className="text-[11px] text-slate-400 ml-1.5 hidden sm:inline">
                    (Aggiornamento continuo in tempo reale)
                  </span>
                </div>
              </>
            )}
          </div>

          {onToggleFreeze && (
            <button
              type="button"
              onClick={onToggleFreeze}
              className={`px-2.5 py-1 rounded-lg text-[11px] font-bold font-mono transition-all cursor-pointer shrink-0 flex items-center gap-1.5 ${
                freezeState?.isFrozen
                  ? 'bg-sky-500 hover:bg-sky-400 text-slate-950 shadow-md shadow-sky-950/50'
                  : 'bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700'
              }`}
              title={
                freezeState?.isFrozen
                  ? 'Sblocca per passare subito al miglior candidato calcolato in tempo reale'
                  : 'Congela questo candidato per non cambiare titolo durante la sessione'
              }
            >
              {freezeState?.isFrozen ? (
                <>
                  <Unlock className="w-3.5 h-3.5" />
                  <span>Scongela (Passa a Live)</span>
                </>
              ) : (
                <>
                  <Lock className="w-3.5 h-3.5 text-slate-400" />
                  <span>Congela Candidato</span>
                </>
              )}
            </button>
          )}
        </div>

        {/* Target 1 Reached Discipline Alert */}
        {isTarget1Reached && (
          <div className="bg-gradient-to-r from-emerald-950 via-emerald-900/60 to-slate-900 border-2 border-emerald-500/80 rounded-xl p-3 font-mono shadow-lg animate-pulse">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
              <div className="flex items-center gap-2">
                <Target className="w-5 h-5 text-emerald-400 shrink-0" />
                <div>
                  <div className="text-xs font-bold text-emerald-300 uppercase tracking-wide">
                    🎯 Target 1 Raggiunto (+{t1R}R su {setup?.target1Level} {quote?.currency})!
                  </div>
                  <div className="text-[11px] text-slate-200 mt-0.5">
                    Regola ferrea: Incassa il 65-70% del controvalore e sposta lo Stop a <strong>{dynamicBreakeven?.underlyingBreakevenPrice.toFixed(2)} {quote?.currency}</strong> (Breakeven Dinamico).
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  setTarget1MovedToBE(true);
                  handleLogTrade('WIN');
                }}
                disabled={target1MovedToBE}
                className="px-3 py-1.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-black text-xs shrink-0 cursor-pointer transition-colors shadow"
              >
                {target1MovedToBE ? 'Protetta a BE ✓' : 'Incassa 70% & Sposta a BE'}
              </button>
            </div>
          </div>
        )}

        {/* Macro Blackout Warning Window */}
        {setup?.macroBlackout?.isBlackoutActive && (
          <div className="bg-amber-950/60 border border-amber-600/80 rounded-xl p-2.5 flex items-center gap-2.5 text-xs font-mono text-amber-200">
            <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
            <div className="min-w-0">
              <strong className="block text-[11px] uppercase tracking-wide text-amber-300">{setup.macroBlackout.label}</strong>
              <span className="text-[11px] text-amber-200/90">{setup.macroBlackout.description}</span>
            </div>
          </div>
        )}

        {/* Overnight Close Countdown Warning */}
        {setup?.overnightWarning?.isCloseImminent && (
          <div className="bg-rose-950/60 border border-rose-600/80 rounded-xl p-2.5 flex items-center gap-2.5 text-xs font-mono text-rose-200">
            <Clock className="w-4 h-4 text-rose-400 shrink-0" />
            <div className="min-w-0">
              <strong className="block text-[11px] uppercase tracking-wide text-rose-300">{setup.overnightWarning.label}</strong>
              <span className="text-[11px] text-rose-200/90">{setup.overnightWarning.description}</span>
            </div>
          </div>
        )}

        {/* Real Earnings / Corporate Event Warning */}
        {setup?.earningsWarning && (
          <div
            data-testid="earnings-warning-banner"
            className={`rounded-xl p-2.5 border flex items-center gap-2.5 text-xs font-mono ${
              setup.earningsWarning.level === 'IMMINENT_0_2D'
                ? 'bg-rose-950/60 border-rose-600/80 text-rose-200'
                : 'bg-amber-950/45 border-amber-700/70 text-amber-200'
            }`}
          >
            <Calendar
              className={`w-4 h-4 shrink-0 ${
                setup.earningsWarning.level === 'IMMINENT_0_2D' ? 'text-rose-400' : 'text-amber-400'
              }`}
            />
            <div className="min-w-0">
              <strong
                className={`block text-[11px] uppercase tracking-wide ${
                  setup.earningsWarning.level === 'IMMINENT_0_2D' ? 'text-rose-300' : 'text-amber-300'
                }`}
              >
                {setup.earningsWarning.label}
              </strong>
              <span className="text-[11px] opacity-90">{setup.earningsWarning.description}</span>
            </div>
          </div>
        )}

        {/* Ticker & Live Price Row */}
        {quote?.ticker ? (
          <div>
            <div className="flex items-baseline justify-between gap-2">
              <div>
                <div className="flex items-center gap-2">
                  <span className="text-2xl font-black font-mono tracking-tight text-white">
                    {quote.ticker}
                  </span>
                  <span className="text-xs font-semibold px-2 py-0.5 rounded bg-slate-800 text-slate-300 font-mono">
                    {quote.currency}
                  </span>
                  {candidate && (
                    <span className="text-xs font-mono text-emerald-400 font-medium">
                      Score: {candidate.score.total}/100
                    </span>
                  )}
                </div>
                <div className="text-xs text-slate-400 truncate max-w-[260px]">
                  {quote.name}
                  {quote.nextEarningsDate && quote.daysToEarnings != null && quote.daysToEarnings >= 0 && quote.daysToEarnings <= 7 && (
                    <span className={quote.daysToEarnings <= 2 ? 'text-rose-400 ml-1.5 font-mono' : 'text-amber-400 ml-1.5 font-mono'}>
                      · Trimestrale {quote.daysToEarnings === 0 ? 'oggi' : `tra ${quote.daysToEarnings}g`} ({quote.nextEarningsDate})
                    </span>
                  )}
                </div>
              </div>

              {/* Price & Gap */}
              <div className="text-right font-mono">
                <div className="text-xl font-bold tabular-nums text-white">
                  {refPrice.toFixed(2)} {quote.currency}
                </div>
                <div
                  className={`text-xs font-semibold tabular-nums flex items-center justify-end gap-1 ${
                    gapVal >= 0 ? 'text-emerald-400' : 'text-rose-400'
                  }`}
                >
                  <span>Gap: {gapVal >= 0 ? '+' : ''}{gapVal.toFixed(2)}%</span>
                  {quote.rvol && (
                    <span className="text-slate-400 font-normal">
                      · RVOL {quote.rvol.toFixed(1)}x
                    </span>
                  )}
                  {quote.rvol20m != null && (
                    <span
                      className={`ml-1 px-1.5 py-0.2 rounded text-[10px] font-bold inline-flex items-center gap-0.5 ${
                        quote.rvol20m >= 1.5
                          ? 'bg-amber-950 text-amber-300 border border-amber-700/80 animate-pulse'
                          : quote.rvol20m >= 1.1
                          ? 'bg-sky-950 text-sky-300 border border-sky-800/60'
                          : 'bg-slate-900 text-slate-400 border border-slate-800'
                      }`}
                      title={`Volume Relativo ultimi 20 minuti: ${quote.rvol20m.toFixed(2)}x rispetto alla media mobile 20m`}
                    >
                      {quote.rvol20m >= 1.5 ? '🔥' : '⚡'} 20m: {quote.rvol20m.toFixed(1)}x
                    </span>
                  )}
                </div>
              </div>
            </div>
          </div>
        ) : (
          <div className="py-6 text-center text-slate-500 text-xs font-mono">
            Nessun candidato europeo o americano caricato nel paniere.
          </div>
        )}

        {/* Indicatori di setup e breakdown score: solo campi del payload del candidato */}
        {candidate && (
          <div className="space-y-2">
            <IndicatorBadges
              indicators={candidate.quote?.setupIndicators}
              vwapState={candidate.quote?.vwapState}
              veto={candidate.score.veto}
              warmupIncomplete={candidate.score.warmupIncomplete}
              direction={(candidate.quote?.gapPercent ?? 0) >= 0 ? 'LONG' : 'SHORT'}
            />
            <ScoreBreakdownPanel score={candidate.score} />
          </div>
        )}

        {/* If NO TRADE, show strict rationale & verification checklist */}
        {isNoTrade && (
          <div className="bg-amber-950/25 border border-amber-600/70 rounded-xl p-3.5 space-y-2.5 font-mono shadow-md">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-bold text-amber-400 uppercase tracking-wider">
                <ShieldAlert className="w-4 h-4 text-amber-400 shrink-0" />
                <span>Condizioni Operative Non Soddisfatte (Trade Sospeso)</span>
              </div>
              <span className="text-[10px] text-amber-300/90 bg-amber-950 px-2 py-0.5 rounded border border-amber-700/60 font-semibold">
                Filtro Rischio Attivo
              </span>
            </div>

            <p className="text-xs text-slate-300 leading-relaxed">
              {setup?.reasonNoTrade ||
                `I requisiti minimi di liquidità e allineamento per ${marketLabel} non sono soddisfatti. Preservazione del capitale: nessun ordine consentito.`}
            </p>

            {/* Checklist filtri di ammissione */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-1 border-t border-amber-900/40 text-[11px]">
              <div className="bg-slate-950/70 px-2.5 py-1.5 rounded-lg border border-slate-800 flex items-center justify-between">
                <span className="text-slate-400">Score Algoritmico:</span>
                <span className={`font-bold flex items-center gap-1 ${isScorePass ? 'text-emerald-400' : 'text-rose-400'}`}>
                  {currentScore != null ? `${currentScore}/100` : 'nd'} {isScorePass ? '✓' : '✗'}
                </span>
              </div>

              <div className="bg-slate-950/70 px-2.5 py-1.5 rounded-lg border border-slate-800 flex items-center justify-between">
                <span className="text-slate-400">Volume Relativo:</span>
                <span className={`font-bold flex items-center gap-1 ${isRvolPass ? 'text-emerald-400' : 'text-rose-400'}`}>
                  {currentRvol != null ? `${currentRvol.toFixed(2)}x` : 'nd'} (min {minRvol}x) {isRvolPass ? '✓' : '✗'}
                </span>
              </div>

              <div className="bg-slate-950/70 px-2.5 py-1.5 rounded-lg border border-slate-800 flex items-center justify-between">
                <span className="text-slate-400">Ampiezza Gap:</span>
                <span className={`font-bold flex items-center gap-1 ${isGapPass ? 'text-emerald-400' : 'text-rose-400'}`}>
                  {gapVal >= 0 ? '+' : ''}{gapVal.toFixed(2)}% (min ±{minGap}%) {isGapPass ? '✓' : '✗'}
                </span>
              </div>

              <div className="bg-slate-950/70 px-2.5 py-1.5 rounded-lg border border-slate-800 flex items-center justify-between">
                <span className="text-slate-400">Catalizzatore:</span>
                <span className={`font-bold ${setup?.catalystAnalysis?.decisione === 'NESSUN_TRADE' ? 'text-rose-400' : 'text-emerald-400'}`}>
                  {setup?.catalystAnalysis?.decisione === 'NESSUN_TRADE' ? 'Sfavorevole ✗' : 'Idoneo ✓'}
                </span>
              </div>
            </div>
          </div>
        )}

        {/* Technical Analysis & Execution/Monitoring Details */}
        {setup && (
          <div className="space-y-4">
          {/* ADDITIVO (v6, Parte 3): commento AI visibile senza click per ogni setup consigliato. */}
          {setup.catalystAnalysis ? (
            <div className="p-2.5 rounded-lg bg-slate-950/70 border border-slate-800 text-[11px] text-slate-300 font-sans space-y-1">
              <div>
                <span className="text-slate-400">Catalizzatore AI: </span>
                {setup.catalystAnalysis.catalizzatore}
              </div>
              {setup.catalystAnalysis.punti_a_favore?.length > 0 && (
                <div>
                  <span className="text-emerald-400">A favore: </span>
                  {setup.catalystAnalysis.punti_a_favore.join(' · ')}
                </div>
              )}
              {setup.catalystAnalysis.rischi?.length > 0 && (
                <div>
                  <span className="text-rose-400">Contro: </span>
                  {setup.catalystAnalysis.rischi.join(' · ')}
                </div>
              )}
              {setup.catalystAnalysis.condizioni_invalidazione?.length > 0 && (
                <div>
                  <span className="text-amber-400">Invalida se: </span>
                  {setup.catalystAnalysis.condizioni_invalidazione.join(' · ')}
                </div>
              )}
            </div>
          ) : catalystError ? (
            <div className="p-2.5 rounded-lg bg-amber-950/40 border border-amber-800/60 text-[11px] text-amber-300 font-sans">
              Commento AI non disponibile. Motivo: {catalystError}. Apri la card del catalizzatore per riprovare.
            </div>
          ) : null}
          {/* Strategy Title & ORB Phase */}
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-mono">
            <div className="flex items-center gap-2">
              <span className="text-slate-400">Strategia:</span>
              <span className={`font-semibold px-2 py-0.5 rounded border ${
                isNoTrade
                  ? 'text-amber-300 bg-amber-950/40 border-amber-800/50'
                  : 'text-emerald-300 bg-emerald-950/50 border-emerald-800/50'
              }`}>
                {setup?.strategy && setup.strategy !== 'Nessun setup' ? setup.strategy : 'In Monitoraggio Condizionato'}
              </span>
            </div>
              {setup.orbPhase && (
                <div
                  className={`px-2 py-0.5 rounded border text-[11px] font-semibold flex items-center gap-1.5 ${
                    setup.orbPhase.phase === 'ACTIVE_BREAKOUT'
                      ? 'bg-emerald-950/70 border-emerald-600/70 text-emerald-300'
                      : setup.orbPhase.phase === 'ORB_15M_FORMATION'
                      ? 'bg-amber-950/70 border-amber-600/70 text-amber-300 animate-pulse'
                      : 'bg-slate-900 border-slate-700 text-slate-300'
                  }`}
                  title={setup.orbPhase.description}
                >
                  <Clock className="w-3 h-3 shrink-0" />
                  <span>{setup.orbPhase.label}</span>
                </div>
              )}
            </div>

            {/* Macro Trend Alignment Bar if available */}
            {setup.macroTrendAlignment && (
              <div className="bg-slate-950/60 border border-slate-800/80 rounded-xl px-3 py-1.5 flex items-center justify-between text-[11px] font-mono">
                <div className="flex items-center gap-1.5 text-slate-400">
                  <TrendingUp className="w-3.5 h-3.5 text-sky-400 shrink-0" />
                  <span>Confluenza Trend Daily EMA(20):</span>
                </div>
                <span className={`font-semibold ${setup.macroTrendAlignment.isAligned ? 'text-sky-300' : 'text-amber-400'}`}>
                  {setup.macroTrendAlignment.label}
                </span>
              </div>
            )}

            {/* ADR Space & Initial Balance Badges */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-[11px] font-mono">
              {setup.adrInfo && (
                <div className="bg-slate-950/70 border border-slate-800 rounded-lg p-2 flex items-center justify-between">
                  <div className="flex items-center gap-1.5 text-slate-400">
                    <Activity className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                    <span>Spazio ADR:</span>
                  </div>
                  <span className={`font-semibold ${
                    setup.adrInfo.status === 'OPTIMAL'
                      ? 'text-emerald-400'
                      : setup.adrInfo.status === 'MODERATE'
                      ? 'text-amber-400'
                      : 'text-rose-400'
                  }`}>
                    {setup.adrInfo.remainingPct}% residuo ({setup.adrInfo.status === 'OPTIMAL' ? 'Ottimale' : setup.adrInfo.status === 'MODERATE' ? 'Moderato' : 'Esaurito'})
                  </span>
                </div>
              )}

              {setup.initialBalance && (
                <div className="bg-slate-950/70 border border-slate-800 rounded-lg p-2 flex items-center justify-between">
                  <div className="flex items-center gap-1.5 text-slate-400">
                    <Compass className="w-3.5 h-3.5 text-indigo-400 shrink-0" />
                    <span>Initial Balance:</span>
                  </div>
                  <span className={`font-semibold truncate max-w-[170px] ${
                    setup.initialBalance.status === 'TREND_EXPANSION'
                      ? 'text-emerald-300'
                      : setup.initialBalance.status === 'RANGE_ROTATION'
                      ? 'text-slate-300'
                      : 'text-amber-400'
                  }`} title={setup.initialBalance.label}>
                    {setup.initialBalance.status === 'TREND_EXPANSION'
                      ? 'Trend Day'
                      : setup.initialBalance.status === 'RANGE_ROTATION'
                      ? 'Rotazione'
                      : 'Formazione...'}
                  </span>
                </div>
              )}
            </div>

            {/* Execution Levels Header for NESSUN_TRADE */}
            {isNoTrade && setup?.triggerLevel && (
              <div className="text-[11px] font-mono text-slate-300 bg-slate-950/90 border border-amber-700/60 rounded-xl px-3 py-1.5 flex items-center justify-between">
                <div className="flex items-center gap-2 text-amber-300 font-semibold">
                  <Lock className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                  <span>LIVELLI TEORICI IN MONITORAGGIO</span>
                </div>
                <span className="text-[10px] text-slate-400">Non operativo: attesa RVOL ≥ {minRvol}x</span>
              </div>
            )}

            {/* Execution Levels Grid */}
            <div className={`grid grid-cols-2 sm:grid-cols-4 gap-2.5 text-center font-mono ${isNoTrade ? 'opacity-85' : ''}`}>
              {/* Trigger */}
              <div className="bg-slate-950/80 border border-slate-800 rounded-xl p-2.5">
                <div className="text-[10px] text-slate-400 uppercase font-semibold">
                  Trigger Ingresso
                </div>
                <div className="text-sm font-bold text-white tabular-nums mt-0.5">
                  {setup.triggerLevel?.toFixed(2)}
                </div>
                <div className="text-[10px] text-emerald-400">Breakout + VWAP</div>
              </div>

              {/* Stop Loss Tight / Structural */}
              <div className="bg-slate-950/80 border border-rose-950/40 rounded-xl p-2.5">
                <div className="text-[10px] text-rose-300 uppercase font-semibold">
                  {setup.structuralLevels?.stopType === 'STRUCTURAL_OPEN_LOW'
                    ? 'Stop Minimo Sessione'
                    : setup.structuralLevels?.stopType === 'STRUCTURAL_OPEN_HIGH'
                    ? 'Stop Massimo Sessione'
                    : setup.structuralLevels?.stopType === 'STRUCTURAL_VWAP'
                    ? 'Stop Strutturale VWAP'
                    : 'Stop Loss (0.5x ATR)'}
                </div>
                <div className="text-sm font-bold text-rose-400 tabular-nums mt-0.5">
                  {setup.stopLossLevel?.toFixed(2)}
                </div>
                <div
                  className="text-[10px] text-slate-400 truncate"
                  title={setup.structuralLevels?.explanation || 'Stop protettivo anti-caccia'}
                >
                  {setup.structuralLevels?.stopType && setup.structuralLevels.stopType.startsWith('STRUCTURAL')
                    ? 'Strutturale'
                    : 'Anti-Rumore'}
                </div>
              </div>

              {/* Target 1 */}
              <div className="bg-slate-950/80 border border-slate-800 rounded-xl p-2.5">
                <div className="text-[10px] text-slate-400 uppercase font-semibold">
                  Target 1 (R:R {t1R})
                </div>
                <div className="text-sm font-bold text-emerald-400 tabular-nums mt-0.5">
                  {setup.target1Level?.toFixed(2)}
                </div>
                <div className="text-[10px] text-slate-400">Primo Scale-Out</div>
              </div>

              {/* Target 2 */}
              <div className="bg-slate-950/80 border border-slate-800 rounded-xl p-2.5">
                <div className="text-[10px] text-slate-400 uppercase font-semibold">
                  Target 2 (R:R {t2R})
                </div>
                <div className="text-sm font-bold text-emerald-300 tabular-nums mt-0.5">
                  {setup.target2Level?.toFixed(2)}
                </div>
                <div className="text-[10px] text-slate-400">Runner Finale</div>
              </div>
            </div>

            {/* Dynamic Breakeven & Execution Friction Strip */}
            {dynamicBreakeven && !isNoTrade && (
              <div className="bg-slate-950/80 border border-slate-800/90 rounded-xl p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3 font-mono">
                <div className="flex items-center gap-2.5">
                  <div className="w-8 h-8 rounded-lg bg-indigo-500/15 border border-indigo-500/30 flex items-center justify-center text-indigo-400 shrink-0">
                    <Scale className="w-4 h-4" />
                  </div>
                  <div>
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-[11px] font-bold text-slate-200 uppercase tracking-wide">
                        Breakeven Dinamico (Post-Attrito)
                      </span>
                      <span
                        className={`text-[9px] px-1.5 py-0.5 rounded font-bold uppercase tracking-wider ${
                          dynamicBreakeven.frictionStatus === 'LOW'
                            ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
                            : dynamicBreakeven.frictionStatus === 'MODERATE'
                            ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
                            : 'bg-rose-500/20 text-rose-300 border border-rose-500/40'
                        }`}
                      >
                        {dynamicBreakeven.frictionStatus === 'LOW'
                          ? 'Attrito Basso'
                          : dynamicBreakeven.frictionStatus === 'MODERATE'
                          ? 'Attrito Medio'
                          : 'Attrito Critico'}
                      </span>
                      <button
                        type="button"
                        onClick={() => setShowFrictionExplainer(!showFrictionExplainer)}
                        className="text-slate-500 hover:text-slate-300 transition-colors cursor-pointer"
                        title="Spiegazione Attrito & Breakeven"
                      >
                        <Info className="w-3.5 h-3.5" />
                      </button>
                    </div>
                    <div className="text-xs text-slate-400 mt-0.5">
                      Pareggio sottostante reale: <strong className="text-indigo-300 font-bold">{dynamicBreakeven.underlyingBreakevenPrice.toFixed(2)} {quote?.currency}</strong>
                      <span className="text-slate-500 ml-1.5">
                        ({setup.direction === 'LONG' ? '+' : '-'}{dynamicBreakeven.pointsToBreakeven.toFixed(2)} pt / {dynamicBreakeven.percentToBreakeven.toFixed(2)}%)
                      </span>
                    </div>
                  </div>
                </div>

                <div className="flex items-center gap-4 text-xs shrink-0 self-end sm:self-center border-t sm:border-t-0 pt-2 sm:pt-0 border-slate-800/80 w-full sm:w-auto justify-between sm:justify-end">
                  <div>
                    <span className="text-[10px] text-slate-500 block">Costo Totale A/R</span>
                    <span className="font-bold text-slate-200 tabular-nums">{dynamicBreakeven.totalFrictionEur.toFixed(2)} €</span>
                  </div>
                  <div>
                    <span className="text-[10px] text-slate-500 block">Incidenza ATR(14)</span>
                    <span
                      className={`font-bold tabular-nums ${
                        dynamicBreakeven.frictionVsAtrPercent > 20 ? 'text-amber-400' : 'text-emerald-400'
                      }`}
                    >
                      {dynamicBreakeven.frictionVsAtrPercent}% ATR
                    </span>
                  </div>
                </div>
              </div>
            )}

            {/* Explainer Drawer for Dynamic Breakeven */}
            {showFrictionExplainer && dynamicBreakeven && (
              <div className="bg-indigo-950/20 border border-indigo-800/40 rounded-xl p-3 text-xs font-mono text-slate-300 space-y-1.5 animate-fadeIn">
                <div className="flex items-center justify-between text-indigo-300 font-bold text-[11px]">
                  <span>Come Funziona il Breakeven Dinamico sui Derivati Knock-Out</span>
                  <button
                    type="button"
                    onClick={() => setShowFrictionExplainer(false)}
                    className="text-slate-400 hover:text-white cursor-pointer text-sm"
                  >
                    ×
                  </button>
                </div>
                <p className="text-[11px] text-slate-400 leading-relaxed">
                  Nei certificati a leva (es. Trade Republic/Société Générale), il punto di pareggio reale non coincide con il prezzo d'ingresso del sottostante, ma incorpora:
                </p>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1 text-[11px]">
                  <div className="bg-slate-900/80 p-2 rounded border border-slate-800">
                    <span className="text-slate-400 block">1. Commissioni Broker A/R:</span>
                    <span className="text-white font-bold">{(dynamicBreakeven.brokerFeeEur * 2).toFixed(2)} €</span> (2 ordini: acquisto + vendita)
                  </div>
                  <div className="bg-slate-900/80 p-2 rounded border border-slate-800">
                    <span className="text-slate-400 block">2. Spread Bid/Ask Emittente:</span>
                    <span className="text-white font-bold">{(dynamicBreakeven.spreadEur * koSafety.suggestedCertificates).toFixed(2)} €</span> ({koSafety.suggestedCertificates} quote × {dynamicBreakeven.spreadEur} €)
                  </div>
                </div>
                <p className="text-[10px] text-indigo-300/80 pt-1">
                  Il sottostante deve raggiungere <strong>{dynamicBreakeven.underlyingBreakevenPrice.toFixed(2)} {quote?.currency}</strong> ({dynamicBreakeven.pointsToBreakeven.toFixed(2)} pt di movimento) solo per compensare {dynamicBreakeven.totalFrictionEur.toFixed(2)} € di attrito complessivo prima di iniziare ad accumulare utile netto.
                </p>
              </div>
            )}

            {/* Implied Volatility (IV) Gauge vs 30-Day Average */}
            <ImpliedVolatilityGauge quote={quote} />

            {/* Synthetic Level-2 Order Flow & CVD Delta Strip */}
            {quote?.orderFlow && (
              <div className="bg-slate-950/90 border border-slate-800/90 rounded-xl p-3 font-mono space-y-2.5">
                <div className="flex items-center justify-between gap-2 flex-wrap text-xs">
                  <div className="flex items-center gap-2">
                    <div className="w-2 h-2 rounded-full bg-cyan-400 animate-pulse" />
                    <span className="font-bold text-slate-200 uppercase tracking-wider text-[11px] flex items-center gap-1.5">
                      <Layers className="w-3.5 h-3.5 text-cyan-400" />
                      Order Flow & Delta L2 (30m Intraday)
                    </span>
                  </div>
                  <div className="flex items-center gap-2 text-[10px]">
                    {quote.orderFlow.cvdTrend === 'ABSORPTION_TRAP' ? (
                      <span className="px-2 py-0.5 rounded bg-rose-950/80 border border-rose-500/80 text-rose-300 font-bold flex items-center gap-1 animate-pulse">
                        <AlertTriangle className="w-3 h-3 text-rose-400" />
                        TRAPPOLA ASSORBIMENTO (Divergenza Delta)
                      </span>
                    ) : quote.orderFlow.flowQuality === 'INSTITUTIONAL_BUYING' ? (
                      <span className="px-2 py-0.5 rounded bg-emerald-950/80 border border-emerald-500/80 text-emerald-300 font-bold flex items-center gap-1">
                        <TrendingUp className="w-3 h-3 text-emerald-400" />
                        PRESSIONE BUYER (+{quote.orderFlow.netDeltaPercent}%)
                      </span>
                    ) : quote.orderFlow.flowQuality === 'INSTITUTIONAL_SELLING' ? (
                      <span className="px-2 py-0.5 rounded bg-rose-950/80 border border-rose-500/80 text-rose-300 font-bold flex items-center gap-1">
                        <TrendingUp className="w-3 h-3 text-rose-400 rotate-180" />
                        PRESSIONE SELLER ({quote.orderFlow.netDeltaPercent}%)
                      </span>
                    ) : (
                      <span className="px-2 py-0.5 rounded bg-slate-900 border border-slate-700 text-slate-400">
                        FLUSSO BILANCIATO
                      </span>
                    )}
                  </div>
                </div>

                {/* Bi-color Buyer vs Seller Volume Ratio Bar */}
                <div className="space-y-1">
                  <div className="flex items-center justify-between text-[10px]">
                    <span className="text-emerald-400 font-bold flex items-center gap-1">
                      <span>Ask (Buyer Aggressivi):</span>
                      <span>{quote.orderFlow.buyerVolumePercent}%</span>
                    </span>
                    <span className="text-slate-400 text-[9px]">
                      Delta Netto: <strong className={quote.orderFlow.netDeltaPercent >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
                        {quote.orderFlow.netDeltaPercent >= 0 ? '+' : ''}{quote.orderFlow.netDeltaPercent}%
                      </strong>
                    </span>
                    <span className="text-rose-400 font-bold flex items-center gap-1">
                      <span>{quote.orderFlow.sellerVolumePercent}%</span>
                      <span>: Bid (Seller Aggressivi)</span>
                    </span>
                  </div>
                  <div className="h-2 w-full bg-slate-900 rounded-full overflow-hidden flex">
                    <div
                      className="bg-emerald-500 transition-all duration-300"
                      style={{ width: `${quote.orderFlow.buyerVolumePercent}%` }}
                    />
                    <div
                      className="bg-rose-500 transition-all duration-300"
                      style={{ width: `${quote.orderFlow.sellerVolumePercent}%` }}
                    />
                  </div>
                </div>

                {/* Secondary row: Micro Volume Profile VPOC & CVD Trend Confirmation */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1 text-[11px] border-t border-slate-800/80">
                  <div className="flex items-center justify-between bg-slate-900/60 px-2.5 py-1.5 rounded-lg border border-slate-800">
                    <span className="text-slate-400">VPOC Micro-Profilo (30m):</span>
                    <div className="flex items-center gap-1.5 font-bold">
                      <span className="text-white">{quote.orderFlow.vpocPrice ? `${quote.orderFlow.vpocPrice.toFixed(2)} ${quote.currency}` : 'N/D'}</span>
                      {quote.orderFlow.isPriceAboveVpoc != null && (
                        <span className={`text-[9px] px-1.5 py-0.2 rounded font-semibold ${quote.orderFlow.isPriceAboveVpoc ? 'bg-emerald-950 text-emerald-300 border border-emerald-800' : 'bg-rose-950 text-rose-300 border border-rose-800'}`}>
                          {quote.orderFlow.isPriceAboveVpoc ? 'Prezzo > VPOC ✓' : 'Prezzo < VPOC ✗'}
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center justify-between bg-slate-900/60 px-2.5 py-1.5 rounded-lg border border-slate-800">
                    <span className="text-slate-400">Pendenza CVD (Delta):</span>
                    <span className={`font-bold flex items-center gap-1 ${
                      quote.orderFlow.cvdTrend === 'EXPANDING_UP'
                        ? 'text-emerald-400'
                        : quote.orderFlow.cvdTrend === 'EXPANDING_DOWN'
                        ? 'text-rose-400'
                        : quote.orderFlow.cvdTrend === 'ABSORPTION_TRAP'
                        ? 'text-rose-400 animate-pulse'
                        : 'text-slate-300'
                    }`}>
                      {quote.orderFlow.cvdTrend === 'EXPANDING_UP' && '↗ Espansione Rialzista'}
                      {quote.orderFlow.cvdTrend === 'EXPANDING_DOWN' && '↘ Espansione Ribassista'}
                      {quote.orderFlow.cvdTrend === 'ABSORPTION_TRAP' && '⚠️ Divergenza/Trappola'}
                      {quote.orderFlow.cvdTrend === 'NEUTRAL' && '→ Neutro/Laterale'}
                    </span>
                  </div>
                </div>

                <div className="text-[10px] text-slate-400/90 leading-relaxed italic bg-slate-900/40 px-2 py-1 rounded border border-slate-800/50">
                  {quote.orderFlow.summary}
                </div>
              </div>
            )}

            {/* ATR Volatility, RSI & Recommended Trade Republic KO Barrier (Dedicated 3-column grid with zero overlap) */}
            <div className="bg-slate-950/90 border border-slate-800 rounded-xl p-2.5 grid grid-cols-1 sm:grid-cols-3 gap-2 text-xs font-mono">
              <div className="flex items-center gap-2 min-w-0">
                <Activity className="w-4 h-4 text-amber-400 shrink-0" />
                <div className="min-w-0">
                  <span className="text-[10px] text-slate-400 uppercase block truncate">ATR(14) Volatilità</span>
                  <div className="font-bold text-amber-300 truncate">
                    {atrVal?.toFixed(2)} {quote?.currency} {atrPct && `(${atrPct}%)`}
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-2 min-w-0 sm:border-x sm:border-slate-800 sm:px-2">
                <div className="min-w-0 w-full">
                  <div className="flex items-center justify-between gap-1">
                    <span className="text-[10px] text-slate-400 uppercase block truncate">RSI Momentum</span>
                    <span className="text-[9px] px-1 py-0.2 rounded bg-indigo-950/80 text-indigo-300 font-semibold border border-indigo-800/60">5m Intraday + 1D</span>
                  </div>
                  <div className="flex items-center gap-1.5 flex-wrap mt-0.5">
                    {/* Primary 5m Intraday RSI */}
                    {quote?.rsi5m != null ? (
                      <span
                        className={`font-bold px-1.5 py-0.5 rounded text-[10px] inline-flex items-center gap-1 truncate ${
                          (setup.direction === 'LONG' && quote.rsi5m > 72) || (setup.direction === 'SHORT' && quote.rsi5m < 28)
                            ? 'bg-rose-950 text-rose-300 border border-rose-800'
                            : (setup.direction === 'LONG' && quote.rsi5m >= 46 && quote.rsi5m <= 66) || (setup.direction === 'SHORT' && quote.rsi5m >= 34 && quote.rsi5m <= 54)
                            ? 'bg-emerald-950 text-emerald-300 border border-emerald-800 ring-1 ring-emerald-500/40'
                            : 'bg-indigo-950 text-indigo-300 border border-indigo-800'
                        }`}
                        title="RSI a 5 Minuti: orizzonte temporale ottimale per il timing dei certificati Turbo Knock-Out intraday"
                      >
                        <span className="text-[9px] text-slate-400 font-normal">5m:</span>
                        <span>{quote.rsi5m}</span>
                        <span className="text-[9px] font-normal opacity-90">
                          {setup.direction === 'LONG' && quote.rsi5m > 72
                            ? '(Ipercomprato KO)'
                            : setup.direction === 'LONG' && quote.rsi5m >= 46 && quote.rsi5m <= 66
                            ? '(Ottimale Long)'
                            : setup.direction === 'SHORT' && quote.rsi5m < 28
                            ? '(Ipervenduto KO)'
                            : setup.direction === 'SHORT' && quote.rsi5m >= 34 && quote.rsi5m <= 54
                            ? '(Ottimale Short)'
                            : '(Sano)'}
                        </span>
                      </span>
                    ) : quote?.rsi14 != null ? (
                      <span
                        className={`font-bold px-1.5 py-0.5 rounded text-[10px] inline-flex items-center gap-1 truncate ${
                          quote.rsi14 >= 70
                            ? 'bg-rose-950 text-rose-300 border border-rose-800'
                            : quote.rsi14 <= 30
                            ? 'bg-indigo-950 text-indigo-300 border border-indigo-800'
                            : 'bg-emerald-950 text-emerald-300 border border-emerald-800'
                        }`}
                      >
                        <span className="text-[9px] text-slate-400 font-normal">1D:</span>
                        <span>{quote.rsi14}</span>
                      </span>
                    ) : (
                      <span className="text-slate-500 text-[11px]">nd</span>
                    )}

                    {/* Secondary 1D Daily RSI */}
                    {quote?.rsi5m != null && quote?.rsi14 != null && (
                      <span
                        className="text-[9px] text-slate-400 font-mono px-1 py-0.2 rounded bg-slate-900 border border-slate-800 truncate"
                        title="RSI 14 Giornaliero: trend macro di fondo"
                      >
                        1D: {quote.rsi14}
                      </span>
                    )}
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-2 min-w-0">
                <ShieldCheck className="w-4 h-4 text-sky-400 shrink-0" />
                <div className="min-w-0">
                  <span className="text-[10px] text-slate-400 uppercase block truncate">Barriera KO Sicura</span>
                  <div className="font-bold text-sky-300 truncate">
                    {setup.suggestedKoBarrier != null ? `${setup.suggestedKoBarrier.toFixed(2)} ${quote?.currency}` : 'N/D'}
                  </div>
                </div>
              </div>
            </div>

            {/* Quick Invalidation Rule */}
            <div className="bg-slate-950/60 border border-slate-800/80 rounded-xl p-2.5 text-[11px] font-mono text-slate-300 flex items-center justify-between gap-2">
              <span className="text-slate-400">Invalidazione:</span>
              <span className="text-rose-300 truncate max-w-[280px]">
                {setup.invalidationConditions[0]}
              </span>
            </div>

            {/* Trade Republic Cost Efficiency & Sizing Guard */}
            <div
              className={`rounded-xl p-2.5 text-[11px] font-mono border space-y-1 ${
                liveCostEfficiency.status === 'EROSIVE'
                  ? 'bg-rose-950/30 border-rose-800/60 text-rose-200'
                  : liveCostEfficiency.status === 'HEAVY'
                  ? 'bg-amber-950/30 border-amber-800/60 text-amber-200'
                  : 'bg-emerald-950/20 border-emerald-800/40 text-emerald-200'
              }`}
              data-testid="hero-cost-efficiency"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold">{liveCostEfficiency.label}</span>
                <span className="text-[10px] opacity-85 shrink-0">
                  Rischio 1R: €{liveCostEfficiency.riskEur.toFixed(0)} · T1 netto ~{liveCostEfficiency.netTarget1R.toFixed(2)}R
                </span>
              </div>
              {liveCostEfficiency.status !== 'OPTIMAL' && (
                <div className="text-[10px] font-sans opacity-90">{liveCostEfficiency.tip}</div>
              )}
            </div>

            {/* Trade Republic Knock-Out Risk Calculator Toggle */}
            <div className="pt-2">
              <button
                type="button"
                onClick={() => setShowKoCalculator(!showKoCalculator)}
                className="w-full py-2 px-3 rounded-xl bg-slate-950 border border-slate-800 hover:border-slate-700 text-xs font-mono text-slate-300 flex items-center justify-between transition-colors cursor-pointer"
              >
                <div className="flex items-center gap-2">
                  <Sliders className="w-3.5 h-3.5 text-sky-400" />
                  <span>Calcolatore Rischio & Breakeven Derivato (1% Capitale)</span>
                </div>
                <span className="text-sky-400 text-[11px] font-semibold">
                  {showKoCalculator ? 'Nascondi ▲' : 'Configura & Quote ▼'}
                </span>
              </button>

              {showKoCalculator && (
                <div className="mt-3 p-4 rounded-xl bg-slate-950 border border-slate-800 space-y-3 font-mono text-xs" data-testid="ko-simulator-panel">
                  {/* Griglia rapida leve KO Trade Republic */}
                  <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-slate-800/80">
                    <span className="text-[10px] uppercase tracking-wider text-slate-400">
                      Griglia Leva KO (Barriera &amp; Prezzo Teorico)
                    </span>
                    <div className="flex flex-wrap items-center gap-1">
                      {TRADE_REPUBLIC_KO_LEVERAGE_GRID.map((levPreset) => {
                        const presetDir = setup?.direction === 'SHORT' ? 'SHORT' : 'LONG';
                        const preset = computeKoPresetFromLeverage(
                          trigger,
                          presetDir,
                          levPreset,
                          ratio,
                          market === 'US',
                          fxRateEurUsd
                        );
                        const presetBarrierDist = trigger > 0 && preset.barrierStrike > 0 ? Math.abs(trigger - preset.barrierStrike) : 0;
                        const presetStopDist = trigger > 0 && stop > 0 ? Math.abs(trigger - stop) : 0;
                        const presetRatioOk = presetStopDist > 0 ? presetBarrierDist / presetStopDist >= 2.0 : true;
                        const isActivePreset = leverage === levPreset;
                        return (
                          <button
                            key={levPreset}
                            type="button"
                            onClick={() => {
                              setLeverage(levPreset);
                              if (preset.barrierStrike > 0) setBarrierStrike(preset.barrierStrike);
                              if (preset.theoreticalCertPriceEur > 0) setCertPrice(preset.theoreticalCertPriceEur);
                            }}
                            title={`Imposta leva ${levPreset}x (barriera ${preset.barrierStrike || 'n/d'}, stima ${preset.theoreticalCertPriceEur.toFixed(2)} €)`}
                            className={`px-2 py-1 rounded text-[11px] font-bold transition-colors cursor-pointer border ${
                              isActivePreset
                                ? 'bg-sky-600 border-sky-400 text-white'
                                : presetRatioOk
                                ? 'bg-slate-900 border-slate-700 text-slate-200 hover:border-sky-500'
                                : 'bg-slate-950 border-rose-900/60 text-rose-400/80 hover:border-rose-700'
                            }`}
                          >
                            {levPreset}x
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {/* Parameter Inputs Grid */}
                  <div className={`grid grid-cols-2 ${market === 'US' ? 'sm:grid-cols-7' : 'sm:grid-cols-6'} gap-2.5`}>
                    <div>
                      <label className="text-[10px] text-slate-400 block mb-1">
                        Strike Barriera KO
                      </label>
                      <input
                        type="number"
                        step="0.01"
                        value={barrierStrike || ''}
                        onChange={(e) => setBarrierStrike(parseFloat(e.target.value) || 0)}
                        className="w-full bg-slate-900 border border-slate-700 rounded-lg px-2 py-1.5 text-xs text-white"
                      />
                    </div>
                    <div>
                      <label className="text-[10px] text-slate-400 block mb-1">
                        Leva KO
                      </label>
                      <select
                        value={leverage}
                        onChange={(e) => setLeverage(parseInt(e.target.value, 10))}
                        className="w-full bg-slate-900 border border-slate-700 rounded-lg px-2 py-1.5 text-xs text-white"
                      >
                        <option value={5}>5x (Bassa)</option>
                        <option value={7}>7x</option>
                        <option value={8}>8x</option>
                        <option value={10}>10x (Standard)</option>
                        <option value={15}>15x (Dinamica)</option>
                        <option value={20}>20x (Alta)</option>
                        <option value={25}>25x (Max)</option>
                      </select>
                    </div>
                    <div>
                      <label className="text-[10px] text-slate-400 block mb-1">
                        Parità / Ratio
                      </label>
                      <select
                        value={ratio}
                        onChange={(e) => setRatio(parseFloat(e.target.value) || 1)}
                        className="w-full bg-slate-900 border border-slate-700 rounded-lg px-2 py-1.5 text-xs text-white"
                      >
                        <option value={1}>1:1 (EU)</option>
                        <option value={0.1}>10:1 (0.1 USA)</option>
                        <option value={0.01}>100:1 (0.01)</option>
                      </select>
                    </div>
                    {market === 'US' && (
                      <div>
                        <label className="text-[10px] text-slate-400 block mb-1">
                          EUR/USD {quote?.fxRate ? 'Live' : ''}
                        </label>
                        <input
                          type="number"
                          step="0.0001"
                          min="0.5"
                          value={fxRateEurUsd}
                          onChange={(e) => {
                            const nextFx = parseFloat(e.target.value);
                            if (Number.isFinite(nextFx) && nextFx > 0) {
                              setFxManualOverride(true);
                              setFxRateEurUsd(nextFx);
                            }
                          }}
                          className="w-full bg-slate-900 border border-slate-700 rounded-lg px-2 py-1.5 text-xs text-white tabular-nums"
                        />
                      </div>
                    )}
                    <div>
                      <label className="text-[10px] text-slate-400 block mb-1">
                        Prezzo Cert. (€)
                      </label>
                      <input
                        type="number"
                        step="0.1"
                        value={certPrice || ''}
                        onChange={(e) => {
                          setCertPriceManual(true);
                          setCertPrice(parseFloat(e.target.value) || 1);
                        }}
                        className="w-full bg-slate-900 border border-slate-700 rounded-lg px-2 py-1.5 text-xs text-white"
                      />
                    </div>
                    <div>
                      <label className="text-[10px] text-slate-400 block mb-1">
                        Spread (€/pz)
                      </label>
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        value={spreadEur}
                        onChange={(e) => setSpreadEur(parseFloat(e.target.value) || 0)}
                        className="w-full bg-slate-900 border border-slate-700 rounded-lg px-2 py-1.5 text-xs text-white"
                      />
                    </div>
                    <div>
                      <label className="text-[10px] text-slate-400 block mb-1">
                        Broker Fee (€/ord)
                      </label>
                      <input
                        type="number"
                        step="0.5"
                        min="0"
                        value={brokerFeeEur}
                        onChange={(e) => setBrokerFeeEur(parseFloat(e.target.value) || 0)}
                        className="w-full bg-slate-900 border border-slate-700 rounded-lg px-2 py-1.5 text-xs text-white"
                      />
                    </div>
                  </div>

                  {koSafety.theoreticalCertPriceEur != null && (
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] pt-1 text-slate-400 border-t border-slate-800">
                      <span>
                        Prezzo teorico certificato: <strong className="text-sky-300 font-bold tabular-nums">{koSafety.theoreticalCertPriceEur.toFixed(2)} €</strong>
                        {market === 'US' && <span className="text-slate-500 ml-2">· Cambio EUR/USD {fxRateEurUsd.toFixed(4)}</span>}
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          setCertPriceManual(false);
                          setCertPrice(koSafety.theoreticalCertPriceEur || certPrice);
                        }}
                        className="text-sky-400 hover:text-sky-300 underline cursor-pointer text-[10px]"
                      >
                        Applica Prezzo Teorico
                      </button>
                    </div>
                  )}

                  {/* Safety Buffer Indicator */}
                  <div
                    className={`p-2.5 rounded-lg border flex items-center justify-between text-xs ${
                      koSafety.isSafe
                        ? 'bg-emerald-950/40 border-emerald-800/60 text-emerald-300'
                        : 'bg-rose-950/50 border-rose-800/70 text-rose-300'
                    }`}
                  >
                    <div className="flex items-center gap-2">
                      {koSafety.isSafe ? (
                        <ShieldCheck className="w-4 h-4 text-emerald-400 shrink-0" />
                      ) : (
                        <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
                      )}
                      <span>
                        Buffer Barriera: <strong>{koSafety.safetyRatio}x</strong> lo stop
                        {koSafety.isSafe ? ' (Sicuro)' : ' (Pericolo liquidazione!)'}
                      </span>
                    </div>
                    <span className="font-bold">
                      Quote: {koSafety.suggestedCertificates} pz ({koSafety.totalInvestedEur} €)
                    </span>
                  </div>

                  {/* Dynamic Breakeven Breakdown Inside Calculator */}
                  {dynamicBreakeven && (
                    <div className="p-3 rounded-lg bg-slate-900/90 border border-slate-800 space-y-2">
                      <div className="flex items-center justify-between text-[11px] font-bold">
                        <div className="flex items-center gap-1.5 text-indigo-300">
                          <Scale className="w-3.5 h-3.5" />
                          <span>Audit Attrito di Esecuzione & Pareggio Netto</span>
                        </div>
                        <span className="text-slate-400">
                          Totale Attrito A/R: <strong className="text-white">{dynamicBreakeven.totalFrictionEur.toFixed(2)} €</strong>
                        </span>
                      </div>

                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-center text-[10px] pt-1">
                        <div className="bg-slate-950 p-2 rounded border border-slate-800/80">
                          <span className="text-slate-400 block">Commissioni Broker (A/R)</span>
                          <span className="font-bold text-white text-xs">{((brokerFeeEur || 0) * 2).toFixed(2)} €</span>
                        </div>
                        <div className="bg-slate-950 p-2 rounded border border-slate-800/80">
                          <span className="text-slate-400 block">Spread Totale Emittente</span>
                          <span className="font-bold text-white text-xs">{((spreadEur || 0) * koSafety.suggestedCertificates).toFixed(2)} €</span>
                        </div>
                        <div className="bg-slate-950 p-2 rounded border border-slate-800/80">
                          <span className="text-slate-400 block">Δ Sottostante a Zero</span>
                          <span className="font-bold text-indigo-300 text-xs">+{dynamicBreakeven.pointsToBreakeven.toFixed(2)} pt</span>
                        </div>
                        <div className="bg-slate-950 p-2 rounded border border-slate-800/80">
                          <span className="text-slate-400 block">Quota ATR Assorbita</span>
                          <span
                            className={`font-bold text-xs ${
                              dynamicBreakeven.frictionVsAtrPercent > 20 ? 'text-amber-400' : 'text-emerald-400'
                            }`}
                          >
                            {dynamicBreakeven.frictionVsAtrPercent}%
                          </span>
                        </div>
                      </div>
                    </div>
                  )}

                  {/* Hybrid Stress Filter Banner */}
                  {stressReport && (
                    <div
                      className={`p-3 rounded-lg border text-xs space-y-1.5 ${
                        stressReport.filterStatus === 'CRITICAL_BLOCKED'
                          ? 'bg-rose-950/40 border-rose-800 text-rose-200'
                          : stressReport.filterStatus === 'WARNING'
                          ? 'bg-amber-950/40 border-amber-800 text-amber-200'
                          : 'bg-emerald-950/30 border-emerald-800/60 text-emerald-200'
                      }`}
                    >
                      <div className="flex items-center justify-between font-bold text-[11px]">
                        <div className="flex items-center gap-1.5">
                          {stressReport.filterStatus === 'CRITICAL_BLOCKED' ? (
                            <Lock className="w-3.5 h-3.5 text-rose-400" />
                          ) : stressReport.filterStatus === 'WARNING' ? (
                            <AlertTriangle className="w-3.5 h-3.5 text-amber-400" />
                          ) : (
                            <ShieldCheck className="w-3.5 h-3.5 text-emerald-400" />
                          )}
                          <span>
                            Stress Test Derivato: {stressReport.stressScore}/100 ({
                              stressReport.filterStatus === 'CRITICAL_BLOCKED'
                                ? 'SETUP BLOCCATO'
                                : stressReport.filterStatus === 'WARNING'
                                ? 'ATTENZIONE RISCHIO'
                                : 'VERIFICATO & OTTIMALE'
                            })
                          </span>
                        </div>
                        <span className="text-[10px] uppercase font-mono px-1.5 py-0.5 rounded bg-black/40">
                          Buffer: {stressReport.barrierSafetyRatio}x stop · {stressReport.barrierVsAtrRatio}x ATR
                        </span>
                      </div>

                      {stressReport.criticalReasons.map((r, i) => (
                        <div key={i} className="text-[11px] text-rose-300 flex items-start gap-1.5">
                          <span className="text-rose-400 font-bold shrink-0">✕</span>
                          <span>{r}</span>
                        </div>
                      ))}

                      {stressReport.warningReasons.map((r, i) => (
                        <div key={i} className="text-[11px] text-amber-300 flex items-start gap-1.5">
                          <span className="text-amber-400 font-bold shrink-0">⚠</span>
                          <span>{r}</span>
                        </div>
                      ))}

                      {stressReport.passReasons.length > 0 && stressReport.criticalReasons.length === 0 && (
                        <div className="text-[10px] text-emerald-300 flex items-center gap-1.5">
                          <span>✓ {stressReport.passReasons[0]}</span>
                        </div>
                      )}
                    </div>
                  )}

                  {/* Collapsible PnL Simulation Section */}
                  <div className="pt-1">
                    <button
                      type="button"
                      onClick={() => setShowScenarios(!showScenarios)}
                      className="w-full py-1.5 px-2.5 rounded-lg bg-slate-900 border border-slate-800 hover:border-slate-700 text-slate-300 text-[11px] font-mono flex items-center justify-between transition-colors cursor-pointer"
                    >
                      <div className="flex items-center gap-1.5">
                        <Layers className="w-3.5 h-3.5 text-indigo-400" />
                        <span>Simulazione Scenari PnL con Leva ({koSafety.scenarios?.length || 5} Scenari)</span>
                      </div>
                      <span className="text-indigo-400 text-[10px] font-bold">
                        {showScenarios ? 'Nascondi ▲' : 'Espandi Tabella ▼'}
                      </span>
                    </button>

                    {showScenarios && koSafety.scenarios && koSafety.scenarios.length > 0 && (
                      <div className="mt-2 overflow-x-auto rounded-lg border border-slate-800">
                        <table className="w-full text-left text-[11px] font-mono">
                          <thead className="bg-slate-900/90 text-slate-400 uppercase text-[9px] border-b border-slate-800">
                            <tr>
                              <th className="py-2 px-2.5">Scenario</th>
                              <th className="py-2 px-2">Sottostante</th>
                              <th className="py-2 px-2">Certificato</th>
                              <th className="py-2 px-2 text-right">PnL Netto</th>
                              <th className="py-2 px-2 text-right">R-Mult</th>
                              <th className="py-2 px-2.5 text-right">ROI %</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-800/60 bg-slate-950/60">
                            {koSafety.scenarios.map((sc) => {
                              const isPositive = sc.netPnlEur > 0;
                              const isZero = sc.netPnlEur === 0;
                              return (
                                <tr
                                  key={sc.id}
                                  className={`hover:bg-slate-900/40 transition-colors ${
                                    sc.isBreakeven
                                      ? 'bg-indigo-950/20'
                                      : sc.isStop
                                      ? 'bg-rose-950/20'
                                      : sc.isKnockOut
                                      ? 'bg-rose-950/30'
                                      : ''
                                  }`}
                                >
                                  <td className="py-2 px-2.5 font-semibold text-slate-200">
                                    <div className="flex items-center gap-1.5">
                                      {sc.isKnockOut && <span className="text-rose-500 font-bold">💥</span>}
                                      {sc.isStop && <span className="text-rose-400 font-bold">🛑</span>}
                                      {sc.isBreakeven && <span className="text-indigo-400 font-bold">⚖️</span>}
                                      {!sc.isKnockOut && !sc.isStop && !sc.isBreakeven && (
                                        <span className="text-emerald-400 font-bold">🎯</span>
                                      )}
                                      <span>{sc.label}</span>
                                    </div>
                                    <div className="text-[9px] text-slate-400 font-normal">{sc.notes}</div>
                                  </td>
                                  <td className="py-2 px-2 whitespace-nowrap text-slate-300">
                                    {sc.underlyingPrice.toFixed(2)} {quote?.currency}
                                    <span
                                      className={`text-[10px] ml-1 ${
                                        sc.underlyingChangePercent > 0
                                          ? 'text-emerald-400'
                                          : sc.underlyingChangePercent < 0
                                          ? 'text-rose-400'
                                          : 'text-slate-400'
                                      }`}
                                    >
                                      ({sc.underlyingChangePercent > 0 ? '+' : ''}{sc.underlyingChangePercent}%)
                                    </span>
                                  </td>
                                  <td className="py-2 px-2 whitespace-nowrap text-slate-300">
                                    {sc.certEstimatedPrice.toFixed(2)} €
                                    <span
                                      className={`text-[10px] ml-1 ${
                                        sc.certChangePercent > 0
                                          ? 'text-emerald-400'
                                          : sc.certChangePercent < 0
                                          ? 'text-rose-400'
                                          : 'text-slate-400'
                                      }`}
                                    >
                                      ({sc.certChangePercent > 0 ? '+' : ''}{sc.certChangePercent}%)
                                    </span>
                                  </td>
                                  <td
                                    className={`py-2 px-2 text-right font-bold whitespace-nowrap ${
                                      isZero
                                        ? 'text-indigo-300'
                                        : isPositive
                                        ? 'text-emerald-400'
                                        : 'text-rose-400'
                                    }`}
                                  >
                                    {isPositive ? '+' : ''}{sc.netPnlEur.toFixed(2)} €
                                  </td>
                                  <td className="py-2 px-2 text-right whitespace-nowrap text-slate-300">
                                    {sc.rMultiple > 0 ? `+${sc.rMultiple}R` : `${sc.rMultiple}R`}
                                  </td>
                                  <td
                                    className={`py-2 px-2.5 text-right font-bold whitespace-nowrap ${
                                      isZero
                                        ? 'text-indigo-300'
                                        : isPositive
                                        ? 'text-emerald-400'
                                        : 'text-rose-400'
                                    }`}
                                  >
                                    {isPositive ? '+' : ''}{sc.capitalRoiPercent}%
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>

                  {/* Loss vs Net Gain overview (after TR roundtrip fees + spread) */}
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-center text-[11px] pt-2 border-t border-slate-800/80 tabular-nums">
                    <div>
                      <span className="text-slate-400 block">Rischio Max (1%)</span>
                      <span className="text-rose-400 font-bold">-{koSafety.maxRiskEur.toFixed(2)} €</span>
                    </div>
                    <div>
                      <span className="text-slate-400 block">Impatto Attrito</span>
                      <span className="text-amber-300 font-bold">
                        -{dynamicBreakeven.totalFrictionEur.toFixed(2)} € ({(koSafety.frictionR ?? 0).toFixed(2)}R)
                      </span>
                    </div>
                    <div>
                      <span className="text-slate-400 block">T1 Netto (Post A/R)</span>
                      <span className="text-emerald-400 font-bold">
                        +{(koSafety.netGainT1Eur ?? koSafety.potentialGainT1Eur).toFixed(2)} € ({(koSafety.netRT1 ?? t1R).toFixed(2)}R)
                      </span>
                    </div>
                    <div>
                      <span className="text-slate-400 block">T2 Netto (Post A/R)</span>
                      <span className="text-emerald-300 font-bold">
                        +{(koSafety.netGainT2Eur ?? koSafety.potentialGainT2Eur).toFixed(2)} € ({(koSafety.netRT2 ?? t2R).toFixed(2)}R)
                      </span>
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>
        )}

        {/* Action Buttons */}
        <div className="pt-2 flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5 relative">
          {candidate && (
            <button
              type="button"
              onClick={() => onViewCatalyst(candidate)}
              className="flex-1 py-2.5 px-3 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold font-mono flex items-center justify-center gap-1.5 transition-colors cursor-pointer border border-slate-700"
            >
              <Sparkles className="w-3.5 h-3.5 text-amber-400" />
              <span>Catalizzatore & Notizie</span>
            </button>
          )}

          <div className="flex-1 relative flex items-center">
            <button
              type="button"
              onClick={() => handleLogTrade('OPEN')}
              disabled={circuitBreakerActive || isBlockedByStress}
              className={`flex-1 py-2.5 px-3 rounded-l-xl text-xs font-bold font-mono flex items-center justify-center gap-1.5 transition-all shadow-md cursor-pointer ${
                isBlockedByStress
                  ? 'bg-rose-950/60 text-rose-300 border border-rose-800/80 cursor-not-allowed opacity-80'
                  : circuitBreakerActive
                  ? 'bg-slate-800/80 text-amber-300 border border-amber-800/60 cursor-not-allowed'
                  : tradeSaved
                  ? 'bg-emerald-500 text-slate-950'
                  : isNoTrade
                  ? 'bg-amber-600 hover:bg-amber-500 text-white active:scale-95'
                  : 'bg-emerald-600 hover:bg-emerald-500 text-white active:scale-95'
              }`}
            >
              {isBlockedByStress ? (
                <>
                  <Lock className="w-4 h-4 text-rose-400" />
                  <span className="truncate">Bloccato da Stress Test</span>
                </>
              ) : circuitBreakerActive ? (
                <>
                  <Lock className="w-4 h-4 text-amber-400" />
                  <span className="truncate">2/2 Trade Oggi (Solo Osservazione)</span>
                </>
              ) : tradeSaved ? (
                <>
                  <CheckCircle2 className="w-4 h-4" />
                  <span className="truncate">{tradeSavedLabel}</span>
                </>
              ) : isNoTrade ? (
                <>
                  <AlertTriangle className="w-4 h-4" />
                  <span>Registra a Giornale (Paper / Test)</span>
                </>
              ) : (
                <>
                  <Target className="w-4 h-4" />
                  <span>Registra a Giornale</span>
                </>
              )}
            </button>

            {/* Outcome dropdown toggle */}
            <button
              type="button"
              disabled={circuitBreakerActive || isBlockedByStress}
              onClick={() => setShowLogMenu(!showLogMenu)}
              className={`py-2.5 px-2 text-white rounded-r-xl border-l transition-colors text-xs font-bold cursor-pointer ${
                isNoTrade
                  ? 'bg-amber-700 hover:bg-amber-600 border-amber-800'
                  : 'bg-emerald-700 hover:bg-emerald-600 border-emerald-800'
              }`}
              title="Scegli esito rapido (Target 1, Stop, Scaduto)"
            >
              ▼
            </button>

            {/* Outcome Dropdown Menu */}
            {showLogMenu && (
              <div className="absolute right-0 bottom-full mb-2 w-72 bg-slate-900 border border-slate-700 rounded-xl shadow-2xl p-2 z-50 text-xs font-mono space-y-1 animate-fadeIn">
                <div className="text-[10px] text-slate-400 uppercase font-semibold px-2 py-1 border-b border-slate-800">
                  Scegli Esito da Registrare a Giornale:
                </div>

                <button
                  onClick={() => handleLogTrade('OPEN')}
                  className="w-full text-left px-2.5 py-1.5 rounded-lg hover:bg-slate-800 text-slate-200 flex items-center justify-between transition-colors cursor-pointer"
                >
                  <span className="flex items-center gap-1.5">
                    <Clock className="w-3.5 h-3.5 text-sky-400" />
                    <span>In Monitoraggio (Aperto)</span>
                  </span>
                  <span className="text-[10px] text-slate-400">Risolvi dopo</span>
                </button>

                <button
                  onClick={() => handleLogTrade('WIN')}
                  className="w-full text-left px-2.5 py-1.5 rounded-lg hover:bg-emerald-950/60 text-emerald-300 flex items-center justify-between transition-colors cursor-pointer"
                >
                  <span className="flex items-center gap-1.5 font-bold">
                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                    <span>Target 1 (+{t1R}R WIN)</span>
                  </span>
                  <span className="text-emerald-400 font-bold">+{koSafety.scenarios.find((scenario) => scenario.id === 't1')?.netPnlEur ?? koSafety.potentialGainT1Eur - koSafety.breakeven.totalFrictionEur} €</span>
                </button>

                <button
                  onClick={() => handleLogTrade('LOSS')}
                  className="w-full text-left px-2.5 py-1.5 rounded-lg hover:bg-rose-950/60 text-rose-300 flex items-center justify-between transition-colors cursor-pointer"
                >
                  <span className="flex items-center gap-1.5 font-bold">
                    <Lock className="w-3.5 h-3.5 text-rose-400" />
                    <span>Stop Loss (-1.0R LOSS)</span>
                  </span>
                  <span className="text-rose-400 font-bold">{koSafety.scenarios.find((scenario) => scenario.id === 'stop')?.netPnlEur ?? -koSafety.potentialLossEur - koSafety.breakeven.totalFrictionEur} €</span>
                </button>

                <button
                  onClick={() => handleLogTrade('EXPIRED')}
                  className="w-full text-left px-2.5 py-1.5 rounded-lg hover:bg-amber-950/60 text-amber-300 flex items-center justify-between transition-colors cursor-pointer"
                >
                  <span className="flex items-center gap-1.5 font-bold">
                    <Clock className="w-3.5 h-3.5 text-amber-400" />
                    <span>Scaduto al Cutoff (EXPIRED)</span>
                  </span>
                  <span className="text-amber-400 font-bold">{koSafety.scenarios.find((scenario) => scenario.id === 'be')?.netPnlEur ?? -koSafety.breakeven.totalFrictionEur} €</span>
                </button>

                <button
                  onClick={() => handleLogTrade('BREAKEVEN')}
                  className="w-full text-left px-2.5 py-1.5 rounded-lg hover:bg-slate-800 text-slate-300 flex items-center justify-between transition-colors cursor-pointer"
                >
                  <span>⚖️ Pareggio / Breakeven</span>
                  <span className="text-slate-400">{koSafety.scenarios.find((scenario) => scenario.id === 'be')?.netPnlEur ?? -koSafety.breakeven.totalFrictionEur} €</span>
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};

interface DualExecutionHeroProps {
  setupEU: ExecutionSetup | null;
  setupUS: ExecutionSetup | null;
  candidateEU: ScoredCandidate | null;
  candidateUS: ScoredCandidate | null;
  accountCapital: number;
  onUpdateAccountCapital: (val: number) => void;
  onSaveToJournal: (tradeData: any) => void;
  onViewCatalyst: (candidate: ScoredCandidate) => void;
  isPaperMode: boolean;
  circuitBreakerActive: boolean;
  currentSession: 'EU' | 'US' | 'GLOBAL';
  freezeStateEU?: MarketFreezeState;
  freezeStateUS?: MarketFreezeState;
  onToggleFreezeEU?: () => void;
  onToggleFreezeUS?: () => void;
  /** ADDITIVO (v7, Parte 5.1): errori catalyst per ticker, visibili nella card. */
  catalystErrors?: Record<string, string>;
}

export const DualExecutionHero: React.FC<DualExecutionHeroProps> = ({
  setupEU,
  setupUS,
  candidateEU,
  candidateUS,
  accountCapital,
  onUpdateAccountCapital,
  onSaveToJournal,
  onViewCatalyst,
  isPaperMode,
  circuitBreakerActive,
  currentSession,
  freezeStateEU,
  freezeStateUS,
  onToggleFreezeEU,
  onToggleFreezeUS,
  catalystErrors,
}) => {
  return (
    <section className="mb-8">
      {/* Section Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
        <div>
          <div className="flex items-center gap-2">
            <h2 className="text-base font-bold uppercase tracking-wider text-white font-mono flex items-center gap-2">
              <Globe className="w-5 h-5 text-emerald-400" />
              <span>I Due Migliori Setup Intraday (Top EU & Top USA)</span>
            </h2>
            <span className="text-[11px] font-mono px-2 py-0.5 rounded bg-emerald-950 text-emerald-400 border border-emerald-800">
              Dual-Market Rigoroso
            </span>
          </div>
          <p className="text-xs text-slate-400 mt-0.5">
            Selezione separata e priva di errore umano: 1 operazione d'eccellenza per l'Europa (FDAX/EuroStoxx) e 1 per Wall Street (S&P/Nasdaq).
          </p>
        </div>

        <div className="text-xs font-mono text-slate-400 bg-slate-900 border border-slate-800 px-3 py-1.5 rounded-xl flex items-center gap-2">
          <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
          <span>Filtro Attivo: <strong className="text-white">{currentSession === 'GLOBAL' ? 'Entrambi i Mercati' : currentSession === 'EU' ? 'Solo Europa' : 'Solo USA'}</strong></span>
        </div>
      </div>

      {/* Side-by-Side Dual Hero Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Card 1: TOP EUROPA */}
        <SingleMarketHeroCard
          market="EU"
          marketLabel="Top Pick Europa"
          flag="🇪🇺"
          benchmarkLabel="FDAX / Euro Stoxx 50"
          setup={setupEU}
          candidate={candidateEU}
          accountCapital={accountCapital}
          onUpdateAccountCapital={onUpdateAccountCapital}
          onSaveToJournal={onSaveToJournal}
          onViewCatalyst={onViewCatalyst}
          isPaperMode={isPaperMode}
          circuitBreakerActive={circuitBreakerActive}
          isPreferredSession={currentSession === 'EU' || currentSession === 'GLOBAL'}
          freezeState={freezeStateEU}
          onToggleFreeze={onToggleFreezeEU}
          catalystError={candidateEU ? catalystErrors?.[candidateEU.quote.ticker] ?? null : null}
        />

        {/* Card 2: TOP USA */}
        <SingleMarketHeroCard
          market="US"
          marketLabel="Top Pick Wall Street (USA)"
          flag="🇺🇸"
          benchmarkLabel="S&P 500 (ES) / Nasdaq (NQ)"
          setup={setupUS}
          candidate={candidateUS}
          accountCapital={accountCapital}
          onUpdateAccountCapital={onUpdateAccountCapital}
          onSaveToJournal={onSaveToJournal}
          onViewCatalyst={onViewCatalyst}
          isPaperMode={isPaperMode}
          circuitBreakerActive={circuitBreakerActive}
          isPreferredSession={currentSession === 'US' || currentSession === 'GLOBAL'}
          freezeState={freezeStateUS}
          onToggleFreeze={onToggleFreezeUS}
          catalystError={candidateUS ? catalystErrors?.[candidateUS.quote.ticker] ?? null : null}
        />
      </div>
    </section>
  );
};
