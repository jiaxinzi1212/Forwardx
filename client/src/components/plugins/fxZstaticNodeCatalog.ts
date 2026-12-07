export type ZstaticCarrier = "telecom" | "unicom" | "mobile" | "other";
export type ZstaticIpFamily = "ipv4" | "ipv6" | "unknown";
export type ZstaticImportFormat = "zstatic-json" | "zstatic-page-text";

export type ZstaticReferenceNode = {
  id: string;
  displayName: string;
  location: string;
  carrier: ZstaticCarrier;
  carrierLabel: string;
  asn: string | null;
  hostname: string;
  port: number;
  family: ZstaticIpFamily;
  source: "zstatic-reference";
  sourceFormat: ZstaticImportFormat;
  status: "unverified";
  role: "reference-target";
};

export type ZstaticImportResult = {
  nodes: ZstaticReferenceNode[];
  format: ZstaticImportFormat;
  warnings: string[];
};

const MAX_INPUT_CHARS = 1_000_000;
const MAX_NODES = 1_000;
const CARRIER_LABELS: Record<ZstaticCarrier, string> = {
  telecom: "电信",
  unicom: "联通",
  mobile: "移动",
  other: "其他",
};
const REGIONS = [
  "河北", "山西", "辽宁", "吉林", "黑龙江", "江苏", "浙江", "安徽",
  "福建", "江西", "山东", "河南", "湖北", "湖南", "广东", "海南",
  "四川", "贵州", "云南", "陕西", "甘肃", "青海", "内蒙古", "广西",
  "西藏", "宁夏", "新疆", "北京", "天津", "上海", "重庆",
];

function carrierFrom(value: string, asn: string | null): ZstaticCarrier {
  const normalizedAsn = (asn || "").toUpperCase().replace(/^AS/, "");
  if (normalizedAsn === "4134" || /电信|\bCT(?:-|\b)/i.test(value)) return "telecom";
  if (normalizedAsn === "4837" || /联通|\bCU(?:-|\b)/i.test(value)) return "unicom";
  if (["9808", "24400", "56048", "24445"].includes(normalizedAsn) || /移动|\bCM(?:-|\b)/i.test(value)) return "mobile";
  return "other";
}

