import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { jobStatusView, JobViewError, PATCH_PARSE_LIMIT, readFilePage } from './job-view.js';
import { sectionText, splitPatch } from './patch-view.js';
import { atomicWrite, type JobStore } from './store.js';

/**
 * The read-only job viewer: one self-contained page. As an MCP App (`ui://agents/viewer.html`) it
 * gets its data from the host; `agent_collect exportHtml` writes the same page with data embedded.
 * Job text is untrusted: the script only ever inserts it with `textContent`.
 */

const STYLE = String.raw`
:root {
  color-scheme: light dark;
  --bg: var(--color-background-primary, light-dark(#ffffff, #1c1c1c));
  --panel: var(--color-background-secondary, light-dark(#f4f4f2, #282828));
  --text: var(--color-text-primary, light-dark(#1a1a1a, #ededed));
  --muted: var(--color-text-secondary, light-dark(#595959, #b3b3b3));
  --line: var(--color-border-primary, light-dark(#c9c9c5, #4d4d4d));
  --ring: var(--color-ring-primary, light-dark(#1f5fbf, #8ab4f8));
  --add: light-dark(#e2f6e6, #17351f);
  --del: light-dark(#fce8e6, #44201d);
}
* { box-sizing: border-box; }
body { margin: 0; padding: 12px; background: var(--bg); color: var(--text); font: 14px/1.5 var(--font-sans, system-ui, sans-serif); overflow-wrap: anywhere; }
[hidden] { display: none !important; }
header { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
h1 { font-size: 18px; margin: 0; flex: 1 1 auto; min-width: 0; }
h2 { font-size: 15px; margin: 16px 0 4px; }
button, summary { font: inherit; color: inherit; cursor: pointer; }
button { background: var(--panel); border: 1px solid var(--line); border-radius: 6px; padding: 4px 12px; }
button:disabled { cursor: default; color: var(--muted); }
:focus-visible { outline: 2px solid var(--ring); outline-offset: 2px; }
ul { list-style: none; margin: 8px 0; padding: 0; }
ul ul { margin: 0 0 0 8px; padding-left: 10px; border-left: 2px solid var(--line); }
li > button { display: block; width: 100%; text-align: left; margin: 4px 0; padding: 6px 10px; }
li > button:hover { border-color: var(--text); }
.name { display: block; font-weight: 600; unicode-bidi: isolate; }
.meta, .note { color: var(--muted); font-size: 13px; }
.note { margin: 4px 0; }
dl { display: grid; grid-template-columns: max-content 1fr; gap: 2px 12px; margin: 8px 0; }
dt { color: var(--muted); }
dd { margin: 0; min-width: 0; }
details { border: 1px solid var(--line); border-radius: 6px; margin: 4px 0; }
summary { padding: 4px 10px; }
pre { margin: 0; padding: 8px 10px; background: var(--panel); font: 12px/1.5 var(--font-mono, ui-monospace, Consolas, monospace); }
.final { white-space: pre-wrap; border-radius: 6px; }
.diff { white-space: pre; overflow-x: auto; overflow-wrap: normal; }
.diff div { min-height: 1.5em; width: max-content; min-width: 100%; }
.add { background: var(--add); }
.del { background: var(--del); }
.hunk { font-weight: 700; }
.more { margin: 8px 10px; }
`;

