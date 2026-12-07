export type ProbeMetric = {
  method: "tcping" | "ping" | "url";
  latencyMs: number | null;
  probeCount: number;
  probeSuccesses: number;
  failureRate: number;
  recordedAt: number | null;
  minLatencyMs: number | null;
  maxLatencyMs: number | null;
  fresh: boolean;
  recentCount: number;
  recentSuccesses: number;
  points: { at: number; latencyMs: number | null }[];
};

export type TopologyNode = {
  id: string;
  name: string;
  address: string;
  kind: "host" | "external";
  hostId?: number;
  online: boolean | null;
  role: "source" | "relay" | "target" | "unlinked";
};

export type TopologyEdge = {
  id: string;
  ruleId: number;
  name: string;
  sourceId: string;
  targetId: string;
  sourcePort: number | null;
  targetPort: number | null;
  protocol: string;
  enabled: boolean;
  groupName: string;
  groupMode: string;
  memberPriority: number | null;
  memberRole: string;
  metrics: ProbeMetric[];
};

export const WIDTH = 1440;
export const NODE_WIDTH = 252;
export const NODE_HEIGHT = 96;

function text(value: unknown) {
  return String(value ?? "").trim();
}

export function number(value: unknown) {
  const result = Number(value);
  return Number.isFinite(result) ? result : 0;
}

function normalizeAddress(value: unknown) {
  return text(value).toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/\.$/, "");
}

function hostAddresses(host: any): string[] {
  const values = [
    host?.ip, host?.ipv4, host?.ipv6, host?.publicIp, host?.publicIPv4, host?.address,
    host?.entryIp, host?.tunnelEntryIp, host?.hostname, host?.host, host?.connectHost, host?.ddnsDomain,
    host?.mainIp, host?.mainIP, host?.ipAddress, host?.domain,
  ];
  if (Array.isArray(host?.addresses)) values.push(...host.addresses);
  if (Array.isArray(host?.ips)) values.push(...host.ips);
  return Array.from(new Set(values.map(normalizeAddress).filter(Boolean)));
}

function canonicalTarget(value: unknown) {
  const address = normalizeAddress(value);
  if (address === "fhc.2635144.xyz" || address === "198.134.25.8") return "external:phoenix";
  if (address === "sg.2635144.xyz" || address === "82.109.96.25") return "host:11";
  return address;
}

export function hostOnline(host: any): boolean | null {
  if (host?.isOnline === true || host?.online === true || text(host?.status).toLowerCase() === "online") return true;
  if (host?.isOnline === false || host?.online === false || text(host?.status).toLowerCase() === "offline") return false;
  return null;
}

export function summarizeProbeRows(rows: any[], method: ProbeMetric["method"], intervalSeconds = 10, now = Date.now(), latestSample?: any): ProbeMetric | null {
  const ordered = rows.filter(row => Number.isFinite(new Date(row.recordedAt).getTime()))
    .sort((a, b) => new Date(a.recordedAt).getTime() - new Date(b.recordedAt).getTime());
  if (!ordered.length) return null;
  const bucketAt = new Date(ordered[ordered.length - 1].recordedAt).getTime();
  const actualAt = latestSample?.recordedAt == null ? NaN : new Date(latestSample.recordedAt).getTime();
  const latestAt = Number.isFinite(actualAt) ? Math.max(actualAt, bucketAt) : bucketAt;
  const count = (items: any[]) => items.reduce((sum, row) => sum + Math.max(0, number(row.probeCount)), 0);
  const successes = (items: any[]) => items.reduce((sum, row) => sum + Math.min(Math.max(0, number(row.probeCount)), Math.max(0, number(row.probeSuccesses))), 0);
  const probeCount = count(ordered);
  const probeSuccesses = successes(ordered);
  const recent = ordered.filter(row => new Date(row.recordedAt).getTime() >= now - Math.max(180_000, intervalSeconds * 3000));
  const valid = ordered.filter(row => number(row.probeSuccesses) > 0 && row.latencyMs != null && Number.isFinite(Number(row.latencyMs)));
  const weight = successes(valid);
  const sum = valid.reduce((total, row) => total + Math.min(Math.max(0, number(row.probeCount)), Math.max(0, number(row.probeSuccesses))) * number(row.latencyMs), 0);
  return {
    method, latencyMs: weight > 0 ? Math.round(sum / weight) : null,
    probeCount, probeSuccesses, failureRate: probeCount > 0 ? (probeCount - probeSuccesses) / probeCount : 0,
    recordedAt: latestAt,
    minLatencyMs: valid.length ? Math.min(...valid.map(row => number(row.minLatencyMs ?? row.latencyMs))) : null,
    maxLatencyMs: valid.length ? Math.max(...valid.map(row => number(row.maxLatencyMs ?? row.latencyMs))) : null,
    fresh: now - latestAt >= -30_000 && now - latestAt <= Math.max(180_000, intervalSeconds * 3000),
    recentCount: count(recent), recentSuccesses: successes(recent),
    points: ordered.map(row => ({ at: new Date(row.recordedAt).getTime(), latencyMs: number(row.probeSuccesses) > 0 && row.latencyMs != null ? number(row.latencyMs) : null })),
  };
}

