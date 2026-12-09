import type { Express, Request, Response, NextFunction } from "express";
import { createContext } from "./_core/context";
import * as db from "./db";
import { hostsRouter } from "./routers/hosts";
import { buildTopology, hostOnline, type NodeAlias } from "../shared/fxNetworkMonitorModel";
import { address, exclusiveTopologyService, linkHealth, nativeRuleMeasurements, runtimeRuleProbes, seconds, serviceApplies, serviceFingerprint, serviceMeasurement, ruleTraffic, validProbeObservation } from "./fxMonitorNativeModel";
import { readFxMonitorRows } from "./repositories/fxMonitorRepository";
import { hostNetworkSpeed } from "../shared/hostNetworkSpeed";
import { manageFxProbe, disableFxProbe, batchFxProbes, FxProbeError } from "./fxMonitorProbeManagement";
import { trafficBinding, trafficSources } from "./fxMonitorTrafficBindings";

const LAYOUT_SETTING_KEY = "fxNetworkMonitorOriginalLayoutV1";
const TOPO_PROBE_PREFIX = "[FX拓扑] ";
const META_CACHE_MS = 5_000;
const SERIES_CACHE_MS = 5_000;
const DEFAULT_NODE_ALIASES: NodeAlias[] = [
  {
    name: "新加坡 Data",
    hostName: "新加坡-data",
    addresses: ["sg.2635144.xyz", "82.109.96.25"],
  },
  {
    name: "美国·凤凰城",
    hostName: "美国-凤凰城",
    addresses: ["fhc.2635144.xyz"],
  },
];

type ProbeSnapshot = {
  generatedAt: number;
  hosts: any[];
  rules: any[];
  groups: any[];
  services: any[];
  series: any[];
  model: any;
  nodes: any[];
  edges: any[];
  agents: any[];
  probes: any[];
  modelNodeById: Map<string, any>;
  publicNodeById: Map<string, any>;
  nodeIdByModelId: Map<string, string>;
  hostById: Map<number, any>;
  hostNameById: Map<number, string>;
  ruleIds: number[];
  runtimeRules: any[];
  nativeProbes: any[];
  ruleTraffic: any[];
  hostTraffic: any[];
};

let snapshotCache: { expiresAt: number; value: Promise<ProbeSnapshot> } | null = null;
const seriesCache = new Map<number, { expiresAt: number; value: Promise<any[]> }>();

function text(value: unknown, max = 160) {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, max);
}

function number(value: unknown, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function normalizeAddress(value: unknown) {
  return text(value, 255).toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
}

function safeId(value: unknown) {
  const raw = text(value, 160);
  const cleaned = raw.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return (cleaned || "node").slice(0, 64);
}

function hashId(value: string) {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function modelNodeId(value: unknown) {
  const raw = text(value, 160);
  if (raw.startsWith("host:")) return safeId("host-" + raw.slice(5));
  if (raw.startsWith("external:")) return safeId("target-" + hashId(raw.slice(9)));
  return safeId(raw);
}

function flagFromHost(host: any, name: string) {
  const code = text(host?.geoCountryCodeOverride || host?.geoCountryCode, 2).toUpperCase();
  if (/^[A-Z]{2}$/.test(code)) return code;
  const lower = name.toLowerCase();
  if (lower.includes("新加坡") || lower.includes("singapore") || lower.includes("sg.")) return "SG";
  if (lower.includes("香港") || lower.includes("hong kong")) return "HK";
  if (lower.includes("美国") || lower.includes("phoenix") || lower.includes("us-")) return "US";
  if (lower.includes("日本") || lower.includes("japan")) return "JP";
  if (lower.includes("英国") || lower.includes("uk-")) return "GB";
  if (lower.includes("德国")) return "DE";
  return "OTHER";
}

function roleFromModel(role: unknown) {
  if (role === "source") return "entry";
  if (role === "relay") return "relay";
  if (role === "target") return "exit";
  return "exit";
}

function unixSeconds(value: unknown) {
  if (value instanceof Date) return Math.floor(value.getTime() / 1000);
  if (typeof value === "string" && value.trim() && !Number.isFinite(Number(value))) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : 0;
  }
  const n = Number(value || 0);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n > 10_000_000_000 ? Math.floor(n / 1000) : Math.floor(n);
}

function maskAddress(value: unknown) {
  const raw = text(value, 255);
  if (!raw) return "";
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(raw)) return raw.replace(/\.\d{1,3}$/, ".*");
  if (raw.includes(":")) return raw.split(":").slice(0, 3).join(":") + "::/48";
  if (raw.length > 32) return raw.slice(0, 14) + "…";
  return raw;
}

function hostAddressCandidates(host: any) {
  return [
    host?.ip, host?.ipv4, host?.ipv6, host?.entryIp,
    host?.tunnelEntryIp, host?.ddnsDomain, host?.hostname,
  ].map(normalizeAddress).filter(Boolean);
}

function serviceAppliesToHost(service: any, hostId: number) {
  if (!service || service.isEnabled === false) return false;
  const scope = text(service.hostScope);
  const hostIds = Array.isArray(service.hostIds) ? service.hostIds.map((id: unknown) => number(id)) : [];
  const excludeIds = Array.isArray(service.excludeHostIds) ? service.excludeHostIds.map((id: unknown) => number(id)) : [];
  if (scope === "specific") return hostIds.includes(hostId);
  if (scope === "exclude") return !excludeIds.includes(hostId);
  return true;
}

function serviceKey(serviceId: number, hostId: number) {
  return `fx-svc-${serviceId}-h${hostId}`;
}

