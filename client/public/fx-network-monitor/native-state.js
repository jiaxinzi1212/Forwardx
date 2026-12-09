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
    return {state,reason,rtt,stale:states.length>0 && states.every(s=>!s.fresh),count:probes.length,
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
    const keys=[...new Set(edges.flatMap(e=>e.trafficKeys || (e.trafficKey?[e.trafficKey]:[])))];
    if(!keys.length) return null;
    const rows=keys.map(k=>(native.ruleTraffic||[]).find(r=>r.key===k && age(native,r.latestAt,now)<=90));
    if(rows.some(r=>!r))return null;
    const incoming=rows.reduce((n,r)=>n+r.inKbps,0),outgoing=rows.reduce((n,r)=>n+r.outKbps,0);
    return {key:keys[0],label:keys.length===1?'规则独立流量':keys.length+'条对应规则合计',
      host:'rule',inKbps:incoming,outKbps:outgoing,totalKbps:incoming+outgoing,
      source:'原生traffic_stats规则增量',choices:keys.map((key,i)=>({key,label:'运行规则 #'+rows[i].ruleId}))};
  }
  function routeState(hops) {
    if(hops.some(h=>h.state==='bad'))return 'bad';
    if(hops.some(h=>h.state==='warn'))return 'warn';
    if(hops.some(h=>h.state==='warming'))return 'warming';
    if(hops.length && hops.every(h=>h.state==='display'))return 'display';
    if(!hops.length || hops.some(h=>h.state!=='good'||!Number.isFinite(h.rtt)))return 'unknown';
    return 'good';
  }
  root.FXMonitorNative=Object.freeze({age,probeStatus,groupStatus,edgeTraffic,preferNative,routeState});
})(globalThis);
