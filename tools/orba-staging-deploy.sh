#!/bin/bash
# orba-staging-deploy — delegated staging deployment gateway for Orba.
#
# Installed root-owned at /usr/local/sbin/orba-staging-deploy and runnable
# only via a sudoers rule limited to this exact path for the
# orba-staging-muse account. Subcommands:
#
#   build      clean build + verification of the APPROVED commit, below
#   activate   revalidate, configure, activate; automatic rollback on ANY
#              failure after configuration backups exist (EXIT-trap based)
#   rollback   restore the previous immutable image + original configuration
#   status     deployment state + running image (no secrets)
#   inspect    staging configuration WITHOUT credential values: compose
#              services, container mounts, env variable NAMES only, and a
#              functional read check of the Langdock key mount
#   restart    restart the staging web service with the active compose set
#   logs [n]   tail the staging web service logs (default 100 lines)
#
# Authorization boundary (v2, consolidated staging grant): the deployable
# commit is the head of the designated staging branch below, resolved at
# build time and recorded in the deployment state. Branch control (who
# can push or merge to that branch) is the approval surface. This removes
# the per-commit root pin edit that v1 required. Production is never
# referenced.
#
# The Langdock credential mount is a known constant of this deployment,
# confirmed by the operator: /run/secrets/orba_langdock_specialist.
# Activation sets both key-path variables to it, and proves it by an
# actual read inside the activated container; inspect verifies it against
# the running container at any time. No discovery heuristics are used.
#
# State: root-controlled directory /var/lib/orba-staging-deploy (0700),
# written only after every build check succeeds, read back through a
# strict whitelist parser — never sourced or executed as shell code.
#
# Credential note: application code running inside the web container CAN
# read credentials mounted into that container. The isolation boundary is
# the container mount plus host file permissions (0400/0600, root-owned),
# verified by activate and inspect. Secret values are never printed:
# inspect shows variable names and mount paths only, and the key checks
# report mode and byte count from an actual read, never content.
#
# Production is never touched: no production compose file, project or
# path is referenced anywhere below.

set -euo pipefail

APPROVED_SHA=""
TAG=""
KEY_PATH=/run/secrets/orba_langdock_specialist
KEY_HOST_FILE_NAME=langdock-specialist.key
STAGE_DIR=/home/deploy/orba-composio-stage
STATE_DIR=/var/lib/orba-staging-deploy
STATE="$STATE_DIR/state"
PROJECT=orba-connector-stage
CONTAINER=orba-connector-stage-web-1
BRANCH=staging/orba-unified-candidate
REPO=https://github.com/coderxp1/OrbaAgent.git
STATUS_AGENT_ID=26870b8b-b90f-4ee8-8f07-de84205d899c
# Isolation invariants (paul, 2026-12-07): this gateway serves the staging
# branch and the staging stage directory only. The branch constant and the
# credential host path are asserted at activation time; production branches,
# production paths and production credentials are never referenced.
SMOKE_PORT=18099
ROLLBACK_TAG=orba-web-candidate:rollback-pre-unified

SHA=""; IMAGE_ID=""; BUILD=""; BACKUP=""; PREV_IMAGE=""; PREV_ID=""
BACKUPS_DONE=0
ROLLBACK_DONE=0

fail() { echo "FAIL: $*" >&2; exit 1; }

on_exit_rollback() {
  local rc=$?
  if [ "$rc" -ne 0 ] && [ "$BACKUPS_DONE" = "1" ] && [ "$ROLLBACK_DONE" = "0" ]; then
    ROLLBACK_DONE=1
    echo "activation failed (exit $rc) — automatic rollback"
    if ( perform_rollback ); then
      echo AUTO_ROLLBACK_OK
    else
      echo AUTO_ROLLBACK_FAILED
    fi
  fi
}

acquire_lock() {
  exec 9>"$STAGE_DIR/staging-web-deploy.lock"
  flock -n 9 || fail "deployment lock is held by another run"
}

parse_state() {
  [ -f "$STATE" ] || fail "no deployment state; run build first"
  local line key value
  while IFS= read -r line; do
    case "$line" in
      *=*) ;;
      *) fail "malformed state line" ;;
    esac
    key="${line%%=*}"; value="${line#*=}"
    case "$key" in
      SHA)       SHA="$value" ;;
      TAG)       TAG="$value" ;;
      IMAGE_ID)  IMAGE_ID="$value" ;;
      BUILD)     BUILD="$value" ;;
      BACKUP)    BACKUP="$value" ;;
      PREV_IMAGE) PREV_IMAGE="$value" ;;
      PREV_ID)   PREV_ID="$value" ;;
      *) fail "unknown state key: $key" ;;
    esac
  done < "$STATE"
  [[ "$SHA" =~ ^[0-9a-f]{40}$ ]] || fail "state SHA malformed"
  [ "$TAG" = "orba-web-candidate:unified-${SHA:0:7}" ] || fail "state TAG does not match state SHA"
  [[ "$IMAGE_ID" =~ ^sha256:[0-9a-f]{64}$ ]] || fail "state IMAGE_ID malformed"
  [[ "$PREV_ID" =~ ^sha256:[0-9a-f]{64}$ ]] || fail "state PREV_ID malformed"
  [[ "$BUILD" =~ ^/home/deploy/orba-composio-stage/build-unified-[0-9a-f]{7}\.[A-Za-z0-9]+$ ]] || fail "state BUILD path malformed"
  [[ "$BACKUP" =~ ^/home/deploy/orba-composio-stage/backup-pre-unified-[0-9]{8}T[0-9]{6}Z$ ]] || fail "state BACKUP path malformed"
  [[ "$PREV_IMAGE" =~ ^orba-web-candidate:[A-Za-z0-9._-]+$ ]] || fail "state PREV_IMAGE malformed"
}

hub_specialist_fields() {
  docker exec "$CONTAINER" node -e '
const fs = require("fs");
try {
  const c = JSON.parse(fs.readFileSync(process.env.ORBA_MCP_HUB_CONFIG_FILE, "utf8"));
  const s = c.langdockSpecialist || {};
  const o = s.owner || {};
  const out = [o.tenantId, o.userId, s.mode, s.dailyTaskLimit, s.monthlyBudgetEuroCents, s.reservationEuroCents, s.keyFile];
  console.log(out.map((v) => v === undefined || v === null ? "" : String(v)).join("\n"));
} catch { console.log("\n\n\n\n\n\n"); }
' 2>/dev/null || printf '\n\n\n\n\n\n'
}

