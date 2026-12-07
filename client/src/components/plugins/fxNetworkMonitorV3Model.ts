export type CarrierId = "telecom" | "unicom" | "mobile";
export type NetworkRegion = "asia" | "us";
export type NetworkLayerId = "carrier" | "line" | "transit" | "exit";

export type V3Node = {
  id: string;
  name: string;
  layer: NetworkLayerId;
  kind: "carrier" | "managed-host" | "external";
  forwardXHostId?: number;
};

export type V3Layer = {
  id: NetworkLayerId;
  name: string;
  nodes: V3Node[];
};

export type V3Profile = {
  id: NetworkRegion;
  name: string;
  layers: V3Layer[];
};

export type CandidateConnection = {
  id: string;
  profileId: NetworkRegion;
  fromNodeId: string;
  toNodeId: string;
  observed: false;
  health: "unknown";
};

export type CandidatePath = {
  id: string;
  profileId: NetworkRegion;
  nodeIds: string[];
};

export type CarrierAsnHint = {
  carrierId: CarrierId;
  label: string;
  candidateAsns: number[];
  verified: false;
};

// These are discovery hints only. Actual carrier attribution must use the
// ASN/network metadata returned by the probe provider and be explicitly verified.
export const CARRIER_ASN_HINTS: CarrierAsnHint[] = [
  { carrierId: "telecom", label: "中国电信", candidateAsns: [4134], verified: false },
  { carrierId: "unicom", label: "中国联通", candidateAsns: [4837], verified: false },
  { carrierId: "mobile", label: "中国移动", candidateAsns: [9808, 24400, 56048, 24445], verified: false },
];

const carrierNodes: V3Node[] = [
  { id: "carrier:telecom", name: "中国电信", layer: "carrier", kind: "carrier" },
  { id: "carrier:unicom", name: "中国联通", layer: "carrier", kind: "carrier" },
  { id: "carrier:mobile", name: "中国移动", layer: "carrier", kind: "carrier" },
];

const asiaProfile: V3Profile = {
  id: "asia",
  name: "亚洲线路",
  layers: [
    { id: "carrier", name: "国内运营商", nodes: carrierNodes },
    { id: "line", name: "入口 / 线路机", nodes: [
      { id: "host:hk-wildgrass", name: "香港-野草云", layer: "line", kind: "managed-host" },
      { id: "host:hk-aliyun-cdt", name: "香港-阿里云CDT", layer: "line", kind: "managed-host" },
      { id: "host:my-evoxt", name: "马来-EVOXT", layer: "line", kind: "managed-host" },
    ] },
    { id: "transit", name: "中转机", nodes: [
      { id: "host:hk-haichuang", name: "香港-海创", layer: "transit", kind: "managed-host" },
      { id: "host:sg-data", name: "新加坡-Data", layer: "transit", kind: "managed-host" },
    ] },
    { id: "exit", name: "落地 / 出口", nodes: [
      { id: "external:sg-isp", name: "新加坡ISP出口", layer: "exit", kind: "external" },
      { id: "external:my-residential", name: "马来家宽出口", layer: "exit", kind: "external" },
      { id: "external:my-landing", name: "马来落地出口", layer: "exit", kind: "external" },
      { id: "external:th-residential", name: "泰国家宽出口", layer: "exit", kind: "external" },
      { id: "external:vn-residential", name: "越南家宽出口", layer: "exit", kind: "external" },
    ] },
  ],
};

