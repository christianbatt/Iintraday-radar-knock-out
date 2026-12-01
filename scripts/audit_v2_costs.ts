/**
 * Audit V2 — ventaglio dei costi e break-even.
 *
 * Non stima un edge nuovo: prende i record V2 gia' raccolti (`rGross`,
 * `varSpreadR`, `totalFrictionR`) e mostra come cambia il risultato netto al
 * variare di commissioni e spread. Obiettivo: capire se il segno del netto e'
 * una proprieta' del motore o un artefatto di UN'assunzione sui costi.
 *
 * Decomposizione usata (quella scritta dal motore):
 *   totalFrictionR = varSpreadR (spread + certificato) + FEE_ROUNDTRIP_EUR / rischio
 * quindi la quota commissioni e' totalFrictionR - varSpreadR e si puo' riscalare
 * su rischi e fee diverse senza rifare il motore.
 *
 * Uso: npm run audit:v2-costs [-- --variant=control]
 */
import fs from 'node:fs';
import path from 'node:path';
import { loadShadowV2Records } from '../src/server/shadowV2Collector';
import { SHADOW_V2_HYPOTHESES, shadowV2VariantIdOf, type ShadowV2Record } from '../src/knowledge/shadowV2';

const RISKS_EUR = [10, 25, 50] as const;
const SPREAD_MULTIPLIERS = [0.5, 1, 2] as const;
const DEFAULT_FEE_ROUNDTRIP_EUR = SHADOW_V2_HYPOTHESES.FEE_ROUNDTRIP_EUR;

function argValue(name: string, fallback: string): string {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
}

function mean(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  return values.reduce((a, b) => a + b, 0) / values.length;
}

function round(value: number | null, digits = 4): number | null {
  return value == null ? null : +value.toFixed(digits);
}

interface Decomposed {
  record: ShadowV2Record;
  rGross: number;
  spreadR: number;
  feeRoundtripRAt10: number;
}

function decompose(records: readonly ShadowV2Record[]): Decomposed[] {
  const out: Decomposed[] = [];
  for (const record of records) {
    if (record.status !== 'RESOLVED') continue;
    if (record.rGross == null || record.varSpreadR == null || record.totalFrictionR == null) continue;
    if (!Number.isFinite(record.rGross) || !Number.isFinite(record.varSpreadR)) continue;
    if (!Number.isFinite(record.totalFrictionR)) continue;
    const feeRoundtripRAt10 = record.totalFrictionR - record.varSpreadR;
    if (feeRoundtripRAt10 < -0.02) continue; // decomposizione incoerente: non si aggiusta a mano
    out.push({
      record,
      rGross: record.rGross,
      spreadR: Math.max(0, record.varSpreadR),
      feeRoundtripRAt10: Math.max(0, feeRoundtripRAt10),
    });
  }
  return out;
}

function netR(item: Decomposed, riskEur: number, feeRoundtripEur: number, spreadMultiplier: number): number {
  const feeR = feeRoundtripEur / riskEur;
  return item.rGross - item.spreadR * spreadMultiplier - feeR;
}

