import type { Express, Request, Response, NextFunction } from "express";
import { createContext } from "./_core/context";
import * as db from "./db";
import { hostsRouter } from "./routers/hosts";
import { buildTopology, hostOnline, type NodeAlias } from "../shared/fxNetworkMonitorModel";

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
  const modelNode = snapshotNodes.find((node) => {
    if (normalizeAddress(node.address) === target) return true;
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
    const [hosts, rules, groups, services] = await Promise.all([
      db.getHostOptions(),
      db.getForwardRules(),
      db.getForwardGroupOptions(),
      db.getHostProbeServices(),
    ]);
    const serviceIds = services.map((service: any) => number(service.id)).filter((id: number) => id > 0);
    const series = serviceIds.length
      ? await db.getHostProbeServiceSeries({ serviceIds, hours: 1, limit: 20_000 })
      : [];
    const model = buildTopology(
      hosts,
      rules,
      groups,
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
        if (service.method === "tcping" && number(edge.targetPort) > 0 && number(service.targetPort) !== number(edge.targetPort)) return false;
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
      return {
        id: safeId(edge.id),
        from: sourceId,
        to: targetId,
        ...(selectedService && sourceHostId ? { probeKey: serviceKey(number(selectedService.id), sourceHostId) } : {}),
        ipMask: maskAddress(targetNode?.address),
        trafficHost: text(sourceNode?.name),
        trafficKey: `rule_${number(edge.trafficRuleId || edge.ruleId)}@${text(sourceNode?.name)}`,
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
        });
      }
    }

    const ruleIds = Array.from(new Set(model.edges.map((edge: any) => number(edge.trafficRuleId || edge.ruleId)).filter((id: number) => id > 0)));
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

