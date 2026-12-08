import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { readGuangdongProbeView } from "./guangdongReferenceProbe";

const sample = (observedAt: string, overrides: Record<string, unknown> = {}) => ({
  schema_version: 1,
  observed_at: observedAt,
  source: {
    node: "MY-NAS",
    configured_network_label: "China Unicom (user-supplied; unverified)",
    observed_source_asn: null,
    carrier_verified: false,
    vantage: "nas-outbound",
  },
  measurement: "tcp_ipv4_handshake",
  direction: "MY-NAS -> Guangdong Zstatic reference targets",
  scope: "personal-research-reference",
  targets: [
    { id: "gd-telecom", label: "广东电信", carrier_label_unverified: "广东电信", target_host: "gd-ct-v4.ip.zstaticcdn.com", target_port: 80, target_ip: "14.22.119.35", dns_ms: 12, tcp_connect_ms: 21, status: "ok", error_class: null },
    { id: "gd-unicom", label: "广东联通", carrier_label_unverified: "广东联通", target_host: "gd-cu-v4.ip.zstaticcdn.com", target_port: 80, target_ip: "122.13.24.8", dns_ms: 10, tcp_connect_ms: 9, status: "ok", error_class: null },
    { id: "gd-mobile", label: "广东移动", carrier_label_unverified: "广东移动", target_host: "gd-cm-v4.ip.zstaticcdn.com", target_port: 80, target_ip: "211.139.145.129", dns_ms: 11, tcp_connect_ms: 25, status: "ok", error_class: null },
  ],
  ...overrides,
});

test("returns an explicit not-mounted state when the worker data volume is absent", async () => {
  const result = await readGuangdongProbeView({ directory: "/definitely/not/mounted/fx-probe" });
  assert.equal(result.available, false);
  assert.equal(result.reason, "not_mounted");
  assert.equal(result.carrierVerified, false);
});

test("reads the three Guangdong reference targets and deduplicates latest against JSONL", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "fx-gd-probe-"));
  try {
    const first = sample("2026-12-08T01:36:47.000Z");
    const second = sample("2026-12-08T01:41:03.000Z");
    await fs.writeFile(path.join(dir, "2026-12-08.jsonl"), JSON.stringify(first) + "\n" + JSON.stringify(second) + "\n");
    await fs.writeFile(path.join(dir, "latest.json"), JSON.stringify(second));
    const now = Date.parse("2026-12-08T01:42:00.000Z");
    const result = await readGuangdongProbeView({ directory: dir, hours: 24, now });
    assert.equal(result.available, true);
    assert.equal(result.sampleCount, 2);
    assert.equal(result.latest?.targets.length, 3);
    assert.equal(result.latest?.targets[0].tcpConnectMs, 21);
    assert.equal(result.latest?.targets[1].label, "广东联通");
    assert.equal(result.history[0].mobileMs, 25);
    assert.equal(result.carrierVerified, false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("does not accept a tampered hostname or a claimed carrier verification", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "fx-gd-probe-invalid-"));
  try {
    const badHost = sample("2026-12-08T01:36:47.000Z");
    (badHost.targets[0] as any).target_host = "attacker.example";
    await fs.writeFile(path.join(dir, "latest.json"), JSON.stringify(badHost));
    const result = await readGuangdongProbeView({ directory: dir, now: Date.parse("2026-12-08T01:40:00.000Z") });
    assert.equal(result.available, false);
    assert.equal(result.invalidRecords, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("ignores samples outside the requested time window and malformed JSONL lines", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "fx-gd-probe-window-"));
  try {
    const old = sample("2026-12-07T20:00:00.000Z");
    const recent = sample("2026-12-08T01:41:03.000Z");
    await fs.writeFile(path.join(dir, "2026-12-08.jsonl"), "not-json\n" + JSON.stringify(old) + "\n" + JSON.stringify(recent) + "\n");
    const result = await readGuangdongProbeView({ directory: dir, hours: 1, now: Date.parse("2026-12-08T01:42:00.000Z") });
    assert.equal(result.sampleCount, 1);
    assert.equal(result.invalidRecords, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("does not surface a stale latest.json sample outside the requested window", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "fx-gd-probe-stale-"));
  try {
    await fs.writeFile(path.join(dir, "latest.json"), JSON.stringify(sample("2026-12-07T20:00:00.000Z")));
    const result = await readGuangdongProbeView({ directory: dir, hours: 1, now: Date.parse("2026-12-08T01:42:00.000Z") });
    assert.equal(result.available, false);
    assert.equal(result.reason, "no_samples");
    assert.equal(result.sampleCount, 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
