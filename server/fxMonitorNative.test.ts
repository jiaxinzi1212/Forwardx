import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import vm from "node:vm";
import { address, exclusiveTopologyService, linkHealth, nativeRuleMeasurements, runtimeRuleProbes, serviceFingerprint, serviceMeasurement, summarizeRows, ruleTraffic } from "./fxMonitorNativeModel";

const now=1_800_000_000;
const rule=(id=1,extra:any={})=>({id,hostId:2,sourcePort:22001,targetIp:"backend.example.test",targetPort:12562,protocol:"tcp",isEnabled:true,isRunning:true,createdAt:now-86400,updatedAt:now-86400,...extra});
const row=(extra:any={})=>({ruleId:1,hostId:2,recordedAt:now-20,latencyMs:20,probeCount:3,probeSuccesses:3,isTimeout:false,...extra});
const service=(extra:any={})=>({id:19,userId:1,name:"[FX拓扑] auxiliary",method:"ping",targetIp:"203.0.113.23",targetPort:null,hostScope:"specific",hostIds:[2],intervalSeconds:60,isEnabled:true,createdAt:now-86400,updatedAt:now-86400,...extra});

test("runtime identities retain domains, exclude templates/placeholders/UDP and separate ports and source hosts",()=>{
  const p=runtimeRuleProbes([rule(),rule(2,{targetPort:443}),rule(3,{hostId:16}),rule(4,{isForwardGroupTemplate:true}),rule(5,{targetIp:"0.0.0.0",targetPort:1}),rule(6,{protocol:"udp"}),rule(7,{isRunning:false})]);
  assert.equal(p.length,3);assert.equal(p[0].targetIp,"backend.example.test");
  assert.equal(runtimeRuleProbes([rule(1,{targetIp:"changed.example.test"})])[0].key===p[0].key,false);
  assert.equal(address("BACKEND.Example.Test."),"backend.example.test");
});
test("duplicate TCP endpoints retain both rule identities without doubling counts",()=>{
  const [p]=runtimeRuleProbes([rule(),rule(2,{sourcePort:31594,protocol:"both"})]);
  assert.deepEqual(p.ruleIds,[1,2]);assert.equal(p.protocol,"both");assert.equal(p.udpVerified,false);
  const [m]=nativeRuleMeasurements([p],[row(),row({ruleId:2})],now);
  assert.equal(m.measurement.totals.attempts,3);assert.equal(m.ruleMeasurements.length,2);
  assert.equal(m.rules[1].sourcePort,31594);
});
test("same node pair ports independently preserve failure instead of selecting a successful representative",()=>{
  const probes=nativeRuleMeasurements(runtimeRuleProbes([rule(),rule(2,{targetPort:443})]),
    [row(),row({ruleId:2,probeCount:9,probeSuccesses:0,isTimeout:true,latencyMs:0})],now).map(p=>({...p,businessMatched:true}));
  const link=linkHealth(probes,true);
  assert.equal(link.state,"warn");assert.deepEqual(link.abnormalPorts.map(p=>p.port),[443]);
});
test("report gating preserves a five-minute-old success as fresh and never fabricates missing failed samples",()=>{
  const m=summarizeRows([row({recordedAt:now-330})],now,390,now-86400);
  assert.equal(m.state,"good");assert.equal(m.recent.attempts,3);assert.equal(m.recent.failures,0);
  const expired=summarizeRows([row({recordedAt:now-391})],now,390,now-86400);
  assert.equal(expired.state,"unknown");assert.equal(expired.fresh,false);
});
test("ICMP counts and latency are success weighted; zero-reply records do not add zero latency",()=>{
  const m=summarizeRows([row({latencyMs:10,probeCount:5,probeSuccesses:1}),row({recordedAt:now-10,latencyMs:20,probeCount:5,probeSuccesses:5}),row({recordedAt:now-5,latencyMs:0,probeCount:5,probeSuccesses:0,isTimeout:true})],now,180);
  assert.equal(m.totals.attempts,15);assert.equal(m.totals.successes,6);assert.equal(m.totals.latencyMs,110/6);
});
test("TCP normal plus failed ICMP is yellow, ICMP only never verifies business TCP",()=>{
  const [tcp]=nativeRuleMeasurements(runtimeRuleProbes([rule()]),[row()],now);
  const icmp={method:"ping",source:"independent-icmp",measurement:serviceMeasurement(service(),2,[row({serviceId:19,probeCount:5,probeSuccesses:0,isTimeout:true})],now)};
  assert.equal(linkHealth([{...tcp,businessMatched:true},icmp],true).state,"warn");
  const only=linkHealth([icmp],false);assert.equal(only.tcpHealthy,false);assert.notEqual(only.state,"bad");
});
test("fresh native observations take priority, with a fresh exact independent TCP fallback when native data expire",()=>{
  const [native]=nativeRuleMeasurements(runtimeRuleProbes([rule()]),[row()],now);
  const independent={...native,source:"independent-tcp",targetIp:"BACKEND.EXAMPLE.TEST.",businessMatched:true,
    measurement:summarizeRows([row({probeSuccesses:0,isTimeout:true,probeCount:9})],now,90)};
  assert.equal(linkHealth([{...native,businessMatched:true},independent],true).state,"good");
  independent.measurement=summarizeRows([row()],now,90);
  native.measurement=summarizeRows([row({recordedAt:now-500})],now,390) as any;
  assert.equal(linkHealth([{...native,businessMatched:true},independent],true).state,"good");
});
test("configuration changes isolate histories instead of relabeling ICMP rows as TCP",()=>{
  const changed=service({id:21,method:"tcping",targetPort:443,updatedAt:now-300});
  const m=serviceMeasurement(changed,2,[row({serviceId:21})],now);
  assert.equal(m.state,"warming");assert.equal(m.totals.attempts,0);assert.equal((m as any).historyUnverified,true);
  assert.notEqual(serviceFingerprint(changed),serviceFingerprint({...changed,targetPort:51426}));
});
test("legacy zero-default counters with a successful timeout flag do not become fabricated packet loss",()=>{
  const m=summarizeRows([row({probeSuccesses:0,isTimeout:false})],now,390);
  assert.equal(m.state,"unknown");assert.equal(m.totals.attempts,0);assert.equal(m.latestAt,null);assert.equal(m.rejectedLegacyRows,1);
});
test("severe TCP loss needs enough observations and remains distinct from sparse reporting",()=>{
  assert.equal(summarizeRows([row({probeCount:12,probeSuccesses:3})],now,390).state,"bad");
  assert.equal(summarizeRows([row({probeCount:3,probeSuccesses:1})],now,390).state,"warn");
});
test("only a single-host owned topology probe grants mutation rights",()=>{
  assert.equal(exclusiveTopologyService(service(),1,2),true);
  for(const s of [service({userId:2}),service({hostScope:"all"}),service({hostIds:[2,16]}),service({name:"shared native"})])assert.equal(exclusiveTopologyService(s,1,2),false);
});
test("rule traffic needs its own source/identity and two fresh real deltas",()=>{
  const rows=[{ruleId:1,hostId:2,recordedAt:now-20,bytesIn:10,bytesOut:20},{ruleId:1,hostId:2,recordedAt:now-10,bytesIn:1000,bytesOut:2000}];
  assert.equal(ruleTraffic(rows,1,2,now)?.inKbps,0.8);
  assert.equal(ruleTraffic(rows,1,16,now),null);assert.equal(ruleTraffic(rows,2,2,now),null);
  assert.equal(ruleTraffic(rows.slice(1),1,2,now),null);assert.equal(ruleTraffic(rows,1,2,now+100),null);
});