export function buildTopology(hosts: any[], rules: any[], groups: any[], services: any[], series: any[], now = Date.now(), rangeHours = 1) {
  const nodes = new Map<string, TopologyNode>();
  const groupById = new Map(groups.map((group) => [number(group.id), group]));
  const seriesByServiceHost = new Map<string, any[]>();
  for (const row of series) {
    const key = number(row.serviceId) + ":" + number(row.hostId);
    const bucket = seriesByServiceHost.get(key) || [];
    bucket.push(row);
    seriesByServiceHost.set(key, bucket);
  }

  const ensureHost = (hostId: number): string => {
    const id = "host:" + hostId;
    if (nodes.has(id)) return id;
    const host = hosts.find((item) => number(item.id) === hostId);
    nodes.set(id, {
      id,
      name: text(host?.name) || "主机 #" + hostId,
      address: hostAddresses(host)[0] || "ForwardX 主机 ID " + hostId,
      kind: "host",
      hostId,
      online: host ? hostOnline(host) : null,
      role: "unlinked",
    });
    return id;
  };

  const ensureTarget = (rawTarget: unknown): string => {
    const target = normalizeAddress(rawTarget);
    const canonical = canonicalTarget(target);
    if (canonical === "external:phoenix") {
      if (!nodes.has(canonical)) nodes.set(canonical, {
        id: canonical, name: "凤凰城", address: "fhc.2635144.xyz", kind: "external", online: null, role: "target",
      });
      return canonical;
    }
    if (canonical === "host:11") {
      const host = hosts.find((item) => number(item.id) === 11);
      if (host) return ensureHost(11);
      if (!nodes.has(canonical)) nodes.set(canonical, {
        id: canonical, name: "新加坡 Data", address: "sg.2635144.xyz", kind: "external", online: null, role: "target",
      });
      return canonical;
    }
    const matchingHost = hosts.find((host) => hostAddresses(host).includes(target));
    if (matchingHost) return ensureHost(number(matchingHost.id));
    const id = "external:" + (target || "unknown");
    if (!nodes.has(id)) nodes.set(id, {
      id, name: target || "未知目标", address: target || "目标地址未配置", kind: "external", online: null, role: "target",
    });
    return id;
  };

  for (const host of hosts) ensureHost(number(host.id));

  const edges: TopologyEdge[] = [];
  for (const rule of rules) {
    const hostId = number(rule.hostId);
    const targetIp = text(rule.targetIp);
    if (!hostId || !targetIp) continue;
    const targetId = ensureTarget(targetIp);
    const group = groupById.get(number(rule.forwardGroupId));
    const groupMembers = Array.isArray(group?.members) ? group.members : [];
    const failoverMembers = text(group?.groupMode) === "failover"
      ? groupMembers.filter((member: any) => member?.memberType === "host" && member?.isEnabled !== false && number(member?.hostId) > 0)
      : [];
    const sources = failoverMembers.length
      ? failoverMembers.map((member: any) => ({ hostId: number(member.hostId), priority: number(member.priority), role: number(member.priority) === 0 ? "优先成员" : "备用成员" }))
      : [{ hostId, priority: null, role: "规则来源" }];

    for (const source of sources) {
      const sourceId = ensureHost(source.hostId);
      const metrics: ProbeMetric[] = [];
      for (const service of services) {
        if (service.isEnabled === false) continue;
        const serviceTarget = normalizeAddress(service.targetIp);
        if (canonicalTarget(serviceTarget) !== canonicalTarget(targetIp)) continue;
        if (service.hostScope === "specific" && Array.isArray(service.hostIds) && !service.hostIds.map(Number).includes(source.hostId)) continue;
        if (service.hostScope === "exclude" && Array.isArray(service.excludeHostIds) && service.excludeHostIds.map(Number).includes(source.hostId)) continue;
        if (service.method === "tcping" && number(service.targetPort) !== number(rule.targetPort)) continue;
        if (service.method !== "ping" && service.method !== "tcping") continue;
        const rows = seriesByServiceHost.get(number(service.id) + ":" + source.hostId) || [];
        const latest = number(service.latest?.hostId) === source.hostId ? service.latest : undefined;
        const latestAt = latest?.recordedAt == null ? NaN : new Date(latest.recordedAt).getTime();
        const inWindow = Number.isFinite(latestAt) && latestAt >= now - rangeHours * 3600_000 && latestAt <= now + 30_000;
        const metric = summarizeProbeRows(rows.length ? rows : inWindow ? [latest] : [], service.method === "ping" ? "ping" : "tcping", number(service.intervalSeconds) || 10, now, latest);
        if (metric && !metrics.some((item) => item.method === metric?.method)) metrics.push(metric);
      }

      edges.push({
        id: "rule:" + number(rule.id) + ":host:" + source.hostId,
        ruleId: number(rule.id),
        name: text(rule.name) || "规则 #" + number(rule.id),
        sourceId,
        targetId,
        sourcePort: rule.sourcePort == null ? null : number(rule.sourcePort),
        targetPort: rule.targetPort == null ? null : number(rule.targetPort),
        protocol: text(rule.protocol).toUpperCase() || "TCP",
        enabled: rule.isEnabled !== false && group?.isEnabled !== false,
        groupName: text(group?.name),
        groupMode: text(group?.groupMode),
        memberPriority: source.priority,
        memberRole: source.role,
        metrics,
      });
    }
  }
  const inCount = new Map<string, number>();
  const outCount = new Map<string, number>();
  for (const edge of edges) {
    outCount.set(edge.sourceId, (outCount.get(edge.sourceId) || 0) + 1);
    inCount.set(edge.targetId, (inCount.get(edge.targetId) || 0) + 1);
  }
  for (const node of nodes.values()) {
    const incoming = inCount.get(node.id) || 0;
    const outgoing = outCount.get(node.id) || 0;
    node.role = incoming > 0 && outgoing > 0 ? "relay"
      : outgoing > 0 ? "source"
      : incoming > 0 ? "target"
      : "unlinked";
    if (node.kind === "external" && incoming > 0) {
      const targetEdges = edges.filter((edge) => edge.targetId === node.id);
      const recentMetrics = targetEdges.filter(edge => edge.enabled).flatMap(edge => edge.metrics).filter(metric => metric.fresh && metric.recentCount > 0);
      node.online = recentMetrics.some(metric => metric.recentSuccesses > 0) ? true : null;
    }
  }
  return { nodes: Array.from(nodes.values()), edges };
}