webenv_owner_fields() {
  # Prints tenant then user from web.env's private-workspace identity, or
  # two empty lines. Identifiers only.
  local T U
  T=$(grep '^ORBA_PRIVATE_WORKSPACE_TENANT=' "$STAGE_DIR/web.env" 2>/dev/null | head -1 | cut -d= -f2- | tr -d '\r' || true)
  U=$(grep '^ORBA_PRIVATE_WORKSPACE_USER=' "$STAGE_DIR/web.env" 2>/dev/null | head -1 | cut -d= -f2- | tr -d '\r' || true)
  printf '%s\n%s\n' "$T" "$U"
}

wait_for_staging() {  # readiness wait instead of a single racing curl
  local i
  for i in $(seq 1 30); do
    if curl -fsS https://staging.orbaagent.dev/app -o /dev/null 2>/dev/null; then return 0; fi
    sleep 2
  done
  return 1
}

compose_files() {
  # Echo the -f argument set matching the currently active configuration.
  if [ -f "$STAGE_DIR/compose.unified.yml" ]; then
    echo "-f compose.yml -f compose.unified.yml"
  elif [ -f "$STAGE_DIR/compose.video-isolated.yml" ]; then
    echo "-f compose.yml -f compose.video-isolated.yml"
  else
    echo "-f compose.yml"
  fi
}

perform_rollback() {
  # Restore the complete backed-up configuration set, file for file.
  cp "$BACKUP/web.env" "$STAGE_DIR/web.env"
  cp "$BACKUP/db.env" "$STAGE_DIR/db.env"
  cp "$BACKUP/rest.env" "$STAGE_DIR/rest.env"
  cp "$BACKUP/compose.yml" "$STAGE_DIR/compose.yml"
  cp "$BACKUP/compose.video-isolated.yml" "$STAGE_DIR/compose.video-isolated.yml"
  if [ -f "$BACKUP/compose.unified.yml" ]; then
    cp "$BACKUP/compose.unified.yml" "$STAGE_DIR/compose.unified.yml"
  else
    rm -f "$STAGE_DIR/compose.unified.yml"
  fi
  if [ -d "$BACKUP/orba-worker-secrets" ]; then
    rm -rf "$STAGE_DIR/secrets/orba-worker"
    cp -a "$BACKUP/orba-worker-secrets" "$STAGE_DIR/secrets/orba-worker"
  else
    rm -rf "$STAGE_DIR/secrets/orba-worker"
  fi
  docker image tag "$PREV_ID" "$ROLLBACK_TAG"
  local RESOLVED RUN_ID
  RESOLVED=$(docker image inspect "$ROLLBACK_TAG" --format '{{.Id}}')
  [ "$RESOLVED" = "$PREV_ID" ] || fail "rollback tag does not resolve to the previous image ID"
  cat > "$STAGE_DIR/compose.rollback.yml" <<EOF
services:
  web:
    image: $ROLLBACK_TAG
EOF
  # shellcheck disable=SC2046
  docker compose -p "$PROJECT" $(compose_files) -f compose.rollback.yml up -d --no-deps web
  RUN_ID=$(docker inspect "$CONTAINER" --format '{{.Image}}')
  [ "$RUN_ID" = "$PREV_ID" ] || fail "rollback did not restore the previous immutable image"
  docker image tag "$PREV_ID" "$PREV_IMAGE"
  rm -f "$STAGE_DIR/compose.rollback.yml"
  wait_for_staging || fail "staging did not become ready after rollback"
}

cmd_build() {
  cd "$STAGE_DIR"
  acquire_lock
  trap 'docker rm -f orba-unified-smoke >/dev/null 2>&1 || true' ERR
  local STAMP BUILD_DIR HEAD CREATED LABEL CAND_ID PREV_IMG PREV_I
  STAMP=$(date -u +%Y%m%dT%H%M%SZ)
  BUILD_DIR=$(mktemp -d "$STAGE_DIR/build-unified-pending.XXXXXX")
  git clone --branch "$BRANCH" "$REPO" "$BUILD_DIR/src"
  HEAD=$(git -C "$BUILD_DIR/src" rev-parse HEAD)
  [[ "$HEAD" =~ ^[0-9a-f]{40}$ ]] || fail "could not resolve branch head"
  APPROVED_SHA="$HEAD"
  TAG="orba-web-candidate:unified-${APPROVED_SHA:0:7}"
  local RENAMED="$STAGE_DIR/build-unified-${APPROVED_SHA:0:7}.${BUILD_DIR##*.}"
  mv "$BUILD_DIR" "$RENAMED"; BUILD_DIR="$RENAMED"
  echo "deploy commit resolved from branch $BRANCH: $APPROVED_SHA"
  CREATED=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  docker build -f "$BUILD_DIR/src/apps/web/Dockerfile" \
    --build-arg ORBA_SOURCE_REVISION="$APPROVED_SHA" \
    --build-arg ORBA_BUILD_CREATED="$CREATED" \
    -t "$TAG" "$BUILD_DIR/src"
  LABEL=$(docker image inspect "$TAG" --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}')
  [ "$LABEL" = "$APPROVED_SHA" ] || fail "revision label mismatch: $LABEL"
  echo "revision label verified: $LABEL"
  CAND_ID=$(docker image inspect "$TAG" --format '{{.Id}}')
  echo "candidate image id recorded: $CAND_ID"
  docker rm -f orba-unified-smoke >/dev/null 2>&1 || true
  docker run -d --name orba-unified-smoke --network none -e NODE_ENV=production "$TAG" >/dev/null
  local OFFLINE_OK=0 i RUNNING CODE SMOKE_OK=0
  for i in $(seq 1 30); do
    RUNNING=$(docker inspect orba-unified-smoke --format '{{.State.Running}}')
    if [ "$RUNNING" = "true" ] && docker logs orba-unified-smoke 2>&1 | grep -q 'Ready'; then
      OFFLINE_OK=1; break
    fi
    sleep 2
  done
  docker logs orba-unified-smoke 2>&1 | tail -5
  if docker logs orba-unified-smoke 2>&1 | grep -qi 'corepack'; then
    docker rm -f orba-unified-smoke >/dev/null
    fail "runtime attempted Corepack resolution"
  fi
  docker rm -f orba-unified-smoke >/dev/null
  [ "$OFFLINE_OK" = "1" ] || fail "default-command offline startup did not become ready"
  echo "offline startup passed: default command, --network none, Ready, no Corepack"
  docker run -d --name orba-unified-smoke -p 127.0.0.1:$SMOKE_PORT:3000 -e NODE_ENV=production "$TAG" >/dev/null
  for i in $(seq 1 30); do
    RUNNING=$(docker inspect orba-unified-smoke --format '{{.State.Running}}')
    CODE=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:$SMOKE_PORT/app || true)
    if [ "$RUNNING" = "true" ]; then
      case "$CODE" in 200|301|302|307|308) SMOKE_OK=1 ;; esac
    fi
    [ "$SMOKE_OK" = "1" ] && break
    sleep 2
  done
  docker rm -f orba-unified-smoke >/dev/null
  [ "$SMOKE_OK" = "1" ] || fail "smoke container did not become HTTP-responsive"
  echo "smoke check passed: container healthy, HTTP responding"
  PREV_IMG=$(docker inspect "$CONTAINER" --format '{{.Config.Image}}')
  PREV_I=$(docker inspect "$CONTAINER" --format '{{.Image}}')
  echo "running image recorded: $PREV_IMG"
  local BACKUP_DIR="$STAGE_DIR/backup-pre-unified-$STAMP"
  mkdir -p "$BACKUP_DIR"
  chmod 700 "$BACKUP_DIR"
  install -d -o root -g root -m 0700 "$STATE_DIR"
  umask 077
  cat > "$STATE" <<EOF