function normalizeHost(raw: string): { hostname: string; port: number } | null {
  const value = raw.trim().replace(/^https?:\/\//i, "").replace(/\/$/, "");
  const match = value.match(/^([a-z0-9.-]+(?:\.ip\.zstaticcdn\.com))(?::(\d{1,5}))?$/i);
  if (!match) return null;
  const hostname = match[1].toLowerCase();
  const port = match[2] ? Number(match[2]) : 80;
  if (!hostname.endsWith(".ip.zstaticcdn.com") || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { hostname, port };
}

function familyFrom(value: string, fallback?: ZstaticIpFamily): ZstaticIpFamily {
  if (/-v4(?:\.|$)/i.test(value) || /\bnodes_v4\b/i.test(value)) return "ipv4";
  if (/-v6(?:\.|$)/i.test(value) || /\bnodes_v6\b/i.test(value)) return "ipv6";
  return fallback || "unknown";
}

function locationFromName(value: string): string {
  const clean = value.replace(/[『』「」【】\[\]]/g, " ").replace(/\s+/g, " ").trim();
  for (const region of REGIONS) {
    if (clean.startsWith(region) || clean.includes(" " + region + " ")) return region;
  }
  const first = clean.split(/[\s|｜]/)[0];
  return first && !/^(电信|联通|移动|中国电信|中国联通|中国移动)$/.test(first) ? first : "未标注地区";
}

function makeNode(input: {
  name?: unknown;
  host?: unknown;
  asn?: unknown;
  family?: ZstaticIpFamily;
  location?: string;
  sourceFormat: ZstaticImportFormat;
}): ZstaticReferenceNode | null {
  if (typeof input.host !== "string") return null;
  const parsed = normalizeHost(input.host);
  if (!parsed) return null;
  const name = typeof input.name === "string" ? input.name.trim() : "";
  const asn = typeof input.asn === "string" && input.asn.trim() ? input.asn.trim().toUpperCase() : null;
  const identity = [name, asn || "", parsed.hostname, String(parsed.port)].join(" ");
  const carrier = carrierFrom(identity, asn);
  const location = input.location || locationFromName(name);
  const displayName = name
    ? name.replace(/[『』「」【】\[\]]/g, "").replace(/\s+/g, " ").trim()
    : location + " " + CARRIER_LABELS[carrier];
  return {
    id: parsed.hostname + ":" + parsed.port,
    displayName: displayName || parsed.hostname,
    location,
    carrier,
    carrierLabel: CARRIER_LABELS[carrier],
    asn,
    hostname: parsed.hostname,
    port: parsed.port,
    family: familyFrom(parsed.hostname, input.family),
    source: "zstatic-reference",
    sourceFormat: input.sourceFormat,
    status: "unverified",
    role: "reference-target",
  };
}

function parseJson(raw: string): ZstaticImportResult | null {
  let data: any;
  try { data = JSON.parse(raw); } catch { return null; }
  const nodes: ZstaticReferenceNode[] = [];
  const append = (items: any, family: ZstaticIpFamily) => {
    if (!Array.isArray(items)) return;
    for (const item of items) {
      const node = makeNode({
        name: item?.name_cn || item?.name || item?.name_en,
        host: item?.host || item?.hostname,
        asn: item?.asn,
        family,
        sourceFormat: "zstatic-json",
      });
      if (node) nodes.push(node);
    }
  };
  if (Array.isArray(data?.nodes_v4) || Array.isArray(data?.nodes_v6)) {
    append(data.nodes_v4, "ipv4");
    append(data.nodes_v6, "ipv6");
  } else if (Array.isArray(data?.nodes)) {
    append(data.nodes, "unknown");
  } else if (Array.isArray(data)) {
    append(data, "unknown");
  } else {
    throw new Error("JSON 格式不支持：需要 nodes_v4 / nodes_v6 或 nodes 数组");
  }
  return finalize(nodes, "zstatic-json");
}

function parsePageText(raw: string): ZstaticImportResult {
  const nodes: ZstaticReferenceNode[] = [];
  const hostPattern = /([a-z0-9.-]+\\.ip\\.zstaticcdn\\.com(?::\\d{1,5})?)/gi;
  let previousHostEnd = 0;
  for (const match of raw.matchAll(hostPattern)) {
    const host = match[1];
    const index = match.index ?? 0;
    // Only inspect the text since the previous node for this row's carrier
    // label. Looking back across multiple rows can misclassify CU/CM as CT.
    const rowContext = raw.slice(previousHostEnd, index);
    const asnMatch = rowContext.match(/AS\\s?(\\d{3,6})/i);
    const asn = asnMatch ? "AS" + asnMatch[1] : null;
    const carrier = carrierFrom(rowContext + " " + host, asn);
    const prefix = raw.slice(0, index);
    let region = "未标注地区";
    let lastRegionIndex = -1;
    for (const candidate of REGIONS) {
      const candidateIndex = prefix.lastIndexOf(candidate);
      if (candidateIndex > lastRegionIndex) {
        lastRegionIndex = candidateIndex;
        region = candidate;
      }
    }
    const node = makeNode({
      name: region + " " + CARRIER_LABELS[carrier],
      host,
      asn,
      location: region,
      family: familyFrom(host),
      sourceFormat: "zstatic-page-text",
    });
    if (node) nodes.push(node);
    previousHostEnd = index + host.length;
  }
  return finalize(nodes, "zstatic-page-text");
}

function finalize(input: ZstaticReferenceNode[], format: ZstaticImportFormat): ZstaticImportResult {
  const unique = new Map<string, ZstaticReferenceNode>();
  for (const node of input) {
    const key = node.hostname + ":" + node.port;
    const previous = unique.get(key);
    if (!previous || (previous.family === "unknown" && node.family !== "unknown")) unique.set(key, node);
  }
  const nodes = [...unique.values()];
  if (!nodes.length) throw new Error("没有识别到有效的 Zstatic 节点地址。请粘贴官方节点页面文本或兼容 JSON。");
  if (nodes.length > MAX_NODES) throw new Error("节点数量超过安全上限 " + MAX_NODES);
  const warnings = [
    "节点仅作为参考目标，不是探测来源。",
    "节点名称和运营商标签不保证真实接入线路；实际 ASN / 网络归属需要独立核验。",
    "导入仅生成预览，不会自动发起探测或修改 ForwardX 配置。",
    "Zstatic 使用说明限定个人测试与研究参考，不用于商业网络质量评价或服务承诺。",
  ];
  if (nodes.length < 90) warnings.push("当前导入数量少于官网目录标示的 93 个运营商节点，可能是部分复制或较旧的数据源。");
  return { nodes, format, warnings };
}

export function parseZstaticNodeCatalog(raw: string): ZstaticImportResult {
  const input = String(raw || "").trim();
  if (!input) throw new Error("请先粘贴 Zstatic 节点页面文本或 JSON。");
  if (input.length > MAX_INPUT_CHARS) throw new Error("导入内容超过 1 MB，请分批导入。");
  const json = parseJson(input);
  return json || parsePageText(input);
}

export function filterZstaticNodes(
  nodes: ZstaticReferenceNode[],
  filters: { carrier?: ZstaticCarrier | "all"; family?: ZstaticIpFamily | "all"; query?: string },
) {
  const query = (filters.query || "").trim().toLowerCase();
  return nodes.filter(node =>
    (!filters.carrier || filters.carrier === "all" || node.carrier === filters.carrier) &&
    (!filters.family || filters.family === "all" || node.family === filters.family) &&
    (!query || [node.displayName, node.location, node.hostname, node.asn || "", node.carrierLabel].join(" ").toLowerCase().includes(query)),
  );
}
