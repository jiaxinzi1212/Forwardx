# FX Network Monitor — MY-NAS Guangdong reference probe pilot

This is a deliberately **standalone**, least-privilege worker. It measures
**MY-NAS (actual egress) → the three Guangdong Zstatic reference addresses**,
not Guangdong Telecom/Unicom/Mobile → the user's overseas VPS.

## Scope

- Fixed Guangdong reference targets only:
  - 广东电信: gd-ct-v4.ip.zstaticcdn.com:80
  - 广东联通: gd-cu-v4.ip.zstaticcdn.com:80
  - 广东移动: gd-cm-v4.ip.zstaticcdn.com:80
- TCP IPv4 handshake only. No ICMP privileges, HTTP payload or port scanning.
- Single connection to each hostname per cycle, default every 300 seconds.
- DNS resolves just before each connection; private and reserved IPv4 answers
  are refused to avoid SSRF if DNS is poisoned.
- Actual outgoing carrier remains **unverified** until NAS's real egress and
  route policies are checked. The source label reflects a user claim.
- A reference hostname's label is not proof of a provider's access network.
- **Personal research/testing only.** Follow the source directory's usage terms.
- No automated changes to ForwardX, VPS, firewall, Tailscale or live data.

## Files

- \`probe.py\`: pure Python 3.11+ stdlib worker.
- \`test_probe.py\`: tests with fake DNS and fake sockets, no network.
- \`/data/latest.json\`: latest snapshot.
- \`/data/YYYY-MM-DD.jsonl\`: chronological history (14 days by default).

## Test before enabling a recurring probe

1. Download the pinned script from your own repository into a private NAS
   directory, inspect it, and run \`python3 probe.py --once --output-dir ...\`
   (or via a non-root Docker Python 3 Alpine container).
2. Verify the three targets, RTT/errors and actual NAS egress.
3. Only then start a single restricted worker container with the NAS's
   ordinary outbound Docker bridge. Do not use \`--network host\`, \`--privileged\`,
   \`--cap-add\`, \`--network internal\` or mount the Docker socket.
4. Bind mount one output folder RW and the script RO. No published ports.
5. Prefer a separate, explicit retention period and image digest pin.
   Initial operation should use \`--once\` for a few checks before enabling
   \`--interval 300\`.

## Security and integration boundaries

This pilot **does not** expose an HTTP API and is **not** wired into the
v0.3 plugin UI. Importing Zstatic references and this NAS-local sampling
are separate features. A future strictly authorized read-only endpoint can
ingest these JSON records into the monitor without changing core ForwardX
database tables. Never mistake historical samples for real-time.

The Zstatic project explicitly restricts its data to personal testing and
research; it must not be used for commercial service promises, advertising,
or third-party quality assessments.

Data is limited to source, target, timestamps, IPv4 addresses, TCP handshake
latency and sanitized errors. It intentionally does not collect NAS passwords,
panel tokens, IP forwarding configuration or internal networks.