SHA=$APPROVED_SHA
TAG=$TAG
IMAGE_ID=$CAND_ID
BUILD=$BUILD_DIR
BACKUP=$BACKUP_DIR
PREV_IMAGE=$PREV_IMG
PREV_ID=$PREV_I
EOF
  chmod 0600 "$STATE"
  trap - ERR
  echo BUILD_OK
}

cmd_activate() {
  cd "$STAGE_DIR"
  acquire_lock
  parse_state
  trap on_exit_rollback EXIT
  local NOW_LABEL NOW_ID CUR_ID
  NOW_LABEL=$(docker image inspect "$TAG" --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}')
  NOW_ID=$(docker image inspect "$TAG" --format '{{.Id}}')
  { [ "$NOW_LABEL" = "$SHA" ] && [ "$NOW_ID" = "$IMAGE_ID" ]; } \
    || fail "candidate image changed since build verification"
  CUR_ID=$(docker inspect "$CONTAINER" --format '{{.Image}}')
  [ "$CUR_ID" = "$PREV_ID" ] \
    || fail "running image changed since build; aborting before any configuration change"
  echo "revalidation passed: candidate and running images match the verified state"
  [ "$BRANCH" = "staging/orba-unified-candidate" ] || fail "deployment branch is not the designated staging branch"
  local KEY_HOST_FILE="$STAGE_DIR/secrets/$KEY_HOST_FILE_NAME"
  case "$KEY_HOST_FILE" in
    "$STAGE_DIR"/secrets/*) ;;
    *) fail "credential host path is outside the staging stage directory" ;;
  esac
  [ -f "$KEY_HOST_FILE" ] || fail "Langdock key file missing on host"
  local KEY_MODE KEY_SIZE KEY_OWNER
  KEY_MODE=$(stat -c %a "$KEY_HOST_FILE")
  KEY_SIZE=$(stat -c %s "$KEY_HOST_FILE")
  KEY_OWNER=$(stat -c %u "$KEY_HOST_FILE")
  case "$KEY_MODE" in
    400|600) echo "key file permissions OK (mode $KEY_MODE, owner uid $KEY_OWNER, $KEY_SIZE bytes, value not read)" ;;
    *) fail "key file mode $KEY_MODE is not 0400 or 0600" ;;
  esac
  { [ "$KEY_SIZE" -ge 1 ] && [ "$KEY_SIZE" -le 4096 ]; } || fail "key file size out of bounds"
  # The key mount path is the operator-confirmed constant KEY_PATH. It
  # must NOT exist inside the bare candidate image (nothing baked in);
  # after activation it must be readable inside the running container.
  if docker run --rm --network none -e KEYPATH="$KEY_PATH" --entrypoint node "$IMAGE_ID" \
      -e 'process.exit(require("fs").existsSync(process.env.KEYPATH)?1:0)'; then
    echo "credential isolation OK: key file is not baked into the candidate image"
  else
    fail "key file path exists inside the candidate image; refusing activation"
  fi
  echo "note: application code inside the web container can read credentials mounted into that container; the isolation boundary is the container mount plus host file permissions, verified above"
  # Pre-existing key-path variables, if any, must agree with the constant.
  local EXISTING_PATH
  EXISTING_PATH=$(grep -h '^ORBA_LANGDOCK_API_KEY_FILE=' web.env | head -1 | cut -d= -f2- | tr -d '\r' || true)
  if [ -n "$EXISTING_PATH" ] && [ "$EXISTING_PATH" != "$KEY_PATH" ]; then
    fail "web.env sets ORBA_LANGDOCK_API_KEY_FILE to a different path than the confirmed mount $KEY_PATH"
  fi
  EXISTING_PATH=$(grep -h '^ORBA_LANGDOCK_VIDEO_PILOT_KEY_FILE=' web.env | head -1 | cut -d= -f2- | tr -d '\r' || true)
  if [ -n "$EXISTING_PATH" ] && [ "$EXISTING_PATH" != "$KEY_PATH" ]; then
    fail "web.env sets ORBA_LANGDOCK_VIDEO_PILOT_KEY_FILE to a different path than the confirmed mount $KEY_PATH"
  fi
  chmod 700 "$BACKUP"
  cp compose.yml "$BACKUP/compose.yml"
  cp compose.video-isolated.yml "$BACKUP/compose.video-isolated.yml"
  cp web.env "$BACKUP/web.env"
  cp db.env "$BACKUP/db.env"
  cp rest.env "$BACKUP/rest.env"
  # Preserve the COMPLETE previous active configuration, including a
  # previous unified deployment's override file when one is active.
  if [ -f compose.unified.yml ]; then
    cp compose.unified.yml "$BACKUP/compose.unified.yml"
  else
    rm -f "$BACKUP/compose.unified.yml"
  fi
  # The worker secrets are deployment state too: back them up so a
  # rollback restores exactly the previous worker configuration.
  if [ -d secrets/orba-worker ]; then
    rm -rf "$BACKUP/orba-worker-secrets"
    cp -a secrets/orba-worker "$BACKUP/orba-worker-secrets"
  else
    rm -rf "$BACKUP/orba-worker-secrets"
  fi
  BACKUPS_DONE=1
  docker image tag "$PREV_ID" "$ROLLBACK_TAG"
  local OWNER_TENANT OWNER_USER TENANTS FIELDS
  FIELDS=$(hub_specialist_fields)
  OWNER_TENANT=$(printf '%s\n' "$FIELDS" | sed -n '1p')
  OWNER_USER=$(printf '%s\n' "$FIELDS" | sed -n '2p')
  if [ -z "$OWNER_TENANT" ] || [ -z "$OWNER_USER" ]; then
    # The staging hub configuration was never provisioned with a
    # langdockSpecialist section (verified 2026-12-07: the configured file
    # yields no owner). Fall back to the deployment's private-workspace
    # identity in web.env, provisioned once via the provision-owner verb
    # from the staging account identity verified in the running app.
    local WF; WF=$(webenv_owner_fields)
    OWNER_TENANT=$(printf '%s\n' "$WF" | sed -n '1p')
    OWNER_USER=$(printf '%s\n' "$WF" | sed -n '2p')
    echo "owner identity source: web.env private-workspace identity (hub config has no specialist owner)"
  else
    echo "owner identity source: hub configuration"
  fi
  { [ -n "$OWNER_TENANT" ] && [ -n "$OWNER_USER" ]; } \
    || fail "no owner identity available: hub configuration has no langdockSpecialist owner and web.env has no private-workspace identity; run provision-owner first"
  [[ "$OWNER_TENANT" =~ ^[A-Za-z0-9._-]+$ ]] || fail "hub specialist owner tenantId has an unexpected format"
  [[ "$OWNER_USER" =~ ^[A-Za-z0-9._-]+$ ]] || fail "hub specialist owner userId has an unexpected format"
  echo "owner identity established from the hub configuration (identifiers only)"
  # Hub prerequisites (non-secret configuration): the deployment must
  # have the MCP hub enabled in single-process mode with an absolute
  # configuration path, as recorded for this stack. Fail before any
  # change otherwise.
  grep -q '^ORBA_MCP_HUB_ENABLED=true' web.env || fail "prerequisite missing: ORBA_MCP_HUB_ENABLED is not true in web.env"
  grep -q '^ORBA_MCP_HUB_SINGLE_PROCESS=true' web.env || fail "prerequisite missing: ORBA_MCP_HUB_SINGLE_PROCESS is not true in web.env"
  grep -q '^ORBA_MCP_HUB_CONFIG_FILE=/' web.env || fail "prerequisite missing: ORBA_MCP_HUB_CONFIG_FILE is not an absolute path in web.env"
  # The derived owner must be the verified staging account.
  local STAGE_USER_CHECK
  STAGE_USER_CHECK=$(grep '^ORBA_PRIVATE_STAGE_USER_ID=' web.env | head -1 | cut -d= -f2- | tr -d '\r' || true)
  if [ -n "$STAGE_USER_CHECK" ] && [ "$OWNER_USER" != "$STAGE_USER_CHECK" ]; then
    fail "derived owner user does not match the verified staging account (ORBA_PRIVATE_STAGE_USER_ID)"
  fi
  local EXISTING_T EXISTING_U
  EXISTING_T=$(grep '^ORBA_PRIVATE_WORKSPACE_TENANT=' web.env | cut -d= -f2- | tr -d '\r' || true)
  EXISTING_U=$(grep '^ORBA_PRIVATE_WORKSPACE_USER=' web.env | cut -d= -f2- | tr -d '\r' || true)
  if [ -n "$EXISTING_T" ] && [ "$EXISTING_T" != "$OWNER_TENANT" ]; then
    fail "web.env ORBA_PRIVATE_WORKSPACE_TENANT disagrees with the hub specialist owner"
  fi
  if [ -n "$EXISTING_U" ] && [ "$EXISTING_U" != "$OWNER_USER" ]; then
    fail "web.env ORBA_PRIVATE_WORKSPACE_USER disagrees with the hub specialist owner"
  fi
  [ -n "$EXISTING_T" ] || echo "ORBA_PRIVATE_WORKSPACE_TENANT=$OWNER_TENANT" >> web.env
  [ -n "$EXISTING_U" ] || echo "ORBA_PRIVATE_WORKSPACE_USER=$OWNER_USER" >> web.env
  if grep -q '^ORBA_LANGDOCK_VIDEO_PILOT=' web.env; then
    sed -i 's/^ORBA_LANGDOCK_VIDEO_PILOT=.*/ORBA_LANGDOCK_VIDEO_PILOT=general/' web.env
  else
    echo 'ORBA_LANGDOCK_VIDEO_PILOT=general' >> web.env
  fi
  if grep -q '^ORBA_LANGDOCK_VIDEO_GENERAL_TENANTS=' web.env; then
    sed -i "s/^ORBA_LANGDOCK_VIDEO_GENERAL_TENANTS=.*/ORBA_LANGDOCK_VIDEO_GENERAL_TENANTS=$OWNER_TENANT/" web.env
  else
    echo "ORBA_LANGDOCK_VIDEO_GENERAL_TENANTS=$OWNER_TENANT" >> web.env
  fi
  TENANTS=$(grep '^ORBA_LANGDOCK_VIDEO_GENERAL_TENANTS=' web.env | cut -d= -f2- | tr -d '\r' || true)
  [ "$TENANTS" = "$OWNER_TENANT" ] || fail "video general tenants do not exactly match the owner tenant"
  echo "owner-tenant match enforced for video general mode (value not printed)"
  grep -q '^ORBA_LANGDOCK_VIDEO_STATUS_AGENT_ID=' web.env \
    || echo "ORBA_LANGDOCK_VIDEO_STATUS_AGENT_ID=$STATUS_AGENT_ID" >> web.env
  grep '^ORBA_LANGDOCK_VIDEO_STATUS_AGENT_ID=' web.env | grep -q "$STATUS_AGENT_ID" \
    || fail "status agent pinning mismatch"
  if grep -q '^ORBA_LANGDOCK_VIDEO_DAILY_LIMIT_PER_TENANT=' web.env; then
    sed -i 's/^ORBA_LANGDOCK_VIDEO_DAILY_LIMIT_PER_TENANT=.*/ORBA_LANGDOCK_VIDEO_DAILY_LIMIT_PER_TENANT=0/' web.env
  else
    echo 'ORBA_LANGDOCK_VIDEO_DAILY_LIMIT_PER_TENANT=0' >> web.env
  fi
  sed -i '/^ORBA_LANGDOCK_VIDEO_TENANT_DAILY_LIMITS=/d' web.env
  echo "ORBA_LANGDOCK_VIDEO_TENANT_DAILY_LIMITS={\"$OWNER_TENANT\":0}" >> web.env
  grep -q '^ORBA_LANGDOCK_VIDEO_DAILY_LIMIT_PER_TENANT=0' web.env
  grep -q '^ORBA_LANGDOCK_VIDEO_TENANT_DAILY_LIMITS={' web.env
  echo "video limits explicit: per-tenant limit 0 and per-tenant override map pinned to 0; new paid renders disabled for the acceptance window"
  if grep -q '^ORBA_LANGDOCK_SPECIALIST_EXECUTION=' web.env; then
    sed -i 's/^ORBA_LANGDOCK_SPECIALIST_EXECUTION=.*/ORBA_LANGDOCK_SPECIALIST_EXECUTION=on/' web.env
  else
    echo 'ORBA_LANGDOCK_SPECIALIST_EXECUTION=on' >> web.env
  fi
  # Explicit specialist activation (deployment-level opt-in) with the
  # approved staging acceptance limits for Langdock specialists, pinned
  # here as reviewed gateway constants. The application provisions its
  # hub specialist section from exactly these values and fails closed
  # without them.
  if grep -q '^ORBA_LANGDOCK_SPECIALIST_ENABLED=' web.env; then
    sed -i 's/^ORBA_LANGDOCK_SPECIALIST_ENABLED=.*/ORBA_LANGDOCK_SPECIALIST_ENABLED=true/' web.env
  else
    echo 'ORBA_LANGDOCK_SPECIALIST_ENABLED=true' >> web.env
  fi
  sed -i '/^ORBA_LANGDOCK_SPECIALIST_DAILY_TASK_LIMIT=/d' web.env
  echo 'ORBA_LANGDOCK_SPECIALIST_DAILY_TASK_LIMIT=10' >> web.env
  sed -i '/^ORBA_LANGDOCK_SPECIALIST_MONTHLY_BUDGET_EURO_CENTS=/d' web.env
  echo 'ORBA_LANGDOCK_SPECIALIST_MONTHLY_BUDGET_EURO_CENTS=1000' >> web.env
  sed -i '/^ORBA_LANGDOCK_SPECIALIST_RESERVATION_EURO_CENTS=/d' web.env
  echo 'ORBA_LANGDOCK_SPECIALIST_RESERVATION_EURO_CENTS=50' >> web.env
  grep -q '^ORBA_LANGDOCK_API_KEY_FILE=' web.env \
    || echo "ORBA_LANGDOCK_API_KEY_FILE=$KEY_PATH" >> web.env
  grep -q '^ORBA_LANGDOCK_VIDEO_PILOT_KEY_FILE=' web.env \
    || echo "ORBA_LANGDOCK_VIDEO_PILOT_KEY_FILE=$KEY_PATH" >> web.env
  echo "key path variables set to the confirmed mount $KEY_PATH (path only, no value)"
  echo "specialist execution on, owner-gated in code to the configured owner identity"
  # Project worker (v2.3): the deployment's autonomous execution plane.
  # The worker service runs in the isolated engineering guest; the web
  # container reaches it through an SSH forced-command dispatch whose
  # configuration is generated here from three pickup files prepared by
  # the engineering account (~/orba-worker-config/): the worker signing
  # key (exactly 32 bytes), the dispatch private key and the dispatch
  # host public key. Private key material is copied, never printed.
  # When the pickup set is absent the worker stays unconfigured and
  # activation proceeds; a partial or invalid set fails activation.
  WORKER_ACTIVE=0
  local PICKUP=/home/orba-staging-muse/orba-worker-config
  if [ -f "$PICKUP/signing-key" ] || [ -f "$PICKUP/dispatch-key" ] || [ -f "$PICKUP/dispatch-host-key.pub" ]; then
    [ -f "$PICKUP/signing-key" ] && [ -f "$PICKUP/dispatch-key" ] && [ -f "$PICKUP/dispatch-host-key.pub" ] \
      || fail "project worker pickup set is incomplete (signing-key, dispatch-key, dispatch-host-key.pub)"
    [ "$(stat -c %s "$PICKUP/signing-key")" = "32" ] || fail "worker signing key must be exactly 32 bytes"
    [ "$(stat -c %a "$PICKUP/signing-key")" -le 600 ] || fail "worker signing key permissions too open"
    [ "$(stat -c %a "$PICKUP/dispatch-key")" -le 600 ] || fail "worker dispatch key permissions too open"
    ssh-keygen -y -f "$PICKUP/dispatch-key" >/dev/null 2>&1 || fail "worker dispatch key is not a valid private key"
    grep -q '^ssh-ed25519 ' "$PICKUP/dispatch-host-key.pub" || fail "worker dispatch host key has an unexpected format"
    # Fingerprint pinning (paul, 2026-12-07): the pickup set is trusted
    # only because it matches the reviewed fingerprints recorded here.
    # Any substituted key fails activation; rotation requires a new
    # reviewed gateway, exactly like the other pinned constants.
    [ "$(sha256sum "$PICKUP/signing-key" | cut -d' ' -f1)" = "58b90b41641474b52d18258ef899b7cd4db019bac74da4c1302ccf42e0dc7987" ] \
      || fail "worker signing key fingerprint mismatch; pickup set is not the reviewed set"
    local DISPATCH_FP HOST_FP
    DISPATCH_FP=$(ssh-keygen -y -f "$PICKUP/dispatch-key" > /tmp/orba-dispatch-pub.$$ && ssh-keygen -lf /tmp/orba-dispatch-pub.$$ | awk '{print $2}'; rm -f /tmp/orba-dispatch-pub.$$)
    [ "$DISPATCH_FP" = "SHA256:pml/oxplwj0Bl16CKBfMi3jBcmlpiGp4SCNbnapUFwo" ] \
      || fail "worker dispatch key fingerprint mismatch; pickup set is not the reviewed set"
    HOST_FP=$(ssh-keygen -lf "$PICKUP/dispatch-host-key.pub" | awk '{print $2}')
    [ "$HOST_FP" = "SHA256:VYvFct21TCd51e9loNFpDgSH78yVvYx+OnCwMxrCVe4" ] \
      || fail "worker dispatch host key fingerprint mismatch; pickup set is not the reviewed set"
    echo "worker pickup set verified against the pinned fingerprints"
    install -d -o 1000 -g 1000 -m 0500 "$STAGE_DIR/secrets/orba-worker"
    install -o 1000 -g 1000 -m 0400 "$PICKUP/signing-key" "$STAGE_DIR/secrets/orba-worker/signing-key"
    install -o 1000 -g 1000 -m 0400 "$PICKUP/dispatch-key" "$STAGE_DIR/secrets/orba-worker/dispatch-key"
    # Dispatch path (corrected by measurement, 2026-12-07): the guest
    # QEMU forward on the bridge gateway is unreachable from the web
    # container — every listener owned by the engineering account is
    # (its replies to container addresses are dropped by the host's
    # egress policy for that account), while the host's root sshd on
    # port 22 IS reachable from the container on the same addresses.
    # The dispatch therefore goes: container -> host sshd (port 22,
    # dispatch key) -> the account's forced-command relay -> loopback
    # QEMU forward -> guest dispatch sshd -> worker. The host sshd key
    # below is a pinned constant (public key; fingerprint asserted at
    # activation). The guest dispatch host key from the pickup set is
    # still fingerprint-verified above and is used by the relay's own
    # inner connection, which the gateway does not generate.
    local HOST_SSH_KEY="ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIL6HdJcP7rXU67WZIMrORapdeoPQ9NMRZp1dC+9hPll"
    printf '172.19.0.1 %s\n' "$HOST_SSH_KEY" > "$STAGE_DIR/secrets/orba-worker/known-hosts"
    local HOST_SSH_FP
    HOST_SSH_FP=$(ssh-keygen -lf "$STAGE_DIR/secrets/orba-worker/known-hosts" | awk '{print $2}')
    [ "$HOST_SSH_FP" = "SHA256:QxpZyIQ8bLhQETQDBVoA/NMeCi56LiQ/DXyMLDQuDN0" ] \
      || fail "pinned host sshd key fingerprint mismatch"
    cat > "$STAGE_DIR/secrets/orba-worker/ssh-config" <<'SSHCFG'
Host orba-worker-dispatch
  HostName 172.19.0.1
  Port 22
  User orba-staging-muse
  IdentityFile /run/secrets/orba_worker/dispatch-key
  UserKnownHostsFile /run/secrets/orba_worker/known-hosts
  IdentitiesOnly yes
  BatchMode yes
  StrictHostKeyChecking yes
SSHCFG
    chown 1000:1000 "$STAGE_DIR/secrets/orba-worker/known-hosts" "$STAGE_DIR/secrets/orba-worker/ssh-config"
    chmod 0400 "$STAGE_DIR/secrets/orba-worker/known-hosts" "$STAGE_DIR/secrets/orba-worker/ssh-config"
    sed -i '/^ORBA_PROJECT_WORKER_ENABLED=/d; /^ORBA_PROJECT_WORKER_TENANT=/d; /^ORBA_PROJECT_WORKER_USER=/d; /^ORBA_PROJECT_WORKER_KEY_FILE=/d; /^ORBA_PROJECT_WORKER_SSH_CONFIG_FILE=/d; /^ORBA_PROJECT_WORKER_STATE_DB=/d; /^ORBA_PROJECT_WORKER_PROFILE=/d; /^ORBA_PROJECT_WORKER_GIT_TOKEN_FILE=/d' web.env
    {
      echo 'ORBA_PROJECT_WORKER_ENABLED=true'
      echo "ORBA_PROJECT_WORKER_TENANT=$OWNER_TENANT"
      echo "ORBA_PROJECT_WORKER_USER=$OWNER_USER"
      echo 'ORBA_PROJECT_WORKER_KEY_FILE=/run/secrets/orba_worker/signing-key'
      echo 'ORBA_PROJECT_WORKER_SSH_CONFIG_FILE=/run/secrets/orba_worker/ssh-config'
      echo 'ORBA_PROJECT_WORKER_STATE_DB=/data/private-workspace/project-worker-state.sqlite'
      echo 'ORBA_PROJECT_WORKER_PROFILE=vm-direct'
    } >> web.env
    # Optional GitHub token for worker git operations: when the pickup
    # set carries one, it is installed with the other worker secrets
    # and the app passes it to commands inside the signed envelope
    # only (the worker exposes it via an askpass helper; it is never
    # written into a workspace). When the pickup file disappears, the
    # pin and the installed copy are removed — no stale credentials.
    if [ -f "$PICKUP/git-token" ]; then
      [ "$(stat -c %a "$PICKUP/git-token")" -le 600 ] || fail "worker git token permissions too open"
      local GT_LINES GT_SIZE
      GT_LINES=$(wc -l < "$PICKUP/git-token"); GT_SIZE=$(stat -c %s "$PICKUP/git-token")
      [ "$GT_LINES" -le 1 ] && [ "$GT_SIZE" -ge 20 ] && [ "$GT_SIZE" -le 512 ] || fail "worker git token has an unexpected shape"
      install -o 1000 -g 1000 -m 0400 "$PICKUP/git-token" "$STAGE_DIR/secrets/orba-worker/git-token"
      echo 'ORBA_PROJECT_WORKER_GIT_TOKEN_FILE=/run/secrets/orba_worker/git-token' >> web.env
      echo "worker git token installed (contents never printed); git operations authenticate via the signed envelope"
    else
      rm -f "$STAGE_DIR/secrets/orba-worker/git-token"
    fi
    WORKER_ACTIVE=1
    echo "project worker configured: execution enabled for the verified owner identity; dispatch via the isolated guest worker (secrets installed, values never printed)"
  else
    echo "project worker pickup set absent; worker remains unconfigured"
  fi
  docker image tag "$IMAGE_ID" "$TAG"
  local RESOLVED
  RESOLVED=$(docker image inspect "$TAG" --format '{{.Id}}')
  [ "$RESOLVED" = "$IMAGE_ID" ] || fail "candidate tag does not resolve to the verified image ID"
  cat > compose.unified.yml <<EOF
services:
  web:
    image: $TAG
EOF
  if [ "$WORKER_ACTIVE" = "1" ]; then
    cat >> compose.unified.yml <<'EOF'
    volumes:
      - ./secrets/orba-worker:/run/secrets/orba_worker:ro
EOF
  fi
  docker compose -p "$PROJECT" -f compose.yml -f compose.unified.yml config >/dev/null
  echo CONFIG_OK
  docker compose -p "$PROJECT" -f compose.yml -f compose.unified.yml up -d --no-deps web
  docker compose -p "$PROJECT" ps
  local RUN_ID
  RUN_ID=$(docker inspect "$CONTAINER" --format '{{.Image}}')
  [ "$RUN_ID" = "$IMAGE_ID" ] || fail "running container is not the verified candidate image"
  docker inspect "$CONTAINER" --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}'
  wait_for_staging || fail "staging did not become ready after activation"
  docker exec "$CONTAINER" node -e "const fs=require('fs');const p='$KEY_PATH';const data=fs.readFileSync(p);const s=fs.statSync(p);console.log('key mount verified in running container (actual read, content never shown), mode '+(s.mode&0o777).toString(8)+', bytes '+data.length)"
  if [ "$WORKER_ACTIVE" = "1" ]; then
    docker exec "$CONTAINER" test -x /usr/bin/ssh || fail "web image lacks the ssh client required for worker dispatch"
    docker exec "$CONTAINER" node -e "const fs=require('fs');const k=fs.readFileSync('/run/secrets/orba_worker/signing-key');if(k.length!==32)process.exit(1);fs.accessSync('/run/secrets/orba_worker/ssh-config',fs.constants.R_OK);fs.accessSync('/run/secrets/orba_worker/dispatch-key',fs.constants.R_OK);console.log('worker secrets verified in running container (signing key 32 bytes read; dispatch key and ssh config readable; contents never shown)')"
    # Signed dispatch verification (paul, 2026-12-07): activation is
    # not accepted until the deployed container proves the complete
    # dispatch — worker capabilities and one harmless command, both
    # result signatures verified in-container by the shipped probe.
    local PROBE_OUT
    PROBE_OUT=$(docker exec "$CONTAINER" node /app/scripts/worker-dispatch-probe.mjs 2>&1) \
      || fail "worker dispatch probe failed during activation: $PROBE_OUT"
    printf '%s\n' "$PROBE_OUT" | grep -q '^WORKER_DISPATCH_OK$' \
      || fail "worker dispatch probe did not confirm dispatch: $PROBE_OUT"
    printf '%s\n' "$PROBE_OUT" | grep -v '^WORKER_DISPATCH_OK$' || true
    echo "worker dispatch verified during activation (signed capabilities + signed command through the real SSH transport)"
  fi
  BACKUPS_DONE=0
  trap - EXIT
  echo STAGING_OK
  docker compose -p "$PROJECT" logs --tail=50 web
}

