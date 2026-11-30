/**
 * Test della risoluzione del progetto Firebase usata dal benchmark del budget
 * (`--firestore`) e allineata a `server.ts`.
 *
 * Il difetto che questi test chiudono: la modalita' Firestore leggeva solo le
 * variabili d'ambiente, quindi su una macchina configurata col solo
 * `firebase-applet-config.json` (il file che `server.ts` usa come fallback) il
 * benchmark si dichiarava "non misurabile" mentre il servizio funzionava.
 *
 * Niente rete, niente Firebase: solo la funzione pura con `fileExists`/`readFile`
 * iniettati e il file vero in una directory temporanea per il caso integrato.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { resolveFirebaseTarget } from '../../server/firebaseTarget';

test('solo variabili d\'ambiente: progetto e database da env', () => {
  const target = resolveFirebaseTarget({
    env: {
      FIREBASE_PROJECT_ID: 'progetto-env',
      FIRESTORE_DATABASE_ID: 'db-env',
    },
    fileExists: () => false,
  });
  assert.equal(target.projectId, 'progetto-env');
  assert.equal(target.databaseId, 'db-env');
  assert.equal(target.projectIdSource, 'env');
  assert.equal(target.databaseIdSource, 'env');
  assert.equal(target.configFileFound, false);
  assert.equal(target.configFileError, null);
});

test('catena delle variabili: FIREBASE_PROJECT_ID vince su GOOGLE_CLOUD_PROJECT', () => {
  const target = resolveFirebaseTarget({
    env: {
      GOOGLE_CLOUD_PROJECT: 'progetto-cloud',
      GCLOUD_PROJECT: 'progetto-gcloud',
      VITE_FIREBASE_PROJECT_ID: 'progetto-vite',
    },
    fileExists: () => false,
  });
  assert.equal(target.projectId, 'progetto-cloud');
});

test('solo firebase-applet-config.json: progetto e database dal file', () => {
  const target = resolveFirebaseTarget({
    env: {},
    configPath: '/finto/firebase-applet-config.json',
    fileExists: () => true,
    readFile: () => JSON.stringify({ projectId: 'da-file', firestoreDatabaseId: 'db-file' }),
  });
  assert.equal(target.projectId, 'da-file');
  assert.equal(target.databaseId, 'db-file');
  assert.equal(target.projectIdSource, 'config-file');
  assert.equal(target.databaseIdSource, 'config-file');
  assert.equal(target.configFileFound, true);
});

test('precedenza mista: progetto da env, database dal file', () => {
  const target = resolveFirebaseTarget({
    env: { FIREBASE_PROJECT_ID: 'progetto-env' },
    configPath: '/finto/firebase-applet-config.json',
    fileExists: () => true,
    readFile: () => JSON.stringify({ projectId: 'da-file', firestoreDatabaseId: 'db-file' }),
  });
  assert.equal(target.projectId, 'progetto-env');
  assert.equal(target.databaseId, 'db-file');
  assert.equal(target.projectIdSource, 'env');
  assert.equal(target.databaseIdSource, 'config-file');
});

test('FIRESTORE_DATABASE_ID batte il database del file, come in server.ts', () => {
  const target = resolveFirebaseTarget({
    env: { FIRESTORE_DATABASE_ID: 'db-env' },
    configPath: '/finto/firebase-applet-config.json',
    fileExists: () => true,
    readFile: () => JSON.stringify({ firestoreDatabaseId: 'db-file' }),
  });
  assert.equal(target.databaseId, 'db-env');
  assert.equal(target.databaseIdSource, 'env');
  assert.equal(target.projectId, '');
  assert.equal(target.projectIdSource, 'none');
});

test('file illeggibile o non JSON: si prosegue con le env, motivo dichiarato', () => {
  const target = resolveFirebaseTarget({
    env: { FIREBASE_PROJECT_ID: 'progetto-env' },
    configPath: '/finto/firebase-applet-config.json',
    fileExists: () => true,
    readFile: () => '{ non json',
  });
  assert.equal(target.projectId, 'progetto-env');
  assert.equal(target.databaseId, '(default)');
  assert.equal(target.configFileFound, false);
  assert.match(target.configFileError ?? '', /non leggibile o non JSON/);
});

test('file JSON ma non oggetto: ignorato senza lanciare', () => {
  const target = resolveFirebaseTarget({
    env: {},
    configPath: '/finto/firebase-applet-config.json',
    fileExists: () => true,
    readFile: () => '[1,2,3]',
  });
  assert.equal(target.projectId, '');
  assert.equal(target.configFileFound, false);
  assert.match(target.configFileError ?? '', /non oggetto/);
});

test('segnaposto del template vale come non impostato', () => {
  const target = resolveFirebaseTarget({
    env: { FIREBASE_PROJECT_ID: 'YOUR_FIREBASE_PROJECT_ID' },
    configPath: '/finto/firebase-applet-config.json',
    fileExists: () => true,
    readFile: () => JSON.stringify({ projectId: 'da-file' }),
  });
  assert.equal(target.projectId, 'da-file');
  assert.equal(target.projectIdSource, 'config-file');
});

test('server.ts usa la stessa funzione invece della catena duplicata', () => {
  const source = fs.readFileSync(path.join(process.cwd(), 'server.ts'), 'utf8');
  assert.match(source, /import \{ resolveFirebaseTarget \} from '\.\/src\/server\/firebaseTarget';/);
  assert.match(source, /resolveFirebaseTarget\(\{\s*\n\s*env: process\.env,/);
  assert.match(source, /const firebaseProjectId = firebaseTarget\.projectId;/);
  assert.match(source, /const firebaseDatabaseId = firebaseTarget\.databaseId;/);
  // La catena inline non deve tornare: sarebbe una seconda verità sulla precedenza.
  assert.doesNotMatch(source, /firebaseProjectId \|\|=/);
  assert.doesNotMatch(source, /JSON\.parse\(fs\.readFileSync\(firebaseLocalConfigPath/);
});

test('file vero in una directory temporanea, come lo legge lo script', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'firebase-target-'));
  try {
    const configPath = path.join(dir, 'firebase-applet-config.json');
    fs.writeFileSync(
      configPath,
      JSON.stringify({ projectId: 'progetto-da-disco', firestoreDatabaseId: 'db-da-disco' })
    );
    const target = resolveFirebaseTarget({ env: {}, configPath });
    assert.equal(target.projectId, 'progetto-da-disco');
    assert.equal(target.databaseId, 'db-da-disco');
    assert.equal(target.configFileFound, true);
    assert.equal(target.configFileError, null);

    const missing = resolveFirebaseTarget({
      env: {},
      configPath: path.join(dir, 'assente.json'),
    });
    assert.equal(missing.projectId, '');
    assert.equal(missing.databaseId, '(default)');
    assert.equal(missing.configFileFound, false);
    assert.equal(missing.configFileError, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
