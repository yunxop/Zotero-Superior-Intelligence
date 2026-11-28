"""Offline subprocess tests for the SI stdio MCP and filesystem transport."""
import importlib.util
import json
import os
from pathlib import Path
import queue
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import uuid

SCRIPT = Path(__file__).resolve().parents[1] / "bridge" / "si_codex_mcp.py"
TASK_ID = str(uuid.uuid4())


def atomic_json(path, value):
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(value), encoding="utf-8")
    for attempt in range(20):
        try:
            os.replace(temporary, path)
            return
        except PermissionError:
            if attempt == 19:
                raise
            time.sleep(0.01)


class Worker:
    def __init__(self, root, mode="ok"):
        self.root, self.mode = root, mode
        self.requests, self.seen = [], set()
        self.error = None
        self.stop = threading.Event()
        for name in ("inbox", "outbox", "tasks"):
            (root / name).mkdir()
        self.heartbeat()
        self.thread = threading.Thread(target=self.guarded_run, daemon=True)
        self.thread.start()

    def heartbeat(self):
        atomic_json(self.root / "status.json", {"version": 1, "enabled": True, "updatedAt": int(time.time() * 1000)})

    def guarded_run(self):
        try:
            self.run()
        except Exception as error:
            self.error = error

    def run(self):
        next_heartbeat = time.monotonic() + 1
        while not self.stop.wait(0.02):
            if time.monotonic() >= next_heartbeat:
                self.heartbeat()
                next_heartbeat = time.monotonic() + 1
            for path in (self.root / "inbox").glob("*.json"):
                if path.name in self.seen:
                    continue
                try:
                    request = json.loads(path.read_text(encoding="utf-8"))
                except FileNotFoundError:
                    continue
                self.seen.add(path.name)
                self.requests.append(request)
                destination = self.root / "outbox" / path.name
                if self.mode == "hang":
                    continue
                if self.mode == "malformed":
                    temporary = destination.with_suffix(".tmp")
                    temporary.write_text("not JSON", encoding="utf-8")
                    os.replace(temporary, destination)
                    continue
                if self.mode == "large":
                    temporary = destination.with_suffix(".tmp")
                    temporary.write_bytes(b" " * (5 * 1024 * 1024 + 1))
                    os.replace(temporary, destination)
                    continue
                response = {"version": 1, "id": request["id"], "ok": self.mode != "error"}
                if self.mode == "error":
                    response["error"] = "Select exactly one PDF"
                elif self.mode == "wrong-id":
                    response.update(id=str(uuid.uuid4()), result={})
                else:
                    result = {"method": request["method"], "args": request["args"]}
                    if request["method"] == "si_prepare_reading":
                        result.update(taskID=TASK_ID, status="preparing")
                    if request["method"] == "si_get_task":
                        result.update(taskID=TASK_ID, status="ready", resultFormat={"schema": "si-codex-reading-v2"})
                    if request["method"] == "si_read_passages":
                        result.update(passages=[{"id": 1, "text": "Measured result.", "sources": [{"page": 2}]}])
                    response["result"] = result
                atomic_json(destination, response)

    def close(self):
        self.stop.set()
        self.thread.join(2)
        if self.thread.is_alive():
            raise AssertionError("Test worker did not stop")
        if self.error:
            raise AssertionError("Test worker failed") from self.error


