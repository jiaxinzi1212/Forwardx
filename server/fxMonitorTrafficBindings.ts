/** Layout bindings refer only to native runtime identities. Missing samples do
 * not invalidate a binding; changing host display names does not change keys. */
export type TrafficSource = { key: string; aliases?: string[]; kind: "rule" | "host"; hostId: number; ruleId?: number; targetIp?: string; targetPort?: number; from: string; to?: string; label: string };
export type TrafficScope = "link" | "upstream-reference" | "host-reference";
const targetAddress=(value: unknown)=>String(value||"").trim().toLowerCase().replace(/^\[|\]$/g,"").replace(/\.$/,"");
export function resolveTrafficSource(key: unknown, sources: TrafficSource[]) {
  return sources.find(s => s.key === key || s.aliases?.includes(String(key)))
    || sources.find(s => s.ruleId === Number(String(key).match(/^rule_(\d+)@[^\r\n]+$/)?.[1]));
}
function upstream(from: string, to: string, graph: any[]) {
  const seen = new Set([from]), queue = [from];
  for (let i = 0; i < queue.length && i < 512; i++) {
    for (const e of graph.filter(e => e.from === queue[i])) {
      if (e.to === to) return true;
      if (!seen.has(e.to)) { seen.add(e.to); queue.push(e.to); }
    }
  }
  return false;
}
export function trafficBinding(edge: any, raw: any, sources: TrafficSource[], graph: any[], probes: any[]) {
  if (!raw?.trafficKey) return null;
  const source = resolveTrafficSource(raw.trafficKey, sources);
  if (!source) return null;
  const p = probes.find(p => p.key === edge.probeKey);
  const isOwn = source.kind === "rule" && source.from === edge.from && source.to === edge.to &&
    (edge.businessRules?.some((r: any) => r.id === source.ruleId) ||
      (p?.method === "tcping" && p.businessMatched && (p.rules?.some((r: any) => r.id === source.ruleId)
        || (targetAddress(p.targetIp) === targetAddress(source.targetIp) && Number(p.targetPort) === source.targetPort))));
  // Only a rule explicitly attached to this endpoint is a measured link. A
  // same-host aggregate or an upstream counter can only be a reference.
  const scope: TrafficScope | null = isOwn ? "link" : source.kind === "host" && source.from === edge.from ? "host-reference"
    : source.kind === "rule" && source.to !== edge.to && (source.to === edge.from || upstream(source.to!, edge.from, graph)) ? "upstream-reference" : null;
  if (!scope || (raw.trafficScope && raw.trafficScope !== scope)) return null;
  return { trafficKey: source.key, trafficScope: scope };
}
export function trafficSources(snapshot: any): TrafficSource[] {
  const rules = snapshot.runtimeRules.filter((r: any) => !r.isForwardGroupTemplate && !r.pendingDelete);
  return [...rules.map((r: any) => {
    const hostId = Number(r.hostId), ruleId = Number(r.id);
    const e = snapshot.edges.find((e: any) => e.businessRules?.some((b: any) => b.id === ruleId));
    return {key: `rule_${ruleId}@host-${hostId}`, aliases: [`rule_${ruleId}@${snapshot.hostNameById.get(hostId)}`],
      kind: "rule" as const, hostId, ruleId, targetIp: r.targetIp, targetPort: Number(r.targetPort), from: `host-${hostId}`, to: e?.to,
      label: `${snapshot.hostNameById.get(hostId) || "主机 #"+hostId} · ${r.name || "未命名规则"} · 规则 #${ruleId} · 入口端口 ${r.sourcePort} → ${r.targetIp}:${r.targetPort} · ${String(r.protocol).toUpperCase()}`};
  }), ...snapshot.hosts.map((h: any) => ({key: `HOST@${h.id}`, kind: "host" as const, hostId: Number(h.id),
    from: `host-${h.id}`, label: `${h.name} · 整机流量参考`}))];
}
