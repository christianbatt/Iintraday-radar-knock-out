#!/usr/bin/env bash
# Helper condiviso per la definizione del job Cloud Scheduler.
#
# Sostituisce le copie che stavano in `create_cloud_scheduler_autofill.sh` e
# `diagnose_cloud_scheduler_autofill.sh`: percorso della definizione, parser dei
# campi, id del job e URI con `${APP_URL}` risolto vivono solo qui.
#
# Chi lo usa imposta `DEFINITION` (e `APP_URL` per l'URI) e lo carica con
# `. "$ROOT_DIR/scripts/lib/cloud_scheduler_definition.sh"`.

# Percorso della definizione dentro il repository.
cloud_scheduler_definition_path() {
  printf '%s/deploy/cloud-scheduler/shadow-v1-live-collect.json' "${1:?serve la root del progetto}"
}

# Campo della definizione da un percorso puntato (es. `httpTarget.uri`).
read_def() {
  : "${DEFINITION:?DEFINITION non impostata prima di read_def}"
  node -e '
    const def = require(process.argv[1]);
    const value = process.argv[2]
      .split(".")
      .reduce((node, key) => (node == null ? undefined : node[key]), def);
    if (value === undefined || value === null) process.exit(1);
    process.stdout.write(String(value));
  ' "$DEFINITION" "${1:?campo mancante}"
}

# Id del job: ultimo segmento di `name` (`…/jobs/shadow-v1-live-collect`).
read_def_job_id() {
  local name
  name="$(read_def name)" || return 1
  printf '%s' "${name##*/}"
}

# URI del job con `${APP_URL}` sostituito dall'ambiente.
read_def_uri() {
  : "${APP_URL:?APP_URL non impostata prima di read_def_uri}"
  local template
  template="$(read_def httpTarget.uri)" || return 1
  printf '%s' "${template/\$\{APP_URL\}/${APP_URL%/}}"
}
