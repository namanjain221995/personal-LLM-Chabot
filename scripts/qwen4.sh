#!/usr/bin/env bash
# The second answer model (Qwen4, public id `techsara4-35b`) as a Compose pair.
#
#   scripts/qwen4.sh up       check both nodes, start the worker rank, then the
#                             head rank, wait for /health, prove one completion
#   scripts/qwen4.sh down     stop and remove both ranks, head first (the
#                             weights, the image and the kernel caches stay)
#   scripts/qwen4.sh status   both ranks' containers, /health and /v1/models
#   scripts/qwen4.sh logs [head|worker]
#                             follow one rank's log (the head by default)
#   scripts/qwen4.sh probe    one real completion: the only proof it generates
#   scripts/qwen4.sh url      the base URL ALT_MAIN_BASE_URL should name
#
# WHY. Until this script the pair was two hand-typed `docker run` containers
# (qwen4-test-head / qwen4-test-worker) with restart policy "no": nothing in
# git could rebuild them, and a reboot of either Spark left the second model
# down. compose/compose.qwen4.yaml carries the same flags; this script is the
# only thing that should start it, because the two ranks live on two nodes
# and the worker must be waiting when the head reaches the rendezvous.
#
# NOTHING HERE TOUCHES THE MAIN MODEL. Every Compose call names this pair's
# own projects (sf-local-ai-qwen4 on the head, sf-local-ai-qwen4-worker on the
# worker), its own file and its own profile. It never calls the launcher,
# cluster-worker.sh or the head chain, and it refuses to start if its ports
# would collide with the main pair's (8000 API, 29501 rendezvous). It does not
# write .env: ALT_MAIN_BASE_URL / ALT_MAIN_MODEL are the operator's switch
# (docs/ALT-MODEL.md section 6), and `status` only reports whether they agree.
#
# WHERE IT RUNS. From the deploy root on the head, like every cluster script:
# the addresses, the worker's ssh target and the model caches come from the
# launcher's .env and .runtime/generated.env (lib/cluster-common.sh).
set -euo pipefail

# shellcheck source=lib/cluster-common.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib/cluster-common.sh"

cluster_load_settings

QWEN4_HEAD_PROJECT="${QWEN4_HEAD_PROJECT:-sf-local-ai-qwen4}"
QWEN4_WORKER_PROJECT="${QWEN4_WORKER_PROJECT:-sf-local-ai-qwen4-worker}"
QWEN4_PORT="${QWEN4_PORT:-8010}"
QWEN4_MASTER_PORT="${QWEN4_MASTER_PORT:-29502}"
QWEN4_SERVED_MODEL_NAME="${QWEN4_SERVED_MODEL_NAME:-Qwen/Qwen4-35B-A3B-FP8}"
# The weights directory under <cache>/repos/ on BOTH nodes: org--name--<12
# characters of the pinned revision>, the slug the launcher's model manager
# uses. A different revision is a different directory, never a silent swap.
QWEN4_MODEL_DIR="${QWEN4_MODEL_DIR:-Qwen--Qwen4-35B-A3B-FP8--4d35041fcd01}"
# vllm/vllm-openai:qwen4 by its registry digest, which both nodes hold. The
# compose file carries the same default; it is passed explicitly so the
# preflight below checks exactly the reference Compose will run.
QWEN4_IMAGE="${QWEN4_IMAGE:-vllm/vllm-openai@sha256:63a160daa7b2c7eac713d2097c6d84d52d4ccf9a935788acdd610a563d39d286}"
QWEN4_HEAD_IP="${QWEN4_HEAD_IP:-${CLUSTER_HEAD_IP:-}}"
QWEN4_WORKER_IP="${QWEN4_WORKER_IP:-${CLUSTER_WORKER_IP:-}}"
QWEN4_MODEL_CACHE="${QWEN4_MODEL_CACHE:-${TECHSARA_MODEL_CACHE:-$HOME/Documents/project/Model}}"
QWEN4_WORKER_MODEL_CACHE="${QWEN4_WORKER_MODEL_CACHE:-${CLUSTER_WORKER_MODEL_CACHE:-$QWEN4_MODEL_CACHE}}"
QWEN4_NCCL_SOCKET_IFNAME="${QWEN4_NCCL_SOCKET_IFNAME:-${CLUSTER_NCCL_SOCKET_IFNAME:-enp1s0f1np1}}"
QWEN4_NCCL_IB_HCA="${QWEN4_NCCL_IB_HCA:-${CLUSTER_NCCL_IB_HCA:-rocep1s0f1,roceP2p1s0f1}}"
# The kernel caches the hand-run pair filled; a new name costs a cold JIT.
QWEN4_KERNEL_CACHE_VOLUME="${QWEN4_KERNEL_CACHE_VOLUME:-qwen4test-kernel-cache}"
QWEN4_FI_CACHE_VOLUME="${QWEN4_FI_CACHE_VOLUME:-qwen4test-fi-cache}"
# How long `up` waits for /health: ~6 min warm (2026-12-04), longer cold.
QWEN4_READY_TIMEOUT_S="${QWEN4_READY_TIMEOUT_S:-1200}"
# The hand-run pair this project replaces. `up` refuses while either runs:
# a second copy of a 35B pair would need memory the head does not have, and
# it would fight the first for 8010 and 29502.
QWEN4_LEGACY_CONTAINERS="${QWEN4_LEGACY_CONTAINERS:-qwen4-test-head qwen4-test-worker}"
REMOTE_DIR="$WORKER_REMOTE_DIR"   # '$HOME/.techsara-cluster', expanded on the worker
COMPOSE_FILE_NAME="compose.qwen4.yaml"

