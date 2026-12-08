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
      return db.getLatestTrafficSamplesByRuleIds(ruleIds, input.limit);
    }),
});
