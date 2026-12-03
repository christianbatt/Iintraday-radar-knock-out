/**
 * Test della definizione del job Cloud Scheduler della raccolta barre.
 *
 * Nessuna chiamata reale a GCP: un `gcloud` finto nel PATH registra gli
 * argomenti, e i test controllano che nome, schedule, uri, header, retry,
 * deadline e body vivano solo in `deploy/cloud-scheduler/*.json`, che lo
 * script li legga da lì invece di ripeterli e che la chiave non sia nel repo.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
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
  retryConfig: { retryCount: number };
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

function readScript(): string {
  return fs.readFileSync(SCRIPT_PATH, 'utf8');
}

/** Esegue lo script con un `gcloud` finto e ritorna le righe di chiamata. */
function runScriptWithFakeGcloud(env: Record<string, string>): string[] {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scheduler-gcloud-'));
  const logPath = path.join(dir, 'calls.log');
  const fakeGcloud = [
    '#!/usr/bin/env bash',
    'printf "%s\\n" "$*" >> "$GCLOUD_LOG"',
    'if [ "$1 $2 $3 $4" = "secrets versions access latest" ]; then',
    '  printf "fake-key-123\\n"',
    '  exit 0',
    'fi',
    'if [ "$1 $2 $3" = "scheduler jobs describe" ]; then',
    '  exit "${GCLOUD_DESCRIBE_EXIT:-1}"',
    'fi',
    'exit 0',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(dir, 'gcloud'), fakeGcloud, { mode: 0o755 });
  try {
    execFileSync('bash', [SCRIPT_PATH], {
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH ?? ''}`,
        GCLOUD_LOG: logPath,
        ...env,
      },
      encoding: 'utf8',
    });
    return fs
      .readFileSync(logPath, 'utf8')
      .split('\n')
      .filter((line) => line.length > 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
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
  assert.equal(definition.retryConfig.retryCount, 0, 'i retry stanno nella definizione');
});

test('job scheduler: lo script legge tutto dalla definizione e non ripete i valori', () => {
  const script = readScript();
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
  // Header e retry: dalla definizione, non riscritti a mano.
  assert.ok(!script.includes('Content-Type'), "l'header non è riscritto nello script");
  assert.ok(!script.includes('application/json'), "il content type non è riscritto nello script");
  assert.ok(!script.includes('--max-retry-attempts='), 'nessun valore di retry nello script');
  assert.ok(!script.includes('--http-method=POST'), 'nessun metodo HTTP hardcoded');

  // E li legge davvero, invece di inventarli.
  assert.match(script, /JOB_ID="\$\(read_def name\)"/);
  assert.match(script, /SCHEDULE="\$\(read_def schedule\)"/);
  assert.match(script, /URI_TEMPLATE="\$\(read_def httpTarget\.uri\)"/);
  assert.match(script, /URI="\$\{URI_TEMPLATE\//, "l'uri sostituisce solo ${APP_URL}");
  assert.match(script, /HTTP_METHOD="\$\(read_def httpTarget\.httpMethod\)"/);
  assert.match(script, /DEADLINE="\$\(read_def attemptDeadline\)"/);
  assert.match(script, /DESCRIPTION="\$\(read_def description\)"/);
  assert.match(script, /--attempt-deadline="\$DEADLINE"/);
  assert.match(script, /--schedule="\$SCHEDULE"/);
  assert.match(script, /--headers="\$HEADERS"/);
  // Header: unione di `httpTarget.headers` con il riferimento al secret risolto.
  assert.match(script, /def\.httpTarget\.headers/);
  assert.match(script, /replace\("\$\{SHADOW_V1_LIVE_API_KEY\}"/);
  // Retry: i campi di `retryConfig` tradotti nei flag di gcloud.
  assert.match(script, /def\.retryConfig/);
  assert.match(script, /retryCount: "--max-retry-attempts"/);
});

test('job scheduler: la chiave arriva da Secret Manager e il dry-run non la stampa', () => {
  const script = readScript();
  assert.match(script, /gcloud secrets versions access latest --secret="\$SECRET_NAME"/);
  assert.match(script, /DRY_RUN="\$\{DRY_RUN:-0\}"/);
  assert.match(
    script,
    /API_KEY="<x-api-key-dal-secret>"/,
    'il dry-run non legge il secret e non stampa una chiave'
  );
});

test('job scheduler: gli argomenti reali di creazione vengono dalla definizione', () => {
  const calls = runScriptWithFakeGcloud({ PROJECT_ID: 'proj', APP_URL: 'https://svc.run.app' });

  assert.equal(calls[0].startsWith('secrets versions access latest'), true);
  const create = calls.find((line) => line.startsWith('scheduler jobs create'));
  assert.ok(create, 'senza job esistente lo script crea');
  assert.match(create, /^scheduler jobs create http shadow-v1-live-collect /);
  assert.match(create, /--project=proj /);
  assert.match(create, /--location=europe-west1 /);
  assert.match(create, /--schedule=\*\/10 \* \* \* \* /);
  assert.match(create, /--time-zone=UTC /);
  assert.match(create, /--uri=https:\/\/svc\.run\.app\/api\/shadow\/v1-live\/collect /);
  assert.match(create, /--http-method=POST /);
  assert.match(create, /--headers=Content-Type=application\/json,x-api-key=fake-key-123 /);
  assert.match(create, /--message-body=e30= /);
  assert.match(create, /--attempt-deadline=180s /);
  assert.match(create, /--max-retry-attempts=0/);
  assert.ok(!create.includes('--min-backoff'), 'solo i retry dichiarati nella definizione');
  assert.ok(!calls.some((line) => line.startsWith('scheduler jobs update')));
});

test('job scheduler: se il job esiste lo aggiorna invece di ricrearlo', () => {
  const calls = runScriptWithFakeGcloud({
    PROJECT_ID: 'proj',
    APP_URL: 'https://svc.run.app',
    GCLOUD_DESCRIBE_EXIT: '0',
  });
  const update = calls.find((line) => line.startsWith('scheduler jobs update'));
  assert.ok(update, 'con il job esistente lo script aggiorna');
  assert.match(update, /http shadow-v1-live-collect /);
  assert.match(update, /--headers=Content-Type=application\/json,x-api-key=fake-key-123 /);
  assert.match(update, /--max-retry-attempts=0/);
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
