/**
 * Test della definizione del job Cloud Scheduler della raccolta barre.
 *
 * Nessuna chiamata reale a GCP o al servizio: `gcloud` e `curl` finti nel PATH
 * registrano gli argomenti. I test controllano che nome, schedule, uri, header,
 * retry, deadline e body vivano solo in `deploy/cloud-scheduler/*.json`, che lo
 * script li legga da lì invece di ripeterli, che i controlli preventivi
 * (secret e route) fermino lo script prima di creare il job, e che la chiave
 * non sia nel repo.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  SHADOW_V1_LIVE_AUTOFILL_CADENCE_MS,
  SHADOW_V1_LIVE_AUTOFILL_PATH,
} from '../../server/shadowV1LiveAutofill';

const LIB_PATH = path.join(process.cwd(), 'scripts', 'lib', 'cloud_scheduler_definition.sh');
const DEFINITION_DIR = path.join(process.cwd(), 'deploy', 'cloud-scheduler');
const DEFINITION_PATH = path.join(DEFINITION_DIR, 'shadow-v1-live-collect.json');
const SCRIPT_PATH = path.join(process.cwd(), 'scripts', 'create_cloud_scheduler_autofill.sh');
const DIAGNOSE_SCRIPT_PATH = path.join(
  process.cwd(),
  'scripts',
  'diagnose_cloud_scheduler_autofill.sh'
);
const NEWS_CREATE_SCRIPT_PATH = path.join(
  process.cwd(),
  'scripts',
  'create_cloud_scheduler_news.sh'
);
const NEWS_FEED_SCRIPT_PATH = path.join(
  process.cwd(),
  'scripts',
  'diagnose_news_feed.sh'
);
const NEWS_ALL_SCRIPT_PATH = path.join(
  process.cwd(),
  'scripts',
  'diagnose_news_all.sh'
);
const NEWS_DIAGNOSE_SCRIPT_PATH = path.join(
  process.cwd(),
  'scripts',
  'diagnose_cloud_scheduler_news.sh'
);
const NEWS_CHECK_SCRIPT_PATH = path.join(
  process.cwd(),
  'scripts',
  'run_news_check.sh'
);
/** JSON minimo di `gcloud run services describe`: solo env del primo container. */
function serviceJson(env: Array<{ name: string; value: string }>): string {
  return JSON.stringify({ spec: { template: { spec: { containers: [{ env }] } } } });
}

/** Riga che la finta `gcloud scheduler jobs describe` restituisce per il job notizie. */
const NEWS_DESCRIBE_LINE = [
  'ENABLED',
  '*/5 7-22 * * 1-5',
  'https://svc.run.app/api/news/refresh',
  '180s',
  '2026-12-12T23:20:00Z',
  '0',
].join('\t');
// Stessa riga dopo un giro manuale: un'ora più recente, esito ancora 0.
const NEWS_DESCRIBE_LINE_AFTER_RUN = [
  'ENABLED',
  '*/5 7-22 * * 1-5',
  'https://svc.run.app/api/news/refresh',
  '180s',
  '2026-12-13T00:05:00Z',
  '0',
].join('\t');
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

interface RunResult {
  status: number;
  stdout: string;
  stderr: string;
  calls: string[];
}

function readDefinition(): JobDefinition {
  return JSON.parse(fs.readFileSync(DEFINITION_PATH, 'utf8')) as JobDefinition;
}

function readScript(): string {
  return fs.readFileSync(SCRIPT_PATH, 'utf8');
}

/**
 * Esegue lo script con `gcloud` e `curl` finti.
 *
 * `FAKE_CURL_STATUS` decide la risposta della route (401 di default, cioè
 * quello che deve vedere un controllo superato), `FAKE_DESCRIBE_EXIT` il
 * risultato di `jobs describe`, `FAKE_SECRET_DESCRIBE_EXIT` quello del secret.
 */
function runScriptWithFakes(env: Record<string, string>): RunResult {
  return runScript(SCRIPT_PATH, env);
}

function runScript(scriptPath: string, env: Record<string, string>): RunResult {
  // Ordine: sonda senza chiave (401 atteso) e, se richiesto, prova della chiave
  // (`FAKE_KEY_CURL_STATUS`, 200 di default cioè chiave accettata).
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scheduler-fakes-'));
  const logPath = path.join(dir, 'calls.log');
  const fakeGcloud = [
    '#!/usr/bin/env bash',
    'printf "gcloud %s\\n" "$*" >> "$FAKE_LOG"',
    'case "$1 $2 $3 $4" in',
    // `FAKE_SECRET_VALUE` (anche vuota) sostituisce la chiave del secret.
    '  "secrets versions access latest") printf "%s\\n" "${FAKE_SECRET_VALUE-fake-key-123}"; exit 0;;',
    'esac',
    'case "$1 $2 $3" in',
    '  "secrets describe"*) exit "${FAKE_SECRET_DESCRIBE_EXIT:-0}";;',
    // Servizio Cloud Run: nome/URL per la ricerca da APP_URL e JSON per l'env.
    '  "run services list") printf "%s\\t%s\\n" "${FAKE_SERVICE_NAME:-svc}" "${FAKE_SERVICE_URL:-https://svc.run.app}"; exit 0;;',
    // Con `--format=value(status.url)` la stessa finta risponde con l'URL:
    // è così che lo script del controllo ricava APP_URL da SERVICE.
    '  "run services describe")',
    '    if [[ "$*" == *"status.url"* ]]; then printf "%s" "${FAKE_SERVICE_RESOLVED_URL-https://svc.run.app}"; exit 0; fi',
    '    printf "%s" "${FAKE_SERVICE_JSON:-}"; exit 0;;',
    // `create`/`update` lasciano un segno: da lì in poi il job esiste davvero.
    '  "scheduler jobs create"* | "scheduler jobs update"*) touch "$FAKE_LOG.job"; exit 0;;',
    // `scheduler jobs run` lascia un segno: da lì la finta describe può dare
    // un'ora diversa (`FAKE_DESCRIBE_LINE_AFTER_RUN`), come un giro vero che
    // si registra dopo pochi secondi.
    '  "scheduler jobs run"*) touch "$FAKE_LOG.run"; exit 0;;',
    '  "scheduler jobs describe")',
    '    count=$(( $(cat "$FAKE_LOG.describe" 2>/dev/null || echo 0) + 1 ))',
    '    printf "%s" "$count" > "$FAKE_LOG.describe"',
    // `FAKE_REREAD_EXIT` fa fallire la rilettura dopo la creazione.
    '    if [ "$count" -gt 1 ] && [ -n "${FAKE_REREAD_EXIT:-}" ]; then exit "$FAKE_REREAD_EXIT"; fi',
    '    if [ -f "$FAKE_LOG.job" ] || [ "${FAKE_DESCRIBE_EXIT:-1}" = "0" ]; then',
    '      line="${FAKE_DESCRIBE_LINE:-ENABLED\\t*/10 * * * *\\thttps://svc.run.app/api/shadow/v1-live/collect\\t180s\\t2026-12-03T00:50:00Z\\t0}"',
    '      if [ -f "$FAKE_LOG.run" ] && [ -n "${FAKE_DESCRIBE_LINE_AFTER_RUN:-}" ]; then line="$FAKE_DESCRIBE_LINE_AFTER_RUN"; fi',
    // Il passo 2 chiede solo `lastAttemptTime`: la finta risponde con quel
    // campo, non con la riga intera.
    '      if [[ "$*" == *"value(lastAttemptTime)"* ]]; then printf "%b\\n" "$line" | cut -f5; exit 0; fi',
    '      printf "%b\\n" "$line"',
    '      exit 0',
    '    fi',
    '    exit 1;;',
    'esac',
    'exit 0',
    '',
  ].join('\n');
  // Supporta entrambi i protocolli usati dagli script: solo status, oppure
  // body + `__STATUS__<codice>` (diagnostica).
  const fakeCurl = [
    '#!/usr/bin/env bash',
    'printf "curl %s\\n" "$*" >> "$FAKE_LOG"',
    'case "$*" in',
    // URL della diagnostica feed: body dedicato, così il test copre anche
    // `/api/news/status` e `/api/news/feed`.
    '  *"/api/news/feed"*) printf "%s" "${FAKE_FEED_BODY:-}"; exit 0;;',
    '  *"/api/news/status"*) printf "%s" "${FAKE_STATUS_BODY:-}"; exit 0;;',
    '  *"x-api-key:"*)',
    '    status="${FAKE_KEY_CURL_STATUS:-200}"',
    '    body="${FAKE_KEY_BODY:-}"',
    '    exit_code="${FAKE_KEY_CURL_EXIT:-0}";;',
    '  *)',
    '    status="${FAKE_CURL_STATUS:-401}"',
    // `FAKE_CURL_PRINT` (anche vuota) sostituisce ciò che curl stampa: serve al
    // caso "nessun codice", dove `-w` non ha prodotto nulla.
    '    if [ -n "${FAKE_CURL_PRINT+x}" ]; then status="$FAKE_CURL_PRINT"; fi',
    '    body=""',
    '    exit_code="${FAKE_CURL_EXIT:-0}";;',
    'esac',
    'if [[ "$*" == *__STATUS__* ]]; then',
    '  printf "%s\\n__STATUS__%s" "$body" "$status"',
    'else',
    '  printf "%s" "$status"',
    'fi',
    'exit "$exit_code"',
    '',
  ].join('\n');
  // Orologio fermo: la finestra mobile sull'ultima barra non deve dipendere dal
  // giorno in cui gira la CI. Default: 29 novembre 2026.
  const fakeDate = [
    '#!/usr/bin/env bash',
    'if [ "$1" = "+%s%3N" ]; then printf "%s" "${FAKE_NOW_MS:-1796000000000}"; exit 0; fi',
    'exec /bin/date "$@"',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(dir, 'gcloud'), fakeGcloud, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'curl'), fakeCurl, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'date'), fakeDate, { mode: 0o755 });

  const result = spawnSync('bash', [scriptPath], {
    env: {
      ...process.env,
              PATH: `${dir}:${process.env.PATH ?? ''}`,
        FAKE_LOG: logPath,
        LOCATION: 'europe-west1',
        ...env,
    },
    encoding: 'utf8',
  });
  const status = result.status ?? 1;
  const stdout = result.stdout ?? '';
  const stderr = result.stderr ?? '';

  const calls = fs.existsSync(logPath)
    ? fs.readFileSync(logPath, 'utf8').split('\n').filter((line) => line.length > 0)
    : [];
  fs.rmSync(dir, { recursive: true, force: true });
  return { status, stdout, stderr, calls };
}