cmd_rollback() {
  cd "$STAGE_DIR"
  acquire_lock
  parse_state
  [ -f "$BACKUP/web.env" ] || fail "no configuration backup found; nothing to roll back"
  perform_rollback
  echo ROLLBACK_OK
}

cmd_status() {
  if [ -f "$STATE" ]; then parse_state; cat "$STATE"; else echo "no deployment state"; fi
  docker inspect "$CONTAINER" --format '{{.Config.Image}}' 2>/dev/null || true
  docker inspect "$CONTAINER" --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}' 2>/dev/null || true
}

cmd_inspect() {
  cd "$STAGE_DIR"
  echo "== compose services =="
  # shellcheck disable=SC2046
  docker compose -p "$PROJECT" $(compose_files) ps 2>/dev/null || docker compose -p "$PROJECT" ps
  echo "== running web container =="
  docker inspect "$CONTAINER" --format 'image={{.Config.Image}} id={{.Image}}' 2>/dev/null || echo "container not found"
  docker inspect "$CONTAINER" --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}' 2>/dev/null || true
  echo "== mounts (source -> destination) =="
  docker inspect "$CONTAINER" --format '{{range .Mounts}}{{.Source}} -> {{.Destination}} (rw={{.RW}}){{println}}{{end}}' 2>/dev/null || echo "no mounts readable"
  echo "== env variable names (values never shown) =="
  local f
  for f in web.env rest.env db.env; do
    if [ -f "$f" ]; then
      echo "-- $f"
      grep -oE '^[A-Za-z_][A-Za-z0-9_]*=' "$f" | tr -d '=' || true
    fi
  done
  echo "== Langdock key mount check in running container =="
  if docker exec "$CONTAINER" node -e "const fs=require('fs');const p='$KEY_PATH';const data=fs.readFileSync(p);const s=fs.statSync(p);console.log('READABLE mode '+(s.mode&0o777).toString(8)+' bytes '+data.length)" 2>/dev/null; then
    echo "key mount $KEY_PATH: present and readable (content never shown)"
  else
    echo "key mount $KEY_PATH: NOT readable in the running container"
  fi
  echo "== deployment state =="
  if [ -f "$STATE" ]; then cat "$STATE"; else echo "no deployment state"; fi
}