const SCRIPT = String.raw`
'use strict';
(function () {
  var PAGE = 100000;
  var $ = function (id) { return document.getElementById(id); };
  var embedded = JSON.parse($('data').textContent);
  var jobs = [];
  var listArgs = {};
  var current = null;
  var canCall = false;
  var turn = 0;
  var refreshTurn = 0;

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = String(text);
    return node;
  }
  function say(text) { $('status').textContent = text; }
  function fail(error) { say('Error: ' + (error && error.message ? error.message : 'the request failed')); }
  function shown(value) { return value === undefined || value === null || value === '' ? '' : String(value); }

  // Host messages (MCP Apps 2026-01-26): JSON-RPC over postMessage.
  var pending = new Map();
  var nextId = 1;
  function post(message) {
    message.jsonrpc = '2.0';
    window.parent.postMessage(message, '*');
  }
  function request(method, params) {
    return new Promise(function (resolve, reject) {
      var id = nextId++;
      pending.set(id, { resolve: resolve, reject: reject });
      post({ id: id, method: method, params: params });
    });
  }
  function payload(result) {
    var part = ((result && result.content) || []).find(function (item) { return item.type === 'text'; });
    var text = part ? part.text : '';
    if (result && result.isError) throw new Error(text || 'the tool call failed');
    return JSON.parse(text);
  }
  function call(name, args) {
    return request('tools/call', { name: name, arguments: args }).then(payload);
  }
  function applyContext(context) {
    if (!context) return;
    var root = document.documentElement;
    if (context.theme === 'light' || context.theme === 'dark') root.style.colorScheme = context.theme;
    var variables = (context.styles && context.styles.variables) || {};
    Object.keys(variables).forEach(function (key) {
      if (key.indexOf('--') === 0 && typeof variables[key] === 'string') root.style.setProperty(key, variables[key]);
    });
  }
  function onMessage(event) {
    var message = event.data;
    if (event.source !== window.parent || !message || message.jsonrpc !== '2.0') return;
    if (!message.method) {
      var waiting = pending.get(message.id);
      pending.delete(message.id);
      if (!waiting) return;
      if (message.error) waiting.reject(new Error(message.error.message || 'the host refused the request'));
      else waiting.resolve(message.result);
      return;
    }
    if (message.id !== undefined) {
      if (message.method === 'ping' || message.method === 'ui/resource-teardown') post({ id: message.id, result: {} });
      else post({ id: message.id, error: { code: -32601, message: 'Method not found' } });
      return;
    }
    var params = message.params || {};
    if (message.method === 'ui/notifications/host-context-changed') applyContext(params);
    else if (message.method === 'ui/notifications/tool-input') {
      var args = params.arguments;
      if (args && args.jobId === undefined && typeof args.limit === 'number' && Number.isInteger(args.limit) && args.limit >= 1 && args.limit <= 100) {
        listArgs = { limit: args.limit };
      }
    }
    else if (message.method === 'ui/notifications/tool-cancelled') say('The job list call was cancelled.');
    else if (message.method === 'ui/notifications/tool-result') {
      try {
        var result = payload(params);
        // Only a job list opens the page; a host may also echo the results of this page's own calls.
        if (Array.isArray(result)) showJobs(result);
      } catch (error) { fail(error); }
    }
  }

  // Where a job's details come from: the embedded export, or the host's read-only tool calls.
  function slice(text, offset) {
    var part = text.slice(offset, offset + PAGE);
    return Promise.resolve({ text: part, nextOffset: offset + part.length, total: text.length });
  }
  function parseStat(text) {
    return text.split('\n').flatMap(function (line) {
      var match = /^(\d+|-)\t(\d+|-)\t(.*?)(?:\t\(renamed from (.*)\))?$/.exec(line);
      return match ? [{ path: match[3], oldPath: match[4], binary: match[1] === '-', added: match[1], removed: match[2] }] : [];
    });
  }
  function readStat(jobId, offset, text) {
    return call('agent_read', { jobId: jobId, name: 'stat', offset: offset }).then(function (page) {
      text += page.text;
      if (page.nextOffset < page.total && page.nextOffset > offset && page.text && text.length < PAGE) {
        return readStat(jobId, page.nextOffset, text);
      }
      var truncated = page.nextOffset < page.total;
      if (truncated) {
        var cut = text.lastIndexOf('\n');
        text = cut === -1 ? '' : text.slice(0, cut);
      }
      return {
        files: parseStat(text),
        note: truncated ? 'The change list is cut at ' + text.length + ' of ' + page.total + ' characters.' : ''
      };
    });
  }
  var source = embedded ? {
    status: function () { return Promise.resolve(embedded.status); },
    stat: function () { return Promise.resolve({ files: embedded.files, note: embedded.note }); },
    file: function (jobId, file, offset) { return slice(file.text, offset); },
    final: function (jobId, offset) { return slice(embedded.final, offset); }
  } : {
    status: function (jobId) { return call('agent_status', { jobId: jobId }); },
    stat: function (jobId) { return readStat(jobId, 0, ''); },
    file: function (jobId, file, offset) { return call('agent_read', { jobId: jobId, name: 'patch', file: file.path, offset: offset }); },
    final: function (jobId, offset) { return call('agent_read', { jobId: jobId, name: 'final', offset: offset }); }
  };

  // Rendering.
  function when(job) {
    if (job.finishedAt) return 'ended ' + new Date(job.finishedAt).toLocaleString();
    if (typeof job.elapsedSec !== 'number') return '';
    var minutes = Math.floor(job.elapsedSec / 60);
    if (minutes < 1) return Math.floor(job.elapsedSec) + ' s so far';
    return (minutes < 60 ? minutes + ' min' : Math.floor(minutes / 60) + ' h ' + (minutes % 60) + ' min') + ' so far';
  }
  function renderJobs() {
    var byId = new Map(jobs.map(function (job) { return [job.jobId, job]; }));
    var placed = new Set();
    function item(job) {
      placed.add(job.jobId);
      var li = el('li');
      var button = el('button');
      button.type = 'button';
      button.dataset.job = job.jobId;
      button.append(
        el('span', 'name', job.label || job.jobId),
        el('span', 'meta', ['State: ' + job.state, job.connector, job.model || 'default model', when(job)].filter(Boolean).join(' \u00b7 '))
      );
      if (job.parentJobId && !byId.has(job.parentJobId)) button.append(el('span', 'meta', ' \u00b7 child of ' + job.parentJobId));
      button.disabled = !canCall;
      button.addEventListener('click', function () { openJob(job.jobId); });
      li.append(button);
      var children = jobs.filter(function (other) { return other.parentJobId === job.jobId && !placed.has(other.jobId); });
      if (children.length) {
        var nested = el('ul');
        nested.setAttribute('aria-label', 'Child jobs of ' + (job.label || job.jobId));
        children.forEach(function (child) { if (!placed.has(child.jobId)) nested.append(item(child)); });
        li.append(nested);
      }
      return li;
    }
    var roots = jobs.filter(function (job) { return !job.parentJobId || job.parentJobId === job.jobId || !byId.has(job.parentJobId); });
    var list = $('jobs');
    list.replaceChildren();
    // A parent cycle has no root, so whatever is left is listed at the top level.
    roots.concat(jobs).forEach(function (job) { if (!placed.has(job.jobId)) list.append(item(job)); });
    if (!jobs.length) list.append(el('li', 'note', 'No jobs.'));
  }
  function showJobs(list) {
    jobs = list;
    renderJobs();
    if (!current) say(jobs.length + (jobs.length === 1 ? ' job' : ' jobs') + ', updated ' + new Date().toLocaleTimeString());
  }
  function drawDiff(pre, text) {
    var inHunk = false;
    pre.replaceChildren();
    text.replace(/\n$/, '').split('\n').forEach(function (line) {
      var kind = '';
      if (line.indexOf('@@') === 0) { inHunk = true; kind = 'hunk'; }
      else if (inHunk && line[0] === '+') kind = 'add';
      else if (inHunk && line[0] === '-') kind = 'del';
      pre.append(el('div', kind, line));
    });
  }
  function drawText(pre, text) { pre.textContent = text; }
  /** Pages of one text into box, with a Show more button while there is more. */
  function pager(box, pre, read, draw, empty, cutNote) {
    var text = '';
    function next(offset) {
      var wait = el('p', 'note', 'Loading\u2026');
      box.append(wait);
      return read(offset).then(function (page) {
        wait.remove();
        text += page.text;
        if (!text) { box.append(el('p', 'note', cutNote || empty)); return; }
        if (!pre.isConnected) box.append(pre);
        draw(pre, text);
        if (page.nextOffset < page.total && page.text) {
          var more = el('button', 'more', 'Show more (' + page.nextOffset + ' of ' + page.total + ' characters)');
          more.type = 'button';
          more.addEventListener('click', function () { more.remove(); pre.focus(); next(page.nextOffset); });
          box.append(more);
        } else if (cutNote) box.append(el('p', 'note more', cutNote));
      }, function (error) { wait.textContent = 'Error: ' + (error && error.message ? error.message : 'the request failed'); });
    }
    return next(0);
  }
  function fileView(jobId, file) {
    var box = el('details');
    var summary = el('summary');
    summary.append(
      el('strong', '', file.path),
      el('span', 'meta', ' ' + (file.binary ? 'binary' : '+' + file.added + ' \u2212' + file.removed) + (file.oldPath ? ', renamed from ' + file.oldPath : ''))
    );
    box.append(summary);
    var loaded = false;
    box.addEventListener('toggle', function () {
      if (!box.open || loaded) return;
      loaded = true;
      var pre = el('pre', 'diff');
      pre.tabIndex = 0;
      pre.setAttribute('role', 'region');
      pre.setAttribute('aria-label', 'Patch of ' + file.path);
      pager(box, pre, function (offset) { return source.file(jobId, file, offset); }, drawDiff, 'No text in this patch.', file.cut ? 'Cut here; the rest is in patch.diff.' : '');
    });
    return box;
  }
  function renderStatus(job) {
    var title = job.label || job.jobId;
    $('title').textContent = title;
    document.title = title;
    var rows = [
      ['State', job.state],
      ['Reason', job.reason],
      ['Waiting for', [job.awaitingInput ? 'an answer' : '', job.pendingApproval ? 'an approval' : ''].filter(Boolean).join(' and ')],
      ['Connector', job.connector],
      ['Model', job.model || 'default'],
      ['Time', when(job)],
      ['Job', job.jobId],
      ['Parent', job.parentJobId]
    ];
    $('facts').replaceChildren();
    rows.forEach(function (row) {
      if (shown(row[1])) $('facts').append(el('dt', '', row[0]), el('dd', '', row[1]));
    });
  }
  function renderFiles(jobId, stat) {
    var added = 0;
    var removed = 0;
    stat.files.forEach(function (file) { added += Number(file.added) || 0; removed += Number(file.removed) || 0; });
    $('files').replaceChildren();
    $('files').append(el('p', 'note', stat.files.length
      ? stat.files.length + (stat.files.length === 1 ? ' file' : ' files') + ', +' + added + ' \u2212' + removed
      : 'No saved changes. A patch exists only after agent_collect.'));
    if (stat.note) $('files').append(el('p', 'note', stat.note));
    stat.files.forEach(function (file) { $('files').append(fileView(jobId, file)); });
  }
  function loadJob(jobId) {
    var mine = ++turn;
    var fresh = function (draw) { return function (value) { if (mine === turn) draw(value); }; };
    say('Loading\u2026');
    $('files').replaceChildren();
    $('final').replaceChildren();
    var pre = el('pre', 'final');
    pre.tabIndex = -1;
    var answer = el('div');
    $('final').append(answer);
    return Promise.all([
      source.status(jobId).then(fresh(renderStatus)),
      source.stat(jobId).then(fresh(function (stat) { renderFiles(jobId, stat); })),
      pager(answer, pre, function (offset) { return source.final(jobId, offset); }, drawText, 'No final text.', embedded && embedded.finalCut ? 'Cut here; the rest is in final.txt.' : '')
    ]).then(
      fresh(function () { say(embedded ? 'Exported ' + new Date(embedded.exportedAt).toLocaleString() : 'Updated ' + new Date().toLocaleTimeString()); }),
      fresh(fail)
    );
  }
  function openJob(jobId) {
    current = jobId;
    $('facts').replaceChildren();
    $('title').textContent = jobId;
    $('jobs').hidden = true;
    $('detail').hidden = false;
    $('back').hidden = !!embedded;
    if (!embedded) $('title').focus();
    return loadJob(jobId);
  }
  function back() {
    var jobId = current;
    turn++;
    current = null;
    $('title').textContent = 'Agent jobs';
    document.title = 'Agent jobs';
    $('detail').hidden = true;
    $('back').hidden = true;
    $('jobs').hidden = false;
    say('');
    var row = Array.from(document.querySelectorAll('[data-job]')).find(function (node) { return node.dataset.job === jobId; });
    (row || $('title')).focus();
  }
  function refresh() {
    var mine = ++refreshTurn;
    var wasJob = current;
    $('refresh').disabled = true;
    (wasJob ? loadJob(wasJob) : call('agent_list', listArgs).then(showJobs))
      .catch(function (error) { if (wasJob || !current) fail(error); })
      .then(function () { if (mine === refreshTurn) $('refresh').disabled = false; });
  }

  if (embedded) {
    openJob(embedded.status.jobId);
    return;
  }
  if (window.parent === window) {
    say('Open this viewer inside an MCP Apps host.');
    return;
  }
  $('refresh').addEventListener('click', refresh);
  $('back').addEventListener('click', back);
  window.addEventListener('message', onMessage);
  request('ui/initialize', {
    appInfo: { name: 'agents-viewer', version: '1.0.0' },
    appCapabilities: { availableDisplayModes: ['inline', 'fullscreen'] },
    protocolVersion: '2026-01-26'
  }).then(function (result) {
    applyContext(result.hostContext);
    canCall = !!(result.hostCapabilities && result.hostCapabilities.serverTools);
    if (canCall && jobs.length) renderJobs();
    $('refresh').hidden = !canCall;
    $('nocalls').hidden = canCall;
    post({ method: 'ui/notifications/initialized', params: {} });
    var last = 0;
    new ResizeObserver(function () {
      var height = Math.ceil(document.documentElement.getBoundingClientRect().height);
      if (height === last) return;
      last = height;
      post({ method: 'ui/notifications/size-changed', params: { height: height } });
    }).observe(document.documentElement);
  }).catch(fail);
})();
`;

