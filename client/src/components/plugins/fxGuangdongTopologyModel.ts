export type GuangdongProbeTargetData = {
  id: "gd-telecom" | "gd-unicom" | "gd-mobile";
  label: string;
  targetHost: string;
  targetIp: string | null;
  dnsMs: number | null;
  tcpConnectMs: number | null;
  status: "ok" | "failed";
  errorClass: string | null;
};

export type GuangdongProbeViewData = {
  available: boolean;
  reason: "not_configured" | "not_mounted" | "no_samples" | null;
  sourceLabel: string;
  carrierVerified: false;
  latest: {
    observedAt: string;
    source: {
      node: "MY-NAS";
      configuredNetworkLabel: string;
      observedSourceAsn: string | null;
      carrierVerified: false;
      vantage: "nas-outbound";
    };
    targets: GuangdongProbeTargetData[];
  } | null;
  history: Array<{
    observedAt: string;
    telecomMs: number | null;
    unicomMs: number | null;
    mobileMs: number | null;
  }>;
  sampleCount: number;
  invalidRecords: number;
  hours: number;
};

export type GuangdongTopologyStatus = "success" | "failed" | "stale" | "unknown";

export type GuangdongTopologyNode = {
  id: string;
  name: string;
  address: string;
  role: "probe-source" | "reference-target";
  status: "sampling" | "failed" | "stale" | "unknown";
  statusLabel: string;
  detail: string;
};

export type GuangdongTopologyEdge = {
  id: string;
  sourceId: "probe:my-nas";
  targetId: string;
  label: string;
  status: GuangdongTopologyStatus;
  tcpMs: number | null;
  dnsMs: number | null;
  observedAt: string | null;
};

const REFERENCE_TARGETS = [
  { id: "gd-telecom", name: "广东电信", host: "gd-ct-v4.ip.zstaticcdn.com" },
  { id: "gd-unicom", name: "广东联通", host: "gd-cu-v4.ip.zstaticcdn.com" },
  { id: "gd-mobile", name: "广东移动", host: "gd-cm-v4.ip.zstaticcdn.com" },
] as const;

const FRESH_FOR_MS = 15 * 60_000;

function latencyLabel(value: number | null): string {
  return value === null || !Number.isFinite(value) ? "—" : value.toFixed(2) + " ms";
}

/**
 * Builds a separate, explicitly directional overlay for MY-NAS outbound
 * measurements. Zstatic carrier names describe reference targets only;
 * they are never represented as probe sources or verified access networks.
 */
export function buildGuangdongProbeTopology(
  view: GuangdongProbeViewData | null | undefined,
  now = Date.now(),
) {
  const latest = view?.latest ?? null;
  const observedAt = latest ? Date.parse(latest.observedAt) : NaN;
  const hasTimestamp = Number.isFinite(observedAt);
  const fresh = !!latest && hasTimestamp && now - observedAt >= -60_000 && now - observedAt <= FRESH_FOR_MS;
  const sourceStatus: GuangdongTopologyNode["status"] = fresh ? "sampling" : latest ? "stale" : "unknown";
  const sourceNode: GuangdongTopologyNode = {
    id: "probe:my-nas",
    name: "MY-NAS",
    address: "家庭网络出口 · 实际出站探测",
    role: "probe-source",
    status: sourceStatus,
    statusLabel: fresh ? "近期采样" : latest ? "数据过期" : "暂无数据",
    detail: "联通网络声明 · 运营商归属未核验",
  };
  const targetsById = new Map((latest?.targets || []).map(target => [target.id, target]));
  const nodes: GuangdongTopologyNode[] = [sourceNode];
  const edges: GuangdongTopologyEdge[] = [];

  for (const reference of REFERENCE_TARGETS) {
    const target = targetsById.get(reference.id);
    const status: GuangdongTopologyStatus = !latest
      ? "unknown"
      : !fresh
        ? "stale"
        : target?.status === "ok" && target.tcpConnectMs !== null
          ? "success"
          : "failed";
    const address = target?.targetIp || reference.host;
    const statusLabel = status === "success" ? "TCP 成功"
      : status === "failed" ? "TCP 失败"
        : status === "stale" ? "数据过期" : "未探测";
    const tcpMs = target?.tcpConnectMs ?? null;
    const dnsMs = target?.dnsMs ?? null;
    const latency = latencyLabel(tcpMs);
    const dns = latencyLabel(dnsMs);
    const label = status === "success"
      ? "TCP " + latency + " · DNS " + dns
      : status === "failed"
        ? "TCP 连接失败"
        : status === "stale"
          ? (tcpMs === null ? "数据过期" : "历史 TCP " + latency)
          : "暂无样本";

    const nodeId = "reference:" + reference.id;
    nodes.push({
      id: nodeId,
      name: reference.name,
      address,
      role: "reference-target",
      status: status === "success" ? "sampling" : status === "failed" ? "failed" : status,
      statusLabel,
      detail: "Zstatic 参考目标 · TCP/80",
    });
    edges.push({
      id: "probe:my-nas->" + nodeId,
      sourceId: "probe:my-nas",
      targetId: nodeId,
      label,
      status,
      tcpMs,
      dnsMs,
      observedAt: latest?.observedAt ?? null,
    });
  }

  return {
    nodes,
    edges,
    sampleCount: view?.sampleCount ?? 0,
    latestObservedAt: latest?.observedAt ?? null,
    sourceLabel: "MY-NAS 出站 · 运营商归属未核验",
    carrierVerified: false as const,
    fresh,
  };
}