test("browser native states keep stale and display distinct and never fall back to host totals",()=>{
  const context:any={};vm.runInNewContext(fs.readFileSync("client/public/fx-network-monitor/native-state.js","utf8"),context);
  const ui=context.FXMonitorNative;
  const native={generatedAt:now,receivedAt:now*1000,ruleTraffic:[{key:"rule_1@h",ruleId:1,inKbps:2,outKbps:3,latestAt:now-10}],hostTraffic:[{hostId:2,inKbps:10000,outKbps:20000}]};
  assert.equal(ui.edgeTraffic([{from:"host-2",trafficHost:"h"}],native,now*1000),null);
  assert.equal(ui.edgeTraffic([{trafficKeys:["rule_1@h"]},{trafficKeys:["rule_1@h"]}],native,now*1000).totalKbps,5);
  assert.equal(ui.edgeTraffic([{trafficKeys:["missing@h"]}],native,now*1000),null);
  assert.equal(ui.groupStatus([],native,now*1000,false).state,"display");
  assert.equal(ui.routeState([{state:"good",rtt:10},{state:"unknown",rtt:null}]),"unknown");
  assert.equal(ui.routeState([{state:"good",rtt:10},{state:"warming",rtt:null}]),"warming");
  const [tcp]=nativeRuleMeasurements(runtimeRuleProbes([rule()]),[row()],now);
  assert.equal(ui.probeStatus({...tcp,businessMatched:true},native,now*1000+400000).state,"unknown");
  const icmp={method:"ping",measurement:serviceMeasurement(service(),2,[row({serviceId:19,probeCount:5,probeSuccesses:0,isTimeout:true})],now)};
  assert.equal(ui.groupStatus([{...tcp,businessMatched:true},icmp],native,now*1000,true).state,"warn");
});
