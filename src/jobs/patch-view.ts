/** Pure helpers for the read-only patch viewer: split a saved patch per file, list files, derive a stat. */

export interface PatchFile {
  path: string;
  oldPath?: string;
  added: number;
  removed: number;
  binary: boolean;
}

export interface PatchSection {
  path: string;
  oldPath?: string;
  binary: boolean;
  /** Bytes of the first `literal` block of a Git binary patch, when present. */
  bytes?: number;
  added: number;
  removed: number;
  text: string;
}

/** Decodes a Git C-style quoted path (`"a\303\251"`); unquoted input passes through. */
export function unquoteGitPath(value: string): string {
  if (!(value.length >= 2 && value.startsWith('"') && value.endsWith('"'))) return value;
  const bytes: number[] = [];
  const body = value.slice(1, -1);
  const simple: Record<string, number> = { n: 10, t: 9, r: 13, a: 7, b: 8, f: 12, v: 11 };
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch !== '\\') {
      bytes.push(...Buffer.from(ch, 'utf8'));
      continue;
    }
    const next = body[++i];
    if (/[0-7]/.test(next ?? '')) {
      let octal = next;
      while (octal.length < 3 && /[0-7]/.test(body[i + 1] ?? '')) octal += body[++i];
      bytes.push(parseInt(octal, 8));
    } else if (next in simple) bytes.push(simple[next]);
    else if (next !== undefined) bytes.push(...Buffer.from(next, 'utf8'));
  }
  return Buffer.from(bytes).toString('utf8');
}

const HEADER = /^diff --git (.+)$/;

// `diff --git a/<p> b/<p>`: with spaces the split is ambiguous, so accept only a split whose halves agree.
function pathFromHeader(rest: string): string | undefined {
  const quoted = /^("(?:[^"\\]|\\.)*") ("(?:[^"\\]|\\.)*")$/.exec(rest);
  if (quoted) return stripPrefix(unquoteGitPath(quoted[2]), 'b/');
  const bare = /^(?:"(?:[^"\\]|\\.)*"|\S+) ("(?:[^"\\]|\\.)*")$/.exec(rest);
  if (bare) return stripPrefix(unquoteGitPath(bare[1]), 'b/');
  for (let i = rest.indexOf(' b/'); i !== -1; i = rest.indexOf(' b/', i + 1)) {
    const left = rest.slice(0, i);
    const right = rest.slice(i + 1);
    if (left.startsWith('a/') && left.slice(2) === right.slice(2)) return right.slice(2);
  }
  return undefined;
}

function stripPrefix(path: string, prefix: string): string {
  return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

/** Splits a saved patch on `diff --git` headers. A section's path is its new path (`rename to` wins). */
export function splitPatch(patch: string): PatchSection[] {
  const lines = patch.split('\n');
  const sections: PatchSection[] = [];
  let current: { header: string; lines: string[] } | undefined;
  const flush = () => {
    if (current) sections.push(buildSection(current.header, current.lines));
  };
  for (const line of lines) {
    const match = HEADER.exec(line.replace(/\r$/, ''));
    if (match && /^"?a\//.test(match[1])) {
      flush();
      current = { header: match[1], lines: [line] };
    } else if (current) current.lines.push(line);
  }
  flush();
  return sections;
}

function buildSection(header: string, lines: string[]): PatchSection {
  let renameFrom: string | undefined;
  let renameTo: string | undefined;
  let minus: string | undefined;
  let plus: string | undefined;
  let binary = false;
  let bytes: number | undefined;
  let added = 0;
  let removed = 0;
  let inHunk = false;
  for (const raw of lines.slice(1)) {
    const line = raw.replace(/\r$/, '');
    if (inHunk) {
      if (line.startsWith('+')) added++;
      else if (line.startsWith('-')) removed++;
      continue;
    }
    if (line.startsWith('@@')) inHunk = true;
    else if (line.startsWith('rename from ')) renameFrom = unquoteGitPath(line.slice(12));
    else if (line.startsWith('rename to ')) renameTo = unquoteGitPath(line.slice(10));
    else if (line.startsWith('--- ')) minus = unquoteGitPath(line.slice(4).replace(/\t$/, ''));
    else if (line.startsWith('+++ ')) plus = unquoteGitPath(line.slice(4).replace(/\t$/, ''));
    else if (line === 'GIT binary patch' || /^Binary files .* differ$/.test(line)) binary = true;
    else if (binary && bytes === undefined) {
      const literal = /^literal (\d+)$/.exec(line);
      if (literal) bytes = Number(literal[1]);
    }
  }
  let path = renameTo;
  if (path === undefined && plus && plus !== '/dev/null') path = stripPrefix(plus, 'b/');
  if (path === undefined && minus && minus !== '/dev/null') path = stripPrefix(minus, 'a/');
  path ??= pathFromHeader(header) ?? header;
  const oldPath =
    renameFrom ?? (minus && minus !== '/dev/null' ? stripPrefix(minus, 'a/') : undefined);
  return {
    path,
    ...(oldPath && oldPath !== path ? { oldPath } : {}),
    binary,
    ...(bytes !== undefined ? { bytes } : {}),
    added,
    removed,
    text: lines.join('\n'),
  };
}

/** Finds the section for a repo-relative path, matching the new path or, for renames, the old one. */
export function findSection(sections: PatchSection[], file: string): PatchSection | undefined {
  const wanted = file.replace(/\\/g, '/').replace(/^\.\//, '');
  const exact =
    sections.find(section => section.path === wanted) ??
    sections.find(section => section.oldPath === wanted);
  if (exact || process.platform !== 'win32') return exact;
  const lower = wanted.toLowerCase();
  return (
    sections.find(section => section.path.toLowerCase() === lower) ??
    sections.find(section => section.oldPath?.toLowerCase() === lower)
  );
}

/** What a client sees for one file: its section, or a one-line note for a binary change. */
export function sectionText(section: PatchSection): string {
  if (!section.binary) return section.text;
  return section.bytes
    ? `Binary file ${section.path} changed (new size ${section.bytes} bytes)\n`
    : `Binary file ${section.path} changed\n`;
}

export function filesFromPatch(patch: string): PatchFile[] {
  return splitPatch(patch).map(({ path, oldPath, added, removed, binary }) => ({
    path,
    ...(oldPath ? { oldPath } : {}),
    added,
    removed,
    binary,
  }));
}

/** `git diff --numstat -z` output to entries; renames carry `oldPath`, binary files show `-` counts. */
export function parseNumstat(output: string): PatchFile[] {
  const tokens = output.split('\0');
  const files: PatchFile[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const match = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(tokens[i]);
    if (!match) continue;
    const binary = match[1] === '-';
    const entry: PatchFile = {
      path: match[3],
      added: binary ? 0 : Number(match[1]),
      removed: binary ? 0 : Number(match[2]),
      binary,
    };
    if (match[3] === '') {
      entry.oldPath = tokens[i + 1];
      entry.path = tokens[i + 2] ?? '';
      i += 2;
    }
    files.push(entry);
  }
  return files;
}

/** A numstat-style text for jobs collected before `stat.txt` existed. */
export function statFromFiles(files: PatchFile[]): string {
  return files
    .map(
      f =>
        (f.binary ? `-\t-\t${f.path}` : `${f.added}\t${f.removed}\t${f.path}`) +
        (f.oldPath ? `\t(renamed from ${f.oldPath})` : '')
    )
    .join('\n');
}