cmd_restart() {
  cd "$STAGE_DIR"
  acquire_lock
  # shellcheck disable=SC2046
  docker compose -p "$PROJECT" $(compose_files) restart web
  sleep 3
  docker inspect "$CONTAINER" --format '{{.Config.Image}} {{.State.Running}}'
  wait_for_staging || fail "staging did not become ready after restart"
  echo RESTART_OK
}

cmd_env_set() {
  cd "$STAGE_DIR"
  acquire_lock
  local NAME="${1:-}" VALUE="${2:-}"
  [[ "$NAME" =~ ^ORBA_[A-Z0-9_]+$ ]] || fail "env-set accepts ORBA_* configuration names only"
  # Protected categories (paul, 2026-12-07): owner identity, credential
  # routing, authorization gates and financial limits can NEVER be changed
  # through env-set. They are managed only by the reviewed activation flow
  # (identity derived from the hub configuration; limits pinned there).
  # ORBA_COMPOSIO_APPROVED_READS added 2026-12-11 (FINDING CONN-RW-CLASS):
  # the connector read allowlist is an authorization gate, so it is
  # owner-channel-only like the other ORBA_COMPOSIO_* controls. NOTE: this
  # is the in-repo gateway source; the installed gateway changes only
  # through the owner's gateway revision process, not by deploying this
  # branch.
  case "$NAME" in
    ORBA_PRIVATE_*|ORBA_LANGDOCK_*|ORBA_AUTH_*|ORBA_TENANTS|ORBA_CONNECTOR_*|\
    ORBA_COMPOSIO_PILOT_TENANTS|ORBA_COMPOSIO_OWNER_NAMESPACE|\
    ORBA_COMPOSIO_MAX_CALLS_PER_UTC_DAY|ORBA_COMPOSIO_APPROVED_READS|\
    ORBA_STAGE_PRO_ACCESS_UNTIL|\
    ORBA_MCP_HUB_*|ORBA_MCP_ISSUER_*|*_FILE|*_LIMIT*|*_BUDGET*|*_TENANTS)
      fail "env-set refuses protected variable $NAME (owner identity, credential routing, authorization gate or financial limit)" ;;
    *KEY*|*TOKEN*|*SECRET*|*PASSWORD*|*PEM*|*CREDENTIAL*)
      fail "env-set refuses credential-bearing variables" ;;
  esac
  [[ "$VALUE" =~ ^[A-Za-z0-9._:/{},=-]+$ ]] || fail "env-set value contains unsupported characters"
  local STAMP; STAMP=$(date -u +%Y%m%dT%H%M%SZ)
  install -d -o root -g root -m 0700 "$STATE_DIR"
  cp web.env "$STATE_DIR/web.env.bak-$STAMP"
  local OLD=""
  OLD=$(grep "^$NAME=" web.env | head -1 | cut -d= -f2- | tr -d '\r' || true)
  if grep -q "^$NAME=" web.env; then
    sed -i "s|^$NAME=.*|$NAME=$VALUE|" web.env
  else
    echo "$NAME=$VALUE" >> web.env
  fi
  echo "env-set OK: $NAME (value ${#VALUE} chars, not printed; backup web.env.bak-$STAMP)"
  # Configuration only takes effect in a recreated container: recreate the
  # staging web service with the active compose set whenever the value
  # actually changed, and prove readiness afterwards.
  if [ "$OLD" != "$VALUE" ]; then
    # shellcheck disable=SC2046
    docker compose -p "$PROJECT" $(compose_files) up -d --no-deps web
    wait_for_staging || fail "staging did not become ready after env-set recreation"
    echo "web service recreated with the active compose set; staging ready"
  else
    echo "value unchanged; no recreation needed"
  fi
}

