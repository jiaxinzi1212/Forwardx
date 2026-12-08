import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

const TARGETS = {
  "gd-telecom": { label: "广东电信", host: "gd-ct-v4.ip.zstaticcdn.com" },
  "gd-unicom": { label: "广东联通", host: "gd-cu-v4.ip.zstaticcdn.com" },
  "gd-mobile": { label: "广东移动", host: "gd-cm-v4.ip.zstaticcdn.com" },
} as const;

const targetSchema = z.object({
  id: z.enum(["gd-telecom", "gd-unicom", "gd-mobile"]),
  label: z.string().max(32),
  carrier_label_unverified: z.string().max(32),
  target_host: z.string().max(253),
  target_port: z.literal(80),
  target_ip: z.string().ip({ version: "v4" }).nullable(),
  dns_ms: z.number().finite().nonnegative().max(120_000).nullable(),
  tcp_connect_ms: z.number().finite().nonnegative().max(120_000).nullable(),
  status: z.enum(["ok", "failed"]),
  error_class: z.string().max(64).nullable(),
}).superRefine((target, context) => {
  const expected = TARGETS[target.id];
  if (target.target_host !== expected.host || target.label !== expected.label ||
      target.carrier_label_unverified !== expected.label) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "reference target identity mismatch" });
  }
  if (target.status === "ok" && target.tcp_connect_ms === null) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "successful TCP probe must include connect time" });
  }
});

const sampleSchema = z.object({
  schema_version: z.literal(1),
  observed_at: z.string().datetime({ offset: true }),
  source: z.object({
    node: z.literal("MY-NAS"),
    configured_network_label: z.string().max(100),
    observed_source_asn: z.string().max(32).nullable(),
    carrier_verified: z.literal(false),
    vantage: z.literal("nas-outbound"),
  }),
  measurement: z.literal("tcp_ipv4_handshake"),
  direction: z.literal("MY-NAS -> Guangdong Zstatic reference targets"),
  scope: z.literal("personal-research-reference"),
  targets: z.array(targetSchema).length(3),
});

export type GuangdongProbeTarget = {
  id: keyof typeof TARGETS;
  label: string;
  targetHost: string;
  targetIp: string | null;
  dnsMs: number | null;
  tcpConnectMs: number | null;
  status: "ok" | "failed";
  errorClass: string | null;
};

export type GuangdongProbeSample = {
  observedAt: string;
  source: {
    node: "MY-NAS";
    configuredNetworkLabel: string;
    observedSourceAsn: string | null;
    carrierVerified: false;
    vantage: "nas-outbound";
  };
  targets: GuangdongProbeTarget[];
};

export type GuangdongProbePoint = {
  observedAt: string;
  telecomMs: number | null;
  unicomMs: number | null;
  mobileMs: number | null;
};

export type GuangdongProbeView = {
  available: boolean;
  reason: "not_configured" | "not_mounted" | "no_samples" | null;
  sourceLabel: "MY-NAS 出站（运营商归属未核验）";
  carrierVerified: false;
  latest: GuangdongProbeSample | null;
  history: GuangdongProbePoint[];
  sampleCount: number;
  invalidRecords: number;
  hours: number;
};

function normalizeSample(value: unknown): GuangdongProbeSample | null {
  const parsed = sampleSchema.safeParse(value);
  if (!parsed.success) return null;
  const input = parsed.data;
  const byId = new Map(input.targets.map((target) => [target.id, target]));
  const ids = Object.keys(TARGETS) as Array<keyof typeof TARGETS>;
  if (new Set(input.targets.map((target) => target.id)).size !== 3) return null;
  return {
    observedAt: input.observed_at,
    source: {
      node: input.source.node,
      configuredNetworkLabel: input.source.configured_network_label,
      observedSourceAsn: input.source.observed_source_asn,
      carrierVerified: false,
      vantage: input.source.vantage,
    },
    targets: ids.map((id) => {
      const target = byId.get(id)!;
      return {
        id,
        label: TARGETS[id].label,
        targetHost: target.target_host,
        targetIp: target.target_ip,
        dnsMs: target.dns_ms,
        tcpConnectMs: target.tcp_connect_ms,
        status: target.status,
        errorClass: target.error_class,
      };
    }),
  };
}

