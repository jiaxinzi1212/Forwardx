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
  trafficRuleId?: number;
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

export type NodeAlias = { name: string; addresses: string[]; hostName?: string };

export function mergeNodeAliases(defaults: NodeAlias[], custom: NodeAlias[]): NodeAlias[] {
  const mergedCustom = custom.map(item => {
    const matchingDefault = defaults.find(candidate => candidate.addresses.some(address => item.addresses.includes(address)));
    return {
      ...item,
      // A custom display label must not discard other built-in identities
      // (for example Phoenix's IP) that belong to the same managed VPS.
      addresses: Array.from(new Set([...(matchingDefault?.addresses || []), ...item.addresses])),
      hostName: item.hostName || matchingDefault?.hostName,
    };
  });
  const customAddresses = new Set(mergedCustom.flatMap(item => item.addresses));
  return [
    ...defaults.filter(item => !item.addresses.some(address => customAddresses.has(address))),
    ...mergedCustom,
  ];
}

// Each line describes an explicit user-supplied identity. Never infer identity
// merely from a matching name or latency, and never hard-code installation IPs.
export function parseNodeAliases(value: string): NodeAlias[] {
  const used = new Set<string>();
  const lines = value.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (lines.length > 100) throw new Error("最多配置 100 组节点别名");
  return lines.map((line, index) => {
    const [name, ...parts] = line.split("|").map(part => part.trim());
    const addresses = [...new Set(parts.map(normalizeAddress).filter(Boolean))];
    if (!name || name.length > 80 || !addresses.length || addresses.length > 20 ||
        addresses.some(address => address.length > 253 || /\s/.test(address))) {
      throw new Error("第 " + (index + 1) + " 行格式错误：名称 | 地址1 | 地址2");
    }
    for (const address of addresses) {
      if (used.has(address)) throw new Error("地址重复配置：" + address);
      used.add(address);
    }
    return { name, addresses };
  });
}

export type DirectionProbe = {
  serviceId: number;
  name: string;
  method: "tcping" | "ping";
  metric: ProbeMetric | null;
};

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

