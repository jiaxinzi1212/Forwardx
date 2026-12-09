import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import vm from "node:vm";
import { trafficBinding, resolveTrafficSource, type TrafficSource } from "./fxMonitorTrafficBindings";
const scope:any={};vm.runInNewContext(fs.readFileSync("client/public/fx-network-monitor/native-state.js","utf8"),scope);
const ui=scope.FXMonitorNative,now=1_800_000_000,native={generatedAt:now,receivedAt:now*1000,
  hostTraffic:[{hostId:1,inKbps:100,outKbps:200,latestAt:now-10},{hostId:2,inKbps:900,outKbps:800,latestAt:now-100}],
  ruleTraffic:[{key:"rule_1@host-1",ruleId:1,inKbps:2,outKbps:3,latestAt:now-10},{key:"rule_2@host-2",ruleId:2,inKbps:7,outKbps:11,latestAt:now-10}]};
const sources:TrafficSource[]=[{key:"rule_1@host-1",kind:"rule",hostId:1,ruleId:1,from:"host-1",to:"host-2",label:"upstream"},
  {key:"rule_2@host-2",kind:"rule",hostId:2,ruleId:2,from:"host-2",to:"host-3",label:"business"},
  {key:"HOST@2",kind:"host",hostId:2,from:"host-2",label:"machine"}];
