import { z } from "zod";
import { adminProcedure, router } from "../_core/trpc";
import { readGuangdongProbeView } from "../guangdongReferenceProbe";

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
});
