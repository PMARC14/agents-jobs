#!/usr/bin/env bash
# Register the approval gate. Worker identity and policy come from the job environment.
set -euo pipefail

mode="install"
case "${1:-}" in
  "") ;;
  --uninstall) mode="uninstall" ;;
  *) echo "Usage: $0 [--uninstall]" >&2; exit 2 ;;
esac
if [[ $# -gt 1 ]]; then
  echo "Usage: $0 [--uninstall]" >&2
  exit 2
fi
repo_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
entry="$repo_root/dist/index.js"
if [[ "$mode" == "install" && ! -f "$entry" ]]; then
  echo "run npm run build first" >&2
  exit 1
fi
config="${AGY_HOOKS_CONFIG_PATH:-}"
if command -v cygpath >/dev/null 2>&1; then
  entry="$(cygpath -w "$entry")"
  if [[ -n "$config" ]]; then config="$(cygpath -w "$config")"; fi
fi

node --input-type=commonjs - "$mode" "$entry" "$config" <<'NODE'
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
function main() {
const [, , mode, entryArg, override] = process.argv;
const entry = path.resolve(entryArg);
const configPath = path.resolve(override || path.join(os.homedir(), '.gemini', 'config', 'hooks.json'));
const timeout = Number(process.env.AGENT_JOBS_AGY_HOOK_TIMEOUT_SEC || 86400);
if (mode === 'install' && (!Number.isSafeInteger(timeout) || timeout <= 0)) throw new Error('AGENT_JOBS_AGY_HOOK_TIMEOUT_SEC must be a positive integer');
if (mode === 'install' && (!fs.existsSync(entry) || !fs.statSync(entry).isFile())) throw new Error('run npm run build first');
fs.mkdirSync(path.dirname(configPath), { recursive: true });
const lockPath = configPath + '.agent-jobs-approvals.lock';
const lock = fs.openSync(lockPath, 'wx', 0o600);
let temp;
try {
  let original;
  try {
    if (!fs.lstatSync(configPath).isFile()) throw new Error('Hooks config must be a regular file');
    original = fs.readFileSync(configPath);
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const config = original ? JSON.parse(original.toString('utf8').replace(/^\uFEFF/, '').trim() || '{}') : {};
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('Invalid hooks config object; no changes made');
  const quote = value => process.platform === 'win32' ? `"${value}"` : `'${value.replace(/'/g, `'"'"'`)}'`;
  const hook = { enabled: true, PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: `${quote(process.execPath)} ${quote(entry)} hook agy-pretool`, timeout }] }] };
  const name = 'agent-jobs-approvals';
  if (mode === 'uninstall') {
    if (!Object.hasOwn(config, name)) { console.log(`${name} is already absent`); return; }
    delete config[name];
  } else {
    if (JSON.stringify(config[name]) === JSON.stringify(hook)) { console.log(`${name} is already installed`); return; }
    config[name] = hook;
  }
  if (original) {
    const backup = `${configPath}.backup-${Date.now()}-${crypto.randomUUID()}`;
    fs.writeFileSync(backup, original, { flag: 'wx', mode: 0o600 });
    console.log(`Original config backed up to ${backup}`);
  }
  temp = `${configPath}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(config, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  fs.renameSync(temp, configPath);
  temp = undefined;
  console.log(`${mode === 'install' ? 'Installed' : 'Removed'} ${name} in ${configPath}`);
} finally {
  if (temp) { try { fs.unlinkSync(temp); } catch {} }
  fs.closeSync(lock);
  fs.unlinkSync(lockPath);
}
}
main();
NODE