test('job scheduler: una sola definizione, ogni 10 minuti sulla route di raccolta', () => {
  const files = fs.readdirSync(DEFINITION_DIR).sort();
  // Una definizione per job: le barre e le notizie. Nessun doppione.
  assert.deepEqual(
    files,
    ['news-refresh.json', 'shadow-v1-live-collect.json'],
    'una definizione per job, nessun doppione'
  );
  const jobNames = files.map((file) => {
    const parsed = JSON.parse(fs.readFileSync(path.join(DEFINITION_DIR, file), 'utf8'));
    return String(parsed.name).split('/').pop();
  });
  assert.equal(new Set(jobNames).size, jobNames.length, 'due file non possono descrivere lo stesso job');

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
  assert.equal(definition.httpTarget.body, '{}', 'body JSON vuoto, non la sua base64');
  assert.equal(definition.retryConfig.retryCount, 0, 'i retry stanno nella definizione');
});

test('job scheduler: il body di ogni job è JSON valido, non base64', () => {
  // Cloud Scheduler manda il body così com'è e l'app lo interpreta come JSON:
  // con `e30=` (base64 di `{}`) il parser globale risponde 400 prima della
  // route, quindi il job fallirebbe a ogni giro. Vale per tutti i job, non solo
  // per quello delle barre.
  for (const file of fs.readdirSync(DEFINITION_DIR).sort()) {
    const parsed = JSON.parse(fs.readFileSync(path.join(DEFINITION_DIR, file), 'utf8'));
    const body = String(parsed.httpTarget?.body ?? '');
    const contentType = parsed.httpTarget?.headers?.['Content-Type'];
    assert.equal(contentType, 'application/json', `${file}: la route legge JSON`);
    assert.notEqual(body, 'e30=', `${file}: il body non è la base64 di {}`);
    assert.doesNotThrow(() => JSON.parse(body), `${file}: httpTarget.body deve essere JSON valido`);
  }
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
  assert.match(script, /JOB_ID="\$\(read_def_job_id\)"/);
  assert.match(script, /SCHEDULE="\$\(read_def schedule\)"/);
  assert.match(script, /URI="\$\(read_def_uri\)"/, "l'uri sostituisce solo ${APP_URL}");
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

test('job scheduler: il parser della definizione esiste in un solo posto condiviso', () => {
  const lib = fs.readFileSync(LIB_PATH, 'utf8');
  const scripts = {
    create: readScript(),
    diagnose: fs.readFileSync(DIAGNOSE_SCRIPT_PATH, 'utf8'),
  };

  for (const [name, script] of Object.entries(scripts)) {
    assert.ok(
      script.includes('lib/cloud_scheduler_definition.sh'),
      `${name}: carica l'helper condiviso`
    );
    assert.ok(!script.includes('read_def() {'), `${name}: non ridefinisce read_def`);
    assert.ok(
      !script.includes('split(".")'),
      `${name}: nessuna copia del parser della definizione`
    );
  }

  assert.equal((lib.match(/read_def\(\) \{/g) ?? []).length, 1, 'un solo parser');
  assert.equal((lib.match(/split\("\."\)/g) ?? []).length, 1);
  assert.match(lib, /read_def_job_id\(\)/);
  assert.match(lib, /read_def_uri\(\)/);
  assert.match(lib, /cloud_scheduler_definition_path\(\)/);

  // Il confronto del job vive solo qui: creazione e diagnostica lo chiamano.
  assert.match(lib, /read_job_fields\(\) \{/);
  assert.match(lib, /compare_job_fields\(\) \{/);
  assert.match(lib, /compare_field\(\) \{/);
  assert.match(lib, /JOB_FIELDS_FORMAT=/);
  for (const [name, script] of Object.entries(scripts)) {
    assert.ok(
      !script.includes('compare_field() {') && !script.includes('compare_job_fields() {'),
      `${name}: nessuna copia del confronto`
    );
    assert.ok(
      !/value\(state,schedule,/.test(script),
      `${name}: i campi letti stanno in un solo posto`
    );
    assert.ok(
      !script.includes('scheduler jobs describe'),
      `${name}: la describe è solo nella lib`
    );
  }
});

test('job scheduler: la chiave arriva da Secret Manager e il dry-run non la stampa', () => {
  const script = readScript();
  assert.match(script, /VERIFY_KEY="\$\{VERIFY_KEY:-0\}"|VERIFY_KEY:-0/, 'prova chiave opt-in');
  assert.match(script, /gcloud secrets describe "\$SECRET_NAME"/);
  assert.match(script, /gcloud secrets versions access latest --secret="\$SECRET_NAME"/);
  assert.match(script, /DRY_RUN="\$\{DRY_RUN:-0\}"/);
  assert.match(
    script,
    /API_KEY="<x-api-key-dal-secret>"/,
    'il dry-run non legge il secret e non stampa una chiave'
  );
});

test('job scheduler: la route viene controllata prima di creare il job (401, non 404)', () => {
  const script = readScript();
  assert.match(script, /SKIP_PREFLIGHT/);
  assert.match(script, /SHADOW_V1_LIVE_AUTOFILL=1/, 'il 404 indica il flag spento');

  const { status, calls } = runScriptWithFakes({
    PROJECT_ID: 'proj',
    APP_URL: 'https://svc.run.app',
  });
  assert.equal(status, 0);
  const probe = calls.find((line) => line.startsWith('curl '));
  assert.ok(probe, 'la route viene interrogata prima della creazione');
  assert.match(probe, /-X POST/);
  assert.match(probe, /https:\/\/svc\.run\.app\/api\/shadow\/v1-live\/collect$/);
  assert.ok(
    calls.indexOf(probe) < calls.findIndex((line) => line.startsWith('gcloud scheduler jobs create')),
    'prima il controllo, poi la creazione'
  );
});

test('job scheduler: se la route risponde 404 lo script si ferma e non crea nulla', () => {
  const { status, stderr, calls } = runScriptWithFakes({
    PROJECT_ID: 'proj',
    APP_URL: 'https://svc.run.app',
    FAKE_CURL_STATUS: '404',
  });
  assert.notEqual(status, 0);
  assert.match(stderr, /SHADOW_V1_LIVE_AUTOFILL=1/);
  assert.ok(
    !calls.some((line) => line.startsWith('gcloud scheduler jobs')),
    'nessun job creato con il flag spento'
  );
});

test('job scheduler: se il secret manca lo script si ferma e non crea nulla', () => {
  const { status, stderr, calls } = runScriptWithFakes({
    PROJECT_ID: 'proj',
    APP_URL: 'https://svc.run.app',
    FAKE_SECRET_DESCRIBE_EXIT: '1',
  });
  assert.notEqual(status, 0);
  assert.match(stderr, /shadow-v1-live-api-key non trovato/);
  assert.ok(!calls.some((line) => line.startsWith('gcloud secrets versions access')));
  assert.ok(!calls.some((line) => line.startsWith('gcloud scheduler jobs')));
});

test('job scheduler: gli argomenti reali di creazione vengono dalla definizione', () => {
  const { status, calls } = runScriptWithFakes({
    PROJECT_ID: 'proj',
    APP_URL: 'https://svc.run.app',
  });
  assert.equal(status, 0);

  const create = calls.find((line) => line.startsWith('gcloud scheduler jobs create'));
  assert.ok(create, 'senza job esistente lo script crea');
  assert.match(create, /^gcloud scheduler jobs create http shadow-v1-live-collect /);
  assert.match(create, /--project=proj /);
  assert.match(create, /--location=europe-west1 /);
  assert.match(create, /--schedule=\*\/10 \* \* \* \* /);
  assert.match(create, /--time-zone=UTC /);
  assert.match(create, /--uri=https:\/\/svc\.run\.app\/api\/shadow\/v1-live\/collect /);
  assert.match(create, /--http-method=POST /);
  assert.match(create, /--headers=Content-Type=application\/json,x-api-key=fake-key-123 /);
  assert.match(create, /--message-body=\{\} /, 'lo script passa il body JSON della definizione, non la sua base64');
  assert.match(create, /--attempt-deadline=180s /);
  assert.match(create, /--max-retry-attempts=0/);
  assert.ok(!create.includes('--min-backoff'), 'solo i retry dichiarati nella definizione');
  assert.ok(!calls.some((line) => line.startsWith('gcloud scheduler jobs update')));
});

test('job scheduler: senza LOCATION lo script si ferma subito', () => {
  const { status, stderr, calls } = runScriptWithFakes({
    PROJECT_ID: 'proj',
    APP_URL: 'https://svc.run.app',
    LOCATION: '',
  });
  assert.notEqual(status, 0);
  assert.match(stderr, /LOCATION mancante/);
  assert.deepEqual(calls, [], 'niente gcloud né curl senza la regione');
});

test('job scheduler: la prova della chiave è opt-in', () => {
  const { status, calls } = runScriptWithFakes({
    PROJECT_ID: 'proj',
    APP_URL: 'https://svc.run.app',
  });
  assert.equal(status, 0);
  const probes = calls.filter((line) => line.startsWith('curl '));
  assert.equal(probes.length, 1, 'senza VERIFY_KEY nessuna chiamata autenticata');
  assert.ok(!probes[0].includes('x-api-key'), 'la sonda preventiva non porta la chiave');
});

test('job scheduler: VERIFY_KEY=1 prova la chiave con una POST autenticata', () => {
  const { status, calls } = runScriptWithFakes({
    PROJECT_ID: 'proj',
    APP_URL: 'https://svc.run.app',
    VERIFY_KEY: '1',
  });
  assert.equal(status, 0);
  const probes = calls.filter((line) => line.startsWith('curl '));
  assert.equal(probes.length, 2, 'sonda senza chiave e prova con chiave');
  const keyProbe = probes[1];
  assert.match(keyProbe, /-X POST/);
  assert.match(keyProbe, /x-api-key: fake-key-123/);
  assert.ok(
    calls.indexOf(keyProbe) <
      calls.findIndex((line) => line.startsWith('gcloud scheduler jobs create')),
    'la chiave si prova prima di creare il job'
  );
});

test('job scheduler: con la chiave rifiutata non crea il job', () => {
  const { status, stderr, calls } = runScriptWithFakes({
    PROJECT_ID: 'proj',
    APP_URL: 'https://svc.run.app',
    VERIFY_KEY: '1',
    FAKE_KEY_CURL_STATUS: '401',
  });
  assert.notEqual(status, 0);
  assert.match(stderr, /VALID_API_KEYS/);
  assert.ok(!calls.some((line) => line.startsWith('gcloud scheduler jobs')));
});

test('job scheduler: un timeout nella prova della chiave avvisa e non blocca la creazione', () => {
  const { status, stderr, calls } = runScriptWithFakes({
    PROJECT_ID: 'proj',
    APP_URL: 'https://svc.run.app',
    VERIFY_KEY: '1',
    FAKE_KEY_CURL_STATUS: '000',
    FAKE_KEY_CURL_EXIT: '28',
  });
  assert.equal(status, 0, 'un giro lento non impedisce di creare il job');
  assert.match(stderr, /nessuna risposta entro 180s/);
  assert.ok(calls.some((line) => line.startsWith('gcloud scheduler jobs create')));
});

test('job scheduler: se la chiave passa ma il giro fallisce avvisa e crea lo stesso', () => {
  const { status, stderr, calls } = runScriptWithFakes({
    PROJECT_ID: 'proj',
    APP_URL: 'https://svc.run.app',
    VERIFY_KEY: '1',
    FAKE_KEY_CURL_STATUS: '500',
  });
  assert.equal(status, 0);
  assert.match(stderr, /giro è fallito/);
  assert.ok(calls.some((line) => line.startsWith('gcloud scheduler jobs create')));
});

test('job scheduler: se il job esiste lo aggiorna invece di ricrearlo', () => {
  const { status, calls } = runScriptWithFakes({
    PROJECT_ID: 'proj',
    APP_URL: 'https://svc.run.app',
    FAKE_DESCRIBE_EXIT: '0',
  });
  assert.equal(status, 0);
  const update = calls.find((line) => line.startsWith('gcloud scheduler jobs update'));
  assert.ok(update, 'con il job esistente lo script aggiorna');
  assert.match(update, /http shadow-v1-live-collect /);
  assert.match(update, /--headers=Content-Type=application\/json,x-api-key=fake-key-123 /);
  assert.match(update, /--max-retry-attempts=0/);
});

test('job scheduler: dopo la creazione rilegge il job e dichiara il confronto', () => {
  const run = runScriptWithFakes({
    PROJECT_ID: 'proj',
    APP_URL: 'https://svc.run.app',
  });
  assert.equal(run.status, 0);

  const describe = run.calls.filter((line) => line.startsWith('gcloud scheduler jobs describe'));
  assert.equal(describe.length, 2, 'una describe per scegliere create/update, una per rileggere');
  assert.match(describe[1], /value\(state,schedule,httpTarget\.uri,attemptDeadline,lastAttemptTime,status\.code\)/);
  assert.match(run.stdout, /schedule: \*\/10 \* \* \* \* \(come la definizione\)/);
  assert.match(run.stdout, /attemptDeadline: 180s \(come la definizione\)/);
  assert.match(
    run.stdout,
    /Riletto dal vivo: schedule, uri e attemptDeadline come la definizione/
  );
  assert.ok(!/DIVERGE/.test(run.stdout), 'un job appena creato non deve allarmare');
});

test('job scheduler: se il job riletto non corrisponde alla definizione esce con errore', () => {
  const drifted = [
    'ENABLED',
    '*/15 * * * *',
    'https://altro.run.app/api/shadow/v1-live/collect',
    '300s',
    '2026-12-03T00:50:00Z',
    '0',
  ].join('\t');
  const run = runScriptWithFakes({
    PROJECT_ID: 'proj',
    APP_URL: 'https://svc.run.app',
    FAKE_DESCRIBE_LINE: drifted,
  });

  assert.notEqual(run.status, 0, 'un job diverso dalla definizione è un errore');
  assert.match(run.stdout, /schedule: \*\/15 \* \* \* \* — DIVERGE dalla definizione/);
  assert.match(run.stdout, /attemptDeadline: 300s — DIVERGE dalla definizione \(180s\)/);
  assert.match(run.stderr, /il job riletto non corrisponde alla definizione/);
  assert.ok(
    run.calls.some((line) => line.startsWith('gcloud scheduler jobs create')),
    'il job viene creato: è la rilettura a dire che non è allineato'
  );
});

test('job scheduler: se il job creato non si rilegge esce con errore', () => {
  const run = runScriptWithFakes({
    PROJECT_ID: 'proj',
    APP_URL: 'https://svc.run.app',
    FAKE_REREAD_EXIT: '1',
  });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /la rilettura non riesce/);
  assert.match(run.stderr, /diagnose_cloud_scheduler_autofill/);
});

test('diagnostica: job, secret, 401, chiave e ultima barra in un colpo solo', () => {
  // 2026-11-28 circa: oltre il 25 novembre, come deve essere.
  const lastBarAtMs = 1795900000000;
  const run = runScript(DIAGNOSE_SCRIPT_PATH, {
    PROJECT_ID: 'proj',
    APP_URL: 'https://svc.run.app',
    FAKE_DESCRIBE_EXIT: '0',
    FAKE_KEY_BODY: JSON.stringify({
      status: 'ok',
      markets: ['EU'],
      tickers: 2,
      fetched: 2,
      bars: 24,
      skippedFresh: 1,
      restored: 3,
      persisted: 2,
      failed: 0,
      heartbeatAgeMs: 720_000,
      lastBarAtMs,
    }),
  });

  assert.equal(run.status, 0, 'la diagnostica non fallisce: riporta');
  assert.match(run.stdout, /job: esiste \(stato ENABLED\)/);
  assert.match(run.stdout, /schedule: \*\/10 \* \* \* \* \(come la definizione\)/);
  assert.match(run.stdout, /uri: https:\/\/svc\.run\.app\/api\/shadow\/v1-live\/collect \(come la definizione\)/);
  assert.match(run.stdout, /attemptDeadline: 180s \(come la definizione\)/);
  assert.match(run.stdout, /ultimo tentativo: 2026-12-03T00:50:00Z \(esito codice 0\)/);
  assert.ok(!/DIVERGE/.test(run.stdout), 'un job uguale alla definizione non deve allarmare');
  assert.match(run.stdout, /secret: presente e leggibile/);
  assert.match(run.stdout, /senza chiave: 401/);
  assert.match(run.stdout, /chiave: accettata \(200\)/);
  assert.match(run.stdout, /barre=24/);
  assert.match(run.stdout, /heartbeat precedente: 12 min fa/);
  assert.match(run.stdout, /ultima barra: 2026-11-28/);
  assert.match(run.stdout, /ultima barra entro 7 giorni: sì \(1 giorno fa\)/);
  assert.ok(!/FERMO/.test(run.stdout), 'a 12 minuti non è un allarme');
});

test('diagnostica: schedule, uri e attemptDeadline divergenti sono segnalati', () => {
  const drifted = [
    'ENABLED',
    '*/15 * * * *',
    'https://altro.run.app/api/shadow/v1-live/collect',
    '300s',
    '2026-12-03T00:50:00Z',
    '0',
  ].join('\t');
  const run = runScript(DIAGNOSE_SCRIPT_PATH, {
    PROJECT_ID: 'proj',
    APP_URL: 'https://svc.run.app',
    FAKE_DESCRIBE_EXIT: '0',
    FAKE_DESCRIBE_LINE: drifted,
  });

  assert.match(run.stdout, /schedule: \*\/15 \* \* \* \* — DIVERGE dalla definizione \(\*\/10 \* \* \* \*\)/);
  assert.match(
    run.stdout,
    /uri: https:\/\/altro\.run\.app\/api\/shadow\/v1-live\/collect — DIVERGE dalla definizione \(https:\/\/svc\.run\.app\/api\/shadow\/v1-live\/collect\)/
  );
  assert.match(run.stdout, /attemptDeadline: 300s — DIVERGE dalla definizione \(180s\)/);
  assert.match(run.stdout, /il job non corrisponde alla definizione/);
});

test('diagnostica: la deadline è confrontata in secondi, non come stringa', () => {
  const same = [
    'ENABLED',
    '*/10 * * * *',
    'https://svc.run.app/api/shadow/v1-live/collect',
    '3m',
    '2026-12-03T00:50:00Z',
    '0',
  ].join('\t');
  const run = runScript(DIAGNOSE_SCRIPT_PATH, {
    PROJECT_ID: 'proj',
    APP_URL: 'https://svc.run.app',
    FAKE_DESCRIBE_EXIT: '0',
    FAKE_DESCRIBE_LINE: same,
  });

  assert.match(run.stdout, /attemptDeadline: 3m \(come la definizione\)/);
  assert.ok(!/DIVERGE/.test(run.stdout), '3m e 180s sono la stessa deadline');
});

test('diagnostica: la deadline in ISO 8601 è la stessa deadline', () => {
  const jobLine = (deadline: string) =>
    [
      'ENABLED',
      '*/10 * * * *',
      'https://svc.run.app/api/shadow/v1-live/collect',
      deadline,
      '2026-12-03T00:50:00Z',
      '0',
    ].join('\t');

  for (const iso of ['PT3M', 'PT180S', 'PT2M60S']) {
    const run = runScript(DIAGNOSE_SCRIPT_PATH, {
      PROJECT_ID: 'proj',
      APP_URL: 'https://svc.run.app',
      FAKE_DESCRIBE_EXIT: '0',
      FAKE_DESCRIBE_LINE: jobLine(iso),
    });
    assert.match(
      run.stdout,
      new RegExp(`attemptDeadline: ${iso} \\(come la definizione\\)`),
      `${iso} sono i 180s della definizione`
    );
    assert.ok(!/DIVERGE/.test(run.stdout), `${iso} non deve allarmare`);
  }
});

test('diagnostica: una deadline in un formato inatteso non rompe nulla e non pareggia', () => {
  const odd = [
    'ENABLED',
    '*/10 * * * *',
    'https://svc.run.app/api/shadow/v1-live/collect',
    'circa tre minuti',
    '2026-12-03T00:50:00Z',
    '0',
  ].join('\t');
  const run = runScript(DIAGNOSE_SCRIPT_PATH, {
    PROJECT_ID: 'proj',
    APP_URL: 'https://svc.run.app',
    FAKE_DESCRIBE_EXIT: '0',
    FAKE_DESCRIBE_LINE: odd,
  });

  assert.equal(run.status, 0, 'un formato inatteso non deve far esplodere lo script');
  assert.match(run.stdout, /attemptDeadline: circa tre minuti — DIVERGE dalla definizione \(180s\)/);
});

test('diagnostica: la finestra sull\'ultima barra si muove con BAR_MAX_AGE_DAYS', () => {
  const body = JSON.stringify({
    status: 'ok',
    heartbeatAgeMs: 60_000,
    lastBarAtMs: 1795900000000, // 28 novembre 2026
  });
  const base = {
    PROJECT_ID: 'proj',
    APP_URL: 'https://svc.run.app',
    FAKE_DESCRIBE_EXIT: '0',
    FAKE_KEY_BODY: body,
    FAKE_NOW_MS: String(1795900000000 + 18 * 86_400_000), // la barra ha 18 giorni
  };

  const stale = runScript(DIAGNOSE_SCRIPT_PATH, base);
  assert.match(stale.stdout, /ultima barra entro 7 giorni: NO \(18 giorni fa\)/, 'oltre la finestra');

  const wide = runScript(DIAGNOSE_SCRIPT_PATH, { ...base, BAR_MAX_AGE_DAYS: '30' });
  assert.match(wide.stdout, /ultima barra entro 30 giorni: sì \(18 giorni fa\)/);

  const invalid = runScript(DIAGNOSE_SCRIPT_PATH, { ...base, BAR_MAX_AGE_DAYS: 'sette' });
  assert.equal(invalid.status, 0, 'un valore non valido non fa esplodere lo script');
  assert.match(invalid.stdout, /entro sette giorni: valore non valido \(BAR_MAX_AGE_DAYS\)/);
});

test('diagnostica: la data fissa resta possibile con CUTOFF_DATE', () => {
  const body = JSON.stringify({
    status: 'ok',
    heartbeatAgeMs: 60_000,
    lastBarAtMs: 1795900000000, // 28 novembre 2026
  });
  const later = runScript(DIAGNOSE_SCRIPT_PATH, {
    PROJECT_ID: 'proj',
    APP_URL: 'https://svc.run.app',
    FAKE_DESCRIBE_EXIT: '0',
    CUTOFF_DATE: '2027-01-01',
    FAKE_KEY_BODY: body,
  });
  assert.match(later.stdout, /oltre il 2027-01-01: NO/, 'una soglia futura non è superata');

  const invalid = runScript(DIAGNOSE_SCRIPT_PATH, {
    PROJECT_ID: 'proj',
    APP_URL: 'https://svc.run.app',
    FAKE_DESCRIBE_EXIT: '0',
    CUTOFF_DATE: 'domani',
    FAKE_KEY_BODY: body,
  });
  assert.equal(invalid.status, 0, 'una data non valida non fa esplodere lo script');
  assert.match(invalid.stdout, /oltre il domani: data non valida/);
});

test('diagnostica: un heartbeat fermo oltre i 20 minuti viene detto esplicitamente', () => {
  const run = runScript(DIAGNOSE_SCRIPT_PATH, {
    PROJECT_ID: 'proj',
    APP_URL: 'https://svc.run.app',
    FAKE_DESCRIBE_EXIT: '0',
    FAKE_KEY_BODY: JSON.stringify({
      status: 'ok',
      heartbeatAgeMs: 25 * 60_000,
      lastBarAtMs: 1795900000000,
    }),
  });

  assert.match(run.stdout, /heartbeat FERMO da 25 min/);
  assert.match(run.stdout, /oltre i 20 minuti: due giri saltati/);
});

test('diagnostica: dice quando il job manca o la chiave è rifiutata', () => {
  const missing = runScript(DIAGNOSE_SCRIPT_PATH, {
    PROJECT_ID: 'proj',
    APP_URL: 'https://svc.run.app',
    FAKE_DESCRIBE_EXIT: '1',
  });
  assert.match(missing.stdout, /job: NON esiste/);

  const rejected = runScript(DIAGNOSE_SCRIPT_PATH, {
    PROJECT_ID: 'proj',
    APP_URL: 'https://svc.run.app',
    FAKE_DESCRIBE_EXIT: '0',
    FAKE_KEY_CURL_STATUS: '401',
  });
  assert.match(rejected.stdout, /chiave: RIFIUTATA \(401\)/);
  assert.match(rejected.stdout, /VALID_API_KEYS/);
});

test('diagnostica: con SKIP_KEY=1 resta in sola lettura', () => {
  const run = runScript(DIAGNOSE_SCRIPT_PATH, {
    PROJECT_ID: 'proj',
    APP_URL: 'https://svc.run.app',
    SKIP_KEY: '1',
  });
  assert.match(run.stdout, /chiave: non provata \(SKIP_KEY=1\)/);
  assert.ok(
    !run.calls.some((line) => line.includes('x-api-key:')),
    'nessuna chiamata autenticata: niente giro reale'
  );
});

test('diagnostica notizie: un solo comando mostra job, chiave, flag e feed', () => {
  const run = runScript(NEWS_ALL_SCRIPT_PATH, {
    PROJECT_ID: 'proj',
    APP_URL: 'https://svc.run.app',
    // Valori non vuoti: verificano che vengano passati ai figli senza essere
    // scambiati per un comando.
    SERVICE: 'svc',
    CADENCE_MIN: '5',
    FAKE_DESCRIBE_EXIT: '0',
    FAKE_DESCRIBE_LINE: NEWS_DESCRIBE_LINE,
    FAKE_SERVICE_JSON: serviceJson([
      { name: 'NEWS_INGEST', value: '1' },
      { name: 'VALID_API_KEYS', value: 'fake-key-123' },
    ]),
    FAKE_STATUS_BODY: JSON.stringify({
      ingestEnabled: true,
      hourly: {
        used: 1,
        limit: 12,
        remaining: 11,
        windowMs: 3_600_000,
        resetsAtMs: null,
        source: 'shared',
      },
    }),
    FAKE_FEED_BODY: JSON.stringify({
      generatedAtMs: 1,
      tickers: [
        {
          ticker: 'ISP.MI',
          items: [{ ageMinutes: 7 }],
          counts: { bullish: 1, bearish: 0, neutral: 0 },
          confirmationCounts: { confirmed: 1, single_source: 0, rumor: 0 },
        },
      ],
    }),
  });

  assert.equal(run.status, 0, 'la diagnostica riporta, non fallisce');
  assert.match(run.stdout, /== 1\/2 — Job, secret, chiave, flag ==/);
  assert.match(run.stdout, /== 2\/2 — Feed e quota ==/);
  assert.match(run.stdout, /== Giro notizie ==/, 'la sezione feed viene eseguita davvero');
  assert.ok(!/command not found/.test(run.stdout), 'nessuna variabile scambiata per un comando');
  assert.match(run.stdout, /NEWS_INGEST: 1 \(giro attivo\)/);
  assert.match(run.stdout, /chiave del secret: ACCETTATA da VALID_API_KEYS/);
  assert.match(run.stdout, /senza chiave: 401/);
  assert.match(run.stdout, /ISP\.MI: 1 notizie/);
  assert.match(run.stdout, /feed: 1\/1 ticker con almeno una notizia/);
  assert.match(run.stdout, /chiave allineata a VALID_API_KEYS/);
  assert.ok(
    !run.stdout.includes('fake-key-123'),
    'la chiave non viene stampata nemmeno dal comando unico'
  );
  assert.ok(
    !run.calls.some((line) => line.includes('scheduler jobs create')),
    'sola lettura: nessun job creato'
  );
});

test('diagnostica notizie: il comando unico indica lo script di creazione se il job manca', () => {
  const run = runScript(NEWS_ALL_SCRIPT_PATH, {
    PROJECT_ID: 'proj',
    APP_URL: 'https://svc.run.app',
    FAKE_DESCRIBE_EXIT: '1',
    FAKE_SERVICE_JSON: serviceJson([
      { name: 'NEWS_INGEST', value: '0' },
      { name: 'VALID_API_KEYS', value: 'fake-key-123' },
    ]),
  });

  assert.equal(run.status, 0);
  assert.match(run.stdout, /job: NON esiste/);
  assert.match(run.stdout, /1\. il job non esiste: crealo con/);
  assert.match(run.stdout, /create_cloud_scheduler_news\.sh/);
});

test('diagnostica notizie: il comando unico segnala l\'ultimo tentativo fallito', () => {
  const failed = [
    'ENABLED',
    '*/5 7-22 * * 1-5',
    'https://svc.run.app/api/news/refresh',
    '180s',
    '2026-12-12T23:20:00Z',
    '500',
  ].join('\t');
  const run = runScript(NEWS_ALL_SCRIPT_PATH, {
    PROJECT_ID: 'proj',
    APP_URL: 'https://svc.run.app',
    FAKE_DESCRIBE_EXIT: '0',
    FAKE_DESCRIBE_LINE: failed,
    FAKE_SERVICE_JSON: serviceJson([
      { name: 'NEWS_INGEST', value: '1' },
      { name: 'VALID_API_KEYS', value: 'fake-key-123' },
    ]),
  });

  assert.equal(run.status, 0);
  assert.match(run.stdout, /esito: 500 — il servizio ha risposto con errore/);
  assert.match(run.stdout, /l'ultimo tentativo del job è fallito \(codice HTTP 500\)/);
  assert.match(run.stdout, /gcloud scheduler jobs run news-refresh --location=/);
  assert.ok(
    !/job, flag e chiave risultano a posto/.test(run.stdout),
    'un tentativo fallito non deve risultare a posto'
  );
});

test('diagnostica notizie: con 401 o 404 il riepilogo dice la causa probabile', () => {
  for (const [code, hint] of [
    ['401', /con 401 la causa probabile è la chiave/],
    ['404', /con 404 la causa probabile è il flag/],
  ] as const) {
    const line = [
      'ENABLED',
      '*/5 7-22 * * 1-5',
      'https://svc.run.app/api/news/refresh',
      '180s',
      '2026-12-12T23:20:00Z',
      code,
    ].join('\t');
    const run = runScript(NEWS_ALL_SCRIPT_PATH, {
      PROJECT_ID: 'proj',
      APP_URL: 'https://svc.run.app',
      FAKE_DESCRIBE_EXIT: '0',
      FAKE_DESCRIBE_LINE: line,
      FAKE_SERVICE_JSON: serviceJson([
        { name: 'NEWS_INGEST', value: '1' },
        { name: 'VALID_API_KEYS', value: 'fake-key-123' },
      ]),
    });

    assert.match(run.stdout, new RegExp(`è fallito \\(codice HTTP ${code}\\)`));
    assert.match(run.stdout, hint);
  }
});

test('diagnostica notizie: un esito a 0 non viene segnalato come fallito', () => {
  const ok = [
    'ENABLED',
    '*/5 7-22 * * 1-5',
    'https://svc.run.app/api/news/refresh',
    '180s',
    '2026-12-12T23:20:00Z',
    '0',
  ].join('\t');
  const run = runScript(NEWS_ALL_SCRIPT_PATH, {
    PROJECT_ID: 'proj',
    APP_URL: 'https://svc.run.app',
    FAKE_DESCRIBE_EXIT: '0',
    FAKE_DESCRIBE_LINE: ok,
    FAKE_SERVICE_JSON: serviceJson([
      { name: 'NEWS_INGEST', value: '1' },
      { name: 'VALID_API_KEYS', value: 'fake-key-123' },
    ]),
  });
  assert.ok(!/è fallito/.test(run.stdout), 'un esito 0 non è un fallimento');
  assert.match(run.stdout, /job, flag e chiave risultano a posto/);
});

test('diagnostica feed: con APP_URL l\'ultimo giro arriva dal servizio', () => {
  const run = runScript(NEWS_FEED_SCRIPT_PATH, {
    APP_URL: 'https://svc.run.app',
    CADENCE_MIN: '5',
    HEARTBEAT: path.join(os.tmpdir(), 'heartbeat-assente.json'),
    FAKE_STATUS_BODY: JSON.stringify({
      generatedAtMs: 1,
      ingestEnabled: true,
      lastRun: {
        atMs: Date.parse('2026-12-13T00:00:00.000Z'),
        ageMs: 40 * 60_000,
        staleMs: 15 * 60_000,
        source: 'store',
      },
      hourly: {
        used: 1,
        limit: 12,
        remaining: 11,
        windowMs: 3_600_000,
        resetsAtMs: null,
        source: 'shared',
      },
    }),
  });

  assert.equal(run.status, 0);
  assert.match(run.stdout, /ultimo giro \(servizio\): 2026-12-13T00:00:00\.000Z \(40 min fa, archivio condiviso\)/);
  assert.match(run.stdout, /giri del servizio FERMI da 40 min \(soglia 15 min\)/);
  assert.match(run.stdout, /quota oraria: 1\/12 chiamate AI/);
  assert.equal(
    run.calls.filter((line) => line.includes('/api/news/status')).length,
    1,
    'una sola lettura di /api/news/status: la stessa serve a giro e quota'
  );
});

test('diagnostica feed: senza lastRun lo dice invece di inventarlo', () => {
  const run = runScript(NEWS_FEED_SCRIPT_PATH, {
    APP_URL: 'https://svc.run.app',
    HEARTBEAT: path.join(os.tmpdir(), 'heartbeat-assente.json'),
    FAKE_STATUS_BODY: JSON.stringify({ generatedAtMs: 1, ingestEnabled: true, hourly: null }),
  });

  assert.match(run.stdout, /ultimo giro \(servizio\): nessun giro registrato in archivio/);
  assert.ok(!/min fa, archivio condiviso/.test(run.stdout));
});

test('diagnostica notizie: heartbeat fermo e quota AI chiusa entrano nel riepilogo', () => {
  // Heartbeat vecchio di 30 minuti contro una cadenza di 5: tre giri saltati.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'news-heartbeat-'));
  const heartbeat = path.join(dir, 'heartbeat.json');
  fs.writeFileSync(
    heartbeat,
    JSON.stringify({
      version: 1,
      runAtMs: Date.now() - 30 * 60_000,
      status: 'ok',
      tickers: 1,
      fetched: 2,
      newItems: 1,
      lastNewsAtMs: Date.now() - 20 * 60_000,
    }),
    'utf8'
  );

  const run = runScript(NEWS_ALL_SCRIPT_PATH, {
    PROJECT_ID: 'proj',
    APP_URL: 'https://svc.run.app',
    CADENCE_MIN: '5',
    HEARTBEAT: heartbeat,
    FAKE_DESCRIBE_EXIT: '0',
    FAKE_DESCRIBE_LINE: NEWS_DESCRIBE_LINE,
    FAKE_SERVICE_JSON: serviceJson([
      { name: 'NEWS_INGEST', value: '1' },
      { name: 'VALID_API_KEYS', value: 'fake-key-123' },
    ]),
    FAKE_STATUS_BODY: JSON.stringify({
      ingestEnabled: true,
      hourly: {
        used: 12,
        limit: 12,
        remaining: 0,
        windowMs: 3_600_000,
        resetsAtMs: null,
        source: 'shared',
      },
    }),
  });
  assert.equal(run.status, 0);
  assert.match(run.stdout, /heartbeat FERMO da \d+ min/);
  assert.match(run.stdout, /l'ultimo giro registrato nell'heartbeat è fermo da \d+ min/);
  assert.match(run.stdout, /quota CHIUSA/);
  assert.match(run.stdout, /la quota oraria AI del giro è chiusa/);
  assert.match(run.stdout, /Alza NEWS_LLM_MAX_CALLS_PER_HOUR/);

  // Stessa scena, ma quota quasi chiusa: resta un posto su dodici.
  const nearly = runScript(NEWS_ALL_SCRIPT_PATH, {
    PROJECT_ID: 'proj',
    APP_URL: 'https://svc.run.app',
    CADENCE_MIN: '5',
    HEARTBEAT: heartbeat,
    FAKE_DESCRIBE_EXIT: '0',
    FAKE_DESCRIBE_LINE: NEWS_DESCRIBE_LINE,
    FAKE_SERVICE_JSON: serviceJson([
      { name: 'NEWS_INGEST', value: '1' },
      { name: 'VALID_API_KEYS', value: 'fake-key-123' },
    ]),
    FAKE_STATUS_BODY: JSON.stringify({
      ingestEnabled: true,
      hourly: {
        used: 11,
        limit: 12,
        remaining: 1,
        windowMs: 3_600_000,
        resetsAtMs: null,
        source: 'shared',
      },
    }),
  });
  fs.rmSync(dir, { recursive: true, force: true });

  assert.match(nearly.stdout, /quota quasi chiusa/);
  assert.match(nearly.stdout, /la quota oraria AI del giro è quasi chiusa/);
  assert.ok(!/la quota oraria AI del giro è chiusa/.test(nearly.stdout), 'quasi chiusa non è chiusa');
});

test('diagnostica notizie: il riepilogo usa l\'ultimo giro del servizio, non il file locale', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'news-lastrun-'));
  const heartbeat = path.join(dir, 'heartbeat.json');
  // File locale vecchio di 60 minuti: da solo direbbe "fermo".
  fs.writeFileSync(
    heartbeat,
    JSON.stringify({ version: 1, runAtMs: Date.now() - 60 * 60_000, status: 'ok' }),
    'utf8'
  );

  const baseEnv = {
    PROJECT_ID: 'proj',
    APP_URL: 'https://svc.run.app',
    CADENCE_MIN: '5',
    HEARTBEAT: heartbeat,
    FAKE_DESCRIBE_EXIT: '0',
    FAKE_DESCRIBE_LINE: NEWS_DESCRIBE_LINE,
    FAKE_SERVICE_JSON: serviceJson([
      { name: 'NEWS_INGEST', value: '1' },
      { name: 'VALID_API_KEYS', value: 'fake-key-123' },
    ]),
  };

  // Servizio fermo: il passo arriva da `lastRun`, con i minuti del servizio.
  const stopped = runScript(NEWS_ALL_SCRIPT_PATH, {
    ...baseEnv,
    FAKE_STATUS_BODY: JSON.stringify({
      ingestEnabled: true,
      lastRun: { atMs: 1, ageMs: 40 * 60_000, staleMs: 15 * 60_000, source: 'store' },
      hourly: null,
    }),
  });
  assert.match(stopped.stdout, /ultimo giro \(servizio\): .* \(40 min fa, archivio condiviso\)/);
  assert.match(stopped.stdout, /l'ultimo giro del servizio è fermo da 40 min/);
  assert.ok(
    !/l'ultimo giro registrato nell'heartbeat è fermo/.test(stopped.stdout),
    'col dato del servizio il file locale non decide'
  );

  // Servizio fresco ma file locale vecchio: nessun allarme di giro fermo.
  const fresh = runScript(NEWS_ALL_SCRIPT_PATH, {
    ...baseEnv,
    FAKE_STATUS_BODY: JSON.stringify({
      ingestEnabled: true,
      lastRun: { atMs: Date.now() - 2 * 60_000, ageMs: 2 * 60_000, staleMs: 15 * 60_000, source: 'store' },
      hourly: null,
    }),
  });
  const summary = fresh.stdout.split('== Riepilogo: cosa fare adesso ==')[1] ?? '';
  assert.match(summary, /job, flag e chiave risultano a posto/);
  assert.ok(!/è fermo da/.test(summary), 'il file locale vecchio non deve allarmare il riepilogo');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('diagnostica notizie: NEWS_INGEST 12 o 10 non vale come acceso', () => {
  for (const value of ['12', '10']) {
    const run = runScript(NEWS_ALL_SCRIPT_PATH, {
      PROJECT_ID: 'proj',
      APP_URL: 'https://svc.run.app',
      FAKE_DESCRIBE_EXIT: '0',
      FAKE_DESCRIBE_LINE: NEWS_DESCRIBE_LINE,
      FAKE_SERVICE_JSON: serviceJson([
        { name: 'NEWS_INGEST', value },
        { name: 'VALID_API_KEYS', value: 'fake-key-123' },
      ]),
    });

    assert.equal(run.status, 0);
    assert.match(run.stdout, new RegExp(`NEWS_INGEST: ${value} — spento`));
    assert.match(run.stdout, /NEWS_INGEST non vale 1: la route risponde 404/);
    assert.match(run.stdout, /--update-env-vars=NEWS_INGEST=1/);
    assert.ok(
      !/job, flag e chiave risultano a posto/.test(run.stdout),
      `NEWS_INGEST=${value} non deve risultare acceso`
    );
  }
});

test('job scheduler: senza risposta il controllo della route stampa 000 una volta sola', () => {
  // Stessa regola dello script notizie: `curl -w` scrive già `000`, quindi il
  // fallback non deve aggiungerne un secondo ("000000"), e un output vuoto
  // deve valere 000 e finire nel ramo "nessuna risposta".
  for (const scriptPath of [SCRIPT_PATH, NEWS_CREATE_SCRIPT_PATH]) {
    const run = runScript(scriptPath, {
      PROJECT_ID: 'proj',
      APP_URL: 'https://svc.run.app',
      FAKE_CURL_STATUS: '000',
      FAKE_CURL_EXIT: '28',
    });
    assert.notEqual(run.status, 0, `${scriptPath}: senza preflight il job non si crea`);
    assert.match(run.stderr, /nessuna risposta/i);
    assert.ok(!/000000/.test(run.stderr), `${scriptPath}: il codice non deve essere raddoppiato`);
    assert.ok(
      !run.calls.some((line) => line.startsWith('gcloud scheduler jobs create')),
      `${scriptPath}: la route muta ferma la creazione`
    );
  }

  // Anche senza alcun codice stampato da curl il ramo è quello giusto.
  const empty = runScript(SCRIPT_PATH, {
    PROJECT_ID: 'proj',
    APP_URL: 'https://svc.run.app',
    FAKE_CURL_PRINT: '',
    FAKE_CURL_EXIT: '7',
  });
  assert.notEqual(empty.status, 0);
  assert.match(empty.stderr, /Nessuna risposta da https:\/\/svc\.run\.app/);
  assert.ok(!/ricevuto 000000/.test(empty.stderr));
});

test('job notizie: senza risposta il controllo della route stampa 000 una volta sola', () => {
  // `curl` con `-w` scrive già `000`: un `|| echo 000` in più dava "000000",
  // un codice che non esiste e che nasconde il consiglio di usare SKIP_PREFLIGHT.
  const run = runScript(NEWS_CREATE_SCRIPT_PATH, {
    PROJECT_ID: 'proj',
    APP_URL: 'https://svc.run.app',
    FAKE_CURL_STATUS: '000',
    FAKE_CURL_EXIT: '28',
  });

  assert.notEqual(run.status, 0, 'senza preflight il job non si crea');
  assert.match(run.stderr, /route: nessuna risposta/);
  assert.match(run.stderr, /SKIP_PREFLIGHT=1/);
  assert.ok(!/000000/.test(run.stderr), 'il codice non deve essere raddoppiato');
  assert.ok(
    !run.calls.some((line) => line.startsWith('gcloud scheduler jobs create')),
    'la route muta ferma la creazione'
  );
});

test('diagnostica notizie: job allineato, ultimo tentativo e 401 in un comando', () => {
  const run = runScript(NEWS_DIAGNOSE_SCRIPT_PATH, {
    PROJECT_ID: 'proj',
    APP_URL: 'https://svc.run.app',
    FAKE_DESCRIBE_EXIT: '0',
    FAKE_DESCRIBE_LINE: NEWS_DESCRIBE_LINE,
    FAKE_SERVICE_JSON: serviceJson([
      { name: 'NEWS_INGEST', value: '1' },
      { name: 'VALID_API_KEYS', value: 'altra-chiave,fake-key-123' },
    ]),
  });

  assert.equal(run.status, 0, 'la diagnostica riporta, non fallisce');
  assert.match(run.stdout, /job: esiste \(news-refresh in europe-west1, stato ENABLED\)/);
  assert.match(run.stdout, /schedule: \*\/5 7-22 \* \* 1-5 \(come la definizione\)/);
  assert.match(run.stdout, /uri: https:\/\/svc\.run\.app\/api\/news\/refresh \(come la definizione\)/);
  assert.match(run.stdout, /attemptDeadline: 180s \(come la definizione\)/);
  assert.match(run.stdout, /ultimo tentativo: 2026-12-12T23:20:00Z/);
  assert.match(run.stdout, /esito: 0 = chiamata riuscita/);
  assert.match(run.stdout, /senza chiave: 401/);
  assert.match(run.stdout, /diagnose_news_feed\.sh/);
  assert.match(run.stdout, /secret: presente e leggibile \(news-api-key, 12 caratteri\)/);
  assert.match(run.stdout, /NEWS_INGEST: 1 \(giro attivo\)/);
  assert.match(run.stdout, /VALID_API_KEYS: 2 chiavi sul servizio svc/);
  assert.match(run.stdout, /chiave del secret: ACCETTATA da VALID_API_KEYS/);
  assert.ok(
    !run.stdout.includes('fake-key-123') && !run.stderr.includes('fake-key-123'),
    'la chiave non viene mai stampata'
  );
  assert.ok(
    !run.calls.some((line) => line.includes('x-api-key:')),
    'sola lettura: nessuna chiamata autenticata, nessun giro reale'
  );
});

test('diagnostica notizie: una chiave fuori da VALID_API_KEYS spiega la 401', () => {
  const run = runScript(NEWS_DIAGNOSE_SCRIPT_PATH, {
    PROJECT_ID: 'proj',
    APP_URL: 'https://svc.run.app',
    SERVICE: 'servizio-news',
    FAKE_DESCRIBE_EXIT: '0',
    FAKE_DESCRIBE_LINE: NEWS_DESCRIBE_LINE,
    FAKE_SERVICE_JSON: serviceJson([{ name: 'VALID_API_KEYS', value: 'solo-un-altra-chiave' }]),
  });

  assert.equal(run.status, 0);
  assert.match(run.stdout, /VALID_API_KEYS: 1 chiavi sul servizio servizio-news/);
  assert.match(run.stdout, /chiave del secret: NON presente in VALID_API_KEYS/);
  assert.match(run.stdout, /causa della 401/);
  assert.ok(!run.stdout.includes('fake-key-123'), 'la chiave non viene stampata');
});

test('diagnostica notizie: secret assente o vuoto non viene dato per buono', () => {
  const missing = runScript(NEWS_DIAGNOSE_SCRIPT_PATH, {
    PROJECT_ID: 'proj',
    APP_URL: 'https://svc.run.app',
    FAKE_DESCRIBE_EXIT: '0',
    FAKE_DESCRIBE_LINE: NEWS_DESCRIBE_LINE,
    FAKE_SECRET_DESCRIBE_EXIT: '1',
    FAKE_SERVICE_JSON: serviceJson([{ name: 'VALID_API_KEYS', value: 'fake-key-123' }]),
  });
  assert.match(missing.stdout, /secret: ASSENTE \(news-api-key in proj\)/);
  assert.match(missing.stdout, /chiave del secret: non verificata/);
  assert.ok(!/chiave del secret: ACCETTATA/.test(missing.stdout));

  const empty = runScript(NEWS_DIAGNOSE_SCRIPT_PATH, {
    PROJECT_ID: 'proj',
    APP_URL: 'https://svc.run.app',
    FAKE_DESCRIBE_EXIT: '0',
    FAKE_DESCRIBE_LINE: NEWS_DESCRIBE_LINE,
    FAKE_SECRET_VALUE: '',
    FAKE_SERVICE_JSON: serviceJson([{ name: 'VALID_API_KEYS', value: 'fake-key-123' }]),
  });
  assert.match(empty.stdout, /secret: presente ma senza una versione leggibile/);
  assert.match(empty.stdout, /chiave del secret: non verificata/);
});

test('diagnostica notizie: NEWS_INGEST spento o assente spiega il 404', () => {
  const off = runScript(NEWS_DIAGNOSE_SCRIPT_PATH, {
    PROJECT_ID: 'proj',
    APP_URL: 'https://svc.run.app',
    FAKE_DESCRIBE_EXIT: '0',
    FAKE_DESCRIBE_LINE: NEWS_DESCRIBE_LINE,
    FAKE_SERVICE_JSON: serviceJson([
      { name: 'NEWS_INGEST', value: '0' },
      { name: 'VALID_API_KEYS', value: 'fake-key-123' },
    ]),
  });
  assert.match(off.stdout, /NEWS_INGEST: 0 — spento: la route \/api\/news\/refresh risponde 404/);
  assert.ok(!/NEWS_INGEST: 1/.test(off.stdout), 'un flag a 0 non deve sembrare acceso');

  const missing = runScript(NEWS_DIAGNOSE_SCRIPT_PATH, {
    PROJECT_ID: 'proj',
    APP_URL: 'https://svc.run.app',
    FAKE_DESCRIBE_EXIT: '0',
    FAKE_DESCRIBE_LINE: NEWS_DESCRIBE_LINE,
    FAKE_SERVICE_JSON: serviceJson([{ name: 'VALID_API_KEYS', value: 'fake-key-123' }]),
  });
  assert.match(missing.stdout, /NEWS_INGEST: ASSENTE sul servizio svc/);
  assert.match(missing.stdout, /risponde 404; impostalo a 1/);
});

test('diagnostica notizie: senza VALID_API_KEYS sul servizio lo dice', () => {
  const run = runScript(NEWS_DIAGNOSE_SCRIPT_PATH, {
    PROJECT_ID: 'proj',
    APP_URL: 'https://svc.run.app',
    FAKE_DESCRIBE_EXIT: '0',
    FAKE_DESCRIBE_LINE: NEWS_DESCRIBE_LINE,
    FAKE_SERVICE_JSON: serviceJson([{ name: 'NEWS_INGEST', value: '1' }]),
  });
  assert.match(run.stdout, /VALID_API_KEYS: ASSENTE sul servizio svc/);
  assert.match(run.stdout, /ogni chiamata con chiave riceve 401/);
});

test('diagnostica notizie: dice la deriva dalla definizione', () => {
  const drifted = [
    'PAUSED',
    '*/15 * * * *',
    'https://altro.run.app/api/news/refresh',
    '300s',
    '2026-12-12T23:20:00Z',
    '500',
  ].join('\t');
  const run = runScript(NEWS_DIAGNOSE_SCRIPT_PATH, {
    PROJECT_ID: 'proj',
    APP_URL: 'https://svc.run.app',
    FAKE_DESCRIBE_EXIT: '0',
    FAKE_DESCRIBE_LINE: drifted,
  });

  assert.equal(run.status, 0);
  assert.match(run.stdout, /stato PAUSED/);
  assert.match(run.stdout, /il job è PAUSED/);
  assert.match(run.stdout, /schedule: \*\/15 \* \* \* \* — DIVERGE dalla definizione/);
  assert.match(run.stdout, /attemptDeadline: 300s — DIVERGE dalla definizione \(180s\)/);
  assert.match(run.stdout, /create_cloud_scheduler_news\.sh per allinearlo/);
  assert.match(run.stdout, /esito: 500 — il servizio ha risposto con errore/);
});

test('diagnostica notizie: job assente e flag spento si distinguono', () => {
  const missing = runScript(NEWS_DIAGNOSE_SCRIPT_PATH, {
    PROJECT_ID: 'proj',
    APP_URL: 'https://svc.run.app',
    FAKE_DESCRIBE_EXIT: '1',
  });
  assert.match(missing.stdout, /job: NON esiste/);
  assert.match(missing.stdout, /create_cloud_scheduler_news\.sh/);

  const noFlag = runScript(NEWS_DIAGNOSE_SCRIPT_PATH, {
    PROJECT_ID: 'proj',
    APP_URL: 'https://svc.run.app',
    FAKE_DESCRIBE_EXIT: '0',
    FAKE_DESCRIBE_LINE: NEWS_DESCRIBE_LINE,
    FAKE_CURL_STATUS: '404',
  });
  assert.match(noFlag.stdout, /senza chiave: 404 — manca NEWS_INGEST=1/);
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

test('controllo reale notizie: senza APP_URL e senza SERVICE si ferma prima del job', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'news-check-'));
  const logPath = path.join(dir, 'news_job_check.log');
  try {
    const run = runScript(NEWS_CHECK_SCRIPT_PATH, {
      PROJECT_ID: 'proj',
      LOG_FILE: logPath,
      RUN_WAIT_SECONDS: '0',
    });

    assert.notEqual(run.status, 0, 'senza URL il controllo non può girare');
    assert.match(run.stdout, /manca APP_URL e manca SERVICE/);
    assert.match(run.stdout, /SERVICE=nome-servizio/);
    assert.ok(
      !run.calls.some((line) => line.includes('scheduler jobs create')),
      'nessun job creato con un URL indovinato'
    );
    assert.ok(
      !run.calls.some((line) => line.includes('run services list')),
      'nessun servizio preso dalla lista (niente head -1)'
    );
    assert.match(fs.readFileSync(logPath, 'utf8'), /manca APP_URL e manca SERVICE/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('controllo reale notizie: un SERVICE senza URL si ferma con un messaggio', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'news-check-'));
  const logPath = path.join(dir, 'news_job_check.log');
  try {
    const run = runScript(NEWS_CHECK_SCRIPT_PATH, {
      PROJECT_ID: 'proj',
      SERVICE: 'svc',
      LOG_FILE: logPath,
      RUN_WAIT_SECONDS: '0',
      // Servizio inesistente nella regione: `describe` non dà nessun URL.
      FAKE_SERVICE_RESOLVED_URL: '',
    });

    assert.notEqual(run.status, 0);
    assert.match(run.stdout, /APP_URL non impostata: la ricavo dal servizio svc/);
    assert.match(run.stdout, /non ha restituito un URL/);
    assert.ok(
      !run.calls.some((line) => line.includes('scheduler jobs create')),
      'senza URL non si crea il job'
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('controllo reale notizie: con SERVICE ricava APP_URL e fa i quattro passi in un log', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'news-check-'));
  const logPath = path.join(dir, 'news_job_check.log');
  try {
    const run = runScript(NEWS_CHECK_SCRIPT_PATH, {
      PROJECT_ID: 'proj',
      SERVICE: 'svc',
      LOG_FILE: logPath,
      RUN_WAIT_SECONDS: '60',
      FAKE_DESCRIBE_LINE: NEWS_DESCRIBE_LINE,
      // Dopo `jobs run` l'ora del tentativo cambia: il passo 3 deve leggere
      // questa, non quella di prima del giro.
      FAKE_DESCRIBE_LINE_AFTER_RUN: NEWS_DESCRIBE_LINE_AFTER_RUN,
      FAKE_SERVICE_JSON: serviceJson([
        { name: 'NEWS_INGEST', value: '1' },
        { name: 'VALID_API_KEYS', value: 'fake-key-123' },
      ]),
      FAKE_STATUS_BODY: JSON.stringify({ ingestEnabled: true }),
      FAKE_FEED_BODY: JSON.stringify({ generatedAtMs: 1, tickers: [] }),
    });

    assert.equal(run.status, 0, 'i quattro passi riescono');
    assert.match(run.stdout, /APP_URL risolta: https:\/\/svc\.run\.app/);
    assert.match(run.stdout, /== 1\/4 — crea o aggiorna il job news-refresh ==/);
    assert.match(run.stdout, /passo 1: exit 0/);
    assert.match(run.stdout, /== 2\/4 — giro manuale ==/);
    assert.match(run.stdout, /ultimo tentativo prima del giro: 2026-12-12T23:20:00Z/);
    assert.match(run.stdout, /passo 2: exit 0/);
    assert.match(run.stdout, /nuovo tentativo registrato dopo 0s: 2026-12-13T00:05:00Z/);
    assert.ok(
      !/nessun nuovo tentativo/.test(run.stdout),
      'quando l\'ora cambia non serve un avviso'
    );
    assert.match(run.stdout, /ultimo tentativo: 2026-12-13T00:05:00Z/, 'il passo 3 legge il giro nuovo');
    assert.match(run.stdout, /== 3\/4 — stato del job ==/);
    assert.match(run.stdout, /schedule: \*\/5 7-22 \* \* 1-5/);
    assert.match(run.stdout, /uri: https:\/\/svc\.run\.app\/api\/news\/refresh/);
    assert.match(run.stdout, /== 4\/4 — diagnostica completa/);
    assert.match(run.stdout, /== Giro notizie ==/, 'la diagnostica viene eseguita davvero');
    assert.ok(
      run.calls.some((line) => line.startsWith('gcloud scheduler jobs run news-refresh')),
      'il giro manuale parte'
    );
    assert.ok(
      run.calls.some((line) => line.startsWith('gcloud run services describe svc')),
      'APP_URL arriva dal servizio dichiarato'
    );
    assert.ok(!run.stdout.includes('fake-key-123'), 'la chiave non finisce nel log');
    assert.ok(!/command not found/.test(run.stdout), 'nessuna variabile scambiata per un comando');

    // Un solo log: quello che si vede a schermo è quello che resta nel file.
    assert.equal(fs.readFileSync(logPath, 'utf8'), run.stdout);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('controllo reale notizie: con APP_URL non cerca nessun servizio', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'news-check-'));
  const logPath = path.join(dir, 'news_job_check.log');
  try {
    const run = runScript(NEWS_CHECK_SCRIPT_PATH, {
      PROJECT_ID: 'proj',
      APP_URL: 'https://svc.run.app',
      LOG_FILE: logPath,
      RUN_WAIT_SECONDS: '0',
      FAKE_DESCRIBE_LINE: NEWS_DESCRIBE_LINE,
      FAKE_SERVICE_JSON: serviceJson([
        { name: 'NEWS_INGEST', value: '1' },
        { name: 'VALID_API_KEYS', value: 'fake-key-123' },
      ]),
      FAKE_STATUS_BODY: JSON.stringify({ ingestEnabled: true }),
      FAKE_FEED_BODY: JSON.stringify({ generatedAtMs: 1, tickers: [] }),
    });

    assert.equal(run.status, 0);
    assert.ok(!/APP_URL risolta/.test(run.stdout), 'APP_URL data non viene riscritta');
    assert.match(run.stdout, /== 4\/4 — diagnostica completa/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('controllo reale notizie: se il nuovo tentativo non appare lo dice', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'news-check-'));
  const logPath = path.join(dir, 'news_job_check.log');
  try {
    const run = runScript(NEWS_CHECK_SCRIPT_PATH, {
      PROJECT_ID: 'proj',
      APP_URL: 'https://svc.run.app',
      LOG_FILE: logPath,
      // Tetto a zero: nessuna attesa, il test non dorme. L'ora non cambia mai:
      // è il caso di un giro che non si registra.
      RUN_WAIT_SECONDS: '0',
      FAKE_DESCRIBE_LINE: NEWS_DESCRIBE_LINE,
      FAKE_SERVICE_JSON: serviceJson([
        { name: 'NEWS_INGEST', value: '1' },
        { name: 'VALID_API_KEYS', value: 'fake-key-123' },
      ]),
      FAKE_STATUS_BODY: JSON.stringify({ ingestEnabled: true }),
      FAKE_FEED_BODY: JSON.stringify({ generatedAtMs: 1, tickers: [] }),
    });

    assert.equal(run.status, 0, 'un tentativo lento avvisa, non fa fallire il comando');
    assert.match(run.stdout, /ultimo tentativo prima del giro: 2026-12-12T23:20:00Z/);
    assert.match(run.stdout, /nessun nuovo tentativo entro 0s/);
    assert.match(run.stdout, /può mostrare ancora il tentativo precedente/);
    assert.match(run.stdout, /== 3\/4 — stato del job ==/, 'il passo 3 rilegge lo stesso');
    assert.match(run.stdout, /ultimo tentativo: 2026-12-12T23:20:00Z/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
