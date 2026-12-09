import * as db from "./db";
import { queryRaw } from "./dbRuntime";
import { hostsRouter } from "./routers/hosts";
import { address, exclusiveTopologyService, runtimeRuleProbes, serviceApplies, serviceFingerprint } from "./fxMonitorNativeModel";
import { withKeyedTaskLock } from "./keyedTaskLock";
import { quoteIdentifier as q } from "./dbCompat";
import { probeHealthLock } from "./hostProbeHealth";

export class FxProbeError extends Error { constructor(public status: number, message: string) {super(message);} }
const fail=(status:number,message:string):never=>{throw new FxProbeError(status,message);};
const key=(id:number,host:number)=>`fx-svc-${id}-h${host}`;
function publicService(s:any,hostId:number,targetNodeId:string) {
  return {key:key(s.id,hostId),serviceId:s.id,hostId,agent:`host-${hostId}`,targetNodeId,name:s.name,host:s.targetIp,
    targetIp:s.targetIp,targetPort:s.targetPort,port:s.targetPort,method:s.method,mode:s.method==="ping"?"icmp":"tcp_only",
    interval:s.intervalSeconds,enabled:s.isEnabled,source:s.method==="ping"?"independent-icmp":"independent-tcp",configFingerprint:serviceFingerprint(s)};
}
function input(s:any) {
  return {name:s.name,method:s.method,targetIp:s.targetIp,targetPort:s.targetPort,hostScope:"specific" as const,
    hostIds:s.hostIds,excludeHostIds:[],intervalSeconds:s.intervalSeconds,isEnabled:s.isEnabled};
}
async function assertManageable(s:any,ctx:any,hostId:number,fingerprint:unknown) {
  if(!exclusiveTopologyService(s,Number(ctx.user.id),hostId))fail(409,"共享、非本人或非单主机拓扑探针只读，请使用原生探针管理");
  if(!fingerprint || serviceFingerprint(s)!==fingerprint)fail(409,"配置已改变，请刷新后重新审核修改");
  const health=await queryRaw<any>(`SELECT ${q("id")} FROM ${q("host_probe_health")} WHERE ${q("serviceId")} = ? LIMIT 1`,[s.id]);
  if(health.length)fail(409,"此探针关联原生健康自动化，不能从拓扑修改或停用");
}
/** Uses the native validated API. Changed configurations always get a new ID;
 * the previous service is disabled atomically, never deleted with its history. */
export async function manageFxProbe(ctx:any,body:any,allowedTarget:(host:any,target:string)=>boolean) {
  if(!ctx.user || ctx.user.role!=="admin")fail(ctx.user?403:401,"需要ForwardX管理员权限");
  const sourceId=Number(String(body.agent||"").match(/^host-(\d+)$/)?.[1]);
  const targetId=Number(String(body.targetNodeId||"").match(/^host-(\d+)$/)?.[1]);
  const target=String(body.host||"").trim(),port=Number(body.port ?? 443),mode=String(body.mode);
  if(!["icmp","tcp_only","tcp"].includes(mode) || (mode!=="icmp" && (!Number.isInteger(port)||port<1||port>65535)))fail(400,"请填写有效TCP端口（默认443）");
  const oldKeyMatch=String(body.key||"").match(/^fx-svc-(\d+)-h(\d+)$/);
  return withKeyedTaskLock(`fx-monitor-probes:${sourceId}`,()=>withKeyedTaskLock(oldKeyMatch?probeHealthLock(Number(oldKeyMatch[1])):`fx-monitor-create:${sourceId}`,()=>db.withDatabaseTransaction(async()=>{
    const [hosts,services,rules]=await Promise.all([db.getHostOptions(),db.getHostProbeServices(),db.getForwardRulesForAgent()]);
    const source=hosts.find((h:any)=>Number(h.id)===sourceId),dest=hosts.find((h:any)=>Number(h.id)===targetId);
    if(!source||!dest||sourceId===targetId||!allowedTarget(dest,target))fail(400,"使用两台不同的已管理主机及其真实地址或已登记域名");
    const oldMatch=oldKeyMatch;
    if(body.key&&!oldMatch)fail(409,"原生规则探测只读，不能从拓扑修改");
    const old=oldMatch?services.find((s:any)=>Number(s.id)===Number(oldMatch[1])):null;
    if(oldMatch) {
      if(Number(oldMatch[2])!==sourceId)fail(409,"不能移动已有探针的源主机，请另行创建");
      await assertManageable(old,ctx,sourceId,body.configFingerprint);
    }
    const caller=hostsRouter.createCaller(ctx);
    const result:any[]=[];
    const native=runtimeRuleProbes(rules).find(p=>p.hostId===sourceId && address(p.targetIp)===address(target) && p.targetPort===port);
    const methods=mode==="tcp"?["tcping","ping"]:mode==="icmp"?["ping"]:["tcping"];
    const intervals={tcping:Number(body.tcpInterval ?? body.interval ?? 30),ping:Number(body.icmpInterval ?? (mode==="icmp"?body.interval:undefined) ?? 60)};
    for(const method of methods) {
      const interval=intervals[method as "ping"|"tcping"];
      if(!Number.isInteger(interval)||interval<5||interval>86400)fail(400,"探测间隔必须为5至86400秒");
      if(method==="tcping" && native) {
        result.push({...native,agent:`host-${sourceId}`,targetNodeId:`host-${targetId}`,host:target,port,enabled:true,managed:false,reused:true});continue;
      }
      const existing=services.find((s:any)=>serviceApplies(s,sourceId)&&s.method===method && address(s.targetIp)===address(target)
        && (method==="ping"||Number(s.targetPort)===port));
      // Existing shared coverage is reused without granting mutation ownership.
      if(existing && Number(existing.id)!==Number(old?.id)) {
        result.push({...publicService(existing,sourceId,`host-${targetId}`),managed:exclusiveTopologyService(existing,Number(ctx.user.id),sourceId),reused:true});continue;
      }
      const name=body.operation==="interval" && old ? old.name : "[FX拓扑] "+String(body.name||dest.name||target).replace(/^\[FX拓扑\]\s*/,"").slice(0,75)+(method==="ping"?" ICMP":` TCP ${port}`);
      if(old && existing?.id===old.id && old.intervalSeconds===interval && old.name===name) {
        result.push({...publicService(old,sourceId,`host-${targetId}`),managed:true,reused:true});continue;
      }
      const created=await caller.createProbeService({name,method:method as "ping"|"tcping",targetIp:target,targetPort:method==="ping"?null:port,
        hostScope:"specific",hostIds:[sourceId],intervalSeconds:interval,isEnabled:true});
      const saved=await db.getHostProbeServiceById(Number(created.id));
      result.push({...publicService(saved,sourceId,`host-${targetId}`),managed:true});
    }
    // Hold the same lock as native hosts.updateProbeService. The native
    // repository toggle is used here to avoid reacquiring that non-reentrant
    // lock. Health automations are rejected before any mutation.
    if(old && !result.some(p=>Number(p.serviceId)===Number(old.id))) await db.updateHostProbeService(old.id,{...input(old),isEnabled:false});
    return {ok:true,probe:result[0],probes:result,replacedKey:old && !result.some(p=>p.serviceId===old.id)?key(old.id,sourceId):null,
      historyPreserved:true,message:result.some(p=>p.reused)?"复用已有原生覆盖；未重复采集":"原生探针已创建；历史按独立serviceId隔离"};
  })));
}
export async function disableFxProbe(ctx:any,probeKey:string,fingerprint:unknown) {
  if(!ctx.user||ctx.user.role!=="admin")fail(ctx.user?403:401,"需要ForwardX管理员权限");
  const m=probeKey.match(/^fx-svc-(\d+)-h(\d+)$/);if(!m)fail(409,"原生规则探测只读");
  return withKeyedTaskLock(`fx-monitor-probes:${Number(m![2])}`,()=>withKeyedTaskLock(probeHealthLock(Number(m![1])),()=>db.withDatabaseTransaction(async()=>{
    const s=await db.getHostProbeServiceById(Number(m![1]));
    await assertManageable(s,ctx,Number(m![2]),fingerprint);
    await db.updateHostProbeService(s!.id,{...input(s),isEnabled:false});
    return {ok:true,disabled:true,historyPreserved:true};
  })));
}

