import { test } from "node:test";
import assert from "node:assert/strict";
import { autoLayout, buildTopology, bundleSummaryLabel, bundleTone, directionSummaryLabel, directionTone, edgeTone, groupEdges, parseNodeAliases, representativeProbe, summarizeProbeRows, NODE_HEIGHT, NODE_WIDTH, type TopologyNode, type TopologyEdge } from "./fxNetworkMonitorModel";

const now = Date.parse("2026-12-07T09:00:00Z");
const row = (minutes: number, latencyMs: number, probeCount = 5, probeSuccesses = 5) => ({recordedAt: new Date(now-minutes*60_000), latencyMs, probeCount, probeSuccesses});
const base: TopologyEdge = {id:"rule:1",ruleId:1,name:"sample",sourceId:"a",targetId:"b",sourcePort:10000,targetPort:10001,protocol:"TCP",enabled:true,groupName:"",groupMode:"",memberPriority:null,memberRole:"",metrics:[]};

test("history uses the entire selected interval, but stale data is not live health", () => {
  const metric = summarizeProbeRows([row(20,140), row(10,160), row(1,180)], "tcping", 10, now)!;
  assert.equal(metric.probeCount,15);
  assert.equal(metric.latencyMs,160);
  assert.equal(metric.recentCount,5);
  assert.equal(edgeTone({...base,metrics:[metric]}),"normal");
  const stale = summarizeProbeRows([row(20,160)], "tcping", 10, now)!;
  assert.equal(edgeTone({...base,metrics:[stale]}),"unknown");
});

test("ICMP is not TCP health; port-specific failures cannot be hidden by grouping", () => {
  const ping = summarizeProbeRows([row(1,169)], "ping",10,now)!;
  const tcp = summarizeProbeRows([row(1,160)], "tcping",10,now)!;
  const failure = summarizeProbeRows([row(1,0,5,0)],"tcping",10,now)!;
  assert.equal(edgeTone({...base,metrics:[ping]}),"unknown");
  assert.equal(edgeTone({...base,metrics:[tcp]}),"normal");
  assert.equal(edgeTone({...base,protocol:"UDP",metrics:[tcp]}),"unknown");
  const grouped = groupEdges([{...base,metrics:[tcp]},{...base,id:"rule:2",ruleId:2,targetPort:10002,metrics:[failure]}]);
  assert.equal(grouped.length,1);
  assert.equal(grouped[0].rules.length,2);
  assert.equal(bundleTone(grouped[0]),"critical");
});

test("auto layout keeps unlinked and connected nodes from overlapping", () => {
  const make = (id:string):TopologyNode => ({id,name:id,address:id,kind:"host",online:null,role:"unlinked"});
  const nodes = Array.from({length:24},(_,i)=>make("n"+i));
  const edges = Array.from({length:9},(_,i)=>({...base,id:"r"+i,sourceId:"n"+i,targetId:"n9"}));
  const layout=autoLayout(nodes,edges);
  for(let i=0;i<nodes.length;i++) {
    const p=layout.positions[nodes[i].id];
    assert.ok(p.y+NODE_HEIGHT <= layout.height);
    for(let j=i+1;j<nodes.length;j++) {
      const q=layout.positions[nodes[j].id];
      assert.ok(Math.abs(p.x-q.x)>=NODE_WIDTH || Math.abs(p.y-q.y)>=NODE_HEIGHT, nodes[i].id+" overlaps "+nodes[j].id);
    }
  }
});

test("one probe source and target port cannot be applied to unrelated ports", () => {
  const hosts=[{id:1,name:"Entry",ip:"192.0.2.1",isOnline:true}];
  const rules=[{id:1,hostId:1,targetIp:"example.test",targetPort:443,protocol:"tcp",isEnabled:true},{id:2,hostId:1,targetIp:"example.test",targetPort:8443,protocol:"tcp",isEnabled:true}];
  const services=[{id:10,method:"tcping",targetIp:"example.test",targetPort:443,isEnabled:true,hostScope:"specific",hostIds:[1]}];
  const result=buildTopology(hosts,rules,[],services,[{...row(1,160),serviceId:10,hostId:1}],now);
  assert.equal(result.edges[0].metrics.length,1);
  assert.equal(result.edges[1].metrics.length,0);
  assert.equal(bundleTone(groupEdges(result.edges)[0]),"unknown");
});