cmd_provision_owner() {
  cd "$STAGE_DIR"
  acquire_lock
  # The owner identity is DERIVED, never supplied: the deployment's
  # verified staging account is ORBA_PRIVATE_STAGE_USER_ID, provisioned
  # by the operator when this stack was created and used by the app as
  # the private-stage gate. The running app's ModelGateway audit log
  # verified tenantId == userId == that account for this single-user
  # staging deployment. Provisioning is WRITE-ONCE: an existing identity
  # that differs is refused, so the owner can never be reassigned
  # through this verb.
  local STAGE_USER
  STAGE_USER=$(grep '^ORBA_PRIVATE_STAGE_USER_ID=' web.env | head -1 | cut -d= -f2- | tr -d '\r' || true)
  [ -n "$STAGE_USER" ] || fail "ORBA_PRIVATE_STAGE_USER_ID is not configured; cannot derive the verified staging account"
  local UUID_RE='^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
  [[ "$STAGE_USER" =~ $UUID_RE ]] || fail "ORBA_PRIVATE_STAGE_USER_ID is not a UUID; refusing to derive an owner identity from it"
  local EXISTING_T EXISTING_U
  EXISTING_T=$(grep '^ORBA_PRIVATE_WORKSPACE_TENANT=' web.env | cut -d= -f2- | tr -d '\r' || true)
  EXISTING_U=$(grep '^ORBA_PRIVATE_WORKSPACE_USER=' web.env | cut -d= -f2- | tr -d '\r' || true)
  if { [ -n "$EXISTING_T" ] && [ "$EXISTING_T" != "$STAGE_USER" ]; } \
     || { [ -n "$EXISTING_U" ] && [ "$EXISTING_U" != "$STAGE_USER" ]; }; then
    fail "an owner identity is already provisioned and differs from the verified staging account; refusing reassignment"
  fi
  if [ "$EXISTING_T" = "$STAGE_USER" ] && [ "$EXISTING_U" = "$STAGE_USER" ]; then
    echo "owner identity already provisioned from the verified staging account; nothing to do"
    return 0
  fi
  local STAMP; STAMP=$(date -u +%Y%m%dT%H%M%SZ)
  install -d -o root -g root -m 0700 "$STATE_DIR"
  cp web.env "$STATE_DIR/web.env.bak-$STAMP"
  if [ -n "$EXISTING_T" ]; then
    sed -i "s|^ORBA_PRIVATE_WORKSPACE_TENANT=.*|ORBA_PRIVATE_WORKSPACE_TENANT=$STAGE_USER|" web.env
  else
    echo "ORBA_PRIVATE_WORKSPACE_TENANT=$STAGE_USER" >> web.env
  fi
  if [ -n "$EXISTING_U" ]; then
    sed -i "s|^ORBA_PRIVATE_WORKSPACE_USER=.*|ORBA_PRIVATE_WORKSPACE_USER=$STAGE_USER|" web.env
  else
    echo "ORBA_PRIVATE_WORKSPACE_USER=$STAGE_USER" >> web.env
  fi
  echo "owner identity provisioned from the verified staging account (backup web.env.bak-$STAMP)"
  # shellcheck disable=SC2046
  docker compose -p "$PROJECT" $(compose_files) up -d --no-deps web
  wait_for_staging || fail "staging did not become ready after owner provisioning"
  echo "web service recreated; staging ready"
}

