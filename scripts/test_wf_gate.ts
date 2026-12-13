/**
 * scripts/test_wf_gate.ts — Task 3.6 (Sprint 3): il gate walk-forward si puo' provare.
 *
 * Cosa fa: salva il contenuto di artifacts/ai_payoff.json, scrive una versione
 * finta con anyPositiveK = true (cosi' `train()` supera il primo controllo),
 * importa `train` da ai_cycle e verifica che il gate walk-forward fermi il
 * percorso prima di qualunque proposta di parametri.
 *
 * Il file di payoff viene ripristinato sempre, anche se il test fallisce.
 *
 * Uso: npx tsx scripts/test_wf_gate.ts
 */
import { existsSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const PAYOFF = join(process.cwd(), 'artifacts', 'ai_payoff.json');

const original = existsSync(PAYOFF) ? readFileSync(PAYOFF, 'utf8') : null;

try {
  writeFileSync(
    PAYOFF,
    `${JSON.stringify({ anyPositiveK: true, bestK: 1, bestMean: 0.1, mockedBy: 'test_wf_gate' }, null, 2)}\n`
  );

  const { train } = await import('./ai_cycle');
  const result = await train();

  if (result.trained !== false) {
    throw new Error(`il gate non ha fermato train(), ottenuto trained=${String(result.trained)}`);
  }
  if (typeof result.verdict !== 'string' || !result.verdict.startsWith('walk-forward-failed')) {
    throw new Error(`verdetto inatteso: ${String(result.verdict)}`);
  }
  console.log(`GATE: train() fermato dal walk-forward -> ${result.verdict}`);
  console.log('TEST WF GATE: PASS');
} finally {
  if (original === null) {
    rmSync(PAYOFF, { force: true });
  } else {
    writeFileSync(PAYOFF, original);
  }
}
