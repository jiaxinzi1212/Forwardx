import assert from "node:assert/strict";
import express from "express";
import * as runtime from "./dbRuntime";
import * as db from "./db";
import { ensureDatabaseSchema } from "./dbSchema";
import { buildMetaResponse, registerFxTopoCompatibilityRoutes } from "./fxTopoCompatibilityRoutes";
import { manageFxProbe, disableFxProbe } from "./fxMonitorProbeManagement";
import { serviceFingerprint } from "./fxMonitorNativeModel";

const now=Math.floor(Date.now()/1000),old=now-86400;
const insert=(table:string,data:any)=>runtime.insertAndGetId(table,data);
await runtime.connectDatabase({type:"sqlite",sqlite:{path:process.env.FORWARDX_TEST_DB!}});
let http:ReturnType<ReturnType<typeof express>["listen"]>|undefined;
try {
  await ensureDatabaseSchema();
  await insert("users",{id:1,username:"fx-test-owner",password:"fixture-not-a-live-password",role:"admin"});
  const hostIds=[2,12,16,17,19,20,23,24,25,26,27,28,30,31,32,33,34,35,36,37];
  for(const id of hostIds)await insert("hosts",{id,name:id===23?"美国-凤凰城":id===33?"新加坡-data":`Fixture Host ${id}`,ip:`203.0.113.${id}`,
    agentToken:`fixture-agent-${id}`,userId:1,isOnline:true,lastHeartbeat:new Date(now*1000)});
  for(const [id,hostId,groupMode] of [[8,2,"port"],[24,17,"port"],[26,19,"port"],[29,20,"port"],[31,16,"failover"]] as const) {
    await insert("forward_groups",{id,name:`Fixture Group ${id}`,groupType:"host",groupMode,sourcePort:1,targetIp:"0.0.0.0",targetPort:1,protocol:"both",isEnabled:true,userId:1});
    await insert("forward_group_members",{groupId:id,hostId,memberType:"host",isEnabled:true,priority:0});
    if(id===31)await insert("forward_group_members",{groupId:id,hostId:2,memberType:"host",isEnabled:true,priority:1});
  }
  const parents=[
    [133,2,8,22301,"sg.2635144.xyz",51426,"tcp"],[157,16,31,55716,"fhc.2635144.xyz",12562,"tcp"],
    [166,19,26,46557,"fhc.2635144.xyz",40787,"tcp"],[200,17,24,42374,"fhc.2635144.xyz",42374,"tcp"],
    [216,19,26,43512,"fhc.2635144.xyz",43512,"tcp"],[221,20,29,35122,"fhc.2635144.xyz",35122,"tcp"],
    [226,16,31,12562,"sg.2635144.xyz",12562,"tcp"],[229,2,8,31594,"fhc.2635144.xyz",12562,"both"],
  ];
  for(const [id,hostId,groupId,sourcePort,targetIp,targetPort,protocol] of parents)await insert("forward_rules",{id,hostId,forwardGroupId:groupId,sourcePort,targetIp,targetPort,protocol,
    name:`Fixture Template ${id}`,isForwardGroupTemplate:true,isEnabled:true,isRunning:false,userId:1,createdAt:new Date(old*1000),updatedAt:new Date(old*1000)});
  const children=[[202,166,19],[217,216,19],[218,200,17],[222,221,20],[223,133,2],[224,157,16],[225,157,2],[227,226,16],[228,226,2],[230,229,2]];
  for(const [id,parentId,hostId] of children) {
    const p=parents.find(p=>p[0]===parentId)!;
    await insert("forward_rules",{id,hostId,forwardGroupId:p[2],forwardGroupRuleId:parentId,sourcePort:p[3],targetIp:p[4],targetPort:p[5],protocol:p[6],
      name:`Fixture Runtime ${id}`,isForwardGroupTemplate:false,isEnabled:true,isRunning:true,userId:1,createdAt:new Date(old*1000),updatedAt:new Date(old*1000)});
    for(const offset of [60,30])await insert("tcping_stats",{ruleId:id,hostId,latencyMs:10+hostId,isTimeout:false,probeCount:3,probeSuccesses:3,recordedAt:new Date((now-offset)*1000)});
    // Deliberately unrelated source rows must never join these identities.
    await insert("tcping_stats",{ruleId:id,hostId:36,latencyMs:0,isTimeout:true,probeCount:9,probeSuccesses:0,recordedAt:new Date((now-5)*1000)});
    for(const offset of [30,20,10])await insert("traffic_stats",{ruleId:id,hostId,bytesIn:1000,bytesOut:2000,recordedAt:new Date((now-offset)*1000)});
  }
  for(const id of [31,32,33])await insert("host_probe_services",{id,name:`[FX拓扑] Fixture ${id}`,method:"ping",targetIp:id===31?"203.0.113.17":id===32?"203.0.113.23":"203.0.113.36",
    hostScope:"specific",hostIds:id===31?"23":"17",intervalSeconds:30,isEnabled:true,userId:1,createdAt:new Date(old*1000),updatedAt:new Date(old*1000)});
  await insert("host_probe_service_stats",{serviceId:32,hostId:17,latencyMs:0,isTimeout:true,probeCount:5,probeSuccesses:0,recordedAt:new Date((now-20)*1000)});
  const layout={nodes:[{id:"n-private",name:"Saved User",role:"user",x:121,y:122},{id:"host-12",name:"Saved EVOXT",role:"entry",x:222,y:333}],
    edges:[{probeKey:"fx-svc-32-h17",from:"host-17",to:"host-23"},{id:"e-custom-user",from:"n-private",to:"host-12"}],
    hiddenProbes:["fx-svc-31-h23","fx-svc-33-h17"],hiddenPairs:["host-23->host-17","host-17->host-36"],settings:{autoDiscover:false,pageLayout:{hidden:["status"]}}};
  const serialized=JSON.stringify(layout);await db.setSetting("fxNetworkMonitorOriginalLayoutV1",serialized);
  const meta=await buildMetaResponse(1);
  assert.deepEqual(meta.native.coverage,{runtimeRules:10,endpoints:9,ruleEdges:10,boundNativeEdges:10});
  const ruleEdges=meta.topology.edges.filter((e:any)=>e.businessRules?.length);
  assert.equal(ruleEdges.length,10);assert.equal(ruleEdges.every((e:any)=>e.probeKey.startsWith("fx-rule-")),true);
  assert.equal(meta.probes.filter((p:any)=>p.source==="native-rule").length,9);
  const duplicate=meta.probes.find((p:any)=>p.ruleIds?.length===2)!;
  assert.deepEqual(duplicate.ruleIds,[225,230]);assert.equal(duplicate.measurement.totals.attempts,6);
  assert.equal(meta.native.links.find(l=>l.pair==="host-17->host-23")!.state,"warn","valid TCP plus failed ICMP is yellow");
  assert.equal(meta.probes.find((p:any)=>p.key==="fx-svc-32-h17")!.measurement.latestAt,now-20,"latest timestamp must be a raw observation, not the chart bucket start");
  assert.equal(meta.topology.nodes.find((n:any)=>n.id==="host-12").role,"entry");
  assert.equal(meta.topology.nodes.find((n:any)=>n.id==="host-12").x,222);
  assert.equal(meta.topology.nodes[0].id,"n-private");
  assert.deepEqual(meta.topology.hiddenProbes,layout.hiddenProbes);
  assert.equal(meta.native.ruleTraffic.length,10);
  assert.equal(meta.native.ruleTraffic.every(t=>t.source.includes("traffic_stats")&&t.inKbps===0.8),true);
  assert.equal(await db.getSetting("fxNetworkMonitorOriginalLayoutV1"),serialized,"read fusion must not rewrite saved layout");
  const ctx:any={user:{id:1,role:"admin"},req:{headers:{},socket:{}},res:{},authSession:null,authFailureReason:null};
  const allowed=(h:any,target:string)=>target===h.ip || ["fhc.2635144.xyz","sg.2635144.xyz"].includes(target);
  const before=(await db.getHostProbeServices()).length;
  const reused=await manageFxProbe(ctx,{agent:"host-2",targetNodeId:"host-23",host:"fhc.2635144.xyz",port:12562,mode:"tcp_only",name:"native"},allowed);
  assert.equal(reused.probe.source,"native-rule");assert.equal((await db.getHostProbeServices()).length,before,"native coverage must not create an extra service");
  const combined=await manageFxProbe(ctx,{agent:"host-2",targetNodeId:"host-23",host:"fhc.2635144.xyz",port:12562,mode:"tcp",name:"combined"},allowed);
  assert.equal(combined.probes.length,2);assert.equal(combined.probes[0].source,"native-rule");assert.equal(combined.probes[1].interval,60);
  const tcp=await manageFxProbe(ctx,{agent:"host-36",targetNodeId:"host-2",host:"203.0.113.2",port:22301,mode:"tcp_only",name:"owned"},allowed);
  const original=await db.getHostProbeServiceById(tcp.probe.serviceId);
  await insert("host_probe_service_stats",{serviceId:original!.id,hostId:36,latencyMs:20,isTimeout:false,probeCount:3,probeSuccesses:3,recordedAt:new Date(now*1000)});
  await assert.rejects(manageFxProbe(ctx,{key:tcp.probe.key,agent:"host-36",targetNodeId:"host-2",host:"203.0.113.2",port:55716,mode:"tcp_only",name:"owned",configFingerprint:"stale"},allowed),/配置已改变/);
  const changed=await manageFxProbe(ctx,{key:tcp.probe.key,agent:"host-36",targetNodeId:"host-2",host:"203.0.113.2",port:55716,mode:"tcp_only",name:"owned",configFingerprint:serviceFingerprint(original)},allowed);
  assert.notEqual(changed.probe.serviceId,original!.id);assert.equal((await db.getHostProbeServiceById(original!.id))!.isEnabled,false);
  assert.equal((await runtime.queryRaw<any>("SELECT COUNT(*) AS n FROM host_probe_service_stats WHERE serviceId=?",[original!.id]))[0].n,1);
  await insert("host_probe_health",{serviceId:changed.probe.serviceId,hostId:36,config:"{}",updatedAt:new Date(now*1000)});
  const automated=await db.getHostProbeServiceById(changed.probe.serviceId);
  await assert.rejects(disableFxProbe(ctx,changed.probe.key,serviceFingerprint(automated)),/关联原生健康自动化/);
  await assert.rejects(disableFxProbe({...ctx,user:{id:2,role:"admin"}},changed.probe.key,serviceFingerprint(automated)),/非本人/);
  const separateCombo=await manageFxProbe(ctx,{agent:"host-37",targetNodeId:"host-2",host:"203.0.113.2",port:22301,mode:"tcp",name:"two-native-services"},allowed);
  assert.deepEqual(separateCombo.probes.map(p=>p.interval),[30,60]);
  assert.ok(separateCombo.probes.every(p=>p.serviceId));
  await insert("host_probe_services",{id:500,name:"[FX拓扑] shared",method:"ping",targetIp:"203.0.113.23",hostScope:"specific",hostIds:"36,37",intervalSeconds:60,isEnabled:true,userId:1});
  const shared=await db.getHostProbeServiceById(500);
  await assert.rejects(disableFxProbe(ctx,"fx-svc-500-h36",serviceFingerprint(shared)),/共享/);
  await assert.rejects(manageFxProbe({...ctx,user:{id:2,role:"user"}},{},allowed),/管理员/);
  const app=express();app.use(express.json());registerFxTopoCompatibilityRoutes(app,async({req,res}:any)=>({...ctx,req,res,user:req.get("x-fixture-role")?{id:1,role:req.get("x-fixture-role")}:null}));
  http=app.listen(0,"127.0.0.1");await new Promise<void>(resolve=>http!.once("listening",resolve));
  const base=`http://127.0.0.1:${(http.address() as any).port}`;
  assert.equal((await fetch(base+"/api/probes/meta")).status,401);
  assert.equal((await fetch(base+"/api/probes/meta",{headers:{"x-fixture-role":"user"}})).status,403);
  const headers={"x-fixture-role":"admin","content-type":"application/json","sec-fetch-site":"cross-site"};
  assert.equal((await fetch(base+"/api/probes",{method:"POST",headers,body:"{}"})).status,403);
  const get=await fetch(base+"/api/v3/data?contexts=portcheck.status,portcheck.latency&after=-1800",{headers:{"x-fixture-role":"admin"}});
  assert.equal(get.status,200);const chart=await get.json() as any;
  assert.ok(chart.result.labels.some((label:string)=>label.includes(duplicate.key)));
  const traffic=await (await fetch(base+"/api/v3/data?contexts=tunnel.traffic&after=-300",{headers:{"x-fixture-role":"admin"}})).json() as any;
  assert.ok(traffic.result.labels.some((label:string)=>label.includes("rule_202@19")));
  assert.ok(!traffic.result.labels.some((label:string)=>label.includes("rule_166@19")),"traffic must use actual runtime IDs, not parent aliases");
  console.log(JSON.stringify({runtimeRules:10,endpoints:9,nativeBoundRuleEdges:10,previouslyStaticRuleEdgesNowCovered:9,layoutPreserved:true,historyPreserved:true}));
} finally {
  if(http)await new Promise<void>((resolve,reject)=>http!.close(e=>e?reject(e):resolve()));
  await runtime.closeDatabase();
}
