/**
 * Test della definizione del job Cloud Scheduler della raccolta barre.
 *
 * Non crea nulla e non chiama gcloud: controlla che la definizione committata
 * resti allineata alla route e alla cadenza del codice, che la chiave non sia
 * nel repo, e che nessun deploy/CI lo esegua (il job resta spento finché non
 * lo si crea a mano).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  SHADOW_V1_LIVE_AUTOFILL_CADENCE_MS,
  SHADOW_V1_LIVE_AUTOFILL_PATH,
} from '../../server/shadowV1LiveAutofill';

const DEFINITION_PATH = path.join(
  process.cwd(),
  'deploy',
  'cloud-scheduler',
  'shadow-v1-live-collect.yaml'
);
const SCRIPT_PATH = path.join(process.cwd(), 'scripts', 'create_cloud_scheduler_autofill.sh');
const CI_PATH = path.join(process.cwd(), '.github', 'workflows', 'param-sync-test.yml');

test('job scheduler: ogni 10 minuti sulla route di raccolta, senza chiave nel repo', () => {
  const minutes = SHADOW_V1_LIVE_AUTOFILL_CADENCE_MS / 60_000;
  assert.equal(minutes, 10, "lo scheduler gira alla cadenza attesa dall'autofill");

  const definition = fs.readFileSync(DEFINITION_PATH, 'utf8');
  assert.match(definition, new RegExp(`^schedule: "\\*/${minutes} \\* \\* \\* \\*"$`, 'm'));
  assert.match(definition, /^timeZone: UTC$/m);
  assert.match(definition, /^\s*httpMethod: POST$/m);
  assert.ok(
    definition.includes(`${'${APP_URL}'}${SHADOW_V1_LIVE_AUTOFILL_PATH}`),
    'il job chiama la route della raccolta'
  );

  // Il valore della chiave non può stare nel repo: solo il riferimento al
  // secret, che lo script risolve al momento della creazione.
  const keyLines = definition
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('x-api-key:'));
  assert.equal(keyLines.length, 1, "l'header x-api-key compare una sola volta");
  assert.match(
    keyLines[0],
    /^x-api-key: \$\{[A-Z0-9_]+\}$/,
    'x-api-key è un riferimento al secret, non un valore'
  );
});

test('job scheduler: lo script legge la chiave da Secret Manager e non la stampa', () => {
  const script = fs.readFileSync(SCRIPT_PATH, 'utf8');
  assert.match(script, /gcloud secrets versions access latest --secret="\$SECRET_NAME"/);
  assert.match(script, /--headers="Content-Type=application\/json,x-api-key=\$\{API_KEY\}"/);
  assert.match(script, /--http-method=POST/);
  assert.ok(
    script.includes(`API_PATH="${SHADOW_V1_LIVE_AUTOFILL_PATH}"`),
    'lo script usa la stessa route del codice'
  );
  assert.match(script, /DRY_RUN="\$\{DRY_RUN:-0\}"/, 'il dry-run oscura la chiave');
  assert.match(script, /<x-api-key dal secret>/, 'nessuna chiave finisce nel comando stampato');
});

test('job scheduler: nessun deploy o CI lo crea, resta spento finché non lo si lancia', () => {
  const ci = fs.readFileSync(CI_PATH, 'utf8');
  assert.ok(
    !ci.includes('create_cloud_scheduler_autofill'),
    'la CI non crea il job: senza di esso il giro non parte'
  );
  const pkg = fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8');
  assert.ok(
    !pkg.includes('create_cloud_scheduler_autofill'),
    'nessuno script npm crea il job'
  );
  const server = fs.readFileSync(path.join(process.cwd(), 'server.ts'), 'utf8');
  assert.ok(
    !server.includes('scheduler jobs create'),
    "l'avvio del server non crea il job"
  );
});