export function buildTopology(hosts: any[], rules: any[], groups: any[], services: any[], series: any[], now = Date.now(), rangeHours = 1, aliases: NodeAlias[] = []) {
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

  const resolveTarget = (rawTarget: unknown) => {
    const target = normalizeAddress(rawTarget);
    const alias = aliases.find(item => item.addresses.includes(target));
    const addresses = alias?.addresses || [target];
    const matches = hosts.filter(host => hostAddresses(host).some(address => addresses.includes(address)));
    // A built-in hostName mapping is an explicit identity declaration. Prefer
    // its unique exact host-name match; otherwise fall back to address matching.
    const namedMatches = alias?.hostName
      ? hosts.filter(host => text(host?.name).toLowerCase() === text(alias.hostName).toLowerCase())
      : [];
    // Do not collapse ambiguous aliases across distinct managed hosts.
    const exact = hosts.filter(host => hostAddresses(host).includes(target));
    const match = namedMatches.length === 1
      ? namedMatches[0]
      : namedMatches.length > 1
        ? undefined
        : matches.length === 1 ? matches[0] : exact.length === 1 ? exact[0] : undefined;
    if (match) return {
      id: "host:" + number(match.id),
      hostId: number(match.id),
      name: alias?.name || text(match.name),
      address: target,
    };
    const useAlias = alias && matches.length === 0 && namedMatches.length === 0;
    const address = useAlias ? alias.addresses[0] : target;
    return { id: "external:" + (address || "unknown"), hostId: null, name: useAlias ? alias.name : target || "未知目标", address };
  };

  const ensureTarget = (rawTarget: unknown): string => {
    const resolved = resolveTarget(rawTarget);
    if (resolved.hostId !== null) {
      const id = ensureHost(resolved.hostId);
      const node = nodes.get(id);
      if (node && resolved.name) node.name = resolved.name;
      return id;
    }
    if (!nodes.has(resolved.id)) nodes.set(resolved.id, {
      id: resolved.id, name: resolved.name, address: resolved.address || "目标地址未配置",
      kind: "external", online: null, role: "target",
    });
    return resolved.id;
  };

  const getProbeMetric = (service: any, hostId: number): ProbeMetric | null => {
    const rows = seriesByServiceHost.get(number(service.id) + ":" + hostId) || [];
    const latest = number(service.latest?.hostId) === hostId ? service.latest : undefined;
    const latestAt = latest?.recordedAt == null ? NaN : new Date(latest.recordedAt).getTime();
    const inWindow = Number.isFinite(latestAt) && latestAt >= now - rangeHours * 3600_000 && latestAt <= now + 30_000;
    return summarizeProbeRows(rows.length ? rows : inWindow ? [latest] : [], service.method === "ping" ? "ping" : "tcping", number(service.intervalSeconds) || 10, now, latest);
  };

  const serviceMatches = (service: any, hostId: number, targetId: string) => {
    if (service.isEnabled === false || (service.method !== "ping" && service.method !== "tcping")) return false;
    if (!normalizeAddress(service.targetIp) || resolveTarget(service.targetIp).id !== targetId) return false;
    if (service.hostScope === "specific" && (!Array.isArray(service.hostIds) || !service.hostIds.map(Number).includes(hostId))) return false;
    if (service.hostScope === "exclude" && Array.isArray(service.excludeHostIds) && service.excludeHostIds.map(Number).includes(hostId)) return false;
    return true;
  };

  for (const host of hosts) ensureHost(number(host.id));

  const edges: TopologyEdge[] = [];
  for (const rule of rules) {
    const hostId = number(rule.hostId);
    const targetIp = text(rule.targetIp);
    if (!hostId || !targetIp) continue;
    const finalTargetId = ensureTarget(targetIp);
    const group = groupById.get(number(rule.forwardGroupId));
    const groupMembers = Array.isArray(group?.members) ? group.members : [];
    const groupMode = text(group?.groupMode);
    const enabledMembers = groupMembers.filter((member: any) =>
      member?.memberType === "host" && member?.isEnabled !== false && number(member?.hostId) > 0
    );

    // ForwardX chain groups are rendered as real hops (entry -> relay(s) -> target),
    // while failover groups remain parallel source paths to the same target.
    const chainHostIds = groupMode === "chain"
      ? Array.from(new Set([hostId, ...enabledMembers.map((member: any) => number(member.hostId))].filter((id) => id > 0)))
      : [];
    const failoverMembers = groupMode === "failover" ? enabledMembers : [];
    const paths: Array<Array<{ hostId: number; priority: number | null; role: string }>> = [];

    if (chainHostIds.length > 1) {
      paths.push(chainHostIds.map((id, index) => {
        const member = enabledMembers.find((item: any) => number(item.hostId) === id);
        return {
          hostId: id,
          priority: member ? number(member.priority) : null,
          role: index === 0 ? "规则来源" : "链式中转",
        };
      }));
    } else if (failoverMembers.length) {
      for (const member of failoverMembers) {
        paths.push([{
          hostId: number(member.hostId),
          priority: number(member.priority),
          role: number(member.priority) === 0 ? "优先成员" : "备用成员",
        }]);
      }
    } else {
      paths.push([{ hostId, priority: null, role: "规则来源" }]);
    }

    for (const path of paths) {
      const hopTargets = path.map((item) => ensureHost(item.hostId));
      for (let hopIndex = 0; hopIndex < path.length; hopIndex += 1) {
        const source = path[hopIndex];
        const sourceId = hopTargets[hopIndex];
        const isFinalHop = hopIndex === path.length - 1;
        const targetId = isFinalHop ? finalTargetId : hopTargets[hopIndex + 1];
        const metrics: ProbeMetric[] = [];
        for (const service of services) {
          if (!serviceMatches(service, source.hostId, targetId)) continue;
          if (service.method === "tcping" && isFinalHop && number(service.targetPort) !== number(rule.targetPort)) continue;
          const metric = getProbeMetric(service, source.hostId);
          if (metric && !metrics.some((item) => item.method === metric?.method)) metrics.push(metric);
        }

        edges.push({
          id: "rule:" + number(rule.id) + ":host:" + source.hostId + ":hop:" + hopIndex,
          ruleId: number(rule.id),
          trafficRuleId: number(rule.forwardGroupRuleId) > 0 ? number(rule.forwardGroupRuleId) : number(rule.id),
          name: text(rule.name) || "规则 #" + number(rule.id),
          sourceId,
          targetId,
          sourcePort: isFinalHop && rule.sourcePort != null ? number(rule.sourcePort) : null,
          targetPort: isFinalHop && rule.targetPort != null ? number(rule.targetPort) : null,
          protocol: text(rule.protocol).toUpperCase() || "TCP",
          enabled: rule.isEnabled !== false && group?.isEnabled !== false,
          groupName: text(group?.name),
          groupMode,
          memberPriority: source.priority,
          memberRole: source.role,
          metrics,
        });
      }
    }
  }
  // Direction probes intentionally match source + target, not business port.
  // Keep rule-specific metrics separate; a representative TCP probe never
  // certifies other ports or UDP. Compute once per direction.
  const directionProbes = new Map<string, DirectionProbe[]>();
  for (const edge of edges) {
    const key = edge.sourceId + "→" + edge.targetId;
    if (!edge.enabled || directionProbes.has(key)) continue;
    const hostId = nodes.get(edge.sourceId)?.hostId;
    if (!hostId) continue;
    directionProbes.set(key, services.filter(service => serviceMatches(service, hostId, edge.targetId))
      .map(service => ({
        serviceId: number(service.id),
        name: text(service.name) || (service.method === "ping" ? "ICMP" : "TCPing"),
        method: service.method === "ping" ? "ping" as const : "tcping" as const,
        metric: getProbeMetric(service, hostId),
      })));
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
      const keys = new Set(targetEdges.filter(edge => edge.enabled).map(edge => edge.sourceId + "→" + edge.targetId));
      const recentMetrics = [...keys].flatMap(key => directionProbes.get(key) || []).map(probe => probe.metric)
        .filter((metric): metric is ProbeMetric => !!metric?.fresh && metric.recentCount > 0);
      node.online = recentMetrics.some(metric => metric.recentSuccesses > 0) ? true : null;
    }
  }
  return { nodes: Array.from(nodes.values()), edges, directionProbes };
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