function buildServiceTargetNode(service: any, snapshotNodes: any[], hostById: Map<number, any>) {
  const target = normalizeAddress(service?.targetIp);
  const alias = DEFAULT_NODE_ALIASES.find(item => item.addresses.map(normalizeAddress).includes(target));
  const modelNode = snapshotNodes.find((node) => {
    if (normalizeAddress(node.address) === target) return true;
    if (alias && normalizeAddress(node.name) === normalizeAddress(alias.name)) return true;
    const host = number(node.hostId) > 0 ? hostById.get(number(node.hostId)) : null;
    return hostAddressCandidates(host).includes(target);
  });
  if (modelNode) return modelNode;
  return {
    id: `external:${target || "unknown"}`,
    name: text(service?.targetIp) || "未知目标",
    address: text(service?.targetIp),
    role: "target",
    kind: "external",
    hostId: null,
  };
}

function mergeSavedLayout(nodes: any[], settings: any, saved: any) {
  const savedNodes = new Map<string, any>();
  if (Array.isArray(saved?.nodes)) {
    for (const item of saved.nodes) {
      const id = text(item?.id, 64);
      if (id) savedNodes.set(id, item);
    }
  }
  const mergedNativeNodes = nodes.map((node) => {
    const previous = savedNodes.get(node.id);
    if (!previous) return node;
    const merged = { ...node };
    if (typeof previous.x === "number" && Number.isFinite(previous.x)) merged.x = previous.x;
    if (typeof previous.y === "number" && Number.isFinite(previous.y)) merged.y = previous.y;
    if (typeof previous.name === "string" && previous.name.trim()) merged.name = text(previous.name, 64);
    if (typeof previous.flag === "string" && previous.flag.trim()) merged.flag = text(previous.flag, 8);
    if (["user", "entry", "relay", "exit"].includes(previous.role)) merged.role = previous.role;
    if (typeof previous.subtitle === "string") merged.subtitle = text(previous.subtitle, 96);
    return merged;
  });
  // Layout nodes are display metadata, not registered ForwardX hosts.
  // Retain user-created nodes and the saved ordering; append newly discovered
  // native nodes without moving previously arranged nodes.
  const byId = new Map<string, any>(mergedNativeNodes.map(node => [node.id, node]));
  const mergedNodes: any[] = [];
  const seen = new Set<string>();
  for (const [id, previous] of savedNodes) {
    let node = byId.get(id);
    if (!node && /^n-[a-z0-9-]+$/i.test(id)) {
      node = { id, name: text(previous.name || id, 48),
        role: ["user", "entry", "relay", "exit"].includes(previous.role) ? previous.role : "user",
        flag: text(previous.flag || "OTHER", 8), subtitle: text(previous.subtitle, 80),
        trafficHost: "__none__" };
      if (typeof previous.x === "number" && Number.isFinite(previous.x)) node.x = previous.x;
      if (typeof previous.y === "number" && Number.isFinite(previous.y)) node.y = previous.y;
    }
    if (node && !seen.has(id)) { mergedNodes.push(node); seen.add(id); }
  }
  for (const node of mergedNativeNodes) {
    if (!seen.has(node.id)) mergedNodes.push(node);
  }
  const roles: Record<string, number> = { user: 0, entry: 1, relay: 2, exit: 3 };
  mergedNodes.sort((a, b) => (roles[a.role] ?? 3) - (roles[b.role] ?? 3));
  return {
    version: 2,
    nodes: mergedNodes,
    edges: nodes.length ? settings.__generatedEdges : [],
    settings: { autoDiscover: true, ...(saved?.settings && typeof saved.settings === "object" ? saved.settings : {}), ...settings },
  };
}

