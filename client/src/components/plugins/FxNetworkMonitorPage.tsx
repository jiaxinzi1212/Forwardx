import { useMemo, useRef, useState } from "react";
import { Activity, AlertTriangle, Maximize2, Network, RefreshCw, Route, ZoomIn, ZoomOut } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { trpc } from "@/lib/trpc";
import { cn } from "@/lib/utils";

type ProbeMetric = {
  method: "tcping" | "ping" | "url";
  latencyMs: number | null;
  probeCount: number;
  probeSuccesses: number;
  failureRate: number;
  recordedAt: number | null;
  minLatencyMs: number | null;
  maxLatencyMs: number | null;
  fresh: boolean;
};

type TopologyNode = {
  id: string;
  name: string;
  address: string;
  kind: "host" | "external";
  hostId?: number;
  online: boolean | null;
  role: "source" | "relay" | "target" | "unlinked";
};

type TopologyEdge = {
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

const WIDTH = 1400;
const HEIGHT = 760;
const NODE_WIDTH = 220;
const NODE_HEIGHT = 88;

function text(value: unknown) {
  return String(value ?? "").trim();
}

function number(value: unknown) {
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

function hostOnline(host: any): boolean | null {
  if (host?.isOnline === true || host?.online === true || text(host?.status).toLowerCase() === "online") return true;
  if (host?.isOnline === false || host?.online === false || text(host?.status).toLowerCase() === "offline") return false;
  return null;
}

function summarizeProbeRows(rows: any[], method: ProbeMetric["method"], intervalSeconds = 10): ProbeMetric | null {
  if (!rows.length) return null;
  const ordered = [...rows].sort((a, b) => new Date(a.recordedAt).getTime() - new Date(b.recordedAt).getTime());
  const latest = ordered[ordered.length - 1];
  const latestAt = new Date(latest.recordedAt).getTime();
  const windowMs = method === "tcping" || method === "ping" ? 120_000 : 300_000;
  const recent = ordered.filter((row) => {
    const at = new Date(row.recordedAt).getTime();
    return Number.isFinite(at) && at >= latestAt - windowMs;
  });
  const selected = recent.length ? recent : [latest];
  const probeCount = selected.reduce((sum, row) => sum + Math.max(0, number(row.probeCount)), 0);
  const probeSuccesses = selected.reduce((sum, row) => sum + Math.max(0, number(row.probeSuccesses)), 0);
  const validLatencyRows = selected.filter((row) => number(row.probeSuccesses) > 0 && row.latencyMs !== null && row.latencyMs !== undefined);
  const latencyWeight = validLatencyRows.reduce((sum, row) => sum + number(row.probeSuccesses), 0);
  const latencySum = validLatencyRows.reduce((sum, row) => sum + number(row.latencyMs) * number(row.probeSuccesses), 0);
  const latencyMs = latencyWeight > 0 ? Math.round(latencySum / latencyWeight) : null;
  return {
    method,
    latencyMs,
    probeCount,
    probeSuccesses,
    failureRate: probeCount > 0 ? Math.max(0, (probeCount - probeSuccesses) / probeCount) : 0,
    recordedAt: Number.isFinite(latestAt) ? latestAt : null,
    minLatencyMs: validLatencyRows.length ? Math.min(...validLatencyRows.map((row) => number(row.minLatencyMs ?? row.latencyMs))) : null,
    maxLatencyMs: validLatencyRows.length ? Math.max(...validLatencyRows.map((row) => number(row.maxLatencyMs ?? row.latencyMs))) : null,
    fresh: Number.isFinite(latestAt) && Date.now() - latestAt <= Math.max(180_000, intervalSeconds * 3_000),
  };
}

function buildTopology(hosts: any[], rules: any[], groups: any[], services: any[], series: any[]) {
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
        if (service.method === "url") continue;
        const rows = seriesByServiceHost.get(number(service.id) + ":" + source.hostId) || [];
        let metric = summarizeProbeRows(rows, service.method === "ping" ? "ping" : "tcping", number(service.intervalSeconds) || 10);
        if (!metric && number(service.latest?.hostId) === source.hostId) {
          const latest = service.latest;
          metric = {
            method: service.method === "ping" ? "ping" : "tcping",
            latencyMs: latest.latencyMs == null ? null : number(latest.latencyMs),
            probeCount: number(latest.probeCount),
            probeSuccesses: number(latest.probeSuccesses),
            failureRate: number(latest.probeCount) > 0 ? (number(latest.probeCount) - number(latest.probeSuccesses)) / number(latest.probeCount) : 0,
            recordedAt: latest.recordedAt ? new Date(latest.recordedAt).getTime() : null,
            minLatencyMs: null,
            maxLatencyMs: null,
            fresh: latest.recordedAt ? Date.now() - new Date(latest.recordedAt).getTime() <= Math.max(180_000, number(service.intervalSeconds) * 3_000) : false,
          };
        }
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
      const recentMetrics = targetEdges.flatMap((edge) => edge.metrics).filter((metric) => metric.fresh);
      node.online = recentMetrics.length ? recentMetrics.some((metric) => metric.probeSuccesses > 0) : null;
    }
  }
  return { nodes: Array.from(nodes.values()), edges };
}