function main(): void {
  const variantId = argValue('variant', 'control');
  const signalsPath = path.join(process.cwd(), 'artifacts', 'shadow_v2', 'signals.jsonl');
  const all = loadShadowV2Records(signalsPath);
  const scoped = all.filter((r) => shadowV2VariantIdOf(r) === variantId);
  const items = decompose(scoped);

  if (items.length === 0) {
    console.error(`Nessun record ${variantId} con costi decomposti in ${signalsPath}.`);
    process.exit(1);
  }

  const impliedFeePerSide = items.map((i) => (i.feeRoundtripRAt10 / 2) * 10);
  const grossMean = mean(items.map((i) => i.rGross));
  const spreadMean = mean(items.map((i) => i.spreadR));

  const table = RISKS_EUR.flatMap((riskEur) =>
    SPREAD_MULTIPLIERS.map((spreadMultiplier) => {
      const nets = items.map((i) => netR(i, riskEur, DEFAULT_FEE_ROUNDTRIP_EUR, spreadMultiplier));
      const meanNet = mean(nets);
      // Fee di round-trip che azzera il netto medio con questo spread.
      const breakEvenRoundtripEur =
        riskEur * (mean(items.map((i) => i.rGross - i.spreadR * spreadMultiplier)) ?? 0);
      return {
        riskEur,
        feeRoundtripEur: DEFAULT_FEE_ROUNDTRIP_EUR,
        spreadMultiplier,
        n: nets.length,
        meanRGross: round(mean(items.map((i) => i.rGross))),
        meanSpreadR: round(mean(items.map((i) => i.spreadR))),
        meanRNet: round(meanNet),
        sumRNet: round(nets.reduce((a, b) => a + b, 0), 3),
        winRatePct:
          meanNet == null
            ? null
            : round((nets.filter((v) => v > 0).length / nets.length) * 100, 1),
        breakEvenFeeRoundtripEur: round(breakEvenRoundtripEur, 2),
        breakEvenFeePerSideEur: round(breakEvenRoundtripEur / 2, 2),
      };
    })
  );

  const baseAt50 = table.find((t) => t.riskEur === 50 && t.spreadMultiplier === 1);
  const breakEvenAt50 = baseAt50?.breakEvenFeePerSideEur ?? null;

  const report = {
    version: 1,
    generatedAt: new Date().toISOString(),
    variantId,
    source: path.relative(process.cwd(), signalsPath),
    population: {
      recordsInFile: all.length,
      recordsForVariant: scoped.length,
      usedWithDecomposedCosts: items.length,
      excluded: scoped.length - items.length,
      sessions: new Set(items.map((i) => i.record.sessionDate)).size,
      note: 'Solo record RESOLVED con rGross/varSpreadR/totalFrictionR finiti; nessun ricalcolo del motore.',
    },
    assumptions: {
      feeBasis: `fee round-trip ${DEFAULT_FEE_ROUNDTRIP_EUR} € (${SHADOW_V2_HYPOTHESES.FEE_ROUNDTRIP_EUR} € nel motore, 2 € per lato)`,
      spread: 'varSpreadR del motore (proxy Corwin-Schultz + spread certificato KO), riscalato 0,5x / 1x / 2x',
      decomposition: 'totalFrictionR - varSpreadR = quota commissioni, riscalata per rischio (fee in R = fee € / rischio €)',
      impliedFeePerSideEur: {
        median: round(
          (() => {
            const s = [...impliedFeePerSide].sort((a, b) => a - b);
            return s[Math.floor(s.length / 2)];
          })(),
          2
        ),
        min: round(Math.min(...impliedFeePerSide), 2),
        max: round(Math.max(...impliedFeePerSide), 2),
      },
      grossMean: round(grossMean),
      spreadMean: round(spreadMean),
    },
    table,
    reading: {
      breakEvenFeePerSideAt50Eur: breakEvenAt50,
      verdict:
        breakEvenAt50 == null
          ? 'Break-even non calcolabile.'
          : breakEvenAt50 <= 0
            ? 'Con lo spread del motore il lordo non copre nemmeno lo spread: nessuna fee rende il netto positivo.'
            : `A rischio 50 € e spread del motore il netto resta positivo finche' la fee per lato non supera ${breakEvenAt50} €.`,
      honestLimit:
        'Lo spread e il suo raddoppio/dimezzamento sono un intervallo, non una misura: senza quotazioni reali il livello del netto resta un\'ipotesi. Il confronto tra varianti V2 resta valido perche\' condividono lo stesso bias.',
    },
  };

  const outDir = path.join(process.cwd(), 'artifacts', 'audit');
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, `shadow-v2-costs-${new Date().toISOString().slice(0, 10)}.json`);
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n', 'utf8');

  console.log(`V2 cost audit — variante ${variantId} · ${items.length} record (${report.population.sessions} sessioni)`);
  console.log(
    `lordo medio ${round(grossMean)}R · spread medio ${round(spreadMean)}R · fee implicita per lato ${report.assumptions.impliedFeePerSideEur.median} € (min ${report.assumptions.impliedFeePerSideEur.min} / max ${report.assumptions.impliedFeePerSideEur.max})\n`
  );
  console.log('rischio  spreadx  n   netto medio   somma     win%   fee break-even/lato');
  for (const row of table) {
    console.log(
      `${String(row.riskEur).padStart(6)}  ${String(row.spreadMultiplier).padStart(6)}x  ${String(row.n).padStart(3)}  ` +
        `${String(row.meanRNet).padStart(12)}  ${String(row.sumRNet).padStart(8)}  ` +
        `${String(row.winRatePct).padStart(5)}  ${String(row.breakEvenFeePerSideEur).padStart(10)} €`
    );
  }
  console.log(`\n${report.reading.verdict}`);
  console.log(`limite dichiarato: ${report.reading.honestLimit}`);
  console.log(`report: ${path.relative(process.cwd(), outPath)}`);
}

main();
