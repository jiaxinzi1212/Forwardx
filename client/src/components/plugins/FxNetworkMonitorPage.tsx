import { useMemo, useRef, useState } from "react";
import { Activity, AlertTriangle, Maximize2, Network, RefreshCw, Route, ZoomIn, ZoomOut } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { trpc } from "@/lib/trpc";
import { cn } from "@/lib/utils";

import { useEffect } from "react";
import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { autoLayout, buildTopology, bundleSummaryLabel, bundleTone, edgeTone, formatDate, formatMetric, groupEdges, hostOnline, number, preferredRule, toneColor, WIDTH, NODE_WIDTH, NODE_HEIGHT, type ProbeMetric } from "./fxNetworkMonitorModel";

export default function FxNetworkMonitorPage() {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const [rangeHours, setRangeHours] = useState(1);
  const [filter, setFilter] = useState<"all" | "warning" | "unknown">("all");
  const [selectedEdgeId, setSelectedEdgeId] = useState("");
  const [selectedNodeId, setSelectedNodeId] = useState("");
  const [manualPositions, setManualPositions] = useState<Record<string, { x: number; y: number }>>({});
  const [zoom, setZoom] = useState(1);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const timer = window.setInterval(() => setNow(Date.now()), 10_000); return () => window.clearInterval(timer); }, []);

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
    () => buildTopology(hosts, rules, groups, services, series, now, rangeHours),
    [hosts, rules, groups, services, series, now, rangeHours],
  );
  const layout = useMemo(() => autoLayout(topology.nodes, topology.edges), [topology.nodes, topology.edges]);
  const positions = useMemo(() => ({ ...layout.positions, ...manualPositions }), [layout, manualPositions]);
  const bundles = useMemo(() => groupEdges(topology.edges), [topology.edges]);
  const edges = bundles.filter(bundle => {
    const tone = bundleTone(bundle);
    if (filter === "warning") return tone === "warning" || tone === "critical";
    if (filter === "unknown") return tone === "unknown";
    return true;
  });
  const selectedEdge = topology.edges.find((edge) => edge.id === selectedEdgeId) || null;
  const selectedNode = topology.nodes.find((node) => node.id === selectedNodeId) || null;
  const selectedBundle = bundles.find(bundle => bundle.rules.some(rule => rule.id === selectedEdgeId));
  const onlineHosts = hosts.filter((host) => hostOnline(host) === true).length;
  const activeRules = rules.filter((rule) => rule.isEnabled !== false).length;
  const abnormalEdges = bundles.filter(bundle => ["warning", "critical"].includes(bundleTone(bundle))).length;
  const probedEdges = bundles.filter(bundle => bundle.rules.some(rule => rule.metrics.length > 0)).length;
  const unknownEdges = bundles.filter(bundle => bundleTone(bundle) === "unknown").length;
  const hasProbeError = servicesQuery.isError || seriesQuery.isError;
  const isLoading = hostsQuery.isLoading || rulesQuery.isLoading || groupsQuery.isLoading;
  const hasError = hostsQuery.isError || rulesQuery.isError || groupsQuery.isError;

  const refreshAll = async () => {
    await Promise.all([hostsQuery.refetch(), rulesQuery.refetch(), groupsQuery.refetch(), servicesQuery.refetch(), seriesQuery.refetch()]);
  };

  const viewBoxWidth = WIDTH / zoom;
  const viewBoxHeight = layout.height / zoom;
  const viewBoxX = (WIDTH - viewBoxWidth) / 2;
  const viewBoxY = (layout.height - viewBoxHeight) / 2;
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
      <p className="mt-1 text-[11px] text-muted-foreground">数据状态：{metric?.fresh ? "近期有上报" : metric ? "历史 / 已过期" : "暂无数据"} · 所选时间范围平均值</p>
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
            <Badge variant="outline">v0.2.0 · UI 修订 1</Badge>
          </div>
          <p className="mt-1 text-sm text-muted-foreground">基于 ForwardX 原生数据 · 主机在线、TCP 可达性与历史延迟分别展示。</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => setManualPositions({})}><Maximize2 className="mr-1.5 h-4 w-4" />自动布局</Button>
          <Button variant="outline" size="sm" onClick={() => setZoom((value) => Math.max(0.75, Math.round((value - 0.1) * 10) / 10))}><ZoomOut className="h-4 w-4" /></Button>
          <Button variant="outline" size="sm" onClick={() => setZoom((value) => Math.min(1.35, Math.round((value + 0.1) * 10) / 10))}><ZoomIn className="h-4 w-4" /></Button>
          <Button size="sm" onClick={() => void refreshAll()} disabled={hostsQuery.isFetching || rulesQuery.isFetching || groupsQuery.isFetching}><RefreshCw className={cn("mr-1.5 h-4 w-4", (hostsQuery.isFetching || rulesQuery.isFetching || groupsQuery.isFetching) && "animate-spin")} />刷新</Button>
        </div>
      </div>

      <div className="flex flex-wrap gap-x-5 gap-y-2 rounded-lg border border-border bg-card/70 px-4 py-2 text-sm">
        <span>主机 <b>{onlineHosts}/{hosts.length}</b> 在线</span><span>启用规则 <b>{activeRules}/{rules.length}</b></span><span>物理方向 <b>{bundles.length}</b></span><span>窗口内有样本 <b>{probedEdges}</b></span><span className={abnormalEdges ? "text-destructive" : ""}>失败告警 <b>{abnormalEdges}</b></span><span className="text-muted-foreground">状态未知 <b>{unknownEdges}</b></span>
      </div>
      {hasProbeError && <p className="rounded border border-amber-500/50 p-2 text-sm">探测 API 请求失败，当前探测状态不能作为实时结果。</p>}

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
          <div className="relative min-h-[480px] overflow-auto bg-muted/10">
            {isLoading ? (
              <div className="flex h-full items-center justify-center text-sm text-muted-foreground"><Activity className="mr-2 h-4 w-4 animate-pulse" />正在读取 ForwardX 拓扑数据…</div>
            ) : hasError ? (
              <div className="flex h-full items-center justify-center text-sm text-destructive"><AlertTriangle className="mr-2 h-4 w-4" />读取主机、规则或转发组失败，请检查当前账号权限。</div>
            ) : (
              <svg ref={svgRef} viewBox={viewBoxX + " " + viewBoxY + " " + viewBoxWidth + " " + viewBoxHeight} className="block min-w-[1000px] w-full touch-none" style={{ height: Math.max(500, Math.round(layout.height * 0.72)) }} role="img" aria-label="ForwardX 网络拓扑">
                <defs>
                  <pattern id="fx-topology-grid" width="24" height="24" patternUnits="userSpaceOnUse">
                    <circle cx="2" cy="2" r="1" fill="var(--muted-foreground)" opacity="0.22" />
                  </pattern>
                  <marker id="fx-topology-arrow" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">
                    <path d="M0,0 L8,4 L0,8 z" fill="context-stroke" />
                  </marker>
                </defs>
                <rect x="0" y="0" width={WIDTH} height={layout.height} fill="url(#fx-topology-grid)" />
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
                  const color = toneColor(bundleTone(bundle));
                  const active = bundle.rules.some(rule => rule.id === selectedEdgeId);
                  const t = Math.min(0.45, Math.max(0.18, 145 / Math.max(1, Math.abs(x2 - x1))));
                  const midX = (1-t)**3*x1 + 3*(1-t)**2*t*(x1+direction*bend) + 3*(1-t)*t*t*(x2-direction*bend) + t**3*x2;
                  const midY = y1 + (y2-y1)*(3*t*t-2*t*t*t) + (i-(sameSource.length-1)/2)*18;
                  const rule = preferredRule(bundle);
                  const label = bundleSummaryLabel(bundle);
                  const select = () => { setSelectedEdgeId(rule.id); setSelectedNodeId(""); };
                  return <g key={bundle.id} role="button" tabIndex={0} aria-label={label} onKeyDown={event => { if (event.key === "Enter" || event.key === " ") {event.preventDefault(); select();} }}>
                    <title>{bundle.rules.map(item => { const metric = item.metrics.find(value => value.method === "tcping" && value.probeCount > 0) || item.metrics.find(value => value.method === "ping" && value.probeCount > 0); return item.name + " (" + item.sourcePort + " → " + item.targetPort + "): " + (metric ? (metric.fresh ? "近期 " : "历史 ") + (metric.method === "ping" ? "ICMP " : "TCP ") + formatMetric(metric) : "暂无探测"); }).join("\n")}</title>
                    <path d={path} fill="none" stroke="transparent" strokeWidth="18" className="cursor-pointer" onClick={select}/>
                    <path d={path} fill="none" stroke={color} strokeWidth={active ? 4 : 2.3} strokeDasharray={bundleTone(bundle) === "unknown" || bundleTone(bundle) === "disabled" ? "6 5" : undefined} markerEnd="url(#fx-topology-arrow)" pointerEvents="none"/>
                    <g className="cursor-pointer" onClick={select}>
                      <rect x={midX - 115} y={midY - 15} width="230" height="30" rx="10" fill="var(--card)" stroke={color} strokeOpacity="0.85"/>
                      <text x={midX} y={midY + 4} textAnchor="middle" fontSize="13" fontWeight="500" fill="var(--foreground)">{label}</text>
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
                      onClick={() => { setSelectedNodeId(node.id); setSelectedEdgeId(""); }}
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
                {!topology.edges.length && <text x={WIDTH / 2} y={layout.height / 2} textAnchor="middle" fill="var(--muted-foreground)" fontSize="16">暂无可绘制的转发规则</text>}
              </svg>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-4 border-t border-border/40 px-4 py-3 text-xs text-muted-foreground">
            <span className="flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-full bg-emerald-500" />TCP 近期成功</span>
            <span className="flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-full bg-amber-500" />TCP 失败率 ≥1%</span>
            <span className="flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-full bg-red-500" />TCP 失败率 ≥10%</span>
            <span className="flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-full bg-slate-400" />未知 / 部分未测 / 已停用</span>
            <span className="ml-auto">延迟仅展示 · 不以统一延迟阈值判故障</span>
          </div>
        </CardContent>
      </Card>

      {selectedEdge && (
        <Card className="border-primary/25 bg-card/80">
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-3">
            <CardTitle className="text-base">{selectedEdge.name}</CardTitle>
            <Badge variant="outline" className={cn(edgeTone(selectedEdge) === "critical" && "border-destructive/40 text-destructive", edgeTone(selectedEdge) === "warning" && "border-amber-500/40 text-amber-600", edgeTone(selectedEdge) === "normal" && "border-emerald-500/40 text-emerald-600")}>{edgeTone(selectedEdge) === "normal" ? "TCP 探测成功" : edgeTone(selectedEdge) === "warning" ? "TCP 失败告警" : edgeTone(selectedEdge) === "critical" ? "TCP 失败异常" : edgeTone(selectedEdge) === "disabled" ? "已停用" : "状态未知 / 未测 / 数据过期"}</Badge>
          </CardHeader>
          <CardContent className="space-y-3">
            {selectedBundle && <div className="flex flex-wrap gap-2"><span className="self-center text-xs text-muted-foreground">同方向规则：</span>{selectedBundle.rules.map(rule => <Button key={rule.id} size="sm" variant={rule.id === selectedEdgeId ? "default" : "outline"} onClick={() => setSelectedEdgeId(rule.id)}>{rule.name} · {rule.sourcePort} → {rule.targetPort}</Button>)}</div>}
            <div className="grid gap-2 text-sm sm:grid-cols-2 xl:grid-cols-4">
              <div><p className="text-xs text-muted-foreground">转发来源</p><p className="font-medium">{topology.nodes.find((node) => node.id === selectedEdge.sourceId)?.name || "-"}</p></div>
              <div><p className="text-xs text-muted-foreground">目标节点</p><p className="font-medium">{topology.nodes.find((node) => node.id === selectedEdge.targetId)?.name || "-"}</p></div>
              <div><p className="text-xs text-muted-foreground">转发端口</p><p className="font-mono">{selectedEdge.sourcePort ?? "-"} → {selectedEdge.targetPort ?? "-"}</p></div>
              <div><p className="text-xs text-muted-foreground">转发组 / 成员</p><p className="font-medium">{selectedEdge.groupName || "未分组"} {selectedEdge.groupMode ? "· " + selectedEdge.groupMode : ""} {selectedEdge.memberPriority !== null ? "· " + selectedEdge.memberRole + " #" + selectedEdge.memberPriority : ""}</p></div>
            </div>
            <div className="grid gap-3 md:grid-cols-2">
              {renderMetric("tcping", selectedEdge.metrics.find((metric) => metric.method === "tcping"))}
              {renderMetric("ping", selectedEdge.metrics.find((metric) => metric.method === "ping"))}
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
        <span>主机离线不等于转发故障；TCP 端口探测不证明 UDP 或业务协议可用。</span>
      </div>
    </div>
  );
}
