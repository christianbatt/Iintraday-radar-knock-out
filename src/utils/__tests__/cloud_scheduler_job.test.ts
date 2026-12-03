/**
 * Test della definizione del job Cloud Scheduler della raccolta barre.
 *
 * Non crea nulla e non chiama gcloud: controlla che nome, schedule, uri,
 * deadline e body vivano solo in `deploy/cloud-scheduler/*.json`, che lo
 * script li legga da lì invece di ripeterli, che la chiave non sia nel repo, e
 * che nessun deploy/CI lo esegua (il job resta spento finché non lo si crea a
 * mano).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  SHADOW_V1_LIVE_AUTOFILL_CADENCE_MS,
  SHADOW_V1_LIVE_AUTOFILL_PATH,
} from '../../server/shadowV1LiveAutofill';

const DEFINITION_DIR = path.join(process.cwd(), 'deploy', 'cloud-scheduler');
const DEFINITION_PATH = path.join(DEFINITION_DIR, 'shadow-v1-live-collect.json');
const SCRIPT_PATH = path.join(process.cwd(), 'scripts', 'create_cloud_scheduler_autofill.sh');
const CI_PATH = path.join(process.cwd(), '.github', 'workflows', 'param-sync-test.yml');

interface JobDefinition {
  name: string;
  description: string;
  schedule: string;
  timeZone: string;
  attemptDeadline: string;
  httpTarget: {
    uri: string;
    httpMethod: string;
    headers: Record<string, string>;
    body: string;
  };
}

function readDefinition(): JobDefinition {
  return JSON.parse(fs.readFileSync(DEFINITION_PATH, 'utf8')) as JobDefinition;
}

test('job scheduler: una sola definizione, ogni 10 minuti sulla route di raccolta', () => {
  const files = fs.readdirSync(DEFINITION_DIR);
  assert.deepEqual(files, ['shadow-v1-live-collect.json'], 'una sola definizione, nessun doppione');

  const minutes = SHADOW_V1_LIVE_AUTOFILL_CADENCE_MS / 60_000;
  assert.equal(minutes, 10, "lo scheduler gira alla cadenza attesa dall'autofill");

  const definition = readDefinition();
  assert.equal(definition.schedule, `*/${minutes} * * * *`);
  assert.equal(definition.timeZone, 'UTC');
  assert.equal(definition.attemptDeadline, '180s');
  assert.equal(definition.httpTarget.httpMethod, 'POST');
  assert.ok(definition.name.endsWith('/jobs/shadow-v1-live-collect'));
  assert.equal(definition.httpTarget.uri, `${'${APP_URL}'}${SHADOW_V1_LIVE_AUTOFILL_PATH}`);
  assert.deepEqual(Object.keys(definition.httpTarget.headers).sort(), [
    'Content-Type',
    'x-api-key',
  ]);
  // Il valore della chiave non può stare nel repo: solo il riferimento al
  // secret, che lo script risolve al momento della creazione.
  assert.equal(definition.httpTarget.headers['x-api-key'], '${SHADOW_V1_LIVE_API_KEY}');
  assert.equal(definition.httpTarget.body, 'e30=', 'base64 di {}');
});

test('job scheduler: lo script legge nome, schedule, uri e deadline dalla definizione', () => {
  const script = fs.readFileSync(SCRIPT_PATH, 'utf8');
  const definition = readDefinition();

  // Nessun valore duplicato: gli stessi campi esistono solo nel JSON.
  assert.ok(!script.includes(definition.schedule), 'schedule non ripetuta nello script');
  assert.ok(
    !script.includes(SHADOW_V1_LIVE_AUTOFILL_PATH),
    'la route non è ripetuta nello script'
  );
  assert.ok(!script.includes(definition.attemptDeadline), 'deadline non ripetuta nello script');
  assert.ok(!script.includes(definition.description), 'descrizione non ripetuta nello script');
  assert.ok(
    !script.includes('jobs/shadow-v1-live-collect'),
    'il nome del job non è ripetuto nello script'
  );

  // E li legge davvero, invece di inventarli.
  assert.match(script, /JOB_ID="\$\(read_def name\)"/);
  assert.match(script, /SCHEDULE="\$\(read_def schedule\)"/);
  assert.match(script, /URI_TEMPLATE="\$\(read_def httpTarget\.uri\)"/);
  assert.match(script, /URI="\$\{URI_TEMPLATE\//, "l'uri sostituisce solo ${APP_URL}");
  assert.match(script, /DEADLINE="\$\(read_def attemptDeadline\)"/);
  assert.match(script, /DESCRIPTION="\$\(read_def description\)"/);
  assert.match(script, /--attempt-deadline="\$DEADLINE"/);
  assert.match(script, /--schedule="\$SCHEDULE"/);
});

test('job scheduler: la chiave arriva da Secret Manager e il dry-run non la stampa', () => {
  const script = fs.readFileSync(SCRIPT_PATH, 'utf8');
  assert.match(script, /gcloud secrets versions access latest --secret="\$SECRET_NAME"/);
  assert.match(script, /--headers="Content-Type=application\/json,x-api-key=\$\{API_KEY\}"/);
  assert.match(script, /DRY_RUN="\$\{DRY_RUN:-0\}"/);
  assert.match(script, /API_KEY="<x-api-key dal secret>"/, 'dry-run senza lettura del secret');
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
  assert.ok(!server.includes('scheduler jobs create'), "l'avvio del server non crea il job");
});
