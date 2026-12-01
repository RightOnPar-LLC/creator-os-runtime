#!/bin/bash
# COMM-P5 observability setup (house VM only).
# Prometheus + Grafana + node exporter + NATS exporter, all in Docker.
# No public ports: Prometheus 127.0.0.1:9090, Grafana 127.0.0.1:3000.
# Prometheus and Grafana run on the host network so they can reach the
# loopback-only scrape targets (NATS :8222 via the exporter, Data Service
# :9108, node exporter :9100) — but each binds its own HTTP port to
# 127.0.0.1 only (Prometheus --web.listen-address, Grafana
# GF_SERVER_HTTP_ADDR), so nothing listens on the tailnet or beyond.
# The NATS exporter also runs on host network (it must reach the NATS
# monitoring endpoint on 127.0.0.1:8222) and binds -addr 127.0.0.1.
# The VM has no public interface; loopback binding is the enforcement.
#
# Usage (from the repo checkout on the VM):
#   bash infrastructure/observability/setup-observability.sh
# Idempotent: re-running it recreates the containers with fresh config.
set -euo pipefail

OBS_DIR=/home/meshtool/comms-obs
CONFIG_DIR=/home/meshtool/.config/comms
GRAFANA_PW_FILE=$CONFIG_DIR/grafana-admin
REPO_DIR=$(cd "$(dirname "$0")/../.." && pwd)

mkdir -p "$OBS_DIR/prometheus" "$OBS_DIR/grafana" "$CONFIG_DIR"
chmod 700 "$CONFIG_DIR" 2>/dev/null || true

# Grafana admin password (0600, never printed).
if [ ! -s "$GRAFANA_PW_FILE" ]; then
  python3 -c "import secrets; print(secrets.token_urlsafe(24))" > "$GRAFANA_PW_FILE"
  chmod 600 "$GRAFANA_PW_FILE"
  echo "generated grafana admin password (file only, 0600)"
else
  echo "grafana admin password file exists, reusing"
fi

# Config lives in the repo; copy to the host dir the containers mount.
cp "$REPO_DIR/infrastructure/observability/prometheus/prometheus.yml" "$OBS_DIR/prometheus/prometheus.yml"
mkdir -p "$OBS_DIR/grafana/provisioning/datasources" "$OBS_DIR/grafana/provisioning/dashboards" "$OBS_DIR/grafana/dashboards"
cp "$REPO_DIR/infrastructure/observability/grafana/provisioning/datasources/datasource.yml" \
   "$OBS_DIR/grafana/provisioning/datasources/datasource.yml"
cp "$REPO_DIR/infrastructure/observability/grafana/provisioning/dashboards/dashboards.yml" \
   "$OBS_DIR/grafana/provisioning/dashboards/dashboards.yml"
cp "$REPO_DIR"/infrastructure/observability/grafana/dashboards/*.json \
   "$OBS_DIR/grafana/dashboards/" 2>/dev/null || echo "no dashboards yet — provisioned later"

docker network create comms-obs 2>/dev/null || echo "network comms-obs exists"

docker rm -f comms-node-exporter 2>/dev/null || true
docker run -d --name comms-node-exporter --restart unless-stopped \
  --network comms-obs \
  -p 127.0.0.1:9100:9100 \
  -v /proc:/host/proc:ro -v /sys:/host/sys:ro -v /:/rootfs:ro \
  prom/node-exporter:latest \
  --path.procfs=/host/proc --path.sysfs=/host/sys \
  --collector.filesystem.mount-points-exclude='^/(sys|proc|dev|host|etc)($|/)'

docker rm -f comms-nats-exporter 2>/dev/null || true
# Current exporter CLI: -varz/-connz are booleans; -jsz takes a filter
# string (streams/accounts/consumers); the NATS monitoring URL is a
# positional argument and must come last.
docker run -d --name comms-nats-exporter --restart unless-stopped \
  --network host \
  natsio/prometheus-nats-exporter:latest \
  -varz -connz -jsz streams -addr 127.0.0.1 -port 7777 http://127.0.0.1:8222

# NOTE: --user root on prometheus/grafana: /home/meshtool is 750, so the
# images' nobody (65534) / grafana (472) users cannot traverse the host
# dirs the config + data volumes live in. The containers are ours,
# loopback-only, and write only into their own volumes.
docker rm -f comms-prometheus 2>/dev/null || true
docker run -d --name comms-prometheus --restart unless-stopped \
  --user root \
  --network host \
  -v "$OBS_DIR/prometheus:/etc/prometheus" \
  -v comms-prometheus-data:/prometheus \
  prom/prometheus:latest \
  --config.file=/etc/prometheus/prometheus.yml \
  --storage.tsdb.path=/prometheus \
  --web.listen-address=127.0.0.1:9090

docker rm -f comms-grafana 2>/dev/null || true
docker run -d --name comms-grafana --restart unless-stopped \
  --user root \
  --network host \
  -v "$OBS_DIR/grafana:/var/lib/grafana" \
  -v "$OBS_DIR/grafana/provisioning/datasources:/etc/grafana/provisioning/datasources:ro" \
  -v "$OBS_DIR/grafana/provisioning/dashboards:/etc/grafana/provisioning/dashboards:ro" \
  -v "$OBS_DIR/grafana/dashboards:/etc/grafana/dashboards:ro" \
  -e "GF_SERVER_HTTP_ADDR=127.0.0.1" \
  -e "GF_SECURITY_ADMIN_USER=admin" \
  -e "GF_SECURITY_ADMIN_PASSWORD__FILE=/run/secrets/grafana-admin" \
  -v "$GRAFANA_PW_FILE:/run/secrets/grafana-admin:ro" \
  grafana/grafana:latest

echo "observability up: prometheus http://127.0.0.1:9090 grafana http://127.0.0.1:3000"
