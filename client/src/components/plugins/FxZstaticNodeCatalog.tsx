import { useMemo, useState } from "react";
import { ExternalLink, FileInput, Search, ShieldAlert } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { parseZstaticNodeCatalog, filterZstaticNodes, type ZstaticCarrier, type ZstaticIpFamily, type ZstaticReferenceNode } from "./fxZstaticNodeCatalog";

export default function FxZstaticNodeCatalog() {
  const [raw, setRaw] = useState("");
  const [nodes, setNodes] = useState<ZstaticReferenceNode[]>([]);
  const [message, setMessage] = useState("");
  const [warnings, setWarnings] = useState<string[]>([]);
  const [carrier, setCarrier] = useState<ZstaticCarrier | "all">("all");
  const [family, setFamily] = useState<ZstaticIpFamily | "all">("all");
  const [query, setQuery] = useState("");
  const filtered = useMemo(() => filterZstaticNodes(nodes, { carrier, family, query }), [nodes, carrier, family, query]);
  const counts = useMemo(() => ({
    telecom: nodes.filter(node => node.carrier === "telecom").length,
    unicom: nodes.filter(node => node.carrier === "unicom").length,
    mobile: nodes.filter(node => node.carrier === "mobile").length,
    other: nodes.filter(node => node.carrier === "other").length,
  }), [nodes]);

  const parse = () => {
    try {
      const result = parseZstaticNodeCatalog(raw);
      setNodes(result.nodes);
      setWarnings(result.warnings);
      setMessage("已解析 " + result.nodes.length + " 个参考目标；来源格式：" + (result.format === "zstatic-json" ? "JSON" : "页面文本"));
    } catch (error) {
      setNodes([]);
      setWarnings([]);
      setMessage(error instanceof Error ? error.message : "解析失败");
    }
  };

  return (
    <Card className="border-border/70">
      <CardHeader className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="flex items-center gap-2 text-base"><FileInput className="h-4 w-4" />Zstatic 三网参考节点库</CardTitle>
          <a href="https://www.zstaticcdn.com/" target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-xs text-primary hover:underline">打开官方节点目录 <ExternalLink className="h-3 w-3" /></a>
        </div>
        <p className="text-xs text-muted-foreground">导入官方页面复制文本或兼容 JSON，按地区、运营商和 IP 协议筛选。这里的节点是参考目标，不是电信 / 联通 / 移动的探测来源。</p>
      </CardHeader>
      <CardContent className="space-y-3">
        <textarea
          value={raw}
          onChange={event => setRaw(event.target.value)}
          rows={5}
          maxLength={1_000_000}
          spellCheck={false}
          placeholder={"把 Zstatic 节点查询页面的节点列表复制到这里，或粘贴 nodes_v4 / nodes_v6 JSON。\n\n示例：\n河北\n电信 he-ct-v4.ip.zstaticcdn.com:80\n联通 he-cu-v4.ip.zstaticcdn.com:80\n移动 he-cm-v4.ip.zstaticcdn.com:80"}
          className="w-full rounded-md border border-input bg-background px-3 py-2 font-mono text-xs shadow-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
        />
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" onClick={parse}>解析并预览</Button>
          <Button size="sm" variant="outline" onClick={() => { setRaw(""); setNodes([]); setWarnings([]); setMessage(""); }}>清空</Button>
          <span className="text-xs text-muted-foreground">{message}</span>
        </div>
        {nodes.length > 0 && (
          <>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              <div className="rounded-md border p-2"><p className="text-xs text-muted-foreground">参考目标</p><p className="text-xl font-semibold">{nodes.length}</p></div>
              <div className="rounded-md border p-2"><p className="text-xs text-muted-foreground">电信</p><p className="text-xl font-semibold">{counts.telecom}</p></div>
              <div className="rounded-md border p-2"><p className="text-xs text-muted-foreground">联通</p><p className="text-xl font-semibold">{counts.unicom}</p></div>
              <div className="rounded-md border p-2"><p className="text-xs text-muted-foreground">移动</p><p className="text-xl font-semibold">{counts.mobile}</p></div>
            </div>
            {warnings.length > 0 && <div className="space-y-1 rounded-md border border-amber-500/30 bg-amber-500/5 p-3 text-xs text-amber-700 dark:text-amber-300">{warnings.map((warning, index) => <p key={index}>• {warning}</p>)}</div>}
            <div className="flex flex-wrap gap-2">
              <select value={carrier} onChange={event => setCarrier(event.target.value as ZstaticCarrier | "all")} className="h-9 rounded-md border border-input bg-background px-2 text-sm">
                <option value="all">全部运营商</option><option value="telecom">电信</option><option value="unicom">联通</option><option value="mobile">移动</option><option value="other">其他</option>
              </select>
              <select value={family} onChange={event => setFamily(event.target.value as ZstaticIpFamily | "all")} className="h-9 rounded-md border border-input bg-background px-2 text-sm">
                <option value="all">全部协议</option><option value="ipv4">IPv4</option><option value="ipv6">IPv6</option><option value="unknown">未知</option>
              </select>
              <div className="relative min-w-[180px] flex-1">
                <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground"/>
                <input value={query} onChange={event => setQuery(event.target.value)} placeholder="搜索省份、地址、ASN" className="h-9 w-full rounded-md border border-input bg-background pl-9 pr-3 text-sm"/>
              </div>
            </div>
            <div className="overflow-x-auto rounded-md border">
              <table className="w-full min-w-[680px] text-left text-xs">
                <thead className="bg-muted/60 text-muted-foreground"><tr><th className="px-3 py-2">地区</th><th className="px-3 py-2">运营商标签</th><th className="px-3 py-2">协议</th><th className="px-3 py-2">参考地址</th><th className="px-3 py-2">ASN</th><th className="px-3 py-2">状态</th></tr></thead>
                <tbody>{filtered.map(node => <tr key={node.id} className="border-t"><td className="px-3 py-2">{node.location}</td><td className="px-3 py-2">{node.carrierLabel}</td><td className="px-3 py-2">{node.family.toUpperCase()}</td><td className="px-3 py-2 font-mono">{node.hostname}:{node.port}</td><td className="px-3 py-2">{node.asn || "—"}</td><td className="px-3 py-2"><Badge variant="outline">未探测</Badge></td></tr>)}</tbody>
              </table>
              {filtered.length === 0 && <p className="p-4 text-center text-xs text-muted-foreground">没有符合筛选条件的节点</p>}
            </div>
          </>
        )}
        <div className="flex items-start gap-2 rounded-md border border-amber-500/30 bg-amber-500/5 p-3 text-xs text-muted-foreground">
          <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-600"/>
          <p>仅供个人测试与研究参考。节点名称不保证实际运营商接入属性；当前版本只导入和筛选，不会自动 Ping、TCPing，也不会写入 ForwardX 或创建探测任务。</p>
        </div>
      </CardContent>
    </Card>
  );
}
