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
      native:{version:"0.5.0",generatedAt:now,links:[{pair:"host-2->host-23",probeKeys:probes.map(p=>p.key)}],ruleTraffic:[{key:"rule_1@Source",ruleId:1,inKbps:2,outKbps:3,latestAt:now-10}],hostTraffic:[{hostId:2,inKbps:10000,outKbps:20000,latestAt:now-10}]}};
    w.fetch=async(url:any)=>({ok:true,status:200,json:async()=>String(url).includes('/api/v3/data')?{result:{labels:["time"],data:[]},view:{update_every:30},nodes:{}}:data});
    w.document.write(html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/g,""));
    w.eval(fs.readFileSync("client/public/fx-network-monitor/native-state.js","utf8"));
    const scripts=[...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].map(m=>m[1]).filter(x=>x.includes('function getProbeStatus'));
    assert.equal(scripts.length,1);
    const source=scripts[0];const at=source.lastIndexOf('})();');
    w.eval(source.slice(0,at)+`window.__fxTest={renderAll,renderEditor,openEdgeDetail,resolveEdgeTraffic,getProbeStatus,edgeGroupMetrics,applyNativeProbeResult,getConfig:()=>config,setEditor:()=>{editorTab='userping';probeMgr.status='ready';probeMgr.agents=serverMeta.agents;probeMgr.probes=[...serverMeta.probes.values()];}};`+source.slice(at));
    await new Promise<void>(resolve=>setImmediate(resolve));
    const h=w.__fxTest;assert.ok(h);
    h.renderAll(true);
    assert.ok(w.document.querySelector('.edge-g[data-state="warn"]'),"ICMP failure must not turn a TCP-normal link red");
    h.openEdgeDetail('host-2->host-23',probes[0].key);
    const text=w.document.getElementById('detail-body').textContent;
    for(const expected of ['原生转发规则','独立ICMP探针','12562','TCP/UDP','源Agent 在线','最新有效采样','traffic_stats'])assert.ok(text.includes(expected),expected);
    assert.equal(h.resolveEdgeTraffic([{from:'host-2',to:'host-23'}],{id:'host-2'},{id:'host-23'}),null);
    h.setEditor();h.renderEditor();
    assert.ok(w.document.querySelector('[name="interval"]'));
    assert.equal(w.document.getElementById('bp-port').value,'',"no guessed 443 default");
    assert.ok(w.document.body.textContent.includes('共享探针只读'));
    h.getConfig().settings.autoDiscover=false;
    h.getConfig().hiddenProbes=['fx-svc-31-h23','fx-svc-33-h17'];
    const created={key:'fx-svc-99-h2',serviceId:99,agent:'host-2',targetNodeId:'host-23',host:'203.0.113.23',method:'ping',mode:'icmp',managed:true};
    h.applyNativeProbeResult({probe:created,probes:[created]});
    assert.ok(h.getConfig().edges.some((e:any)=>e.probeKey===created.key),'new native services must display immediately when autoDiscover is off');
    assert.deepEqual([...h.getConfig().hiddenProbes],['fx-svc-31-h23','fx-svc-33-h17']);
  } finally {await w.happyDOM.close();}
});