#: Engine knobs the compose file reads with a default. Passed to BOTH ranks
#: when the caller set one, and to neither otherwise: vLLM's multi-node
#: executor needs the two ranks to build the same config, so a knob that
#: reached only the head would be a pair that never pairs.
PASS_THROUGH_KNOBS=(
  QWEN4_MAX_MODEL_LEN QWEN4_MAX_NUM_SEQS QWEN4_GPU_MEMORY_UTILIZATION
  QWEN4_KV_CACHE_MEMORY_BYTES QWEN4_MAX_NUM_BATCHED_TOKENS
  QWEN4_DISTRIBUTED_TIMEOUT_S QWEN4_HEALTHCHECK_MIN_AGE_S QWEN4_HEALTHCHECK_KILL_AFTER
)

node_label() {
  case "$1" in
    worker) printf 'worker (%s)' "$CLUSTER_WORKER_SSH" ;;
    *)      printf 'head (this node)' ;;
  esac
}

node_cache() {
  case "$1" in
    worker) printf '%s' "$QWEN4_WORKER_MODEL_CACHE" ;;
    *)      printf '%s' "$QWEN4_MODEL_CACHE" ;;
  esac
}

on_node() { # on_node <node> <command string> — run it on that node
  if [ "$1" = worker ]; then
    ssh_worker "$2" </dev/null
  else
    bash -c "$2"
  fi
}

base_url() { printf 'http://%s:%s/v1' "$QWEN4_HEAD_IP" "$QWEN4_PORT"; }

# ------------------------------------------------------------- settings --

check_settings() {
  require_dual_mode
  [ -n "$QWEN4_HEAD_IP" ] || die "no head address: CLUSTER_HEAD_IP is not set (.runtime/generated.env) and QWEN4_HEAD_IP was not given"
  [ -n "$QWEN4_WORKER_IP" ] || die "no worker address: CLUSTER_WORKER_IP is not set (.runtime/generated.env) and QWEN4_WORKER_IP was not given"
  # The main pair's ports are not ours to share: an API on 8000 would collide
  # with the main model's server, a rendezvous on 29501 would be a second
  # world joining the main model's TCP store.
  [ "$QWEN4_PORT" != "${VLLM_PORT:-8000}" ] \
    || die "QWEN4_PORT=$QWEN4_PORT is the main model's API port; the second model must have its own (8010)"
  [ "$QWEN4_MASTER_PORT" != "${CLUSTER_MASTER_PORT:-29501}" ] \
    || die "QWEN4_MASTER_PORT=$QWEN4_MASTER_PORT is the main pair's rendezvous port; the second pair must have its own (29502)"
}

