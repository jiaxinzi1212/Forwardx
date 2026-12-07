import assert from "node:assert/strict";
import test from "node:test";
import { filterZstaticNodes, parseZstaticNodeCatalog } from "./fxZstaticNodeCatalog";

test("imports the Besttrace-compatible Zstatic IPv4/IPv6 JSON shape", () => {
  const result = parseZstaticNodeCatalog(JSON.stringify({
    nodes_v4: [
      { name_cn: "『北京 电信 163 AS4134 』", asn: "AS4134", host: "bj-ct-v4.ip.zstaticcdn.com:80" },
      { name_cn: "『上海 联通 169 AS4837 』", asn: "AS4837", host: "sh-cu-v4.ip.zstaticcdn.com:80" },
      { name_cn: "『广东 移动 CMNET AS9808 』", asn: "AS9808", host: "gd-cm-v4.ip.zstaticcdn.com:80" },
    ],
    nodes_v6: [
      { name_cn: "『北京 电信 163 AS4134 』", asn: "AS4134", host: "bj-ct-v6.ip.zstaticcdn.com:80" },
    ],
  }));
  assert.equal(result.nodes.length, 4);
  assert.equal(result.nodes[0].carrier, "telecom");
  assert.equal(result.nodes[0].location, "北京");
  assert.equal(result.nodes[0].family, "ipv4");
  assert.equal(result.nodes[3].family, "ipv6");
  assert.ok(result.nodes.every(node => node.status === "unverified" && node.role === "reference-target"));
});

test("imports copied Zstatic page text with province and carrier labels", () => {
  const input = [
    "河北",
    "电信 he-ct-v4.ip.zstaticcdn.com:80",
    "联通 he-cu-v4.ip.zstaticcdn.com:80",
    "移动 he-cm-v4.ip.zstaticcdn.com:80",
    "北京",
    "电信 bj-ct-v4.ip.zstaticcdn.com:80",
  ].join("\n");
  const result = parseZstaticNodeCatalog(input);
  assert.equal(result.nodes.length, 4);
  assert.equal(result.nodes[0].location, "河北");
  assert.equal(result.nodes[0].carrier, "telecom");
  assert.equal(result.nodes[1].carrier, "unicom");
  assert.equal(result.nodes[2].carrier, "mobile");
  assert.equal(result.nodes[3].location, "北京");
});

test("deduplicates repeated nodes and defaults omitted port to 80", () => {
  const result = parseZstaticNodeCatalog([
    "广东",
    "电信 gd-ct-v4.ip.zstaticcdn.com",
    "电信 gd-ct-v4.ip.zstaticcdn.com:80",
  ].join("\n"));
  assert.equal(result.nodes.length, 1);
  assert.equal(result.nodes[0].port, 80);
});

test("rejects non-Zstatic domains and malformed ports", () => {
  assert.throws(() => parseZstaticNodeCatalog("电信 example.com:80"), /没有识别到/);
  assert.throws(() => parseZstaticNodeCatalog("电信 bj-ct-v4.ip.zstaticcdn.com:70000"), /没有识别到/);
});

test("filters nodes by carrier, IP family, and search query", () => {
  const nodes = parseZstaticNodeCatalog(JSON.stringify({
    nodes_v4: [
      { name_cn: "北京电信", asn: "AS4134", host: "bj-ct-v4.ip.zstaticcdn.com:80" },
      { name_cn: "上海联通", asn: "AS4837", host: "sh-cu-v4.ip.zstaticcdn.com:80" },
    ],
    nodes_v6: [
      { name_cn: "北京移动", asn: "AS9808", host: "bj-cm-v6.ip.zstaticcdn.com:80" },
    ],
  })).nodes;
  assert.equal(filterZstaticNodes(nodes, { carrier: "telecom" }).length, 1);
  assert.equal(filterZstaticNodes(nodes, { family: "ipv6" }).length, 1);
  assert.equal(filterZstaticNodes(nodes, { query: "上海" }).length, 1);
});
