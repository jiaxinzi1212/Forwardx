# FX Network Monitor v0.3.0 — Architecture and Delivery Plan

## 1. Product goal

Evolve FX Network Monitor from a ForwardX rule graph into a multi-region, multi-layer network observability view.

The first topology profiles are Asia and United States. The carrier layer is shared by both profiles: China Telecom, China Unicom, and China Mobile. Every node in one layer is a *candidate* connection to every node in the next layer (full mesh). A candidate edge is not proof that a route exists or is healthy; only a matching, fresh measurement can establish observed reachability.

## 2. Initial topology inventory

### Asia profile

- L0 carrier sources: China Telecom, China Unicom, China Mobile (shared logical source nodes)
- L1 line/entry nodes: Hong Kong Wild Grass, Hong Kong Alibaba Cloud CDT, Malaysia EVOXT
- L2 transit nodes: Hong Kong Haichuang, Singapore Data
- L3 exit nodes: Singapore ISP, Malaysia residential, Malaysia landing, Thailand residential, Vietnam residential

Candidate adjacent-layer edges: 3×3 + 3×2 + 2×5 = 25.

### United States profile

- L0 carrier sources: the same three shared logical source nodes
- L1 line nodes: BWH #1, BWH #2, US annual Data
- L2 transit node: Phoenix
- L3 exit nodes: NiuMaYun Los Angeles, NiuMaYun Seattle, US residential #1, US residential #2, UK residential

Candidate adjacent-layer edges: 3×3 + 3×1 + 1×5 = 17.

Combined inventory: 22 logical nodes (including the three shared carrier sources), 42 candidate adjacent-layer edges, and 135 possible end-to-end paths (90 Asia + 45 US). These are planning counts, not discovered live routes.

Node names must be editable and bind to existing ForwardX host IDs where applicable. External destinations may exist without a ForwardX host record. Do not hard-code the user's IP addresses, domains, or host IDs into source code.

## 3. Measurement-source strategy

A public IP address is a measurement *target*, not a measurement source. A carrier vantage point requires a probe that actually sends traffic from that carrier's network.

Use a provider abstraction so the topology can combine:

1. `forwardx_agent`: existing ForwardX Agent measurements from managed VPS hosts.
2. `nas_local_probe`: a dedicated, restricted probe worker on MY-NAS, using the NAS's China Unicom egress. The ForwardX panel process alone is not a probe source. Do not install the full management Agent on the NAS without a separate compatibility and permission review.
3. `globalping`: public distributed probes selected by ASN. Supports ICMP/TCP ping and traceroute/MTR variants, with public API rate limits. Use it for external carrier vantage points and on-demand/low-frequency measurements. Record the returned ASN/network/location metadata; never label a result as a carrier unless the returned source ASN/network matches the configured carrier mapping.
4. `ripe_atlas` (optional secondary provider): public probes can be selected by ASN or probe ID for ping/traceroute measurements. Probe availability is not guaranteed; the platform uses credits. RIPE Atlas is not a generic TCP-port probe provider.

Initial ASN mapping is configurable, not hard-coded as the sole truth:
- China Telecom backbone example: AS4134
- China Unicom backbone example: AS4837
- China Mobile backbone example: AS9808
Regional and access-network ASNs may differ. Probe discovery must check currently online probes and the returned network metadata before enabling a carrier source. If no suitable probe exists, show `unavailable / unmeasured`; do not fabricate a result.

### Initial sampling policy

- MY-NAS Unicom local probe: start at 30 seconds; allow 10 seconds only for selected critical edges after resource testing.
- Globalping public ASN probes: start at 5–10 minutes or on-demand, subject to live provider limits and probe availability.
- RIPE Atlas: use recurring measurements only after checking probe availability and credit budget.
- Existing ForwardX Agent probe intervals remain unchanged unless an administrator explicitly approves changes.

The first rollout should probe the carrier layer to L1 entry nodes. Existing VPS Agents continue to measure VPS-to-VPS segments. Do not create all 84 probe series blindly; generate a preview, show the projected request rate, then require administrator confirmation.

## 4. Measurement semantics and data quality

Every sample must carry:
- provider and provider measurement ID
- source logical node and source probe identity (when available)
- observed source ASN, network, and location
- target node/address
- method (ICMP, TCP ping, traceroute, MTR)
- target port only for TCP-based tests; the port is configuration/detail data and is not required on the topology overview
- timestamp, RTT statistics, sent/received/loss, status, and freshness

