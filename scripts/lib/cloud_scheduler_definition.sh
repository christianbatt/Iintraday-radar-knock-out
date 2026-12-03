#!/usr/bin/env bash
# Helper condiviso per la definizione del job Cloud Scheduler.
#
# Sostituisce le copie che stavano in `create_cloud_scheduler_autofill.sh` e
# `diagnose_cloud_scheduler_autofill.sh`: percorso della definizione, parser dei
# campi, id del job, URI con `${APP_URL}` risolto e confronto del job dal vivo
# con la definizione vivono solo qui.
#
# Chi lo usa imposta `DEFINITION` (e `APP_URL` per l'URI) e, per il confronto,
# `JOB_ID`, `PROJECT_ID` e `LOCATION`; poi lo carica con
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

# --- Confronto del job dal vivo con la definizione ---------------------------

# Campi riletti dal vivo: una riga con separatore tab, nello stesso ordine di
# `read_job_fields`.
JOB_FIELDS_FORMAT='value(state,schedule,httpTarget.uri,attemptDeadline,lastAttemptTime,status.code)'

# Durata in secondi nei due formati che possono arrivare: quello della REST API
# (`180s`, o `3m`/`1h30m` scritti a mano) e quello ISO 8601 che `gcloud` produce se
# applica il transform sulle durate (`PT3M`). Esce 1 su qualunque altro formato,
# così nessuno lo confonde con zero secondi.
duration_to_seconds() {
  local v="${1:-}" total=0 n unit
  case "$v" in
    P*)
      # Solo la parte tempo: una deadline è in secondi o minuti, mai in giorni.
      case "$v" in
        *T*) v="${v#*T}" ;;
        *) return 1 ;;
      esac
      while [[ "$v" =~ ^([0-9]+)(\.[0-9]+)?([HMS])(.*)$ ]]; do
        n="${BASH_REMATCH[1]}" unit="${BASH_REMATCH[3]}" v="${BASH_REMATCH[4]}"
        case "$unit" in
          H) total=$((total + 10#$n * 3600)) ;;
          M) total=$((total + 10#$n * 60)) ;;
          S) total=$((total + 10#$n)) ;;
        esac
      done
      if [ -n "$v" ]; then return 1; fi
      echo "$total"
      return 0 ;;
  esac
  while [[ "$v" =~ ^([0-9]+)([smh])(.*)$ ]]; do
    n="${BASH_REMATCH[1]}" unit="${BASH_REMATCH[2]}" v="${BASH_REMATCH[3]}"
    case "$unit" in
      s) total=$((total + 10#$n)) ;;
      m) total=$((total + 10#$n * 60)) ;;
      h) total=$((total + 10#$n * 3600)) ;;
    esac
  done
  case "$v" in
    '') echo "$total" ;;
    *[!0-9]*) return 1 ;;
    *) echo $((total + 10#$v)) ;;
  esac
}

# Confronta un campo del job con la definizione e dice se diverge. Con
# `seconds` confronta le durate in secondi: `3m` e `180s` sono la stessa. Esce 1
# quando i valori non corrispondono.
compare_field() {
  local label="$1" expected="$2" actual="$3" mode="${4:-exact}" same=0 ea aa
  if [ "$mode" = "seconds" ]; then
    ea="$(duration_to_seconds "$expected" || echo '')"
    aa="$(duration_to_seconds "$actual" || echo '')"
    if [ -n "$ea" ] && [ -n "$aa" ]; then
      [ "$ea" = "$aa" ] && same=1
    else
      # Formato inatteso da una delle due parti: decidono le stringhe, mai un
      # pareggio inventato.
      [ "$actual" = "$expected" ] && same=1
    fi
  else
    [ "$actual" = "$expected" ] && same=1
  fi
  if [ "$same" = "1" ]; then
    printf '  %s: %s (come la definizione)\n' "$label" "${actual:-n/d}"
    return 0
  fi
  printf '  %s: %s — DIVERGE dalla definizione (%s)\n' "$label" "${actual:-n/d}" "$expected"
  return 1
}

# Rilegge dal vivo i campi del job in JOB_STATE, JOB_SCHEDULE, JOB_URI,
# JOB_DEADLINE, JOB_TIME, JOB_CODE. Esce 1 se il job non si legge.
read_job_fields() {
  local info
  info="$(gcloud scheduler jobs describe "$JOB_ID" --location="$LOCATION" \
    --project="$PROJECT_ID" --format="$JOB_FIELDS_FORMAT" 2>/dev/null)" || return 1
  IFS=$'\t' read -r JOB_STATE JOB_SCHEDULE JOB_URI JOB_DEADLINE JOB_TIME JOB_CODE <<< "$info"
  return 0
}

# Confronta schedule, uri e attemptDeadline del job (già riletto con
# `read_job_fields`) con la definizione: una riga per campo, esce 0 se
# corrispondono tutti e 1 se almeno uno diverge. La definizione è già stata
# letta e validata dai chiamanti: un campo mancante resta vuoto e si vede come
# divergenza.
compare_job_fields() {
  local expected_schedule expected_uri expected_deadline drift=0
  expected_schedule="$(read_def schedule)"
  expected_uri="$(read_def_uri)"
  expected_deadline="$(read_def attemptDeadline)"
  compare_field schedule "$expected_schedule" "$JOB_SCHEDULE" || drift=1
  compare_field uri "$expected_uri" "$JOB_URI" || drift=1
  compare_field attemptDeadline "$expected_deadline" "$JOB_DEADLINE" seconds || drift=1
  return "$drift"
}
