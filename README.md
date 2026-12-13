# ⚡ Intraday Radar Pro — Terminale di Screening & Execution Dual-Market

[![TypeScript](https://img.shields.io/badge/TypeScript-5.x-blue.svg?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![React](https://img.shields.io/badge/React-19.x-61dafb.svg?logo=react&logoColor=black)](https://react.dev/)
[![Tailwind CSS](https://img.shields.io/badge/TailwindCSS-v4-38bdf8.svg?logo=tailwindcss&logoColor=white)](https://tailwindcss.com/)
[![Vite PWA](https://img.shields.io/badge/PWA-Ready-10b981.svg?logo=pwa&logoColor=white)](https://vite-pwa-org.netlify.app/)
[![Google Gemini](https://img.shields.io/badge/AI-Gemini%203.8%20Flash-4285f4.svg?logo=google&logoColor=white)](https://ai.google.dev/)
[![License](https://img.shields.io/badge/License-MIT-slate.svg)](LICENSE)

> **Terminale intraday istituzionale per la selezione, il calcolo e il dimensionamento del rischio su certificati Turbo Knock-Out (Trade Republic) e derivati a leva sui mercati Europeo (EU) e Americano (US).**

---

## ⚠️ Avviso Legale & Natura Dimostrativa (DEMO)

> **IMPORTANTE — NESSUNA CONSULENZA FINANZIARIA**:
> 
> **Christian Battistoni non effettua alcun tipo di consulenza finanziaria**, gestione patrimoniale né sollecitazione al pubblico risparmio. 
> Questa applicazione è **esclusivamente un progetto dimostrativo / demo** sviluppato a scopo tecnologico, educativo e di portfolio software, concepito per illustrare le potenzialità del **Vibe Coding avanzato**, dell'**AI Orchestration** e dell'elaborazione di dati quantitativi in tempo reale.
> 
> Nessun dato, punteggio di screening, livello di Knock-Out o piano operativo generato costituisce raccomandazione o invito a investire denaro reale. Il trading su strumenti a leva (certificati Turbo Knock-Out, CFD) comporta un rischio elevato di perdita integrale del capitale.

---

## 🎯 Panoramica dell'Applicazione

Intraday Radar Pro è un'applicazione web e PWA ad alta intensità tecnologica che elimina l'emotività e l'errore umano nella selezione dei setup di trading intraday. 

Il sistema combina:
1. **Analisi Quantitativa Real-Time**: monitoraggio di gap percentuali, Relative Volume (RVOL), Average True Range (ATR a 14 periodi) e correlazione con i futures benchmark (FDAX, FESX, ES, NQ).
2. **Setup Dual-Market Affiancati**: selezione algoritmica e contestuale del miglior setup per il mercato **Europeo (Top EU)** e per il mercato **Americano (Top US)**, ciascuno calcolato con Trigger d'ingresso, Stop Loss tecnico, Target T1/T2 (1,6R/2,8R di default, configurabili) e calcolo automatico della **Barriera di Knock-Out consigliata**.
3. **Screening Continuo a Mercati Aperti**: tabella interattiva dei titoli filtrabili per categoria (*Top Gap & Go*, *Alto Volume Relativo*, *Espansione ATR*, *Momentum*).
4. **Analizzatore di Catalizzatori Gemini AI**: modulo di validazione rigorosa che analizza notizie ufficiali e feed finanziari in tempo reale, restituendo un output JSON deterministico (`TRADE` o `NESSUN_TRADE`), evidenziando rischi, invalidazioni e fonti verificate.
5. **Governance di Rischio Integrata**: limite invalicabile di 2 trade al giorno, Circuit Breaker con blocco automatico al raggiungimento del -2% di perdita giornaliera sul capitale, calcolatore di size monetaria e Trade Journal completo.
6. **PWA Offline & Auto-Update**: installabile su smartphone (iOS/Android) e computer (Windows/macOS/Linux), con aggiornamenti automatici in background e avviso di reload immediato.

---

## 💎 Caratteristiche Principali

### 1. Dual-Market Top Execution Cards
- **Schede Affiancate (Top 1 EU & Top 1 US)**: visualizzazione simultanea dei due migliori titoli della sessione, con indicazione chiara del timing (orari CET di contrattazione e pre-market).
- **Livelli Operativi Millimetrici**:
  - Prezzo di Trigger (Breakout / Pre-market High o Low)
  - Stop Loss Tecnico ancorato alla volatilità reale
  - Distanza R e rapporto Rischio/Rendimento: T1/T2 a 1,6R/2,8R per default, configurabili.
  - **Livello Knock-Out Consigliato**: seleziona la leva massima $L \in \{10,15,20,25\}$ con $dS \times L \leq 10\%$ e $1/L \geq dS + 0,1\%$; la barriera è $B = Entry \times (1 \mp 1/L)$ (meno per LONG, più per SHORT).
  - Calcolatore di quote e capitale impegnato in base al rischio massimo per operazione impostato dall'utente (es. 1% del conto).

### 2. Dati Reali al 100% (Zero Mock, Zero Hardcoded)
- Dati storici e intraday sincronizzati direttamente dai mercati borsistici mondiali (XETRA, Euronext, Piazza Affari, NYSE, Nasdaq).
- Monitoraggio live dei futures di riferimento:
  - **FDAX** (DAX Futures)
  - **FESX** (EuroStoxx 50 Futures)
  - **ES** (E-Mini S&P 500)
  - **NQ** (E-Mini Nasdaq 100)
- Feed notizie aggregate in tempo reale tramite Google News Financial RSS e fallback Finnhub.

### 3. Rigore dell'Analisi Catalizzatori (Gemini 3.8 Flash)
Il modello opera secondo vincoli etici e professionali ferrei:
- **Nessuna invenzione**: valuta esclusivamente dati e notizie fornite dal feed.
- **Rifiuto del trade ambiguo**: se le notizie mancano, sono datate o contraddittorie, risponde tassativamente `"NESSUN_TRADE"` motivando la causa.
- **Formato JSON strutturato**:
  ```json
  {
    "decisione": "TRADE",
    "direzione": "LONG",
    "catalizzatore": "Guidance rialzista e trimestrale sopra le attese",
    "punti_a_favore": ["Forte gap rialzista confermato da volumi istituzionali", "Catalizzatore fresco pubblicato da meno di 2 ore"],
    "rischi": ["Resistenza tecnica sul massimo della settimana precedente"],
    "condizioni_invalidazione": "Rientro del prezzo sotto il VWAP di sessione",
    "fonti": ["Reuters", "Bloomberg"]
  }
  ```

### 4. PWA Installabile con Aggiornamenti Silenziosi
- Configurato con `vite-plugin-pwa` e strategia `registerType: 'autoUpdate'`.
- Icone maskable e standard conformi alle specifiche W3C.
- Il service worker controlla automaticamente le nuove release e notifica all'utente la disponibilità del nuovo codice con un click.

### 5. Performance Summary & Visual Analytics (Recharts)
- **Trend P&L Cumulato**: grafico ad area interattivo con progressione del capitale netto (€ e %), baseline iniziale e indicazione dei drawdown.
- **Distribuzione R-Multiple**: istogramma delle frequenze per scaglioni di rendimento effettivo (`<-1.5R`, `-1R`, `0R BE`, `+1R`, `+2R`, `>2.5R`).
- **Metriche Quantitative di Performance**: Calcolo automatico dell'Aspettativa Statistica (EV in R per trade), Profit Factor, Win Rate, Max Drawdown, media guadagni vs perdite e selezione automatica del Best/Worst Trade.
- **Vista Tripla Flessibile**: passaggio istantaneo tra "Performance Summary" (grafici Recharts), "Registro Esecuzioni" (tabella dettagliata) e "Vista Completa" per desktop terminal.

### 6. Cambi recenti che cambiano cosa vedi (30 novembre 2026)

- **G13 legge il tempo di mercato** (`STALENESS_USE_MARKET_TS = 'on'` in `src/config/stalenessFlag.ts`): prima confrontava l'orario di risposta del server, che è sempre "adesso", quindi un feed fermo non poteva fallire il gate. Ora un feed in ritardo reale blocca il setup; se il feed non espone `marketTs` si usa il timestamp, senza inventare un tempo di mercato. Attenzione: i feed europei di Yahoo sono a 15 minuti contrattuali e la soglia EU resta 25 minuti.
- **Prezzo del certificato KO calcolato dal setup**: il ticket non parte più da 2,5 € fissi. Il prezzo teorico deriva da barriera implicita della leva, ratio e cambio (`computeKoPresetFromLeverage`) e si aggiorna al cambio di leva o di setup; scrivendolo a mano si passa in modalità manuale, e "Applica prezzo teorico" riporta in automatico. Su titoli da 200–700 € il vecchio default sbagliava la taglia di 10–25 volte.
- **Soglia ADR USA anche nella UI**: `App.tsx` passa `ADR_MAX_US` (0,78) come lo scanner Shadow V1-live, invece del valore EU (0,60).
- **Registro scarti ripulito**: i candidati senza ORB (G2) non vengono più registrati come scarti, perché i loro livelli erano un micro-stop fittizio allo 0,20% e non un setup; le 20 righe già presenti sono state rimosse con `npm run shadow:v1rejected-cleanup` (report in `artifacts/audit/rejected-cleanup-2026-12-01.json`).
- **`SPCX` rimosso dal paniere** (SpaceX non è quotata) e **Finnhub non riceve più il ticker EU senza suffisso**: prima poteva rispondere l'omologo USA in dollari sullo stesso simbolo.
- **Esperimenti Shadow V2 spenti di default.** Le varianti sono pre-registrate in `src/knowledge/shadowV2Experiment.ts` (target 1,0 e 1,6 R, barriera verticale 12 e 24 barre, tetto leva KO) e il percorso live resta il controllo finché non si impostano **entrambi** `SHADOW_V2_EXPERIMENT=1` e `SHADOW_V2_VARIANT=<id>`. Il confronto si esegue con `npm run audit:v2-variants`: la prima esecuzione scrive la pre-registrazione (`artifacts/audit/shadow-v2-experiment-preregistration.json`) e da quel momento decide solo l'out-of-sample, cioè le sessioni successive alla registrazione; oggi sono zero e il report lo dice.
- **Il riepilogo V2 dice se i dati sono freschi e quanto manca alla soglia.** `summary.json` porta ora `freshness` (ultima barra, ultima sessione conclusa, giorni di borsa di ritardo, `stale`) e `promotion` (segnali risolti e sessioni distinte contro la soglia 100/30 già scritta nelle limitazioni). Oggi dice: barre ferme al 25/11, 3 giorni di borsa indietro, 131 segnali su 14 sessioni — mancano 16 sessioni. Accanto alla media il riepilogo porta ora `meanRNetCi95`, l'intervallo a cluster per sessione del R netto medio: oggi [−0,34, +0,06]R su 131 segnali e 14 sessioni, cioè con lo zero dentro. È calcolato con `computeShadowV2ClusterMeanCi95`, la stessa funzione del runner `audit:v2-dependence`, ed è mostrato anche nel pannello di ricerca: il p-value da solo non diceva quanto fosse largo l'intervallo. Lo stesso intervallo entra nell'evidence pack del desk (`meanRNetCi95` nella sezione `shadowV2`, più le voci citabili `shadowV2.meanRNetCi95Low` / `High` con la stessa numerosità), quindi arriva al prompt del post-mortem e non resta solo nella UI. Quando l'intervallo contiene lo zero il fascicolo lo scrive a parole (`NOTE … nessuna evidenza di edge`) e le istruzioni del post-mortem vietano di giudicare il ramo dal solo p-value; se l'intervallo non e' stimabile il desk deve dichiararlo nei dataGaps.
- **Ventaglio costi e break-even**: `npm run audit:v2-costs` scompone `totalFrictionR` in spread e commissioni e mostra il netto su rischi 10/25/50 € con spread 0,5x/1x/2x, più la fee per lato che azzera il risultato. A rischio 10 € il break-even è ~0,4 €/lato, a 50 € ~1,9 €/lato: il livello del netto dipende dai costi più che dal motore.
- **Tetto leva KO per titoli ad alta beta** (`src/config/koLeverageCap.ts`): 10x su MSTR, COIN, SMCI, MARA, HOOD e 15x su NVDA, TSLA, AMD, ARM, MU, PLTR, AVGO, NFLX. Si applica solo con la variante `leverage-cap`: senza, nulla cambia.
- **Quante scommesse indipendenti ci sono davvero**: `summary.json` porta ora `riskConcentration` con la concorrenza intraday (massimo e media dei trade aperti insieme, coppie entrate sulla stessa barra), la concentrazione per ticker (quota del primo ticker, HHI) e la correlazione tra ticker sui rendimenti giornalieri, da cui il numero di scommesse indipendenti equivalenti. Lo stesso blocco riporta l'IC su cluster **giorno × mercato × direzione** accanto a quello per solo giorno: se il p-value peggiora, i gruppi della stessa giornata non sono indipendenti. `npm run audit:v2-dependence` scrive il report completo e le due pre-registrazioni nuove: **duplicati** (`dedupe-first-signal`: stesso ticker/sessione/direzione = si tiene il primo segnale, 131 → 115 record, regola spenta in produzione e confrontata sulle stesse sessioni) e **US SHORT** (sottoinsieme dichiarato, conta solo sulle sessioni successive alla registrazione perché il vantaggio in-sample era già stato visto). Il runner calcola anche i criteri scritti nelle due registrazioni — IC bootstrap della differenza appaiata dedupe−controllo per sessione e leave-one-session-out — e dichiara `decisionPossible` solo quando sono calcolabili, invece di accontentarsi di una riga di dati. Se l'IC è calcolabile ma il campione non raggiunge i minimi (10 trade e 10 sessioni per US SHORT) il verdetto è `campione insufficiente`, non `respinta`: l'assenza di prova non è una confutazione.
- **Le citazioni della risposta del desk sono verificabili da una funzione pura.** `validateAiReplyCitations(reply, pack)` in `src/knowledge/aiCitationValidator.ts` prende la risposta e il fascicolo e restituisce `ok`, le chiavi e i numeri citati e le violazioni: `unknown-key` se una chiave con prefisso di sezione non esiste in `pack.evidence`, `unsupported-number` se un numero non compare in nessun `value`, `n` o nota del fascicolo (arrotondamento ammesso solo alle cifre decimali citate; date, orari, identificatori come `IC95`/`V2` e quantità con unità attaccata non sono numeri), `insufficient-key-as-evidence` se una voce sotto soglia sostiene una conclusione (conferma, respinta, prova, edge) senza una clausola di cautela. Non riscrive la risposta e non decide nulla: dice dove la risposta si appoggia a qualcosa che il fascicolo non contiene. È collegata al percorso del post-mortem: `analyzeDeskEvidencePack` calcola `citationAudit` sulla prosa (sintesi, punti di forza, pattern di errore, consiglio tattico, claims e data gap), `buildDeskEvidenceAnalysis` lo registra nel log e lo mette in `deskAnalysis`, e la card del post-mortem mostra un avviso con le violazioni invece di far passare la risposta liscia (e non mostra più «verificata» quando il validatore segnala qualcosa). La stessa regola sta nel prompt — `VINCOLO SULLE CITAZIONI`, versione `ai-desk-postmortem@cdd485604198` — così il modello sa prima di scrivere che chiavi e numeri devono venire dal fascicolo. Il riepilogo deterministico del server (costruito da `buildDeterministicDeskPostMortem` con la sezione `journal` del fascicolo, o con i totali dell'handler se il pack non ha il diario) non è una risposta del modello: l'audit lo restituisce come `skipped: true` con il motivo, e la card non accende l'avviso nemmeno quando quei numeri non sono voci del fascicolo. Lo skip dipende dalla provenienza che l'endpoint dichiara nel punto in cui sceglie il fallback (`responseOrigin: 'server'`), non dal campo `llmUnavailable` della risposta: quel campo lo può scrivere il modello, quindi non decide se il controllo gira (default `'model'`, cioè audit attivo), e nel payload `llmUnavailable` è a sua volta derivato dalla provenienza. Il riepilogo non porta più il campo `llmUnavailable`: lo skip è solo la provenienza passata dal chiamante. Test con e senza sezione `journal`, un test che una risposta con `llmUnavailable: true` viene comunque controllata e uno che il riepilogo deterministico non porta alcun campo capace di spegnere l'audit (e gli stessi numeri attribuiti al modello restano bocciati). Un piccolo set di risposte realistiche (percentuali intere arrotondate, una cifra decimale, virgole decimali, intervallo, drawdown) verifica che il validatore non segnali arrotondamenti legittimi. Test in `src/utils/__tests__/ai_citation_validator.test.ts` e in `src/components/__tests__/deskPostMortemCard.test.tsx`, dentro `npm run test:ai-desk`.
- **Il ledger delle decisioni AI è un misuratore, non un canale di selezione.** `src/knowledge/aiDecisionLedger.ts` (puro: contratto, accoppiamento, verdetto a cinque stati, criteri di stop) e `src/server/aiDecisionLedgerStore.ts` (hash e catena append-only, JSONL, risoluzione sulle barre 5m con `evaluateShadowV1Live` e `resolveTradeCost`) registrano una decisione per braccio (`ai`/`det`) con livelli presi da un setup deterministico, risolvono anche le astensioni come controfattuali (`counterfactual: true`), e confrontano i bracci in modo appaiato con il cluster bootstrap per sessione già usato da Shadow V2 (`clusterMeanCi95`). Il verdetto distingue `non valutabile`, `campione insufficiente`, `confermata`, `respinta` e `indistinguibile`, con 60 decisioni e 5 sessioni pianificate e un effetto minimo dichiarato di +0,1 R. `npm run ai:decision-ledger` produce il report in `artifacts/audit/`; con `--resolve` esegue anche il passo di risoluzione; in alternativa il server lo fa da solo ogni 15 minuti con `AI_DECISION_LEDGER_RESOLVE=1` (spento di default), sulle barre 5m del mese corrente e di quello precedente. Il ledger è collegato a un percorso reale: con `AI_DECISION_LEDGER=1` (spento di default) `src/server/aiDecisionLedgerWriter.ts`, agganciato alla valutazione della scansione, registra per ogni candidato giudicato due righe — `ai` con la decisione del modello (`AZIONE→TAKE`, `ATTESA→SKIP`, `SCARTO→VETO`) e `det` con ciò che il motore ha fatto sullo stesso setup (`emesso→TAKE`, `near-miss→SKIP`, `scarto→VETO`) — prendendo i livelli dai registri `signals`/`near_miss`/`rejected` solo quando il ticker ha un unico setup nelle ultime 24 ore (altrimenti la riga è ambigua e si scarta, con il contatore nel log). A flag spento non si legge e non si scrive nulla e la selezione non cambia. Lo specchio su Firestore non è ancora cablato: le righe vivono in `artifacts/ai_decision_ledger/`. Test in `src/utils/__tests__/ai_decision_ledger.test.ts` (`npm run test:ai-decision-ledger`).

- **Cap sulla concorrenza pre-registrato** (`cap-concurrent-3`): massimo 3 trade aperti insieme, il segnale che entrerebbe sopra il tetto viene scartato e non messo in coda, e non occupa uno slot; la regola non è attiva in produzione. La registrazione (`artifacts/audit/shadow-v2-concurrency-cap-preregistration.json`) fissa i criteri — netto per trade migliore, netto totale almeno il 70% del controllo, IC95 della differenza appaiata per sessione tutto sopra 0, esposizione massima ≤ 3 — e chiede almeno 5 trade scartati perché il verdetto sia calcolabile. In-sample: 92 trade tenuti su 131, concorrenza da 11 a 3, netto a 50 € per trade da 0,0367 a 0,0885 e somma da 4,81 a 8,14, con IC della differenza [−0,0102, 0,0585] che copre lo zero. La soglia 3 è stata scelta dopo aver visto il massimo di 11, quindi conta solo l'out-of-sample.
- **Un'unica valutazione dei criteri e una modalità di prova**: dedupe, US SHORT e cap passano da `evaluateShadowV2Rule`, quindi possono avere criteri diversi ma non divergere su cosa significa verdetto possibile, `campione insufficiente` o criteri soddisfatti. `npm run audit:v2-dependence -- --fixture=all` esegue quattro fixture out-of-sample sintetiche (vuota, 3 sessioni, 10 sessioni favorevoli, 10 sessioni avverse) che coprono tutti i rami del verdetto senza scrivere in `artifacts/`, ed è incluso in `test:shadowv2`. Ogni verdetto porta accanto il campione su cui è calcolato (trade, sessioni, scartati, esposizione massima), così un `confermata` su tre sessioni non si legge come solido, e l'IC a cluster del netto passa da `computeShadowV2ClusterMeanCi95`, la stessa funzione di bootstrap della differenza appaiata, invece di una copia locale nel runner. Accanto a ogni verdetto il report stampa anche l'IC95 del R netto medio di **ciascun ramo** (controllo e variante, oppure il solo ramo misurato per US SHORT) prima dell'IC della differenza appaiata: si vede quanto è largo ogni intervallo e non solo se la differenza esclude lo zero.

---

## 🔒 Sicurezza & Gestione API Keys

Per garantire la massima sicurezza nella pubblicazione su repository pubbliche GitHub:
- **Nessuna API key è hardcodata nel codice sorgente**.
- Tutte le variabili sensibili sono protette dal `.gitignore`:
  ```gitignore
  node_modules/
  dist/
  .env*
  !.env.example
  ```
- Tutte le chiamate verso provider esterni avvengono tramite il backend proxy (`server.ts`), evitando l'esposizione di token nel browser.

---

## 🚀 Guida all'Installazione & Avvio Locale

### Prerequisiti
- **Node.js** versione 24.12.0 o superiore (vincolo `engines.node` in `package.json`, richiesto dalle dipendenze Firebase 13)
- **npm** (incluso con Node.js): percorso standard per installazione, sviluppo e build

### 1. Clonare la Repository
```bash
git clone https://github.com/christianbatt/Iintraday-radar-knock-out.git
cd Iintraday-radar-knock-out
```

### 2. Configurare le Variabili d'Ambiente
Copia il file di esempio `.env.example` in `.env`:
```bash
cp .env.example .env
```

Modifica `.env` inserendo la tua chiave Google Gemini (e opzionalmente Finnhub):
```env
# Google Gemini API Key (per l'analisi AI del catalizzatore)
GEMINI_API_KEY="la_tua_gemini_api_key"

# Opzionali (se omessi, l'app usa il motore finanziario integrato con cache)
FINNHUB_API_KEY=""
TWELVEDATA_API_KEY=""
```

### 3. Installare le Dipendenze
```bash
npm ci
```
`npm ci` installa esattamente le versioni registrate in `package-lock.json`, senza modificarlo. Usa `npm install` solo quando devi aggiornare intenzionalmente le dipendenze (riscrive il lockfile).

> Nota: nel repository è presente anche `bun.lock`, mantenuto intenzionalmente. L'installazione di riferimento resta `npm ci` con `package-lock.json`.

### 4. Avviare l'Applicazione in Locale
```bash
npm run dev
```
L'applicazione sarà accessibile all'indirizzo: **`http://localhost:3000`**.

Lo scan di mercato in background parte da solo all'avvio del server: un primo giro dopo 15 secondi e poi a intervalli regolari (`server.ts:3493-3502`). Per disattivarlo imposta `DISABLE_AUTO_MARKET_SCAN=true` nell'ambiente; con `NODE_ENV=test` è già spento. Il default, senza variabili, è scan attivo.

Con `SHADOW_V1_LIVE_AUTOFILL=1` (spento di default) il server espone anche `POST /api/shadow/v1-live/collect`, protetto da `x-api-key`: uno scheduler esterno lo chiama e il giro riempie con il backfill Yahoo le barre mancanti dei mercati aperti, salta i ticker già freschi, fa un solo flush di `bars.json` e aggiorna `artifacts/shadow_v1_live/autofill_heartbeat.json`. Una seconda chiamata mentre il giro è in corso riceve 409. A flag spento la route non esiste e non si legge né si scrive nulla. Le barre raccolte finiscono anche nell'archivio durevole Firestore `_system/shadow_v1_live/bars` (un documento per ticker, finestra completa): il giro lo legge prima di decidere la freschezza e vi scrive i soli ticker raccolti, così una barra presa da un'istanza è visibile al resolver delle altre e sopravvive a un riavvio (senza Firestore configurato l'archivio è un no-op e resta `bars.json`). La scrittura non sovrascrive il documento ma ne legge il contenuto e unisce le barre per timestamp (in transazione Firestore quando l'adapter la espone): due istanze che raccolgono finestre sovrapposte non si cancellano le barre a vicenda, e `updatedAt` resta il più recente dei due. Se la transazione fallisce o va in timeout il giro dell'autofill risulta `failed` con l'errore dell'archivio (senza Firestore configurato l'archivio resta un no-op e il giro può restare `ok`). La definizione del job che chiama il giro ogni 10 minuti sta in `deploy/cloud-scheduler/shadow-v1-live-collect.json` (nome, schedule, uri, deadline, body e header in un solo posto), e `scripts/create_cloud_scheduler_autofill.sh` la legge e crea (o aggiorna) il job, prendendo `x-api-key` da Secret Manager dopo due controlli preventivi (il secret esiste e non è vuoto; la route risponde 401 a una POST senza chiave, mentre un 404 significa flag spento). `LOCATION` è obbligatorio: la definizione non ha una regione di default e un job nella regione sbagliata non chiamerebbe il servizio. Con `VERIFY_KEY=1`, facoltativo, prova anche che la chiave del secret sia accettata con una POST autenticata: serve perché quella chiamata esegue un giro reale (scarica barre, scrive archivio e heartbeat), quindi non è attiva di default; un timeout (curl 28 / status 000) avvisa e lascia creare il job, perché un giro lento non dice nulla sulla chiave. Finito di creare o aggiornare, lo script rilegge il job e usa lo stesso confronto della diagnostica: dichiara se `schedule`, `uri` e `attemptDeadline` sono quelli della definizione e, se non lo sono, esce con errore invece di lasciare in piedi un job diverso da quello scritto nel repository. Per chiudere la verifica in un colpo solo c'è `scripts/diagnose_cloud_scheduler_autofill.sh`: riporta se il job esiste, quando è partito e se i suoi `schedule`, `uri` e `attemptDeadline` corrispondono alla definizione JSON (se divergono lo dice riga per riga e invita a rilanciare lo script di creazione, che è l'unico modo per allinearli), poi se il secret c'è, se la route risponde 401 senza chiave, se la chiave è accettata e quanto è vecchio l'heartbeat con l'ultima barra; segnala esplicitamente l'heartbeat fermo oltre i 20 minuti (due cadenze da 10), invece di lasciare il giudizio a chi legge l'età (`SKIP_KEY=1` la tiene in sola lettura, senza eseguire un giro; l'ultima barra deve cadere entro una finestra mobile di `BAR_MAX_AGE_DAYS` giorni, default 7, mentre `CUTOFF_DATE` riporta il controllo a una data fissa): nessun deploy, nessuna CI e nessun avvio del server lo creano, quindi finché non lo si esegue le barre restano ferme all'ultima raccolta anche con l'archivio durevole.

**Feed notizie.** Con `NEWS_INGEST=1` (spento di default) esiste `POST /api/news/refresh`: un giro legge le fonti gratuite senza chiave — eMarket Storage SDIR (comunicati price sensitive), Teleborsa, Google News IT/EN per nome azienda, Yahoo Finance per simbolo e ANSA Economia — scarta gli articoli oltre 72 ore o fuori ticker, raggruppa quelli che raccontano lo stesso fatto e scrive una scheda per ticker nell'archivio durevole (`_system/news_v1` su Firestore, un file per ticker se Firestore non c'è). La scrittura è un merge dentro una transazione Firestore, come per le barre: due istanze che raccolgono lo stesso ticker aggiungono entrambe le notizie invece di sovrascrivere la lista, e un fatto già archiviato non viene riscritto. Ogni evento porta la direzione `bullish`/`bearish`/`neutral` con forza 1-3 e lo stato di conferma: `confirmed` se c'è un comunicato ufficiale, un'agenzia primaria o due fonti distinte, `rumor` se il testo è al condizionale o attribuito a fonti anonime, `single_source` altrimenti; la conferma dipende solo dalle fonti. La classificazione è deterministica (parole ed eventi riconosciuti) e, se c'è `OPENROUTER_API_KEY`, il giro la corregge con una chiamata in blocco, una volta sola per articolo, con cache: sotto 0,55 di confidenza resta la regola deterministica e l'AI non può mai promuovere un rumor. Le chiamate passano dal budget LLM condiviso (una unità per blocco, come gli altri endpoint AI) e hanno due tetti: uno per giro, `NEWS_LLM_MAX_CALLS_PER_RUN` (default 4, cioè i 40 articoli del giro), e uno orario, `NEWS_LLM_MAX_CALLS_PER_HOUR` (default 12, tre giri completi), su una finestra condivisa fra i giri e fra le istanze: il budget del job si apre con una chiave fissa (`news-refresh-job`), quindi il documento Firestore transazionale conta anche i refresh lanciati a mano, e il registro locale resta il ripiego quando Firestore non risponde. Oltre un tetto, o a budget esaurito, le notizie restano con l'etichetta deterministica e le classifica il giro dopo. `GET /api/news/status` è la diagnostica in sola lettura della quota oraria: riporta `used`, `limit`, `remaining`, quando si libera il primo posto (`resetsAtMs`) e la fonte del conteggio (`shared` è il documento Firestore, uguale per tutte le istanze; `local` è il registro della sola istanza, usato quando Firestore non risponde). Sempre da `/api/news/status` arriva `lastRun`: l'ora dell'ultimo giro (`atMs`, `ageMs`, `staleMs`, `source`). Viene dall'archivio condiviso, cioè dal `updatedAtMs` più recente delle schede `_system/news_v1`, quindi vale per tutte le istanze; solo se l'archivio è vuoto o non risponde ricade sul file `artifacts/news/heartbeat.json` della singola istanza, e lo dichiara con `source: "heartbeat"`. Oltre `staleMs` (tre cadenze) il giro è da considerare fermo. Anche `lastRun` resta in cache per la stessa finestra (`NEWS_STATUS_CACHE_MS`): un polling ravvicinato non rilegge tutte le schede, e l'età viene ricalcolata a ogni risposta. Non chiama il modello e non consuma quota. La lettura resta in cache per pochi secondi (`NEWS_STATUS_CACHE_MS`, default 5000; `0` spegne la cache), e le richieste concorrenti condividono la stessa lettura: ripetere lo script o fare polling non apre una transazione Firestore per ogni chiamata. Un errore non resta in cache. La stessa cache la usa il giro: prima di aprire una prenotazione guarda la copia fresca, e se dice che l'ora è chiusa non apre transazioni che Firestore rifiuterebbe; dopo un consumo la copia sale di uno. La prenotazione resta però la transazione autorevole, perché un permesso deciso da una cache vecchia lascerebbe due giri prendere lo stesso posto. `GET /api/news/feed?tickers=ISP.MI,ENI.MI` legge solo l'archivio (nessuna rete, nessuna notizia inventata) e alimenta la sezione «Notizie in tempo reale» e il chip ↑/↓/=/numero nella tabella dei candidati. Il job che chiama il refresh ogni 5 minuti in orario di mercato sta in `deploy/cloud-scheduler/news-refresh.json` e si crea con `scripts/create_cloud_scheduler_news.sh` (secret `news-api-key` allineato a `VALID_API_KEYS`). Per capire perché il feed non si riempie c'è `scripts/diagnose_cloud_scheduler_news.sh`, in sola lettura: dice se il job esiste ed è attivo, quando è partito l'ultimo tentativo e con quale codice HTTP (con la spiegazione del codice), se `schedule`, `uri` e `attemptDeadline` corrispondono alla definizione — e in caso di deriva invita a rilanciare lo script di creazione — e se la route risponde 401 senza chiave, cioè se `NEWS_INGEST=1` è acceso sul servizio. Controlla anche il secret `news-api-key`: se esiste, se ha una versione non vuota e se la sua chiave compare fra i `VALID_API_KEYS` del servizio (il nome del servizio si ricava da `APP_URL`, oppure si passa con `SERVICE=...`). Dalla stessa configurazione legge anche `NEWS_INGEST` e dice se vale `1`: un flag a `0` o assente spiega il 404 senza dedurlo dalla route. Così una 401 si spiega subito (chiave sbagliata, non flag spento) e un 404 ha la sua causa scritta. Il valore della chiave non viene mai stampato, solo la lunghezza; il confronto avviene in memoria. Non firma richieste autenticate, non esegue un giro e non consuma quota AI: l'unica chiamata di rete è la POST senza chiave. `scripts/diagnose_news_all.sh` unisce i due controlli in un solo comando in sola lettura: stampa la sezione del job (stato, deriva, ultimo tentativo, secret, chiave contro `VALID_API_KEYS`, `NEWS_INGEST`, 401 della route) e quella del feed (heartbeat, quota oraria, notizie per ticker), poi chiude con i passi da fare in ordine di causa, compreso l'ultimo tentativo fallito con il codice HTTP e l'indicazione della causa probabile (401 = chiave, 404 = flag), il giro del servizio fermo, letto da `lastRun` di `/api/news/status` (il file locale conta solo quando quel dato manca), con i minuti e il comando per rilanciarlo, e la quota AI chiusa o quasi chiusa con il consiglio di alzare `NEWS_LLM_MAX_CALLS_PER_HOUR`. Il controllo di `NEWS_INGEST` è esatto: solo `1` vale come acceso, non `12` o `10`. I due script singoli restano validi e funzionanti. `scripts/diagnose_news_feed.sh` legge l'heartbeat `artifacts/news/heartbeat.json` come dettaglio locale; con `APP_URL` prende però l'ora dell'ultimo giro da `/api/news/status` (`ultimo giro (servizio): … min fa, archivio condiviso`) e avvisa quando i giri del servizio sono fermi oltre tre cadenze, poi riassume il feed per ticker e in ogni caso mostra la quota oraria del job (`5/12 chiamate AI, 7 restanti, si libera un posto alle HH:MM UTC`), avvisando quando è quasi chiusa o chiusa: con `APP_URL` legge `/api/news/status` (store condiviso), senza legge `artifacts/ai_llm_budget.json` e dichiara che il numero riguarda solo quell'istanza. I quattro passi su un progetto reale stanno in `scripts/run_news_check.sh`: crea o aggiorna il job, lancia un giro a mano, rilegge stato e ultimo tentativo, poi esegue la diagnostica completa, e scrive tutto in un solo log (`news_job_check.log` di default, già ignorato da git). Vuole `PROJECT_ID`, `LOCATION` e `APP_URL`; al posto di `APP_URL` accetta `SERVICE=nome-servizio` e ricava l'URL da `gcloud run services describe`. Se non ha né l'uno né l'altro si ferma con un messaggio, invece di prendere il primo servizio della lista. Nessun deploy, nessuna CI e nessun avvio del server creano il job: finché non lo si lancia, il feed mostra solo quello che l'archivio ha già.

### 5. Compilazione per la Produzione
```bash
npm run build
```

---

## 🛠️ Stack Tecnologico

| Componente | Tecnologia | Ruolo |
|---|---|---|
| **Frontend** | React 19 + TypeScript | Interfaccia utente interattiva e tipizzata |
| **Styling** | Tailwind CSS v4 | Design moderno in dark mode istituzionale |
| **Backend & Proxy** | Node.js + Express + tsx | Proxy server per dati di mercato, RSS e AI |
| **AI Engine** | Google Gemini 3.8 Flash (`@google/genai`) | Valutazione rigorosa del catalizzatore e rischi |
| **PWA & Offline** | `vite-plugin-pwa` + Workbox | Installazione desktop/mobile e auto-update |
| **Icone** | Lucide React | Iconografia tecnica di borsa |

---

## 👨‍💻 Sviluppatore & Creator

### **Christian Battistoni**
*AI Orchestrator • AI Prompt Engineer • Vibe Coding Specialist*

Specializzato nella progettazione e realizzazione di applicazioni software ad alte prestazioni attraverso metodologie avanzate di **Vibe Coding**, orchestrazione di agenti AI, integrazione di Large Language Models (LLM) di ultima generazione e sistemi quantitativi in tempo reale.

- 🌐 **Specializzazioni**:
  - Full-Stack Vibe Coding & Rapid Prototyping
  - AI Orchestration & Multi-Model Workflow Architecture
  - Advanced Prompt Engineering & Structured Reasoning
  - FinTech & Quantitative Intraday Systems
  - Progressive Web Applications (PWA) & Cloud Deployments
- ✉️ **Contatto Diretto Email**: [christian.battistoni.eu@gmail.com](mailto:christian.battistoni.eu@gmail.com)

> 💡 *All'interno dell'applicazione è presente un pulsante interattivo **"Creator & Info"** con modulo di contatto diretto per richiedere collaborazioni, sviluppo di soluzioni personalizzate con Vibe Coding o informazioni tecniche sui progetti.*

---

## 📜 Licenza

Questo progetto è distribuito sotto licenza **MIT**. Consulta il file `LICENSE` per ulteriori dettagli.

---

## 🗄️ Variabili d'Ambiente Firestore

Solo nomi e punto di lettura nel codice: nessun valore, nessun segreto. I valori si impostano in `.env` (locale) o nell'ambiente del deploy.

| Variabile | Letta in |
|---|---|
| `FIREBASE_PROJECT_ID` | `server.ts` (`firebaseProjectId`) |
| `GOOGLE_CLOUD_PROJECT` | `server.ts` (`firebaseProjectId`) |
| `GCLOUD_PROJECT` | `server.ts` (`firebaseProjectId`) |
| `VITE_FIREBASE_PROJECT_ID` | `server.ts` (`firebaseProjectId`), `src/services/firebaseSync.ts` (`projectId`) |
| `FIRESTORE_DATABASE_ID` | `server.ts` (`firebaseDatabaseId`) |
| `AI_MEMORY_SYSTEM_UID` | `server.ts` (`AI_MEMORY_SYSTEM_UID`) |
| `VITE_FIREBASE_API_KEY` | `src/services/firebaseSync.ts` (`apiKey`) |
| `VITE_FIRESTORE_DATABASE_ID` | `src/services/firebaseSync.ts` (`databaseId`) |

Note di comportamento:

- **Project id**: vale il primo valore non vuoto della catena `FIREBASE_PROJECT_ID` → `GOOGLE_CLOUD_PROJECT` → `GCLOUD_PROJECT` → `VITE_FIREBASE_PROJECT_ID` in `server.ts`. Se resta vuoto, `firebaseAdminApp` non viene inizializzato.
- **Database id**: `server.ts` parte da `FIRESTORE_DATABASE_ID` o `(default)`; legge `firebase-applet-config.json` (se il file esiste) e usa `firestoreDatabaseId` come fallback, con la variabile d'ambiente che resta prioritaria.
- **Credenziali Admin SDK**: non sono lette dal codice. `initializeFirebaseAdminApp({ projectId }, 'intraday-radar-auth')` in `server.ts` usa le Application Default Credentials dell'SDK.
- **`AI_MEMORY_SYSTEM_UID`** (default `system`) determina il documento della memoria AI tramite `AI_MEMORY_FIRESTORE_PATH`: `users/<uid>/ai_specialization_memory/current`.
- Le variabili `VITE_*` sono lette anche dal client (`src/services/firebaseSync.ts`); le altre solo dal server.