# ------------------------------------------------------------ preflight --

# A refusal names the node and the fix, and nothing has been started when it
# fires: every check for both nodes runs before the first `up`.
preflight() {
  local node cache missing=0 name
  section "preflight"
  for name in $QWEN4_LEGACY_CONTAINERS; do
    for node in head worker; do
      if [ -n "$(on_node "$node" "docker ps -q --filter name=^/${name}\$ --filter status=running" 2>/dev/null || true)" ]; then
        check_fail "the hand-run container $name is still running on the $node"
        missing=1
      fi
    done
  done
  if [ "$missing" = 1 ]; then
    log_info "this project replaces the hand-run pair; remove it first (docs/ALT-MODEL.md section 6):"
    log_info "  docker stop -t 120 qwen4-test-head && docker rm qwen4-test-head"
    log_info "  ssh $CLUSTER_WORKER_SSH 'docker stop -t 120 qwen4-test-worker && docker rm qwen4-test-worker'"
    die "refusing to start a second copy of the pair next to the running one"
  fi
  for node in worker head; do
    cache="$(node_cache "$node")"
    if on_node "$node" "docker image inspect '$QWEN4_IMAGE' >/dev/null 2>&1"; then
      check_pass "image present on $(node_label "$node")"
    else
      check_fail "image $QWEN4_IMAGE is not on $(node_label "$node")"
      missing=1
    fi
    if on_node "$node" "test -f '$cache/repos/$QWEN4_MODEL_DIR/config.json'"; then
      check_pass "weights present on $(node_label "$node") ($cache/repos/$QWEN4_MODEL_DIR)"
    else
      check_fail "weights are not in $cache/repos/$QWEN4_MODEL_DIR on $(node_label "$node")"
      missing=1
    fi
  done
  # Nothing is pulled or copied: the image is ~20 GB and the weights ~35 GB
  # per node, and both are already where the hand-run pair left them. A
  # missing piece is an operator decision, not something to fetch at start.
  [ "$missing" = 0 ] || die "the pair cannot start until the missing image or weights are in place on both nodes; nothing was started"
  for node in worker head; do
    for name in "$QWEN4_KERNEL_CACHE_VOLUME" "$QWEN4_FI_CACHE_VOLUME"; do
      if on_node "$node" "docker volume inspect '$name' >/dev/null 2>&1"; then
        check_pass "volume $name present on the $node"
      else
        on_node "$node" "docker volume create '$name' >/dev/null" || die "could not create volume $name on the $node"
        check_warn "volume $name was missing on the $node and was created empty: this start compiles every kernel again"
      fi
    done
  done
}

# ---------------------------------------------------------------- files --

sync_files() {
  log_info "copying $COMPOSE_FILE_NAME to $CLUSTER_WORKER_SSH:$REMOTE_DIR"
  ssh_worker "mkdir -p $REMOTE_DIR" </dev/null || die "could not create $REMOTE_DIR on the worker"
  local remote_dir
  remote_dir="$(ssh_worker "echo $REMOTE_DIR" </dev/null)"
  scp_to_worker "$ROOT/compose/$COMPOSE_FILE_NAME" "$remote_dir" \
    || die "could not copy the compose file to the worker"
  check_pass "compose file synced"
}

# --------------------------------------------------------------- compose --

