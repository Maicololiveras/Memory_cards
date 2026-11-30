"""Exercise the built binary over JSON stdin and MCP stdio using an isolated store."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


class Clients(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.args = [sys.argv_binary, "-db", str(Path(root.name) / "memoria #1.db")]

    def cli(self, verb, payload, ok=True):
        proc = subprocess.run([*self.args, verb], input=json.dumps(payload),
                              text=True, encoding="utf-8", capture_output=True, timeout=15)
        if not ok:
            self.assertNotEqual(proc.returncode, 0)
            return
        self.assertEqual(proc.returncode, 0, proc.stderr)
        return json.loads(proc.stdout)

    def test_version_scope_search_and_budget(self):
        base = dict(id="general", topic="wpf/command", project="", title="Command",
                    triggers="botón deshabilitado", procedure="Inspect CanExecute.",
                    expected_version=0)
        self.cli("save", base)
        project = dict(base, id="specific", project="demo", triggers="local")
        self.cli("save", project)
        def resolve(**args):
            return self.cli("resolve", dict(intent="botón", **args))
        self.assertEqual(resolve(project="demo")["card"]["id"], "specific")
        self.assertEqual(resolve(project="other")["card"]["id"], "general")
        self.assertEqual(resolve(budget=1)["status"], "budget_exceeded")
        self.cli("save", dict(base, expected_version=1, triggers="azul"))
        self.cli("save", dict(base, expected_version=1), ok=False)
        self.assertEqual(self.cli("get", dict(id="general", version=1))["triggers"],
                         base["triggers"])
        self.assertEqual(resolve()["status"], "no_match")
        self.assertEqual(self.cli("resolve", dict(intent="azul"))["card"]["version"], 2)

    def test_stdio_and_cli_share_database(self):
        def request(i, method, params):
            return dict(jsonrpc="2.0", id=i, method=method, params=params)
        with subprocess.Popen([*self.args, "mcp"], stdin=subprocess.PIPE,
                              stdout=subprocess.PIPE) as p:
            try:
                def send(msg):
                    p.stdin.write(json.dumps(msg).encode("utf-8") + b"\r\n")
                    p.stdin.flush()
                def call(i, method, params):
                    send(request(i, method, params))
                    reply = json.loads(p.stdout.readline())
                    self.assertEqual(reply["id"], i)
                    return reply["result"]
                init = call(1, "initialize", dict(protocolVersion="2025-06-18",
                            capabilities={}, clientInfo=dict(name="portable-test", version="1")))
                self.assertIn("tools", init["capabilities"])
                send(dict(jsonrpc="2.0", method="notifications/initialized"))
                tools = call(2, "tools/list", {})["tools"]
                self.assertEqual({t["name"] for t in tools},
                                 {"memory_upsert_card", "memory_get_card", "memory_resolve", "memory_link_cards", "memory_verify_card"})
                saved = call(3, "tools/call", dict(name="memory_upsert_card", arguments=dict(
                    id="test", topic="test", project="", title="Test", procedure="Verify",
                    triggers="verify", expected_version=0)))
                self.assertFalse(saved.get("isError"), saved)
                self.assertEqual(self.cli("get", {"id":"test"})["procedure"], "Verify")
                found = call(4, "tools/call", dict(name="memory_resolve",
                                                   arguments=dict(intent="verify")))
                self.assertEqual(found["structuredContent"]["status"], "resolved")
                verified = call(5, "tools/call", dict(name="memory_verify_card",
                                    arguments=dict(id="test", version=1, evidence="Prueba MCP")))
                self.assertFalse(verified["structuredContent"]["needs_review"])
                self.assertEqual(self.cli("get", {"id":"test"})["evidence"], "Prueba MCP")
            finally:
                p.stdin.close()
                p.wait(timeout=10)


if __name__ == "__main__":
    sys.argv_binary = str(Path(sys.argv.pop(1)).resolve())
    unittest.main()
