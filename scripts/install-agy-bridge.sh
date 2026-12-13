#!/usr/bin/env bash
# Install the shared bridge once. Worker identity comes from the job environment.
set -euo pipefail

mode="install"
with_orchestrator="0"
case "${1:-}" in
  "") ;;
  --with-orchestrator) with_orchestrator="1" ;;
  --uninstall) mode="uninstall" ;;
  *) echo "Usage: $0 [--with-orchestrator|--uninstall]" >&2; exit 2 ;;
esac
if [[ $# -gt 1 ]]; then
  echo "Usage: $0 [--with-orchestrator|--uninstall]" >&2
  exit 2
fi

repo_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
bridge="$repo_root/dist/bridge/agent-bridge.js"
orchestrator="$repo_root/dist/index.js"
if [[ "$mode" == "install" && ( ! -f "$bridge" || ( "$with_orchestrator" == "1" && ! -f "$orchestrator" ) ) ]]; then
  echo "run npm run build first" >&2
  exit 1
fi
config="${AGY_MCP_CONFIG_PATH:-}"
nvm_symlink="${NVM_SYMLINK:-}"
fnm_dir="${FNM_DIR:-}"
# Without a shell profile FNM_DIR is unset: use fnm's own locations, newest default first.
if [[ -z "$fnm_dir" ]]; then
  for dir in "${APPDATA:+$APPDATA/fnm}" "${XDG_DATA_HOME:-$HOME/.local/share}/fnm" "$HOME/Library/Application Support/fnm" "$HOME/.fnm"; do
    if [[ -n "$dir" && -d "$dir/aliases/default" ]]; then fnm_dir="$dir"; break; fi
  done
fi
if command -v cygpath >/dev/null 2>&1; then
  bridge="$(cygpath -w "$bridge")"
  orchestrator="$(cygpath -w "$orchestrator")"
  if [[ -n "$config" ]]; then config="$(cygpath -w "$config")"; fi
  if [[ -n "$nvm_symlink" ]]; then nvm_symlink="$(cygpath -w "$nvm_symlink")"; fi
  if [[ -n "$fnm_dir" ]]; then fnm_dir="$(cygpath -w "$fnm_dir")"; fi
fi

node --input-type=commonjs - "$mode" "$with_orchestrator" "$bridge" "$orchestrator" "$config" "$nvm_symlink" "$fnm_dir" <<'NODE'
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
function fnmStableNodePath(execPath, fnmDir) {
  // fnm runs node from a per-shell fnm_multishells link that disappears with the shell.
  // Prefer the aliases/default link (follows `fnm default`), else the real version path.
  if (!fnmDir) return null;
  const versionsDir = path.resolve(fnmDir, "node-versions") + path.sep;
  const underFnm = /[\\/]fnm_multishells[\\/]/i.test(execPath) || path.resolve(execPath).toLowerCase().startsWith(versionsDir.toLowerCase());
  if (!underFnm) return null;
  const candidates = [path.join(fnmDir, "aliases", "default", "node.exe"), path.join(fnmDir, "aliases", "default", "bin", "node")];
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return path.resolve(candidate);
    } catch {}
  }
  try { return fs.realpathSync(execPath); } catch { return null; }
}
function resolveNodePath(execPath, nvmSymlink, fnmDir) {
  const fnmPath = fnmStableNodePath(execPath, fnmDir);
  if (fnmPath) return fnmPath;
  const exe = path.basename(execPath);
  const versionDir = path.dirname(execPath);
  const nvmDir = path.dirname(versionDir);
  if (
    /^node\.exe$/i.test(exe) &&
    /^v\d+\.\d+\.\d+/i.test(path.basename(versionDir)) &&
    /^nvm$/i.test(path.basename(nvmDir))
  ) {
    const candidates = [];
    if (nvmSymlink) candidates.push(path.join(nvmSymlink, "node.exe"));
    candidates.push(path.join(path.dirname(nvmDir), ".nodejs", "node.exe"));
    for (const candidate of candidates) {
      try {
        if (fs.statSync(candidate).isFile()) return path.resolve(candidate);
      } catch {}
    }
  }
  return execPath;
}
function main() {
const [, , mode, withOrchestratorArg, bridgeArg, orchestratorArg, override, nvmSymlink, fnmDir] = process.argv;
const withOrchestrator = withOrchestratorArg === "1";
const bridge = path.resolve(bridgeArg);
const orchestrator = path.resolve(orchestratorArg);
const configPath = path.resolve(override || path.join(os.homedir(), ".gemini", "config", "mcp_config.json"));
if (mode === "install") {
  if (
    !fs.existsSync(bridge) ||
    !fs.statSync(bridge).isFile() ||
    (withOrchestrator && (!fs.existsSync(orchestrator) || !fs.statSync(orchestrator).isFile()))
  ) {
    console.error("run npm run build first");
    process.exit(1);
  }
}
fs.mkdirSync(path.dirname(configPath), { recursive: true });
const lockPath = configPath + ".agent-bridge.lock";
const lock = fs.openSync(lockPath, "wx", 0o600);
let temp;
try {
  let original;
  try {
    if (!fs.lstatSync(configPath).isFile()) throw new Error("MCP config must be a regular file");
    original = fs.readFileSync(configPath);
  } catch (error) { if (error.code !== "ENOENT") throw error; }
  const config = original ? JSON.parse(original.toString("utf8").replace(/^\uFEFF/, "").trim() || "{}") : {};
  const object = value => value && typeof value === "object" && !Array.isArray(value);
  if (!object(config) || (config.mcpServers !== undefined && !object(config.mcpServers))) throw new Error("Invalid MCP config object; no changes made");
  const nodePath = resolveNodePath(process.execPath, nvmSymlink, fnmDir);
  const entry = { command: nodePath, args: [bridge], timeoutSeconds: 86500 };
  const orchestratorEntry = { command: nodePath, args: [orchestrator], timeoutSeconds: 86500 };
  let targetLabel = withOrchestrator ? "agent_bridge and agents" : "agent_bridge";
  // Only entries that run this checkout's dist files belong to this installer. An entry whose target
  // file is gone is stale: install may replace it, uninstall leaves it alone. Paths are compared by real
  // path where both exist, so junctions and 8.3 names do not make an owned entry look foreign.
  const sameFile = (a, b) => process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
  const real = file => { try { return fs.realpathSync(file); } catch { return file; } };
  const inspect = (existing, expected, ownFile) => {
    if (!existing) return { kind: "absent" };
    const first = Array.isArray(existing.args) && typeof existing.args[0] === "string" ? existing.args[0] : undefined;
    if (first === undefined) return { kind: "foreign" };
    if (!path.isAbsolute(first)) return { kind: "foreign", target: first };
    if (sameFile(real(first), real(expected))) return { kind: "owned", target: first };
    // Stale only when it names this installer's own dist file in a checkout that is gone; any other
    // launcher (npx, uvx, docker, another server) stays foreign.
    const ours = first.replace(/\\/g, "/").toLowerCase().endsWith("/" + ownFile);
    return { kind: ours && !fs.existsSync(first) ? "stale" : "foreign", target: first };
  };
  const bridgeState = inspect(config.mcpServers?.agent_bridge, bridge, "dist/bridge/agent-bridge.js");
  const agentsState = inspect(config.mcpServers?.agents, orchestrator, "dist/index.js");
  const ownsAgents = agentsState.kind === "absent" || agentsState.kind === "owned";
  const describe = state => state.target ? ` (it runs ${state.target})` : "";
  if (mode === "uninstall") {
    const removed = [];
    let kept = 0;
    if (config.mcpServers && Object.hasOwn(config.mcpServers, "agent_bridge")) {
      if (bridgeState.kind === "owned") {
        delete config.mcpServers.agent_bridge;
        removed.push("agent_bridge");
      } else {
        kept++;
        console.log(`Kept an agent_bridge entry that does not run this checkout's dist/bridge/agent-bridge.js${describe(bridgeState)}`);
      }
    }
    if (config.mcpServers && Object.hasOwn(config.mcpServers, "agents")) {
      if (ownsAgents) {
        delete config.mcpServers.agents;
        removed.push("agents");
      } else {
        kept++;
        console.log(`Kept an agents entry that does not run this checkout's dist/index.js${describe(agentsState)}`);
      }
    }
    if (!removed.length) {
      console.log(kept ? "Nothing removed: the remaining entries belong to something else" : "agent_bridge and agents are already absent");
      return;
    }
    targetLabel = removed.join(" and ");
  } else {
    config.mcpServers ??= {};
    if (bridgeState.kind === "foreign") {
      console.error(`An agent_bridge MCP entry that does not run this checkout already exists${describe(bridgeState)}; remove it first, then rerun`);
      process.exitCode = 1;
      return; // the finally block releases the lock
    }
    if (withOrchestrator && agentsState.kind === "foreign") {
      console.error(`An agents MCP entry that does not run this checkout already exists${describe(agentsState)}; remove it first, then rerun`);
      process.exitCode = 1;
      return; // the finally block releases the lock
    }
    if (bridgeState.kind === "stale") console.log(`Replacing a stale agent_bridge entry whose target no longer exists: ${bridgeState.target}`);
    if (withOrchestrator && agentsState.kind === "stale") console.log(`Replacing a stale agents entry whose target no longer exists: ${agentsState.target}`);
    const bridgeUnchanged = JSON.stringify(config.mcpServers.agent_bridge) === JSON.stringify(entry);
    const orchestratorUnchanged =
      !withOrchestrator || JSON.stringify(config.mcpServers.agents) === JSON.stringify(orchestratorEntry);
    if (bridgeUnchanged && orchestratorUnchanged) {
      console.log(`${targetLabel} ${withOrchestrator ? "are" : "is"} already installed`);
      return;
    }
    config.mcpServers.agent_bridge = entry;
    if (withOrchestrator) config.mcpServers.agents = orchestratorEntry;
  }
  if (original) {
    const backup = `${configPath}.backup-${Date.now()}-${crypto.randomUUID()}`;
    fs.writeFileSync(backup, original, { flag: "wx", mode: 0o600 });
    console.log(`Original config backed up to ${backup}`);
  }
  temp = `${configPath}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(config, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  fs.renameSync(temp, configPath);
  temp = undefined;
  console.log(`${mode === "install" ? "Installed" : "Removed"} ${targetLabel} in ${configPath}`);
} finally {
  if (temp) { try { fs.unlinkSync(temp); } catch {} }
  fs.closeSync(lock);
  fs.unlinkSync(lockPath);
}
}
main();
NODE
