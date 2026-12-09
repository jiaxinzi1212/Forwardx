import { createHash } from "node:crypto";

export type MonitorState = "good" | "warn" | "bad" | "warming" | "unknown" | "display";
export type MonitorRow = { id?: number; recordedAt: unknown; latencyMs: number | null; probeCount?: number; probeSuccesses?: number; isTimeout?: unknown; healthStatus?: string; healthPending?: unknown; ruleId?: number; hostId?: number; serviceId?: number };
export const NATIVE_RULE_MAX_AGE_SECONDS = 390; // Five-minute report gate plus transport/scheduler allowance.
export const address = (v: unknown) => String(v ?? "").trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
export function seconds(v: unknown): number {
  if (v instanceof Date) return Math.floor(v.getTime() / 1000);
  if (typeof v === "string" && v && !Number.isFinite(Number(v))) return Math.floor(Date.parse(v) / 1000) || 0;
  const n = Number(v); return Number.isFinite(n) ? Math.floor(n > 10_000_000_000 ? n / 1000 : n) : 0;
}
const enabled = (v: unknown) => v !== false && v !== 0;
export const digest = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex").slice(0, 16);
export const validProbeObservation = (r: MonitorRow) => !(Number.isInteger(r.probeSuccesses)
  && ((r.probeSuccesses === 0 && !r.isTimeout) || (Number(r.probeSuccesses)>0 && !!r.isTimeout)));
