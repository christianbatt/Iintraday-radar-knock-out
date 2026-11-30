/**
 * STALENESS_USE_MARKET_TS — Passo H-bis / I2b.
 *
 * 'on' (default):  G13 legge `quote.marketTs`, cioe' il tempo di mercato
 *                  dichiarato dal feed. Cosi' il gate puo' scattare su un feed
 *                  in ritardo (Yahoo EU e' a 15 minuti contrattuali).
 * 'off'           : comportamento storico, bit-identico alla versione con il
 *                  flag spento: G13 legge `quote.timestamp`, cioe' l'orario di
 *                  risposta del server, che e' sempre "adesso" e non puo'
 *                  accorgersi di un feed fermo.
 *
 * Acceso il 30/11/2026: con 'off' G13 non poteva fallire per un feed vecchio
 * (`0.0 min` sempre), quindi la soglia di freschezza era decorativa. Se il feed
 * non espone `marketTs`, il calcolatore ricade sul timestamp senza inventare
 * un tempo di mercato.
 *
 * Non e' un interruttore di soglie: le soglie restano in tradingParams.ts.
 * Do not change without a reviewed commit.
 */
export const STALENESS_USE_MARKET_TS: 'on' | 'off' = 'on';