export type LinkBundle = { id: string; sourceId: string; targetId: string; rules: TopologyEdge[]; probes: DirectionProbe[] };
export function groupEdges(edges: TopologyEdge[], probes: Map<string, DirectionProbe[]> = new Map()): LinkBundle[] {
  const groups = new Map<string, LinkBundle>();
  for (const edge of edges) {
    const id = edge.sourceId + "→" + edge.targetId;
    let bundle = groups.get(id);
    if (!bundle) {
      bundle = { id, sourceId: edge.sourceId, targetId: edge.targetId, rules: [], probes: probes.get(id) || [] };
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

function recentRate(metric: ProbeMetric | null | undefined): number | null {
  return metric?.fresh && metric.recentCount > 0 ? (metric.recentCount - metric.recentSuccesses) / metric.recentCount : null;
}

// If multiple services exist for one method, expose the worst recent
// failure rate rather than silently choosing a successful sample.
export function representativeProbe(bundle: LinkBundle, method: DirectionProbe["method"]): DirectionProbe | undefined {
  return bundle.probes.filter(probe => probe.method === method).sort((a, b) => {
    const ar = recentRate(a.metric), br = recentRate(b.metric);
    if (ar !== null && br === null) return -1;
    if (ar === null && br !== null) return 1;
    return (br ?? -1) - (ar ?? -1) || (b.metric?.recordedAt ?? 0) - (a.metric?.recordedAt ?? 0) || a.serviceId - b.serviceId;
  })[0];
}

export function directionTone(bundle: LinkBundle) {
  if (!bundle.rules.some(rule => rule.enabled)) return "disabled";
  const tcp = recentRate(representativeProbe(bundle, "tcping")?.metric);
  const ping = recentRate(representativeProbe(bundle, "ping")?.metric);
  if (tcp !== null && tcp >= 0.1) return "critical";
  if ((tcp !== null && tcp >= 0.01) || (ping !== null && ping >= 0.01)) return "warning";
  // ICMP success alone does not prove a TCP service is reachable.
  return tcp !== null ? "normal" : "unknown";
}

export function directionSummaryLabel(bundle: LinkBundle): string {
  if (!bundle.rules.some(rule => rule.enabled)) return "已停用";
  if (!bundle.probes.length) return "暂无探测";
  const display = (method: DirectionProbe["method"], label: string) => {
    const probe = representativeProbe(bundle, method);
    const metric = probe?.metric;
    return label + " " + (metric && metric.probeCount > 0
      ? (recentRate(metric) === null ? "历史 " : "") + formatMetric(metric)
      : probe ? "待采样" : "—");
  };
  return display("tcping", "TCP") + " · " + display("ping", "Ping");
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
  if (metric.latencyMs === null) return metric.probeCount > 0 ? (metric.probeSuccesses > 0 ? "无延迟值" : "探测失败") : "等待采样";
  return Math.round(metric.latencyMs) + " ms";
}

export function formatDate(value?: number | null) {
  if (!value) return "暂无";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "暂无" : date.toLocaleString();
}

export type RuleTrafficSample = {
  ruleId: number;
  hostId: number;
  bytesIn: number;
  bytesOut: number;
  recordedAt: Date | string | number;
};

export type TrafficRate = {
  inKbps: number;
  outKbps: number;
  totalKbps: number;
  recordedAt: number;
};

function trafficTimestamp(value: RuleTrafficSample["recordedAt"]) {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number") return value < 1_000_000_000_000 ? value * 1000 : value;
  return new Date(value).getTime();
}

// ForwardX Agent reports per-rule byte deltas about every 10 seconds.
// Convert the newest delta to a real rate using the spacing between reports;
// never animate from cumulative counters or fabricate a rate when samples stale.
export function buildTrafficRateMap(rows: RuleTrafficSample[], now = Date.now()): Map<string, TrafficRate> {
  const grouped = new Map<string, Array<{ at: number; bytesIn: number; bytesOut: number }>>();
  for (const row of rows) {
    const ruleId = number(row.ruleId);
    const hostId = number(row.hostId);
    const at = trafficTimestamp(row.recordedAt);
    if (ruleId <= 0 || hostId <= 0 || !Number.isFinite(at)) continue;
    const key = ruleId + ":" + hostId;
    const bucket = grouped.get(key) || [];
    bucket.push({
      at,
      bytesIn: Math.max(0, number(row.bytesIn)),
      bytesOut: Math.max(0, number(row.bytesOut)),
    });
    grouped.set(key, bucket);
  }

  const result = new Map<string, TrafficRate>();
  for (const [key, samples] of grouped) {
    const ordered = samples.sort((a, b) => a.at - b.at);
    if (ordered.length < 2) continue;
    const latest = ordered[ordered.length - 1];
    const previous = ordered[ordered.length - 2];
    const intervalSeconds = (latest.at - previous.at) / 1000;
    const ageMs = now - latest.at;
    if (intervalSeconds < 1 || intervalSeconds > 45 || ageMs < -30_000 || ageMs > 45_000) continue;
    const inKbps = latest.bytesIn * 8 / intervalSeconds / 1000;
    const outKbps = latest.bytesOut * 8 / intervalSeconds / 1000;
    result.set(key, {
      inKbps,
      outKbps,
      totalKbps: inKbps + outKbps,
      recordedAt: latest.at,
    });
  }
  return result;
}

export function summarizeBundleTraffic(
  bundle: LinkBundle,
  sourceHostId: number,
  rates: Map<string, TrafficRate>,
): TrafficRate {
  let inKbps = 0;
  let outKbps = 0;
  const seen = new Set<string>();
  for (const rule of bundle.rules) {
    const key = number(rule.trafficRuleId || rule.ruleId) + ":" + number(sourceHostId);
    if (seen.has(key)) continue;
    seen.add(key);
    const rate = rates.get(key);
    if (!rate) continue;
    inKbps += rate.inKbps;
    outKbps += rate.outKbps;
  }
  const recordedAt = Math.max(0, ...bundle.rules.map(rule =>
    rates.get(number(rule.trafficRuleId || rule.ruleId) + ":" + number(sourceHostId))?.recordedAt || 0
  ));
  return { inKbps, outKbps, totalKbps: inKbps + outKbps, recordedAt: recordedAt || 0 };
}

export function formatTrafficRate(kbps: number) {
  if (!Number.isFinite(kbps) || kbps < 0) return "—";
  if (kbps < 1) return kbps < 0.05 ? "0 Kbps" : kbps.toFixed(1) + " Kbps";
  if (kbps < 1000) return Math.round(kbps) + " Kbps";
  if (kbps < 1_000_000) return (kbps / 1000).toFixed(kbps >= 100_000 ? 0 : kbps >= 10_000 ? 1 : 2) + " Mbps";
  return (kbps / 1_000_000).toFixed(2) + " Gbps";
}

// Flow-particle thresholds and speed tiers are adapted from the MIT-licensed
// Netdata Topo Ping project; the surrounding data model remains ForwardX-native.
export function trafficFlowSpec(kbps: number): { dur: string; r: string; op: string } | null {
  if (!Number.isFinite(kbps) || kbps < 1) return null;
  if (kbps >= 50_000) return { dur: "0.8s", r: "3.9", op: "1" };
  if (kbps >= 10_000) return { dur: "1.2s", r: "3.5", op: "0.98" };
  if (kbps >= 2_000) return { dur: "1.8s", r: "3.1", op: "0.94" };
  if (kbps >= 300) return { dur: "2.5s", r: "2.7", op: "0.88" };
  if (kbps >= 20) return { dur: "3.4s", r: "2.3", op: "0.78" };
  return { dur: "4.5s", r: "2.0", op: "0.65" };
}

export function trafficFlowTier(kbps: number): "idle" | "light" | "med" | "heavy" {
  return kbps >= 5_000 ? "heavy" : kbps >= 300 ? "med" : kbps >= 1 ? "light" : "idle";
}

