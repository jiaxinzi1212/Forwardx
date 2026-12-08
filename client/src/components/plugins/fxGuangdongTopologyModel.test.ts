import assert from "node:assert/strict";
import test from "node:test";
import { buildGuangdongProbeTopology, type GuangdongProbeViewData } from "./fxGuangdongTopologyModel";

const makeView = (observedAt: string, status: "ok" | "failed" = "ok"): GuangdongProbeViewData => ({
  available: true,
  reason: null,
  sourceLabel: "MY-NAS 出站（运营商归属未核验）",
  carrierVerified: false,
  latest: {
    observedAt,
    source: {
      node: "MY-NAS",
      configuredNetworkLabel: "China Unicom (user-supplied; unverified)",
      observedSourceAsn: null,
      carrierVerified: false,
      vantage: "nas-outbound",
    },
    targets: [
      { id: "gd-telecom", label: "广东电信", targetHost: "gd-ct-v4.ip.zstaticcdn.com", targetIp: "14.22.119.35", dnsMs: 2.7, tcpConnectMs: 12.79, status, errorClass: null },
      { id: "gd-unicom", label: "广东联通", targetHost: "gd-cu-v4.ip.zstaticcdn.com", targetIp: "122.13.24.8", dnsMs: 2.49, tcpConnectMs: 8.19, status, errorClass: null },
      { id: "gd-mobile", label: "广东移动", targetHost: "gd-cm-v4.ip.zstaticcdn.com", targetIp: "211.139.145.129", dnsMs: 11.04, tcpConnectMs: 18.99, status, errorClass: null },
    ],
  },
  history: [],
  sampleCount: 10,
  invalidRecords: 0,
  hours: 24,
});

test("creates one MY-NAS source and exactly three Guangdong reference targets", () => {
  const result = buildGuangdongProbeTopology(makeView("2026-12-08T02:21:03.000Z"), Date.parse("2026-12-08T02:22:00.000Z"));
  assert.equal(result.nodes.length, 4);
  assert.equal(result.edges.length, 3);
  assert.equal(result.nodes[0].id, "probe:my-nas");
  assert.equal(result.nodes[0].role, "probe-source");
  assert.equal(result.nodes[0].statusLabel, "近期采样");
  assert.ok(result.nodes.slice(1).every(node => node.role === "reference-target"));
});

test("keeps the direction MY-NAS outbound and never claims carrier verification", () => {
  const result = buildGuangdongProbeTopology(makeView("2026-12-08T02:21:03.000Z"), Date.parse("2026-12-08T02:22:00.000Z"));
  assert.equal(result.sourceLabel, "MY-NAS 出站 · 运营商归属未核验");
  assert.equal(result.carrierVerified, false);
  assert.ok(result.edges.every(edge => edge.sourceId === "probe:my-nas"));
  assert.ok(result.edges.every(edge => edge.targetId.startsWith("reference:gd-")));
});

test("shows the latest TCP and DNS measurements separately on successful edges", () => {
  const result = buildGuangdongProbeTopology(makeView("2026-12-08T02:21:03.000Z"), Date.parse("2026-12-08T02:22:00.000Z"));
  assert.deepEqual(result.edges.map(edge => edge.status), ["success", "success", "success"]);
  assert.equal(result.edges[0].label, "TCP 12.79 ms · DNS 2.70 ms");
  assert.equal(result.edges[1].tcpMs, 8.19);
});

test("marks current failed TCP targets as failed rather than offline hosts", () => {
  const result = buildGuangdongProbeTopology(makeView("2026-12-08T02:21:03.000Z", "failed"), Date.parse("2026-12-08T02:22:00.000Z"));
  assert.ok(result.edges.every(edge => edge.status === "failed" && edge.label === "TCP 连接失败"));
  assert.ok(result.nodes.slice(1).every(node => node.statusLabel === "TCP 失败"));
});

test("marks samples older than fifteen minutes as stale", () => {
  const result = buildGuangdongProbeTopology(makeView("2026-12-08T02:00:00.000Z"), Date.parse("2026-12-08T02:22:00.000Z"));
  assert.ok(result.edges.every(edge => edge.status === "stale"));
  assert.equal(result.nodes[0].statusLabel, "数据过期");
});

test("renders unknown links when there is no sample", () => {
  const result = buildGuangdongProbeTopology(undefined, Date.parse("2026-12-08T02:22:00.000Z"));
  assert.equal(result.nodes.length, 4);
  assert.ok(result.edges.every(edge => edge.status === "unknown" && edge.label === "暂无样本"));
  assert.equal(result.sampleCount, 0);
});
