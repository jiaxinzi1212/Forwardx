import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import vm from "node:vm";
import { Window } from "happy-dom";

const html=fs.readFileSync("client/public/fx-network-monitor/index.html","utf8");
test("all shipped inline scripts parse and keep the V0.4 layout storage key",()=>{
  for(const match of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g))if(match[1].trim())new vm.Script(match[1]);
  assert.ok(html.includes("const STORAGE_KEY = 'netdata_topo_ping_v1'"));
  assert.equal((html.match(/src="\/fx-network-monitor\/native-state.js/g)||[]).length,1);
});

test("actual embedded UI renders per-port native sources, Agent status and safe probe controls",async()=>{
  const w:any=new Window({url:"http://panel.example.test/fx-network-monitor/index.html?__forwardx_embed=1",settings:{disableJavaScriptEvaluation:true,disableJavaScriptFileLoading:true,disableCSSFileLoading:true}});
  try {
    Object.defineProperty(w,"top",{value:{}});
    w.requestAnimationFrame=()=>0;w.cancelAnimationFrame=()=>{};w.setTimeout=()=>0;w.clearTimeout=()=>{};
    w.ResizeObserver=class{observe(){}disconnect(){}};
    w.HTMLCanvasElement.prototype.getContext=function(){return new Proxy({canvas:this,measureText:(s:string)=>({width:String(s).length*7}),createLinearGradient:()=>({addColorStop(){}})}, {get:(target:any,key)=>key in target?target[key]:()=>{}});};
    w.SVGElement.prototype.getBBox=()=>({x:0,y:0,width:120,height:80});
    const now=Math.floor(Date.now()/1000);
    const measurement=(failures:number,method="tcping")=>({state:failures?"warn":"good",reason:failures?"辅助ICMP异常":"TCP建连正常",fresh:true,latestAt:now-10,maxAgeSeconds:390,
      recent:{attempts:method==="ping"?5:3,failures,successes:method==="ping"?5-failures:3-failures,failurePercent:failures?100:0,latencyMs:failures?null:20},
      totals:{attempts:method==="ping"?5:3,failures,successes:method==="ping"?5-failures:3-failures}});
    const probes=[{key:"fx-rule-1-h2-fixture",agent:"host-2",hostId:2,targetNodeId:"host-23",name:"Native 12562",host:"backend.example.test",targetIp:"backend.example.test",port:12562,targetPort:12562,
      source:"native-rule",method:"tcping",mode:"tcp_only",businessMatched:true,managed:false,rules:[{id:1,protocol:"both",sourcePort:22001}],measurement:measurement(0)},
      {key:"fx-svc-19-h2",serviceId:19,agent:"host-2",hostId:2,targetNodeId:"host-23",name:"ICMP",host:"203.0.113.23",targetIp:"203.0.113.23",source:"independent-icmp",method:"ping",mode:"icmp",managed:true,measurement:measurement(5,"ping")}];
    const data={agents:[{id:"host-2",name:"Source",online:true,type:"agent"},{id:"host-23",name:"Target",online:true,type:"agent"}],probes,
      topology:{nodes:[{id:"host-2",name:"Source",role:"entry",flag:"HK"},{id:"host-23",name:"Target",role:"exit",flag:"US"}],
        edges:[{id:"rule-1",from:"host-2",to:"host-23",probeKey:probes[0].key,trafficKeys:["rule_1@Source"],businessRules:[{id:1}]},{id:"probe-19",from:"host-2",to:"host-23",probeKey:probes[1].key}],settings:{}},
      native:{version:"0.5.1",generatedAt:now,links:[{pair:"host-2->host-23",probeKeys:probes.map(p=>p.key)}],ruleTraffic:[{key:"rule_1@Source",ruleId:1,inKbps:2,outKbps:3,latestAt:now-10}],hostTraffic:[{hostId:2,inKbps:10000,outKbps:20000,latestAt:now-10}],trafficSources:[{key:'HOST@2',kind:'host',hostId:2,from:'host-2',label:'Source 整机'}]}};
    w.fetch=async(url:any)=>({ok:true,status:200,json:async()=>String(url).includes('/api/v3/data')?{result:{labels:["time"],data:[]},view:{update_every:30},nodes:{}}:data});
    w.document.write(html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/g,""));
    w.eval(fs.readFileSync("client/public/fx-network-monitor/native-state.js","utf8"));
    const scripts=[...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].map(m=>m[1]).filter(x=>x.includes('function getProbeStatus'));
    assert.equal(scripts.length,1);
    const source=scripts[0];const at=source.lastIndexOf('})();');
    w.eval(source.slice(0,at)+`window.__fxTest={renderAll,renderEditor,openEdgeDetail,resolveEdgeTraffic,getProbeStatus,edgeGroupMetrics,applyNativeProbeResult,computeGlobalTraffic,trafficBindingField,applyTrafficBinding,normalizeConfig,enumerateChainRoutes,getTrafficChartKey:()=>trafficChartState.key,getConfig:()=>config,getProbes:()=>serverMeta.probes,setEdgeEditor:key=>{editorTab='edges';editingItem={kind:'edge',data:{...config.edges.find(e=>e.probeKey===key)}};},setEditor:()=>{editorTab='userping';probeMgr.status='ready';probeMgr.agents=serverMeta.agents;probeMgr.probes=[...serverMeta.probes.values()];}};`+source.slice(at));
    await new Promise<void>(resolve=>setImmediate(resolve));
    const h=w.__fxTest;assert.ok(h);
    h.renderAll(true);
    assert.ok(w.document.querySelector('.edge-g[data-state="warn"]'),"ICMP failure must not turn a TCP-normal link red");
    h.openEdgeDetail('host-2->host-23',probes[0].key);
    const text=w.document.getElementById('detail-body').textContent;
    for(const expected of ['原生转发规则','独立ICMP探针','12562','TCP/UDP','源Agent 在线','最新有效采样','traffic_stats'])assert.ok(text.includes(expected),expected);
    assert.equal(h.resolveEdgeTraffic([{from:'host-2',to:'host-23'}],{id:'host-2'},{id:'host-23'}),null);
    const rule=h.getConfig().edges.find((e:any)=>e.id==='rule-1');
    assert.match(h.trafficBindingField(rule),/整机参考（非本链路）/);
    h.applyTrafficBinding(rule,'HOST@2');
    assert.equal(h.normalizeConfig(h.getConfig()).edges.find((e:any)=>e.id==='rule-1').trafficScope,'host-reference');
    h.openEdgeDetail('host-2->host-23',probes[0].key);
    assert.match(w.document.getElementById('detail-body').textContent,/参考流量（非本链路实测）/);
    h.applyTrafficBinding(rule,'');
    data.native.ruleTraffic.push({key:'rule_2@Source',ruleId:2,inKbps:7,outKbps:11,latestAt:now-10});
    rule.trafficKeys=['rule_1@Source','rule_2@Source'];
    h.openEdgeDetail('host-2->host-23',probes[0].key);
    w.document.querySelector('[data-select-traffic="rule_2@Source"]').click();
    assert.equal(h.getTrafficChartKey(),'rule_2@Source','the selected rule must control both live values and chart');
    rule.trafficKeys=['rule_1@Source'];data.native.ruleTraffic.pop();
    h.setEditor();h.renderEditor();
    const form=w.document.getElementById('backend-probe-form');
    assert.equal(form.querySelector('[name="tcpInterval"]').value,'30');
    assert.equal(form.querySelector('[name="icmpInterval"]').value,'60');
    form.querySelector('[name="mode"]').value='tcp';form.querySelector('[name="mode"]').dispatchEvent(new w.Event('change'));
    assert.equal(form.querySelector('[name="tcpInterval"]').disabled,false);
    assert.equal(form.querySelector('[name="icmpInterval"]').disabled,false);
    assert.equal(w.document.querySelector('[data-batch-probe="'+probes[0].key+'"]').disabled,true);
    assert.equal(w.document.querySelector('[data-batch-probe="'+probes[1].key+'"]').disabled,false);
    assert.ok(w.document.getElementById('probe-filter-form'));
    assert.equal(h.computeGlobalTraffic(h.getConfig().nodes).inKbps,10000);
    assert.ok(w.document.getElementById('traffic-scope-note').textContent.includes('按hostId每台计一次'));
    assert.equal(w.document.getElementById('bp-port').value,'443',"default network TCP port");
    assert.ok(w.document.body.textContent.includes('共享探针只读'));
    const nodes=new Map(['a','b','c','d','e'].map(id=>[id,{id,name:id}]));
    const routes=h.enumerateChainRoutes([
      {id:'fast-icmp',from:'a',to:'b',rtt:1,state:'unknown',latencyKind:'ICMP',networkVerified:false},
      {id:'tcp',from:'a',to:'c',rtt:20,state:'good',latencyKind:'TCP',networkVerified:true},
      {id:'mixed-1',from:'a',to:'d',rtt:1,state:'good',latencyKind:'TCP',networkVerified:true},
      {id:'mixed-2',from:'d',to:'e',rtt:1,state:'unknown',latencyKind:'ICMP',networkVerified:false}
    ],null,nodes);
    assert.equal(routes[0].key,'a>c','unverified fast ICMP or mixed sums cannot outrank verified business TCP');
    assert.equal(routes.find((r:any)=>r.key==='a>d>e').latencyKind,'混合');
    assert.match(routes[0].latencyLabel,/非端到端实测/);
    h.getConfig().settings.autoDiscover=false;
    h.getConfig().hiddenProbes=['fx-svc-31-h23','fx-svc-33-h17'];
    const created={key:'fx-svc-99-h2',serviceId:99,agent:'host-2',targetNodeId:'host-23',host:'203.0.113.23',method:'ping',mode:'icmp',managed:true};
    h.applyNativeProbeResult({probe:created,probes:[created]});
    assert.ok(h.getConfig().edges.some((e:any)=>e.probeKey===created.key),'new native services must display immediately when autoDiscover is off');
    assert.deepEqual([...h.getConfig().hiddenProbes],['fx-svc-31-h23','fx-svc-33-h17']);
    // Exercise the real edge editor replacement path, not just its pure helper.
    h.setEdgeEditor(probes[1].key);h.renderEditor();
    const edgeForm=w.document.getElementById('edge-form');
    assert.ok(edgeForm);edgeForm.querySelector('[name="probeIcmpInterval"]').value='75';
    w.fetch=async()=>({ok:true,status:200,json:async()=>({ok:true,replacedKey:probes[1].key,probe:{...created,key:'fx-svc-100-h2',serviceId:100,interval:75},probes:[{...created,key:'fx-svc-100-h2',serviceId:100,interval:75}]})});
    await edgeForm.onsubmit({preventDefault(){}});
    assert.equal(h.getProbes().has(probes[1].key),false,'the old key must not be resurrected after replacement');
    assert.ok(h.getConfig().edges.some((e:any)=>e.probeKey==='fx-svc-100-h2'));
    assert.equal(h.getConfig().edges.some((e:any)=>e.probeKey===probes[1].key),false);
    assert.deepEqual([...h.getConfig().hiddenProbes],['fx-svc-31-h23','fx-svc-33-h17']);
  } finally {await w.happyDOM.close();}
});
