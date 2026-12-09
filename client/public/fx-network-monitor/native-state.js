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
    const recent=m.recent || {}, t=m.totals || {};
    return {state,reason,stale:!fresh,fresh,rtt:fresh?recent.latencyMs:null,
      probe:fresh ? (recent.failures===recent.attempts && recent.attempts ? 'failed' : 'success') : null,
      recentFailure:fresh?recent.failurePercent:null,
      totals:{probes:tcp?(t.attempts||0):0,failures:tcp?(t.failures||0):0,sent:tcp?0:(t.attempts||0),lost:tcp?0:(t.failures||0)},
      latestAt:m.latestAt,rttState:state,failState:state,thresholds:{warn:Infinity,bad:Infinity,base:null,mode:'native'}};
  }
  function groupStatus(probes, native, now, business) {
    probes=preferNative(probes,native,now);
    const states=probes.map(p=>probeStatus(p,native,now)),valid=states.filter(s=>s.fresh);
    let state='unknown',reason='采样缺失或过期';
    if(!probes.length){state=business?'unknown':'display';reason='暂无已配置网络探测';}
    else if(states.some(s=>s.state==='warming')){state='warming';reason='正在积累当前配置有效样本，不代表故障';}
    else if(valid.length!==states.length){state='unknown';reason='部分采样缺失或过期，不能确认全部探测状态';}
    else if(states.every(s=>s.state==='bad')){state='bad';reason='已配置的网络探测持续全部失败';}
    else if(states.some(s=>s.state==='bad'||s.state==='warn')){state='warn';reason='延迟波动、部分丢包或部分探测方式失败';}
    else if(states.every(s=>s.state==='good')){state='good';reason='已配置的网络探测正常；业务可用性未验证';}
    const labels=probes.filter((p,i)=>['warn','bad'].includes(states[i].state)).map(p=>p.method==='ping'?'ICMP':'TCP '+p.targetPort);
    if(labels.length)reason+='；关注 '+labels.join('、');
    const samples=states.filter(s=>s.fresh && Number.isFinite(s.rtt)),kinds=[...new Set(probes.filter((p,i)=>states[i].fresh && Number.isFinite(states[i].rtt)).map(p=>p.method==='ping'?'ICMP':'TCP'))];
    const rtt=samples.length?samples.reduce((n,s)=>n+s.rtt,0)/samples.length:null;
    const latencyKind=kinds.length>1?'混合':kinds[0]||'未知';
    const networkVerified=states.length>0 && states.every(s=>s.fresh && Number.isFinite(s.rtt) && ['good','warn'].includes(s.state));
    const businessVerified=probes.length>0 && probes.every((p,i)=>p.method==='tcping' && p.businessMatched && states[i].fresh && p.measurement?.recent?.failures===0);
    return {state,reason,rtt,networkVerified,businessVerified,latencyKind,count:probes.length,stale:valid.length!==states.length,
      rttText:rtt===null?(state==='warming'?'积累采样':'暂无有效采样'):latencyKind+' '+rtt.toFixed(1)+' ms'};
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
    const managed=nodes.filter(n=>/^host-\d+$/.test(n.id));
    const selected=managed.filter(n=>n.role==='entry');
    const hosts=[...new Set((selected.length?selected:managed).map(n=>Number(n.id.slice(5))))];
    const rows=hosts.map(id=>trafficReading('HOST@'+id,native,now)).filter(Boolean);
    return {inKbps:rows.length?rows.reduce((n,r)=>n+r.inKbps,0):null,outKbps:rows.length?rows.reduce((n,r)=>n+r.outKbps,0):null,
      fresh:rows.length,total:hosts.length,scope:selected.length?'当前拓扑入口主机整机合计':'当前拓扑已管理主机整机合计',
      note:'按hostId每台计一次；不累加规则、连线或参考绑定，不表示端到端净流量'};
  }
  function routeSummary(hops) {
    const kinds=[...new Set(hops.filter(h=>Number.isFinite(h.rtt)).map(h=>h.latencyKind||'未知'))];
    const latencyKind=kinds.length>1?'混合':kinds[0]||'未知';
    return {latencyKind,networkVerified:hops.length>0 && hops.every(h=>h.networkVerified===true && Number.isFinite(h.rtt)),
      businessVerified:hops.length>0 && hops.every(h=>h.businessVerified===true),latencyLabel:latencyKind+' 分段网络RTT之和（非端到端实测）'};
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
