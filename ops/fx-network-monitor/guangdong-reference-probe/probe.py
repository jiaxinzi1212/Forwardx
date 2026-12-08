#!/usr/bin/env python3
"""Low-rate outbound TCP reference probes from MY-NAS.

This worker measures MY-NAS -> three Guangdong Zstatic *reference targets*.
It does NOT produce China Telecom/Mobile vantage-point measurements and does
not read or modify ForwardX databases, tokens, agents or forwarding rules.
"""

from __future__ import annotations

import argparse
import ipaddress
import json
import os
from pathlib import Path
import signal
import socket
import threading
import time
from datetime import datetime, timedelta, timezone
from typing import Callable

PROBE_VERSION = 1
TIMEOUT_SECONDS = 4.0
DEFAULT_INTERVAL_SECONDS = 300
DEFAULT_KEEP_DAYS = 14

# Fixed, explicit allowlist: no user-supplied network target or DNS template.
TARGETS = (
    ("gd-telecom", "广东电信", "gd-ct-v4.ip.zstaticcdn.com", 80),
    ("gd-unicom", "广东联通", "gd-cu-v4.ip.zstaticcdn.com", 80),
    ("gd-mobile", "广东移动", "gd-cm-v4.ip.zstaticcdn.com", 80),
)


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


def resolve_public_ipv4(hostname: str, port: int, *,
                        resolver: Callable = socket.getaddrinfo) -> str:
    """Resolve a domain and refuse all non-global IPv4 answers (SSRF guard)."""
    rows = resolver(hostname, port, socket.AF_INET, socket.SOCK_STREAM)
    for row in rows:
        if len(row) < 5 or not row[4]:
            continue
        candidate = row[4][0]
        try:
            if ipaddress.ip_address(candidate).is_global:
                return candidate
        except ValueError:
            pass
    raise ValueError("dns_non_public_or_empty")


def tcp_probe(name: str, label: str, hostname: str, port: int, *,
              resolver: Callable = socket.getaddrinfo,
              socket_factory: Callable = socket.socket,
              clock: Callable = time.perf_counter) -> dict:
    started = clock()
    item = {
        "id": name,
        "label": label,
        "carrier_label_unverified": label,
        "target_host": hostname,
        "target_port": port,
        "target_ip": None,
        "dns_ms": None,
        "tcp_connect_ms": None,
        "status": "failed",
        "error_class": None,
    }
    try:
        target_ip = resolve_public_ipv4(hostname, port, resolver=resolver)
        item["dns_ms"] = round((clock() - started) * 1000, 2)
        item["target_ip"] = target_ip
        with socket_factory(socket.AF_INET, socket.SOCK_STREAM) as sock:
            sock.settimeout(TIMEOUT_SECONDS)
            connect_start = clock()
            sock.connect((target_ip, port))
            item["tcp_connect_ms"] = round((clock() - connect_start) * 1000, 2)
        item["status"] = "ok"
    except socket.timeout:
        item["error_class"] = "timeout"
    except socket.gaierror:
        item["error_class"] = "dns_error"
    except ValueError:
        item["error_class"] = "dns_non_public_or_empty"
    except (OSError, TypeError):
        item["error_class"] = "connect_or_system_error"
    return item


def sample_cycle(*, probe: Callable = tcp_probe, timestamp: Callable = utc_now) -> dict:
    return {
        "schema_version": PROBE_VERSION,
        "observed_at": timestamp().isoformat(timespec="seconds"),
        "source": {
            "node": "MY-NAS",
            "configured_network_label": "China Unicom (user-supplied; unverified)",
            "observed_source_asn": None,
            "carrier_verified": False,
            "vantage": "nas-outbound",
        },
        "measurement": "tcp_ipv4_handshake",
        "direction": "MY-NAS -> Guangdong Zstatic reference targets",
        "scope": "personal-research-reference",
        "targets": [probe(*target) for target in TARGETS],
    }


def write_cycle(cycle: dict, output_dir: Path, *, keep_days: int = DEFAULT_KEEP_DAYS) -> None:
    output_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    day = str(cycle["observed_at"])[:10]
    with (output_dir / (day + ".jsonl")).open("a", encoding="utf-8") as stream:
        stream.write(json.dumps(cycle, ensure_ascii=False, separators=(",", ":")) + "\n")
        stream.flush()
        os.fsync(stream.fileno())
    latest_tmp = output_dir / (".latest-%d.tmp" % os.getpid())
    latest_tmp.write_text(json.dumps(cycle, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.replace(latest_tmp, output_dir / "latest.json")
    # Delete only this worker's old date-named JSONL files, never other files.
    oldest = utc_now().date() - timedelta(days=keep_days)
    for file in output_dir.glob("????-??-??.jsonl"):
        try:
            date = datetime.strptime(file.stem, "%Y-%m-%d").date()
            if date < oldest and file.is_file() and not file.is_symlink():
                file.unlink()
        except (ValueError, OSError):
            continue


def main() -> int:
    parser = argparse.ArgumentParser(description="Guangdong reference TCP probe (MY-NAS outbound only)")
    parser.add_argument("--once", action="store_true", help="one cycle, then exit")
    parser.add_argument("--interval", type=int, default=DEFAULT_INTERVAL_SECONDS,
                        help="seconds between cycles (min 60; default 300)")
    parser.add_argument("--output-dir", default="/data")
    parser.add_argument("--keep-days", type=int, default=DEFAULT_KEEP_DAYS)
    args = parser.parse_args()
    if not 60 <= args.interval <= 3600 or not 1 <= args.keep_days <= 90:
        parser.error("interval must be 60-3600 seconds; keep-days must be 1-90")
    stop = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stop.set())
    signal.signal(signal.SIGINT, lambda *_: stop.set())
    while not stop.is_set():
        started = time.monotonic()
        cycle = sample_cycle()
        write_cycle(cycle, Path(args.output_dir), keep_days=args.keep_days)
        print(json.dumps({
            "observed_at": cycle["observed_at"],
            "vantage": cycle["source"]["vantage"],
            "measurements": [
                {"id": row["id"], "status": row["status"],
                 "tcp_connect_ms": row["tcp_connect_ms"], "error_class": row["error_class"]}
                for row in cycle["targets"]
            ],
        }, ensure_ascii=False), flush=True)
        if args.once:
            break
        stop.wait(max(0, args.interval - (time.monotonic() - started)))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
