import { useMemo, useRef, useState } from "react";
import { Activity, AlertTriangle, Maximize2, Network, RefreshCw, Route, ZoomIn, ZoomOut } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { trpc } from "@/lib/trpc";
import { cn } from "@/lib/utils";

import { useEffect } from "react";
import FxZstaticNodeCatalog from "./FxZstaticNodeCatalog";
import FxGuangdongProbeCard from "./FxGuangdongProbeCard";
import { buildGuangdongProbeTopology } from "./fxGuangdongTopologyModel";
import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { autoLayout, buildTopology, buildTrafficRateMap, directionSummaryLabel, directionTone, formatDate, formatMetric, formatTrafficRate, groupEdges, hostOnline, mergeNodeAliases, number, parseNodeAliases, representativeProbe, summarizeBundleTraffic, toneColor, trafficFlowSpec, trafficFlowTier, WIDTH, NODE_WIDTH, NODE_HEIGHT, type NodeAlias, type ProbeMetric } from "./fxNetworkMonitorModel";

const ALIAS_KEY = "fx-network-monitor.aliases.v1";
const POSITION_KEY = "fx-network-monitor.positions.v1";
const DEFAULT_NODE_ALIASES: NodeAlias[] = [
  { name: "新加坡 Data", hostName: "新加坡-data", addresses: ["sg.2635144.xyz", "82.109.96.25"] },
  { name: "美国·凤凰城", hostName: "美国-凤凰城", addresses: ["fhc.2635144.xyz"] },
];
const DEFAULT_ALIAS_TEXT = DEFAULT_NODE_ALIASES.map(item => [item.name, ...item.addresses].join(" | ")).join("\n");
type Positions = Record<string, { x: number; y: number }>;
function storedText(key: string) {
  try { return window.localStorage.getItem(key) || ""; } catch { return ""; }
}
function storedAliases() {
  try { return mergeNodeAliases(DEFAULT_NODE_ALIASES, parseNodeAliases(storedText(ALIAS_KEY))); }
  catch { return DEFAULT_NODE_ALIASES; }
}
function storedPositions(): Positions {
  try {
    const parsed = JSON.parse(storedText(POSITION_KEY) || "{}");
    return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, {x:number;y:number}] => {
      const point = entry[1] as any;
      return !!point && Number.isFinite(point.x) && Number.isFinite(point.y);
    }));
  } catch { return {}; }
}

