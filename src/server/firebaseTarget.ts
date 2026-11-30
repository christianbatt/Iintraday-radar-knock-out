import fs from 'node:fs';

/**
 * Risoluzione del progetto Firebase e del database Firestore, con la stessa
 * precedenza di `server.ts`:
 *
 *   projectId: FIREBASE_PROJECT_ID -> GOOGLE_CLOUD_PROJECT -> GCLOUD_PROJECT
 *              -> VITE_FIREBASE_PROJECT_ID -> firebase-applet-config.json
 *   databaseId: FIRESTORE_DATABASE_ID -> firebase-applet-config.json
 *              -> '(default)'
 *
 * Il file locale viene letto solo se esiste, e un file illeggibile o non JSON
 * non e' un errore: si prosegue con le variabili d'ambiente. Le variabili
 * d'ambiente hanno sempre la precedenza; il file serve solo a riempire i vuoti,
 * esattamente come in `server.ts`, cosi' gli script di misura non hanno un
 * progetto diverso da quello del servizio.
 *
 * Unica divergenza deliberata: il segnaposto `YOUR_FIREBASE_PROJECT_ID` dei
 * template vale come "non impostato" (come fa gia' `src/services/firebaseSync.ts`),
 * perche' misurarci sopra darebbe un errore di rete invece di un motivo chiaro.
 */

export const FIREBASE_APPLET_CONFIG_FILE = 'firebase-applet-config.json';
export const FIREBASE_PROJECT_PLACEHOLDER = 'YOUR_FIREBASE_PROJECT_ID';

export type FirebaseTargetSource = 'none' | 'env' | 'config-file';

export interface FirebaseTarget {
  /** Vuoto quando nessuna fonte lo fornisce: chi chiama decide se e' un errore. */
  projectId: string;
  databaseId: string;
  /** Da dove arriva il project id (mai dal database: vedi `databaseIdSource`). */
  projectIdSource: FirebaseTargetSource;
  databaseIdSource: 'env' | 'config-file' | 'default';
  /** True quando il file esiste ed e' stato letto senza errori. */
  configFileFound: boolean;
  /** Motivo leggibile se il file esiste ma non e' utilizzabile. */
  configFileError: string | null;
}

export interface ResolveFirebaseTargetOptions {
  /**
   * Variabili d'ambiente, sempre passate dal chiamante: questo modulo resta puro
   * e fuori dal grafo del client (dove `process` non esiste).
   */
  env: Record<string, string | undefined>;
  /** Percorso del file locale; default: `firebase-applet-config.json` nella cwd. */
  configPath?: string;
  /** Iniezione per i test: sostituisce `fs.existsSync`. */
  fileExists?: (path: string) => boolean;
  /** Iniezione per i test: sostituisce `fs.readFileSync`. */
  readFile?: (path: string) => string;
}

function clean(value: unknown): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  return trimmed === FIREBASE_PROJECT_PLACEHOLDER ? '' : trimmed;
}

function firstEnv(
  env: Record<string, string | undefined>,
  keys: readonly string[]
): { value: string; key: string | null } {
  for (const key of keys) {
    const value = clean(env[key]);
    if (value) return { value, key };
  }
  return { value: '', key: null };
}

export function resolveFirebaseTarget(options: ResolveFirebaseTargetOptions): FirebaseTarget {
  const env = options.env;
  const configPath = options.configPath ?? FIREBASE_APPLET_CONFIG_FILE;
  const fileExists = options.fileExists ?? ((path: string) => fs.existsSync(path));
  const readFile = options.readFile ?? ((path: string) => fs.readFileSync(path, 'utf8'));

  const envProject = firstEnv(env, [
    'FIREBASE_PROJECT_ID',
    'GOOGLE_CLOUD_PROJECT',
    'GCLOUD_PROJECT',
    'VITE_FIREBASE_PROJECT_ID',
  ]);
  const envDatabase = clean(env.FIRESTORE_DATABASE_ID);

  let fileProject = '';
  let fileDatabase = '';
  let configFileFound = false;
  let configFileError: string | null = null;

  if (fileExists(configPath)) {
    try {
      const parsed: unknown = JSON.parse(readFile(configPath));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        fileProject = clean(record.projectId);
        fileDatabase = clean(record.firestoreDatabaseId);
        configFileFound = true;
      } else {
        configFileError = 'contenuto non oggetto: file ignorato';
      }
    } catch (error) {
      configFileError = `file non leggibile o non JSON: ${
        error instanceof Error ? error.message : String(error)
      }`;
    }
  }

  const projectId = envProject.value || fileProject;
  const databaseId = envDatabase || fileDatabase || '(default)';

  return {
    projectId,
    databaseId,
    projectIdSource: envProject.value ? 'env' : fileProject ? 'config-file' : 'none',
    databaseIdSource: envDatabase ? 'env' : fileDatabase ? 'config-file' : 'default',
    configFileFound,
    configFileError,
  };
}
