#!/usr/bin/env python3
"""Generate the six COMM-P5 Grafana dashboards.

One dashboard per platform service (sessions, calls, rooms, media,
agent media, data). Every query uses a metric name verified live on the
house VM from the NATS exporter / node exporter / Data Service metrics
(see the P5 receipt). Output: one JSON per dashboard in this dir.
"""
import json
import os

OUT = os.path.dirname(os.path.abspath(__file__))
DS = {"type": "prometheus", "uid": "${DS_PROMETHEUS}"}


def panel(pid, title, exprs, y, unit="short"):
    # exprs: list of (legend, promql)
    targets = [
        {"datasource": DS, "expr": q, "legendFormat": legend, "refId": chr(65 + i)}
        for i, (legend, q) in enumerate(exprs)
    ]
    return {
        "id": pid,
        "title": title,
        "type": "timeseries",
        "datasource": DS,
        "targets": targets,
        "gridPos": {"h": 8, "w": 12, "x": (pid % 2) * 12, "y": y},
        "fieldConfig": {
            "defaults": {"unit": unit},
            "overrides": [],
        },
        "options": {
            "legend": {"displayMode": "list", "placement": "bottom", "showLegend": True},
            "tooltip": {"mode": "single", "sort": "none"},
        },
    }


def stat_panel(pid, title, exprs, y):
    targets = [
        {"datasource": DS, "expr": q, "legendFormat": legend, "refId": chr(65 + i)}
        for i, (legend, q) in enumerate(exprs)
    ]
    return {
        "id": pid,
        "title": title,
        "type": "stat",
        "datasource": DS,
        "targets": targets,
        "gridPos": {"h": 8, "w": 12, "x": (pid % 2) * 12, "y": y},
        "fieldConfig": {"defaults": {"unit": "short"}, "overrides": []},
        "options": {
            "reduceOptions": {"values": False, "calcs": ["lastNotNull"], "fields": ""},
            "orientation": "auto",
            "textMode": "auto",
            "colorMode": "value",
            "graphMode": "area",
            "justifyMode": "auto",
        },
    }


def host_panels(y):
    return [
        panel(90, "Host CPU %", [
            ("cpu", '100 * (1 - avg(rate(node_cpu_seconds_total{mode="idle"}[5m])))'),
        ], y, unit="percent"),
        panel(91, "Host memory used %", [
            ("mem", '100 * (1 - node_memory_MemAvailable_bytes / node_memory_MemTotal_bytes)'),
        ], y, unit="percent"),
    ]


def nats_panels(y):
    return [
        panel(92, "NATS connections", [("connections", "gnatsd_varz_connections")], y),
        panel(93, "NATS messages in/out per second", [
            ("in", "rate(gnatsd_varz_in_msgs[5m])"),
            ("out", "rate(gnatsd_varz_out_msgs[5m])"),
        ], y, unit="msgs/s"),
    ]


def dashboard(uid, title, panels):
    return {
        "uid": uid,
        "title": title,
        "tags": ["comms-platform"],
        "timezone": "browser",
        "schemaVersion": 39,
        "version": 0,
        "refresh": "30s",
        "time": {"from": "now-1h", "to": "now"},
        "panels": panels,
    }


def kv_panels(stream, y):
    return [
        stat_panel(1, "KV stream messages", [
            ("messages", f'jetstream_stream_total_messages{{stream_name="{stream}"}}'),
        ], y),
        stat_panel(2, "KV stream stored bytes", [
            ("bytes", f'jetstream_stream_total_bytes{{stream_name="{stream}"}}'),
        ], y),
    ]


SPECS = {
    "comms-sessions": ("comms sessions", "KV_MESH_SESSIONS", [
        stat_panel(3, "Sessions mirrored into Postgres", [
            ("sessions", "comms_data_mirrored_sessions_total"),
        ], 16),
    ]),
    "comms-calls": ("comms calls", "KV_MESH_CALLS", [
        stat_panel(3, "Calls mirrored into Postgres", [
            ("calls", "comms_data_mirrored_calls_total"),
        ], 16),
    ]),
    "comms-rooms": ("comms rooms", "KV_MESH_ROOMS", [
        stat_panel(3, "Rooms mirrored into Postgres", [
            ("rooms", "comms_data_mirrored_rooms_total"),
        ], 16),
    ]),
    "comms-media": ("comms media", "OBJ_MESH_MEDIA", []),
    "comms-agent-media": ("comms agent media", "KV_MESH_AUDIT", []),
}

for uid, (title, stream, extra) in SPECS.items():
    panels = kv_panels(stream, 0) + nats_panels(8) + extra + host_panels(24)
    with open(os.path.join(OUT, f"{uid}.json"), "w") as f:
        json.dump(dashboard(uid, title, panels), f, indent=2)
    print(f"wrote {uid}.json")

# Data dashboard: the Data Service's own metrics + host.
panels = [
    stat_panel(1, "Data service up", [("up", "comms_data_up")], 0),
    stat_panel(2, "Records backfilled at startup", [
        ("backfilled", "comms_data_backfilled_total"),
    ], 0),
    panel(3, "Records mirrored into Postgres", [
        ("sessions", "comms_data_mirrored_sessions_total"),
        ("calls", "comms_data_mirrored_calls_total"),
        ("rooms", "comms_data_mirrored_rooms_total"),
    ], 8),
    panel(4, "Memory + query activity", [
        ("stored", "comms_data_memory_stored_total"),
        ("searches", "comms_data_memory_searches_total"),
        ("queries", "comms_data_queries_total"),
    ], 8),
    panel(5, "Errors", [
        ("mirror errors", "comms_data_mirror_errors_total"),
        ("embed errors", "comms_data_embed_errors_total"),
    ], 16),
    panel(6, "Presence keys written", [
        ("presence sets", "comms_data_presence_sets_total"),
    ], 16),
] + nats_panels(24) + host_panels(32)
with open(os.path.join(OUT, "comms-data.json"), "w") as f:
    json.dump(dashboard("comms-data", "comms data", panels), f, indent=2)
print("wrote comms-data.json")
