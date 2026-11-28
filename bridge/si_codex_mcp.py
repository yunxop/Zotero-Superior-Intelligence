#!/usr/bin/env python3
"""Local SI filesystem bridge exposed as a bounded, dependency-free stdio MCP."""
import argparse
import concurrent.futures
import json
import math
import os
from pathlib import Path
import signal
import stat
import sys
import threading
import time
import uuid

MAX_BYTES = 5 * 1024 * 1024
REQUEST_TIMEOUT = 120.0
HEARTBEAT_MS = 15000
MAX_PENDING = 8
PROTOCOLS = ("2025-03-26", "2024-11-05")
TASK_TYPES = ("paper_summary", "table_summary", "paper_annotation")


class BridgeError(Exception):
    pass


def now_ms():
    return int(time.time() * 1000)


def json_bytes(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode("utf-8")


def load_json(raw):
    def bad_constant(value):
        raise ValueError("Non-finite JSON number: " + value)
    return json.loads(raw, parse_constant=bad_constant)


def schema(properties=None, required=None):
    return {"type": "object", "properties": properties or {}, "required": required or [], "additionalProperties": False}


TASK_ID = {"type": "string", "format": "uuid", "description": "taskID returned by si_prepare_reading."}
TOOLS = [
    {"name": "si_status", "description": "Check local SI bridge availability; works while Zotero is offline.", "inputSchema": schema()},
    {"name": "si_get_selection", "description": "Read the current explicit Zotero selection. Do not select a different paper implicitly.", "inputSchema": schema()},
    {"name": "si_prepare_reading", "description": "Prepare one currently selected PDF for Codex reading, without a model API call. Returns taskID and preparing immediately; poll si_get_task until ready.", "inputSchema": schema({"itemID": {"type": "integer", "minimum": 1}, "taskType": {"type": "string", "enum": list(TASK_TYPES)}, "prompt": {"type": "string", "maxLength": 20000}}, ["taskType"])},
    {"name": "si_read_passages", "description": "Read a ready task's source passages and page sources in bounded pages. Fetch every passage required by the task.", "inputSchema": schema({"taskID": TASK_ID, "offset": {"type": "integer", "minimum": 0, "default": 0}, "limit": {"type": "integer", "minimum": 1, "maximum": 20, "default": 8}}, ["taskID"])},
    {"name": "si_submit_result", "description": "Save an authorized reading result as a Zotero note or HTML attachment. Fill the complete resultFormat from si_get_task. If a call times out, inspect si_get_task before retrying; never automatically replay a submission.", "inputSchema": schema({"taskID": TASK_ID, "result": {"type": "object"}}, ["taskID", "result"])},
    {"name": "si_get_task", "description": "Inspect preparation/save state and resultFormat for an existing task.", "inputSchema": schema({"taskID": TASK_ID}, ["taskID"])},
    {"name": "si_list_tasks", "description": "List recent SI Codex reading tasks without reading unrelated library contents.", "inputSchema": schema({"limit": {"type": "integer", "minimum": 1, "maximum": 40, "default": 20}})},
]
for _tool in TOOLS:
    _tool["annotations"] = {
        "readOnlyHint": _tool["name"] not in ("si_prepare_reading", "si_submit_result"),
        "destructiveHint": False,
        "idempotentHint": _tool["name"] != "si_prepare_reading",
        "openWorldHint": False,
    }
TOOL_MAP = {tool["name"]: tool for tool in TOOLS}


def validate_arguments(name, args):
    if name not in TOOL_MAP:
        raise ValueError("Unknown tool: " + str(name))
    spec = TOOL_MAP[name]["inputSchema"]
    if not isinstance(args, dict):
        raise ValueError("arguments must be an object")
    if set(args) - set(spec["properties"]):
        raise ValueError("Unknown argument")
    if any(key not in args for key in spec["required"]):
        raise ValueError("Missing required argument")
    clean = dict(args)
    for key, definition in spec["properties"].items():
        if key not in clean:
            if "default" in definition:
                clean[key] = definition["default"]
            continue
        value = clean[key]
        if definition["type"] == "integer":
            if type(value) is not int or value < definition.get("minimum", 0) or value > definition.get("maximum", 2**53 - 1):
                raise ValueError(key + " must be an integer within its allowed range")
        elif definition["type"] == "string":
            if not isinstance(value, str) or len(value) > definition.get("maxLength", 100):
                raise ValueError(key + " must be a bounded string")
            if "enum" in definition and value not in definition["enum"]:
                raise ValueError("Invalid " + key)
            if definition.get("format") == "uuid":
                try:
                    parsed = uuid.UUID(value)
                except (ValueError, AttributeError):
                    raise ValueError("taskID must be a UUID") from None
                if str(parsed) != value.lower():
                    raise ValueError("taskID must use canonical UUID form")
                clean[key] = str(parsed)
        elif definition["type"] == "object" and not isinstance(value, dict):
            raise ValueError(key + " must be an object")
    if len(json_bytes(clean)) > MAX_BYTES - 1024:
        raise ValueError("Tool arguments exceed the 5 MiB limit")
    return clean


class Bridge:
    def __init__(self, directory, timeout=REQUEST_TIMEOUT):
        supplied = Path(directory).expanduser()
        if not supplied.is_absolute():
            raise ValueError("--bridge-dir must be an absolute path")
        self.root = supplied.resolve()
        self.timeout = timeout

    def path(self, *parts):
        candidate = self.root.joinpath(*parts)
        if candidate.resolve().parent != (self.root if len(parts) == 1 else self.root / parts[0]):
            raise BridgeError("Bridge path escapes its expected directory")
        return candidate

    def read(self, path):
        info = path.lstat()
        if not stat.S_ISREG(info.st_mode) or path.is_symlink():
            raise BridgeError("Bridge files must be regular files")
        if info.st_size > MAX_BYTES:
            raise BridgeError("Bridge file exceeds the 5 MiB limit")
        with path.open("rb") as handle:
            raw = handle.read(MAX_BYTES + 1)
        if len(raw) > MAX_BYTES:
            raise BridgeError("Bridge file exceeds the 5 MiB limit")
        try:
            return load_json(raw)
        except (ValueError, UnicodeError, RecursionError):
            raise BridgeError("Malformed bridge JSON") from None

    def status(self):
        try:
            if not self.root.is_dir():
                raise BridgeError("Bridge folder is missing; enable Codex bridge in Zotero SI")
            status = self.read(self.path("status.json"))
            if not isinstance(status, dict) or status.get("version") != 1:
                raise BridgeError("Unsupported bridge status; enable Codex bridge in Zotero SI")
            stamp = status.get("updatedAt")
            if type(stamp) not in (int, float) or not math.isfinite(stamp):
                raise BridgeError("Invalid bridge heartbeat")
            age = now_ms() - stamp
            if status.get("enabled") is not True:
                raise BridgeError("Codex bridge is disabled; enable it in Zotero SI")
            if age < -5000 or age > HEARTBEAT_MS:
                raise BridgeError("Zotero SI bridge heartbeat is stale; open Zotero and enable the bridge")
            for name in ("inbox", "outbox", "tasks"):
                directory = self.root / name
                if not directory.is_dir() or directory.resolve() != directory or directory.is_symlink():
                    raise BridgeError("Bridge directories are missing or unsafe; re-enable the bridge in Zotero SI")
            return {"online": True, "reason": "Connected to Zotero SI", "status": status}
        except (OSError, BridgeError) as error:
            return {"online": False, "reason": str(error)}

    def call(self, name, args, cancel):
        if name == "si_status":
            return self.status()
        health = self.status()
        if not health["online"]:
            raise BridgeError(health["reason"])
        request_id = str(uuid.uuid4())
        request = self.path("inbox", request_id + ".json")
        temporary = self.path("inbox", request_id + ".tmp")
        response = self.path("outbox", request_id + ".json")
        created = now_ms()
        envelope = {"version": 1, "id": request_id, "method": name, "args": args,
                    "createdAt": created, "deadlineAt": created + int(self.timeout * 1000)}
        encoded = json_bytes(envelope)
        if len(encoded) > MAX_BYTES:
            raise BridgeError("Bridge request exceeds the 5 MiB limit")
        deadline = time.monotonic() + self.timeout
        next_health_check = time.monotonic() + 1
        try:
            if cancel.is_set():
                raise BridgeError("Request cancelled")
            with temporary.open("xb") as handle:
                handle.write(encoded)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(temporary, request)
            while not cancel.is_set():
                if response.exists() or response.is_symlink():
                    value = self.read(response)
                    if not isinstance(value, dict) or value.get("version") != 1 or value.get("id") != request_id or type(value.get("ok")) is not bool:
                        raise BridgeError("Malformed bridge response envelope")
                    if value["ok"]:
                        if "result" not in value:
                            raise BridgeError("Bridge response is missing result")
                        return value["result"]
                    if not isinstance(value.get("error"), str):
                        raise BridgeError("Bridge response is missing error")
                    raise BridgeError(value["error"][:2000])
                if time.monotonic() >= deadline:
                    raise BridgeError("Bridge request timed out. A save may have completed; inspect si_get_task before retrying. No request was replayed.")
                if time.monotonic() >= next_health_check:
                    health = self.status()
                    if not health["online"]:
                        raise BridgeError(health["reason"])
                    next_health_check = time.monotonic() + 1
                cancel.wait(0.05)
            raise BridgeError("Request cancelled; a save already started may still complete. Inspect si_get_task before retrying.")
        finally:
            for owned in (temporary, request, response):
                try:
                    owned.unlink(missing_ok=True)
                except OSError:
                    pass


class Server:
    def __init__(self, bridge):
        self.bridge = bridge
        self.initialized = False
        self.ready = False
        self.output_lock = threading.Lock()
        self.pending_lock = threading.Lock()
        self.pending = {}
        self.pool = concurrent.futures.ThreadPoolExecutor(max_workers=4)
        self.stopping = threading.Event()

    def send(self, value):
        encoded = json_bytes(value) + b"\n"
        broken = False
        with self.output_lock:
            try:
                sys.stdout.buffer.write(encoded)
                sys.stdout.buffer.flush()
            except (BrokenPipeError, OSError):
                broken = True
        # Never acquire the pending lock while holding the output lock.
        if broken:
            self.stop()

    def error(self, identifier, code, message):
        self.send({"jsonrpc": "2.0", "id": identifier, "error": {"code": code, "message": message}})

    def result(self, identifier, value):
        self.send({"jsonrpc": "2.0", "id": identifier, "result": value})

    def tool(self, identifier, name, args, cancel):
        try:
            value = self.bridge.call(name, args, cancel)
            self.result(identifier, {"content": [{"type": "text", "text": json_bytes(value).decode("utf-8")}], "isError": False})
        except (BridgeError, OSError, ValueError, RecursionError) as error:
            self.result(identifier, {"content": [{"type": "text", "text": str(error)[:2000]}], "isError": True})
        except Exception:
            self.result(identifier, {"content": [{"type": "text", "text": "Local bridge operation failed"}], "isError": True})
        finally:
            with self.pending_lock:
                self.pending.pop(identifier, None)

    def receive(self, message):
        if not isinstance(message, dict) or message.get("jsonrpc") != "2.0" or not isinstance(message.get("method"), str):
            self.error(None, -32600, "Invalid Request")
            return
        identifier = message.get("id")
        has_id = "id" in message
        if has_id and (type(identifier) not in (str, int) or isinstance(identifier, str) and len(identifier) > 200):
            self.error(None, -32600, "Invalid request id")
            return
        if isinstance(identifier, str):
            try:
                identifier.encode("utf-8")
            except UnicodeError:
                self.error(None, -32600, "Invalid request id")
                return
        method, params = message["method"], message.get("params", {})
        if not isinstance(params, dict):
            if has_id:
                self.error(identifier, -32602, "params must be an object")
            return
        if not has_id:
            if method == "notifications/initialized" and self.initialized:
                self.ready = True
            elif method == "notifications/cancelled":
                request_id = params.get("requestId")
                if type(request_id) in (str, int):
                    with self.pending_lock:
                        cancel = self.pending.get(request_id)
                    if cancel:
                        cancel.set()
            return
        if method == "initialize":
            if self.initialized:
                self.error(identifier, -32600, "Server already initialized")
                return
            version = params.get("protocolVersion")
            if not isinstance(version, str) or not isinstance(params.get("capabilities"), dict) or not isinstance(params.get("clientInfo"), dict):
                self.error(identifier, -32602, "Invalid initialization parameters")
                return
            self.initialized = True
            self.result(identifier, {"protocolVersion": version if version in PROTOCOLS else PROTOCOLS[0],
                                    "capabilities": {"tools": {"listChanged": False}},
                                    "serverInfo": {"name": "si-zotero", "version": "1.0.0"},
                                    "instructions": "Read only the explicitly selected PDF. Save results only when requested. Never replay a timed-out submission; inspect its task first."})
        elif method == "ping":
            self.result(identifier, {})
        elif not self.ready:
            self.error(identifier, -32000, "Initialize the MCP connection first")
        elif method == "tools/list":
            self.result(identifier, {"tools": TOOLS})
        elif method == "tools/call":
            name = params.get("name")
            try:
                if not isinstance(name, str):
                    raise ValueError("Tool name must be a string")
                args = validate_arguments(name, params.get("arguments", {}))
            except (ValueError, TypeError, RecursionError) as error:
                self.error(identifier, -32602, str(error))
                return
            rejection = None
            with self.pending_lock:
                if identifier in self.pending:
                    rejection = (-32600, "Duplicate in-flight request id")
                elif len(self.pending) >= MAX_PENDING:
                    rejection = (-32001, "Too many concurrent bridge requests")
                else:
                    cancel = threading.Event()
                    self.pending[identifier] = cancel
            # Sending can fail and stop the server, so it must happen outside
            # pending_lock (including duplicate/busy request errors).
            if rejection:
                self.error(identifier, *rejection)
                return
            self.pool.submit(self.tool, identifier, name, args, cancel)
        else:
            self.error(identifier, -32601, "Method not found")

    def stop(self):
        self.stopping.set()
        with self.pending_lock:
            for cancel in self.pending.values():
                cancel.set()

    def run(self):
        try:
            while not self.stopping.is_set():
                line = sys.stdin.buffer.readline(MAX_BYTES + 1)
                if not line:
                    break
                if len(line) > MAX_BYTES:
                    self.error(None, -32600, "MCP message exceeds the 5 MiB limit")
                    break
                try:
                    message = load_json(line)
                except (ValueError, UnicodeError, RecursionError):
                    self.error(None, -32700, "Parse error")
                    continue
                self.receive(message)
        except KeyboardInterrupt:
            pass
        finally:
            self.stop()
            self.pool.shutdown(wait=True, cancel_futures=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bridge-dir", required=True, help="Absolute SI bridge folder created by Zotero")
    parser.add_argument("--check", action="store_true", help="Print connection diagnosis and exit without starting MCP")
    options = parser.parse_args()
    try:
        bridge = Bridge(options.bridge_dir)
    except ValueError as error:
        parser.error(str(error))
    if options.check:
        result = bridge.status()
        sys.stdout.buffer.write(json_bytes(result) + b"\n")
        return 0 if result["online"] else 1
    server = Server(bridge)
    signal.signal(signal.SIGTERM, lambda *_: (_ for _ in ()).throw(KeyboardInterrupt()))
    server.run()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
