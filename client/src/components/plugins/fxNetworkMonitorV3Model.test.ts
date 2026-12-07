import assert from "node:assert/strict";
import test from "node:test";
import {
  CARRIER_ASN_HINTS,
  V3_PROFILES,
  enumerateCandidatePaths,
  generateCandidateConnections,
  summarizeV3Inventory,
  validateProfile,
} from "./fxNetworkMonitorV3Model";

test("approved Asia and US profiles validate", () => {
  for (const profile of V3_PROFILES) assert.deepEqual(validateProfile(profile), []);
});

test("full-mesh candidate edges match the approved counts", () => {
  const asia = V3_PROFILES.find(profile => profile.id === "asia")!;
  const us = V3_PROFILES.find(profile => profile.id === "us")!;
  assert.equal(generateCandidateConnections(asia).length, 25);
  assert.equal(generateCandidateConnections(us).length, 17);
});

test("candidate paths match 90 Asia and 45 US paths", () => {
  const asia = V3_PROFILES.find(profile => profile.id === "asia")!;
  const us = V3_PROFILES.find(profile => profile.id === "us")!;
  assert.equal(enumerateCandidatePaths(asia).length, 90);
  assert.equal(enumerateCandidatePaths(us).length, 45);
  assert.equal(enumerateCandidatePaths(asia).length + enumerateCandidatePaths(us).length, 135);
});

test("shared carrier sources are counted once across profiles", () => {
  const inventory = summarizeV3Inventory();
  assert.equal(inventory.uniqueNodes, 22);
  assert.equal(inventory.candidateConnections, 42);
  assert.equal(inventory.candidatePaths, 135);
});

test("candidate connections are unknown until a matching measurement exists", () => {
  const all = V3_PROFILES.flatMap(generateCandidateConnections);
  assert.ok(all.every(edge => edge.observed === false && edge.health === "unknown"));
});

test("carrier ASN hints are provisional and do not claim verified source identity", () => {
  assert.deepEqual(CARRIER_ASN_HINTS.map(item => item.carrierId), ["telecom", "unicom", "mobile"]);
  assert.ok(CARRIER_ASN_HINTS.every(item => item.verified === false && item.candidateAsns.length > 0));
});

test("invalid profiles reject duplicate IDs and empty layers", () => {
  const invalid = structuredClone(V3_PROFILES[0]);
  invalid.layers[1].nodes[0].id = invalid.layers[0].nodes[0].id;
  invalid.layers[2].nodes = [];
  assert.ok(validateProfile(invalid).some(message => message.includes("重复")));
  assert.ok(validateProfile(invalid).some(message => message.includes("不能为空")));
});