const usProfile: V3Profile = {
  id: "us",
  name: "美国线路",
  layers: [
    { id: "carrier", name: "国内运营商", nodes: carrierNodes },
    { id: "line", name: "入口 / 线路机", nodes: [
      { id: "host:bwh-1", name: "瓦工一号", layer: "line", kind: "managed-host" },
      { id: "host:bwh-2", name: "瓦工二号", layer: "line", kind: "managed-host" },
      { id: "host:us-annual-data", name: "美国年费-Data", layer: "line", kind: "managed-host" },
    ] },
    { id: "transit", name: "中转机", nodes: [
      { id: "host:phoenix", name: "美国-凤凰城", layer: "transit", kind: "managed-host" },
    ] },
    { id: "exit", name: "落地 / 出口", nodes: [
      { id: "host:nmy-la", name: "牛马云-洛杉矶", layer: "exit", kind: "managed-host" },
      { id: "host:nmy-seattle", name: "牛马云-西雅图", layer: "exit", kind: "managed-host" },
      { id: "external:us-residential-1", name: "美国伪家宽一号", layer: "exit", kind: "external" },
      { id: "external:us-residential-2", name: "美国伪家宽二号", layer: "exit", kind: "external" },
      { id: "external:uk-residential", name: "英国伪家宽", layer: "exit", kind: "external" },
    ] },
  ],
};

export const V3_PROFILES: V3Profile[] = [asiaProfile, usProfile];

export function validateProfile(profile: V3Profile): string[] {
  const errors: string[] = [];
  const expected: NetworkLayerId[] = ["carrier", "line", "transit", "exit"];
  if (profile.layers.length !== expected.length) errors.push("线路必须包含 carrier、line、transit、exit 四层");
  const ids = new Set<string>();
  profile.layers.forEach((layer, index) => {
    if (layer.id !== expected[index]) errors.push("线路层级顺序错误：" + layer.id);
    if (!layer.nodes.length) errors.push("层级不能为空：" + layer.id);
    for (const node of layer.nodes) {
      if (!node.id || ids.has(node.id)) errors.push("节点 ID 为空或重复：" + node.id);
      ids.add(node.id);
      if (node.layer !== layer.id) errors.push("节点层级与所属层不一致：" + node.id);
      if (node.kind === "managed-host" && node.forwardXHostId !== undefined &&
          (!Number.isInteger(node.forwardXHostId) || node.forwardXHostId <= 0)) {
        errors.push("ForwardX host ID 无效：" + node.id);
      }
    }
  });
  return errors;
}

export function generateCandidateConnections(profile: V3Profile): CandidateConnection[] {
  const errors = validateProfile(profile);
  if (errors.length) throw new Error(errors.join("; "));
  const connections: CandidateConnection[] = [];
  for (let layerIndex = 0; layerIndex < profile.layers.length - 1; layerIndex++) {
    const current = profile.layers[layerIndex];
    const next = profile.layers[layerIndex + 1];
    for (const from of current.nodes) {
      for (const to of next.nodes) {
        connections.push({
          id: profile.id + ":" + from.id + "->" + to.id,
          profileId: profile.id,
          fromNodeId: from.id,
          toNodeId: to.id,
          observed: false,
          health: "unknown",
        });
      }
    }
  }
  return connections;
}

export function enumerateCandidatePaths(profile: V3Profile): CandidatePath[] {
  const errors = validateProfile(profile);
  if (errors.length) throw new Error(errors.join("; "));
  let paths: string[][] = profile.layers[0].nodes.map(node => [node.id]);
  for (const layer of profile.layers.slice(1)) {
    paths = paths.flatMap(path => layer.nodes.map(node => [...path, node.id]));
  }
  return paths.map(nodeIds => ({
    id: profile.id + ":" + nodeIds.join("->"),
    profileId: profile.id,
    nodeIds,
  }));
}

export function summarizeV3Inventory(profiles: V3Profile[] = V3_PROFILES) {
  const uniqueNodes = new Map<string, V3Node>();
  let candidateConnections = 0;
  let candidatePaths = 0;
  const perProfile = profiles.map(profile => {
    for (const layer of profile.layers) for (const node of layer.nodes) uniqueNodes.set(node.id, node);
    const connections = generateCandidateConnections(profile);
    const paths = enumerateCandidatePaths(profile);
    candidateConnections += connections.length;
    candidatePaths += paths.length;
    return {
      id: profile.id,
      nodes: new Set(profile.layers.flatMap(layer => layer.nodes.map(node => node.id))).size,
      candidateConnections: connections.length,
      candidatePaths: paths.length,
    };
  });
  return {
    uniqueNodes: uniqueNodes.size,
    candidateConnections,
    candidatePaths,
    perProfile,
  };
}
