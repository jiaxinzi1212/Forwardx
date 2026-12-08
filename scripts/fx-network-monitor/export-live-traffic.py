#!/usr/bin/env python3
"""Export a minimal, read-only ForwardX traffic feed for FX Network Monitor.

The exporter reads the live ForwardX SQLite database in read-only mode and
writes only per-rule traffic deltas (no users, credentials, hosts, or settings)
to an atomically replaced JSON file.
"""
from __future__ import annotations

import argparse
import json
import os
import sqlite3
import sys
import time
from pathlib import Path
from urllib.parse import quote


def export_once(database: Path, output: Path, lookback_seconds: int, samples_per_host: int) -> int:
    if not database.is_file():
        raise FileNotFoundError(f"ForwardX database not found: {database}")

    uri = "file:" + quote(str(database.resolve()), safe="/") + "?mode=ro"
    connection = sqlite3.connect(uri, uri=True, timeout=5)
    connection.row_factory = sqlite3.Row
    try:
        connection.execute("PRAGMA query_only = ON")
        tables = {
            row["name"]
            for row in connection.execute(
                "SELECT name FROM sqlite_master WHERE type='table'"
            )
        }
        if "traffic_stats" not in tables or "forward_rules" not in tables:
            raise RuntimeError("ForwardX traffic_stats or forward_rules table is missing")

        now = int(time.time())
        rows = connection.execute(
            """
            WITH mapped AS (
                SELECT
                    COALESCE(NULLIF(fr.forwardGroupRuleId, 0), ts.ruleId) AS ruleId,
                    ts.hostId AS hostId,
                    SUM(MAX(0, COALESCE(ts.bytesIn, 0))) AS bytesIn,
                    SUM(MAX(0, COALESCE(ts.bytesOut, 0))) AS bytesOut,
                    ts.recordedAt AS recordedAt
                FROM traffic_stats ts
                LEFT JOIN forward_rules fr ON fr.id = ts.ruleId
                WHERE ts.recordedAt >= ?
                GROUP BY
                    COALESCE(NULLIF(fr.forwardGroupRuleId, 0), ts.ruleId),
                    ts.hostId,
                    ts.recordedAt
            ),
            ranked AS (
                SELECT
                    ruleId, hostId, bytesIn, bytesOut, recordedAt,
                    ROW_NUMBER() OVER (
                        PARTITION BY ruleId, hostId
                        ORDER BY recordedAt DESC
                    ) AS sampleRank
                FROM mapped
            )
            SELECT ruleId, hostId, bytesIn, bytesOut, recordedAt
            FROM ranked
            WHERE sampleRank <= ?
            ORDER BY ruleId ASC, hostId ASC, recordedAt ASC
            """,
            (now - lookback_seconds, samples_per_host),
        ).fetchall()

        samples = [
            {
                "ruleId": int(row["ruleId"]),
                "hostId": int(row["hostId"]),
                "bytesIn": int(row["bytesIn"] or 0),
                "bytesOut": int(row["bytesOut"] or 0),
                "recordedAt": int(row["recordedAt"]),
            }
            for row in rows
        ]

        # Keep the monitor's host-online badges in sync with the live panel.
        # Match ForwardX's shared HOST_ONLINE_TTL_MS policy (150 seconds),
        # but export only ID, online state and heartbeat timestamp.
        host_rows = connection.execute(
            """
            SELECT id, isOnline, lastHeartbeat
            FROM hosts
            ORDER BY id ASC
            """
        ).fetchall()
        hosts = []
        for row in host_rows:
            host_id = int(row["id"])
            last_heartbeat = int(row["lastHeartbeat"]) if row["lastHeartbeat"] is not None else None
            online = bool(row["isOnline"]) and last_heartbeat is not None and (now - last_heartbeat) <= 150
            hosts.append({
                "id": host_id,
                "isOnline": online,
                "lastHeartbeat": last_heartbeat,
            })
    finally:
        connection.close()

    payload = {
        "generatedAt": int(time.time()),
        "source": "forwardx-sqlite-read-only",
        "samples": samples,
        "hosts": hosts,
    }
    output.parent.mkdir(parents=True, exist_ok=True)
    temporary = output.with_name(output.name + ".tmp")
    temporary.write_text(
        json.dumps(payload, separators=(",", ":"), ensure_ascii=False) + "\n",
        encoding="utf-8",
    )
    os.chmod(temporary, 0o644)
    os.replace(temporary, output)
    return len(samples)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--database", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--interval", type=float, default=5.0)
    parser.add_argument("--lookback", type=int, default=900)
    parser.add_argument("--samples-per-host", type=int, default=10)
    parser.add_argument("--watch", action="store_true")
    args = parser.parse_args()

    if args.interval < 1 or args.lookback < 60:
        parser.error("--interval must be >= 1 and --lookback must be >= 60")
    if not 2 <= args.samples_per_host <= 10:
        parser.error("--samples-per-host must be between 2 and 10")

    while True:
        try:
            count = export_once(
                args.database,
                args.output,
                args.lookback,
                args.samples_per_host,
            )
            print(
                f"[FX Traffic Export] samples={count} "
                f"output={args.output} generatedAt={int(time.time())}",
                flush=True,
            )
        except Exception as error:
            print(f"[FX Traffic Export] ERROR: {error}", file=sys.stderr, flush=True)
            if not args.watch:
                return 1

        if not args.watch:
            return 0
        time.sleep(args.interval)


if __name__ == "__main__":
    raise SystemExit(main())
