/* ForwardX native observations only. This module never schedules probes. */
(function(root) {
  'use strict';
  function age(native, at, now) {
    if (!Number.isFinite(Number(at))) return Infinity;
    return Math.max(0, Number(native.generatedAt) - Number(at)) + Math.max(0, (now - native.receivedAt) / 1000);
  }
  function probeStatus(probe, native, now) {
    const m=probe.measurement || {}, tcp=probe.method==='tcping', fresh=m.fresh && age(native,m.latestAt,now)<=m.maxAgeSeconds;
    let state=m.state || 'unknown',reason=m.reason || '暂无有效采样';
    if(m.latestAt && !fresh && state!=='warming') {state='unknown';reason='采样已过期，未推断业务中断';}
    if(tcp && !probe.businessMatched && state!=='warming') {state='unknown';reason='TCP端口与业务关系未验证';}
    if(!tcp && state==='good') state='unknown';
    const recent=m.recent || {}, t=m.totals || {};
    return {state,reason,stale:!fresh,fresh,rtt:fresh?recent.latencyMs:null,
      probe:fresh ? (recent.failures===recent.attempts && recent.attempts ? 'failed' : 'success') : null,
      recentFailure:fresh?recent.failurePercent:null,
      totals:{probes:tcp?(t.attempts||0):0,failures:tcp?(t.failures||0):0,sent:tcp?0:(t.attempts||0),lost:tcp?0:(t.failures||0)},
      latestAt:m.latestAt,rttState:state,failState:state,thresholds:{warn:Infinity,bad:Infinity,base:null,mode:'native'}};
  }
  function groupStatus(probes, native, now, business) {
    probes=preferNative(probes,native,now);
    const tcp=probes.filter(p=>p.method==='tcping' && p.businessMatched),icmp=probes.filter(p=>p.method==='ping');
    const states=tcp.map(p=>probeStatus(p,native,now));
    let state='unknown',reason='业务端口未验证';
    if(states.length && states.every(s=>s.state==='bad')) {state='bad';reason='业务TCP端口持续失败';}
    else if(states.some(s=>s.state==='bad'||s.state==='warn') || (states.some(s=>s.state==='good') && states.some(s=>s.state==='unknown'||s.state==='warming'))) {state='warn';reason='部分业务端口异常或未知';}
    else if(states.length && states.every(s=>s.state==='good')) {state='good';reason='业务TCP连接正常；UDP与应用协议未验证';}
    else if(states.some(s=>s.state==='warming') || (!states.length && probes.some(p=>probeStatus(p,native,now).state==='warming'))) {state='warming';reason='新配置正在积累样本';}
    const icmpBad=icmp.some(p=>{const s=probeStatus(p,native,now);return s.fresh && (p.measurement.recent?.failures||0)>0;});
    if(icmpBad && state!=='bad') {state='warn';reason=states.length?'业务TCP按端口判断；辅助ICMP异常':'仅ICMP异常；业务端口未验证';}
    if(!probes.length && !business) {state='display';reason='仅展示，未探测';}
    const valid=states.filter(s=>s.fresh && Number.isFinite(s.rtt));
    const fallback=!states.length?icmp.map(p=>probeStatus(p,native,now)).filter(s=>s.fresh && Number.isFinite(s.rtt)):[];
    const selected=valid.length?valid:fallback;
    const rtt=selected.length?selected.reduce((sum,s)=>sum+s.rtt,0)/selected.length:null;
    const affected=tcp.filter((p,i)=>states[i].state==='bad'||states[i].state==='warn').map(p=>p.targetPort);
    if(affected.length) reason+='；关注TCP端口 '+[...new Set(affected)].join('、');
    const accumulating=tcp.filter((p,i)=>states[i].state==='warming');
    if(accumulating.length) reason+='；'+accumulating.map(p=>'TCP '+p.targetPort).join('、')+' 等待当前配置的有效样本，不代表故障';
    const unknown=tcp.filter((p,i)=>states[i].state==='unknown');
    if(unknown.length)reason+='；TCP '+unknown.map(p=>p.targetPort).join('、')+' 数据过期或未知，未认定业务中断';
    if(state==='warming')reason='当前配置正在积累样本；历史配置不混入，等待新鲜且足量的数据，不代表故障';
    const businessVerified=states.length>0 && states.every((s,i)=>s.fresh && Number.isFinite(s.rtt) && ['good','warn'].includes(s.state)
      && tcp[i].measurement?.recent?.attempts>0 && tcp[i].measurement.recent.failures===0);
    return {state,reason,rtt,businessVerified,latencyKind:valid.length?'TCP':fallback.length?'ICMP':'未知',stale:states.length>0 && states.every(s=>!s.fresh),count:probes.length,
      rttText:rtt===null?(state==='display'?'仅展示':state==='warming'?'积累采样':'暂无有效采样'):(tcp.length?'TCP ':'ICMP ')+rtt.toFixed(1)+' ms'};
  }
  function preferNative(probes,native,now) {
    const groups=new Map(),result=probes.filter(p=>p.method!=='tcping');
    const normalized=v=>String(v||'').trim().toLowerCase().replace(/^\[|\]$/g,'').replace(/\.$/,'');
    const rank={bad:5,warn:4,good:3,warming:2,unknown:1,display:0};
    for(const p of probes.filter(p=>p.method==='tcping')) {
      const key=JSON.stringify([p.hostId,normalized(p.targetIp),Number(p.targetPort)]);
      groups.set(key,[...(groups.get(key)||[]),p]);
    }
    for(const group of groups.values()) {
      const fresh=group.filter(p=>probeStatus(p,native,now).fresh),nativeFresh=fresh.filter(p=>p.source==='native-rule');
      const originals=group.filter(p=>p.source==='native-rule');
      const candidates=nativeFresh.length?nativeFresh:fresh.length?fresh:originals.length?originals:group;
      result.push([...candidates].sort((a,b)=>rank[probeStatus(b,native,now).state]-rank[probeStatus(a,native,now).state])[0]);
    }
    return result;
  }
  function edgeTraffic(edges, native, now) {
    const manual=edges.find(e=>e.trafficScope && e.trafficKey);
    const keys=manual?[manual.trafficKey]:[...new Set(edges.flatMap(e=>e.trafficKeys || (e.trafficKey?[e.trafficKey]:[])))];
    if(!keys.length) return null;
    const rows=keys.map(k=>trafficReading(k,native,now));
    const fresh=rows.every(Boolean),known=keys.every(k=>(native.trafficSources||[]).some(s=>s.key===k));
    if(!fresh && !known)return null;
    const scope=manual?.trafficScope||'link',reference=scope!=='link';
    const incoming=fresh?rows.reduce((n,r)=>n+r.inKbps,0):null,outgoing=fresh?rows.reduce((n,r)=>n+r.outKbps,0):null;
    const aggregate=keys.length>1?'SUM@'+keys.join('|'):keys[0];
    return {key:aggregate,label:keys.length===1?'规则独立流量':keys.length+'条对应规则合计',
      host:scope==='host-reference'?'整机参考':'rule',inKbps:incoming,outKbps:outgoing,totalKbps:fresh?incoming+outgoing:null,
      scope,reference,fresh,status:fresh?'ready':'stale-or-missing',latestAt:fresh?Math.min(...rows.map(r=>r.latestAt)):null,
      source:scope==='host-reference'?'原生host_metrics整机速率（参考，非本链路实测）':reference?'原生traffic_stats上游关联规则（参考，非本链路实测）':'原生traffic_stats规则增量',
      choices:[...(keys.length>1?[{key:aggregate,label:'对应规则合计（规则ID去重）'}]:[]),...keys.map((key,i)=>({key,label:(reference?'参考 · ':'')+((native.trafficSources||[]).find(s=>s.key===key)?.label || '运行规则 #'+rows[i]?.ruleId)}))]};
  }
  function trafficReading(key,native,now) {
    if(key?.startsWith('SUM@')) {
      const rows=[...new Set(key.slice(4).split('|'))].map(k=>k.startsWith('rule_')?trafficReading(k,native,now):null);
      if(!rows.length||rows.some(r=>!r))return null;
      return {inKbps:rows.reduce((n,r)=>n+r.inKbps,0),outKbps:rows.reduce((n,r)=>n+r.outKbps,0),
        totalKbps:rows.reduce((n,r)=>n+r.totalKbps,0),latestAt:Math.min(...rows.map(r=>r.latestAt))};
    }
    const row=key?.startsWith('HOST@')?(native.hostTraffic||[]).find(r=>r.hostId===Number(key.slice(5))):(native.ruleTraffic||[]).find(r=>r.key===key);
    return row && Number.isFinite(row.inKbps) && Number.isFinite(row.outKbps) && age(native,row.latestAt,now)<=90 ? {...row,totalKbps:row.inKbps+row.outKbps} : null;
  }
  function globalTraffic(nodes,native,now) {
    const ids=[...new Set(nodes.map(n=>Number(String(n.id).match(/^host-(\d+)$/)?.[1])).filter(Boolean))];
    const selected=nodes.filter(n=>n.role==='entry' && ids.includes(Number(String(n.id).slice(5))));
    const hosts=[...new Set((selected.length?selected:nodes.filter(n=>/^host-\d+$/.test(n.id))).map(n=>Number(n.id.slice(5))))];
    const rows=hosts.map(id=>trafficReading('HOST@'+id,native,now)).filter(Boolean);
    return {inKbps:rows.length?rows.reduce((n,r)=>n+r.inKbps,0):null,outKbps:rows.length?rows.reduce((n,r)=>n+r.outKbps,0):null,
      fresh:rows.length,total:hosts.length,scope:selected.length?'当前拓扑入口主机整机合计':'当前拓扑已管理主机整机合计',
      note:'按hostId每台计一次；不累加规则、连线或参考绑定，不表示端到端净流量'};
  }
  function routeSummary(hops) {
    const kinds=[...new Set(hops.filter(h=>Number.isFinite(h.rtt)).map(h=>h.latencyKind||'未知'))];
    const latencyKind=kinds.length>1?'混合':kinds[0]||'未知';
    return {latencyKind,businessVerified:hops.length>0 && hops.every(h=>h.businessVerified===true && h.latencyKind==='TCP' && Number.isFinite(h.rtt)),
      latencyLabel:latencyKind+' 分段RTT之和（非端到端实测）'};
  }
  function bindingOptions(edge,native,graph,probes) {
    graph=[...(native.trafficGraph||[]),...graph];
    const p=probes.find(p=>p.key===edge.probeKey);
    const norm=value=>String(value||'').trim().toLowerCase().replace(/^\[|\]$/g,'').replace(/\.$/,'');
    const reaches=(start,target)=>{
      const queue=[start],seen=new Set(queue);
      for(let i=0;i<queue.length && i<512;i++)for(const e of graph.filter(e=>e.from===queue[i])) {
        if(e.to===target)return true;if(!seen.has(e.to)){seen.add(e.to);queue.push(e.to);}
      }
      return false;
    };
    return (native.trafficSources||[]).flatMap(s=>{
      const own=s.kind==='rule' && s.from===edge.from && s.to===edge.to && (edge.businessRules?.some(r=>r.id===s.ruleId)
        || (p?.method==='tcping' && p.businessMatched && (p.rules?.some(r=>r.id===s.ruleId) || (norm(p.targetIp)===norm(s.targetIp) && Number(p.targetPort)===s.targetPort))));
      const scope=own?'link':s.kind==='host' && s.from===edge.from?'host-reference':s.kind==='rule' && s.to!==edge.to && (s.to===edge.from||reaches(s.to,edge.from))?'upstream-reference':null;
      return scope?[{...s,scope}]:[];
    });
  }
  function routeState(hops) {
    if(hops.some(h=>h.state==='bad'))return 'bad';
    if(hops.some(h=>h.state==='warn'))return 'warn';
    if(hops.some(h=>h.state==='warming'))return 'warming';
    if(hops.length && hops.every(h=>h.state==='display'))return 'display';
    if(!hops.length || hops.some(h=>h.state!=='good'||!Number.isFinite(h.rtt)))return 'unknown';
    return 'good';
  }
  root.FXMonitorNative=Object.freeze({age,probeStatus,groupStatus,edgeTraffic,trafficReading,globalTraffic,routeSummary,bindingOptions,preferNative,routeState});
})(globalThis);
