import { readConfig } from './config.js';

/** Names every worker and `verify` command gets. Vendor credentials are not here: each connector passes its own. */
const DEFAULT_ALLOW = [
  'PATH',
  'PATHEXT',
  'SystemRoot',
  'SystemDrive',
  'WINDIR',
  'COMSPEC',
  'TEMP',
  'TMP',
  'TMPDIR',
  'HOME',
  'USERPROFILE',
  'USERNAME',
  'USERDOMAIN',
  'COMPUTERNAME',
  'ALLUSERSPROFILE',
  'PUBLIC',
  'USER',
  'LOGNAME',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA',
  'ProgramFiles',
  'ProgramFiles(x86)',
  'ProgramW6432',
  'CommonProgramFiles',
  'CommonProgramFiles(x86)',
  'CommonProgramW6432',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'OS',
  'LANG',
  'LANGUAGE',
  'TZ',
  'TERM',
  'COLORTERM',
  'SHELL',
  'NVM_HOME',
  'NVM_SYMLINK',
  'NVM_DIR',
  'FNM_DIR', // Not FNM_MULTISHELL_PATH: that link belongs to the parent shell.
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'AGENTS_JOBS_HOME',
] as const;

const DEFAULT_ALLOW_PREFIXES = ['LC_', 'XDG_'] as const;

const DENIED_PREFIXES = [
  'CLAUDE',
  'CLAUDECODE',
  'ANTHROPIC_',
  'GIT_',
  'npm_config_',
  'npm_lifecycle_',
  'npm_package_',
] as const;

/** Reserved for server-side `gh` helpers only; worker allowlists cannot widen them to workers. */
export const GH_ENV_PASSTHROUGH = [
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GH_HOST',
  'GH_ENTERPRISE_TOKEN',
  'GITHUB_ENTERPRISE_TOKEN',
  'GH_CONFIG_DIR',
] as const;
const DENIED_NAMES = [...GH_ENV_PASSTHROUGH] as const;

function findEnv(
  env: NodeJS.ProcessEnv,
  name: string,
  caseInsensitive: boolean
): string | undefined {
  if (!caseInsensitive) return env[name];
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === target && value !== undefined) return value;
  }
  return undefined;
}

function configAllow(home: string): string[] {
  try {
    return readConfig({ AGENTS_JOBS_HOME: home }).workerEnv?.allow ?? [];
  } catch {
    return [];
  }
}

export function workerEnv(
  base: NodeJS.ProcessEnv,
  extra: Record<string, string>,
  allow?: string[],
  passthrough: readonly string[] = [],
  includeEnvAllow = true
): NodeJS.ProcessEnv {
  const caseInsensitive = process.platform === 'win32';
  const normalize = (name: string) => (caseInsensitive ? name.toLowerCase() : name);

  const allowedNames = new Set<string>(DEFAULT_ALLOW.map(normalize));
  const allowedPrefixes = DEFAULT_ALLOW_PREFIXES.map(normalize);
  const deniedPrefixes = DENIED_PREFIXES.map(normalize);
  const deniedNames = new Set<string>(DENIED_NAMES.map(normalize));
  // A connector's own auth and config variables beat the denied prefixes. An entry ending in `*` is a prefix.
  const passNames = new Set<string>();
  const passPrefixes: string[] = [];
  for (const entry of passthrough) {
    if (entry.endsWith('*')) passPrefixes.push(normalize(entry.slice(0, -1)));
    else passNames.add(normalize(entry));
  }

  const addNames = (names: readonly string[]) => {
    for (const raw of names) {
      if (typeof raw !== 'string') continue;
      const trimmed = raw.trim();
      if (trimmed) allowedNames.add(normalize(trimmed));
    }
  };

  if (allow !== undefined) {
    if (Array.isArray(allow)) addNames(allow);
  } else {
    const home =
      findEnv(extra, 'AGENTS_JOBS_HOME', caseInsensitive) ??
      findEnv(base, 'AGENTS_JOBS_HOME', caseInsensitive);
    if (home) addNames(configAllow(home));
  }

  if (includeEnvAllow) {
    const envAllow = findEnv(base, 'AGENTS_JOBS_WORKER_ENV_ALLOW', caseInsensitive);
    if (envAllow) addNames(envAllow.split(','));
  }

  const result: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined) continue;
    const normalized = normalize(key);
    if (passNames.has(normalized) || passPrefixes.some(prefix => normalized.startsWith(prefix))) {
      result[key] = value;
      continue;
    }
    if (deniedNames.has(normalized) || deniedPrefixes.some(prefix => normalized.startsWith(prefix)))
      continue;
    if (
      allowedNames.has(normalized) ||
      allowedPrefixes.some(prefix => normalized.startsWith(prefix))
    ) {
      result[key] = value;
    }
  }

  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) continue;
    if (caseInsensitive) {
      const target = key.toLowerCase();
      for (const existing of Object.keys(result)) {
        if (existing.toLowerCase() === target && existing !== key) delete result[existing];
      }
    }
    result[key] = value;
  }

  return result;
}

/** Vendor helper calls and usage probes use the worker allowlist and load zero-tool agents servers. */
export function probeEnv(
  passthrough: readonly string[] | undefined,
  base: NodeJS.ProcessEnv = process.env,
  extra: Record<string, string> = {}
): NodeJS.ProcessEnv {
  return workerEnv(base, { ...extra, AGENTS_JOBS_PROBE: '1' }, undefined, passthrough);
}

export function ghHelperEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return workerEnv(base, {}, [], GH_ENV_PASSTHROUGH, false);
}