async function loadSnapshot(): Promise<ProbeSnapshot> {
  const now = Date.now();
  if (snapshotCache && snapshotCache.expiresAt > now) return snapshotCache.value;

  const value = (async () => {
    const [hosts, rules, groups, services, runtimeRules] = await Promise.all([
      db.getHostOptions(),
      db.getForwardRules(),
      db.getForwardGroupOptions(),
      db.getHostProbeServices(),
      db.getForwardRulesForAgent(),
    ]);
    const nowSeconds = Math.floor(Date.now() / 1000);
    const nativeEndpoints = runtimeRuleProbes(runtimeRules);
    const nativeRules = nativeEndpoints.flatMap(p => p.rules);
    const servicePairs=services.flatMap((s:any)=>hosts.filter((h:any)=>serviceApplies(s,number(h.id)))
      .map((h:any)=>({id:s.id,hostId:h.id,updatedAt:s.createdAt})));
    const [ruleRows, trafficRows, hostMetrics, serviceRows] = await Promise.all([
      readFxMonitorRows("tcping_stats", nativeRules.map(r => ({ ...r, updatedAt: new Date(r.since * 1000) })), nowSeconds - 1800),
      readFxMonitorRows("traffic_stats", runtimeRules, nowSeconds - 1800, 3),
      db.getLatestHostMetricRows(hosts.map((h: any) => Number(h.id))),
      readFxMonitorRows("host_probe_service_stats", servicePairs, nowSeconds - 1800),
    ]);
    const nativeProbes = nativeRuleMeasurements(nativeEndpoints, ruleRows, nowSeconds);
    const serviceIds = services.map((service: any) => number(service.id)).filter((id: number) => id > 0);
    const series = serviceIds.length
      ? await db.getHostProbeServiceSeries({ serviceIds, hours: 1, limit: 20_000 })
      : [];
    // Concrete children are authoritative. Passing template group expansion
    // here would duplicate failover members and discard child endpoint changes.
    const renderingRules = runtimeRules.filter((r: any) => !r.isForwardGroupTemplate && !r.pendingDelete);
    const model = buildTopology(
      hosts,
      renderingRules,
      [],
      services,
      series,
      Date.now(),
      1,
      DEFAULT_NODE_ALIASES,
    );
    const modelNodeById = new Map<string, any>(model.nodes.map((node: any) => [node.id, node]));
    const nodeIdByModelId = new Map<string, string>();
    for (const node of model.nodes) nodeIdByModelId.set(node.id, modelNodeId(node.id));
    const hostById = new Map<number, any>(hosts.map((host: any) => [number(host.id), host]));
    const hostNameById = new Map<number, string>();

    const nodes = model.nodes.map((node: any) => {
      const host = number(node.hostId) > 0 ? hostById.get(number(node.hostId)) : null;
      const id = nodeIdByModelId.get(node.id) || safeId(node.id);
      const name = text(node.name || host?.name || node.address || id, 64);
      if (host) hostNameById.set(number(host.id), name);
      return {
        id,
        name,
        flag: flagFromHost(host, name),
        role: /^(?:马来[-·\s]*)?EVOXT$/i.test(name) ? "entry" : roleFromModel(node.role),
        subtitle: text(node.address || (host ? host.ip : ""), 96),
        trafficHost: host ? name : "__none__",
        address: text(node.address || host?.ip || "", 255),
        hostId: host ? number(host.id) : null,
        online: host ? hostOnline(host) : null,
        lastSeen: host ? unixSeconds(host.lastHeartbeat) : 0,
        kind: node.kind,
      };
    });
    const publicNodeById = new Map<string, any>(nodes.map((node: any) => [node.id, node]));
    const serviceForEdge = (edge: any) => {
      const sourceModel = modelNodeById.get(edge.sourceId);
      const targetModel = modelNodeById.get(edge.targetId);
      const sourceHostId = number(sourceModel?.hostId);
      if (!sourceHostId || !targetModel) return null;
      const targetHost = number(targetModel.hostId) > 0 ? hostById.get(number(targetModel.hostId)) : null;
      const targetCandidates = new Set([
        normalizeAddress(targetModel.address),
        ...hostAddressCandidates(targetHost),
      ].filter(Boolean));
      const candidates = services.filter((service: any) => {
        if (!serviceAppliesToHost(service, sourceHostId)) return false;
        if (!targetCandidates.has(normalizeAddress(service.targetIp))) return false;
        if (service.method === "tcping" && (number(service.targetPort) !== number(edge.targetPort)
          || normalizeAddress(service.targetIp) !== normalizeAddress(renderingRules.find((r: any) => number(r.id) === number(edge.ruleId))?.targetIp))) return false;
        return service.method === "tcping" || service.method === "ping";
      });
      return candidates.find((service: any) => service.method === "tcping")
        || candidates.find((service: any) => service.method === "ping")
        || null;
    };

    const edges = model.edges.map((edge: any) => {
      const sourceId = nodeIdByModelId.get(edge.sourceId) || safeId(edge.sourceId);
      const targetId = nodeIdByModelId.get(edge.targetId) || safeId(edge.targetId);
      const sourceNode = publicNodeById.get(sourceId);
      const targetNode = publicNodeById.get(targetId);
      const selectedService = serviceForEdge(edge);
      const sourceHostId = number(sourceNode?.hostId);
      const concrete = renderingRules.find((r: any) => number(r.id) === number(edge.ruleId));
      const children = runtimeRules.filter((r: any) => number(r.hostId) === sourceHostId
        && number(r.id) === number(edge.ruleId) && text(r.protocol) === text(concrete?.protocol)
        && number(r.targetPort) === number(edge.targetPort) && address(r.targetIp) === address(concrete?.targetIp));
      const native = nativeProbes.find(p => p.rules.some((r: any) => children.some((c: any) => number(c.id) === r.id)));
      const trafficKeys = children.map((r: any) => `rule_${number(r.id)}@host-${sourceHostId}`);
      return {
        id: safeId(`rule:${number(concrete?.forwardGroupRuleId || edge.ruleId)}:host:${sourceHostId}:hop:0`),
        from: sourceId,
        to: targetId,
        ...(native ? { probeKey: native.key } : selectedService && sourceHostId ? { probeKey: serviceKey(number(selectedService.id), sourceHostId) } : {}),
        businessRules: children.map((r: any) => ({ id: number(r.id), sourcePort: number(r.sourcePort), targetIp: text(r.targetIp), targetPort: number(r.targetPort), protocol: text(r.protocol) })),
        trafficKeys,
        ipMask: maskAddress(targetNode?.address),
        trafficHost: text(sourceNode?.name),
        trafficKey: trafficKeys.length === 1 ? trafficKeys[0] : undefined,
        warnMs: undefined,
        badMs: undefined,
      };
    });

    const agents = hosts.map((host: any) => {
      const node = nodes.find((item: any) => item.hostId === number(host.id));
      const name = text(node?.name || host.name || `Host ${host.id}`, 64);
      return {
        id: node?.id || safeId(`host-${host.id}`),
        name,
        type: "agent",
        flag: node?.flag || flagFromHost(host, name),
        role: node?.role || "entry",
        online: hostOnline(host),
        lastSeen: unixSeconds(host.lastHeartbeat),
        hostId: number(host.id),
        address: text(node?.address || host.ip, 253),
        readOnly: true,
      };
    });

    const probes: any[] = [];
    for (const service of services) {
      if (service.isEnabled === false || (service.method !== "tcping" && service.method !== "ping")) continue;
      for (const host of hosts) {
        const hostId = number(host.id);
        if (!hostId || !serviceAppliesToHost(service, hostId)) continue;
        const sourceNode = nodes.find((node: any) => node.hostId === hostId);
        if (!sourceNode) continue;
        const targetNode = buildServiceTargetNode(service, model.nodes, hostById);
        probes.push({
          key: serviceKey(number(service.id), hostId),
          agent: sourceNode.id,
          name: text(targetNode.name || service.targetIp, 64),
          flag: flagFromHost(number(targetNode.hostId) > 0 ? hostById.get(number(targetNode.hostId)) : null, text(targetNode.name)),
          role: roleFromModel(targetNode.role),
          host: text(service.targetIp, 255),
          ipMask: maskAddress(service.targetIp),
          port: number(service.targetPort),
          mode: service.method === "ping" ? "icmp" : "tcp_only",
          interval: number(service.intervalSeconds, 30),
          enabled: true,
          serviceId: number(service.id),
          hostId,
          targetNodeId: nodeIdByModelId.get(targetNode.id) || null,
          topologyCreated: text(service.name).startsWith(TOPO_PROBE_PREFIX),
          source: service.method === "ping" ? "independent-icmp" : "independent-tcp",
          method: service.method,
          targetIp: service.targetIp,
          targetPort: service.targetPort,
        businessMatched: service.method === "tcping" && runtimeRules.some((r: any) => !r.isForwardGroupTemplate && r.isEnabled && r.isRunning && !r.pendingDelete &&
            ["tcp", "both"].includes(r.protocol) && ((number(r.hostId) === hostId && address(r.targetIp) === address(service.targetIp) && number(r.targetPort) === number(service.targetPort))
              || (number(r.hostId) === number(targetNode.hostId) && number(r.sourcePort) === number(service.targetPort)))),
          measurement: serviceMeasurement(service, hostId, serviceRows, nowSeconds),
          configFingerprint: serviceFingerprint(service),
          managed: exclusiveTopologyService(service, number(service.userId), hostId),
        });
      }
    }

    for (const p of nativeProbes) {
      const targetNode = buildServiceTargetNode(p, model.nodes, hostById);
      Object.assign(p, { agent: `host-${p.hostId}`, name: `${text(targetNode.name)} TCP ${p.targetPort}`,
        host: p.targetIp, port: p.targetPort, enabled: true, managed: false, businessMatched: true,
        targetNodeId: nodeIdByModelId.get(targetNode.id) || null, topologyCreated: true });
      probes.push(p);
    }
    const ruleIds = runtimeRules.filter((r: any) => !r.pendingDelete && !r.isForwardGroupTemplate).map((r: any) => number(r.id));
    return {
      generatedAt: Date.now(),
      hosts,
      rules,
      groups,
      services,
      series,
      model,
      nodes,
      edges,
      agents,
      probes,
      modelNodeById,
      publicNodeById,
      nodeIdByModelId,
      hostById,
      hostNameById,
      ruleIds,
      runtimeRules,
      nativeProbes,
      ruleTraffic: runtimeRules.flatMap((r: any) => {
        const traffic = ruleTraffic(trafficRows, number(r.id), number(r.hostId), nowSeconds);
        return traffic ? [{ ...traffic, key: `rule_${number(r.id)}@host-${number(r.hostId)}` }] : [];
      }),
      hostTraffic: hosts.map((h: any) => {
        const metric = hostMetrics.find((m: any) => number(m.hostId) === number(h.id));
        const speed = hostNetworkSpeed(metric, undefined, { isOnline: hostOnline(h) !== false });
        return { hostId: number(h.id), host: hostNameById.get(number(h.id)), source: "原生host_metrics整机速率", scope: "host",
          inKbps: speed.in === null ? null : speed.in * 8 / 1000, outKbps: speed.out === null ? null : speed.out * 8 / 1000,
          latestAt: metric ? seconds((metric as any).networkRecordedAt ?? metric.recordedAt) : null };
      }),
    };
  })();

  snapshotCache = { expiresAt: now + META_CACHE_MS, value };
  return value;
}