async function buildMetaResponse() {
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
    const emptyRule = edges.find(edge => !edge.probeKey && edge.from === probe.agent && edge.to === probe.targetNodeId);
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
  const topology = {
    version: 2,
    nodes: mergedNodes,
    edges,
    hiddenProbes,
    hiddenPairs,
    settings: { autoDiscover: true, ...(saved.settings && typeof saved.settings === "object" ? saved.settings : {}) },
  };
  return {
    agents: snapshot.agents.map(agent => ({ ...agent, role: mergedNodes.find((node: any) => node.id === agent.id)?.role || agent.role })),
    probes: snapshot.probes,
    topology,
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

function buildProbeJson2(snapshot: ProbeSnapshot, series: any[], contexts: string, hours: number) {
  const wantTcp = contexts.includes("portcheck.status") || contexts.includes("portcheck.latency");
  const wantPackets = contexts.includes("ping.host_packets");
  const wantRtt = contexts.includes("ping.host_rtt");
  const columns: Array<{ label: string; serviceId: number; hostId: number; kind: string }> = [];
  const labels = ["time"];
  for (const service of snapshot.services) {
    if (service.isEnabled === false || (service.method !== "tcping" && service.method !== "ping")) continue;
    for (const host of snapshot.hosts) {
      const hostId = number(host.id);
      if (!hostId || !serviceAppliesToHost(service, hostId)) continue;
      const key = serviceKey(number(service.id), hostId);
      const port = Math.max(1, number(service.targetPort, 1));
      const target = `t${number(service.id)}`;
      if (service.method === "tcping" && wantTcp) {
        const suffix = `@${hostId}`;
        const base = `portcheck_${key}.port_${port}_status${suffix}`;
        labels.push(`success,${base}`);
        columns.push({ label: labels[labels.length - 1], serviceId: number(service.id), hostId, kind: "success" });
        labels.push(`timeout,${base}`);
        columns.push({ label: labels[labels.length - 1], serviceId: number(service.id), hostId, kind: "timeout" });
        labels.push(`failed,${base}`);
        columns.push({ label: labels[labels.length - 1], serviceId: number(service.id), hostId, kind: "failed" });
        const latency = `time,portcheck_${key}.port_${port}_connection_latency${suffix}`;
        labels.push(latency);
        columns.push({ label: latency, serviceId: number(service.id), hostId, kind: "latency" });
      } else if (service.method === "ping") {
        if (wantPackets) {
          const sent = `sent,ping_${key}.host_packets_${target}@${hostId}`;
          labels.push(sent);
          columns.push({ label: sent, serviceId: number(service.id), hostId, kind: "sent" });
          const received = `received,ping_${key}.host_packets_${target}@${hostId}`;
          labels.push(received);
          columns.push({ label: received, serviceId: number(service.id), hostId, kind: "received" });
        }
        if (wantRtt) {
          const avg = `avg,ping_${key}.host_rtt_${target}@${hostId}`;
          labels.push(avg);
          columns.push({ label: avg, serviceId: number(service.id), hostId, kind: "latency" });
        }
      }
    }
  }

  const relevantPairs = new Set(columns.map((column) => `${column.serviceId}:${column.hostId}`));
  const relevantSeries = series.filter((row: any) => relevantPairs.has(`${number(row.serviceId)}:${number(row.hostId)}`));
  const seriesByKey = new Map<string, any>();
  for (const row of relevantSeries) {
    const key = `${number(row.serviceId)}:${number(row.hostId)}:${unixSeconds(row.recordedAt)}`;
    seriesByKey.set(key, row);
  }
  const times = Array.from(new Set(relevantSeries.map((row: any) => unixSeconds(row.recordedAt)).filter((value: number) => value > 0))).sort((a, b) => a - b);
  const data = times.map((time) => {
    const values: Array<number | null> = [time];
    for (const column of columns) {
      const row = seriesByKey.get(`${column.serviceId}:${column.hostId}:${time}`);
      if (!row) { values.push(null); continue; }
      const count = Math.max(0, number(row.probeCount));
      const successes = Math.max(0, Math.min(count, number(row.probeSuccesses)));
      if (count <= 0) values.push(null);
      else if (column.kind === "success") values.push(successes);
      else if (column.kind === "timeout") values.push(count - successes);
      else if (column.kind === "failed") values.push(0);
      else if (column.kind === "sent") values.push(count);
      else if (column.kind === "received") values.push(successes);
      else values.push(row.latencyMs == null ? null : number(row.latencyMs));
    }
    return values;
  });

  const nodeMap: Record<string, string> = {};
  for (const [hostId, name] of snapshot.hostNameById) nodeMap[String(hostId)] = name;
  return {
    result: { labels, data },
    view: { update_every: probeBucketSeconds(hours), dimensions: { names: labels } },
    nodes: nodeMap,
  };
}

async function buildTrafficJson2(snapshot: ProbeSnapshot, afterSeconds: number) {
  if (!snapshot.ruleIds.length) {
    return { result: { labels: ["time"], data: [] }, view: { update_every: 10, dimensions: { names: ["time"] } }, nodes: {} };
  }
  const bucketSeconds = bucketSecondsForRange(afterSeconds);
  const since = new Date(Date.now() - afterSeconds * 1000);
  const samples = await db.getTrafficHistorySamplesByRuleIds(snapshot.ruleIds, since, bucketSeconds);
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

function layoutBody(req: Request) {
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
    if (/^fx-svc-\d+-h\d+$/.test(probeKey) && /^host-\d+$/.test(from) && /^host-\d+$/.test(to)) return [{ probeKey, from, to }];
    const id = text(edge?.id, 64);
    if (!probeKey && /^e-[a-z0-9-]+$/i.test(id) &&
        /^(?:host-\d+|n-[a-z0-9-]+)$/i.test(from) &&
        /^(?:host-\d+|n-[a-z0-9-]+)$/i.test(to) &&
        (from.startsWith("n-") || to.startsWith("n-"))) return [{ id, from, to }];
    return [];
  });
  const hiddenProbes = Array.isArray(body.hiddenProbes) ? Array.from(new Set(body.hiddenProbes.slice(0, 512).map((key: unknown) => text(key, 64)).filter((key: string) => /^[A-Za-z0-9._-]+$/.test(key)))) : [];
  const hiddenPairs = Array.isArray(body.hiddenPairs) ? Array.from(new Set(body.hiddenPairs.slice(0, 512).map((pair: unknown) => text(pair, 130)).filter((pair: string) => /^[A-Za-z0-9._-]{1,64}->[A-Za-z0-9._-]{1,64}$/.test(pair)))) : [];
  return { nodes, edges, settings, hiddenProbes, hiddenPairs };
}

function asyncRoute(handler: (req: Request, res: Response) => Promise<void>) {
  return (req: Request, res: Response, next: NextFunction) => {
    void handler(req, res).catch(next);
  };
}

async function requirePanelAdmin(req: Request, res: Response) {
  const context = await createContext({ req, res } as any);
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

export function registerFxTopoCompatibilityRoutes(app: Express) {
  app.get("/api/probes/meta", asyncRoute(async (req, res) => {
    noStore(res);
    if (!await requirePanelAdmin(req, res)) return;
    const meta = await buildMetaResponse();
    res.json(meta);
  }));

  app.get("/api/probes", asyncRoute(async (req, res) => {
    noStore(res);
    if (!await requirePanelAdmin(req, res)) return;
    const meta = await buildMetaResponse();
    res.json({
      ok: true,
      agents: meta.agents,
      probes: meta.probes,
      settings: { allowPrivateIps: false },
    });
  }));

  app.get("/api/probes/agents", asyncRoute(async (req, res) => {
    noStore(res);
    if (!await requirePanelAdmin(req, res)) return;
    const meta = await buildMetaResponse();
    res.json({ ok: true, agents: meta.agents });
  }));

  app.get("/api/probes/settings", asyncRoute(async (req, res) => {
    noStore(res);
    if (!await requirePanelAdmin(req, res)) return;
    res.json({ ok: true, settings: { allowPrivateIps: false } });
  }));

  app.post("/api/probes/topology", asyncRoute(async (req, res) => {
    noStore(res);
    if (!await requirePanelAdmin(req, res)) return;
    const layout = layoutBody(req);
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
    if (!await requirePanelAdmin(req, res)) return;
    await db.setSetting(LAYOUT_SETTING_KEY, JSON.stringify({ nodes: [], settings: {} }));
    res.json({ ok: true });
  }));

  app.post("/api/probes/settings", asyncRoute(async (req, res) => {
    noStore(res);
    if (!await requirePanelAdmin(req, res)) return;
    // ForwardX applies its own native target validation; the original project's
    // private-IP toggle is intentionally not allowed to weaken that policy.
    res.json({ ok: true, settings: { allowPrivateIps: false } });
  }));

  app.post("/api/probes/sync", asyncRoute(async (req, res) => {
    noStore(res);
    if (!await requirePanelAdmin(req, res)) return;
    res.json({ ok: true, message: "探针配置由 ForwardX 原生服务管理，无需额外 Agent 同步。" });
  }));

  app.post("/api/probes/traffic/reset", asyncRoute(async (req, res) => {
    noStore(res);
    if (!await requirePanelAdmin(req, res)) return;
    res.status(409).json({ ok: false, error: "ForwardX 累计流量由主面板管理，不能从拓扑页面清零。" });
  }));

  app.post("/api/probes/agents", asyncRoute(async (req, res) => {
    noStore(res);
    if (!await requirePanelAdmin(req, res)) return;
    res.status(409).json({ ok: false, error: "主机来自 ForwardX，请在主机管理中新增，不需要安装第二套 Agent。" });
  }));

  app.post("/api/probes/agents/:id", asyncRoute(async (req, res) => {
    noStore(res);
    if (!await requirePanelAdmin(req, res)) return;
    res.status(409).json({ ok: false, error: "主机信息由 ForwardX 主机管理维护。" });
  }));

  app.delete("/api/probes/agents/:id", asyncRoute(async (req, res) => {
    noStore(res);
    if (!await requirePanelAdmin(req, res)) return;
    res.status(409).json({ ok: false, error: "不能从拓扑插件删除 ForwardX 主机。" });
  }));

  // Create a single-host native probe through the same validated mutation
  // used by ForwardX itself. Never edit/delete shared probes from this API.
  app.post("/api/probes", asyncRoute(async (req, res) => {
    noStore(res);
    const ctx = await createContext({ req, res } as any);
    if (!ctx.user || ctx.user.role !== "admin") {
      res.status(ctx.user ? 403 : 401).json({ ok: false, error: "需要 ForwardX 管理员权限" });
      return;
    }
    const origin = req.get("origin");
    const fetchSite = req.get("sec-fetch-site");
    let sameOrigin = false;
    try { sameOrigin = Boolean(origin && new URL(origin).host === req.get("host")); } catch {}
    if (!req.is("application/json") || (fetchSite ? fetchSite !== "same-origin" : !sameOrigin)) {
      res.status(403).json({ ok: false, error: "仅允许从当前 ForwardX 页面添加探测" });
      return;
    }
    const body = req.body && typeof req.body === "object" ? req.body : {};
    if (/^fx-svc-/.test(text(body.key))) {
      res.status(409).json({ ok: false, error: "已有探针的修改请使用 ForwardX 原生探针管理。" });
      return;
    }
    const sourceId = number(text(body.agent).match(/^host-(\d+)$/)?.[1]);
    const targetId = number(text(body.targetNodeId).match(/^host-(\d+)$/)?.[1]);
    const hosts = await db.getHostOptions();
    const source = hosts.find((host: any) => number(host.id) === sourceId);
    const target = hosts.find((host: any) => number(host.id) === targetId);
    const targetIp = text(body.host, 253);
    const mode = text(body.mode);
    const port = number(body.port);
    if (!source || !target || sourceId === targetId ||
        !hostAddressCandidates(target).includes(normalizeAddress(targetIp)) ||
        !["icmp", "tcp_only"].includes(mode) ||
        (mode === "tcp_only" && (!Number.isInteger(port) || port < 1 || port > 65535))) {
      res.status(400).json({ ok: false, error: "请连接两台不同的 ForwardX 主机，使用目标主机真实地址，并选择仅 ICMP Ping 或仅 TCP（填写实际监听端口）。" });
      return;
    }
    const method = mode === "icmp" ? "ping" : "tcping";
    const existing = (await db.getHostProbeServices()).find((service: any) =>
      serviceAppliesToHost(service, sourceId) && service.method === method &&
      normalizeAddress(service.targetIp) === normalizeAddress(targetIp) &&
      (method === "ping" || number(service.targetPort) === port));
    const caller = hostsRouter.createCaller(ctx);
    let serviceId: number;
    try {
      if (existing) serviceId = number(existing.id);
      else {
        const created = await caller.createProbeService({
          name: TOPO_PROBE_PREFIX + text(target.name || targetIp, 96),
          method, targetIp, targetPort: method === "ping" ? null : port,
          hostScope: "specific", hostIds: [sourceId], intervalSeconds: 30,
          isEnabled: true,
        });
        serviceId = number(created.id);
      }
    } catch (error) {
      res.status(400).json({ ok: false, error: error instanceof Error ? error.message : "ForwardX 原生探针创建失败" });
      return;
    }
    if (!serviceId) {
      res.status(500).json({ ok: false, error: "未取得 ForwardX 探针 ID" });
      return;
    }
    snapshotCache = null;
    seriesCache.clear();
    res.json({ ok: true, probe: {
      key: serviceKey(serviceId, sourceId), agent: "host-" + sourceId,
      name: text(target.name || targetIp, 64), host: targetIp,
      port: method === "ping" ? null : port, mode, enabled: true,
      interval: existing ? number(existing.intervalSeconds, 30) : 30,
      serviceId, hostId: sourceId, targetNodeId: "host-" + targetId,
    } });
  }));

  app.delete("/api/probes/:key", asyncRoute(async (req, res) => {
    noStore(res);
    if (!await requirePanelAdmin(req, res)) return;
    res.status(409).json({ ok: false, error: "请在 ForwardX 原生探针页面删除探针，避免影响其他关联主机。" });
  }));

  app.get("/api/v3/data", asyncRoute(async (req, res) => {
    noStore(res);
    if (!await requirePanelAdmin(req, res)) return;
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
    res.json(buildProbeJson2(snapshot, series, contexts, hours));
  }));
}
