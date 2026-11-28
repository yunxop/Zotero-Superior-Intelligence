#!/usr/bin/env python3
"""Install the SI MCP connector and skill into the chosen Codex home.

Without --install, print the proposed configuration without changing anything.
Requires Python 3.11+ and the Codex CLI. No model calls are made.
"""
import argparse
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time
import tomllib


def plan(bridge_dir, codex_home=None, codex=None):
    directory = Path(bridge_dir).expanduser()
    if not directory.is_absolute():
        raise ValueError("连接目录必须为绝对路径，请复制 Zotero SI 面板中的目录。")
    home = Path(codex_home or os.environ.get("CODEX_HOME") or Path.home() / ".codex").expanduser().resolve()
    command = codex or shutil.which("codex")
    if not command and sys.platform == "win32" and os.environ.get("LOCALAPPDATA"):
        desktop_bin = Path(os.environ["LOCALAPPDATA"]) / "OpenAI" / "Codex" / "bin"
        candidates = [path for path in desktop_bin.glob("*/codex.exe") if path.is_file()]
        if candidates:
            command = str(max(candidates, key=lambda path: path.stat().st_mtime))
    if not command:
        raise ValueError("未找到 Codex CLI。请安装 CLI 或通过 --codex 指定 codex 可执行文件。")
    return {"bridgeDir": str(directory.resolve()), "codexHome": str(home), "codex": str(command),
            "python": sys.executable, "server": str(home / "si-zotero" / "si_codex_mcp.py"),
            "skill": str(home / "skills" / "si-zotero" / "SKILL.md"),
            "config": str(home / "config.toml")}


def install(settings, run=subprocess.run):
    root = Path(__file__).resolve().parent
    directory = Path(settings["bridgeDir"])
    if not (directory / "status.json").is_file():
        raise ValueError("未找到插件连接目录。请先在 Zotero SI 中启用 Codex 连接。")
    status = json.loads((directory / "status.json").read_text(encoding="utf-8"))
    if status.get("version") != 1:
        raise ValueError("连接目录版本不匹配，请更新插件。")
    config = Path(settings["config"])
    copies = [(root / "si_codex_mcp.py", Path(settings["server"])),
              (root / "skills" / "si-zotero" / "SKILL.md", Path(settings["skill"]))]
    targets = [config] + [target for _, target in copies]
    before = {target: target.read_bytes() if target.exists() else None for target in targets}
    if before[config] is not None:
        tomllib.loads(before[config].decode("utf-8"))
    for source, _ in copies:
        if not source.is_file():
            raise ValueError("连接包不完整：" + str(source))
    backups = []
    try:
        stamp = str(time.time_ns())
        for target in targets:
            target.parent.mkdir(parents=True, exist_ok=True)
            if target.exists():
                backup = target.with_name(target.name + ".si-backup-" + stamp)
                shutil.copy2(target, backup)
                backups.append(str(backup))
        for source, target in copies:
            shutil.copy2(source, target)
        env = dict(os.environ, CODEX_HOME=settings["codexHome"])
        command = [settings["codex"], "mcp", "add", "si-zotero", "--", settings["python"],
                   settings["server"], "--bridge-dir", settings["bridgeDir"]]
        completed = run(command, env=env, capture_output=True, text=True, timeout=30)
        if completed.returncode:
            raise RuntimeError("Codex MCP 注册失败；已恢复原配置。请先确认 codex mcp add 可用。")
        text = config.read_text(encoding="utf-8")
        # Only edit the table created by `codex mcp add`; leave all other settings alone.
        section = re.search(r'^\[mcp_servers\.(?:si-zotero|"si-zotero")\][^\S\r\n]*\r?\n(.*?)(?=^\[|\Z)', text, re.M | re.S)
        if not section:
            raise RuntimeError("无法识别 Codex 写入的连接配置，已恢复原配置。")
        body = re.sub(r'^tool_timeout_sec\s*=.*\n?', '', section.group(1), flags=re.M)
        replacement = "tool_timeout_sec = 150\n" + body
        text = text[:section.start(1)] + replacement + text[section.end(1):]
        parsed = tomllib.loads(text)
        server = parsed.get("mcp_servers", {}).get("si-zotero", {})
        if server.get("command") != settings["python"] or server.get("args") != [settings["server"], "--bridge-dir", settings["bridgeDir"]]:
            raise RuntimeError("连接配置校验失败，已恢复原配置。")
        temporary = config.with_name("config.toml.si-tmp-" + stamp)
        try:
            temporary.write_text(text, encoding="utf-8", newline="\n")
            os.replace(temporary, config)
        finally:
            temporary.unlink(missing_ok=True)
    except BaseException:
        for target, content in before.items():
            if content is None:
                target.unlink(missing_ok=True)
            else:
                target.write_bytes(content)
        raise
    return {"installed": True, "server": "si-zotero", "config": str(config),
            "skill": settings["skill"], "backups": backups,
            "next": "重新加载 Codex 的 MCP 连接，或新开聊天；Zotero 中保持连接开启。"}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bridge-dir", required=True)
    parser.add_argument("--codex-home")
    parser.add_argument("--codex")
    parser.add_argument("--install", action="store_true")
    args = parser.parse_args()
    try:
        settings = plan(args.bridge_dir, args.codex_home, args.codex)
        result = install(settings) if args.install else {"preview": settings, "next": "添加 --install 执行安装。"}
        print(json.dumps(result, ensure_ascii=False, indent=2))
    except (ValueError, OSError, RuntimeError, subprocess.SubprocessError) as error:
        print(str(error), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