async function getProbeSeries(hours: number, serviceIds: number[]) {
  const normalizedHours = Math.max(0.5, Math.min(24, Number(hours) || 1));
  const key = Math.round(normalizedHours * 2) / 2;
  const cached = seriesCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  const value = serviceIds.length
    ? db.getHostProbeServiceSeries({ serviceIds, hours: key, limit: 20_000 })
    : Promise.resolve([]);
  seriesCache.set(key, { expiresAt: Date.now() + SERIES_CACHE_MS, value });
  return value;
}

function savedLayoutFromSetting(value: unknown) {
  try {
    const parsed = JSON.parse(String(value || "{}"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export async function buildMetaResponse(userId = 0) {
  const snapshot = await loadSnapshot();
  const saved = savedLayoutFromSetting(await db.getSetting(LAYOUT_SETTING_KEY));
  const mergedNodes = mergeSavedLayout(snapshot.nodes, {}, saved).nodes;
  // A manually drawn probe is a monitoring link, never a forwarding rule.
  // Keep native rule traffic bindings, and persist only links backed by a
  // real ForwardX probe between the same two managed hosts.
  const hiddenProbes = Array.isArray(saved.hiddenProbes) ? saved.hiddenProbes : [];
  const hiddenPairs = Array.isArray(saved.hiddenPairs) ? saved.hiddenPairs : [];
  const hiddenProbeSet = new Set(hiddenProbes);
  const hiddenPairSet = new Set(hiddenPairs);
  const isHidden = (edge: any) => hiddenPairSet.has(edge.from + "->" + edge.to) || (edge.probeKey && hiddenProbeSet.has(edge.probeKey));
  const edges = snapshot.edges.filter(edge => !isHidden(edge)).map(edge => ({ ...edge }));
  const validNodes = new Set(mergedNodes.map((node: any) => node.id));
  const savedEdges = Array.isArray(saved.edges) ? saved.edges : [];
  for (const probe of snapshot.probes) {
    if (!probe.targetNodeId || probe.agent === probe.targetNodeId ||
        !validNodes.has(probe.agent) || !validNodes.has(probe.targetNodeId)) continue;
    const savedLink = savedEdges.find((edge: any) => edge.probeKey === probe.key &&
      edge.from === probe.agent && edge.to === probe.targetNodeId);
    if (!probe.topologyCreated && !savedLink) continue;
    if (isHidden({ from: probe.agent, to: probe.targetNodeId, probeKey: probe.key })) continue;
    if (edges.some(edge => edge.probeKey === probe.key && edge.from === probe.agent && edge.to === probe.targetNodeId)) continue;
    const emptyRule = edges.find(edge => !edge.probeKey && edge.from === probe.agent && edge.to === probe.targetNodeId
      && probe.businessMatched && (edge as any).businessRules?.some((r: any) => number(r.targetPort) === number(probe.targetPort)
        && address(r.targetIp) === address(probe.targetIp)));
    if (emptyRule) {
      emptyRule.probeKey = probe.key;
    } else {
      edges.push({ id: "probe-" + probe.key, from: probe.agent, to: probe.targetNodeId,
        probeKey: probe.key, ipMask: probe.ipMask });
    }
  }
  // A user-side visual hop has no fabricated probe/traffic values. Native
  // probes and forwarding rules remain authoritative for actual measurements.
  for (const edge of savedEdges) {
    if (edge.probeKey || !/^e-[a-z0-9-]+$/i.test(edge.id || "") ||
        !validNodes.has(edge.from) || !validNodes.has(edge.to) || edge.from === edge.to ||
        !(String(edge.from).startsWith("n-") || String(edge.to).startsWith("n-")) ||
        isHidden(edge) || edges.some(e => e.id === edge.id)) continue;
    edges.push({ id: edge.id, from: edge.from, to: edge.to, ipMask: "仅拓扑展示" });
  }
  const sources = trafficSources(snapshot);
  for (const edge of edges) {
    const previous = savedEdges.find((s: any) => s.from === edge.from && s.to === edge.to &&
      (s.id === edge.id || (s.probeKey && s.probeKey === edge.probeKey)));
    Object.assign(edge, trafficBinding(edge, previous, sources, [...snapshot.edges,...edges], snapshot.probes) || {});
  }
  const topology = {
    version: 2,
    nodes: mergedNodes,
    edges,
    hiddenProbes,
    hiddenPairs,
    settings: { autoDiscover: true, ...(saved.settings && typeof saved.settings === "object" ? saved.settings : {}) },
  };
  const visibleProbes = snapshot.probes.filter(p => !hiddenProbeSet.has(p.key) && !hiddenPairSet.has(p.agent + "->" + p.targetNodeId));
  const links = [...new Set(edges.map(e => e.from + "->" + e.to))].map(pair => {
    const linked = edges.filter(e => e.from + "->" + e.to === pair);
    const related = visibleProbes.filter(p => p.agent + "->" + p.targetNodeId === pair);
    const business = linked.some((e: any) => e.businessRules?.length);
    // One measurement per endpoint, even when multiple rules refer to it.
    return { pair, ...linkHealth(related, business), probeKeys: related.map(p => p.key) };
  });
  const withoutRows = (m: any) => { if (!m) return m; const { rows, ...summary } = m; return summary; };
  return {
    agents: snapshot.agents.map(agent => ({ ...agent, role: mergedNodes.find((node: any) => node.id === agent.id)?.role || agent.role })),
    probes: snapshot.probes.map(p => ({ ...p, managed: p.source !== "native-rule" && snapshot.services.some(s => number(s.id) === number(p.serviceId)
      && exclusiveTopologyService(s, userId, number(p.hostId))), measurement: withoutRows(p.measurement),
      ruleMeasurements: p.ruleMeasurements?.map(withoutRows) })),
    topology,
    native: { version: "0.5.2", generatedAt: Math.floor(Date.now() / 1000), links,
      ruleTraffic: snapshot.ruleTraffic, hostTraffic: snapshot.hostTraffic, trafficSources: sources,
      trafficGraph: snapshot.edges.map(e=>({from:e.from,to:e.to})),
      coverage: { runtimeRules: snapshot.nativeProbes.reduce((sum,p) => sum + p.ruleIds.length, 0), endpoints: snapshot.nativeProbes.length,
        ruleEdges: snapshot.edges.length, boundNativeEdges: snapshot.edges.filter(e => String(e.probeKey || "").startsWith("fx-rule-")).length } },
  };
}

function requestAfterSeconds(req: Request) {
  const raw = Math.abs(number(req.query.after, 300));
  return Math.max(30, Math.min(86_400, raw));
}

function bucketSecondsForRange(afterSeconds: number) {
  if (afterSeconds <= 1_800) return 10;
  if (afterSeconds <= 3_600) return 30;
  if (afterSeconds <= 21_600) return 120;
  return 300;
}

function probeBucketSeconds(hours: number) {
  if (hours <= 1) return 60;
  if (hours <= 6) return 120;
  return 300;
}

function buildProbeJson2(snapshot: ProbeSnapshot, series: any[], contexts: string, hours: number, ruleRows: any[]) {
  const labels = ["time"];
  const columns: Array<{key: string; kind: string}> = [];
  const rowsByKey = new Map<string, any[]>();
  const wantTcp = contexts.includes("portcheck."), wantPackets = contexts.includes("ping.host_packets"), wantRtt = contexts.includes("ping.host_rtt");
  for (const p of snapshot.probes) {
    if (p.method !== "tcping" && p.method !== "ping") continue;
    let rows: any[];
    if (p.source === "native-rule") {
      const rule = p.rules.find((r: any) => r.id === p.measurementRuleId);
      rows = ruleRows.filter(r => number(r.ruleId) === p.measurementRuleId && number(r.hostId) === p.hostId && unixSeconds(r.recordedAt) >= rule.since);
    } else {
      const service = snapshot.services.find(s => number(s.id) === number(p.serviceId));
      // No protocol can be retrospectively assigned to an unversioned edit.
      rows = seconds(service.updatedAt) > seconds(service.createdAt) ? [] : series.filter(r => number(r.serviceId) === p.serviceId && number(r.hostId) === p.hostId);
    }
    rowsByKey.set(p.key, rows.filter(validProbeObservation));
    const add = (label: string, kind: string) => {labels.push(label);columns.push({key:p.key,kind});};
    if (p.method === "tcping" && wantTcp) {
      const base = `portcheck_${p.key}.port_${p.targetPort}_status@${p.hostId}`;
      for (const kind of ["success","timeout","failed"]) add(`${kind},${base}`,kind);
      add(`time,portcheck_${p.key}.port_${p.targetPort}_connection_latency@${p.hostId}`,"latency");
    } else if (p.method === "ping") {
      if (wantPackets) {add(`sent,ping_${p.key}.host_packets_t${p.serviceId}@${p.hostId}`,"sent");add(`received,ping_${p.key}.host_packets_t${p.serviceId}@${p.hostId}`,"received");}
      if (wantRtt) add(`avg,ping_${p.key}.host_rtt_t${p.serviceId}@${p.hostId}`,"latency");
    }
  }
  const observations = new Map<string, any>();
  const times = new Set<number>();
  for (const [key,rows] of rowsByKey) for (const row of rows) {const at=unixSeconds(row.recordedAt);times.add(at);observations.set(`${key}:${at}`,row);}
  const data = [...times].sort((a,b)=>a-b).map(at => [at,...columns.map(c=>{
    const row=observations.get(`${c.key}:${at}`);if(!row) return null;
    const n=Math.max(0,number(row.probeCount)),ok=Math.max(0,Math.min(n,number(row.probeSuccesses)));
    if(!n)return null;
    return c.kind==="success" || c.kind==="received" ? ok : c.kind==="timeout" ? n-ok : c.kind==="failed" ? 0 : c.kind==="sent" ? n : ok>0 && row.latencyMs!=null ? number(row.latencyMs) : null;
  })]);
  return {result:{labels,data},view:{update_every:probeBucketSeconds(hours),dimensions:{names:labels}},nodes:Object.fromEntries(snapshot.hostNameById)};
}

async function buildTrafficJson2(snapshot: ProbeSnapshot, afterSeconds: number) {
  if (!snapshot.ruleIds.length) {
    return { result: { labels: ["time"], data: [] }, view: { update_every: 10, dimensions: { names: ["time"] } }, nodes: {} };
  }
  const bucketSeconds = bucketSecondsForRange(afterSeconds);
  const since = new Date(Date.now() - afterSeconds * 1000);
  const rawSamples = await readFxMonitorRows("traffic_stats", snapshot.runtimeRules, Math.floor(since.getTime()/1000), 10000);
  const aggregated = new Map<string, any>();
  for (const row of rawSamples) {
    const at = Math.floor(number(row.recordedAt)/bucketSeconds)*bucketSeconds;
    const key = `${row.ruleId}:${row.hostId}:${at}`;
    const sample = aggregated.get(key) || {ruleId:number(row.ruleId),hostId:number(row.hostId),recordedAt:at,bytesIn:0,bytesOut:0};
    sample.bytesIn+=Math.max(0,number(row.bytesIn));sample.bytesOut+=Math.max(0,number(row.bytesOut));aggregated.set(key,sample);
  }
  const samples = [...aggregated.values()];
  const pairMap = new Map<string, { ruleId: number; hostId: number }>();
  for (const row of samples) {
    const key = `${number(row.ruleId)}:${number(row.hostId)}`;
    if (!pairMap.has(key)) pairMap.set(key, { ruleId: number(row.ruleId), hostId: number(row.hostId) });
  }
  const labels = ["time"];
  const indexes = new Map<string, { inIndex: number; outIndex: number }>();
  for (const pair of pairMap.values()) {
    const tunnel = `rule_${pair.ruleId}`;
    const guid = pair.hostId;
    const inIndex = labels.length;
    labels.push(`in,tunnel.${tunnel}@${guid}`);
    const outIndex = labels.length;
    labels.push(`out,tunnel.${tunnel}@${guid}`);
    indexes.set(`${pair.ruleId}:${pair.hostId}`, { inIndex, outIndex });
  }
  const timeMap = new Map<number, Array<number | null>>();
  for (const row of samples) {
    const time = number(row.recordedAt);
    if (!time) continue;
    let values = timeMap.get(time);
    if (!values) {
      values = Array.from({ length: labels.length }, () => null);
      values[0] = time;
      timeMap.set(time, values);
    }
    const index = indexes.get(`${number(row.ruleId)}:${number(row.hostId)}`);
    if (!index) continue;
    // The upstream frontend consumes Kbps directly (decimal kilobits/sec).
    values[index.inIndex] = Math.max(0, number(row.bytesIn)) * 8 / (bucketSeconds * 1000);
    values[index.outIndex] = Math.max(0, number(row.bytesOut)) * 8 / (bucketSeconds * 1000);
  }
  const data = Array.from(timeMap.values()).sort((a, b) => number(a[0]) - number(b[0]));
  const nodeMap: Record<string, string> = {};
  for (const [hostId, name] of snapshot.hostNameById) nodeMap[String(hostId)] = name;
  return {
    result: { labels, data },
    view: { update_every: bucketSeconds, dimensions: { names: labels } },
    nodes: nodeMap,
  };
}

function layoutBody(req: Request, snapshot: ProbeSnapshot) {
  const body = req.body && typeof req.body === "object" ? req.body : {};
  const rawNodes = Array.isArray(body.nodes) ? body.nodes : [];
  const nodes = rawNodes.slice(0, 256).flatMap((node: any) => {
    const id = text(node?.id, 64);
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(id)) return [];
    const result: any = { id };
    if (Number.isFinite(Number(node.x))) result.x = Math.max(-20_000, Math.min(20_000, Number(node.x)));
    if (Number.isFinite(Number(node.y))) result.y = Math.max(-20_000, Math.min(20_000, Number(node.y)));
    if (typeof node.name === "string") result.name = text(node.name, 64);
    if (typeof node.flag === "string") result.flag = text(node.flag, 8);
    if (["user", "entry", "relay", "exit"].includes(node.role)) result.role = node.role;
    if (typeof node.subtitle === "string") result.subtitle = text(node.subtitle, 96);
    return [result];
  });
  const settings = body.settings && typeof body.settings === "object" ? body.settings : {};
  const edges = (Array.isArray(body.edges) ? body.edges : []).slice(0, 128).flatMap((edge: any) => {
    const probeKey = text(edge?.probeKey, 64);
    const from = text(edge?.from, 64), to = text(edge?.to, 64);
    if (from === to) return [];
    const id = text(edge?.id, 64);
    const known = snapshot.edges.find(e => e.id === id && e.from === from && e.to === to);
    const probe = snapshot.probes.find(p => p.key === probeKey && p.agent === from && p.targetNodeId === to);
    if (known || probe) return [{id: known?.id || (id.match(/^[A-Za-z0-9._-]{1,64}$/) ? id : "probe-" + probeKey), from, to,
      ...(known || {}), ...(probe ? {probeKey} : {}), __binding: edge}];
    if (!probeKey && /^e-[a-z0-9-]+$/i.test(id) &&
        /^(?:host-\d+|n-[a-z0-9-]+)$/i.test(from) &&
        /^(?:host-\d+|n-[a-z0-9-]+)$/i.test(to) &&
        (from.startsWith("n-") || to.startsWith("n-"))) return [{ id, from, to, __binding: edge }];
    return [];
  });
  const hiddenProbes = Array.isArray(body.hiddenProbes) ? Array.from(new Set(body.hiddenProbes.slice(0, 512).map((key: unknown) => text(key, 64)).filter((key: string) => /^[A-Za-z0-9._-]+$/.test(key)))) : [];
  const hiddenPairs = Array.isArray(body.hiddenPairs) ? Array.from(new Set(body.hiddenPairs.slice(0, 512).map((pair: unknown) => text(pair, 130)).filter((pair: string) => /^[A-Za-z0-9._-]{1,64}->[A-Za-z0-9._-]{1,64}$/.test(pair)))) : [];
  const sources = trafficSources(snapshot);
  const savedEdges = edges.map((edge: any) => {
    const binding = trafficBinding(edge, edge.__binding, sources, [...snapshot.edges, ...edges], snapshot.probes);
    if (edge.__binding?.trafficKey && !binding) throw new FxProbeError(400, "流量绑定无效：请选择本链路规则、上游关联规则或源主机整机参考");
    return {id: edge.id, from: edge.from, to: edge.to, ...(edge.probeKey ? {probeKey: edge.probeKey} : {}), ...(binding || {})};
  });
  return { nodes, edges: savedEdges, settings, hiddenProbes, hiddenPairs };
}

function asyncRoute(handler: (req: Request, res: Response) => Promise<void>) {
  return (req: Request, res: Response, next: NextFunction) => {
    void handler(req, res).catch(next);
  };
}

async function requirePanelAdmin(req: Request, res: Response, resolveContext = createContext) {
  const context = await resolveContext({ req, res } as any);
  if (!context.user) {
    res.status(401).json({ ok: false, error: "请先登录 ForwardX 管理面板" });
    return null;
  }
  if (context.user.role !== "admin") {
    res.status(403).json({ ok: false, error: "需要 ForwardX 管理员权限" });
    return null;
  }
  return context.user;
}

function noStore(res: Response) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
}

export function registerFxTopoCompatibilityRoutes(app: Express, resolveContext = createContext) {
  app.get("/api/probes/meta", asyncRoute(async (req, res) => {
    noStore(res);
    const user = await requirePanelAdmin(req, res, resolveContext);
    if (!user) return;
    const meta = await buildMetaResponse(number(user.id));
    res.json(meta);
  }));

  app.get("/api/probes", asyncRoute(async (req, res) => {
    noStore(res);
    const user = await requirePanelAdmin(req, res, resolveContext);
    if (!user) return;
    const meta = await buildMetaResponse(number(user.id));
    res.json({
      ok: true,
      agents: meta.agents,
      probes: meta.probes,
      settings: { allowPrivateIps: false },
    });
  }));

  app.get("/api/probes/agents", asyncRoute(async (req, res) => {
    noStore(res);
    const user = await requirePanelAdmin(req, res, resolveContext);
    if (!user) return;
    const meta = await buildMetaResponse(number(user.id));
    res.json({ ok: true, agents: meta.agents });
  }));

  app.get("/api/probes/settings", asyncRoute(async (req, res) => {
    noStore(res);
    if (!await requirePanelAdmin(req, res, resolveContext)) return;
    res.json({ ok: true, settings: { allowPrivateIps: false } });
  }));

  app.post("/api/probes/topology", asyncRoute(async (req, res) => {
    noStore(res);
    if (!await requirePanelAdmin(req, res, resolveContext)) return;
    let layout;
    try { layout = layoutBody(req, await loadSnapshot()); }
    catch(error) {res.status(400).json({ok:false,error:error instanceof Error?error.message:"布局验证失败"});return;}
    const serialized = JSON.stringify(layout);
    if (Buffer.byteLength(serialized, "utf8") > 256 * 1024) {
      res.status(413).json({ ok: false, error: "拓扑布局配置过大" });
      return;
    }
    await db.setSetting(LAYOUT_SETTING_KEY, serialized);
    res.json({ ok: true });
  }));

  app.delete("/api/probes/topology", asyncRoute(async (req, res) => {
    noStore(res);
    if (!await requirePanelAdmin(req, res, resolveContext)) return;
    await db.setSetting(LAYOUT_SETTING_KEY, JSON.stringify({ nodes: [], settings: {} }));
    res.json({ ok: true });
  }));

  app.post("/api/probes/settings", asyncRoute(async (req, res) => {
    noStore(res);
    if (!await requirePanelAdmin(req, res, resolveContext)) return;
    // ForwardX applies its own native target validation; the original project's
    // private-IP toggle is intentionally not allowed to weaken that policy.
    res.json({ ok: true, settings: { allowPrivateIps: false } });
  }));

  app.post("/api/probes/sync", asyncRoute(async (req, res) => {
    noStore(res);
    if (!await requirePanelAdmin(req, res, resolveContext)) return;
    res.json({ ok: true, message: "探针配置由 ForwardX 原生服务管理，无需额外 Agent 同步。" });
  }));

  app.post("/api/probes/traffic/reset", asyncRoute(async (req, res) => {
    noStore(res);
    if (!await requirePanelAdmin(req, res, resolveContext)) return;
    res.status(409).json({ ok: false, error: "ForwardX 累计流量由主面板管理，不能从拓扑页面清零。" });
  }));

  app.post("/api/probes/agents", asyncRoute(async (req, res) => {
    noStore(res);
    if (!await requirePanelAdmin(req, res, resolveContext)) return;
    res.status(409).json({ ok: false, error: "主机来自 ForwardX，请在主机管理中新增，不需要安装第二套 Agent。" });
  }));

  app.post("/api/probes/agents/:id", asyncRoute(async (req, res) => {
    noStore(res);
    if (!await requirePanelAdmin(req, res, resolveContext)) return;
    res.status(409).json({ ok: false, error: "主机信息由 ForwardX 主机管理维护。" });
  }));

  app.delete("/api/probes/agents/:id", asyncRoute(async (req, res) => {
    noStore(res);
    if (!await requirePanelAdmin(req, res, resolveContext)) return;
    res.status(409).json({ ok: false, error: "不能从拓扑插件删除 ForwardX 主机。" });
  }));

  const sameOriginWrite = (req: Request) => {
    const origin=req.get("origin"),site=req.get("sec-fetch-site");
    let same=false;try {same=!!origin && new URL(origin).origin===`${req.protocol}://${req.get("host")}`;}catch{}
    return !!req.is("application/json") && (site ? site==="same-origin" : same);
  };
  app.post("/api/probes/batch", asyncRoute(async(req,res)=>{
    noStore(res);
    const ctx=await resolveContext({req,res} as any);
    if(!ctx.user || ctx.user.role!=="admin") {res.status(ctx.user?403:401).json({ok:false,error:"需要ForwardX管理员权限"});return;}
    if(!sameOriginWrite(req)) {res.status(403).json({ok:false,error:"仅允许当前ForwardX页面管理探针"});return;}
    try {
      const snapshot=await loadSnapshot();
      const result=await batchFxProbes(ctx,req.body||{},snapshot.probes,(host,target)=>hostAddressCandidates(host).includes(address(target))
        || DEFAULT_NODE_ALIASES.some(a=>a.addresses.map(address).includes(address(target)) && address(a.hostName)===address(host.name)));
      snapshotCache=null;seriesCache.clear();res.status(result.ok?200:207).json(result);
    } catch(error) {res.status(error instanceof FxProbeError?error.status:400).json({ok:false,error:error instanceof Error?error.message:"批量探针操作失败"});}
  }));
  app.post("/api/probes", asyncRoute(async(req,res)=>{
    noStore(res);
    const ctx=await resolveContext({req,res} as any);
    if(!ctx.user || ctx.user.role!=="admin") {res.status(ctx.user?403:401).json({ok:false,error:"需要ForwardX管理员权限"});return;}
    if(!sameOriginWrite(req)) {res.status(403).json({ok:false,error:"仅允许当前ForwardX页面管理探针"});return;}
    try {
      const result=await manageFxProbe(ctx,req.body||{},(host,target)=>hostAddressCandidates(host).includes(address(target))
        || DEFAULT_NODE_ALIASES.some(a=>a.addresses.map(address).includes(address(target))
          && (address(a.hostName)===address(host.name) || address(a.name)===address(host.name))));
      snapshotCache=null;seriesCache.clear();res.json(result);
    } catch(error) {res.status(error instanceof FxProbeError?error.status:400).json({ok:false,error:error instanceof Error?error.message:"原生探针操作失败"});}
  }));
  app.delete("/api/probes/:key",asyncRoute(async(req,res)=>{
    noStore(res);
    const ctx=await resolveContext({req,res} as any);
    if(!ctx.user||ctx.user.role!=="admin") {res.status(ctx.user?403:401).json({ok:false,error:"需要ForwardX管理员权限"});return;}
    if(!sameOriginWrite(req)) {res.status(403).json({ok:false,error:"仅允许当前ForwardX页面管理探针"});return;}
    try {const result=await disableFxProbe(ctx,String(req.params.key),req.body?.configFingerprint);snapshotCache=null;seriesCache.clear();res.json(result);}
    catch(error) {res.status(error instanceof FxProbeError?error.status:400).json({ok:false,error:error instanceof Error?error.message:"原生探针停用失败"});}
  }));

  app.get("/api/v3/data", asyncRoute(async (req, res) => {
    noStore(res);
    if (!await requirePanelAdmin(req, res, resolveContext)) return;
    const contexts = text(req.query.contexts, 512);
    const afterSeconds = requestAfterSeconds(req);
    if (contexts.includes("tunnel.traffic")) {
      const snapshot = await loadSnapshot();
      res.json(await buildTrafficJson2(snapshot, afterSeconds));
      return;
    }
    const snapshot = await loadSnapshot();
    const hours = Math.max(0.5, Math.min(24, afterSeconds / 3600));
    const serviceIds = snapshot.services.map((service: any) => number(service.id)).filter((id: number) => id > 0);
    const series = await getProbeSeries(hours, serviceIds);
    const ruleRows = await readFxMonitorRows("tcping_stats", snapshot.nativeProbes.flatMap(p => p.rules.map((r: any) => ({...r,updatedAt:new Date(r.since*1000)}))), Math.floor(Date.now()/1000)-afterSeconds, 10000);
    res.json(buildProbeJson2(snapshot, series, contexts, hours, ruleRows));
  }));
}