/** Preflight the complete selection, then reuse the single-probe locking and
 * replacement flow. A concurrent conflict is reported per item; never retry
 * with a fresh fingerprint or claim the cross-host batch was atomic. */
export async function batchFxProbes(ctx:any,body:any,probes:any[],allowedTarget:(host:any,target:string)=>boolean) {
  if(!ctx.user || ctx.user.role!=="admin")fail(ctx.user?403:401,"需要ForwardX管理员权限");
  if(!["interval","disable"].includes(body.operation) || !Array.isArray(body.items) || body.items.length<1 || body.items.length>50)fail(400,"请选择1至50个独立探针及有效批量操作");
  const seen=new Set<string>(), selected:any[]=[];
  for(const item of body.items) {
    if(seen.has(item.key))fail(400,"批量选择包含重复探针");seen.add(item.key);
    const p=probes.find(p=>p.key===item.key),match=String(item.key).match(/^fx-svc-(\d+)-h(\d+)$/);
    if(!p || !match)fail(409,"原生规则或已移除探针不能批量修改");
    const service=await db.getHostProbeServiceById(Number(match![1]));
    await assertManageable(service,ctx,Number(match![2]),item.configFingerprint);
    if(body.operation==="interval") {
      const interval=Number(service!.method==="ping"?body.icmpInterval:body.tcpInterval);
      if(!Number.isInteger(interval)||interval<5||interval>86400)fail(400,"TCP和ICMP间隔必须为5至86400秒");
      if(!p.targetNodeId?.match(/^host-\d+$/))fail(409,"目标不是已登记主机，请逐项检查");
    }
    selected.push({p,service,item});
  }
  const results:any[]=[];
  for(const {p,service,item} of selected) {
    try {
      const data=body.operation==="disable" ? await disableFxProbe(ctx,p.key,item.configFingerprint)
        : await manageFxProbe(ctx,{key:p.key,agent:p.agent,targetNodeId:p.targetNodeId,host:service.targetIp,port:service.targetPort,
          mode:service.method==="ping"?"icmp":"tcp_only",operation:"interval",tcpInterval:body.tcpInterval,icmpInterval:body.icmpInterval,
          configFingerprint:item.configFingerprint},allowedTarget);
      results.push({key:p.key,...data,ok:true});
    } catch(error) { results.push({key:p.key,ok:false,status:error instanceof FxProbeError?error.status:400,error:error instanceof Error?error.message:"操作失败"}); }
  }
  return {ok:results.every(r=>r.ok),operation:body.operation,results,historyPreserved:true,atomic:false};
}
