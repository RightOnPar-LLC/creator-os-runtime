#!/bin/bash
# COMM-P6 cold-start test: stop the systemd platform, bring the whole
# platform up with `docker compose up`, verify every service answers,
# tear compose down, and restore the systemd platform.
#
# Run on the house VM from the repo checkout:
#   deploy/compose/cold-start.sh
#
# The restore leg runs on EXIT (success or failure) so the VM is never
# left with the platform down. The final proof that the platform is
# back is a full run of the identity receipt verifier afterwards.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
COMPOSE_FILE="$SCRIPT_DIR/docker-compose.yml"
VERIFY="$SCRIPT_DIR/cold-start-verify.py"
RECEIPT_VERIFY="/home/meshtool/projects/creator-os-runtime/services/identity-service/receipt-verify.py"
PY="/home/meshtool/agent-bus-venv/bin/python"

SYSTEMD_SERVICES="comms-session comms-call comms-room comms-media comms-agent-media comms-speech comms-data comms-identity comms-gateway freeswitch nats ollama"
DOCKER_CONTAINERS="livekit livekit-egress comms-redis comms-postgres comms-prometheus comms-grafana comms-nats-exporter comms-node-exporter"
PORTS="4222 5060 7880 8080 5432 6379 9090 3000 11434 8899 9108 7777 9100 8021 8222"

PLATFORM_STOPPED=0

restore() {
    echo "=== restore: stopping compose (if up), restarting the systemd platform ==="
    docker compose -f "$COMPOSE_FILE" down --timeout 30 || true
    # shellcheck disable=SC2086
    sudo systemctl start $SYSTEMD_SERVICES || true
    # shellcheck disable=SC2086
    docker start $DOCKER_CONTAINERS || true
    sleep 5
    echo "--- platform state after restore ---"
    # shellcheck disable=SC2086
    systemctl is-active $SYSTEMD_SERVICES || true
    docker ps --format '{{.Names}} {{.Status}}' | grep -E 'livekit|comms-' || true
}

trap restore EXIT

echo "=== preflight: the systemd platform must be fully up before the test ==="
# shellcheck disable=SC2086
systemctl is-active $SYSTEMD_SERVICES
for c in $DOCKER_CONTAINERS; do
    state="$(docker inspect -f '{{.State.Running}}' "$c" 2>/dev/null || echo missing)"
    [ "$state" = "true" ] || { echo "container $c not running: $state"; exit 1; }
done
echo "preflight OK: platform up"

echo "=== stop the systemd platform + standalone containers ==="
# shellcheck disable=SC2086
sudo systemctl stop $SYSTEMD_SERVICES
# shellcheck disable=SC2086
docker stop $DOCKER_CONTAINERS
PLATFORM_STOPPED=1
sleep 3

echo "=== confirm the platform ports are free ==="
for p in $PORTS; do
    if ss -tln 2>/dev/null | grep -q ":$p "; then
        echo "port $p still listening after stop — aborting (compose would conflict)"
        ss -tlnp 2>/dev/null | grep ":$p " || true
        exit 1
    fi
done
echo "all platform ports free"

echo "=== docker compose up ==="
docker compose -f "$COMPOSE_FILE" up -d
echo "=== waiting for the stack to settle (FreeSWITCH + speech models take a while) ==="
sleep 25
docker compose -f "$COMPOSE_FILE" ps

echo "=== cold-start verification ==="
if ! "$PY" "$VERIFY" "$@"; then
    echo "=== verifier FAILED — container state + recent logs for diagnosis ==="
    docker compose -f "$COMPOSE_FILE" ps || true
    docker compose -f "$COMPOSE_FILE" logs --tail 30 freeswitch agent-media-service nats 2>&1 || true
    exit 1
fi

echo "=== cold start PROVED — tearing compose down, restore runs on exit ==="