async function readRegularFile(filePath: string, maxBytes: number): Promise<string | null> {
  try {
    const info = await fs.lstat(filePath);
    if (!info.isFile() || info.isSymbolicLink() || info.size > maxBytes) return null;
    return await fs.readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function dayStrings(start: Date, end: Date): string[] {
  const cursor = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate()));
  const last = Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate());
  const days: string[] = [];
  while (cursor.getTime() <= last && days.length < 8) {
    days.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return days;
}

function pointFromSample(sample: GuangdongProbeSample): GuangdongProbePoint {
  const values = new Map(sample.targets.map((target) => [target.id, target.status === "ok" ? target.tcpConnectMs : null]));
  return {
    observedAt: sample.observedAt,
    telecomMs: values.get("gd-telecom") ?? null,
    unicomMs: values.get("gd-unicom") ?? null,
    mobileMs: values.get("gd-mobile") ?? null,
  };
}

export async function readGuangdongProbeView(input: {
  directory?: string | null;
  hours?: number;
  now?: number;
} = {}): Promise<GuangdongProbeView> {
  const hours = Math.max(1, Math.min(168, Math.floor(input.hours ?? 24)));
  const empty = (reason: GuangdongProbeView["reason"]): GuangdongProbeView => ({
    available: false,
    reason,
    sourceLabel: "MY-NAS 出站（运营商归属未核验）",
    carrierVerified: false,
    latest: null,
    history: [],
    sampleCount: 0,
    invalidRecords: 0,
    hours,
  });
  const directory = String(input.directory || "").trim();
  if (!directory) return empty("not_configured");
  let dirInfo;
  try {
    dirInfo = await fs.lstat(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return empty("not_mounted");
    throw error;
  }
  if (!dirInfo.isDirectory() || dirInfo.isSymbolicLink()) return empty("not_mounted");

  const now = input.now ?? Date.now();
  const since = now - hours * 3600_000;
  const nowDate = new Date(now);
  const startDate = new Date(since);
  const samples = new Map<string, GuangdongProbeSample>();
  let invalidRecords = 0;

  const latestRaw = await readRegularFile(path.join(directory, "latest.json"), 32 * 1024);
  if (latestRaw) {
    try {
      const latest = normalizeSample(JSON.parse(latestRaw));
      if (latest) {
        const timestamp = Date.parse(latest.observedAt);
        if (timestamp >= since && timestamp <= now + 60_000) samples.set(latest.observedAt, latest);
      } else invalidRecords++;
    } catch {
      invalidRecords++;
    }
  }

  for (const day of dayStrings(startDate, nowDate)) {
    const content = await readRegularFile(path.join(directory, day + ".jsonl"), 4 * 1024 * 1024);
    if (!content) continue;
    for (const line of content.split(/\r?\n/)) {
      if (!line.trim()) continue;
      if (line.length > 32 * 1024) {
        invalidRecords++;
        continue;
      }
      try {
        const sample = normalizeSample(JSON.parse(line));
        if (!sample) {
          invalidRecords++;
          continue;
        }
        const timestamp = Date.parse(sample.observedAt);
        if (timestamp >= since && timestamp <= now + 60_000) samples.set(sample.observedAt, sample);
      } catch {
        invalidRecords++;
      }
    }
  }

  const ordered = [...samples.values()].sort((a, b) => Date.parse(a.observedAt) - Date.parse(b.observedAt));
  const latest = ordered.at(-1) || null;
  return {
    available: ordered.length > 0,
    reason: ordered.length > 0 ? null : "no_samples",
    sourceLabel: "MY-NAS 出站（运营商归属未核验）",
    carrierVerified: false,
    latest,
    history: ordered.map(pointFromSample),
    sampleCount: ordered.length,
    invalidRecords,
    hours,
  };
}