export function autoLayout(nodes: TopologyNode[], edges: TopologyEdge[]) {
  const incoming = new Set(edges.map(edge => edge.targetId));
  const outgoing = new Set(edges.map(edge => edge.sourceId));
  const sources = nodes.filter(node => outgoing.has(node.id) && !incoming.has(node.id));
  const relays = nodes.filter(node => outgoing.has(node.id) && incoming.has(node.id));
  const targets = nodes.filter(node => incoming.has(node.id) && !outgoing.has(node.id));
  const unlinked = nodes.filter(node => !incoming.has(node.id) && !outgoing.has(node.id));
  const positions: Record<string, { x: number; y: number }> = {};
  const step = 138;
  const top = 72;
  const rows = Math.max(1, sources.length, relays.length, targets.length);
  const mainHeight = Math.max(400, rows * step);
  const placeColumn = (items: TopologyNode[], x: number) => {
    const used = Math.max(0, items.length - 1) * step + NODE_HEIGHT;
    const start = top + Math.max(0, (mainHeight - used) / 2);
    items.forEach((node, index) => { positions[node.id] = { x, y: start + index * step }; });
  };
  placeColumn(sources, 48);
  placeColumn(relays, 594);
  placeColumn(targets, 1140);
  const unlinkedY = top + mainHeight + 26;
  const perRow = 5;
  unlinked.forEach((node, index) => {
    positions[node.id] = { x: 48 + index % perRow * 280, y: unlinkedY + 34 + Math.floor(index / perRow) * 120 };
  });
  const height = unlinked.length ? unlinkedY + 34 + Math.ceil(unlinked.length / perRow) * 120 : top + mainHeight + 24;
  return { positions, height, unlinkedY, unlinkedCount: unlinked.length, hasRelays: relays.length > 0 };
}

