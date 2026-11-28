import importlib.util
import json
from pathlib import Path
import tempfile
import tomllib
from types import SimpleNamespace

spec = importlib.util.spec_from_file_location("si_install", Path(__file__).resolve().parents[1] / "bridge" / "install.py")
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

with tempfile.TemporaryDirectory(prefix="si-install-") as directory:
    root = Path(directory)
    bridge = root / "bridge"
    bridge.mkdir()
    (bridge / "status.json").write_text(json.dumps({"version": 1}), encoding="utf-8")
    home = root / "codex"
    home.mkdir()
    config = home / "config.toml"
    original = 'model = "test-model"\n\n[mcp_servers.other]\ncommand = "keep-me"\n'
    config.write_text(original, encoding="utf-8")
    settings = module.plan(str(bridge), str(home), "fake-codex")
    assert config.read_text(encoding="utf-8") == original, "planning must not change configuration"
    def run(command, **kwargs):
        assert kwargs["env"]["CODEX_HOME"] == str(home)
        assert command[:5] == ["fake-codex", "mcp", "add", "si-zotero", "--"]
        text = config.read_text(encoding="utf-8").split('[mcp_servers.si-zotero]')[0]
        text += '\n[mcp_servers.si-zotero]\ncommand = ' + json.dumps(command[5]) + '\nargs = ' + json.dumps(command[6:]) + '\n'
        config.write_text(text, encoding="utf-8")
        return SimpleNamespace(returncode=0)
    for _ in range(2):
        result = module.install(settings, run=run)
        parsed = tomllib.loads(config.read_text(encoding="utf-8"))
        assert parsed["model"] == "test-model"
        assert parsed["mcp_servers"]["other"]["command"] == "keep-me"
        assert parsed["mcp_servers"]["si-zotero"]["tool_timeout_sec"] == 150
        assert Path(settings["server"]).is_file() and Path(settings["skill"]).is_file()
        assert result["backups"]
    before = config.read_bytes()
    try:
        module.install(settings, run=lambda *args, **kwargs: SimpleNamespace(returncode=1))
    except RuntimeError:
        pass
    else:
        raise AssertionError("failed registration must fail installation")
    assert config.read_bytes() == before
print("Codex installer passed: preview, existing settings preserved, repeat install and failed-registration rollback.")