const graph=[{id:"a",from:"host-1",to:"host-2",businessRules:[{id:1}]},{id:"b",from:"host-2",to:"host-3",businessRules:[{id:2}]}];
test("native traffic bindings use stable IDs, recover old name keys and cannot impersonate another link",()=>{
  assert.equal(resolveTrafficSource("rule_1@old renamed host",sources)?.key,"rule_1@host-1");
  assert.deepEqual(trafficBinding(graph[1],{trafficKey:"rule_2@host-2"},sources,graph,[]),{trafficKey:"rule_2@host-2",trafficScope:"link"});
  assert.deepEqual(trafficBinding(graph[1],{trafficKey:"rule_1@host-1"},sources,graph,[]),{trafficKey:"rule_1@host-1",trafficScope:"upstream-reference"});
  assert.equal(trafficBinding(graph[1],{trafficKey:"rule_1@host-1",trafficScope:"link"},sources,graph,[]),null);
  assert.equal(trafficBinding(graph[0],{trafficKey:"rule_2@host-2"},sources,graph,[]),null);
  assert.deepEqual(trafficBinding(graph[1],{trafficKey:"HOST@2"},sources,graph,[]),{trafficKey:"HOST@2",trafficScope:"host-reference"});
  assert.equal(trafficBinding(graph[0],{trafficKey:"HOST@2"},sources,graph,[]),null);
});
test("binding legality is independent of traffic sample availability and client/server scopes agree",()=>{
  const options=ui.bindingOptions(graph[1],{trafficSources:sources},graph,[]);
  assert.equal(options.length,3);
  for(const option of options)assert.equal(trafficBinding(graph[1],{trafficKey:option.key},sources,graph,[])?.trafficScope,option.scope);
});
test("hidden intermediate native edges do not invalidate an upstream reference",()=>{
  const edge={from:"host-4",to:"host-5"},fullGraph=[...graph,{from:"host-3",to:"host-4"}];
  const binding=trafficBinding(edge,{trafficKey:sources[0].key},sources,fullGraph,[]);
  assert.equal(binding?.trafficScope,"upstream-reference");
  const options=ui.bindingOptions(edge,{trafficSources:sources,trafficGraph:fullGraph},[],[]);
  assert.equal(options.find((s:any)=>s.key===sources[0].key)?.scope,"upstream-reference");
});
test("an independent business TCP probe matches its original domain case and target port",()=>{
  const rule={...sources[1],targetIp:"backend.example.test",targetPort:12562};
  const edge={from:"host-2",to:"host-3",probeKey:"service"},probe={key:"service",method:"tcping",businessMatched:true,targetIp:"BACKEND.EXAMPLE.TEST.",targetPort:12562};
  assert.equal(trafficBinding(edge,{trafficKey:rule.key},[rule],graph,[probe])?.trafficScope,"link");
  assert.equal(ui.bindingOptions(edge,{trafficSources:[rule]},graph,[probe])[0].scope,"link");
  assert.equal(trafficBinding(edge,{trafficKey:rule.key},[rule],graph,[{...probe,targetPort:9999}]),null);
});
test("reference traffic stays labelled and never becomes measured link traffic",()=>{
  const r=ui.edgeTraffic([{...graph[1],trafficKeys:[sources[1].key],trafficKey:sources[0].key,trafficScope:"upstream-reference"}],{...native,trafficSources:sources},now*1000);
  assert.equal(r.totalKbps,5);assert.equal(r.reference,true);assert.match(r.source,/非本链路实测/);
});
test("expired references stay bound but expose no old rate or synthetic zero",()=>{
  const r=ui.edgeTraffic([{trafficKey:"HOST@2",trafficScope:"host-reference"}],{...native,trafficSources:sources},now*1000);
  assert.equal(r.fresh,false);assert.equal(r.totalKbps,null);assert.equal(r.inKbps,null);
  assert.equal(ui.trafficReading("HOST@1",native,(now+100)*1000),null,"receipt age continues to increase");
});
test("homepage host rates deduplicate hosts and exclude rule and reference sums",()=>{
  const n=[{id:"host-1",role:"entry"},{id:"host-1",role:"entry"},{id:"host-2",role:"relay"}];
  const r=ui.globalTraffic(n,native,now*1000);
  assert.equal(r.inKbps,100);assert.equal(r.outKbps,200);assert.equal(r.total,1);assert.equal(r.fresh,1);
  const stale=ui.globalTraffic([{id:"host-2",role:"entry"}],native,now*1000);
  assert.equal(stale.inKbps,null);assert.equal(stale.fresh,0);assert.equal(stale.total,1);
  const visual=ui.globalTraffic([{id:"n-1232",role:"entry"},{id:"host-1",role:"exit"},{id:"host-2",role:"exit"}],native,now*1000);
  assert.equal(visual.inKbps,100);assert.equal(visual.total,2);assert.match(visual.scope,/已管理主机/);
});
test("multiple exact rule streams sum only distinct IDs and expose an explicit aggregate key",()=>{
  const r=ui.edgeTraffic([{trafficKeys:[sources[0].key,sources[1].key,sources[0].key]}],native,now*1000);
  assert.equal(r.totalKbps,23);assert.match(r.key,/^SUM@/);assert.equal(r.choices.length,3);
  assert.equal(ui.trafficReading(r.key,native,now*1000).totalKbps,23);
});
test("TCP, ICMP and mixed route sums are labelled; ICMP success never verifies business",()=>{
  assert.equal(ui.routeSummary([{latencyKind:"TCP",businessVerified:true,rtt:20}]).businessVerified,true);
  const mixed=ui.routeSummary([{latencyKind:"TCP",businessVerified:true,rtt:20},{latencyKind:"ICMP",businessVerified:false,rtt:2}]);
  assert.equal(mixed.businessVerified,false);assert.equal(mixed.latencyKind,"混合");assert.match(mixed.latencyLabel,/非端到端实测/);
  assert.equal(ui.routeSummary([{latencyKind:"TCP",businessVerified:false,rtt:5}]).businessVerified,false);
});
test("yellow causes identify the affected TCP port; accumulation says it is not an outage",()=>{
  const p={key:"t",method:"tcping",businessMatched:true,targetPort:12562,measurement:{state:"warn",reason:"波动",fresh:true,latestAt:now-10,maxAgeSeconds:390,recent:{attempts:3,failures:0,latencyMs:20}}};
  const warning=ui.groupStatus([p],native,now*1000,true);
  assert.match(warning.reason,/12562/);assert.equal(warning.businessVerified,true);assert.equal(warning.latencyKind,"TCP");
  const warming=ui.groupStatus([{...p,measurement:{...p.measurement,state:"warming"}}],native,now*1000,true);
  assert.equal(warming.businessVerified,false);assert.match(warming.reason,/不代表故障/);
});
