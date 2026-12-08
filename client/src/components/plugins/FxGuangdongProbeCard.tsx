import { Activity, RefreshCw, ShieldAlert, Wifi, WifiOff } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";

function ms(value: number | null | undefined) {
  return value === null || value === undefined ? "—" : value.toFixed(2) + " ms";
}

function clock(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

import type { GuangdongProbeViewData } from "./fxGuangdongTopologyModel";

type Props = {
  view: GuangdongProbeViewData | undefined;
  isLoading: boolean;
  isError: boolean;
  errorMessage?: string;
  isFetching: boolean;
  onRefresh: () => void;
};

export default function FxGuangdongProbeCard({ view, isLoading, isError, errorMessage, isFetching, onRefresh }: Props) {
  const targets = view?.latest?.targets || [];
  const latestAt = view?.latest?.observedAt;

  return (
    <Card className="border-border/70">
      <CardHeader className="flex flex-row items-center justify-between gap-3 space-y-0">
        <div className="space-y-1">
          <CardTitle className="flex items-center gap-2 text-base"><Activity className="h-4 w-4"/>广东三网探测详情</CardTitle>
          <p className="text-xs text-muted-foreground">与上方拓扑中的 MY-NAS 出站参考链路对应 · TCP IPv4 握手</p>
        </div>
        <Button size="icon" variant="outline" onClick={onRefresh} disabled={isFetching} aria-label="刷新广东探测数据">
          <RefreshCw className={"h-4 w-4 " + (isFetching ? "animate-spin" : "")}/>
        </Button>
      </CardHeader>
      <CardContent className="space-y-3">
        {isLoading && <p className="text-sm text-muted-foreground">正在读取 NAS 探测记录…</p>}
        {isError && <p className="text-sm text-destructive">读取探测数据失败：{(errorMessage || "未知错误")}</p>}
        {!isLoading && !isError && !view?.available && (
          <div className="flex items-start gap-2 rounded-md border border-amber-500/30 bg-amber-500/5 p-3 text-sm">
            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-600"/>
            <div><p className="font-medium">尚未接入 NAS 探测数据目录</p><p className="mt-1 text-xs text-muted-foreground">需要在测试面板容器中以只读方式挂载 Worker 的 data 目录。{view?.reason === "not_mounted" ? "当前容器没有该挂载。" : ""}</p></div>
          </div>
        )}
        {view?.available && (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs text-muted-foreground"><Wifi className="h-3.5 w-3.5"/>来源：{view.sourceLabel}</div>
              <Badge variant="outline" className="border-amber-500/40 text-amber-600">运营商归属未核验</Badge>
            </div>
            <div className="grid gap-2 sm:grid-cols-3">
              {targets.map(target => (
                <div key={target.id} className="rounded-lg border border-border/70 p-3">
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-sm font-medium">{target.label}</p>
                    <Badge variant="outline" className={target.status === "ok" ? "border-emerald-500/40 text-emerald-600" : "border-destructive/40 text-destructive"}>
                      {target.status === "ok" ? <><Wifi className="mr-1 h-3 w-3"/>成功</> : <><WifiOff className="mr-1 h-3 w-3"/>失败</>}
                    </Badge>
                  </div>
                  <p className="mt-2 text-2xl font-semibold tabular-nums">{ms(target.tcpConnectMs)}</p>
                  <p className="mt-1 text-xs text-muted-foreground">DNS {ms(target.dnsMs)}</p>
                  <p className="mt-1 truncate font-mono text-[10px] text-muted-foreground">{target.targetIp || target.targetHost}</p>
                </div>
              ))}
            </div>
            <div className="flex flex-wrap justify-between gap-2 text-xs text-muted-foreground">
              <span>历史样本：{view.sampleCount} 条 · 最近 24 小时</span>
              <span>最近采样：{latestAt ? clock(latestAt) : "—"}</span>
            </div>
            {view.history.length > 1 && (
              <div className="h-64 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <LineChart data={view.history} margin={{ top: 8, right: 12, left: 0, bottom: 2 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke="var(--border)"/>
                    <XAxis dataKey="observedAt" tickFormatter={(value) => new Date(value).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })} minTickGap={28}/>
                    <YAxis unit=" ms" width={68} domain={["auto", "auto"]}/>
                    <Tooltip labelFormatter={(value) => clock(String(value))} formatter={(value) => ms(typeof value === "number" ? value : null)}/>
                    <Line type="monotone" dataKey="telecomMs" name="广东电信" stroke="#ef4444" strokeWidth={2} dot={false} connectNulls={false}/>
                    <Line type="monotone" dataKey="unicomMs" name="广东联通" stroke="#2563eb" strokeWidth={2} dot={false} connectNulls={false}/>
                    <Line type="monotone" dataKey="mobileMs" name="广东移动" stroke="#10b981" strokeWidth={2} dot={false} connectNulls={false}/>
                  </LineChart>
                </ResponsiveContainer>
              </div>
            )}
            {view.invalidRecords > 0 && <p className="text-xs text-amber-600">有 {view.invalidRecords} 条无效或不完整记录未纳入统计。</p>}
          </>
        )}
        <p className="text-[11px] text-muted-foreground">注意：这是 MY-NAS 当前出站网络到三条广东参考地址的 TCP 连接测试，不代表电信 / 移动用户到海外 VPS 的网络质量；DNS 与 TCP 耗时分开统计。</p>
      </CardContent>
    </Card>
  );
}
