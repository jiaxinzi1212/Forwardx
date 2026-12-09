import { queryRaw } from "../dbRuntime";
import { quoteIdentifier as q } from "../dbCompat";

/** Exact runtime identities: never expand a template into children or merge
 * different source hosts. Per-pair bounds prevent one busy rule starving all. */
export async function readFxMonitorRows(table: "tcping_stats" | "traffic_stats" | "host_probe_service_stats", rules: any[], since: number, limit = 1000) {
  const result:any[]=[];
  const pairs=[...new Map(rules.map(r=>[`${Number(r.id)}:${Number(r.hostId)}`,r])).values()];
  for(let offset=0;offset<pairs.length;offset+=40) {
    const batch=pairs.slice(offset,offset+40);
    const idColumn=table==="host_probe_service_stats"?"serviceId":"ruleId";
    const columns=table==="tcping_stats" ? ["id","ruleId","hostId","latencyMs","isTimeout","probeCount","probeSuccesses","healthStatus","healthPending","recordedAt"]
      : table==="traffic_stats" ? ["id","ruleId","hostId","bytesIn","bytesOut","recordedAt"]
      : ["id","serviceId","hostId","latencyMs","isTimeout","probeCount","probeSuccesses","recordedAt"];
    const sql=batch.map(()=>`SELECT * FROM (SELECT ${columns.map(q).join(",")} FROM ${q(table)} WHERE ${q(idColumn) }=? AND ${q("hostId") }=? AND ${q("recordedAt") }>=? ORDER BY ${q("recordedAt")} DESC,${q("id")} DESC LIMIT ?)` ).join(" UNION ALL ");
    result.push(...await queryRaw<any>(sql,batch.flatMap(r=>[Number(r.id),Number(r.hostId),Math.max(since,Math.floor(new Date(r.updatedAt).getTime()/1000)||0),Math.max(2,Math.min(10000,limit))])));
  }
  return result;
}