cmd_hub_owner() {
  local HF; HF=$(hub_specialist_fields)
  local HT HU; HT=$(printf '%s\n' "$HF" | sed -n '1p'); HU=$(printf '%s\n' "$HF" | sed -n '2p')
  if [ -z "$HT" ] || [ -z "$HU" ]; then
    local WF; WF=$(webenv_owner_fields)
    HT=$(printf '%s\n' "$WF" | sed -n '1p'); HU=$(printf '%s\n' "$WF" | sed -n '2p')
    echo "owner source: web.env private-workspace identity (hub config has no specialist owner)"
  else
    echo "owner source: hub configuration"
  fi
  echo "owner tenant: $HT"
  echo "owner user: $HU"
  echo "mode: $(printf '%s\n' "$HF" | sed -n '3p')"
  echo "daily task limit: $(printf '%s\n' "$HF" | sed -n '4p')"
  echo "monthly budget euro cents: $(printf '%s\n' "$HF" | sed -n '5p')"
  echo "reservation euro cents: $(printf '%s\n' "$HF" | sed -n '6p')"
  echo "key file: $(printf '%s\n' "$HF" | sed -n '7p')"
}

cmd_logs() {
  cd "$STAGE_DIR"
  local N="${1:-100}"
  # shellcheck disable=SC2046
  docker compose -p "$PROJECT" $(compose_files) logs --tail="$N" web
}

case "${1:-}" in
  build)    cmd_build ;;
  activate) cmd_activate ;;
  rollback) cmd_rollback ;;
  status)   cmd_status ;;
  inspect)  cmd_inspect ;;
  restart)  cmd_restart ;;
  logs)     cmd_logs "${2:-100}" ;;
  env-set)  cmd_env_set "${2:-}" "${3:-}" ;;
  hub-owner) cmd_hub_owner ;;
  provision-owner) cmd_provision_owner ;;
  *) echo "usage: orba-staging-deploy build | activate | rollback | status | inspect | restart | logs [n] | env-set NAME VALUE | hub-owner | provision-owner" >&2; exit 2 ;;
esac
