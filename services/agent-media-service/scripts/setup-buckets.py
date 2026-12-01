#!/usr/bin/env python3
"""Create the COMM-P4 JetStream KV bucket MESH_AUDIT (audit log for the
MCP Capability Gateway). Additive NATS resource only; nothing else is
touched.

Auth: NATS is nkey-only. The bridge nkey seed is read from the creds
file into memory only, never printed or logged. Python nats-py's
`user_credentials` path HANGS on the seed-only PEM — use
`nkeys_seed_str` instead (proved in COMM-P1).
"""

import asyncio
import sys

import nats
from nats.js import api

CREDS_FILE = "/home/meshtool/.config/agent-bus/nats-bridge.creds"
NATS_URL = "nats://100.114.162.107:4222"


def load_seed(path: str) -> str:
    with open(path) as f:
        for line in f:
            line = line.strip()
            if line.startswith("SU") and len(line) >= 40:
                return line
    raise SystemExit(f"no nkey seed found in {path}")


async def main() -> None:
    seed = load_seed(CREDS_FILE)
    nc = await nats.connect(NATS_URL, nkeys_seed_str=seed)
    js = nc.jetstream()
    try:
        bucket = await js.key_value("MESH_AUDIT")
        print("MESH_AUDIT already exists")
    except Exception:
        bucket = await js.create_key_value(
            api.KeyValueConfig(bucket="MESH_AUDIT", history=1)
        )
        print("MESH_AUDIT created")
    status = await bucket.status()
    print(f"MESH_AUDIT values={status.values}")
    await nc.close()


if __name__ == "__main__":
    asyncio.run(main())