qwen4_compose() { # qwen4_compose <head|worker> ARGS...
  local node="$1"; shift
  # Before the first `up` the worker has no copy of the file, and so no
  # project either: `status`, `logs` and `down` say so instead of failing.
  if [ "$node" = worker ] && ! ssh_worker "test -f $REMOTE_DIR/$COMPOSE_FILE_NAME" </dev/null; then
    [ "${1:-}" != up ] || die "the worker has no $REMOTE_DIR/$COMPOSE_FILE_NAME after the copy; nothing was started"
    log_info "the worker has no $REMOTE_DIR/$COMPOSE_FILE_NAME yet, so no rank 1 from this project (scripts/qwen4.sh up copies it)"
    return 0
  fi
  local knob
  local -a assignments=(
    "QWEN4_IMAGE=$QWEN4_IMAGE"
    "QWEN4_MODEL_CACHE=$(node_cache "$node")"
    "QWEN4_MODEL_CONTAINER_PATH=/models/repos/$QWEN4_MODEL_DIR"
    "QWEN4_SERVED_MODEL_NAME=$QWEN4_SERVED_MODEL_NAME"
    "QWEN4_HEAD_IP=$QWEN4_HEAD_IP"
    "QWEN4_WORKER_IP=$QWEN4_WORKER_IP"
    "QWEN4_PORT=$QWEN4_PORT"
    "QWEN4_MASTER_PORT=$QWEN4_MASTER_PORT"
    "QWEN4_NCCL_SOCKET_IFNAME=$QWEN4_NCCL_SOCKET_IFNAME"
    "QWEN4_NCCL_IB_HCA=$QWEN4_NCCL_IB_HCA"
    "QWEN4_KERNEL_CACHE_VOLUME=$QWEN4_KERNEL_CACHE_VOLUME"
    "QWEN4_FI_CACHE_VOLUME=$QWEN4_FI_CACHE_VOLUME"
  )
  for knob in "${PASS_THROUGH_KNOBS[@]}"; do
    if [ -n "${!knob:-}" ]; then assignments+=("$knob=${!knob}"); fi
  done
  if [ "$node" = worker ]; then
    # Shell-quoted for the remote shell, which parses this line again.
    local remote_env
    remote_env="$(printf '%q ' "${assignments[@]}")"
    ssh_worker "cd $REMOTE_DIR && $remote_env docker compose --project-name $QWEN4_WORKER_PROJECT --profile worker -f $COMPOSE_FILE_NAME $*" </dev/null
  else
    ( cd "$ROOT" && env "${assignments[@]}" docker compose --project-name "$QWEN4_HEAD_PROJECT" \
      --profile head -f "compose/$COMPOSE_FILE_NAME" "$@" )
  fi
}

# The container ID of one rank, or nothing. The ID survives a restart and
# changes on a recreate, which is the difference `up` has to act on.
rank_id() { # rank_id <head|worker>
  qwen4_compose "$1" ps -a -q 2>/dev/null | tail -n 1 || true
}

# ----------------------------------------------------------------- probes --

wait_ready() {
  local url started now waited
  url="$(base_url)"
  started="$(date +%s)"
  log_info "waiting for http://$QWEN4_HEAD_IP:$QWEN4_PORT/health (up to $((QWEN4_READY_TIMEOUT_S / 60)) min; ~6 min with warm kernel caches)"
  while :; do
    if curl -fsS -m 5 -o /dev/null "http://$QWEN4_HEAD_IP:$QWEN4_PORT/health" 2>/dev/null \
      && curl -fsS -m 5 -o /dev/null "$url/models" 2>/dev/null; then
      check_pass "the head answers /health and /v1/models at $url"
      return 0
    fi
    now="$(date +%s)"; waited=$((now - started))
    [ "$waited" -lt "$QWEN4_READY_TIMEOUT_S" ] || break
    if [ $((waited % 60)) -lt 10 ] && [ "$waited" -ge 60 ]; then
      log_dim "  still loading ($((waited / 60)) min)"
    fi
    sleep 10
  done
  qwen4_compose worker ps || true
  qwen4_compose head ps || true
  die "the head did not answer within $((QWEN4_READY_TIMEOUT_S / 60)) min; scripts/qwen4.sh logs head (and logs worker)"
}

# /health and /v1/models are answered by the API server even when the engine
# behind it is dead (docs/CLUSTER.md, 2026-08-25). A completion is the only
# proof the two ranks can generate. /v1/completions with a raw prompt, so no
# chat template or reasoning parser stands between the request and a token.
probe() {
  local url body reply
  url="$(base_url)"
  body="$(python3 -c 'import json, sys; print(json.dumps({"model": sys.argv[1], "prompt": "The capital of France is", "max_tokens": 4, "temperature": 0}))' "$QWEN4_SERVED_MODEL_NAME")"
  reply="$(curl -fsS -m 120 -H 'Content-Type: application/json' -d "$body" "$url/completions")" \
    || { check_fail "no completion from $url/completions within 120 s"; return 1; }
  if printf '%s' "$reply" | python3 -c '
import json, sys
reply = json.load(sys.stdin)
tokens = (reply.get("usage") or {}).get("completion_tokens") or 0
print("  generated %d token(s): %r" % (tokens, reply["choices"][0].get("text", "")))
sys.exit(0 if tokens >= 1 else 1)
'; then
    check_pass "the pair generated a completion"
  else
    check_fail "the engine answered but generated nothing"
    return 1
  fi
}

