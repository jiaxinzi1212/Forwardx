/**
 * FX Mature Topology Canvas
 *
 * Adapted from the topology canvas, DAG layout, curve routing, flow-particle
 * animation, pan/zoom and pointer interactions in:
 * https://github.com/KJ20051223/netdata-topo-ping
 *
 * Copyright (c) 2026 netdata-topo-ping contributors
 * Original implementation is MIT licensed. See THIRD_PARTY_NOTICES.md.
 * ForwardX data mapping, health and traffic calculations remain native.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Maximize2, ZoomIn, ZoomOut } from "lucide-react";
import {
  directionSummaryLabel,
  directionTone,
  formatTrafficRate,
  summarizeBundleTraffic,
  toneColor,
  trafficFlowTier,
  type LinkBundle,
  type TopologyNode,
  type TrafficRate,
} from "./fxNetworkMonitorModel";

type Point = { x: number; y: number; col: number; row: number };
type PositionMap = Record<string, { x: number; y: number }>;
type Geometry = {
  d: string;
  pointAt: (t: number) => { x: number; y: number };
  lx?: number;
  ly?: number;
};
type Layout = {
  positions: Record<string, Point>;
  width: number;
  height: number;
  minX: number;
  minY: number;
  vertical: boolean;
  ranks: Map<string, number>;
  unlinkedCount: number;
  unlinkedY: number;
};

type Props = {
  nodes: TopologyNode[];
  bundles: LinkBundle[];
  trafficRates: Map<string, TrafficRate>;
  now: number;
  selectedBundleId: string;
  selectedNodeId: string;
  onSelectBundle: (id: string) => void;
  onSelectNode: (id: string) => void;
  manualPositions: PositionMap;
  setManualPositions: (update: (current: PositionMap) => PositionMap) => void;
  resetLayoutKey: number;
};

const NODE_W = 224;
const NODE_H = 74;
const COL_GAP = 280;
const ROW_GAP = 54;
const PAD_X = 96;
const PAD_Y = 64;

function computeMatureLayout(nodes: TopologyNode[], bundles: LinkBundle[], vertical: boolean): Layout {
  const linkedIds = new Set<string>();
  const inMap = new Map(nodes.map(node => [node.id, [] as string[]]));
  const outMap = new Map(nodes.map(node => [node.id, [] as string[]]));
  for (const bundle of bundles) {
    linkedIds.add(bundle.sourceId);
    linkedIds.add(bundle.targetId);
    if (inMap.has(bundle.targetId) && outMap.has(bundle.sourceId)) {
      outMap.get(bundle.sourceId)!.push(bundle.targetId);
      inMap.get(bundle.targetId)!.push(bundle.sourceId);
    }
  }

  const connectedNodes = nodes.filter(node => linkedIds.has(node.id));
  const unlinkedNodes = nodes.filter(node => !linkedIds.has(node.id));
  const ranks = new Map<string, number>();
  const visiting = new Set<string>();
  const getRank = (id: string): number => {
    if (ranks.has(id)) return ranks.get(id)!;
    if (visiting.has(id)) return 0;
    visiting.add(id);
    let rank = 0;
    for (const parent of inMap.get(id) || []) rank = Math.max(rank, getRank(parent) + 1);
    visiting.delete(id);
    ranks.set(id, rank);
    return rank;
  };

  connectedNodes.forEach(node => getRank(node.id));
  const maxRank = Math.max(0, ...ranks.values());
  const layers = Array.from({ length: maxRank + 1 }, () => [] as TopologyNode[]);
  // Preserve ForwardX's host/rule order, as the reference canvas does.
  // Alphabetically re-sorting layers creates avoidable edge crossings.
  connectedNodes.forEach(node => layers[ranks.get(node.id) || 0].push(node));

  const positions: Record<string, Point> = {};
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  let unlinkedY = 0;

  if (vertical) {
    const padX = 28, padY = 44, gapX = 24, gapY = 112;
    const maxCols = Math.max(1, ...layers.map(layer => layer.length));
    const totalW = maxCols * NODE_W + Math.max(0, maxCols - 1) * gapX;
    layers.forEach((layer, rank) => {
      const tierW = layer.length * NODE_W + Math.max(0, layer.length - 1) * gapX;
      const startX = padX + (totalW - tierW) / 2;
      const y = padY + rank * (NODE_H + gapY);
      layer.forEach((node, index) => {
        const x = startX + index * (NODE_W + gapX);
        positions[node.id] = { x, y, col: rank, row: index };
        minX = Math.min(minX, x - padX);
        minY = Math.min(minY, y - padY);
        maxX = Math.max(maxX, x + NODE_W + padX);
        maxY = Math.max(maxY, y + NODE_H + padY);
      });
    });
    if (!Number.isFinite(minX)) {
      minX = 0; minY = 0; maxX = 320; maxY = 420;
    }
    unlinkedY = maxY + 28;
    unlinkedNodes.forEach((node, index) => {
      const x = padX;
      const y = unlinkedY + 24 + index * (NODE_H + 28);
      positions[node.id] = { x, y, col: maxRank + 1, row: index };
      minX = Math.min(minX, x - padX);
      minY = Math.min(minY, y - padY);
      maxX = Math.max(maxX, x + NODE_W + padX);
      maxY = Math.max(maxY, y + NODE_H + padY);
    });
  } else {
    const maxRows = Math.max(1, ...layers.map(layer => layer.length));
    const totalH = maxRows * NODE_H + Math.max(0, maxRows - 1) * ROW_GAP;
    const bPadX = 24, bPadY = 20;
    layers.forEach((layer, col) => {
      const colH = layer.length * NODE_H + Math.max(0, layer.length - 1) * ROW_GAP;
      const startY = PAD_Y + (totalH - colH) / 2;
      const x = PAD_X + col * (NODE_W + COL_GAP);
      layer.forEach((node, row) => {
        const y = startY + row * (NODE_H + ROW_GAP);
        positions[node.id] = { x, y, col, row };
        minX = Math.min(minX, x - bPadX);
        minY = Math.min(minY, y - bPadY);
        maxX = Math.max(maxX, x + NODE_W + bPadX);
        maxY = Math.max(maxY, y + NODE_H + bPadY);
      });
    });
    if (!Number.isFinite(minX)) {
      minX = 0; minY = 0; maxX = 640; maxY = 340;
    }
    // Keep unlinked VPSs in a compact, separate row without forcing the
    // connected topology to shrink because of excessive empty padding.
    unlinkedY = maxY + 28;
    const perRow = 4;
    unlinkedNodes.forEach((node, index) => {
      const x = PAD_X + (index % perRow) * (NODE_W + 38);
      const y = unlinkedY + 24 + Math.floor(index / perRow) * (NODE_H + ROW_GAP);
      positions[node.id] = { x, y, col: maxRank + 1, row: index };
      minX = Math.min(minX, x - bPadX);
      minY = Math.min(minY, y - bPadY);
      maxX = Math.max(maxX, x + NODE_W + bPadX);
      maxY = Math.max(maxY, y + NODE_H + bPadY);
    });
  }

  return {
    positions,
    width: Math.max(maxX - minX, vertical ? 320 : 360),
    height: Math.max(maxY - minY, vertical ? 420 : 220),
    minX,
    minY,
    vertical,
    ranks,
    unlinkedCount: unlinkedNodes.length,
    unlinkedY,
  };
}

function buildVerticalEdgePath(x1: number, y1: number, x2: number, y2: number, _laneRatio: number): Geometry {
  const dy = y2 - y1;
  const c1y = y1 + Math.max(32, Math.abs(dy) * 0.45);
  const c2y = y2 - Math.max(32, Math.abs(dy) * 0.45);
  const d = `M ${x1} ${y1} C ${x1.toFixed(1)} ${c1y.toFixed(1)}, ${x2.toFixed(1)} ${c2y.toFixed(1)}, ${x2} ${y2}`;
  const pointAt = (t: number) => {
    const u = 1 - t;
    return {
      x: u*u*u*x1 + 3*u*u*t*x1 + 3*u*t*t*x2 + t*t*t*x2,
      y: u*u*u*y1 + 3*u*u*t*c1y + 3*u*t*t*c2y + t*t*t*y2,
    };
  };
  return { d, pointAt };
}

function buildEdgePath(x1: number, y1: number, x2: number, y2: number, laneRatio: number, bypassY: number | null = null): Geometry {
  const dy = y2 - y1, dx = x2 - x1;
  if (bypassY !== null && dx > 20) {
    const c1x = x1 + dx * 0.28, c2x = x2 - dx * 0.28;
    const d = `M ${x1} ${y1} C ${c1x.toFixed(1)} ${bypassY.toFixed(1)}, ${c2x.toFixed(1)} ${bypassY.toFixed(1)}, ${x2} ${y2}`;
    return {
      d,
      pointAt: (t: number) => {
        const u = 1 - t;
        return {
          x: u*u*u*x1 + 3*u*u*t*c1x + 3*u*t*t*c2x + t*t*t*x2,
          y: u*u*u*y1 + 3*u*u*t*bypassY + 3*u*t*t*bypassY + t*t*t*y2,
        };
      },
    };
  }
  if (Math.abs(dy) < 2) return { d: `M ${x1} ${y1} L ${x2} ${y2}`, pointAt: (t: number) => ({ x: x1 + dx*t, y: y1 }) };
  if (dx <= 20) {
    const mx = Math.max(x1, x2) + 46;
    const radius = Math.min(12, Math.abs(dy) / 2);
    const sign = dy > 0 ? 1 : -1;
    const d = `M ${x1} ${y1} H ${mx-radius} Q ${mx} ${y1} ${mx} ${y1+sign*radius} V ${y2-sign*radius} Q ${mx} ${y2} ${mx-radius} ${y2} H ${x2}`;
    return { d, pointAt: (t: number) => ({ x: mx, y: y1 + dy*t }) };
  }
  const c1x = x1 + dx * 0.46, c2x = x2 - dx * 0.46;
  const d = `M ${x1} ${y1} C ${c1x.toFixed(1)} ${y1}, ${c2x.toFixed(1)} ${y2}, ${x2} ${y2}`;
  return {
    d,
    pointAt: (t: number) => {
      const u = 1 - t;
      return {
        x: u*u*u*x1 + 3*u*u*t*c1x + 3*u*t*t*c2x + t*t*t*x2,
        y: u*u*u*y1 + 3*u*u*t*y1 + 3*u*t*t*y2 + t*t*t*y2,
      };
    },
  };
}

function placePillsOnCurves(models: Array<{ geometry: Geometry }>) {
  const samples = models.map(model => Array.from({ length: 19 }, (_, index) => model.geometry.pointAt((index + 1) / 20)));
  const placed: Array<{ x: number; y: number }> = [];
  const candidates = [0.5, 0.36, 0.64, 0.28, 0.72, 0.22, 0.78, 0.42, 0.58];
  models.forEach((model, index) => {
    let best = { score: -Infinity, point: model.geometry.pointAt(0.5) };
    for (const t of candidates) {
      const point = model.geometry.pointAt(t);
      let minOtherLine = 999;
      for (let j = 0; j < samples.length; j++) {
        if (j === index) continue;
        for (const sample of samples[j]) minOtherLine = Math.min(minOtherLine, Math.hypot(point.x - sample.x, point.y - sample.y));
      }
      let pillPenalty = 0;
      for (const previous of placed) {
        const dx = Math.abs(point.x - previous.x), dy = Math.abs(point.y - previous.y);
        if (dx < 92 && dy < 32) pillPenalty += 500 - (dx + dy * 2);
      }
      const score = Math.min(minOtherLine, 48) * 3 - pillPenalty - Math.abs(t - 0.5) * 26;
      if (score > best.score) best = { score, point };
    }
    model.geometry.lx = best.point.x;
    model.geometry.ly = best.point.y;
    placed.push(best.point);
  });
}

function rateSpec(kbps: number) {
  if (!Number.isFinite(kbps) || kbps < 1) return null;
  if (kbps >= 50_000) return { dur: "0.8s", r: "3.9", op: "1" };
  if (kbps >= 10_000) return { dur: "1.2s", r: "3.5", op: "0.98" };
  if (kbps >= 2_000) return { dur: "1.8s", r: "3.1", op: "0.94" };
  if (kbps >= 300) return { dur: "2.5s", r: "2.7", op: "0.88" };
  if (kbps >= 20) return { dur: "3.4s", r: "2.3", op: "0.78" };
  return { dur: "4.5s", r: "2.0", op: "0.65" };
}

function stateColor(node: TopologyNode) {
  return node.online === true ? "#4ade9f" : node.online === false ? "#fb7185" : "#64748b";
}

function getProbeLabel(bundle: LinkBundle) {
  return directionSummaryLabel(bundle) + (bundle.rules.length > 1 ? ` ×${bundle.rules.length}` : "");
}

type EdgeModel = {
  bundle: LinkBundle;
  geometry: Geometry;
  color: string;
  tone: string;
  label: string;
  trafficLabel: string;
  traffic: TrafficRate;
  inSpec: ReturnType<typeof rateSpec>;
  outSpec: ReturnType<typeof rateSpec>;
  flowActive: boolean;
  flowTier: string;
  sourceName: string;
  targetName: string;
};

export default function FxMatureTopologyCanvas(props: Props) {
  const {
    nodes, bundles, trafficRates, now, selectedBundleId, selectedNodeId,
    onSelectBundle, onSelectNode, manualPositions, setManualPositions, resetLayoutKey,
  } = props;
  const stageRef = useRef<HTMLDivElement | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const dragRef = useRef<any>(null);
  const touchesRef = useRef(new Map<number, { x: number; y: number }>());
  const pinchRef = useRef<any>(null);
  const suppressClickRef = useRef(false);
  const [stageWidth, setStageWidth] = useState(1200);
  const [zoom, setZoom] = useState(1);
  const zoomRef = useRef(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [hoverNodeId, setHoverNodeId] = useState("");
  const [hoverBundleId, setHoverBundleId] = useState("");

  useEffect(() => {
    const element = stageRef.current;
    if (!element) return;
    const update = () => setStageWidth(Math.max(320, Math.round(element.clientWidth || 1200)));
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const vertical = stageWidth < 680;
  const nodeLayoutKey = useMemo(() => JSON.stringify(nodes.map(node => [node.id, node.name, node.role])), [nodes]);
  const edgeLayoutKey = useMemo(() => JSON.stringify(bundles.map(bundle => [bundle.id, bundle.sourceId, bundle.targetId])), [bundles]);
  const layoutNodes = useMemo(
    () => (JSON.parse(nodeLayoutKey) as Array<[string, string, TopologyNode["role"]]>)
      .map(([id, name, role]) => ({ id, name, role } as TopologyNode)),
    [nodeLayoutKey],
  );
  const layoutBundles = useMemo(
    () => (JSON.parse(edgeLayoutKey) as Array<[string, string, string]>)
      .map(([id, sourceId, targetId]) => ({ id, sourceId, targetId } as LinkBundle)),
    [edgeLayoutKey],
  );
  const layout = useMemo(() => computeMatureLayout(layoutNodes, layoutBundles, vertical), [layoutNodes, layoutBundles, vertical]);
  const positions = useMemo(() => {
    const result: Record<string, Point> = { ...layout.positions };
    if (!vertical) {
      for (const [id, point] of Object.entries(manualPositions)) {
        if (!result[id]) continue;
        result[id] = { ...result[id], x: Math.max(8, Math.min(layout.width - NODE_W - 8, point.x)), y: Math.max(8, Math.min(layout.height - NODE_H - 8, point.y)) };
      }
    }
    return result;
  }, [layout, manualPositions, vertical]);

  const stageHeight = Math.max(620, layout.height + 100);
  const canvasWidth = vertical ? stageWidth : Math.max(stageWidth, 1000);
  const nodeById = useMemo(() => new Map(nodes.map(node => [node.id, node])), [nodes]);

  const fitView = useCallback(() => {
    const padX = stageWidth < 680 ? 20 : 64;
    const padY = stageWidth < 680 ? 48 : 64;
    const scale = Math.min(1.35, Math.max(stageWidth < 680 ? 0.22 : 0.28,
      (canvasWidth - padX) / Math.max(1, layout.width),
      (stageHeight - padY) / Math.max(1, layout.height)));
    zoomRef.current = scale;
    setZoom(scale);
    setPan({
      x: (canvasWidth - layout.width * scale) / 2 - layout.minX * scale,
      y: (stageHeight - layout.height * scale) / 2 - layout.minY * scale,
    });
  }, [canvasWidth, layout, stageHeight, stageWidth]);

  useEffect(() => {
    fitView();
  }, [fitView, resetLayoutKey]);

  const zoomAt = useCallback((factor: number, clientX?: number, clientY?: number) => {
    const svg = svgRef.current;
    const rect = svg?.getBoundingClientRect();
    const ox = clientX == null || !rect ? canvasWidth / 2 : clientX - rect.left;
    const oy = clientY == null || !rect ? stageHeight / 2 : clientY - rect.top;
    const current = zoomRef.current;
    const next = Math.min(2.6, Math.max(0.14, current * factor));
    const k = next / current;
    zoomRef.current = next;
    setZoom(next);
    setPan(previous => ({ x: ox - (ox - previous.x) * k, y: oy - (oy - previous.y) * k }));
  }, [canvasWidth, stageHeight]);

  const edgeModels = useMemo(() => {
    const outGroups = new Map<string, LinkBundle[]>();
    const inGroups = new Map<string, LinkBundle[]>();
    bundles.forEach(bundle => {
      if (!outGroups.has(bundle.sourceId)) outGroups.set(bundle.sourceId, []);
      if (!inGroups.has(bundle.targetId)) inGroups.set(bundle.targetId, []);
      outGroups.get(bundle.sourceId)!.push(bundle);
      inGroups.get(bundle.targetId)!.push(bundle);
    });
    const sortByOther = (list: LinkBundle[], key: "sourceId" | "targetId") => list.sort((a, b) => {
      const pa = positions[key === "sourceId" ? a.targetId : a.sourceId];
      const pb = positions[key === "sourceId" ? b.targetId : b.sourceId];
      return (pa?.y ?? 0) - (pb?.y ?? 0);
    });
    outGroups.forEach(list => sortByOther(list, "sourceId"));
    inGroups.forEach(list => sortByOther(list, "targetId"));
    const portOffset = (list: LinkBundle[], bundle: LinkBundle, base: number, maxSpread: number) => {
      if (list.length <= 1) return base;
      const index = list.indexOf(bundle);
      const spread = Math.min(maxSpread, (list.length - 1) * 14);
      return base - spread / 2 + spread * index / (list.length - 1);
    };

    let topBypass = 0, bottomBypass = 0;
    let minArcY = layout.minY, maxArcY = layout.minY + layout.height;
    const models: EdgeModel[] = bundles.flatMap((bundle, index) => {
      const source = positions[bundle.sourceId], target = positions[bundle.targetId];
      if (!source || !target) return [];
      const laneRatio = bundles.length > 1 ? 0.28 + (0.44 * (index % Math.min(bundles.length, 5))) / Math.max(1, Math.min(bundles.length, 5) - 1) : 0.5;
      let geometry: Geometry;
      if (vertical) {
        const x1 = portOffset(outGroups.get(bundle.sourceId)!, bundle, source.x + NODE_W / 2, 110);
        const x2 = portOffset(inGroups.get(bundle.targetId)!, bundle, target.x + NODE_W / 2, 110);
        geometry = buildVerticalEdgePath(x1, source.y + NODE_H, x2, target.y - 4, laneRatio);
      } else {
        const y1 = portOffset(outGroups.get(bundle.sourceId)!, bundle, source.y + NODE_H / 2, 34);
        const y2 = portOffset(inGroups.get(bundle.targetId)!, bundle, target.y + NODE_H / 2, 34);
        const x1 = source.x + NODE_W, x2 = target.x - 4;
        let bypassY: number | null = null;
        if ((target.col - source.col) > 1) {
          const midNodes = nodes.map(node => positions[node.id]).filter(point => point && point.col > source.col && point.col < target.col);
          const bandTop = Math.min(y1, y2) - 24, bandBottom = Math.max(y1, y2) + 24;
          const blocks = midNodes.filter(point => point.y + NODE_H >= bandTop && point.y <= bandBottom);
          if (blocks.length) {
            const obsTop = Math.min(...midNodes.map(point => point.y));
            const obsBottom = Math.max(...midNodes.map(point => point.y + NODE_H));
            const midY = (y1 + y2) / 2;
            if (Math.abs(midY - obsTop) <= Math.abs(midY - obsBottom)) {
              bypassY = obsTop - 52 - topBypass++ * 26;
              minArcY = Math.min(minArcY, bypassY - 20);
            } else {
              bypassY = obsBottom + 52 + bottomBypass++ * 26;
              maxArcY = Math.max(maxArcY, bypassY + 20);
            }
          }
        }
        geometry = buildEdgePath(x1, y1, x2, y2, laneRatio, bypassY);
      }
      const sourceNode = nodeById.get(bundle.sourceId);
      const traffic = summarizeBundleTraffic(bundle, sourceNode?.hostId || 0, trafficRates);
      const inSpec = rateSpec(traffic.inKbps);
      const outSpec = rateSpec(traffic.outKbps);
      const fresh = traffic.recordedAt > 0 && now - traffic.recordedAt >= -30_000 && now - traffic.recordedAt <= 45_000;
      const flowActive = bundle.rules.some(rule => rule.enabled) && fresh && (!!inSpec || !!outSpec);
      const tone = directionTone(bundle);
      const color = toneColor(tone);
      const trafficLabel = flowActive ? "⇄ " + formatTrafficRate(traffic.totalKbps) : "";
      const probeLabel = getProbeLabel(bundle);
      const label = probeLabel + (trafficLabel ? " · " + trafficLabel : "");
      return [{
        bundle, geometry, color, tone, label, trafficLabel, traffic, inSpec, outSpec,
        flowActive, flowTier: trafficFlowTier(traffic.totalKbps),
        sourceName: sourceNode?.name || bundle.sourceId,
        targetName: nodeById.get(bundle.targetId)?.name || bundle.targetId,
      }];
    });
    placePillsOnCurves(models);
    return models;
  }, [bundles, layout, nodeById, nodes, now, positions, trafficRates, vertical]);

  const relatedNodeIds = useMemo(() => {
    if (hoverBundleId) {
      const item = bundles.find(bundle => bundle.id === hoverBundleId);
      return new Set(item ? [item.sourceId, item.targetId] : []);
    }
    if (hoverNodeId) {
      const result = new Set([hoverNodeId]);
      bundles.forEach(bundle => {
        if (bundle.sourceId === hoverNodeId) result.add(bundle.targetId);
        if (bundle.targetId === hoverNodeId) result.add(bundle.sourceId);
      });
      return result;
    }
    return new Set<string>();
  }, [bundles, hoverBundleId, hoverNodeId]);

  const relatedBundleIds = useMemo(() => {
    if (hoverBundleId) return new Set([hoverBundleId]);
    if (hoverNodeId) return new Set(bundles.filter(bundle => bundle.sourceId === hoverNodeId || bundle.targetId === hoverNodeId).map(bundle => bundle.id));
    return new Set<string>();
  }, [bundles, hoverBundleId, hoverNodeId]);

  const handlePointerDown = (event: any) => {
    if (event.button !== undefined && event.button !== 0) return;
    const svg = svgRef.current;
    if (!svg) return;
    if (event.pointerType === "touch") {
      touchesRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (touchesRef.current.size === 2) {
        const [a, b] = [...touchesRef.current.values()];
        const rect = svg.getBoundingClientRect();
        pinchRef.current = {
          distance: Math.max(10, Math.hypot(b.x-a.x, b.y-a.y)),
          midX: (a.x+b.x)/2 - rect.left,
          midY: (a.y+b.y)/2 - rect.top,
          zoom,
          pan: { ...pan },
        };
        dragRef.current = null;
        return;
      }
    }
    const target = event.target as Element;
    const nodeGroup = target.closest?.("[data-node-id]") as SVGGElement | null;
    if (nodeGroup) {
      const id = nodeGroup.dataset.nodeId || "";
      const point = positions[id];
      if (!point) return;
      dragRef.current = { kind: "node", id: event.pointerId, nodeId: id, startX: event.clientX, startY: event.clientY, origin: { x: point.x, y: point.y }, moved: false };
    } else {
      dragRef.current = { kind: "pan", id: event.pointerId, startX: event.clientX, startY: event.clientY, origin: { ...pan }, moved: false };
    }
    try { svg.setPointerCapture(event.pointerId); } catch { /* browser may not support pointer capture */ }
  };

  const handlePointerMove = (event: any) => {
    if (event.pointerType === "touch" && touchesRef.current.has(event.pointerId)) {
      touchesRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (pinchRef.current && touchesRef.current.size === 2) {
        const [a, b] = [...touchesRef.current.values()];
        const rect = svgRef.current?.getBoundingClientRect();
        if (!rect) return;
        const distance = Math.max(10, Math.hypot(b.x-a.x, b.y-a.y));
        const midX = (a.x+b.x)/2 - rect.left, midY = (a.y+b.y)/2 - rect.top;
        const nextZoom = Math.min(2.6, Math.max(0.14, pinchRef.current.zoom * distance / pinchRef.current.distance));
        const factor = nextZoom / pinchRef.current.zoom;
        zoomRef.current = nextZoom;
        setZoom(nextZoom);
        setPan({
          x: midX - (pinchRef.current.midX - pinchRef.current.pan.x) * factor,
          y: midY - (pinchRef.current.midY - pinchRef.current.pan.y) * factor,
        });
        return;
      }
    }
    const drag = dragRef.current;
    if (!drag || drag.id !== event.pointerId) return;
    const dx = event.clientX - drag.startX, dy = event.clientY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) > (event.pointerType === "touch" ? 12 : 4)) {
      drag.moved = true;
      suppressClickRef.current = true;
    }
    if (!drag.moved) return;
    if (drag.kind === "pan") {
      setPan({ x: drag.origin.x + dx, y: drag.origin.y + dy });
      return;
    }
    setManualPositions(current => ({
      ...current,
      [drag.nodeId]: {
        x: Math.max(8, Math.min(layout.width - NODE_W - 8, drag.origin.x + dx / zoom)),
        y: Math.max(8, Math.min(layout.height - NODE_H - 8, drag.origin.y + dy / zoom)),
      },
    }));
  };

  const handlePointerUp = (event: any) => {
    if (event.pointerType === "touch") {
      touchesRef.current.delete(event.pointerId);
      if (touchesRef.current.size < 2) pinchRef.current = null;
    }
    if (dragRef.current?.id === event.pointerId) dragRef.current = null;
    try { svgRef.current?.releasePointerCapture(event.pointerId); } catch { /* ignore */ }
    window.setTimeout(() => { suppressClickRef.current = false; }, 0);
  };

  const wheelZoom = (event: any) => {
    event.preventDefault();
    zoomAt(event.deltaY < 0 ? 1.1 : 0.9, event.clientX, event.clientY);
  };

  const zoomBy = (factor: number) => zoomAt(factor);

  const stageStyle = {
    height: stageHeight,
    backgroundImage: "radial-gradient(var(--muted-foreground) 0.7px, transparent 0.7px)",
    backgroundSize: "24px 24px",
  } as const;

  return (
    <div className="relative">
      <div className="absolute right-3 top-3 z-10 flex items-center gap-1 rounded-lg border border-border/70 bg-card/90 p-1 shadow-sm backdrop-blur">
        <button type="button" className="rounded-md px-2 py-1 text-xs hover:bg-muted" onClick={fitView} title="适应画布"><Maximize2 className="h-4 w-4" /></button>
        <button type="button" className="rounded-md px-2 py-1 text-xs hover:bg-muted" onClick={() => zoomBy(0.88)} title="缩小"><ZoomOut className="h-4 w-4" /></button>
        <span className="min-w-10 text-center font-mono text-[11px] text-muted-foreground">{Math.round(zoom*100)}%</span>
        <button type="button" className="rounded-md px-2 py-1 text-xs hover:bg-muted" onClick={() => zoomBy(1.14)} title="放大"><ZoomIn className="h-4 w-4" /></button>
      </div>
      <div ref={stageRef} className="relative overflow-auto bg-muted/10" style={stageStyle}>
        <svg
          ref={svgRef}
          width={canvasWidth}
          height={stageHeight}
          viewBox={`0 0 ${canvasWidth} ${stageHeight}`}
          className="block touch-none"
          style={{ cursor: dragRef.current?.kind === "pan" ? "grabbing" : "grab", minWidth: vertical ? "100%" : 1000 }}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          onWheel={wheelZoom}
          onDoubleClick={fitView}
          role="img"
          aria-label="ForwardX 多跳转发网络拓扑与实时双向流量"
        >
          <defs>
            <linearGradient id="fx-node-bg" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--card)" />
              <stop offset="100%" stopColor="var(--background)" />
            </linearGradient>
            <filter id="fx-node-glow" x="-20%" y="-25%" width="140%" height="170%">
              <feDropShadow dx="0" dy="5" stdDeviation="7" floodColor="#60a5fa" floodOpacity="0.12" />
            </filter>
            <marker id="fx-edge-arrow-good" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto">
              <path d="M1 1.5 L8.5 5 L1 8.5 Z" fill="#4d6382" />
            </marker>
            <marker id="fx-edge-arrow-warn" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto">
              <path d="M1 1.5 L8.5 5 L1 8.5 Z" fill="#fbbf24" />
            </marker>
            <marker id="fx-edge-arrow-bad" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto">
              <path d="M1 1.5 L8.5 5 L1 8.5 Z" fill="#fb7185" />
            </marker>
            <marker id="fx-edge-arrow-normal" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto">
              <path d="M1 1.5 L8.5 5 L1 8.5 Z" fill="#4ade9f" />
            </marker>
          </defs>
          <g transform={`translate(${pan.x} ${pan.y}) scale(${zoom})`}>
            <g className="pointer-events-none">
              <text x={layout.minX + 12} y={layout.minY + 24} fontSize="14" fontWeight="650" fill="var(--muted-foreground)">{vertical ? "入口 / 中转 / 落地" : "入口 / 探测源"}</text>
              {!vertical && nodes.some(node => node.role === "relay") && <text x={layout.minX + NODE_W + COL_GAP - 10} y={layout.minY + 24} fontSize="14" fontWeight="650" fill="var(--muted-foreground)">中转</text>}
              {!vertical && <text x={layout.width - NODE_W - 28} y={layout.minY + 24} fontSize="14" fontWeight="650" fill="var(--muted-foreground)">落地 / 目标</text>}
              {layout.unlinkedCount > 0 && <g>
                <line x1={layout.minX + 12} x2={layout.width - 12} y1={layout.unlinkedY - 18} y2={layout.unlinkedY - 18} stroke="var(--border)" strokeDasharray="6 5" />
                <text x={layout.minX + 18} y={layout.unlinkedY + 4} fontSize="13" fontWeight="600" fill="var(--muted-foreground)">未关联转发规则的主机（{layout.unlinkedCount}）</text>
              </g>}
            </g>

            {edgeModels.map(model => {
              const { bundle, geometry, color, tone, label, inSpec, outSpec, flowActive, flowTier } = model;
              const active = selectedBundleId === bundle.id;
              const hovered = relatedBundleIds.has(bundle.id);
              const marker = tone === "critical" ? "fx-edge-arrow-bad" : tone === "warning" ? "fx-edge-arrow-warn" : tone === "normal" ? "fx-edge-arrow-normal" : "fx-edge-arrow-good";
              const labelText = label.length > 43 ? label.slice(0, 42) + "…" : label;
              const pillWidth = Math.max(176, Math.min(340, labelText.length * 7.1 + 24));
              const x = geometry.lx ?? geometry.pointAt(0.5).x;
              const y = geometry.ly ?? geometry.pointAt(0.5).y;
              const forwardColor = tone === "critical" ? "#fb7185" : tone === "warning" ? "#fbbf24" : "#4ade9f";
              const reverseColor = "#8bb6f8";
              return (
                <g key={bundle.id} className={hoverNodeId || hoverBundleId ? (hovered ? "opacity-100" : "opacity-15") : "opacity-100"} onPointerEnter={() => setHoverBundleId(bundle.id)} onPointerLeave={() => setHoverBundleId("")}>
                  <title>{model.sourceName + " → " + model.targetName + "\n" + label + "\n" + bundle.rules.map(rule => rule.name).join("\n")}</title>
                  <path d={geometry.d} fill="none" stroke="transparent" strokeWidth="20" className="cursor-pointer" onClick={() => { if (!suppressClickRef.current) onSelectBundle(bundle.id); }} />
                  <path d={geometry.d} fill="none" stroke="#070b12" strokeOpacity="0.18" strokeWidth="6" strokeLinecap="round" pointerEvents="none" />
                  <path d={geometry.d} fill="none" stroke={color} strokeWidth={flowTier === "heavy" ? 2.8 : flowTier === "med" ? 2.3 : active ? 2.5 : 1.8} strokeLinecap="round" strokeLinejoin="round" strokeDasharray={tone === "unknown" || tone === "disabled" ? "6 5" : undefined} markerEnd={`url(#${marker})`} pointerEvents="none" />
                  {flowActive && <g pointerEvents="none">
                    {inSpec && <circle r={inSpec.r} fill={forwardColor} opacity={inSpec.op} style={{ filter: `drop-shadow(0 0 4px ${forwardColor})` }}>
                      <animateMotion path={geometry.d} keyPoints="0;1" keyTimes="0;1" calcMode="linear" dur={inSpec.dur} repeatCount="indefinite" />
                    </circle>}
                    {outSpec && <circle r={outSpec.r} fill={reverseColor} opacity={outSpec.op} style={{ filter: `drop-shadow(0 0 4px ${reverseColor})` }}>
                      <animateMotion path={geometry.d} keyPoints="1;0" keyTimes="0;1" calcMode="linear" dur={outSpec.dur} repeatCount="indefinite" />
                    </circle>}
                  </g>}
                  <g transform={`translate(${x} ${y})`} className="cursor-pointer" onClick={() => { if (!suppressClickRef.current) onSelectBundle(bundle.id); }}>
                    <rect x={-pillWidth/2} y={-14} width={pillWidth} height="28" rx="13" fill="var(--card)" stroke={active || hovered ? "var(--primary)" : color} strokeOpacity="0.9" strokeWidth={active ? 1.8 : 1.1} />
                    <text x="0" y="4" textAnchor="middle" fontSize="11.5" fontWeight="600" fill="var(--foreground)">{labelText}</text>
                  </g>
                </g>
              );
            })}

            {nodes.map(node => {
              const point = positions[node.id];
              if (!point) return null;
              const active = selectedNodeId === node.id;
              const connected = relatedNodeIds.has(node.id);
              const color = stateColor(node);
              const outgoing = bundles.filter(bundle => bundle.sourceId === node.id);
              const incoming = bundles.filter(bundle => bundle.targetId === node.id);
              const hostRates = [...outgoing, ...incoming].map(bundle => {
                const sourceNode = nodeById.get(bundle.sourceId);
                return summarizeBundleTraffic(bundle, sourceNode?.hostId || 0, trafficRates);
              });
              const nodeRate = hostRates.reduce((sum, item) => sum + item.totalKbps, 0);
              const freshRate = hostRates.some(item => item.recordedAt > 0 && now - item.recordedAt <= 45_000);
              const role = node.role === "source" ? "入口 / 探测源" : node.role === "relay" ? "中转" : node.role === "target" ? "落地 / 目标" : "未关联主机";
              return (
                <g
                  key={node.id}
                  data-node-id={node.id}
                  transform={`translate(${point.x} ${point.y})`}
                  className={hoverNodeId || hoverBundleId ? (connected ? "opacity-100" : "opacity-40") : "opacity-100"}
                  onPointerEnter={() => setHoverNodeId(node.id)}
                  onPointerLeave={() => setHoverNodeId("")}
                  onClick={() => { if (!suppressClickRef.current) onSelectNode(node.id); }}
                  style={{ cursor: "grab" }}
                >
                  <title>{node.name + "\n" + node.address + "\n" + role}</title>
                  <rect width={NODE_W} height={NODE_H} rx="14" fill="url(#fx-node-bg)" stroke={active ? "var(--primary)" : connected ? "var(--primary)" : "var(--border)"} strokeWidth={active ? 2.2 : connected ? 1.7 : 1.1} filter="url(#fx-node-glow)" />
                  <rect x="13" y="17" width="38" height="38" rx="10" fill="var(--muted)" fillOpacity="0.12" stroke="var(--border)" />
                  <g transform="translate(21 26)" fill="none" stroke="var(--muted-foreground)" strokeWidth="1.5" strokeLinecap="round">
                    <rect x="1.5" y="1.5" width="18" height="7" rx="1.8" />
                    <rect x="1.5" y="12" width="18" height="7" rx="1.8" />
                    <circle cx="5" cy="5" r="0.9" fill="var(--muted-foreground)" />
                    <circle cx="5" cy="15.5" r="0.9" fill="var(--muted-foreground)" />
                  </g>
                  <text x="64" y="29" fontSize="14" fontWeight="650" fill="var(--foreground)">{node.name.length > 16 ? node.name.slice(0, 15) + "…" : node.name}</text>
                  <text x="64" y="47" fontSize="11" fill="var(--muted-foreground)">{role}</text>
                  <text x="64" y="63" fontSize="10.5" fill="var(--muted-foreground)">{node.address.length > 24 ? node.address.slice(0, 23) + "…" : node.address}</text>
                  <circle cx={NODE_W - 19} cy="20" r="4.7" fill={color} />
                  {(node.online === true || node.online === false) && <circle cx={NODE_W - 19} cy="20" r="8" fill="none" stroke={color} strokeWidth="1" opacity="0.7" className="fx-status-ring" />}
                  {freshRate && nodeRate > 0 && <text x={NODE_W - 13} y={NODE_H - 7} textAnchor="end" fontSize="9.5" fontWeight="600" fill="#38bdf8">⇄ {formatTrafficRate(nodeRate)}</text>}
                  <rect x={NODE_W - 68} y={NODE_H - 28} width="56" height="18" rx="9" fill={node.online === true ? "#064e3b" : node.online === false ? "#7f1d1d" : "#334155"} opacity="0.95" />
                  <text x={NODE_W - 40} y={NODE_H - 15} textAnchor="middle" fontSize="10.5" fill="#ffffff">{node.kind === "external" ? (node.online === true ? "可达" : "未知") : node.online === true ? "在线" : node.online === false ? "离线" : "未知"}</text>
                </g>
              );
            })}
          </g>
        </svg>
      </div>
      <div className="flex flex-wrap items-center gap-4 border-t border-border/40 px-4 py-3 text-xs text-muted-foreground">
        <span className="flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-full bg-emerald-500" />正常链路 / 正向流量</span>
        <span className="flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-full bg-sky-400" />反向流量</span>
        <span className="flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-full bg-amber-500" />探测告警</span>
        <span className="flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-full bg-red-500" />探测失败</span>
        <span className="flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-full bg-slate-400" />未知 / 未探测</span>
        <span className="ml-auto">滚轮缩放 · 空白处拖动画布 · 拖动节点调整布局 · 双击适应画布</span>
      </div>
      <style>{`
        @keyframes fxStatusPulse {
          0% { transform: scale(1); opacity: .7; }
          70% { transform: scale(2.3); opacity: 0; }
          100% { transform: scale(2.3); opacity: 0; }
        }
        .fx-status-ring { transform-box: fill-box; transform-origin: center; animation: fxStatusPulse 2.6s cubic-bezier(.2,.8,.2,1) infinite; pointer-events:none; }
        @media (prefers-reduced-motion: reduce) { .fx-status-ring { animation:none; } }
      `}</style>
    </div>
  );
}