export function serviceFingerprint(s: any) {
  return digest([Number(s.id), Number(s.userId), s.method, address(s.targetIp), Number(s.targetPort || 0), s.hostScope,
    s.hostIds, s.excludeHostIds, Number(s.intervalSeconds), enabled(s.isEnabled), seconds(s.updatedAt)]);
}
export function serviceApplies(s: any, hostId: number) {
  if (!enabled(s.isEnabled)) return false;
  const ids = (v: any) => Array.isArray(v) ? v.map(Number) : String(v || "").split(",").filter(Boolean).map(Number);
  return s.hostScope === "specific" ? ids(s.hostIds).includes(hostId) : s.hostScope === "exclude" ? !ids(s.excludeHostIds).includes(hostId) : true;
}
export function exclusiveTopologyService(s: any, userId: number, hostId: number) {
  return !!s && Number(s.userId) === userId && String(s.name).startsWith("[FX拓扑] ") && s.hostScope === "specific"
    && Array.isArray(s.hostIds) && s.hostIds.length === 1 && Number(s.hostIds[0]) === hostId
    && (!s.excludeHostIds || s.excludeHostIds.length === 0) && ["ping", "tcping"].includes(s.method);
}
export function runtimeRuleProbes(rules: any[]) {
  const endpoints = new Map<string, any>();
  for (const r of rules) {
    const target = address(r.targetIp), port = Number(r.targetPort), hostId = Number(r.hostId);
    if (!Number(r.id) || !hostId || !target || ["0.0.0.0", "::"].includes(target) || !Number.isInteger(port) || port < 1 || port > 65535
      || r.isForwardGroupTemplate === true || r.isForwardGroupTemplate === 1 || !enabled(r.isEnabled) || !enabled(r.isRunning)
      || r.pendingDelete === true || r.pendingDelete === 1) continue;
    const protocol = String(r.protocol || "tcp").toLowerCase();
    // A UDP-only rule's historical ping is not a business TCP measurement.
    if (!["tcp", "both"].includes(protocol) || r.tunnelId) continue;
    const identity = JSON.stringify([hostId, target, port, "tcp"]);
    const publicRule = { id: Number(r.id), parentId: Number(r.forwardGroupRuleId || 0), hostId,
      sourcePort: Number(r.sourcePort), targetIp: String(r.targetIp).trim(), targetPort: port, protocol,
      name: String(r.name || ""), since: Math.max(seconds(r.createdAt), seconds(r.updatedAt)) };
    if (!endpoints.has(identity)) endpoints.set(identity, { hostId, targetIp: publicRule.targetIp, targetPort: port, rules: [] });
    endpoints.get(identity).rules.push(publicRule);
  }
  return [...endpoints.values()].map(p => {
    p.rules.sort((a: any, b: any) => a.id - b.id);
    return { ...p, key: `fx-rule-${p.rules[0].id}-h${p.hostId}-${digest([p.hostId, address(p.targetIp), p.targetPort, "tcp", p.rules.map((r: any) => [r.id, r.since])])}`,
      ruleIds: p.rules.map((r: any) => r.id), source: "native-rule", method: "tcping", mode: "tcp_only", interval: 30,
      maxAgeSeconds: NATIVE_RULE_MAX_AGE_SECONDS, protocol: p.rules.some((r: any) => r.protocol === "both") ? "both" : "tcp",
      udpVerified: false, applicationVerified: false };
  });
}
export function summarizeRows(input: MonitorRow[], now: number, maxAge: number, since = 0) {
  const candidates = input.filter(r => seconds(r.recordedAt) >= since && seconds(r.recordedAt) <= now + 5 && seconds(r.recordedAt) > now - 86400);
  const rows = candidates.filter(validProbeObservation)
    .sort((a,b) => seconds(a.recordedAt) - seconds(b.recordedAt) || Number(a.id || 0) - Number(b.id || 0));
  const latest = rows.at(-1), at = latest ? seconds(latest.recordedAt) : null;
  const fresh = at !== null && now - at <= maxAge;
  const window = rows.filter(r => seconds(r.recordedAt) >= now - 300);
  // The native stable-state gate can legitimately have no row in five minutes.
  const healthRows = window.length ? window : fresh && latest ? [latest] : [];
  function stats(items: MonitorRow[]) {
    let attempts=0, successes=0, latencySum=0, latencyWeight=0;
    const latencies: number[]=[];
    for (const r of items) {
      const raw=Number(r.probeCount), n=Number.isInteger(raw) && raw>=1 && raw<=1024 ? raw : 1;
      const s=Number.isInteger(r.probeSuccesses) ? Math.max(0,Math.min(n,Number(r.probeSuccesses))) : enabled(r.isTimeout) && !!r.isTimeout ? 0 : n;
      // Preserve legacy rows without pretending an explicit 0-success report succeeded.
      attempts+=n; successes+=s;
      if (s>0 && r.latencyMs!==null && Number.isFinite(Number(r.latencyMs))) {latencySum+=Number(r.latencyMs)*s;latencyWeight+=s;latencies.push(Number(r.latencyMs));}
    }
    return { attempts, successes, failures:attempts-successes, failurePercent:attempts ? 100*(attempts-successes)/attempts : null,
      latencyMs:latencyWeight ? latencySum/latencyWeight : null, batches:items.length,
      firstAt:items.length ? seconds(items[0].recordedAt) : null, lastAt:items.length ? seconds(items.at(-1)!.recordedAt) : null,
      latencySpreadMs:latencies.length>1 ? Math.max(...latencies)-Math.min(...latencies) : null };
  }
  const recent=stats(healthRows), totals=stats(rows.filter(r => seconds(r.recordedAt)>=now-1800));
  const baselineSamples=rows.filter(r=>seconds(r.recordedAt)<now-300 && seconds(r.recordedAt)>=now-1800 && Number(r.probeSuccesses)>0 && r.latencyMs!==null)
    .map(r=>Number(r.latencyMs)).filter(Number.isFinite).sort((a,b)=>a-b);
  const baselineMs=baselineSamples.length>=3?baselineSamples[Math.floor(baselineSamples.length/2)]:null;
  let state: MonitorState="unknown", reason=candidates.length>rows.length && !rows.length ? "历史计数与超时标志不一致，未解释为业务失败" : "暂无有效采样";
  if (at!==null && !fresh) reason="采样已过期；上报间隔与网络故障分开判断";
  else if (fresh && recent.attempts>0) {
    const severe = (recent.attempts>=9 && recent.failures===recent.attempts)
      || (recent.failures===recent.attempts && latest?.healthStatus==="unhealthy" && !latest.healthPending);
    state=severe ? "bad" : recent.failures>0 ? "warn" : "good";
    reason=severe ? "已配置的网络探测持续全部失败" : recent.failures>0 ? "部分探测失败" : "网络探测正常；业务可用性未验证";
    if (state==="good" && recent.latencySpreadMs!==null && recent.latencySpreadMs>Math.max(20,(recent.latencyMs || 0)*0.5)) {state="warn";reason="网络可达，近期延迟相对基线波动";}
    if(state==="good" && baselineMs!==null && recent.latencyMs!==null && recent.latencyMs>baselineMs+Math.max(20,baselineMs*0.5)) {state="warn";reason="网络可达，近期延迟高于当前配置动态基线";}
    if (since>now-90 && rows.length<2) {state="warming";reason="新配置正在积累有效样本";}
  } else if (since>now-390) {state="warming";reason="新配置正在等待首批有效样本";}
  return {state,reason,fresh,latestAt:at,maxAgeSeconds:maxAge,recent,totals,baselineMs,rejectedLegacyRows:candidates.length-rows.length,countSource:"已入库探测批次；非未上报尝试的估算",rows};
}
export function nativeRuleMeasurements(probes: any[], rows: MonitorRow[], now: number) {
  return probes.map(p => {
    const measurements=p.rules.map((r: any) => ({ruleId:r.id,...summarizeRows(rows.filter(x=>Number(x.ruleId)===r.id && Number(x.hostId)===p.hostId),now,p.maxAgeSeconds,r.since)}));
    const rank: Record<string,number>={bad:5,warn:4,good:3,warming:2,unknown:1};
    const selected=[...measurements].sort((a:any,b:any)=>(b.fresh?1:0)-(a.fresh?1:0) || rank[b.state]-rank[a.state] || (b.latestAt||0)-(a.latestAt||0))[0];
    return {...p,measurementRuleId:selected.ruleId,measurement:selected,ruleMeasurements:measurements,
      measurementReuse: p.rules.length>1 ? "同一源机目标端口共享原生测量；保留各规则身份，计数不相加" : "复用原生规则探测，无新增采集"};
  });
}
export function serviceMeasurement(service: any, hostId: number, rows: MonitorRow[], now: number) {
  const changed=seconds(service.updatedAt)>seconds(service.createdAt);
  // Legacy rows have no configuration identity. An interval-only edit is also
  // ambiguous: do not relabel any history until the operator creates a fresh ID.
  const measurement=summarizeRows(changed?[]:rows.filter(r=>Number(r.serviceId)===Number(service.id) && Number(r.hostId)===hostId),now,
    Math.max(90,Number(service.intervalSeconds || 30)*3),seconds(service.createdAt));
  if (changed) Object.assign(measurement,{state:"warming",reason:"旧serviceId配置曾更新且历史无版本；请创建替代探针隔离统计",fresh:false,historyUnverified:true});
  if(service.method==="ping" && !changed && measurement.fresh && measurement.state!=="warming" && (measurement.state==="good" || measurement.recent.failures>0))
    measurement.reason=measurement.recent.failures>0?"ICMP丢包或持续失败；不等同于业务中断":"ICMP网络可达；业务可用性未验证";
  return measurement;
}
export function linkHealth(probes: any[], hasBusiness: boolean) {
  probes=preferNativeProbes(probes);
  const states=probes.map(p=>p.measurement),valid=states.filter(m=>m.fresh);
  let state:MonitorState="unknown",reason="采样缺失或过期";
  if(!probes.length){state=hasBusiness?"unknown":"display";reason="暂无已配置网络探测";}
  else if(states.some(m=>m.state==="warming")){state="warming";reason="正在积累当前配置有效样本，不代表故障";}
  else if(valid.length!==states.length){state="unknown";reason="部分采样缺失或过期，不能确认全部探测状态";}
  else if(states.every(m=>m.state==="bad")){state="bad";reason="已配置的网络探测持续全部失败";}
  else if(states.some(m=>m.state==="bad"||m.state==="warn")){state="warn";reason="延迟波动、部分丢包或部分探测方式失败";}
  else if(states.every(m=>m.state==="good")){state="good";reason="已配置的网络探测正常；业务可用性未验证";}
  return {state,reason,abnormalPorts:probes.filter(p=>["bad","warn"].includes(p.measurement.state)).map(p=>({port:p.targetPort,method:p.method,reason:p.measurement.reason,source:p.source})),
    unknownPorts:probes.filter(p=>!p.measurement.fresh).map(p=>p.targetPort),tcpHealthy:probes.some(p=>p.method==="tcping")&&probes.filter(p=>p.method==="tcping").every(p=>p.measurement.state==="good"),udpVerified:false,applicationVerified:false};
}
export function preferNativeProbes(probes: any[]) {
  const groups=new Map<string,any[]>(),result=probes.filter(p=>p.method!=="tcping");
  for(const p of probes.filter(p=>p.method==="tcping")) {
    const key=JSON.stringify([p.hostId,address(p.targetIp),Number(p.targetPort)]);
    groups.set(key,[...(groups.get(key)||[]),p]);
  }
  const rank:Record<string,number>={bad:5,warn:4,good:3,warming:2,unknown:1};
  for(const group of groups.values()) {
    const freshNative=group.filter(p=>p.source==="native-rule"&&p.measurement.fresh);
    const fresh=group.filter(p=>p.measurement.fresh);
    const candidates=freshNative.length?freshNative:fresh.length?fresh:group.filter(p=>p.source==="native-rule").length?group.filter(p=>p.source==="native-rule"):group;
    result.push([...candidates].sort((a,b)=>rank[b.measurement.state]-rank[a.measurement.state])[0]);
  }
  return result;
}
export function ruleTraffic(rows: any[], ruleId: number, hostId: number, now: number) {
  const samples=rows.filter(r=>Number(r.ruleId)===ruleId && Number(r.hostId)===hostId && seconds(r.recordedAt)<=now+5)
    .sort((a,b)=>seconds(b.recordedAt)-seconds(a.recordedAt)||Number(b.id||0)-Number(a.id||0));
  const latest=samples[0],previous=samples.find(r=>seconds(r.recordedAt)<seconds(latest?.recordedAt));
  if (!latest || !previous) return null;
  const elapsed=seconds(latest.recordedAt)-seconds(previous.recordedAt);
  if (now-seconds(latest.recordedAt)>90 || elapsed<=0 || elapsed>90 || latest.bytesIn==null || latest.bytesOut==null) return null;
  return {ruleId,hostId,inKbps:Math.max(0,Number(latest.bytesIn))*8/(elapsed*1000),outKbps:Math.max(0,Number(latest.bytesOut))*8/(elapsed*1000),
    latestAt:seconds(latest.recordedAt),intervalSeconds:elapsed,source:"原生traffic_stats规则增量",scope:"rule"};
}