export type LinkBundle = { id: string; sourceId: string; targetId: string; rules: TopologyEdge[] };
export function groupEdges(edges: TopologyEdge[]): LinkBundle[] {
  const groups = new Map<string, LinkBundle>();
  for (const edge of edges) {
    const id = edge.sourceId + "→" + edge.targetId;
    let bundle = groups.get(id);
    if (!bundle) {
      bundle = { id, sourceId: edge.sourceId, targetId: edge.targetId, rules: [] };
      groups.set(id, bundle);
    }
    bundle.rules.push(edge);
  }
  return [...groups.values()];
}

export function edgeTone(edge: TopologyEdge) {
  if (!edge.enabled) return "disabled";
  // ICMP only proves IP reachability, not TCP/UDP forwarding. Latency alone
  // must not mark a long-distance intercontinental link as broken.
  if (edge.protocol === "UDP") return "unknown";
  const metric = edge.metrics.find(item => item.method === "tcping");
  if (!metric?.fresh || metric.recentCount <= 0) return "unknown";
  const rate = (metric.recentCount - metric.recentSuccesses) / metric.recentCount;
  if (rate >= 0.1) return "critical";
  if (rate >= 0.01) return "warning";
  return "normal";
}

export function bundleTone(bundle: LinkBundle) {
  const tones = bundle.rules.map(edgeTone).filter(tone => tone !== "disabled");
  if (!tones.length) return "disabled";
  if (tones.includes("critical")) return "critical";
  if (tones.includes("warning")) return "warning";
  if (tones.includes("unknown")) return "unknown";
  return "normal";
}

export function preferredRule(bundle: LinkBundle): TopologyEdge {
  return bundle.rules.find(rule => rule.enabled && ["critical", "warning"].includes(edgeTone(rule)))
    || bundle.rules.find(rule => rule.enabled && rule.metrics.some(metric => metric.method === "tcping" && metric.fresh))
    || bundle.rules.find(rule => rule.metrics.some(metric => metric.method === "tcping"))
    || bundle.rules.find(rule => rule.metrics.length > 0) || bundle.rules[0];
}

export function bundleSummaryLabel(bundle: LinkBundle): string {
  const active = bundle.rules.filter(rule => rule.enabled);
  if (active.length === 0) return bundle.rules.length + " 规则 · 已停用";
  const tcp = active.map(rule => rule.metrics.find(metric => metric.method === "tcping" && metric.probeCount > 0)).filter(Boolean) as ProbeMetric[];
  const tcpFresh = tcp.filter(metric => metric.fresh && metric.recentCount > 0).length;
  if (bundle.rules.length === 1) {
    const metric = tcp[0] || active[0].metrics.find(item => item.method === "ping" && item.probeCount > 0);
    if (!metric) return "暂无探测";
    const method = metric.method === "ping" ? "ICMP" : "TCP";
    return (metric.fresh && metric.recentCount > 0 ? "" : "历史 ") + method + " " + formatMetric(metric);
  }
  if (tcpFresh > 0) return bundle.rules.length + " 规则 · TCP 近期探测 " + tcpFresh + "/" + active.length;
  if (tcp.length > 0) return bundle.rules.length + " 规则 · 历史 TCP 数据 " + tcp.length + "/" + active.length;
  const icmp = active.filter(rule => rule.metrics.some(metric => metric.method === "ping" && metric.probeCount > 0));
  const icmpFresh = icmp.filter(rule => {
    const metric = rule.metrics.find(item => item.method === "ping" && item.probeCount > 0);
    return !!metric?.fresh && metric.recentCount > 0;
  }).length;
  if (icmpFresh > 0) return bundle.rules.length + " 规则 · ICMP 近期探测 " + icmpFresh + "/" + active.length;
  if (icmp.length > 0) return bundle.rules.length + " 规则 · 历史 ICMP 数据 " + icmp.length + "/" + active.length;
  return bundle.rules.length + " 规则 · 暂无探测";
}

export function toneColor(tone: string) {
  if (tone === "critical") return "#ef4444";
  if (tone === "warning") return "#f59e0b";
  if (tone === "normal") return "#10b981";
  if (tone === "disabled") return "#64748b";
  return "#94a3b8";
}

export function formatMetric(metric?: ProbeMetric) {
  if (!metric) return "暂无探测";
  if (metric.latencyMs === null) return metric.probeCount > 0 ? "探测失败" : "等待采样";
  return Math.round(metric.latencyMs) + " ms";
}

export function formatDate(value?: number | null) {
  if (!value) return "暂无";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "暂无" : date.toLocaleString();
}

