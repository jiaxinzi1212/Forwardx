import { z } from "zod";
import { readFile } from "node:fs/promises";
import { adminProcedure, router } from "../_core/trpc";
import { readGuangdongProbeView } from "../guangdongReferenceProbe";
import * as db from "../db";

type LiveTrafficPayload = {
  generatedAt?: number;
  samples?: Array<{
    ruleId: number;
    hostId: number;
    bytesIn: number;
    bytesOut: number;
    recordedAt: number;
  }>;
  hosts?: Array<{
    id: number;
    isOnline: boolean;
    lastHeartbeat: number | null;
  }>;
};

async function readLiveTrafficPayload() {
  const sourcePath = String(process.env.FX_LIVE_TRAFFIC_SAMPLES_PATH || "").trim();
  if (!sourcePath) return null;
  const raw = await readFile(sourcePath, "utf8");
  if (Buffer.byteLength(raw, "utf8") > 5 * 1024 * 1024) {
    throw new Error("Live traffic sample file exceeds 5 MiB");
  }
  const payload = JSON.parse(raw) as LiveTrafficPayload;
  if (!payload || !Array.isArray(payload.samples) || !Array.isArray(payload.hosts)) {
    throw new Error("Live traffic sample file has an invalid schema");
  }
  return payload;
}

async function readLiveTrafficSamples(ruleIds: number[], limit: number) {
  const payload = await readLiveTrafficPayload();
  if (!payload) return db.getLatestTrafficSamplesByRuleIds(ruleIds, limit);
  const allowedRuleIds = new Set(ruleIds);
  return (payload.samples || []).slice(0, 20_000).flatMap((row) => {
    const ruleId = Number(row?.ruleId);
    const hostId = Number(row?.hostId);
    const recordedAt = Number(row?.recordedAt);
    const bytesIn = Number(row?.bytesIn);
    const bytesOut = Number(row?.bytesOut);
    if (!allowedRuleIds.has(ruleId) || !Number.isInteger(hostId) || hostId <= 0) return [];
    if (!Number.isFinite(recordedAt) || !Number.isFinite(bytesIn) || !Number.isFinite(bytesOut)) return [];
    if (bytesIn < 0 || bytesOut < 0) return [];
    return [{ ruleId, hostId, bytesIn, bytesOut, recordedAt }];
  });
}

export const fxNetworkMonitorRouter = router({
  guangdongReference: adminProcedure
    .input(z.object({
      hours: z.number().int().min(1).max(168).default(24),
    }))
    .query(async ({ input }) => {
      return readGuangdongProbeView({
        directory: process.env.FX_GUANGDONG_PROBE_DATA_DIR || null,
        hours: input.hours,
      });
    }),

  trafficSamples: adminProcedure
    .input(z.object({
      ruleIds: z.array(z.number().int().positive()).max(500).default([]),
      limit: z.number().int().min(2).max(10).default(2),
    }))
    .query(async ({ input }) => {
      const ruleIds = Array.from(new Set(input.ruleIds)).slice(0, 500);
      if (!ruleIds.length) return [];
      return readLiveTrafficSamples(ruleIds, input.limit);
    }),

  liveHostStatus: adminProcedure.query(async () => {
    const payload = await readLiveTrafficPayload();
    if (!payload) return [];
    return (payload.hosts || []).slice(0, 500).flatMap((host) => {
      const id = Number(host?.id);
      if (!Number.isInteger(id) || id <= 0 || typeof host?.isOnline !== "boolean") return [];
      const lastHeartbeat = host.lastHeartbeat == null ? null : Number(host.lastHeartbeat);
      return [{
        id,
        isOnline: host.isOnline,
        lastHeartbeat: Number.isFinite(lastHeartbeat) ? lastHeartbeat : null,
      }];
    });
  }),
});