Rules:
- ICMP reachability does not prove a TCP service is reachable.
- One representative TCP port does not certify all business ports.
- A public probe selected by ASN is an external vantage point, not the user's own carrier line.
- Historical samples must never be displayed as current health.
- Unknown/unavailable is a valid state and must remain visually distinct from healthy/failed.
- A full path is only as healthy as its measured hops; unmeasured hops make the path partially unknown.
- For multiple public probes in one ASN, retain per-probe results and show aggregate median/percentiles plus sample count. Avoid mixing different ASNs into one carrier result.

## 5. ForwardX integration boundaries

Reuse read-only ForwardX sources where possible:
- host inventory and live heartbeat state
- forward rules and forward groups
- host probe services and per-host probe series
- host traffic metrics and host traffic summaries
- rule/group traffic counters where they truly exist

The current ForwardX probe scheduler dispatches host probe tasks to registered Agent hosts according to `hostScope` / `hostIds`. The NAS running the panel is not automatically a probe source. A NAS-local worker must have its own narrow credential and reporting API.

Traffic semantics:
- host traffic is node-level traffic.
- rule/group counters may be attributed to an actual configured forwarding edge.
- do not copy total host traffic onto every adjacent candidate edge.
- if there is no edge-specific counter, show edge traffic as unavailable.

Do not automatically create, edit, or delete existing `host_probe_services` in the first migration. Provide a dry-run task plan and explicit confirmation before any service mutation.

## 6. Proposed FX Network Monitor-owned data model

Create additive, namespaced tables with migrations:
- `fx_network_topology_profiles`: Asia/US profiles and display settings
- `fx_network_topology_layers`: ordered layer definitions per profile
- `fx_network_topology_nodes`: logical nodes, optional ForwardX host binding, provider/source metadata
- `fx_network_topology_connections`: explicit candidate/confirmed adjacency and enablement
- `fx_network_probe_sources`: NAS local, Globalping ASN, RIPE Atlas probe/measurement source configuration
- `fx_network_probe_bindings`: source-to-target measurement assignment and method
- `fx_network_probe_samples`: normalized measurement samples with provider/source identity
- `fx_network_topology_layouts`: persisted node coordinates and viewport per user/profile

All tables must be namespaced, additive, and safe for SQLite, MySQL, and PostgreSQL. Preserve v0.2.0 data and plugin assets. Provide rollback migrations and do not modify ForwardX core forwarding tables.

## 7. UI plan

- Profile switch: Asia / United States
- Four-layer topology with full-mesh candidate links between adjacent layers
- Source badges: NAS Unicom, Globalping ASN, RIPE Atlas, ForwardX Agent
- Edge states: healthy, warning, failed, unknown, unavailable, disabled
- Overview labels show TCP/ICMP summaries and sample freshness, not business ports
- Click an edge to inspect its sources, per-provider results, RTT/loss history, and associated ForwardX rules
- Carrier matrix: carrier × L1 line node
- Path analysis: select carrier + exit and display each hop with measured/unmeasured status
- Node traffic: host-level in/out rates; edge traffic only where a real rule/group counter exists
- Persist layouts and topology in the database; support import/export JSON
- Full-screen mode and responsive layout

## 8. Delivery phases

### Phase A — topology foundation
- Add profile/layer/node/connection schema and migrations.
- Add CRUD APIs with admin authorization and validation.
- Add import/export and database-backed layout persistence.
- Seed only the user's explicitly approved logical inventory; leave unresolved host bindings unbound.
- Unit-test full-mesh generation, shared carrier nodes, path count, and no invented live health.

### Phase B — measurement providers
- Implement provider interface and normalized result schema.
- Implement Globalping ASN discovery + ICMP/TCP ping/traceroute adapter with rate-limit handling.
- Implement NAS probe-only worker with least privilege; no Docker socket, no forwarding-management permissions, no inbound public listener.
- Evaluate RIPE Atlas as optional secondary provider.
- Provide a dry-run plan and explicit confirmation before enabling scheduled probes.

### Phase C — health, traffic, and path analysis
- Add freshness-aware per-edge and end-to-end health.
- Add carrier matrix and path comparison.
- Add host traffic and only valid edge-level traffic.
- Add alert thresholds, deduplication, and retention controls.

### Phase D — hardening and release
- Test SQLite on MY-NAS plus MySQL 8 and PostgreSQL 12/18 CI matrix.
- Test provider outages, rate limits, unavailable ASNs, clock skew, duplicate probes, and stale history.
- Test rollback and data preservation.
- Deploy only to the isolated NAS test container first; production ForwardX remains unchanged until acceptance.

