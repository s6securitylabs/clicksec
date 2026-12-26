#!/usr/bin/env python3
"""Exercise bootstrap JSON OTTL in a disposable, network-isolated collector.

Requires Docker and the pinned contrib image already pulled. No ports or existing
volumes are used; only a new temporary fixture directory is mounted.
"""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time
import unittest

ROOT = Path(__file__).resolve().parents[2]
IMAGE = os.environ.get("OTTL_TEST_IMAGE", "otel/opentelemetry-collector-contrib:0.167.0")


def bootstrap_statements():
    """The groups that turn the body into attributes: all those before the level."""
    text = (ROOT / "docker/otel-collector/config.yaml").read_text()
    groups = text.split("        conditions:\n", 1)[0].split("      - context: log\n")[1:-1]
    block = "".join(group.split("        statements:\n", 1)[1] for group in groups)
    statements = []
    for line in block.splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("- "):
            statements.append(line[2:])
        else:
            statements[-1] += " " + line
    return statements


class BootstrapJSONGuard(unittest.TestCase):
    def test_native_json_guard_and_parity(self):
        statements = bootstrap_statements()
        valid = '{"fresh":7,"nested":{"leaf":"ok"},"keep":"new"}'
        cases = {
            "full": [
                ("plain", "ordinary text", None),
                ("empty", "", None),
                ("json", valid, None),
                ("embedded", "prefix " + valid + " suffix", None),
                ("map", {"fresh": 7}, None),
                ("nil-body", None, None),
                ("int-body", 42, None),
                ("list-body", [1, 2], None),
            ],
            "indexed": [
                ("missing", None, {}),
                ("nil", None, {"0": None}),
                ("integer", None, {"0": 42}),
                ("boolean", None, {"0": False}),
                ("map-cache-value", None, {"0": {"fresh": 7}}),
                ("list-cache-value", None, {"0": [1, 2]}),
                ("valid-cache", None, {"0": valid}),
            ],
        }
        with tempfile.TemporaryDirectory(prefix="clicksec-ottl-") as directory:
            directory = Path(directory)
            directory.chmod(0o777)
            receivers, processors, exporters, pipelines = {}, {}, {}, {}
            for group, fixtures in cases.items():
                source = directory / (group + ".jsonl")
                source.write_text("".join(json.dumps({"id": name, "input": body, "cache": cache}) + "\n" for name, body, cache in fixtures))
                receivers["filelog/" + group] = {
                    "include": ["/fixture/" + source.name], "start_at": "beginning",
                    "poll_interval": "100ms", "operators": [{"type": "json_parser", "parse_to": "attributes"}, {"type": "move", "from": "attributes.input", "to": "body"}],
                }
                prepare = ['set(log.attributes["fixture"], log.attributes["id"])', 'set(log.attributes["keep"], "old")', 'set(log.attributes["unrelated"], "retained")']
                if group == "indexed":
                    prepare.append('set(log.cache, log.attributes["cache"])')
                processors["transform/" + group] = {"log_statements": [{"context": "log", "error_mode": "ignore", "statements": prepare + (statements if group == "full" else [s for s in statements if "ExtractPatterns" not in s])}]}
                exporters["file/" + group] = {"path": "/fixture/" + group + ".out"}
                pipelines["logs/" + group] = {"receivers": ["filelog/" + group], "processors": ["transform/" + group], "exporters": ["file/" + group]}
            config = {"receivers": receivers, "processors": processors, "exporters": exporters, "service": {"telemetry": {"logs": {"level": "warn"}}, "pipelines": pipelines}}
            (directory / "config.json").write_text(json.dumps(config))
            container = subprocess.check_output(["docker", "run", "-d", "--network", "none", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--memory", "256m", "--cpus", "1", "-v", str(directory) + ":/fixture:rw", "--pull", "never", IMAGE, "--config=/fixture/config.json"], text=True, timeout=30).strip()
            try:
                time.sleep(4)
                state = json.loads(subprocess.check_output(["docker", "inspect", container], text=True, timeout=10))[0]["State"]
                self.assertTrue(state["Running"], state)
                subprocess.run(["docker", "stop", "--time", "5", container], check=True, capture_output=True, timeout=15)
                logs = subprocess.check_output(["docker", "logs", container], stderr=subprocess.STDOUT, text=True, timeout=10)
                self.assertNotIn("failed to execute", logs, logs)
                for group, fixtures in cases.items():
                    records = []
                    for line in (directory / (group + ".out")).read_text().splitlines():
                        payload = json.loads(line)
                        for resource in payload["resourceLogs"]:
                            for scope in resource["scopeLogs"]:
                                records.extend(scope["logRecords"])
                    self.assertEqual(len(records), len(fixtures), group)
                    for record, (name, body, _) in zip(records, fixtures):
                        attrs = {a["key"]: a["value"] for a in record["attributes"]}
                        self.assertEqual(attrs["fixture"], {"stringValue": name})
                        self.assertEqual(attrs["unrelated"], {"stringValue": "retained"})
                        enriched = name in {"json", "embedded", "map", "valid-cache"}
                        self.assertEqual(attrs.get("fresh"), {"doubleValue": 7} if enriched else None, name)
                        # The text also has a "keep". It must not replace the one that is there.
                        self.assertEqual(attrs["keep"], {"stringValue": "old"}, name)
                        if name in {"json", "embedded", "valid-cache"}:
                            self.assertEqual(attrs["nested.leaf"], {"stringValue": "ok"})
                        if isinstance(body, str):
                            self.assertEqual(record["body"], {"stringValue": body}, name)
                        elif body is None:
                            self.assertIn(record.get("body"), [None, {}], name)
                        elif isinstance(body, int):
                            self.assertEqual(record["body"], {"doubleValue": 42}, name)
                        elif isinstance(body, dict):
                            self.assertEqual(record["body"], {"kvlistValue": {"values": [{"key": "fresh", "value": {"doubleValue": 7}}]}}, name)
                        else:
                            self.assertEqual(record["body"], {"arrayValue": {"values": [{"doubleValue": 1}, {"doubleValue": 2}]}}, name)
                print("Native OTTL: 15 fixtures, no transform errors; enrichment/gaps only/flatten/body parity verified")
            finally:
                subprocess.run(["docker", "rm", "-f", "-v", container], check=True, capture_output=True, timeout=15)


if __name__ == "__main__":
    unittest.main()
