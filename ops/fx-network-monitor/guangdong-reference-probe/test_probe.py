"""No external network is used by these worker tests."""
import importlib.util
from pathlib import Path
import tempfile
import unittest
from datetime import datetime, timezone

ROOT = Path(__file__).parent
spec = importlib.util.spec_from_file_location("probe", ROOT / "probe.py")
assert spec and spec.loader
probe = importlib.util.module_from_spec(spec)
spec.loader.exec_module(probe)


def dns(ip):
    return lambda *args: [(None, None, None, None, (ip, 80))]


class FakeSocket:
    def __init__(self, fail=False):
        self.fail = fail
        self.address = None

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def settimeout(self, value):
        assert value == probe.TIMEOUT_SECONDS

    def connect(self, address):
        self.address = address
        if self.fail:
            raise TimeoutError("mock timeout")


class ProbeTests(unittest.TestCase):
    def test_fixed_three_guangdong_targets(self):
        self.assertEqual(len(probe.TARGETS), 3)
        self.assertEqual([x[0] for x in probe.TARGETS],
                         ["gd-telecom", "gd-unicom", "gd-mobile"])
        self.assertEqual([x[3] for x in probe.TARGETS], [80, 80, 80])

    def test_successful_tcp_handshake_has_separate_dns_and_rtt(self):
        timestamps = iter([1.0, 1.02, 1.03, 1.07])
        result = probe.tcp_probe(*probe.TARGETS[0], resolver=dns("1.1.1.1"),
                                 socket_factory=lambda *args: FakeSocket(),
                                 clock=lambda: next(timestamps))
        self.assertEqual(result["status"], "ok")
        self.assertEqual(result["dns_ms"], 20)
        self.assertEqual(result["tcp_connect_ms"], 40)
        self.assertEqual(result["target_ip"], "1.1.1.1")

    def test_non_global_dns_is_rejected_and_never_connected(self):
        for ip in ("127.0.0.1", "192.168.5.50", "10.0.0.1", "169.254.0.1"):
            result = probe.tcp_probe(*probe.TARGETS[0], resolver=dns(ip),
                socket_factory=lambda *args: self.fail("must not connect"))
            self.assertEqual(result["error_class"], "dns_non_public_or_empty")

    def test_timeout_is_not_marked_as_success(self):
        result = probe.tcp_probe(*probe.TARGETS[0], resolver=dns("1.1.1.1"),
                                 socket_factory=lambda *args: FakeSocket(fail=True))
        self.assertEqual(result["status"], "failed")
        self.assertIsNone(result["tcp_connect_ms"])

    def test_writes_jsonl_and_latest_with_correct_source_semantics(self):
        cycle = probe.sample_cycle(
            probe=lambda name, label, host, port: {"id": name, "status": "failed"},
            timestamp=lambda: datetime(2026, 12, 8, 1, 2, 3, tzinfo=timezone.utc))
        self.assertFalse(cycle["source"]["carrier_verified"])
        self.assertEqual(cycle["source"]["vantage"], "nas-outbound")
        with tempfile.TemporaryDirectory() as path:
            folder = Path(path)
            probe.write_cycle(cycle, folder)
            self.assertTrue((folder / "2026-12-08.jsonl").is_file())
            self.assertTrue((folder / "latest.json").is_file())
            self.assertEqual((folder / "latest.json").read_text(encoding="utf-8").count('"status": "failed"'), 3)

    def test_keeps_only_worker_dated_files_for_retention(self):
        with tempfile.TemporaryDirectory() as path:
            folder = Path(path)
            old = folder / "2020-01-01.jsonl"
            old.write_text("old\n")
            important = folder / "other-data.jsonl"
            important.write_text("do not delete\n")
            cycle = probe.sample_cycle(
                probe=lambda name, label, host, port: {"id": name},
                timestamp=lambda: probe.utc_now())
            probe.write_cycle(cycle, folder)
            self.assertFalse(old.exists())
            self.assertTrue(important.exists())


if __name__ == "__main__":
    unittest.main()