function autoLayout(nodes: TopologyNode[], edges: TopologyEdge[]) {
  const incoming = new Set(edges.map((edge) => edge.targetId));
  const outgoing = new Set(edges.map((edge) => edge.sourceId));
  const sources = nodes.filter((node) => outgoing.has(node.id) && !incoming.has(node.id));
  const relays = nodes.filter((node) => outgoing.has(node.id) && incoming.has(node.id));
  const targets = nodes.filter((node) => incoming.has(node.id) && !outgoing.has(node.id));
  const unlinked = nodes.filter((node) => !incoming.has(node.id) && !outgoing.has(node.id));
  const positions: Record<string, { x: number; y: number }> = {};
  const placeColumn = (items: TopologyNode[], x: number, top = 90, gap = 118) => {
    const totalHeight = Math.max(0, items.length - 1) * gap;
    const start = Math.max(top, (HEIGHT - totalHeight) / 2 - NODE_HEIGHT / 2);
    items.forEach((node, index) => { positions[node.id] = { x, y: start + index * gap }; });
  };
  placeColumn(sources, 70);
  placeColumn(relays, 565);
  placeColumn(targets, 1080);
  if (unlinked.length) {
    const gap = Math.min(250, (WIDTH - 160) / Math.max(1, unlinked.length));
    unlinked.forEach((node, index) => { positions[node.id] = { x: 70 + index * gap, y: HEIGHT - NODE_HEIGHT - 26 }; });
  }
  return positions;
}

function edgeTone(edge: TopologyEdge) {
  if (!edge.enabled) return "disabled";
  const metric = edge.metrics.find((item) => item.method === "tcping") || edge.metrics.find((item) => item.method === "ping");
  if (!metric || !metric.fresh) return "unknown";
  if (metric.probeCount > 0 && metric.probeSuccesses === 0) return "critical";
  if (metric.failureRate >= 0.1 || (metric.latencyMs !== null && metric.latencyMs >= 120)) return "critical";
  if (metric.failureRate >= 0.01 || (metric.latencyMs !== null && metric.latencyMs >= 60)) return "warning";
  return "normal";
}

function toneColor(tone: string) {
  if (tone === "critical") return "#ef4444";
  if (tone === "warning") return "#f59e0b";
  if (tone === "normal") return "#10b981";
  if (tone === "disabled") return "#64748b";
  return "#94a3b8";
}

function formatMetric(metric?: ProbeMetric) {
  if (!metric) return "暂无探测";
  if (metric.latencyMs === null) return metric.probeCount > 0 ? "探测失败" : "等待采样";
  return Math.round(metric.latencyMs) + " ms";
}

function formatDate(value?: number | null) {
  if (!value) return "暂无";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "暂无" : date.toLocaleString();
}