export default function FxNetworkMonitorPage() {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const [rangeHours, setRangeHours] = useState(1);
  const [filter, setFilter] = useState<"all" | "warning" | "unknown">("all");
  const [selectedBundleId, setSelectedBundleId] = useState("");
  const [selectedNodeId, setSelectedNodeId] = useState("");
  const [manualPositions, setManualPositions] = useState<Positions>(storedPositions);
  const [aliases, setAliases] = useState<NodeAlias[]>(storedAliases);
  const [aliasDraft, setAliasDraft] = useState(() => storedText(ALIAS_KEY) || DEFAULT_ALIAS_TEXT);
  const [aliasMessage, setAliasMessage] = useState("");
  useEffect(() => {
    const timer = window.setTimeout(() => {
      try { window.localStorage.setItem(POSITION_KEY, JSON.stringify(manualPositions)); } catch { /* browser storage unavailable */ }
    }, 350);
    return () => window.clearTimeout(timer);
  }, [manualPositions]);
  const saveAliases = () => {
    try {
      const parsed = parseNodeAliases(aliasDraft);
      setAliases(mergeNodeAliases(DEFAULT_NODE_ALIASES, parsed));
      setSelectedBundleId("");
      setSelectedNodeId("");
      setManualPositions({});
      try {
        window.localStorage.setItem(ALIAS_KEY, aliasDraft);
        setAliasMessage("已保存到当前浏览器");
      } catch { setAliasMessage("已应用，但浏览器禁止持久化存储"); }
    } catch (error) { setAliasMessage(error instanceof Error ? error.message : "配置格式错误"); }
  };
  const [zoom, setZoom] = useState(1);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const timer = window.setInterval(() => setNow(Date.now()), 10_000); return () => window.clearInterval(timer); }, []);

  const hostsQuery = trpc.hosts.options.useQuery(undefined, { staleTime: 15_000, refetchInterval: 30_000, refetchOnWindowFocus: false });
  const rulesQuery = trpc.rules.list.useQuery({ scope: "all" }, { staleTime: 10_000, refetchInterval: 30_000, refetchOnWindowFocus: false });
  const trafficRuleIds = useMemo(() => Array.from(new Set(((rulesQuery.data || []) as any[])
    .map(rule => number(rule.forwardGroupRuleId) > 0 ? number(rule.forwardGroupRuleId) : number(rule.id))
    .filter(id => id > 0))), [rulesQuery.data]);
  const trafficQuery = trpc.fxNetworkMonitor.trafficSamples.useQuery(
    { ruleIds: trafficRuleIds, limit: 10 },
    { enabled: trafficRuleIds.length > 0, staleTime: 5_000, refetchInterval: 10_000, refetchOnWindowFocus: false },
  );
  const liveHostStatusQuery = trpc.fxNetworkMonitor.liveHostStatus.useQuery(undefined, {
    staleTime: 5_000, refetchInterval: 10_000, refetchOnWindowFocus: false,
  });
  const groupsQuery = trpc.forwardGroups.options.useQuery(undefined, { staleTime: 15_000, refetchInterval: 30_000, refetchOnWindowFocus: false });
  const servicesQuery = trpc.hosts.probeServices.useQuery(undefined, { staleTime: 5_000, refetchInterval: 10_000, refetchOnWindowFocus: false });
  const services = (servicesQuery.data || []) as any[];
  const serviceIds = useMemo(() => services.map((service) => number(service.id)).filter((id) => id > 0), [services]);
  const seriesQuery = trpc.hosts.probeServiceSeries.useQuery(
    { serviceIds, hours: rangeHours },
    { enabled: serviceIds.length > 0, staleTime: 5_000, refetchInterval: 10_000, refetchOnWindowFocus: false },
  );
  const guangdongQuery = trpc.fxNetworkMonitor.guangdongReference.useQuery(
    { hours: 24 },
    { staleTime: 15_000, refetchInterval: 30_000, refetchOnWindowFocus: false },
  );

  const liveHostsById = useMemo(
    () => new Map(((liveHostStatusQuery.data || []) as any[]).map(host => [number(host.id), host])),
    [liveHostStatusQuery.data],
  );
  const hosts = useMemo(
    () => ((hostsQuery.data || []) as any[]).map(host => {
      const live = liveHostsById.get(number(host.id));
      return live ? { ...host, isOnline: live.isOnline, lastHeartbeat: live.lastHeartbeat } : host;
    }),
    [hostsQuery.data, liveHostsById],
  );
  const rules = (rulesQuery.data || []) as any[];
  const groups = (groupsQuery.data || []) as any[];
  const series = (seriesQuery.data || []) as any[];
  const trafficRates = useMemo(
    () => buildTrafficRateMap((trafficQuery.data || []) as any[], now),
    [trafficQuery.data, now],
  );
  const guangdongTopology = useMemo(
    () => buildGuangdongProbeTopology(guangdongQuery.data, now),
    [guangdongQuery.data, now],
  );
  const topology = useMemo(
    () => buildTopology(hosts, rules, groups, services, series, now, rangeHours, aliases),
    [hosts, rules, groups, services, series, now, rangeHours, aliases],
  );
  const layout = useMemo(() => autoLayout(topology.nodes, topology.edges), [topology.nodes, topology.edges]);
  const positions = useMemo(() => {
    const result = { ...layout.positions };
    for (const [id, point] of Object.entries(manualPositions)) {
      if (!Object.prototype.hasOwnProperty.call(result, id)) continue;
      result[id] = { x: Math.max(8, Math.min(WIDTH - NODE_WIDTH - 8, point.x)),
        y: Math.max(8, Math.min(layout.height - NODE_HEIGHT - 8, point.y)) };
    }
    return result;
  }, [layout, manualPositions]);
  const bundles = useMemo(() => groupEdges(topology.edges, topology.directionProbes), [topology.edges, topology.directionProbes]);
  const edges = bundles.filter(bundle => {
    const tone = directionTone(bundle);
    if (filter === "warning") return tone === "warning" || tone === "critical";
    if (filter === "unknown") return tone === "unknown";
    return true;
  });
  const selectedNode = topology.nodes.find((node) => node.id === selectedNodeId) || null;
  const selectedBundle = bundles.find(bundle => bundle.id === selectedBundleId);
  const onlineHosts = hosts.filter((host) => hostOnline(host) === true).length;
  const activeRules = rules.filter((rule) => rule.isEnabled !== false).length;
  const abnormalEdges = bundles.filter(bundle => ["warning", "critical"].includes(directionTone(bundle))).length;
  const probedEdges = bundles.filter(bundle => bundle.probes.some(probe => (probe.metric?.probeCount ?? 0) > 0)).length;
  const unknownEdges = bundles.filter(bundle => directionTone(bundle) === "unknown").length;
  const guangdongSuccessEdges = guangdongTopology.edges.filter(edge => edge.status === "success").length;
  const hasProbeError = servicesQuery.isError || seriesQuery.isError || guangdongQuery.isError || trafficQuery.isError || liveHostStatusQuery.isError;
  const isLoading = hostsQuery.isLoading || rulesQuery.isLoading || groupsQuery.isLoading;
  const hasError = hostsQuery.isError || rulesQuery.isError || groupsQuery.isError;

  const refreshAll = async () => {
    await Promise.all([hostsQuery.refetch(), rulesQuery.refetch(), groupsQuery.refetch(), servicesQuery.refetch(), seriesQuery.refetch(), trafficQuery.refetch(), liveHostStatusQuery.refetch(), guangdongQuery.refetch()]);
  };

  const probeBandTop = layout.height + 24;
  const svgHeight = layout.height + 460;
  const viewBoxWidth = WIDTH / zoom;
  const viewBoxHeight = svgHeight / zoom;
  const viewBoxX = (WIDTH - viewBoxWidth) / 2;
  const viewBoxY = (svgHeight - viewBoxHeight) / 2;
  const toSvgPoint = (event: React.PointerEvent<SVGGElement>) => {
    const svg = svgRef.current;
    const matrix = svg?.getScreenCTM();
    if (!svg || !matrix) return { x: 0, y: 0 };
    const p = svg.createSVGPoint();
    p.x = event.clientX;
    p.y = event.clientY;
    return p.matrixTransform(matrix.inverse());
  };

  const renderMetric = (method: "tcping" | "ping", metric?: ProbeMetric) => (
    <div className="rounded-lg border border-border/50 bg-background/60 p-3">
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm font-medium">{method === "ping" ? "ICMP Ping" : "TCPing"}</span>
        <Badge variant="outline" className={metric ? (metric.failureRate >= 0.1 ? "border-destructive/40 text-destructive" : "border-emerald-500/30 text-emerald-600") : ""}>{metric && metric.probeCount > 0 ? (metric.failureRate * 100).toFixed(2) + (method === "ping" ? "% 丢包" : "% 失败") : "暂无样本"}</Badge>
      </div>
      <p className="mt-2 text-2xl font-semibold tabular-nums">{metric && !metric.fresh ? "数据过期 · " + formatMetric(metric) : formatMetric(metric)}</p>
      <div className="mt-1 grid grid-cols-2 gap-2 text-xs text-muted-foreground">
        <span>采样：{metric?.probeCount ?? 0}</span>
        <span>成功：{metric?.probeSuccesses ?? 0}</span>
        <span>最小：{metric?.minLatencyMs == null ? "-" : metric.minLatencyMs + " ms"}</span>
        <span>最大：{metric?.maxLatencyMs == null ? "-" : metric.maxLatencyMs + " ms"}</span>
      </div>
      <p className="mt-2 text-[11px] text-muted-foreground">最近采样：{formatDate(metric?.recordedAt)}</p>
      <p className="mt-1 text-[11px] text-muted-foreground">数据状态：{metric?.fresh && metric.recentCount > 0 ? "近期有上报" : metric ? "历史 / 已过期" : "暂无数据"} · 所选时间范围平均值</p>
      {!!metric?.points.length && <div className="mt-3 h-36 min-w-0"><ResponsiveContainer width="100%" height="100%"><LineChart data={metric.points}><CartesianGrid stroke="var(--border)" strokeDasharray="3 3" /><XAxis dataKey="at" type="number" domain={["dataMin", "dataMax"]} tick={{ fontSize: 10 }} tickFormatter={value => new Date(Number(value)).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })} /><YAxis width={44} tick={{fontSize: 10}} unit="ms" domain={[0, "auto"]}/><Tooltip labelFormatter={value => formatDate(Number(value))} /><Line type="linear" dataKey="latencyMs" name={method === "ping" ? "ICMP (ms)" : "TCP (ms)"} stroke={method === "ping" ? "#0284c7" : "#0d9488"} strokeWidth={2} dot={metric.points.length === 1} connectNulls={false} isAnimationActive={false} /></LineChart></ResponsiveContainer></div>}
    </div>
  );

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 xl:flex-row xl:items-center xl:justify-between">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <Network className="h-5 w-5 text-primary" />
            <h2 className="text-xl font-semibold tracking-tight">FX Network Monitor</h2>
            <Badge variant="outline">v0.3.2 · 流量动效与节点别名</Badge>
          </div>
          <p className="mt-1 text-sm text-muted-foreground">ForwardX VPS 原生规则流量驱动双向链路动画 · MY-NAS 广东三网参考探测独立标注。</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => setManualPositions({})}><Maximize2 className="mr-1.5 h-4 w-4" />自动布局</Button>
          <Button variant="outline" size="sm" onClick={() => setZoom((value) => Math.max(0.75, Math.round((value - 0.1) * 10) / 10))}><ZoomOut className="h-4 w-4" /></Button>
          <Button variant="outline" size="sm" onClick={() => setZoom((value) => Math.min(1.35, Math.round((value + 0.1) * 10) / 10))}><ZoomIn className="h-4 w-4" /></Button>
          <Button size="sm" onClick={() => void refreshAll()} disabled={hostsQuery.isFetching || rulesQuery.isFetching || groupsQuery.isFetching || guangdongQuery.isFetching}><RefreshCw className={cn("mr-1.5 h-4 w-4", (hostsQuery.isFetching || rulesQuery.isFetching || groupsQuery.isFetching || guangdongQuery.isFetching) && "animate-spin")} />刷新</Button>
        </div>
      </div>

      <div className="flex flex-wrap gap-x-5 gap-y-2 rounded-lg border border-border bg-card/70 px-4 py-2 text-sm">
        <span>主机 <b>{onlineHosts}/{hosts.length}</b> 在线</span><span>启用规则 <b>{activeRules}/{rules.length}</b></span><span>VPS 监控方向 <b>{bundles.length}</b></span><span>窗口内有样本 <b>{probedEdges}</b></span><span className={abnormalEdges ? "text-destructive" : ""}>VPS 失败告警 <b>{abnormalEdges}</b></span><span>广东参考链路 <b>{guangdongTopology.edges.length}</b></span><span className="text-muted-foreground">广东近期成功 <b>{guangdongSuccessEdges}/3</b></span><span className="text-muted-foreground">VPS 状态未知 <b>{unknownEdges}</b></span>
      </div>
      {hasProbeError && <p className="rounded border border-amber-500/50 p-2 text-sm">探测 API 请求失败，当前探测状态不能作为实时结果。</p>}
      <details className="rounded-lg border border-border bg-card/60 px-4 py-2 text-sm">
        <summary className="cursor-pointer font-medium">节点别名映射（{aliases.length} 组）</summary>
        <p className="mt-2 text-xs text-muted-foreground">将同一 VPS 的域名和 IP 合并为一个节点。每行：显示名称 | 地址1 | 地址2。默认映射：新加坡 Data、美国·凤凰城；自定义映射会覆盖相同地址。仅保存在当前浏览器，不写入 ForwardX 或 VPS。</p>
        <textarea className="mt-2 w-full rounded-md border border-border bg-background p-2 font-mono text-sm" rows={3} value={aliasDraft} onChange={event => setAliasDraft(event.target.value)} placeholder="落地A | a.example.test | 192.0.2.10"/>
        <div className="mt-2 flex items-center gap-3"><Button variant="outline" size="sm" onClick={saveAliases}>应用并保存</Button><span className="text-xs text-muted-foreground">{aliasMessage}</span></div>
      </details>

      <Card className="overflow-hidden border-border/50 bg-card/70">
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3 space-y-0 border-b border-border/40 px-4 py-3">
          <div>
            <CardTitle className="flex items-center gap-2 text-base"><Route className="h-4 w-4" />网络拓扑</CardTitle>
            <p className="mt-1 text-xs text-muted-foreground">拖动节点自动保存到当前浏览器 · 点击连线查看方向探测详情</p>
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
          <div className="relative min-h-[480px] overflow-auto bg-muted/10">
            {isLoading ? (
              <div className="flex h-full items-center justify-center text-sm text-muted-foreground"><Activity className="mr-2 h-4 w-4 animate-pulse" />正在读取 ForwardX 拓扑数据…</div>
            ) : hasError ? (
              <div className="flex h-full items-center justify-center text-sm text-destructive"><AlertTriangle className="mr-2 h-4 w-4" />读取主机、规则或转发组失败，请检查当前账号权限。</div>
            ) : (
              <svg ref={svgRef} viewBox={viewBoxX + " " + viewBoxY + " " + viewBoxWidth + " " + viewBoxHeight} className="block min-w-[1000px] w-full touch-none" style={{ height: Math.max(620, Math.round(svgHeight * 0.72)) }} role="img" aria-label="ForwardX VPS 转发拓扑与 MY-NAS 广东参考探测拓扑">
                <defs>
                  <pattern id="fx-topology-grid" width="24" height="24" patternUnits="userSpaceOnUse">
                    <circle cx="2" cy="2" r="1" fill="var(--muted-foreground)" opacity="0.22" />
                  </pattern>
                  <marker id="fx-topology-arrow" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">
                    <path d="M0,0 L8,4 L0,8 z" fill="context-stroke" />
                  </marker>
                </defs>
                <rect x="0" y="0" width={WIDTH} height={svgHeight} fill="url(#fx-topology-grid)" />
                <text x="48" y="35" fontSize="16" fontWeight="600" fill="var(--muted-foreground)">入口 / 探测源</text>
                {layout.hasRelays && <text x="594" y="35" fontSize="16" fontWeight="600" fill="var(--muted-foreground)">中转</text>}
                <text x="1140" y="35" fontSize="16" fontWeight="600" fill="var(--muted-foreground)">落地 / 目标</text>
                {layout.unlinkedCount > 0 && <g><line x1="36" x2={WIDTH - 36} y1={layout.unlinkedY - 12} y2={layout.unlinkedY - 12} stroke="var(--border)" strokeDasharray="6 5"/><text x="48" y={layout.unlinkedY + 12} fontSize="15" fill="var(--muted-foreground)">未关联转发规则的主机（{layout.unlinkedCount}）</text></g>}
                {edges.map((bundle) => {
                  const source = positions[bundle.sourceId];
                  const target = positions[bundle.targetId];
                  if (!source || !target) return null;
                  const sameSource = bundles.filter(item => item.sourceId === bundle.sourceId);
                  const sameTarget = bundles.filter(item => item.targetId === bundle.targetId);
                  const i = sameSource.findIndex(item => item.id === bundle.id);
                  const j = sameTarget.findIndex(item => item.id === bundle.id);
                  const forward = target.x >= source.x + NODE_WIDTH / 2;
                  const x1 = source.x + (forward ? NODE_WIDTH : 0);
                  const x2 = target.x + (forward ? 0 : NODE_WIDTH);
                  const y1 = source.y + NODE_HEIGHT / 2 + (i - (sameSource.length - 1) / 2) * Math.min(24, 64 / sameSource.length);
                  const y2 = target.y + NODE_HEIGHT / 2 + (j - (sameTarget.length - 1) / 2) * Math.min(16, 64 / sameTarget.length);
                  const bend = Math.max(70, Math.abs(x2 - x1) * 0.42);
                  const direction = forward ? 1 : -1;
                  const path = "M " + x1 + " " + y1 + " C " + (x1 + direction * bend) + " " + y1 + ", " + (x2 - direction * bend) + " " + y2 + ", " + x2 + " " + y2;
                  const color = toneColor(directionTone(bundle));
                  const active = bundle.id === selectedBundleId;
                  const sourceHostId = topology.nodes.find(node => node.id === bundle.sourceId)?.hostId || 0;
                  const flow = summarizeBundleTraffic(bundle, sourceHostId, trafficRates);
                  const inSpec = trafficFlowSpec(flow.inKbps);
                  const outSpec = trafficFlowSpec(flow.outKbps);
                  const flowActive = bundle.rules.some(rule => rule.enabled) && flow.recordedAt > 0 && (inSpec !== null || outSpec !== null);
                  const flowColor = directionTone(bundle) === "critical" ? "#ef4444" : directionTone(bundle) === "warning" ? "#f59e0b" : "#10b981";
                  const trafficLabel = flowActive ? " · ⇄ " + formatTrafficRate(flow.totalKbps) : "";
                  const flowTier = trafficFlowTier(flow.totalKbps);
                  const t = Math.min(0.45, Math.max(0.18, 145 / Math.max(1, Math.abs(x2 - x1))));
                  const midX = (1-t)**3*x1 + 3*(1-t)**2*t*(x1+direction*bend) + 3*(1-t)*t*t*(x2-direction*bend) + t**3*x2;
                  const midY = y1 + (y2-y1)*(3*t*t-2*t*t*t) + (i-(sameSource.length-1)/2)*18;
                  const label = directionSummaryLabel(bundle);
                  const select = () => { setSelectedBundleId(bundle.id); setSelectedNodeId(""); };
                  return <g key={bundle.id} role="button" tabIndex={0} aria-label={label} onKeyDown={event => { if (event.key === "Enter" || event.key === " ") {event.preventDefault(); select();} }}>
                    <title>{label + "\n" + bundle.rules.map(item => item.name).join("\n")}</title>
                    <path d={path} fill="none" stroke="transparent" strokeWidth="18" className="cursor-pointer" onClick={select}/>
                    <path d={path} fill="none" stroke={color} strokeWidth={flowTier === "heavy" ? 4 : flowTier === "med" ? 3.2 : active ? 3.4 : 2.3} strokeDasharray={directionTone(bundle) === "unknown" || directionTone(bundle) === "disabled" ? "6 5" : undefined} markerEnd="url(#fx-topology-arrow)" pointerEvents="none"/>
                    {flowActive && <g pointerEvents="none">
                      {inSpec && <circle r={inSpec.r} fill={flowColor} opacity={inSpec.op} style={{ filter: "drop-shadow(0 0 4px " + flowColor + ")" }}>
                        <animateMotion path={path} dur={inSpec.dur} keyPoints="0;1" keyTimes="0;1" calcMode="linear" repeatCount="indefinite"/>
                      </circle>}
                      {outSpec && <circle r={outSpec.r} fill="#38bdf8" opacity={outSpec.op} style={{ filter: "drop-shadow(0 0 4px #38bdf8)" }}>
                        <animateMotion path={path} dur={outSpec.dur} keyPoints="1;0" keyTimes="0;1" calcMode="linear" repeatCount="indefinite"/>
                      </circle>}
                    </g>}
                    <g className="cursor-pointer" onClick={select}>
                      <rect x={midX - 160} y={midY - 15} width="320" height="30" rx="10" fill="var(--card)" stroke={color} strokeOpacity="0.85"/>
                      <text x={midX} y={midY + 4} textAnchor="middle" fontSize="12" fontWeight="500" fill="var(--foreground)">{label + trafficLabel}</text>
                    </g>
                  </g>;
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
                        setManualPositions((current) => ({ ...current, [node.id]: { x: Math.max(8, Math.min(WIDTH - NODE_WIDTH - 8, p.x - (offset[0] || 0))), y: Math.max(8, Math.min(layout.height - NODE_HEIGHT - 8, p.y - (offset[1] || 0))) } }));
                      }}
                      onPointerUp={(event) => { if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId); }}
                      onPointerCancel={(event) => { if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId); }}
                      onClick={() => { setSelectedNodeId(node.id); setSelectedBundleId(""); }}
                    >
                      <rect width={NODE_WIDTH} height={NODE_HEIGHT} rx="14" fill="var(--card)" stroke={active ? "var(--primary)" : "var(--border)"} strokeWidth={active ? 2.5 : 1.2} />
                      <title>{node.name + "\n" + node.address}</title>
                      <circle cx="18" cy="24" r="5" fill={node.kind === "external" && node.online === true ? "#10b981" : onlineColor} />
                      <text x="32" y="29" fontSize="16" fontWeight="600" fill="var(--foreground)">{node.name.length > 14 ? node.name.slice(0, 13) + "…" : node.name}</text>
                      <text x="16" y="54" fontSize="13" fill="var(--muted-foreground)">{roleLabel}</text>
                      <text x="16" y="78" fontSize="12" fill="var(--muted-foreground)">{node.address.length > 30 ? node.address.slice(0, 29) + "…" : node.address}</text>
                      <rect x={NODE_WIDTH - 64} y="39" width="52" height="21" rx="10" fill={node.online === true ? "#064e3b" : node.online === false ? "#7f1d1d" : "#334155"} opacity="0.9" />
                      <text x={NODE_WIDTH - 38} y="54" textAnchor="middle" fontSize="12" fill="#ffffff">{node.kind === "external" ? (node.online === true ? "可达" : "未知") : node.online === true ? "在线" : node.online === false ? "离线" : "未知"}</text>
                    </g>
                  );
                })}
                <g aria-label="MY-NAS 到广东三网参考目标的出站探测">
                  <line x1="36" x2={WIDTH - 36} y1={probeBandTop} y2={probeBandTop} stroke="var(--border)" strokeDasharray="6 5" />
                  <text x="48" y={probeBandTop + 28} fontSize="16" fontWeight="600" fill="var(--foreground)">广东三网参考探测 · MY-NAS 出站</text>
                  <text x="48" y={probeBandTop + 50} fontSize="12" fill="var(--muted-foreground)">三条独立 TCP/80 测量方向；广东运营商标签仅描述参考目标，不代表电信 / 移动探测源</text>
                  {guangdongTopology.edges.map((edge, index) => {
                    const sourceX = 48;
                    const sourceY = probeBandTop + 156;
                    const targetX = 1140;
                    const targetY = probeBandTop + 36 + index * 120;
                    const x1 = sourceX + NODE_WIDTH;
                    const y1 = sourceY + NODE_HEIGHT / 2 + (index - 1) * 18;
                    const x2 = targetX;
                    const y2 = targetY + NODE_HEIGHT / 2;
                    const bend = Math.max(120, (x2 - x1) * 0.42);
                    const path = "M " + x1 + " " + y1 + " C " + (x1 + bend) + " " + y1 + ", " + (x2 - bend) + " " + y2 + ", " + x2 + " " + y2;
                    const color = edge.status === "success" ? "#10b981" : edge.status === "failed" ? "#ef4444" : edge.status === "stale" ? "#d97706" : "#94a3b8";
                    const visible = filter === "all" || (filter === "warning" && edge.status === "failed") || (filter === "unknown" && (edge.status === "unknown" || edge.status === "stale"));
                    if (!visible) return null;
                    const midX = (x1 + x2) / 2;
                    const midY = (y1 + y2) / 2;
                    return (
                      <g key={edge.id}>
                        <title>{edge.label + "\n方向：MY-NAS 出站 → " + (guangdongTopology.nodes.find(node => node.id === edge.targetId)?.name || "广东参考目标")}</title>
                        <path d={path} fill="none" stroke={color} strokeWidth="2.5" strokeDasharray={edge.status === "stale" || edge.status === "unknown" ? "6 5" : undefined} markerEnd="url(#fx-topology-arrow)" />
                        <rect x={midX - 155} y={midY - 15} width="310" height="30" rx="10" fill="var(--card)" stroke={color} strokeOpacity="0.85" />
                        <text x={midX} y={midY + 4} textAnchor="middle" fontSize="12" fontWeight="500" fill="var(--foreground)">{edge.label}</text>
                      </g>
                    );
                  })}
                  {(() => {
                    const source = guangdongTopology.nodes[0];
                    const pointY = probeBandTop + 156;
                    const statusColor = source.status === "sampling" ? "#10b981" : source.status === "stale" ? "#d97706" : "#94a3b8";
                    return (
                      <g>
                        <rect x="48" y={pointY} width={NODE_WIDTH} height={NODE_HEIGHT} rx="14" fill="var(--card)" stroke={statusColor} strokeWidth="1.8" />
                        <circle cx="66" cy={pointY + 24} r="5" fill={statusColor} />
                        <text x="80" y={pointY + 29} fontSize="16" fontWeight="600" fill="var(--foreground)">MY-NAS</text>
                        <text x="64" y={pointY + 54} fontSize="13" fill="var(--muted-foreground)">探测源 · 联通出口声明</text>
                        <text x="64" y={pointY + 78} fontSize="12" fill="var(--muted-foreground)">运营商归属未核验</text>
                        <rect x={48 + NODE_WIDTH - 78} y={pointY + 39} width="66" height="21" rx="10" fill={statusColor} opacity="0.95" />
                        <text x={48 + NODE_WIDTH - 45} y={pointY + 54} textAnchor="middle" fontSize="11" fill="#ffffff">{source.statusLabel}</text>
                      </g>
                    );
                  })()}
                  {guangdongTopology.nodes.slice(1).map((node, index) => {
                    const pointY = probeBandTop + 36 + index * 120;
                    const statusColor = node.status === "sampling" ? "#10b981" : node.status === "failed" ? "#ef4444" : node.status === "stale" ? "#d97706" : "#94a3b8";
                    const visible = filter === "all" || guangdongTopology.edges[index].status === "failed" && filter === "warning" || ["unknown", "stale"].includes(guangdongTopology.edges[index].status) && filter === "unknown";
                    return (
                      <g key={node.id} opacity={visible ? 1 : 0.55}>
                        <rect x="1140" y={pointY} width={NODE_WIDTH} height={NODE_HEIGHT} rx="14" fill="var(--card)" stroke={statusColor} strokeWidth="1.5" />
                        <circle cx="1158" cy={pointY + 24} r="5" fill={statusColor} />
                        <text x="1172" y={pointY + 29} fontSize="16" fontWeight="600" fill="var(--foreground)">{node.name}</text>
                        <text x="1156" y={pointY + 54} fontSize="13" fill="var(--muted-foreground)">Zstatic 参考目标 · TCP/80</text>
                        <text x="1156" y={pointY + 78} fontSize="12" fill="var(--muted-foreground)">{node.address.length > 30 ? node.address.slice(0, 29) + "…" : node.address}</text>
                        <rect x={1140 + NODE_WIDTH - 78} y={pointY + 39} width="66" height="21" rx="10" fill={statusColor} opacity="0.95" />
                        <text x={1140 + NODE_WIDTH - 45} y={pointY + 54} textAnchor="middle" fontSize="11" fill="#ffffff">{node.statusLabel}</text>
                      </g>
                    );
                  })}
                  <text x="48" y={probeBandTop + 414} fontSize="11" fill="var(--muted-foreground)">测量方向：MY-NAS → 广东参考目标 · TCP 握手耗时，不等同于广东运营商 → 海外 VPS 的链路质量</text>
                </g>
                {!topology.edges.length && <text x={WIDTH / 2} y={layout.height / 2} textAnchor="middle" fill="var(--muted-foreground)" fontSize="16">暂无可绘制的转发规则</text>}
              </svg>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-4 border-t border-border/40 px-4 py-3 text-xs text-muted-foreground">
            <span className="flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-full bg-emerald-500" />代表性 TCP 近期成功</span>
            <span className="flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-full bg-amber-500" />TCP 失败或 ICMP 丢包 ≥1%</span>
            <span className="flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-full bg-red-500" />TCP 失败率 ≥10%</span>
            <span className="flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-full bg-slate-400" />未探测 / 已过期 / 已停用</span>
            <span className="flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-full bg-emerald-500" />广东参考 TCP 成功</span>
            <span className="flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-full bg-amber-500" />广东数据过期</span>
            <span className="flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-full bg-red-500" />广东参考 TCP 失败</span>
            <span className="ml-auto">两类探测方向独立统计 · 不混算延迟</span>
          </div>
        </CardContent>
      </Card>

      {selectedBundle && (() => {
        const tcp = representativeProbe(selectedBundle, "tcping");
        const ping = representativeProbe(selectedBundle, "ping");
        const tone = directionTone(selectedBundle);
        const sourceName = topology.nodes.find(node => node.id === selectedBundle.sourceId)?.name || "未知来源";
        const targetName = topology.nodes.find(node => node.id === selectedBundle.targetId)?.name || "未知目标";
        return <Card className="border-primary/25 bg-card/80">
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-3">
            <CardTitle className="text-base">{sourceName} → {targetName}</CardTitle>
            <Badge variant="outline" className={cn(tone === "critical" && "border-destructive/40 text-destructive", tone === "warning" && "border-amber-500/40 text-amber-600", tone === "normal" && "border-emerald-500/40 text-emerald-600")}>{tone === "normal" ? "代表性 TCP 近期成功" : tone === "warning" ? "探测质量告警" : tone === "critical" ? "TCP 探测异常" : tone === "disabled" ? "已停用" : "状态未知 / 未测 / 已过期"}</Badge>
          </CardHeader>
          <CardContent className="space-y-3">
            <p className="text-xs text-muted-foreground">按方向匹配探测服务。TCP 仅代表被测端口；两种指标分别统计，数值为所选窗口平均值。存在多个同类型服务时优先展示近期失败率最高的服务。</p>
            <div className="grid gap-3 md:grid-cols-2">
              <div className="min-w-0"><p className="mb-1 text-xs text-muted-foreground">{tcp?.name || "未配置 TCP 探测服务"}</p>{renderMetric("tcping", tcp?.metric || undefined)}</div>
              <div className="min-w-0"><p className="mb-1 text-xs text-muted-foreground">{ping?.name || "未配置 ICMP 探测服务"}</p>{renderMetric("ping", ping?.metric || undefined)}</div>
            </div>
            <details className="rounded border border-border/50 p-3 text-sm">
              <summary className="cursor-pointer">关联转发规则（{selectedBundle.rules.length}）</summary>
              <div className="mt-2 space-y-1">{selectedBundle.rules.map(rule => <div key={rule.id} className="flex flex-wrap justify-between gap-2"><span>{rule.name}</span><span className="text-xs text-muted-foreground">{rule.groupName || "未分组"} {rule.memberRole} {rule.enabled ? "" : "· 已停用"}</span></div>)}</div>
            </details>
          </CardContent>
        </Card>;
      })()}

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

      <FxGuangdongProbeCard
        view={guangdongQuery.data}
        isLoading={guangdongQuery.isLoading}
        isError={guangdongQuery.isError}
        errorMessage={guangdongQuery.error?.message}
        isFetching={guangdongQuery.isFetching}
        onRefresh={() => void guangdongQuery.refetch()}
      />

      <FxZstaticNodeCatalog />

      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>数据来源：ForwardX 主机 / 规则 / 探测服务，以及 MY-NAS 独立出站 Worker。</span>
        <span>广东三网是参考目标；不代表电信 / 移动到海外 VPS 的链路质量。</span>
      </div>
    </div>
  );
}