/** JSON that cannot end or comment out the script element it sits in, whatever the job text holds. */
const embed = (data: unknown) =>
  JSON.stringify(data).replace(
    /[<>&\u2028\u2029]/g,
    ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`
  );

const page = (data: unknown, head = '') => `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
${head}<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Agent jobs</title>
<style>${STYLE}</style>
</head>
<body>
<header>
<button type="button" id="back" hidden>Back to jobs</button>
<h1 id="title" tabindex="-1">Agent jobs</h1>
<button type="button" id="refresh" hidden>Refresh</button>
</header>
<p id="status" class="note" role="status">Waiting for the job list.</p>
<p id="nocalls" class="note" hidden>This host does not let the page call tools, so job details and refresh are unavailable.</p>
<main>
<ul id="jobs" aria-label="Jobs"></ul>
<div id="detail" hidden>
<dl id="facts"></dl>
<h2>Final text</h2>
<div id="final"></div>
<h2>Changes</h2>
<div id="files"></div>
</div>
</main>
<script type="application/json" id="data">${embed(data)}</script>
<script>${SCRIPT}</script>
</body>
</html>
`;

/** The MCP App page; it carries no data. */
export const VIEWER_HTML = page(null);

/** Characters of patch text, final text and number of files one export embeds. */
export const EXPORT_PATCH_CAP = 1_000_000;
export const EXPORT_FINAL_CAP = 100_000;
export const EXPORT_FILES_CAP = 2000;

// A standalone file has no host to set a policy: only the page's own script and style may run, and nothing loads.
const hash = (text: string) => `'sha256-${createHash('sha256').update(text).digest('base64')}'`;
const EXPORT_CSP = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${hash(
  SCRIPT
)}; style-src ${hash(STYLE)}; base-uri 'none'; form-action 'none'">\n`;

/** Writes `patch.html` beside a job's saved patch: the viewer with its status, patch and final text. */
export function exportPatchHtml(store: JobStore, jobId: string) {
  const job = store.get(jobId);
  const patchPath = store.path(jobId, 'patch');
  if (statSync(patchPath).size > PATCH_PARSE_LIMIT)
    throw new JobViewError('The saved patch is too large to view');
  const sections = splitPatch(readFileSync(patchPath, 'utf8'));
  const finalPage = readFilePage(store.path(jobId, 'final'), 0, EXPORT_FINAL_CAP);
  let room = EXPORT_PATCH_CAP;
  let cutFiles = 0;
  const files = sections.slice(0, EXPORT_FILES_CAP).map(section => {
    const full = sectionText(section);
    const text = full.slice(0, room);
    const cut = text.length < full.length;
    room -= text.length;
    if (cut) cutFiles++;
    const { path, oldPath, added, removed, binary } = section;
    return { path, oldPath, added, removed, binary, text, ...(cut ? { cut } : {}) };
  });
  const omitted = sections.length - files.length;
  const notes = [
    cutFiles &&
      `Cut at ${EXPORT_PATCH_CAP} characters of patch text: ${cutFiles} file(s) are incomplete.`,
    omitted && `${omitted} more file(s) are not listed.`,
  ].filter(Boolean);
  const finalCut = finalPage.total === undefined || finalPage.total > EXPORT_FINAL_CAP;
  const exportedAt = Date.now();
  const status = jobStatusView(job);
  const elapsedSec =
    status.finishedAt === undefined
      ? Math.max(0, (exportedAt - (status.startedAt ?? status.createdAt)) / 1000)
      : undefined;
  const path = join(dirname(patchPath), 'patch.html');
  atomicWrite(
    path,
    page(
      {
        status: {
          ...status,
          ...(job.parentJobId ? { parentJobId: job.parentJobId } : {}),
          ...(elapsedSec !== undefined ? { elapsedSec } : {}),
        },
        files,
        note: notes.length ? `${notes.join(' ')} The full patch is patch.diff.` : '',
        final: finalPage.text,
        finalCut,
        exportedAt,
      },
      EXPORT_CSP
    )
  );
  return { htmlPath: path, ...(notes.length || finalCut ? { htmlTruncated: true } : {}) };
}