# ---------------------------------------------------------------- commands --

action="${1:-status}"; shift || true

case "$action" in
  up|down|status|logs|probe|url) ;;
  *)
    sed -n '2,12p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
    exit 1
    ;;
esac

check_settings

case "$action" in
  up)
    preflight
    sync_files
    # THE WORKER FIRST. The head's rank reaches the rendezvous within seconds
    # of starting and waits --distributed-timeout-seconds (300) for rank 1;
    # a worker already waiting makes the first attempt the one that pairs.
    #
    # ONE RANK NEVER CHANGES ALONE. A new rank 1 cannot join the process
    # group of a head that is already running, and a new head has no rank 1
    # until the old one leaves the dead group. So when `up -d` recreates one
    # rank (its definition changed), the other is renewed with it, worker
    # side first: the head's rendezvous waits 300 s for it.
    worker_before="$(rank_id worker)"; head_before="$(rank_id head)"
    log_info "starting rank 1 on $(node_label worker)"
    qwen4_compose worker up -d
    worker_after="$(rank_id worker)"
    log_info "starting rank 0 on $(node_label head)"
    if [ -n "$head_before" ] && [ "$worker_before" != "$worker_after" ]; then
      log_info "rank 1 was recreated, so rank 0 is recreated with it"
      qwen4_compose head up -d --force-recreate
    else
      qwen4_compose head up -d
    fi
    head_after="$(rank_id head)"
    if [ -n "$worker_before" ] && [ "$worker_before" = "$worker_after" ] && [ "$head_before" != "$head_after" ]; then
      log_info "rank 0 was recreated, so the running rank 1 is restarted to meet it at the rendezvous"
      qwen4_compose worker restart --timeout 120
    fi
    wait_ready
    probe || die "the pair is up but did not generate; scripts/qwen4.sh logs head"
    log_info "the orchestrator reaches this engine through .env ALT_MAIN_BASE_URL=$(base_url) and ALT_MAIN_MODEL=$QWEN4_SERVED_MODEL_NAME"
    ;;
  down)
    # The head first: its API goes away before rank 1 does, so no request is
    # accepted by a pair that is half gone.
    qwen4_compose head down --timeout 120
    qwen4_compose worker down --timeout 120
    check_pass "both ranks removed; the image, the weights and the kernel-cache volumes stay"
    ;;
  status)
    for node in head worker; do
      printf '\n== %s ==\n' "$(node_label "$node")"
      qwen4_compose "$node" ps || true
    done
    printf '\n== engine (%s) ==\n' "$(base_url)"
    code="$(curl -s -o /dev/null -m 5 -w '%{http_code}' "http://$QWEN4_HEAD_IP:$QWEN4_PORT/health" 2>/dev/null || true)"
    printf '/health: %s\n' "${code:-000}"
    curl -fsS -m 5 "$(base_url)/models" || echo "  /v1/models: not answering"
    echo
    configured="$(env_get "$ENV_FILE" ALT_MAIN_BASE_URL 2>/dev/null || true)"
    if [ "$configured" = "$(base_url)" ]; then
      check_pass ".env ALT_MAIN_BASE_URL names this engine"
    else
      check_warn ".env ALT_MAIN_BASE_URL is '${configured}', not $(base_url): the orchestrator is not using this engine"
    fi
    ;;
  logs)
    node="${1:-head}"
    case "$node" in head|worker) ;; *) die "logs takes 'head' or 'worker'; got '$node'" ;; esac
    qwen4_compose "$node" logs --no-color --tail 200 -f
    ;;
  probe)
    probe
    ;;
  url)
    base_url; echo
    ;;
esac