function SummaryCard({ label, value, hint, tone = "default" }: { label: string; value: string | number; hint: string; tone?: string }) {
  return (
    <Card className="border-border/50 bg-card/70">
      <CardContent className="p-3">
        <p className="text-xs text-muted-foreground">{label}</p>
        <p className={cn("mt-1 text-2xl font-semibold tabular-nums", tone === "good" && "text-emerald-500", tone === "bad" && "text-destructive")}>{value}</p>
        <p className="mt-1 text-[11px] text-muted-foreground">{hint}</p>
      </CardContent>
    </Card>
  );
}

export default function FxNetworkMonitorPage() {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const [rangeHours, setRangeHours] = useState(1);
  const [filter, setFilter] = useState<"all" | "warning" | "unknown">("all");
  const [selectedEdgeId, setSelectedEdgeId] = useState("");
  const [selectedNodeId, setSelectedNodeId] = useState("");
  const [manualPositions, setManualPositions] = useState<Record<string, { x: number; y: number }>>({});
  const [zoom, setZoom] = useState(1);

  const hostsQuery = trpc.hosts.options.useQuery(undefined, { staleTime: 15_000, refetchInterval: 30_000, refetchOnWindowFocus: false });
  const rulesQuery = trpc.rules.list.useQuery({ scope: "all" }, { staleTime: 10_000, refetchInterval: 30_000, refetchOnWindowFocus: false });
  const groupsQuery = trpc.forwardGroups.options.useQuery(undefined, { staleTime: 15_000, refetchInterval: 30_000, refetchOnWindowFocus: false });
  const servicesQuery = trpc.hosts.probeServices.useQuery(undefined, { staleTime: 5_000, refetchInterval: 10_000, refetchOnWindowFocus: false });
  const services = (servicesQuery.data || []) as any[];
  const serviceIds = useMemo(() => services.map((service) => number(service.id)).filter((id) => id > 0), [services]);
  const seriesQuery = trpc.hosts.probeServiceSeries.useQuery(
    { serviceIds, hours: rangeHours },
    { enabled: serviceIds.length > 0, staleTime: 5_000, refetchInterval: 10_000, refetchOnWindowFocus: false },
  );

  const hosts = (hostsQuery.data || []) as any[];
  const rules = (rulesQuery.data || []) as any[];
  const groups = (groupsQuery.data || []) as any[];
  const series = (seriesQuery.data || []) as any[];
  const topology = useMemo(
    () => buildTopology(hosts, rules, groups, services, series),
    [hosts, rules, groups, services, series],
  );
  const layout = useMemo(() => autoLayout(topology.nodes, topology.edges), [topology.nodes, topology.edges]);
  const positions = useMemo(() => ({ ...layout, ...manualPositions }), [layout, manualPositions]);
  const edges = useMemo(() => topology.edges.filter((edge) => {
    const tone = edgeTone(edge);
    if (filter === "warning") return tone === "warning" || tone === "critical";
    if (filter === "unknown") return tone === "unknown";
    return true;
  }), [topology.edges, filter]);
  const selectedEdge = topology.edges.find((edge) => edge.id === selectedEdgeId) || null;
  const selectedNode = topology.nodes.find((node) => node.id === selectedNodeId) || null;
  const onlineHosts = hosts.filter((host) => hostOnline(host) === true).length;
  const activeRules = rules.filter((rule) => rule.isEnabled !== false).length;
  const abnormalEdges = topology.edges.filter((edge) => edgeTone(edge) === "warning" || edgeTone(edge) === "critical").length;
  const probedEdges = topology.edges.filter((edge) => edge.metrics.length > 0).length;
  const isLoading = hostsQuery.isLoading || rulesQuery.isLoading || groupsQuery.isLoading;
  const hasError = hostsQuery.isError || rulesQuery.isError || groupsQuery.isError;

  const refreshAll = async () => {
    await Promise.all([hostsQuery.refetch(), rulesQuery.refetch(), groupsQuery.refetch(), servicesQuery.refetch(), seriesQuery.refetch()]);
  };

  const viewBoxWidth = WIDTH / zoom;
  const viewBoxHeight = HEIGHT / zoom;
  const viewBoxX = (WIDTH - viewBoxWidth) / 2;
  const viewBoxY = (HEIGHT - viewBoxHeight) / 2;
  const toSvgPoint = (event: React.PointerEvent<SVGGElement>) => {
    const rect = svgRef.current?.getBoundingClientRect();
    if (!rect) return { x: 0, y: 0 };
    return {
      x: viewBoxX + ((event.clientX - rect.left) / rect.width) * viewBoxWidth,
      y: viewBoxY + ((event.clientY - rect.top) / rect.height) * viewBoxHeight,
    };
  };

  const renderMetric = (metric?: ProbeMetric) => (
    <div className="rounded-lg border border-border/50 bg-background/60 p-3">
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm font-medium">{metric?.method === "ping" ? "ICMP Ping" : "TCPing"}</span>
        <Badge variant="outline" className={metric ? (metric.failureRate >= 0.1 ? "border-destructive/40 text-destructive" : "border-emerald-500/30 text-emerald-600") : ""}>{metric ? (metric.failureRate * 100).toFixed(2) + "% 失败" : "未配置"}</Badge>
      </div>
      <p className="mt-2 text-2xl font-semibold tabular-nums">{metric && !metric.fresh ? "数据过期 · " + formatMetric(metric) : formatMetric(metric)}</p>
      <div className="mt-1 grid grid-cols-2 gap-2 text-xs text-muted-foreground">
        <span>采样：{metric?.probeCount ?? 0}</span>
        <span>成功：{metric?.probeSuccesses ?? 0}</span>
        <span>最小：{metric?.minLatencyMs == null ? "-" : metric.minLatencyMs + " ms"}</span>
        <span>最大：{metric?.maxLatencyMs == null ? "-" : metric.maxLatencyMs + " ms"}</span>
      </div>
      <p className="mt-2 text-[11px] text-muted-foreground">最近采样：{formatDate(metric?.recordedAt)}</p>
      <p className="mt-1 text-[11px] text-muted-foreground">数据状态：{metric?.fresh ? "新鲜" : metric ? "已过期" : "暂无数据"}</p>
    </div>
  );

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 xl:flex-row xl:items-center xl:justify-between">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <Network className="h-5 w-5 text-primary" />
            <h2 className="text-xl font-semibold tracking-tight">FX Network Monitor</h2>
            <Badge variant="outline">v0.2.0</Badge>
          </div>
          <p className="mt-1 text-sm text-muted-foreground">基于 ForwardX 主机、转发规则、转发组及 Agent 探测数据生成的实时拓扑。</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => setManualPositions({})}><Maximize2 className="mr-1.5 h-4 w-4" />自动布局</Button>
          <Button variant="outline" size="sm" onClick={() => setZoom((value) => Math.max(0.75, Math.round((value - 0.1) * 10) / 10))}><ZoomOut className="h-4 w-4" /></Button>
          <Button variant="outline" size="sm" onClick={() => setZoom((value) => Math.min(1.35, Math.round((value + 0.1) * 10) / 10))}><ZoomIn className="h-4 w-4" /></Button>
          <Button size="sm" onClick={() => void refreshAll()} disabled={hostsQuery.isFetching || rulesQuery.isFetching || groupsQuery.isFetching}><RefreshCw className={cn("mr-1.5 h-4 w-4", (hostsQuery.isFetching || rulesQuery.isFetching || groupsQuery.isFetching) && "animate-spin")} />刷新</Button>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
        <SummaryCard label="ForwardX 主机" value={hosts.length} hint={onlineHosts + " 台在线"} tone="good" />
        <SummaryCard label="启用转发规则" value={activeRules} hint={"共 " + rules.length + " 条规则"} />
        <SummaryCard label="已有探测链路" value={probedEdges} hint={services.length + " 个探测服务"} tone="good" />
        <SummaryCard label="延迟告警链路" value={abnormalEdges} hint="按 60ms / 120ms 阈值分级" tone={abnormalEdges > 0 ? "bad" : "good"} />
      </div>

      <Card className="overflow-hidden border-border/50 bg-card/70">
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3 space-y-0 border-b border-border/40 px-4 py-3">
          <div>
            <CardTitle className="flex items-center gap-2 text-base"><Route className="h-4 w-4" />网络拓扑</CardTitle>
            <p className="mt-1 text-xs text-muted-foreground">拖动节点调整位置 · 点击连线查看探测详情</p>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {([{ value: "all", label: "全部链路" }, { value: "warning", label: "告警 / 异常" }, { value: "unknown", label: "暂无探测" }] as const).map((item) => (
              <Button key={item.value} size="sm" variant={filter === item.value ? "default" : "outline"} onClick={() => setFilter(item.value)}>{item.label}</Button>
            ))}
            <div className="mx-1 h-6 w-px bg-border" />
            {([{ value: 0.5, label: "30 分钟" }, { value: 1, label: "1 小时" }, { value: 6, label: "6 小时" }] as const).map((item) => (
              <Button key={item.value} size="sm" variant={rangeHours === item.value ? "default" : "outline"} onClick={() => setRangeHours(item.value)}>{item.label}</Button>
            ))}
          </div>
        </CardHeader>
        <CardContent className="p-0">
          <div className="relative h-[520px] overflow-auto bg-muted/10">
            {isLoading ? (
              <div className="flex h-full items-center justify-center text-sm text-muted-foreground"><Activity className="mr-2 h-4 w-4 animate-pulse" />正在读取 ForwardX 拓扑数据…</div>
            ) : hasError ? (
              <div className="flex h-full items-center justify-center text-sm text-destructive"><AlertTriangle className="mr-2 h-4 w-4" />读取主机、规则或转发组失败，请检查当前账号权限。</div>
            ) : (
              <svg ref={svgRef} viewBox={viewBoxX + " " + viewBoxY + " " + viewBoxWidth + " " + viewBoxHeight} className="h-full min-w-[900px] w-full touch-none" role="img" aria-label="ForwardX 网络拓扑">
                <defs>
                  <pattern id="fx-topology-grid" width="24" height="24" patternUnits="userSpaceOnUse">
                    <circle cx="2" cy="2" r="1" fill="hsl(var(--muted-foreground))" opacity="0.22" />
                  </pattern>
                  <marker id="fx-topology-arrow" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">
                    <path d="M0,0 L8,4 L0,8 z" fill="context-stroke" />
                  </marker>
                </defs>
                <rect x="0" y="0" width={WIDTH} height={HEIGHT} fill="url(#fx-topology-grid)" />
                {edges.map((edge) => {
                  const source = positions[edge.sourceId];
                  const target = positions[edge.targetId];
                  if (!source || !target) return null;
                  const x1 = source.x + NODE_WIDTH;
                  const y1 = source.y + NODE_HEIGHT / 2;
                  const x2 = target.x;
                  const y2 = target.y + NODE_HEIGHT / 2;
                  const bend = Math.max(70, Math.abs(x2 - x1) * 0.42);
                  const path = "M " + x1 + " " + y1 + " C " + (x1 + bend) + " " + y1 + ", " + (x2 - bend) + " " + y2 + ", " + x2 + " " + y2;
                  const tone = edgeTone(edge);
                  const color = toneColor(tone);
                  const active = selectedEdgeId === edge.id;
                  const midX = (x1 + x2) / 2;
                  const midY = (y1 + y2) / 2 - 14;
                  const tcp = edge.metrics.find((metric) => metric.method === "tcping");
                  const ping = edge.metrics.find((metric) => metric.method === "ping");
                  const label = [tcp ? "TCP " + formatMetric(tcp) : "", ping ? "ICMP " + formatMetric(ping) : ""].filter(Boolean).join(" · ") || edge.name;
                  return (
                    <g key={edge.id}>
                      <path d={path} fill="none" stroke="transparent" strokeWidth="18" className="cursor-pointer" onClick={() => { setSelectedEdgeId(edge.id); setSelectedNodeId(""); }} />
                      <path d={path} fill="none" stroke={color} strokeWidth={active ? 4 : 2.4} strokeDasharray={edge.enabled ? undefined : "7 6"} markerEnd="url(#fx-topology-arrow)" opacity={active ? 1 : 0.82} />
                      <g className="cursor-pointer" onClick={() => { setSelectedEdgeId(edge.id); setSelectedNodeId(""); }}>
                        <rect x={midX - 94} y={midY - 14} width="188" height="28" rx="14" fill="hsl(var(--card))" stroke={color} strokeOpacity="0.75" />
                        <text x={midX} y={midY + 4} textAnchor="middle" fontSize="11" fill="hsl(var(--foreground))">{label.length > 28 ? label.slice(0, 27) + "…" : label}</text>
                      </g>
                    </g>
                  );
                })}
                {topology.nodes.map((node) => {
                  const point = positions[node.id];
                  if (!point) return null;
                  const active = selectedNodeId === node.id;
                  const onlineColor = node.online === true ? "#10b981" : node.online === false ? "#ef4444" : "#94a3b8";
                  const roleLabel = node.role === "source" ? "入口 / 探测源" : node.role === "relay" ? "中转" : node.role === "target" ? "落地 / 目标" : "未关联主机";
                  return (
                    <g
                      key={node.id}
                      transform={"translate(" + point.x + "," + point.y + ")"}
                      className="cursor-grab active:cursor-grabbing"
                      onPointerDown={(event) => {
                        const p = toSvgPoint(event);
                        event.currentTarget.setPointerCapture(event.pointerId);
                        const offsetX = p.x - point.x;
                        const offsetY = p.y - point.y;
                        (event.currentTarget as any).dataset.dragOffset = offsetX + "," + offsetY;
                      }}
                      onPointerMove={(event) => {
                        if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
                        const p = toSvgPoint(event);
                        const offset = String((event.currentTarget as any).dataset.dragOffset || "0,0").split(",").map(Number);
                        setManualPositions((current) => ({ ...current, [node.id]: { x: Math.max(8, Math.min(WIDTH - NODE_WIDTH - 8, p.x - (offset[0] || 0))), y: Math.max(8, Math.min(HEIGHT - NODE_HEIGHT - 8, p.y - (offset[1] || 0))) } }));
                      }}
                      onPointerUp={(event) => { if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId); }}
                      onPointerCancel={(event) => { if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId); }}
                      onClick={() => { setSelectedNodeId(node.id); setSelectedEdgeId(""); }}
                    >
                      <rect width={NODE_WIDTH} height={NODE_HEIGHT} rx="14" fill="hsl(var(--card))" stroke={active ? "hsl(var(--primary))" : "hsl(var(--border))"} strokeWidth={active ? 2.5 : 1.2} />
                      <circle cx="18" cy="20" r="5" fill={node.kind === "external" && node.online === true ? "#10b981" : onlineColor} />
                      <text x="32" y="25" fontSize="14" fontWeight="600" fill="hsl(var(--foreground))">{node.name.length > 19 ? node.name.slice(0, 18) + "…" : node.name}</text>
                      <text x="16" y="49" fontSize="10.5" fill="hsl(var(--muted-foreground))">{roleLabel}</text>
                      <text x="16" y="69" fontSize="10.5" fill="hsl(var(--muted-foreground))">{node.address.length > 30 ? node.address.slice(0, 29) + "…" : node.address}</text>
                      <rect x={NODE_WIDTH - 58} y="8" width="48" height="18" rx="9" fill={node.online === true ? "#064e3b" : node.online === false ? "#7f1d1d" : "#334155"} opacity="0.9" />
                      <text x={NODE_WIDTH - 34} y="21" textAnchor="middle" fontSize="9" fill="#ffffff">{node.kind === "external" ? (node.online === true ? "可达" : "外部") : node.online === true ? "在线" : node.online === false ? "离线" : "未知"}</text>
                    </g>
                  );
                })}
                {!topology.edges.length && <text x={WIDTH / 2} y={HEIGHT / 2} textAnchor="middle" fill="hsl(var(--muted-foreground))" fontSize="16">暂无可绘制的转发规则</text>}
              </svg>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-4 border-t border-border/40 px-4 py-3 text-xs text-muted-foreground">
            <span className="flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-full bg-emerald-500" />正常（&lt;60ms）</span>
            <span className="flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-full bg-amber-500" />告警（≥60ms）</span>
            <span className="flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-full bg-red-500" />高延迟 / 失败（≥120ms）</span>
            <span className="ml-auto">探测数据过期后自动显示为未知 · 页面每 10～30 秒刷新</span>
          </div>
        </CardContent>
      </Card>

      {selectedEdge && (
        <Card className="border-primary/25 bg-card/80">
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-3">
            <CardTitle className="text-base">{selectedEdge.name}</CardTitle>
            <Badge variant="outline" className={cn(edgeTone(selectedEdge) === "critical" && "border-destructive/40 text-destructive", edgeTone(selectedEdge) === "warning" && "border-amber-500/40 text-amber-600", edgeTone(selectedEdge) === "normal" && "border-emerald-500/40 text-emerald-600")}>{edgeTone(selectedEdge) === "normal" ? "正常" : edgeTone(selectedEdge) === "warning" ? "延迟告警" : edgeTone(selectedEdge) === "critical" ? "高延迟 / 异常" : edgeTone(selectedEdge) === "disabled" ? "已停用" : "暂无探测数据"}</Badge>
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="grid gap-2 text-sm sm:grid-cols-2 xl:grid-cols-4">
              <div><p className="text-xs text-muted-foreground">转发来源</p><p className="font-medium">{topology.nodes.find((node) => node.id === selectedEdge.sourceId)?.name || "-"}</p></div>
              <div><p className="text-xs text-muted-foreground">目标节点</p><p className="font-medium">{topology.nodes.find((node) => node.id === selectedEdge.targetId)?.name || "-"}</p></div>
              <div><p className="text-xs text-muted-foreground">转发端口</p><p className="font-mono">{selectedEdge.sourcePort ?? "-"} → {selectedEdge.targetPort ?? "-"}</p></div>
              <div><p className="text-xs text-muted-foreground">转发组 / 成员</p><p className="font-medium">{selectedEdge.groupName || "未分组"} {selectedEdge.groupMode ? "· " + selectedEdge.groupMode : ""} {selectedEdge.memberPriority !== null ? "· " + selectedEdge.memberRole + " #" + selectedEdge.memberPriority : ""}</p></div>
            </div>
            <div className="grid gap-3 md:grid-cols-2">
              {renderMetric(selectedEdge.metrics.find((metric) => metric.method === "tcping"))}
              {renderMetric(selectedEdge.metrics.find((metric) => metric.method === "ping"))}
            </div>
          </CardContent>
        </Card>
      )}

      {selectedNode && (
        <Card className="border-primary/25 bg-card/80">
          <CardHeader><CardTitle className="text-base">{selectedNode.name}</CardTitle></CardHeader>
          <CardContent className="grid gap-3 text-sm sm:grid-cols-3">
            <div><p className="text-xs text-muted-foreground">节点地址</p><p className="break-all font-mono">{selectedNode.address}</p></div>
            <div><p className="text-xs text-muted-foreground">节点类型</p><p>{selectedNode.kind === "host" ? "ForwardX 主机" : "外部目标"}</p></div>
            <div><p className="text-xs text-muted-foreground">状态来源</p><p>{selectedNode.kind === "host" ? "ForwardX Agent 在线状态" : "由探测结果推断可达性"}</p></div>
          </CardContent>
        </Card>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>数据来源：ForwardX 主机、转发规则、转发组、主机探测服务。</span>
        <span>未探测链路显示“未知”，不会用主机在线状态伪造链路质量。</span>
      </div>
    </div>
  );
}
