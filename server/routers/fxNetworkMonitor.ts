import { z } from "zod";
import { adminProcedure, router } from "../_core/trpc";
import * as db from "../db";

export const fxNetworkMonitorRouter = router({
  // Read directly from this ForwardX panel's configured database.
  // No sidecar exporter, JSON snapshot, or second database is involved.
  trafficSamples: adminProcedure
    .input(z.object({
      ruleIds: z.array(z.number().int().positive()).max(500).default([]),
      limit: z.number().int().min(2).max(10).default(10),
    }))
    .query(async ({ input }) => {
      const ruleIds = Array.from(new Set(input.ruleIds)).slice(0, 500);
      if (!ruleIds.length) return [];
      return db.getLatestTrafficSamplesByRuleIds(ruleIds, input.limit);
    }),
});
