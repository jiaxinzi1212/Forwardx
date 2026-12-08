import { z } from "zod";
import { adminProcedure, router } from "../_core/trpc";
import { readGuangdongProbeView } from "../guangdongReferenceProbe";
import * as db from "../db";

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
      const batches = await Promise.all(ruleIds.map(async (ruleId) => {
        const rows = await db.getTrafficStats(ruleId, input.limit);
        return rows.map((row: any) => ({
          ruleId: Number(row.ruleId || ruleId),
          hostId: Number(row.hostId || 0),
          bytesIn: Math.max(0, Number(row.bytesIn) || 0),
          bytesOut: Math.max(0, Number(row.bytesOut) || 0),
          recordedAt: row.recordedAt,
        }));
      }));
      return batches.flat().filter(row => row.ruleId > 0 && row.hostId > 0);
    }),
});
