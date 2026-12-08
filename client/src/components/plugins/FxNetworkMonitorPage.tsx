import { useMemo, useState } from "react";
import { Activity, AlertTriangle, Network, RefreshCw, Route } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { trpc } from "@/lib/trpc";
import { cn } from "@/lib/utils";

import { useEffect } from "react";
import FxMatureTopologyCanvas from "./FxMatureTopologyCanvas";
import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { buildTopology, buildTrafficRateMap, directionSummaryLabel, directionTone, formatDate, formatMetric, groupEdges, hostOnline, mergeNodeAliases, number, parseNodeAliases, representativeProbe, type NodeAlias, type ProbeMetric } from "./fxNetworkMonitorModel";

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
  const [resetLayoutKey, setResetLayoutKey] = useState(0);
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
  const groupsQuery = trpc.forwardGroups.options.useQuery(undefined, { staleTime: 15_000, refetchInterval: 30_000, refetchOnWindowFocus: false });
  const servicesQuery = trpc.hosts.probeServices.useQuery(undefined, { staleTime: 5_000, refetchInterval: 10_000, refetchOnWindowFocus: false });
  const services = (servicesQuery.data || []) as any[];
  const serviceIds = useMemo(() => services.map((service) => number(service.id)).filter((id) => id > 0), [services]);
  const seriesQuery = trpc.hosts.probeServiceSeries.useQuery(
    { serviceIds, hours: rangeHours },
    { enabled: serviceIds.length > 0, staleTime: 5_000, refetchInterval: 10_000, refetchOnWindowFocus: false },
  );

  // Host online state is read directly from the panel's native hosts.options API.
  const hosts = (hostsQuery.data || []) as any[];
  const rules = (rulesQuery.data || []) as any[];
  const groups = (groupsQuery.data || []) as any[];
  const series = (seriesQuery.data || []) as any[];
  const trafficRates = useMemo(
    () => buildTrafficRateMap((trafficQuery.data || []) as any[], now),
    [trafficQuery.data, now],
  );
  const topology = useMemo(
    () => buildTopology(hosts, rules, groups, services, series, now, rangeHours, aliases),
    [hosts, rules, groups, services, series, now, rangeHours, aliases],
  );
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
  const hasProbeError = servicesQuery.isError || seriesQuery.isError || trafficQuery.isError;
  const isLoading = hostsQuery.isLoading || rulesQuery.isLoading || groupsQuery.isLoading;
  const hasError = hostsQuery.isError || rulesQuery.isError || groupsQuery.isError;

  const refreshAll = async () => {
    await Promise.all([hostsQuery.refetch(), rulesQuery.refetch(), groupsQuery.refetch(), servicesQuery.refetch(), seriesQuery.refetch(), trafficQuery.refetch()]);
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
          <p className="mt-1 text-sm text-muted-foreground">ForwardX 原生主机、转发规则、实时流量与 TCP / ICMP 探针 · 多跳拓扑双向动态链路。</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => { setManualPositions({}); setResetLayoutKey(value => value + 1); }}>自动布局</Button>
          <Button size="sm" onClick={() => void refreshAll()} disabled={hostsQuery.isFetching || rulesQuery.isFetching || groupsQuery.isFetching || servicesQuery.isFetching || seriesQuery.isFetching || trafficQuery.isFetching}><RefreshCw className={cn("mr-1.5 h-4 w-4", (hostsQuery.isFetching || rulesQuery.isFetching || groupsQuery.isFetching || servicesQuery.isFetching || seriesQuery.isFetching || trafficQuery.isFetching) && "animate-spin")} />刷新</Button>
        </div>
      </div>

      <div className="flex flex-wrap gap-x-5 gap-y-2 rounded-lg border border-border bg-card/70 px-4 py-2 text-sm">
        <span>主机 <b>{onlineHosts}/{hosts.length}</b> 在线</span><span>启用规则 <b>{activeRules}/{rules.length}</b></span><span>转发方向 <b>{bundles.length}</b></span><span>探针有样本 <b>{probedEdges}</b></span><span className={abnormalEdges ? "text-destructive" : ""}>探测异常 <b>{abnormalEdges}</b></span><span className="text-muted-foreground">状态未知 <b>{unknownEdges}</b></span>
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
          {isLoading ? (
            <div className="flex h-[620px] items-center justify-center text-sm text-muted-foreground"><Activity className="mr-2 h-4 w-4 animate-pulse" />正在读取 ForwardX 拓扑数据…</div>
          ) : hasError ? (
            <div className="flex h-[620px] items-center justify-center text-sm text-destructive"><AlertTriangle className="mr-2 h-4 w-4" />读取主机、规则或转发组失败，请检查当前账号权限。</div>
          ) : (
            <FxMatureTopologyCanvas
              nodes={topology.nodes}
              bundles={edges}
              trafficRates={trafficRates}
              now={now}
              selectedBundleId={selectedBundleId}
              selectedNodeId={selectedNodeId}
              onSelectBundle={id => { setSelectedBundleId(id); setSelectedNodeId(""); }}
              onSelectNode={id => { setSelectedNodeId(id); setSelectedBundleId(""); }}
              manualPositions={manualPositions}
              setManualPositions={setManualPositions}
              resetLayoutKey={resetLayoutKey}
            />
          )}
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

      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>数据来源：当前 ForwardX 面板主机、转发规则、流量数据库及原生 TCP / ICMP 探针。</span>
        <span>节点在线状态直接使用 ForwardX 主机状态，不另建状态服务。</span>
      </div>
    </div>
  );
}