class Client:
    def __init__(self, root, timeout=None):
        if timeout is None:
            command = [sys.executable, str(SCRIPT), "--bridge-dir", str(root)]
        else:
            # A short injected deadline exercises the real subprocess protocol
            # without exposing a production timeout bypass command-line flag.
            command = [sys.executable, "-c", "import importlib.util,sys; s=importlib.util.spec_from_file_location('bridge',sys.argv[1]); m=importlib.util.module_from_spec(s); s.loader.exec_module(m); m.Server(m.Bridge(sys.argv[2],timeout=float(sys.argv[3]))).run()", str(SCRIPT), str(root), str(timeout)]
        self.process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.messages = queue.Queue()
        self.reader = threading.Thread(target=self.read, daemon=True)
        self.reader.start()
        self.next_id = 0

    def read(self):
        for line in self.process.stdout:
            try:
                self.messages.put(json.loads(line))
            except ValueError:
                self.messages.put({"invalid_stdout": line.decode("utf-8", errors="replace")})

    def send(self, message):
        self.process.stdin.write(json.dumps(message).encode("utf-8") + b"\n")
        self.process.stdin.flush()

    def receive(self):
        try:
            value = self.messages.get(timeout=5)
        except queue.Empty:
            raise AssertionError("MCP server did not respond") from None
        if "invalid_stdout" in value:
            raise AssertionError(value)
        return value

    def request(self, method, params=None):
        self.next_id += 1
        self.send({"jsonrpc": "2.0", "id": self.next_id, "method": method, "params": params or {}})
        response = self.receive()
        assert response["id"] == self.next_id, response
        return response

    def initialize(self, version="2025-03-26"):
        response = self.request("initialize", {"protocolVersion": version, "capabilities": {}, "clientInfo": {"name": "test", "version": "1"}})
        self.send({"jsonrpc": "2.0", "method": "notifications/initialized"})
        return response

    def tool(self, name, args=None):
        return self.request("tools/call", {"name": name, "arguments": args or {}})

    def close(self):
        if self.process.poll() is None:
            self.process.stdin.close()
            try:
                self.process.wait(5)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait()
                raise AssertionError("Server failed to stop after stdin EOF") from None
        self.reader.join(2)
        error = self.process.stderr.read().decode("utf-8", errors="replace")
        self.process.stdout.close()
        self.process.stderr.close()
        assert self.process.returncode == 0, (self.process.returncode, error)
        assert not error, error


class MCPTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)
        self.clients, self.workers = [], []

    def tearDown(self):
        try:
            for client in self.clients:
                client.close()
        finally:
            for worker in self.workers:
                worker.close()
            self.temporary.cleanup()

    def client(self, timeout=None):
        client = Client(self.root, timeout)
        self.clients.append(client)
        return client

    def worker(self, mode="ok"):
        worker = Worker(self.root, mode)
        self.workers.append(worker)
        return worker

    def decoded(self, response):
        self.assertFalse(response["result"]["isError"], response)
        return json.loads(response["result"]["content"][0]["text"])

    def test_protocol_and_all_tools(self):
        worker, client = self.worker(), self.client()
        self.assertEqual(client.request("tools/list")["error"]["code"], -32000)
        self.assertEqual(client.initialize()["result"]["protocolVersion"], "2025-03-26")
        self.assertEqual(client.request("ping")["result"], {})
        listing = client.request("tools/list")["result"]["tools"]
        self.assertEqual(len(listing), 7)
        self.assertTrue(all(tool["inputSchema"]["additionalProperties"] is False for tool in listing))
        annotations = {tool["name"]: tool["annotations"] for tool in listing}
        self.assertTrue(annotations["si_get_selection"]["readOnlyHint"])
        self.assertEqual(annotations["si_submit_result"], {"readOnlyHint": False, "destructiveHint": False, "idempotentHint": True, "openWorldHint": False})
        self.assertFalse(annotations["si_prepare_reading"]["idempotentHint"])
        self.assertTrue(self.decoded(client.tool("si_status"))["online"])
        self.decoded(client.tool("si_get_selection"))
        prepared = self.decoded(client.tool("si_prepare_reading", {"taskType": "paper_annotation", "itemID": 42, "prompt": "解释结果"}))
        self.assertEqual(prepared["status"], "preparing")
        self.assertEqual(self.decoded(client.tool("si_get_task", {"taskID": TASK_ID}))["status"], "ready")
        passages = self.decoded(client.tool("si_read_passages", {"taskID": TASK_ID}))
        self.assertEqual(passages["args"], {"taskID": TASK_ID, "offset": 0, "limit": 8})
        self.assertEqual(passages["passages"][0]["sources"], [{"page": 2}])
        self.decoded(client.tool("si_submit_result", {"taskID": TASK_ID, "result": {"schema": "si-codex-reading-v2", "markdown": "结果"}}))
        self.assertEqual(self.decoded(client.tool("si_list_tasks"))["args"], {"limit": 20})
        self.assertEqual(len(worker.requests), 6)
        for request in worker.requests:
            self.assertEqual(set(request), {"version", "id", "method", "args", "createdAt", "deadlineAt"})
            self.assertEqual(str(uuid.UUID(request["id"])), request["id"])
            self.assertEqual(request["deadlineAt"] - request["createdAt"], 120000)
        self.assertEqual(list((self.root / "inbox").iterdir()), [])
        self.assertEqual(list((self.root / "outbox").iterdir()), [])

    def test_legacy_and_unknown_protocol_negotiation(self):
        for requested, expected in [("2024-11-05", "2024-11-05"), ("2099-01-01", "2025-03-26")]:
            self.assertEqual(self.client().initialize(requested)["result"]["protocolVersion"], expected)

    def test_offline_and_check_do_not_create_directories(self):
        client = self.client()
        client.initialize()
        self.assertFalse(self.decoded(client.tool("si_status"))["online"])
        self.assertTrue(client.tool("si_get_selection")["result"]["isError"])
        checked = subprocess.run([sys.executable, str(SCRIPT), "--bridge-dir", str(self.root), "--check"], capture_output=True)
        self.assertEqual(checked.returncode, 1)
        self.assertFalse(json.loads(checked.stdout)["online"])
        self.assertEqual(list(self.root.iterdir()), [])

    def test_invalid_heartbeat_and_disabled_bridge(self):
        for name in ("inbox", "outbox", "tasks"):
            (self.root / name).mkdir()
        client = self.client()
        client.initialize()
        for enabled, stamp in [(False, int(time.time() * 1000)), (True, 1), (True, "2026-01-01"), (True, float("inf"))]:
            atomic_json(self.root / "status.json", {"version": 1, "enabled": enabled, "updatedAt": stamp})
            self.assertFalse(self.decoded(client.tool("si_status"))["online"])

    def test_schema_paths_and_types_never_reach_worker(self):
        worker, client = self.worker(), self.client()
        client.initialize()
        invalid = [
            ("si_get_task", {"taskID": "../../secret"}),
            ("si_get_task", {"taskID": TASK_ID, "path": "/secret"}),
            ("si_read_passages", {"taskID": TASK_ID, "limit": 21}),
            ("si_read_passages", {"taskID": TASK_ID, "offset": -1}),
            ("si_prepare_reading", {"taskType": "execute", "command": "whoami"}),
            ("si_prepare_reading", {"taskType": "paper_summary", "itemID": True}),
            ("si_prepare_reading", {"taskType": "paper_summary", "prompt": "x" * 20001}),
            ("si_submit_result", {"taskID": TASK_ID, "result": []}),
            ("si_list_tasks", {"limit": 41}), ("unknown_tool", {}),
        ]
        for name, args in invalid:
            self.assertEqual(client.tool(name, args)["error"]["code"], -32602)
        self.assertEqual(worker.requests, [])

    def test_malformed_json_and_protocol_errors(self):
        client = self.client()
        client.process.stdin.write(b"not JSON\n")
        client.process.stdin.flush()
        self.assertEqual(client.receive()["error"]["code"], -32700)
        client.send({"jsonrpc": "2.0", "id": [], "method": "ping"})
        self.assertEqual(client.receive()["error"]["code"], -32600)
        client.initialize()
        self.assertEqual(client.request("arbitrary/execute")["error"]["code"], -32601)
        client.send({"jsonrpc": "2.0", "method": "notifications/unknown"})
        self.assertEqual(client.request("ping")["result"], {})

    def test_worker_error(self):
        self.worker("error")
        client = self.client()
        client.initialize()
        response = client.tool("si_get_selection")["result"]
        self.assertTrue(response["isError"])
        self.assertIn("Select exactly one PDF", response["content"][0]["text"])

    def test_malformed_response(self):
        self.worker("malformed")
        client = self.client()
        client.initialize()
        response = client.tool("si_get_selection")["result"]
        self.assertTrue(response["isError"])
        self.assertIn("Malformed", response["content"][0]["text"])

    def test_wrong_response_id(self):
        self.worker("wrong-id")
        client = self.client()
        client.initialize()
        self.assertTrue(client.tool("si_get_selection")["result"]["isError"])

    def test_oversized_response(self):
        self.worker("large")
        client = self.client()
        client.initialize()
        self.assertIn("5 MiB", client.tool("si_get_selection")["result"]["content"][0]["text"])

    def test_timeout_does_not_replay_submission(self):
        worker, client = self.worker("hang"), self.client(timeout=0.2)
        client.initialize()
        response = client.tool("si_submit_result", {"taskID": TASK_ID, "result": {"markdown": "approved save"}})["result"]
        self.assertTrue(response["isError"])
        self.assertIn("inspect si_get_task", response["content"][0]["text"])
        self.assertEqual(len(worker.requests), 1)
        self.assertEqual(list((self.root / "inbox").iterdir()), [])

    def test_cancellation_and_eof_stop_waiting(self):
        worker, client = self.worker("hang"), self.client()
        client.initialize()
        client.send({"jsonrpc": "2.0", "id": "cancel-me", "method": "tools/call", "params": {"name": "si_get_selection", "arguments": {}}})
        until = time.monotonic() + 2
        while not worker.requests and time.monotonic() < until:
            time.sleep(0.01)
        client.send({"jsonrpc": "2.0", "method": "notifications/cancelled", "params": {"requestId": "cancel-me"}})
        response = client.receive()
        self.assertEqual(response["id"], "cancel-me")
        self.assertIn("cancelled", response["result"]["content"][0]["text"])
        self.assertEqual(list((self.root / "inbox").iterdir()), [])
        client.send({"jsonrpc": "2.0", "id": "shutdown-me", "method": "tools/call", "params": {"name": "si_get_selection"}})
        client.close()
        self.clients.remove(client)

    def test_concurrency_bound(self):
        self.worker("hang")
        client = self.client()
        client.initialize()
        for index in range(9):
            client.send({"jsonrpc": "2.0", "id": "pending-" + str(index), "method": "tools/call", "params": {"name": "si_get_selection"}})
        self.assertEqual(client.receive()["error"]["code"], -32001)
        for index in range(8):
            client.send({"jsonrpc": "2.0", "method": "notifications/cancelled", "params": {"requestId": "pending-" + str(index)}})

    def test_broken_output_does_not_deadlock(self):
        spec = importlib.util.spec_from_file_location("si_mcp", SCRIPT)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        server = module.Server(module.Bridge(self.root))
        server.initialized = server.ready = True
        server.pending["duplicate"] = threading.Event()
        class Broken:
            def write(self, _data):
                raise BrokenPipeError()
            def flush(self):
                pass
        class Output:
            buffer = Broken()
        # Substitute only the module's sys reference, preserving unittest stdout.
        class Runtime:
            stdout = Output()
        module.sys = Runtime()
        thread = threading.Thread(target=server.receive, args=({"jsonrpc": "2.0", "id": "duplicate", "method": "tools/call", "params": {"name": "si_get_selection"}},), daemon=True)
        thread.start()
        thread.join(2)
        self.assertFalse(thread.is_alive(), "duplicate request error deadlocked on a broken pipe")
        self.assertTrue(server.stopping.is_set())
        server.pool.shutdown(wait=True)

    def test_symlink_directories_rejected(self):
        for name in ("inbox", "outbox", "tasks"):
            (self.root / name).mkdir()
        (self.root / "inbox").rmdir()
        outside = self.root / "outside"
        outside.mkdir()
        try:
            (self.root / "inbox").symlink_to(outside, target_is_directory=True)
        except OSError:
            self.skipTest("Creating directory symlinks is unavailable on this machine")
        atomic_json(self.root / "status.json", {"version": 1, "enabled": True, "updatedAt": int(time.time() * 1000)})
        client = self.client()
        client.initialize()
        self.assertFalse(self.decoded(client.tool("si_status"))["online"])
        self.assertEqual(list(outside.iterdir()), [])


if __name__ == "__main__":
    unittest.main(verbosity=2)