## 9. Acceptance criteria

- The Asia and US candidate topology counts match the approved inventory (25 and 17 edges).
- The three carrier sources are visibly distinct and carry verifiable ASN/network metadata.
- MY-NAS measurements are labelled as the actual Unicom access path only after source egress/ASN verification.
- A public probe result is never represented as a probe physically hosted by the user.
- Missing public probes produce an unavailable state, not synthetic latency.
- TCP and ICMP are displayed separately.
- Historical data cannot mark a link as currently healthy.
- No existing ForwardX forwarding rule, Agent token, or production probe service is changed by default.
- All generated probe schedules show estimated API usage and require explicit approval.


## 10. Zstatic public reference-node catalogue

The Zstatic node-query directory is supported as a **reference-target catalogue**, not as a carrier probe source.

- Official directory: https://www.zstaticcdn.com/
- The site currently describes 31 province groups, 93 carrier nodes, and 223 city nodes, with IPv4/IPv6 selection and a stated 30-minute catalogue refresh.
- The site says its data comes from Mobile Cloud, China Unicom Cloud, and China Telecom Cloud. Displayed node labels are for IP attribution/display only and do not guarantee access-line, carrier, or data-centre identity.
- The site's terms limit the catalogue to personal testing/research reference and prohibit using it as a commercial network-quality evaluation, service commitment, advertising claim, or third-party conclusion. FXNM must keep these nodes internal and diagnostic only.
- The Besttrace community mirror at `tomdiary/besttrace/zstaticcdn_nodes.json` is a compatible JSON format, but the currently inspected file contains only 14 IPv4 and 13 IPv6 entries. It is a partial community mirror, not the complete official directory and not an authoritative auto-update endpoint.
- v0.3.0 import accepts (a) copied plain text from the official node page and (b) the `nodes_v4` / `nodes_v6` JSON shape. It validates hostnames against `.ip.zstaticcdn.com`, deduplicates entries, and labels every imported row `reference-target / unverified`.
- Import is preview-only in the first slice. It must not automatically launch probes, create ForwardX probe services, or modify host/rule configuration. Database persistence and probe scheduling require a later explicit administrator-confirmed phase.
- A Zstatic node is a **target**. A probe source must be an independent worker or a public distributed probe whose observed ASN/network metadata is verified. A test launched from MY-NAS measures the NAS's actual Unicom egress toward the reference target; it does not measure Telecom/Mobile egress toward the user's VPS.


## 11. MY-NAS Guangdong reference probe data integration

- The standalone probe worker writes JSONL and \`latest.json\` under its own data directory.
- The ForwardX test panel reads this directory through a **read-only bind mount** at \`/var/lib/fx-network-monitor/guangdong\`.
- Set \`FX_GUANGDONG_PROBE_DATA_DIR=/var/lib/fx-network-monitor/guangdong\` in the isolated test panel only.
- The new admin-only read endpoint validates the fixed three Zstatic hostnames, TCP port 80, sample schema, source identity and timestamps. It never accepts a client-supplied path or target.
- The UI shows latest DNS resolution time and TCP handshake time separately, plus a 24-hour history chart. A missing mount produces an explicit unavailable state.
- No probe worker token, panel token, Docker socket, or write permission is shared with the panel. The worker keeps outbound-only network access and writes only its own data directory.
- This is still MY-NAS egress toward Guangdong reference targets. The NAS's configured Unicom access label remains unverified until its actual egress ASN/network is independently checked. It does not measure Telecom/Mobile users toward overseas VPS.


## 12. v0.3.1 — integrate MY-NAS Guangdong probes into the topology

- The home topology SVG now includes a separate lower probe band with one MY-NAS outbound source and three Guangdong Zstatic reference targets.
- Three arrows are explicitly directed from MY-NAS to the reference targets. They are not connected to the VPS forwarding path and must not imply Telecom/Mobile-to-overseas-VPS measurements.
- Edge labels show the latest TCP handshake and DNS resolution times separately. Fresh successful, fresh failed, stale and unavailable states have distinct visual treatments.
- Probe data older than 15 minutes is shown as stale; it is never presented as current.
- The detailed Guangdong history card remains below the topology but shares the same tRPC query/cache with the topology overlay.
- The source network/carrier identity remains unverified. Guangdong Telecom/Unicom/Mobile labels describe the reference targets only.