test("bundled link label never presents one rule's latency as all rules", () => {
  const stale = summarizeProbeRows([row(20,159)], "tcping", 10, now)!;
  const fresh = summarizeProbeRows([row(1,160)], "tcping", 10, now)!;
  const noData = {...base,id:"rule:2",ruleId:2,targetPort:51426,metrics:[]};
  const historicalBundle = groupEdges([{...base,metrics:[stale]},noData])[0];
  assert.equal(bundleSummaryLabel(historicalBundle),"2 规则 · 历史 TCP 数据 1/2");
  const freshBundle = groupEdges([{...base,metrics:[fresh]},noData])[0];
  assert.equal(bundleSummaryLabel(freshBundle),"2 规则 · TCP 近期探测 1/2");
  const emptyBundle = groupEdges([{...base,metrics:[]},noData])[0];
  assert.equal(bundleSummaryLabel(emptyBundle),"2 规则 · 暂无探测");
});

test("direction monitoring uses one representative port without certifying other rules", () => {
  const hosts=[{id:1,name:"Source",ip:"192.0.2.1"},{id:2,name:"Destination",ip:"192.0.2.2"}];
  const aliases=parseNodeAliases("Destination | destination.example.test | 192.0.2.2");
  const rules=[{id:1,hostId:1,targetIp:"destination.example.test",targetPort:443,protocol:"tcp"},{id:2,hostId:1,targetIp:"192.0.2.2",targetPort:8443,protocol:"tcp"}];
  const services=[{id:10,name:"TCP",method:"tcping",targetIp:"destination.example.test",targetPort:443,isEnabled:true,hostScope:"specific",hostIds:[1]},
    {id:11,name:"Ping",method:"ping",targetIp:"192.0.2.2",isEnabled:true,hostScope:"specific",hostIds:[1]},
    {id:12,name:"Wrong source",method:"tcping",targetIp:"192.0.2.2",targetPort:8443,isEnabled:true,hostScope:"specific",hostIds:[2]},
    {id:13,name:"Disabled",method:"tcping",targetIp:"192.0.2.2",targetPort:8443,isEnabled:false,hostScope:"all"}];
  const result=buildTopology(hosts,rules,[],services,[{...row(1,40),serviceId:10,hostId:1},{...row(1,35),serviceId:11,hostId:1},{...row(1,1),serviceId:12,hostId:2}],now,1,aliases);
  const bundle=groupEdges(result.edges,result.directionProbes)[0];
  assert.equal(groupEdges(result.edges,result.directionProbes).length,1);
  assert.equal(bundle.targetId,"host:2");
  assert.equal(bundle.probes.length,2);
  assert.equal(directionSummaryLabel(bundle),"TCP 40 ms · Ping 35 ms");
  assert.equal(directionTone(bundle),"normal");
  assert.equal(result.edges[1].metrics.some(metric=>metric.method==="tcping"),false);
  assert.equal(bundleTone(bundle),"unknown");
});

test("direction health distinguishes stale, ICMP-only, and multiple TCP services", () => {
  const tcp = summarizeProbeRows([row(1,40)],"tcping",10,now)!;
  const fail = summarizeProbeRows([row(1,0,5,0)],"tcping",10,now)!;
  const stale = summarizeProbeRows([row(20,40)],"tcping",10,now)!;
  const ping = summarizeProbeRows([row(1,35)],"ping",10,now)!;
  const bundle=groupEdges([base])[0];
  const probe=(id:number,method:"tcping"|"ping",metric:typeof tcp)=>({serviceId:id,name:String(id),method,metric});
  assert.equal(directionTone({...bundle,probes:[probe(1,"ping",ping)]}),"unknown");
  assert.equal(directionTone({...bundle,probes:[probe(1,"tcping",stale)]}),"unknown");
  assert.equal(directionSummaryLabel({...bundle,probes:[probe(1,"tcping",stale)]}),"TCP 历史 40 ms · Ping —");
  const combined={...bundle,probes:[probe(1,"tcping",tcp),probe(2,"tcping",fail)]};
  assert.equal(directionTone(combined),"critical");
  assert.equal(representativeProbe(combined,"tcping")?.serviceId,2);
});

test("alias configuration rejects ambiguous duplicate addresses",()=>{
  assert.throws(()=>parseNodeAliases("A | a.example.test\nB | a.example.test"),/重复/);
  assert.equal(parseNodeAliases("A | a.example.test | 192.0.2.1")[0].addresses.length,2);
});
