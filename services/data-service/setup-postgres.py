#!/usr/bin/env python3
"""COMM-P5: PostgreSQL 16 + pgvector setup (house VM only).

- Generates the Postgres password if missing (0600 files, never printed).
- Starts container `comms-postgres` (pgvector/pgvector:pg16) with its data
  volume on the VM, loopback-only port 127.0.0.1:5432.
- Applies schema.sql.

Idempotent: re-running it re-applies the schema and leaves the running
container alone. Run from the service dir on the VM:

    python3 setup-postgres.py [--schema schema.sql]

Secrets live in /home/meshtool/.config/comms/ (0600): postgres-password
(the password itself) and postgres-env (docker --env-file). Neither is
committed to the repo.
"""

import argparse
import os
import secrets
import subprocess
import sys
import time

CONFIG_DIR = "/home/meshtool/.config/comms"
PW_FILE = os.path.join(CONFIG_DIR, "postgres-password")
ENV_FILE = os.path.join(CONFIG_DIR, "postgres-env")
DATA_DIR = "/home/meshtool/comms-postgres/data"
CONTAINER = "comms-postgres"
IMAGE = "pgvector/pgvector:pg16"
PG_USER = "mesh_data"
PG_DB = "mesh_data"


def run(cmd, **kw):
    return subprocess.run(cmd, check=False, text=True, capture_output=True, **kw)


def ensure_password():
    os.makedirs(CONFIG_DIR, mode=0o700, exist_ok=True)
    if os.path.exists(PW_FILE):
        with open(PW_FILE) as f:
            pw = f.read().strip()
        if pw:
            print("postgres password file exists, reusing")
            return pw
    pw = secrets.token_urlsafe(32)
    with open(PW_FILE, "w") as f:
        f.write(pw + "\n")
    os.chmod(PW_FILE, 0o600)
    with open(ENV_FILE, "w") as f:
        f.write(f"POSTGRES_USER={PG_USER}\nPOSTGRES_PASSWORD={pw}\nPOSTGRES_DB={PG_DB}\n")
    os.chmod(ENV_FILE, 0o600)
    print("generated postgres password (file only, 0600)")
    return pw


def container_running():
    r = run(["docker", "inspect", "-f", "{{.State.Running}}", CONTAINER])
    return r.returncode == 0 and r.stdout.strip() == "true"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--schema", default="schema.sql")
    args = ap.parse_args()

    ensure_password()
    os.makedirs(DATA_DIR, exist_ok=True)

    if not container_running():
        # Remove a stopped leftover, if any; keep the data volume.
        run(["docker", "rm", "-f", CONTAINER])
        r = run([
            "docker", "run", "-d", "--name", CONTAINER,
            "--restart", "unless-stopped",
            "--env-file", ENV_FILE,
            "-p", "127.0.0.1:5432:5432",
            "-v", f"{DATA_DIR}:/var/lib/postgresql/data",
            IMAGE,
        ])
        if r.returncode != 0:
            print(r.stdout)
            print(r.stderr, file=sys.stderr)
            raise SystemExit("docker run comms-postgres failed")
        print(f"started {CONTAINER} ({IMAGE})")
    else:
        print(f"{CONTAINER} already running")

    # Wait for readiness.
    for _ in range(30):
        r = run(["docker", "exec", CONTAINER, "pg_isready", "-U", PG_USER, "-d", PG_DB])
        if r.returncode == 0:
            break
        time.sleep(2)
    else:
        raise SystemExit("postgres did not become ready")

    with open(args.schema) as f:
        schema = f.read()
    r = subprocess.run(
        ["docker", "exec", "-i", CONTAINER, "psql", "-U", PG_USER, "-d", PG_DB,
         "-v", "ON_ERROR_STOP=1"],
        input=schema, text=True, capture_output=True,
    )
    print(r.stdout)
    if r.returncode != 0:
        print(r.stderr, file=sys.stderr)
        raise SystemExit("schema apply failed")
    print("schema applied")

    r = run(["docker", "exec", CONTAINER, "psql", "-U", PG_USER, "-d", PG_DB,
             "-tAc", "SELECT extname FROM pg_extension WHERE extname = 'vector';"])
    print("vector extension present:", r.stdout.strip() == "vector")


if __name__ == "__main__":
    main()
