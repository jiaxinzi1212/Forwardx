import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {linkHealth,summarizeRows,serviceMeasurement} from './fxMonitorNativeModel';
const root:any={};vm.runInNewContext(fs.readFileSync('client/public/fx-network-monitor/native-state.js','utf8'),root);
const ui=root.FXMonitorNative,now=1800000000,native={generatedAt:now,receivedAt:now*1000};
const probe=(method:string,successes:number,count=12)=>({method,hostId:1,targetIp:'target.test',targetPort:443,businessMatched:false,
 measurement:summarizeRows([{recordedAt:now-10,probeCount:count,probeSuccesses:successes,isTimeout:successes===0,latencyMs:successes?11:null}],now,90,now-1000)});
for(const [name,probes,state] of [
 ['unmatched standalone TCP',[probe('tcping',12)],'good'],['ICMP only',[probe('ping',12)],'good'],
 ['TCP good ICMP failed',[probe('tcping',12),probe('ping',0)],'warn'],
 ['TCP failed ICMP good',[probe('tcping',0),probe('ping',12)],'warn'],
 ['all configured failed',[probe('tcping',0),probe('ping',0)],'bad'],
 ['partial loss',[probe('ping',3)],'warn'],['missing method',[probe('tcping',12),{...probe('ping',12),measurement:{state:'unknown',fresh:false}}],'unknown']
] as any[])test('network semantics and client/server parity: '+name,()=>{
 assert.equal(linkHealth(probes,true).state,state);assert.equal(ui.groupStatus(probes,native,now*1000,true).state,state);
});
test('ICMP sustained failure stays red; new configuration and stale data stay isolated',()=>{
 const s=serviceMeasurement({id:1,method:'ping',intervalSeconds:60,createdAt:now-1000,updatedAt:now-1000},1,
 [{serviceId:1,hostId:1,recordedAt:now-10,probeCount:12,probeSuccesses:0,isTimeout:true,latencyMs:null}],now);
 assert.equal(s.state,'bad');
 const warming={...probe('tcping',12),measurement:{state:'warming',fresh:false}};
 assert.equal(ui.groupStatus([warming],native,now*1000,true).state,'warming');
 assert.equal(ui.probeStatus(probe('tcping',12),native,(now+200)*1000).state,'unknown');
});
test('effective ICMP and mixed network segments can rank independently of business matching',()=>{
 const m=ui.groupStatus([probe('tcping',12),probe('ping',12)],native,now*1000,true);
 assert.equal(m.networkVerified,true);assert.equal(m.businessVerified,false);assert.equal(m.latencyKind,'混合');
 const r=ui.routeSummary([m]);assert.equal(r.networkVerified,true);assert.match(r.latencyLabel,/非端到端实测/);
});
test('dynamic baseline uses only successful samples of the active configuration',()=>{
 const rows=[800,700,600].map(offset=>({recordedAt:now-offset,probeCount:3,probeSuccesses:3,isTimeout:false,latencyMs:10}));
 rows.push({recordedAt:now-10,probeCount:3,probeSuccesses:3,isTimeout:false,latencyMs:100});
 assert.equal(summarizeRows(rows,now,90,now-1000).state,'warn');
 assert.equal(summarizeRows(rows,now,90,now-400).baselineMs,null);
});
