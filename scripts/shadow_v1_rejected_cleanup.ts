/**
 * PULIZIA DELLA POPOLAZIONE CONTROFATTUALE `rejected.jsonl` (punto 1 del piano).
 *
 * Le 20 righe registrate fino al 30/11/2026 sono tutte bloccate da G2 (dati
 * insufficienti: ORB assente) e hanno uno stop artificiale allo 0,200%, cioe' un
 * micro-stop che non esiste sul mercato e che si chiude nella stessa candela.
 * Non sono setup reali: entrano nella calibrazione come `SCARTO` e nel costo per
 * riga, falsando entrambi.
 *
 * Il codice non le produce piu' (`classifyRejectedCandidate` scarta G2 e i setup
 * senza ORB); questo script toglie quelle gia' su disco e scrive un report con
 * gli id rimossi, cosi' la pulizia e' verificabile e non silenziosa.
 *
 * - sola lettura tranne `rejected.jsonl` e il report;
 * - niente stime: si rimuovono solo righe con un motivo dichiarato.
 *
 * Uso: npx tsx scripts/shadow_v1_rejected_cleanup.ts [--dry-run]
 */

import fs from 'node:fs';
import path from 'node:path';

const REJECTED_PATH = path.join(process.cwd(), 'artifacts', 'shadow_v1_live', 'rejected.jsonl');
const REPORT_PATH = path.join(process.cwd(), 'artifacts', 'audit', 'rejected-cleanup-2026-12-01.json');
/** Sotto il 10% di distanza entry-stop non e' un setup ORB: e' il fallback STOP_BUF. */
const MIN_STOP_PCT = 0.1;

interface Row {
  id?: unknown;
  ticker?: unknown;
  status?: unknown;
  blockedGates?: unknown;
  entryLevel?: unknown;
  stopLossLevel?: unknown;
  r?: unknown;
}

function stopPct(row: Row): number | null {
  if (typeof row.entryLevel !== 'number' || typeof row.stopLossLevel !== 'number') return null;
  if (!(row.entryLevel > 0)) return null;
  return Math.abs(row.entryLevel - row.stopLossLevel) / row.entryLevel;
}

function main(): number {
  const dryRun = process.argv.includes('--dry-run');
  if (!fs.existsSync(REJECTED_PATH)) {
    console.log('rejected.jsonl assente: niente da pulire.');
    return 0;
  }
  const rows = fs
    .readFileSync(REJECTED_PATH, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Row);

  const kept: Row[] = [];
  const removed: Array<{ id: string; ticker: string; reasons: string[] }> = [];

  for (const row of rows) {
    const gates = Array.isArray(row.blockedGates) ? row.blockedGates.map(String) : [];
    const pct = stopPct(row);
    const reasons: string[] = [];
    if (gates.includes('G2')) reasons.push('G2_DATI_INSUFFICIENTI');
    if (pct !== null && pct * 100 < MIN_STOP_PCT) reasons.push(`stop_${(pct * 100).toFixed(3)}pct`);
    if (reasons.length === 0) {
      kept.push(row);
      continue;
    }
    removed.push({
      id: typeof row.id === 'string' ? row.id : String(row.id ?? '?'),
      ticker: typeof row.ticker === 'string' ? row.ticker : '?',
      reasons,
    });
  }

  const report = {
    version: 1,
    generatedAt: new Date().toISOString(),
    dryRun,
    rule: {
      remove:
        'righe con G2 (dati insufficienti, ORB assente) o con distanza entry-stop < 0,10% (fallback STOP_BUF, non un setup)',
      why:
        'senza ORB i livelli non sono reali: entry = price e stop = price*(1-0,002) e lo stop si chiude nella stessa candela. Non sono scarti da studiare.',
      code:
        'src/server/shadowV1LiveRejected.ts: classifyRejectedCandidate non registra piu' + "'" + ' queste righe.',
    },
    totals: { before: rows.length, kept: kept.length, removed: removed.length },
    removed,
  };

  fs.mkdirSync(path.dirname(REPORT_PATH), { recursive: true });
  fs.writeFileSync(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  if (!dryRun) {
    const text = kept.map((row) => JSON.stringify(row)).join('\n');
    fs.writeFileSync(REJECTED_PATH, kept.length > 0 ? `${text}\n` : '', 'utf8');
  }

  console.log(
    `${dryRun ? '[dry-run] ' : ''}rejected: ${rows.length} -> ${kept.length} (rimosse ${removed.length})`
  );
  for (const entry of removed) console.log(`  - ${entry.id} ${entry.reasons.join(',')}`);
  console.log(`report: ${path.relative(process.cwd(), REPORT_PATH)}`);
  return 0;
}

process.exitCode = main();
