/* SkillForge frontend — vanilla JS, no dependencies */
'use strict';

/* ------------------------------------------------------------------ helpers */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const escHtml = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const esc = (s) => escHtml(s).replace(/"/g, '&quot;');
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const PALETTE = ['#6ea8fe', '#a78bfa', '#5eead4', '#fbbf24', '#fb7185', '#34d399', '#f472b6', '#60a5fa', '#c084fc', '#fb923c', '#38bdf8', '#a3e635'];

const state = {
  title: 'SkillForge',
  skillsDir: '',
  skills: [],
  categories: [],
  graph: { nodes: [], edges: [] },
  view: null,
  showMentions: true,
  current: null,
  selectedId: null,
  file: 'SKILL.md',
  content: '',
  original: '',
  dirty: false,
  justSaved: false,
  saving: false,
  pos: new Map(),
  layout: { w: 0, h: 0 },
  graphDirty: true,
  dragging: null,
  groupDrag: null,
  viewNodes: [],
  viewEdges: [],
  nodeMap: new Map(),
  refs: { out: [], incoming: [], rangesByLine: new Map() },
  refsOpen: true,
  activeRef: null,
  groupColors: new Map(),
  treeCollapsed: new Set(),
  layoutGroups: [],
  ww: 0,
  wh: 0,
  userCam: false,
  viewT: { s: 1, tx: 0, ty: 0 },
  panning: null,
};

async function api(url, opts = {}) {
  const init = { method: opts.method || 'GET', headers: {} };
  if (opts.body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(opts.body);
  }
  let res;
  try {
    res = await fetch(url, init);
  } catch (err) {
    throw new Error('Cannot reach the server.');
  }
  let data = null;
  try {
    data = await res.json();
  } catch (err) {
    /* non-JSON response */
  }
  if (!res.ok) throw new Error((data && data.error) || `Request failed (${res.status})`);
  return data;
}

let toastTimer = null;
function toast(msg, kind = 'ok') {
  const el = $('#toast');
  el.textContent = msg;
  el.className = 'show ' + kind;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.className = '';
  }, 2800);
}

function computeGroupColors() {
  const map = new Map();
  const folders = Array.from(new Set(state.skills.map((s) => s.folder || '')));
  folders.sort((a, b) => (a === '' ? -1 : b === '' ? 1 : a.localeCompare(b)));
  folders.forEach((f, i) => map.set(f, PALETTE[i % PALETTE.length]));
  state.groupColors = map;
}

function folderColor(folder) {
  const key = folder || '';
  if (!state.groupColors.has(key)) return PALETTE[0];
  return state.groupColors.get(key);
}

function hexA(hex, alpha) {
  const h = hex.replace('#', '');
  const r = parseInt(h.slice(0, 2), 16), g = parseInt(h.slice(2, 4), 16), b = parseInt(h.slice(4, 6), 16);
  return `rgba(${r},${g},${b},${alpha})`;
}

/* ------------------------------------------------------------------ data */
async function refreshData(resetLayout = false) {
  const data = await api('/api/skills');
  state.title = data.title || state.title;
  state.skillsDir = data.skills_dir || '';
  state.skills = data.skills || [];
  state.categories = data.categories || [];
  state.graph = data.graph || { nodes: [], edges: [] };
  computeGroupColors();
  if (resetLayout) state.pos.clear();
  state.graphDirty = true;
  if (state.current) {
    const fresh = state.skills.find((s) => s.id === state.current.id);
    if (fresh) state.current = fresh;
  }
  renderChrome();
  renderSidebar();
  if (state.current) {
    rebuildRefs();
    renderHighlight();
    renderRefsPanel();
  }
  if (state.view === 'graph') renderGraph(false);
}

function renderChrome() {
  $('#brand-title').textContent = state.title || 'SkillForge';
  document.title = state.title || 'SkillForge';
  $('#foot-count').textContent = `${state.skills.length} skill${state.skills.length === 1 ? '' : 's'}`;
  $('#foot-path').textContent = state.skillsDir;
  $('#foot-path').title = state.skillsDir;
  if (state.skills.length) {
    const ns = state.skills.length, nl = state.graph.edges.length;
    $('#head-stats').textContent = `${ns} skill${ns === 1 ? '' : 's'} · ${nl} link${nl === 1 ? '' : 's'}`;
  } else {
    $('#head-stats').textContent = '';
  }
}

/* ------------------------------------------------------------------ sidebar */
function baseFolderName() {
  return (state.skillsDir || '').split('/').filter(Boolean).pop() || 'skills';
}

function buildSkillTree(skills) {
  const root = { name: baseFolderName(), path: '', children: new Map(), skills: [], count: 0 };
  for (const s of skills) {
    const parts = (s.folder || '').split('/').filter(Boolean);
    let node = root;
    let path = '';
    for (const part of parts) {
      path = path ? path + '/' + part : part;
      if (!node.children.has(part)) {
        node.children.set(part, { name: part, path, children: new Map(), skills: [], count: 0 });
      }
      node = node.children.get(part);
    }
    node.skills.push(s);
  }
  return root;
}

function treeCount(node) {
  let c = node.skills.length;
  for (const child of node.children.values()) c += treeCount(child);
  node.count = c;
  return c;
}

function renderTree(node, depth, searching) {
  const collapsed = !searching && state.treeCollapsed.has(node.path);
  const mapColor = state.groupColors.get(node.path);
  const color = mapColor || (node.path === '' ? PALETTE[0] : '#5f6b82');
  const dragAttrs = node.path ? `draggable="true" data-drag-folder="${esc(node.path)}"` : '';
  const title = node.path ? `${node.path} — drag onto another folder to move it` : `${baseFolderName()} — drop a folder here to move it to the root`;
  let html = `<button class="tree-folder" type="button" data-folder="${esc(node.path)}" ${dragAttrs} style="padding-left:${8 + depth * 13}px" title="${esc(title)}">
    <span class="tree-caret">${collapsed ? '\u25b8' : '\u25be'}</span>
    <span class="cat-dot" style="background:${color}"></span>
    <span class="tf-name">${esc(node.path ? node.name : baseFolderName())}</span>
    <span class="tf-count">${node.count}</span>
  </button>`;
  if (collapsed) return html;
  const folders = Array.from(node.children.values()).sort((a, b) => a.name.localeCompare(b.name));
  for (const child of folders) html += renderTree(child, depth + 1, searching);
  const leaves = node.skills.slice().sort((a, b) => a.name.localeCompare(b.name));
  for (const s of leaves) {
    const active = state.current && state.current.id === s.id ? ' active' : '';
    html += `<button class="skill-item${active}" data-id="${esc(s.id)}" title="${esc(s.description || s.name)}" style="padding-left:${8 + depth * 13 + 20}px">
      <span class="cat-dot" style="background:${folderColor(s.folder || '')}"></span>
      <span class="si-text"><span class="si-name">${esc(s.name)}</span>${s.description ? `<span class="si-desc">${esc(s.description)}</span>` : ''}</span>
    </button>`;
  }
  return html;
}

function renderSidebar() {
  const q = ($('#search').value || '').trim().toLowerCase();
  const list = state.skills.filter((s) => {
    if (!q) return true;
    return `${s.name} ${s.slug} ${s.description} ${s.category} ${(s.tags || []).join(' ')}`.toLowerCase().includes(q);
  });
  let html = '';
  if (!state.skills.length) {
    html = `<div class="side-empty">No skills found in<br><code>${esc(state.skillsDir)}</code></div>`;
  } else if (!list.length) {
    html = `<div class="side-empty">No skills match “${esc(q)}”.</div>`;
  } else {
    const root = buildSkillTree(list);
    treeCount(root);
    html = renderTree(root, 0, !!q);
  }
  $('#skill-list').innerHTML = html;
}

/* ------------------------------------------------------------------ views / tabs */
function setView(v) {
  state.view = v;
  $$('.tab').forEach((t) => t.classList.toggle('active', t.dataset.view === v));
  const split = v === 'editor';
  $('#main').classList.toggle('split', split);
  $('#view-editor').classList.toggle('hidden', !split);
  if (v === 'graph' && location.hash.startsWith('#skill=')) {
    history.replaceState(null, '', location.pathname);
  }
  const has = !!state.current;
  $('#editor-pane').classList.toggle('hidden', !has);
  $('#editor-empty').classList.toggle('hidden', has);
  // the flowchart stays visible on the right while the editor is open
  requestAnimationFrame(() => {
    renderGraph(false);
    if (split && has) {
      highlightSelected();
      ensureNodeVisible(state.current.id);
      syncScroll();
    }
  });
}

/* ------------------------------------------------------------------ syntax highlighting */
function highlightYamlValue(raw) {
  const m = raw.match(/^(\s*)(.*)$/);
  const lead = m[1], s = m[2];
  if (/^#/.test(s)) return escHtml(lead) + `<span class="t-com">${escHtml(s)}</span>`;
  if (/^".*"$/.test(s) || /^'.*'$/.test(s)) return escHtml(lead) + `<span class="t-str">${escHtml(s)}</span>`;
  if (/^\[.*\]$/.test(s)) {
    const inner = s.slice(1, -1);
    const parts = inner
      .split(',')
      .map((p) => `<span class="t-str">${escHtml(p)}</span>`)
      .join('<span class="t-punc">,</span>');
    return escHtml(lead) + '<span class="t-punc">[</span>' + parts + '<span class="t-punc">]</span>';
  }
  if (/^-?\d+(\.\d+)?$/.test(s)) return escHtml(lead) + `<span class="t-num">${escHtml(s)}</span>`;
  if (/^(true|false|null|~)$/i.test(s)) return escHtml(lead) + `<span class="t-num">${escHtml(s)}</span>`;
  return escHtml(raw);
}

function highlightFrontmatterLine(line) {
  if (/^\s*#/.test(line)) return `<span class="t-com">${escHtml(line)}</span>`;
  const kv = line.match(/^(\s*)(-\s+)?([A-Za-z0-9_.$-]+)(\s*:\s*)(.*)$/);
  if (kv) {
    return (
      escHtml(kv[1]) +
      (kv[2] ? `<span class="t-punc">${escHtml(kv[2])}</span>` : '') +
      `<span class="t-key">${escHtml(kv[3])}</span>` +
      `<span class="t-punc">${escHtml(kv[4])}</span>` +
      highlightYamlValue(kv[5])
    );
  }
  const li = line.match(/^(\s*)(-\s+)(.*)$/);
  if (li) {
    return escHtml(li[1]) + `<span class="t-punc">${escHtml(li[2])}</span>` + highlightYamlValue(li[3]);
  }
  return highlightYamlValue(line);
}

const INLINE_RE = /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(\[[^\]\n]+\]\([^)\n]+\))/g;
function highlightInline(text) {
  let out = '';
  let last = 0;
  let m;
  INLINE_RE.lastIndex = 0;
  while ((m = INLINE_RE.exec(text))) {
    out += escHtml(text.slice(last, m.index));
    const tok = m[0];
    if (tok[0] === '`') {
      out += `<span class="t-code">${escHtml(tok)}</span>`;
    } else if (tok.startsWith('**')) {
      out += `<span class="t-bold">${escHtml(tok)}</span>`;
    } else {
      const mm = tok.match(/^(\[)([^\]]+)(\])(\([^)]+\))$/);
      if (mm) {
        out += `<span class="t-punc">[</span><span class="t-link">${escHtml(mm[2])}</span><span class="t-url">${escHtml(mm[3] + mm[4])}</span>`;
      } else {
        out += escHtml(tok);
      }
    }
    last = m.index + tok.length;
  }
  out += escHtml(text.slice(last));
  return out;
}

function fenceLang(name) {
  const n = String(name || '').toLowerCase();
  if (['bash', 'sh', 'shell', 'zsh', 'console'].includes(n)) return 'sh';
  if (['py', 'python', 'python3'].includes(n)) return 'py';
  if (['js', 'javascript', 'ts', 'typescript', 'json'].includes(n)) return 'js';
  return '';
}

function escRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function shiftRefs(refs, delta) {
  if (!refs || !refs.length) return null;
  return refs
    .map((r) => ({ ...r, start: r.start - delta, end: r.end - delta }))
    .filter((r) => r.start >= 0 && r.end > r.start);
}

// Splits a line into normal / referenced segments so linked skill names get marked.
function refSegments(line, refs, renderFn) {
  if (!refs || !refs.length) return renderFn(line);
  let out = '';
  let last = 0;
  for (const r of refs) {
    if (r.start < last || r.start >= line.length) continue;
    const end = Math.min(r.end, line.length);
    out += renderFn(line.slice(last, r.start));
    const tip = (r.kind === 'declared' ? 'linked to ' : 'calls ') + r.targetName;
    out += `<span class="ref-hit ${r.kind}" title="${esc(tip)}">${renderFn(line.slice(r.start, end))}</span>`;
    last = end;
  }
  return out + renderFn(line.slice(last));
}

function highlightMarkdown(src, refs) {
  const ranges = refs || new Map();
  const lines = src.split('\n');
  const out = [];
  let inFm = false;
  let fence = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineRefs = ranges.get(i + 1);
    if (i === 0 && line.trim() === '---') {
      inFm = true;
      out.push(`<span class="t-fm">${escHtml(line)}</span>`);
      continue;
    }
    if (inFm) {
      if (line.trim() === '---' || line.trim() === '...') {
        inFm = false;
        out.push(`<span class="t-fm">${escHtml(line)}</span>`);
      } else {
        out.push(refSegments(line, lineRefs, highlightFrontmatterLine));
      }
      continue;
    }
    const fenceLine = line.match(/^\s*(`{3,}|~{3,})\s*([\w+-]*)/);
    if (fence !== null) {
      if (fence.closeRe.test(line)) {
        fence = null;
        out.push(`<span class="t-fence">${escHtml(line)}</span>`);
      } else if (fence.lang) {
        out.push(refSegments(line, lineRefs, (seg) => highlightCodeText(seg, fence.lang)));
      } else {
        out.push(refSegments(line, lineRefs, escHtml));
      }
      continue;
    }
    if (fenceLine) {
      const marker = fenceLine[1];
      fence = {
        marker,
        lang: fenceLang(fenceLine[2]),
        closeRe: new RegExp('^\\s*' + escRe(marker[0]) + '{' + marker.length + ',}\\s*$'),
      };
      out.push(`<span class="t-fence">${escHtml(line)}</span>`);
      continue;
    }
    if (/^#{1,6}\s/.test(line)) {
      out.push(`<span class="t-h">${refSegments(line, lineRefs, highlightInline)}</span>`);
      continue;
    }
    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) {
      out.push(`<span class="t-hr">${escHtml(line)}</span>`);
      continue;
    }
    const bq = line.match(/^(\s*>+\s?)(.*)$/);
    if (bq) {
      out.push(
        `<span class="t-punc">${escHtml(bq[1])}</span><span class="t-quote">` +
          refSegments(bq[2], shiftRefs(lineRefs, bq[1].length), highlightInline) +
          '</span>'
      );
      continue;
    }
    const li = line.match(/^(\s*)([-*+]|\d+\.)(\s+)(.*)$/);
    if (li) {
      const prefixLen = li[1].length + li[2].length + li[3].length;
      out.push(
        escHtml(li[1]) +
          `<span class="t-punc">${escHtml(li[2])}</span>` +
          escHtml(li[3]) +
          refSegments(li[4], shiftRefs(lineRefs, prefixLen), highlightInline)
      );
      continue;
    }
    out.push(refSegments(line, lineRefs, highlightInline));
  }
  return out.join('\n');
}

/* ------------------------------------------------------------------ markdown table alignment */
function splitTableRow(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const cells = [];
  let cur = '';
  let inCode = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\' && i + 1 < s.length) {
      cur += ch + s[i + 1];
      i++;
      continue;
    }
    if (ch === '`') {
      inCode = !inCode;
      cur += ch;
      continue;
    }
    if (ch === '|' && !inCode) {
      cells.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

function isTableSeparator(line) {
  const t = line.trim();
  if (!t.includes('-') || !t.includes('|')) return false;
  const cells = splitTableRow(t);
  if (cells.length < 2) return false;
  return cells.every((c) => /^:?-{1,}:?$/.test(c.replace(/\s+/g, '')));
}

function formatTableBlock(blockLines) {
  const rows = blockLines.map(splitTableRow);
  const align = rows[1].map((c) => {
    c = c.replace(/\s+/g, '');
    const left = c.startsWith(':');
    const right = c.endsWith(':');
    return left && right ? 'center' : right ? 'right' : left ? 'left' : 'none';
  });
  const ncol = Math.max(...rows.map((r) => r.length));
  for (const r of rows) while (r.length < ncol) r.push('');
  while (align.length < ncol) align.push('none');
  const widths = new Array(ncol).fill(3);
  for (const r of rows) {
    for (let c = 0; c < ncol; c++) {
      widths[c] = Math.max(widths[c], [...String(r[c] || '')].length);
    }
  }
  const padCell = (cell, width, a) => {
    const len = [...cell].length;
    const diff = width - len;
    if (diff <= 0) return cell;
    if (a === 'right') return ' '.repeat(diff) + cell;
    if (a === 'center') {
      const l = Math.floor(diff / 2);
      return ' '.repeat(l) + cell + ' '.repeat(diff - l);
    }
    return cell + ' '.repeat(diff);
  };
  const sepCell = (w, a) => {
    if (a === 'center') return ':' + '-'.repeat(Math.max(1, w - 2)) + ':';
    if (a === 'left') return ':' + '-'.repeat(Math.max(1, w - 1));
    if (a === 'right') return '-'.repeat(Math.max(1, w - 1)) + ':';
    return '-'.repeat(w);
  };
  const out = [];
  out.push('| ' + rows[0].map((cell, c) => padCell(String(cell), widths[c], align[c] === 'none' ? 'left' : align[c])).join(' | ') + ' |');
  out.push('| ' + align.map((a, c) => sepCell(widths[c], a)).join(' | ') + ' |');
  for (let r = 2; r < rows.length; r++) {
    out.push('| ' + rows[r].map((cell, c) => padCell(String(cell), widths[c], align[c] === 'none' ? 'left' : align[c])).join(' | ') + ' |');
  }
  return out;
}

// Aligns every GitHub-style markdown table outside of code fences.
function formatMarkdownTables(src) {
  const lines = String(src).split('\n');
  const out = [];
  let fence = null;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fence !== null) {
      out.push(line);
      const closeRe = new RegExp('^\\s*' + escRe(fence[0]) + '{' + fence.length + ',}\\s*$');
      if (closeRe.test(line)) fence = null;
      i++;
      continue;
    }
    if (fenceMatch) {
      fence = fenceMatch[1];
      out.push(line);
      i++;
      continue;
    }
    if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      let j = i + 2;
      while (j < lines.length) {
        const l = lines[j];
        if (!l.trim() || !l.includes('|')) break;
        if (/^\s*(`{3,}|~{3,})/.test(l)) break;
        j++;
      }
      const block = lines.slice(i, j);
      out.push(...formatTableBlock(block));
      i = j;
      continue;
    }
    out.push(line);
    i++;
  }
  return out.join('\n');
}

const CODE_KW = {
  py: /\b(def|class|import|from|as|return|if|elif|else|for|while|in|not|and|or|try|except|finally|with|pass|raise|lambda|yield|None|True|False|async|await|break|continue|global|nonlocal|is|del|assert)\b/,
  sh: /\b(if|then|else|elif|fi|for|while|do|done|case|esac|function|in|return|local|export|echo|exit|set|read|source|sudo|cd|mkdir|rm|cp|mv|grep|sed|awk|curl)\b/,
  js: /\b(function|const|let|var|return|if|else|for|while|of|in|new|class|extends|import|export|from|async|await|try|catch|finally|throw|typeof|instanceof|null|undefined|true|false|this)\b/,
};
function langOf(file) {
  const ext = String(file || '').split('.').pop().toLowerCase();
  if (ext === 'py') return 'py';
  if (['sh', 'bash', 'zsh'].includes(ext)) return 'sh';
  if (['js', 'mjs', 'cjs', 'ts', 'jsx', 'tsx'].includes(ext)) return 'js';
  return '';
}

const CODE_RE_CACHE = new Map();
function codeRegex(lang) {
  let re = CODE_RE_CACHE.get(lang);
  if (re) {
    re.lastIndex = 0;
    return re;
  }
  const kwSrc = (CODE_KW[lang] || CODE_KW.js).source;
  re = new RegExp(
    '(#[^\\n]*|//[^\\n]*)' +
      '|("(?:\\\\[\\s\\S]|[^"\\\\\\n])*"|\'(?:\\\\[\\s\\S]|[^\'\\\\\\n])*\'|`(?:\\\\[\\s\\S]|[^`\\\\])*`)' +
      '|(\\b\\d+(?:\\.\\d+)?\\b)' +
      '|' +
      kwSrc,
    'g'
  );
  CODE_RE_CACHE.set(lang, re);
  return re;
}

function highlightCodeText(src, lang) {
  return escHtml(src).replace(codeRegex(lang), (m, com, str, num, kw) => {
    if (com) return `<span class="t-com">${com}</span>`;
    if (str) return `<span class="t-str">${str}</span>`;
    if (num) return `<span class="t-num">${num}</span>`;
    if (kw) return `<span class="t-kw">${kw}</span>`;
    return m;
  });
}

function highlightCode(src) {
  return highlightCodeText(src, langOf(state.file));
}

function renderHighlight() {
  const ta = $('#editor');
  const text = ta.value;
  const isMd = /\.(md|markdown)$/i.test(state.file);
  const ranges = state.refs && state.refs.rangesByLine ? state.refs.rangesByLine : new Map();
  const html = isMd ? highlightMarkdown(text, ranges) : highlightCode(text);
  $('#hl-code').innerHTML = html + '\n';
}

/* ------------------------------------------------------------------ linked-skill call sites */
function buildRefData(id, text) {
  const nodeById = new Map(state.graph.nodes.map((n) => [n.id, n]));
  const skillById = new Map(state.skills.map((s) => [s.id, s]));
  const outTargets = new Map();
  for (const e of state.graph.edges) {
    if (e.source !== id) continue;
    const node = nodeById.get(e.target);
    const name = node ? node.name : e.target.replace(/^ghost:/, '');
    let o = outTargets.get(e.target);
    if (!o) {
      o = { id: e.target, name, kind: e.kind, missing: node ? !!node.missing : true, occurrences: [] };
      outTargets.set(e.target, o);
    }
    if (e.kind === 'declared') o.kind = 'declared';
  }

  // live scan of the buffer, so line/column markers follow unsaved edits
  if (outTargets.size) {
    const names = [];
    for (const o of outTargets.values()) {
      names.push([o.name.toLowerCase(), o]);
      if (!o.missing) {
        const sk = skillById.get(o.id);
        if (sk && sk.slug && sk.slug.toLowerCase() !== o.name.toLowerCase()) {
          names.push([sk.slug.toLowerCase(), o]);
        }
      }
    }
    const lookup = new Map();
    for (const [nm, o] of names.sort((a, b) => b[0].length - a[0].length)) {
      if (!lookup.has(nm)) lookup.set(nm, o);
    }
    const re = new RegExp(
      '(?<![A-Za-z0-9_-])(' + Array.from(lookup.keys()).map(escRe).join('|') + ')(?![A-Za-z0-9_-])',
      'gi'
    );
    const starts = [0];
    for (let i = 0; i < text.length; i++) {
      if (text[i] === '\n') starts.push(i + 1);
    }
    const seen = new Map();
    let m;
    while ((m = re.exec(text))) {
      const o = lookup.get(m[0].toLowerCase());
      if (!o) continue;
      let lo = 0, hi = starts.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (starts[mid] <= m.index) lo = mid;
        else hi = mid - 1;
      }
      const lineStart = starts[lo];
      const lineEnd = lo + 1 < starts.length ? starts[lo + 1] - 1 : text.length;
      const col = m.index - lineStart;
      const end = col + m[0].length;
      let seenFor = seen.get(o);
      if (!seenFor) {
        seenFor = new Set();
        seen.set(o, seenFor);
      }
      const key = `${lo + 1}:${col}:${end}`;
      if (seenFor.has(key)) continue;
      seenFor.add(key);
      o.occurrences.push({
        line: lo + 1,
        col,
        end,
        text: text.slice(lineStart, lineEnd).trim().slice(0, 200),
      });
    }
    for (const o of outTargets.values()) o.occurrences.sort((a, b) => a.line - b.line || a.col - b.col);
  }

  // who references this skill (occurrences scanned server-side in their SKILL.md)
  const incomingMap = new Map();
  const seenIncoming = new Map();
  for (const e of state.graph.edges) {
    if (e.target !== id) continue;
    const node = nodeById.get(e.source);
    if (!node) continue;
    let inc = incomingMap.get(e.source);
    if (!inc) {
      inc = { id: e.source, name: node.name, kind: e.kind, occurrences: [] };
      incomingMap.set(e.source, inc);
    }
    if (e.kind === 'declared') inc.kind = 'declared';
    let seenFor = seenIncoming.get(inc);
    if (!seenFor) {
      seenFor = new Set();
      seenIncoming.set(inc, seenFor);
    }
    for (const occ of e.occurrences || []) {
      const key = `${occ.line}:${occ.col}:${occ.end}`;
      if (seenFor.has(key)) continue;
      seenFor.add(key);
      inc.occurrences.push({ line: occ.line, col: occ.col, end: occ.end, text: occ.text || '' });
    }
  }
  const incoming = Array.from(incomingMap.values());
  for (const inc of incoming) inc.occurrences.sort((a, b) => a.line - b.line || a.col - b.col);
  incoming.sort((a, b) => a.name.localeCompare(b.name));

  const rangesByLine = new Map();
  for (const o of outTargets.values()) {
    for (const occ of o.occurrences) {
      if (!rangesByLine.has(occ.line)) rangesByLine.set(occ.line, []);
      rangesByLine.get(occ.line).push({
        start: occ.col, end: occ.end, targetId: o.id, targetName: o.name, kind: o.kind,
      });
    }
  }
  for (const [ln, arr] of rangesByLine) {
    arr.sort((a, b) => a.start - b.start);
    const kept = [];
    let lastEnd = -1;
    for (const r of arr) {
      if (r.start < lastEnd) continue;
      kept.push(r);
      lastEnd = r.end;
    }
    rangesByLine.set(ln, kept);
  }
  const out = Array.from(outTargets.values()).sort((a, b) => a.name.localeCompare(b.name));
  return { out, incoming, rangesByLine };
}

function rebuildRefs() {
  if (!state.current || state.file !== 'SKILL.md') {
    state.refs = { out: [], incoming: [], rangesByLine: new Map() };
    return;
  }
  state.refs = buildRefData(state.current.id, state.content);
}

function refRowHtml(o, dir) {
  const kindTxt = o.kind === 'declared' ? 'linked' : 'mentioned';
  let lines = '';
  for (const occ of o.occurrences || []) {
    const attrs = dir === 'in'
      ? `data-in="${esc(o.id)}" data-line="${occ.line}" data-col="${occ.col}" data-end="${occ.end}"`
      : `data-line="${occ.line}" data-col="${occ.col}" data-end="${occ.end}"`;
    const act = state.activeRef && state.activeRef.line === occ.line && state.activeRef.col === occ.col && dir === 'out' ? ' active' : '';
    lines += `<button class="ref-line${act}" type="button" ${attrs} title="L${occ.line}: ${esc(occ.text || '')}">L${occ.line}</button>`;
  }
  if (!lines) lines = '<span class="ref-none">declared in frontmatter</span>';
  return `<div class="ref-row">
    <span class="ref-dir">${dir === 'out' ? '→' : '←'}</span>
    <button class="ref-name${o.missing ? ' missing' : ''}" type="button" data-open="${esc(o.id)}" title="Open ${esc(o.name)}">${esc(o.name)}</button>
    <span class="ref-kind ${o.kind}">${kindTxt}</span>
    <span class="ref-lines">${lines}</span>
  </div>`;
}

function renderRefsPanel() {
  const panel = $('#refs-panel');
  if (!panel) return;
  const refs = state.refs || { out: [], incoming: [] };
  const show = state.current && state.file === 'SKILL.md' && (refs.out.length || refs.incoming.length);
  panel.classList.toggle('hidden', !show);
  if (!show) return;
  let total = 0;
  for (const o of refs.out) total += Math.max(1, o.occurrences.length);
  for (const o of refs.incoming) total += Math.max(1, o.occurrences.length);
  $('#refs-count').textContent = String(total);
  $('#refs-caret').textContent = state.refsOpen ? '▾' : '▸';
  $('#refs-body').classList.toggle('hidden', !state.refsOpen);
  let html = '';
  if (refs.out.length) {
    html += `<div class="refs-group"><div class="refs-label">calls</div>${refs.out.map((o) => refRowHtml(o, 'out')).join('')}</div>`;
  }
  if (refs.incoming.length) {
    html += `<div class="refs-group"><div class="refs-label">called from</div>${refs.incoming.map((o) => refRowHtml(o, 'in')).join('')}</div>`;
  }
  $('#refs-body').innerHTML = html;
}

function textareaOffsetY(ta, offset) {
  const cs = getComputedStyle(ta);
  const lh = parseFloat(cs.lineHeight) || 22;
  const padTop = parseFloat(cs.paddingTop) || 0;
  const before = ta.value.slice(0, offset);
  const lineIdx = (before.match(/\n/g) || []).length;
  return padTop + lineIdx * lh;
}

function jumpToRef(line, col, end) {
  const ta = $('#editor');
  if (!ta || !state.current) return;
  const lines = ta.value.split('\n');
  const target = Math.max(1, Math.min(line || 1, lines.length));
  let start = 0;
  for (let i = 0; i < target - 1; i++) start += lines[i].length + 1;
  const lineText = lines[target - 1] || '';
  const c0 = Math.max(0, Math.min(col == null ? 0 : col, lineText.length));
  const c1 = Math.max(c0, Math.min(end == null ? lineText.length : end, lineText.length));
  let s = start + c0, e = start + c1;
  if (e <= s) { s = start; e = start + lineText.length; }
  const y = textareaOffsetY(ta, s);
  ta.focus({ preventScroll: true });
  ta.setSelectionRange(s, e);
  const top = Math.max(0, y - ta.clientHeight * 0.34);
  ta.scrollTop = top;
  // bring the referenced column into view horizontally (editor does not soft-wrap)
  const cs = getComputedStyle(ta);
  const probe = document.createElement('span');
  probe.style.cssText = `position:absolute;visibility:hidden;white-space:pre;font-family:${cs.fontFamily};font-size:${cs.fontSize};font-weight:${cs.fontWeight};letter-spacing:${cs.letterSpacing};`;
  probe.textContent = lineText.slice(0, c0);
  document.body.appendChild(probe);
  const x = (parseFloat(cs.paddingLeft) || 0) + probe.getBoundingClientRect().width;
  probe.remove();
  const left = Math.max(0, x - ta.clientWidth * 0.3);
  if (x > ta.scrollLeft + ta.clientWidth - 24 || x < ta.scrollLeft) ta.scrollLeft = left;
  requestAnimationFrame(() => {
    ta.scrollTop = top;
    syncScroll();
  });
  syncScroll();
  updatePos();
}

function syncScroll() {
  const ta = $('#editor'), hl = $('#hl');
  if (!ta || !hl) return;
  hl.scrollTop = ta.scrollTop;
  hl.scrollLeft = ta.scrollLeft;
}

/* ------------------------------------------------------------------ editor */
function renderEditorHead() {
  const sk = state.current;
  if (!sk) return;
  $('#sk-name').textContent = sk.name;
  const descEl = $('#sk-desc');
  descEl.textContent = sk.description || '';
  descEl.classList.toggle('hidden', !sk.description);
  let chips = `<span class="chip"><i style="background:${folderColor(sk.folder || '')}"></i>${esc(sk.category || 'uncategorised')}</span>`;
  if (sk.version) chips += `<span class="chip">v${esc(sk.version)}</span>`;
  chips += `<span class="chip mono" title="Skill folder">${esc(sk.id)}/</span>`;
  for (const t of (sk.tags || []).slice(0, 8)) chips += `<span class="chip tag">#${esc(t)}</span>`;
  $('#sk-chips').innerHTML = chips;
  $('#ef-file').textContent = `${sk.id}/${state.file}`;
}

function renderFileTabs() {
  const sk = state.current;
  if (!sk) return;
  const files = ['SKILL.md'].concat((sk.files || []).map((f) => f.path));
  $('#file-tabs').innerHTML = files
    .map(
      (f) =>
        `<button class="file-tab${f === state.file ? ' active' : ''}" data-file="${esc(f)}" title="${esc(f)}">${esc(f)}</button>`
    )
    .join('');
  const active = $('#file-tabs .file-tab.active');
  if (active && active.scrollIntoView) active.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function updatePos() {
  const ta = $('#editor');
  if (!ta) return;
  const pos = ta.selectionStart || 0;
  const upto = ta.value.slice(0, pos);
  const line = upto.split('\n').length;
  const col = pos - upto.lastIndexOf('\n');
  $('#ef-pos').textContent = `Ln ${line}, Col ${col}`;
}

function updateStatus() {
  const ta = $('#editor');
  const text = ta.value;
  const lines = text.split('\n').length;
  $('#ef-count').textContent = `${text.length.toLocaleString()} chars · ${lines} lines`;
  updatePos();
}

function updateDirtyUI() {
  const el = $('#ef-dirty');
  if (state.dirty) {
    el.className = 'ef-dirty dirty';
    el.textContent = 'Unsaved changes';
  } else if (state.justSaved) {
    el.className = 'ef-dirty saved';
    el.textContent = '✓ Saved';
  } else {
    el.className = 'ef-dirty';
    el.textContent = '';
  }
}

function loadEditorContent(skill, file, content) {
  const isMd = /\.(md|markdown)$/i.test(file);
  const shown = isMd ? formatMarkdownTables(content) : content;
  state.current = skill;
  state.file = file;
  state.content = shown;
  state.original = shown;
  state.dirty = false;
  state.justSaved = false;
  state.activeRef = null;
  const ta = $('#editor');
  ta.value = shown;
  ta.scrollTop = 0;
  try {
    ta.setSelectionRange(0, 0);
  } catch (_) {}
  rebuildRefs();
  renderHighlight();
  renderEditorHead();
  renderFileTabs();
  renderRefsPanel();
  updateStatus();
  updateDirtyUI();
  const pane = $('#editor-pane');
  pane.classList.remove('hidden');
  $('#editor-empty').classList.add('hidden');
  syncScroll();
}

async function openSkill(id, file = 'SKILL.md', opts = null) {
  if (state.current && state.dirty) {
    const ok = await confirmDialog({
      title: 'Discard unsaved changes?',
      message: `Your edits to “${state.current.name}” haven't been saved.`,
      confirm: 'Discard',
      danger: true,
    });
    if (!ok) return;
  }
  try {
    const data = await api(`/api/skill?id=${encodeURIComponent(id)}&file=${encodeURIComponent(file)}`);
    loadEditorContent(data.skill, data.file, data.content);
    state.selectedId = data.skill.id;
    setView('editor');
    history.replaceState(null, '', '#skill=' + encodeURIComponent(id));
    renderSidebar();
    const place = () => {
      syncScroll();
      const ta = $('#editor');
      if (ta) ta.focus({ preventScroll: true });
      if (opts && opts.line) jumpToRef(opts.line, opts.col, opts.end);
      updatePos();
    };
    place();
    requestAnimationFrame(place);
  } catch (err) {
    toast(err.message, 'err');
  }
}

async function openFile(file) {
  if (!state.current || file === state.file) return;
  if (state.dirty) {
    const ok = await confirmDialog({
      title: 'Discard unsaved changes?',
      message: `Your edits to ${state.file} haven't been saved.`,
      confirm: 'Discard',
      danger: true,
    });
    if (!ok) return;
  }
  try {
    const data = await api(`/api/skill?id=${encodeURIComponent(state.current.id)}&file=${encodeURIComponent(file)}`);
    loadEditorContent(data.skill, data.file, data.content);
  } catch (err) {
    toast(err.message, 'err');
  }
}

function onEditorInput() {
  const ta = $('#editor');
  state.content = ta.value;
  state.dirty = state.content !== state.original;
  if (state.dirty) state.justSaved = false;
  rebuildRefs();
  renderHighlight();
  renderRefsPanel();
  updateStatus();
  updateDirtyUI();
}

async function saveCurrent() {
  if (!state.current || state.saving) return;
  state.saving = true;
  const btn = $('#btn-save');
  btn.disabled = true;
  const label = btn.textContent;
  btn.textContent = 'Saving…';
  try {
    // align markdown tables before writing so the saved file is tidy too
    let toSave = state.content;
    if (/\.(md|markdown)$/i.test(state.file)) {
      const aligned = formatMarkdownTables(toSave);
      if (aligned !== toSave) {
        toSave = aligned;
        state.content = aligned;
        const ta = $('#editor');
        const s = ta.selectionStart, e = ta.selectionEnd;
        ta.value = aligned;
        try {
          ta.setSelectionRange(Math.min(s, aligned.length), Math.min(e, aligned.length));
        } catch (_) {}
        rebuildRefs();
        renderHighlight();
        renderRefsPanel();
      }
    }
    const res = await api(
      `/api/skill?id=${encodeURIComponent(state.current.id)}&file=${encodeURIComponent(state.file)}`,
      { method: 'PUT', body: { content: toSave } }
    );
    state.original = toSave;
    state.dirty = false;
    state.justSaved = true;
    if (res.skill) {
      state.current = res.skill;
      const i = state.skills.findIndex((s) => s.id === res.skill.id);
      if (i >= 0) state.skills[i] = res.skill;
    }
    renderEditorHead();
    renderFileTabs();
    updateStatus();
    updateDirtyUI();
    toast(res.warning || 'Saved', res.warning ? 'warn' : 'ok');
    refreshData();
  } catch (err) {
    toast(err.message, 'err');
  } finally {
    state.saving = false;
    btn.disabled = false;
    btn.textContent = label;
  }
}

/* ------------------------------------------------------------------ modals */
function mountModal(html, onKey) {
  const root = $('#modal-root');
  root.innerHTML = html;
  const cleanup = () => {
    root.innerHTML = '';
    document.removeEventListener('keydown', keyHandler);
  };
  const keyHandler = (e) => onKey(e, cleanup);
  document.addEventListener('keydown', keyHandler);
  return { root, cleanup };
}

function bindModalDismiss(root, cleanup) {
  root.querySelectorAll('[data-close]').forEach((el) => el.addEventListener('click', cleanup));
  const backdrop = root.querySelector('.modal-backdrop');
  if (backdrop) backdrop.addEventListener('mousedown', (e) => { if (e.target === backdrop) cleanup(); });
}

function confirmDialog({ title, message, confirm = 'Confirm', danger = false }) {
  return new Promise((resolve) => {
    const modal = mountModal(`<div class="modal-backdrop">
      <div class="modal small" role="alertdialog" aria-modal="true" aria-label="${esc(title)}">
        <div class="modal-head"><h2>${esc(title)}</h2></div>
        <p class="modal-msg">${esc(message)}</p>
        <div class="modal-foot">
          <button class="btn ghost" data-act="cancel">Cancel</button>
          <button class="btn ${danger ? 'danger' : 'primary'}" data-act="ok">${esc(confirm)}</button>
        </div>
      </div>
    </div>`, (e) => {
      if (e.key === 'Escape') done(false);
      else if (e.key === 'Enter') done(true);
    });
    const { root } = modal;
    const done = (val) => {
      modal.cleanup();
      resolve(val);
    };
    root.querySelector('[data-act="cancel"]').addEventListener('click', () => done(false));
    root.querySelector('[data-act="ok"]').addEventListener('click', () => done(true));
    root.querySelector('.modal-backdrop').addEventListener('mousedown', (e) => {
      if (e.target.classList.contains('modal-backdrop')) done(false);
    });
    setTimeout(() => {
      const ok = root.querySelector('[data-act="ok"]');
      if (ok) ok.focus();
    }, 20);
  });
}

function openFolderModal() {
  const { root, cleanup } = mountModal(`<div class="modal-backdrop">
    <div class="modal small" role="dialog" aria-modal="true" aria-label="Skills folder">
      <div class="modal-head"><h2>Skills folder</h2><button class="icon-btn" data-close="1" aria-label="Close">✕</button></div>
      <form id="folder-form" autocomplete="off">
        <label class="field"><span>Folder path</span><input id="ff-path" value="${esc(state.skillsDir)}" spellcheck="false" placeholder="/path/to/skills"></label>
        <div class="field-hint">Saved to config.json and applied immediately.</div>
        <div class="modal-foot">
          <button type="button" class="btn ghost" data-close="1">Cancel</button>
          <button type="submit" class="btn primary">Use this folder</button>
        </div>
      </form>
    </div>
  </div>`, (e, close) => {
    if (e.key === 'Escape') close();
  });
  bindModalDismiss(root, cleanup);
  const close = cleanup;
  const input = $('#ff-path');
  setTimeout(() => {
    input.focus();
    input.select();
  }, 20);
  $('#folder-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const path = input.value.trim();
    if (!path) {
      toast('Enter a folder path', 'err');
      return;
    }
    try {
      await api('/api/config', { method: 'POST', body: { skills_dir: path } });
      close();
      state.current = null;
      state.selectedId = null;
      state.content = '';
      state.original = '';
      state.dirty = false;
      state.justSaved = false;
      state.treeCollapsed.clear();
      state.pos.clear();
      state.refs = { out: [], incoming: [], rangesByLine: new Map() };
      $('#editor-pane').classList.add('hidden');
      $('#editor-empty').classList.remove('hidden');
      history.replaceState(null, '', location.pathname);
      await refreshData(true);
      setView('graph');
      renderGraph(true);
      toast(`Skills folder: ${state.skillsDir}`, 'ok');
    } catch (err) {
      toast(err.message, 'err');
    }
  });
}

function openNewSkill() {
  const cats = state.categories || [];
  const { root, cleanup } = mountModal(`<div class="modal-backdrop">
    <div class="modal" role="dialog" aria-modal="true" aria-label="New skill">
      <div class="modal-head"><h2>New skill</h2><button class="icon-btn" data-close="1" aria-label="Close">✕</button></div>
      <form id="new-form" autocomplete="off">
        <label class="field"><span>Name</span><input id="nf-name" placeholder="e.g. asn-lookup" required maxlength="64" spellcheck="false"></label>
        <div class="field-hint" id="nf-path"></div>
        <label class="field"><span>Description</span><input id="nf-desc" placeholder="What this skill does and when to use it" maxlength="300"></label>
        <div class="field-row">
          <label class="field"><span>Category</span><input id="nf-cat" list="nf-cats" placeholder="optional" spellcheck="false"><datalist id="nf-cats">${cats
            .map((c) => `<option value="${esc(c)}"></option>`)
            .join('')}</datalist></label>
          <label class="field"><span>Tags</span><input id="nf-tags" placeholder="recon, osint" spellcheck="false"></label>
        </div>
        <div class="modal-foot">
          <button type="button" class="btn ghost" data-close="1">Cancel</button>
          <button type="submit" class="btn primary">Create skill</button>
        </div>
      </form>
    </div>
  </div>`, (e, close) => {
    if (e.key === 'Escape') close();
  });
  bindModalDismiss(root, cleanup);
  const close = cleanup;
  const nameEl = $('#nf-name');
  const catEl = $('#nf-cat');
  const pathEl = $('#nf-path');
  const updPath = () => {
    const slug = nameEl.value.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
    const cat = catEl.value.trim().replace(/^\/+|\/+$/g, '').toLowerCase();
    const base = (state.skillsDir || '').split('/').filter(Boolean).pop().toLowerCase();
    const eff = cat && cat === base ? '' : cat;
    const flatCat = (state.skills || []).some((s) => s.kind === 'file' && (s.folder || '') === eff);
    pathEl.textContent = slug
      ? `${eff ? eff + '/' : ''}${slug}${flatCat ? '.md' : '/SKILL.md'}`
      : 'Lowercase letters, numbers, dashes.';
  };
  nameEl.addEventListener('input', updPath);
  catEl.addEventListener('input', updPath);
  updPath();
  setTimeout(() => nameEl.focus(), 20);
  $('#new-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const payload = {
      name: nameEl.value,
      description: $('#nf-desc').value,
      category: catEl.value,
      tags: $('#nf-tags').value,
    };
    try {
      const res = await api('/api/skill', { method: 'POST', body: payload });
      close();
      await refreshData();
      await openSkill(res.skill.id);
      toast(`Created ${res.skill.name}`, 'ok');
    } catch (err) {
      toast(err.message, 'err');
    }
  });
}

async function deleteCurrent() {
  if (!state.current) return;
  const sk = state.current;
  const ok = await confirmDialog({
    title: 'Delete skill',
    message: sk.kind === 'file'
      ? `“${sk.name}” (${sk.path}) will be moved to the local .trash folder.`
      : `“${sk.name}” and its folder (${sk.id}/) will be moved to the local .trash folder.`,
    confirm: 'Delete',
    danger: true,
  });
  if (!ok) return;
  try {
    await api(`/api/skill?id=${encodeURIComponent(sk.id)}`, { method: 'DELETE' });
    state.current = null;
    state.selectedId = null;
    state.dirty = false;
    state.justSaved = false;
    $('#editor-pane').classList.add('hidden');
    $('#editor-empty').classList.remove('hidden');
    history.replaceState(null, '', location.pathname);
    await refreshData();
    setView('graph');
    toast(`Deleted ${sk.name}`, 'ok');
  } catch (err) {
    toast(err.message, 'err');
  }
}

/* ------------------------------------------------------------------ graph layout */
function nodeWidth(name) {
  const len = Math.min(30, String(name).length);
  return clamp(len * 7.2 + 42, 114, 258);
}

function truncateName(name) {
  const s = String(name);
  return s.length > 30 ? s.slice(0, 28) + '…' : s;
}

function mixHex(base, color, t) {
  const p = (h) => {
    h = h.replace('#', '');
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
  };
  const a = p(base), b = p(color);
  return '#' + a.map((v, i) => Math.round(v + (b[i] - v) * t).toString(16).padStart(2, '0')).join('');
}

function activeEdges() {
  const ids = new Set(state.graph.nodes.map((n) => n.id));
  return state.graph.edges.filter(
    (e) => (state.showMentions || e.kind === 'declared') && ids.has(e.source) && ids.has(e.target)
  );
}

function baseFolderName() {
  return (state.skillsDir || '').split('/').filter(Boolean).pop() || 'skills';
}

function nodeGroupKey(n, lookup) {
  if (n.missing) return '__ghosts__';
  const sk = lookup ? lookup.get(n.id) : state.skills.find((s) => s.id === n.id);
  return sk ? sk.folder || '' : '';
}

function nodeGroups(nodes, lookup) {
  const map = new Map();
  for (const n of nodes) {
    const key = nodeGroupKey(n, lookup);
    if (!map.has(key)) {
      map.set(key, {
        key,
        label: key === '__ghosts__' ? 'not yet created' : key || baseFolderName(),
        color: key === '__ghosts__' ? '#8a94a8' : folderColor(key),
        nodes: [],
      });
    }
    map.get(key).nodes.push(n);
  }
  const rank = (k) => (k === '' ? 0 : k === '__ghosts__' ? 2 : 1);
  return Array.from(map.values()).sort((a, b) => rank(a.key) - rank(b.key) || a.label.localeCompare(b.label));
}

function groupBox(g) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const n of g.nodes) {
    minX = Math.min(minX, n.x - n.hw);
    maxX = Math.max(maxX, n.x + n.hw);
    minY = Math.min(minY, n.y - n.hh);
    maxY = Math.max(maxY, n.y + n.hh);
  }
  const padX = 18, padTop = 30, padBottom = 16;
  return { x: minX - padX, y: minY - padTop, w: maxX - minX + padX * 2, h: maxY - minY + padTop + padBottom };
}

function simulate(nodes, edges, W, H, iterations, groupKeys) {
  if (!iterations || !nodes.length) return;
  const gk = groupKeys || new Map();
  const map = new Map(nodes.map((n) => [n.id, n]));
  const es = edges.filter((e) => map.has(e.source) && map.has(e.target));
  const n = nodes.length;
  const crowd = clamp(Math.sqrt(46 / Math.max(1, n)), 0.72, 1.5);
  for (let it = 0; it < iterations; it++) {
    const alpha = 0.35 + 0.65 * (1 - it / iterations);
    for (let i = 0; i < n; i++) {
      const a = nodes[i];
      for (let j = i + 1; j < n; j++) {
        const b = nodes[j];
        let dx = b.x - a.x, dy = b.y - a.y;
        let d = Math.hypot(dx, dy);
        if (d < 0.01) {
          dx = (Math.random() - 0.5) * 4;
          dy = (Math.random() - 0.5) * 4;
          d = Math.hypot(dx, dy) || 1;
        }
        const ux = dx / d, uy = dy / d;
        const same = gk.get(a.id) === gk.get(b.id);
        const gapX = Math.abs(dx) - (a.hw + b.hw + 16);
        const gapY = Math.abs(dy) - (a.hh + b.hh + 12);
        let force = 0;
        if (gapX < 0 && gapY < 0) force += (-Math.max(gapX, gapY)) * 0.55 + 0.6;
        const range = (same ? 150 : 235) * crowd;
        if (d < range) force += (range - d) * (same ? 0.026 : 0.06);
        force += ((same ? 2200 : 5400) * crowd) / (d * d);
        const fx = ux * force * alpha, fy = uy * force * alpha;
        a.vx -= fx; a.vy -= fy;
        b.vx += fx; b.vy += fy;
      }
    }
    for (const e of es) {
      const s = map.get(e.source), t = map.get(e.target);
      const dx = t.x - s.x, dy = t.y - s.y;
      const d = Math.max(1, Math.hypot(dx, dy));
      const ideal = (e.kind === 'declared' ? 175 : 235) * crowd;
      const f = (d - ideal) * 0.012 * alpha;
      s.vx += (dx / d) * f; s.vy += (dy / d) * f;
      t.vx -= (dx / d) * f; t.vy -= (dy / d) * f;
    }
    // keep each folder's skills clustered together
    if (gk.size) {
      const sums = new Map();
      for (const node of nodes) {
        const k = gk.get(node.id);
        let s = sums.get(k);
        if (!s) {
          s = { x: 0, y: 0, n: 0 };
          sums.set(k, s);
        }
        s.x += node.x;
        s.y += node.y;
        s.n++;
      }
      for (const node of nodes) {
        const s = sums.get(gk.get(node.id));
        if (s && s.n > 1) {
          node.vx += (s.x / s.n - node.x) * 0.017 * alpha;
          node.vy += (s.y / s.n - node.y) * 0.017 * alpha;
        }
      }
    }
    for (const node of nodes) {
      node.vx += (W / 2 - node.x) * 0.003 * alpha;
      node.vy += (H / 2 - node.y) * 0.0036 * alpha;
      node.vx *= 0.8;
      node.vy *= 0.8;
      const step = Math.hypot(node.vx, node.vy);
      const maxStep = 26;
      if (step > maxStep) {
        node.vx *= maxStep / step;
        node.vy *= maxStep / step;
      }
      node.x = clamp(node.x + node.vx, node.hw + 10, Math.max(node.hw + 10, W - node.hw - 10));
      node.y = clamp(node.y + node.vy, node.hh + 10, Math.max(node.hh + 10, H - node.hh - 10));
    }
  }
}

// Hard guarantee: no two node boxes overlap, regardless of how dense the graph is.
function resolveOverlaps(nodes, W, H) {
  const GAP_X = 20, GAP_Y = 14;
  for (let pass = 0; pass < 260; pass++) {
    let moved = false;
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        const a = nodes[i], b = nodes[j];
        const dx = b.x - a.x, dy = b.y - a.y;
        const ox = a.hw + b.hw + GAP_X - Math.abs(dx);
        const oy = a.hh + b.hh + GAP_Y - Math.abs(dy);
        if (ox > 0 && oy > 0) {
          moved = true;
          if (ox < oy) {
            const push = (ox / 2 + 0.5) * (dx >= 0 ? 1 : -1);
            a.x -= push;
            b.x += push;
          } else {
            const push = (oy / 2 + 0.5) * (dy >= 0 ? 1 : -1);
            a.y -= push;
            b.y += push;
          }
        }
      }
    }
    for (const n of nodes) {
      n.x = clamp(n.x, n.hw + 8, Math.max(n.hw + 8, W - n.hw - 8));
      n.y = clamp(n.y, n.hh + 8, Math.max(n.hh + 8, H - n.hh - 8));
    }
    if (!moved) break;
  }
}

// Pushes whole folder-groups apart so their boxes (and labels) never overlap.
function separateGroups(groups, W, H) {
  if (groups.length < 2) return;
  for (let pass = 0; pass < 70; pass++) {
    let moved = false;
    const bs = groups.map((g) => ({ g, b: groupBox(g) }));
    for (let i = 0; i < bs.length; i++) {
      for (let j = i + 1; j < bs.length; j++) {
        const A = bs[i], B = bs[j];
        const ax = A.b.x + A.b.w / 2, ay = A.b.y + A.b.h / 2;
        const bx = B.b.x + B.b.w / 2, by = B.b.y + B.b.h / 2;
        const dx = bx - ax, dy = by - ay;
        const ox = (A.b.w + B.b.w) / 2 + 34 - Math.abs(dx);
        const oy = (A.b.h + B.b.h) / 2 + 34 - Math.abs(dy);
        if (ox > 0 && oy > 0) {
          moved = true;
          if (ox < oy) {
            const shift = (ox / 2 + 1) * (dx >= 0 ? 1 : -1);
            A.g.nodes.forEach((n) => { n.x -= shift; });
            B.g.nodes.forEach((n) => { n.x += shift; });
            A.b.x -= shift;
            B.b.x += shift;
          } else {
            const shift = (oy / 2 + 1) * (dy >= 0 ? 1 : -1);
            A.g.nodes.forEach((n) => { n.y -= shift; });
            B.g.nodes.forEach((n) => { n.y += shift; });
            A.b.y -= shift;
            B.b.y += shift;
          }
        }
      }
    }
    for (const g of groups) {
      for (const n of g.nodes) {
        n.x = clamp(n.x, n.hw + 8, Math.max(n.hw + 8, W - n.hw - 8));
        n.y = clamp(n.y, n.hh + 8, Math.max(n.hh + 8, H - n.hh - 8));
      }
    }
    if (!moved) break;
  }
}

function fitView() {
  const svg = $('#graph');
  const W = svg.clientWidth || $('#graph-wrap').clientWidth;
  const H = svg.clientHeight || $('#graph-wrap').clientHeight;
  if (!W || !H || !state.viewNodes.length) return;
  const PAD = 48;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const n of state.viewNodes) {
    minX = Math.min(minX, n.x - n.hw);
    maxX = Math.max(maxX, n.x + n.hw);
    minY = Math.min(minY, n.y - n.hh);
    maxY = Math.max(maxY, n.y + n.hh);
  }
  const cw = Math.max(1, maxX - minX + PAD * 2);
  const ch = Math.max(1, maxY - minY + PAD * 2);
  const s = Math.min(W / cw, H / ch, 1.0);
  state.viewT = {
    s,
    tx: (W - cw * s) / 2 - (minX - PAD) * s,
    ty: (H - ch * s) / 2 - (minY - PAD) * s,
  };
  updateZoomLabel();
}

function updateZoomLabel() {
  const el = $('#zoom-pct');
  if (el) el.textContent = Math.round((state.viewT.s || 1) * 100) + '%';
}

function applyTransform() {
  const svg = $('#graph');
  if (!svg) return;
  const t = state.viewT;
  const W = svg.clientWidth, H = svg.clientHeight;
  if (!W || !H || !t.s) return;
  // Pan/zoom through the viewBox instead of an SVG transform, so text stays crisp.
  svg.setAttribute('viewBox', `${(-t.tx / t.s).toFixed(2)} ${(-t.ty / t.s).toFixed(2)} ${(W / t.s).toFixed(2)} ${(H / t.s).toFixed(2)}`);
  svg.setAttribute('preserveAspectRatio', 'xMinYMin meet');
  updateZoomLabel();
}

function zoomAt(cx, cy, factor) {
  const t = state.viewT;
  const ns = clamp(t.s * factor, 0.15, 4);
  const k = ns / t.s;
  t.tx = cx - (cx - t.tx) * k;
  t.ty = cy - (cy - t.ty) * k;
  t.s = ns;
  state.userCam = true;
  applyTransform();
}

function toWorld(e) {
  const svg = $('#graph');
  const r = svg.getBoundingClientRect();
  const t = state.viewT;
  return { x: (e.clientX - r.left - t.tx) / t.s, y: (e.clientY - r.top - t.ty) / t.s };
}

function renderGraph(reset = false) {
  const wrap = $('#graph-wrap');
  const W = wrap.clientWidth, H = wrap.clientHeight;
  if (W < 40 || H < 40) return;
  const edges = activeEdges();
  const resized = state.layout.w !== W || state.layout.h !== H;
  const count = state.graph.nodes.length;
  if (!count) {
    state.viewNodes = [];
    state.viewEdges = [];
    state.nodeMap = new Map();
    state.layoutGroups = [];
    state.layout = { w: W, h: H };
    state.graphDirty = false;
    state.ww = W;
    state.wh = H;
    drawGraph();
    return;
  }
  const lookup = new Map(state.skills.map((s) => [s.id, s]));
  const preGroups = Array.from(new Set(state.graph.nodes.map((n) => nodeGroupKey(n, lookup))));
  const ww = Math.max(W, Math.sqrt(count) * 196, 900, preGroups.length * 320);
  const wh = Math.max(H, Math.sqrt(count) * 116, 540, preGroups.length * 190);
  state.ww = ww;
  state.wh = wh;

  let iterations = 0;
  if (reset) {
    state.pos.clear();
    state.userCam = false;
    iterations = 520;
  } else if (state.graphDirty || resized) {
    iterations = resized ? 220 : 170;
  }
  const fresh = reset || state.pos.size === 0;

  // fresh layout: one anchor per folder, skills fanned around their folder's anchor
  const rank = (k) => (k === '' ? 0 : k === '__ghosts__' ? 2 : 1);
  const groupOrder = preGroups.slice().sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  const anchors = new Map();
  groupOrder.forEach((k, gi) => {
    if (groupOrder.length === 1) {
      anchors.set(k, { x: ww / 2, y: wh / 2 });
      return;
    }
    const ang = (gi / groupOrder.length) * Math.PI * 2 - Math.PI / 2;
    anchors.set(k, {
      x: ww / 2 + Math.cos(ang) * ww * 0.29,
      y: wh / 2 + Math.sin(ang) * wh * 0.26,
    });
  });
  const seenInGroup = new Map();
  const totals = new Map();
  for (const nd of state.graph.nodes) {
    const k = nodeGroupKey(nd, lookup);
    totals.set(k, (totals.get(k) || 0) + 1);
  }
  const gkMap = new Map();
  const nodes = state.graph.nodes.map((nd) => {
    const w = nodeWidth(nd.name), h = 30;
    const k = nodeGroupKey(nd, lookup);
    gkMap.set(nd.id, k);
    let p = fresh ? null : state.pos.get(nd.id);
    if (!p) {
      const ki = seenInGroup.get(k) || 0;
      seenInGroup.set(k, ki + 1);
      const anchor = anchors.get(k) || { x: ww / 2, y: wh / 2 };
      const total = Math.max(1, totals.get(k) || 1);
      const a = (ki / total) * Math.PI * 2 + (ki % 3) * 0.4;
      const r = 48 + Math.sqrt(ki + 1) * 56;
      p = {
        x: clamp(anchor.x + Math.cos(a) * r, w / 2 + 10, ww - w / 2 - 10),
        y: clamp(anchor.y + Math.sin(a) * r * 0.8, h / 2 + 10, wh - h / 2 - 10),
      };
    }
    return { ...nd, w, h, hw: w / 2, hh: h / 2, x: p.x, y: p.y, vx: 0, vy: 0 };
  });
  if (iterations) simulate(nodes, edges, ww, wh, iterations, gkMap);
  resolveOverlaps(nodes, ww, wh);
  const groups = nodeGroups(nodes, lookup);
  separateGroups(groups, ww, wh);
  resolveOverlaps(nodes, ww, wh);
  separateGroups(groups, ww, wh);
  state.pos = new Map(nodes.map((n) => [n.id, { x: n.x, y: n.y }]));
  state.layout = { w: W, h: H };
  state.graphDirty = false;
  state.viewNodes = nodes;
  state.viewEdges = edges;
  state.nodeMap = new Map(nodes.map((n) => [n.id, n]));
  state.layoutGroups = groups;
  if (!state.userCam) fitView();
  drawGraph();
}

function boxEdge(node, dx, dy, pad = 0) {
  const hw = node.hw + pad, hh = node.hh + pad;
  const adx = Math.abs(dx), ady = Math.abs(dy);
  if (adx < 1e-6 && ady < 1e-6) return { x: node.x, y: node.y };
  const tx = adx > 1e-6 ? hw / adx : Infinity;
  const ty = ady > 1e-6 ? hh / ady : Infinity;
  const k = Math.min(tx, ty);
  return { x: node.x + dx * k, y: node.y + dy * k };
}

function edgePath(e, nodeMap, edges) {
  const s = nodeMap.get(e.source), t = nodeMap.get(e.target);
  if (!s || !t) return '';
  const dx = t.x - s.x, dy = t.y - s.y;
  const d = Math.hypot(dx, dy) || 1;
  let reciprocal = false;
  if (edges && edges.length <= 400) {
    for (const o of edges) {
      if (o.source === e.target && o.target === e.source) {
        reciprocal = true;
        break;
      }
    }
  }
  if (!reciprocal) {
    const p1 = boxEdge(s, dx, dy, 3);
    const p2 = boxEdge(t, -dx, -dy, 4);
    return `M${p1.x.toFixed(1)},${p1.y.toFixed(1)} L${p2.x.toFixed(1)},${p2.y.toFixed(1)}`;
  }
  const off = 34;
  const cx = (s.x + t.x) / 2 + (-dy / d) * off;
  const cy = (s.y + t.y) / 2 + (dx / d) * off;
  const p1 = boxEdge(s, cx - s.x, cy - s.y, 3);
  const p2 = boxEdge(t, cx - t.x, cy - t.y, 4);
  return `M${p1.x.toFixed(1)},${p1.y.toFixed(1)} Q${cx.toFixed(1)},${cy.toFixed(1)} ${p2.x.toFixed(1)},${p2.y.toFixed(1)}`;
}

function drawGraph() {
  const svg = $('#graph');
  const emptyEl = $('#graph-empty');
  const nodes = state.viewNodes, edges = state.viewEdges;
  if (!state.skills.length) {
    svg.innerHTML = '';
    svg.style.display = 'none';
    emptyEl.classList.remove('hidden');
    emptyEl.innerHTML = `<div class="empty-glyph">◇</div><div class="empty-title">No skills yet</div><div class="empty-sub">Create your first skill to start the map.</div>`;
    return;
  }
  svg.style.display = '';
  emptyEl.classList.add('hidden');

  const groups = state.layoutGroups || [];
  const colorOf = new Map();
  for (const g of groups) for (const nd of g.nodes) colorOf.set(nd.id, g.color);

  let html =
    `<defs>
      <marker id="arr-declared" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6.4" markerHeight="6.4" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="#8fb2f5"/></marker>
      <marker id="arr-mention" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="5.8" markerHeight="5.8" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="#6a7896"/></marker>
    </defs>`;
  html += '<g id="graph-viewport">';
  html += '<g class="group-boxes">';
  groups.forEach((g, gi) => {
    const b = groupBox(g);
    html += `<g class="group-box" data-gi="${gi}" data-group="${esc(g.key)}">
      <rect x="${b.x.toFixed(1)}" y="${b.y.toFixed(1)}" width="${b.w.toFixed(1)}" height="${b.h.toFixed(1)}" rx="16" style="fill:${hexA(g.color, 0.055)};stroke:${hexA(g.color, 0.34)}"/>
      <text x="${(b.x + 16).toFixed(1)}" y="${(b.y + 19).toFixed(1)}" style="fill:${hexA(g.color, 0.92)}">${esc(g.label)} · ${g.nodes.length}</text>
    </g>`;
  });
  html += '</g>';
  html += '<g class="edges">';
  edges.forEach((e, i) => {
    html += `<path class="edge ${e.kind}" data-i="${i}" d="${edgePath(e, state.nodeMap, edges)}" marker-end="url(#arr-${e.kind})"/>`;
  });
  html += '</g><g class="nodes">';
  for (const n of nodes) {
    const color = colorOf.get(n.id) || (n.missing ? '#8a94a8' : '#6ea8fe');
    const dash = n.missing ? ' stroke-dasharray="4 3"' : '';
    const fill = n.missing ? mixHex('#0c1017', '#8a94a8', 0.06) : mixHex('#0c1017', color, 0.20);
    const stroke = n.missing ? 'rgba(138,148,168,.5)' : hexA(color, 0.8);
    const sel = n.id === state.selectedId ? ' selected' : '';
    html += `<g class="node${n.missing ? ' missing' : ''}${sel}" data-id="${esc(n.id)}" transform="translate(${n.x.toFixed(1)},${n.y.toFixed(1)})">
      <rect x="${(-n.hw).toFixed(1)}" y="${(-n.hh).toFixed(1)}" width="${n.w}" height="${n.h}" rx="9" style="fill:${fill};stroke:${stroke}"${dash}/>
      <circle cx="${(-n.hw + 14).toFixed(1)}" cy="0" r="3.2" fill="${color}" opacity="${n.missing ? 0.55 : 0.95}"/>
      <text x="${(-n.hw + 23).toFixed(1)}" y="4">${esc(truncateName(n.name))}</text>
      <title>${esc(n.name + (n.description ? ' — ' + n.description : ''))}</title>
    </g>`;
  }
  html += '</g></g>';
  svg.innerHTML = html;
  applyTransform();
}

function updateGroupBoxes() {
  const svg = $('#graph');
  (state.layoutGroups || []).forEach((g, gi) => {
    const el = svg.querySelector(`g.group-box[data-gi="${gi}"]`);
    if (!el) return;
    const b = groupBox(g);
    const rect = el.querySelector('rect');
    const text = el.querySelector('text');
    if (rect) {
      rect.setAttribute('x', b.x.toFixed(1));
      rect.setAttribute('y', b.y.toFixed(1));
      rect.setAttribute('width', b.w.toFixed(1));
      rect.setAttribute('height', b.h.toFixed(1));
    }
    if (text) {
      text.setAttribute('x', (b.x + 16).toFixed(1));
      text.setAttribute('y', (b.y + 19).toFixed(1));
    }
  });
}

function setHover(id) {
  const svg = $('#graph');
  const nb = new Set([id]);
  for (const e of state.viewEdges) {
    if (e.source === id) nb.add(e.target);
    if (e.target === id) nb.add(e.source);
  }
  svg.querySelectorAll('g.node').forEach((g) => {
    const on = nb.has(g.dataset.id);
    g.classList.toggle('dim', !on);
    g.classList.toggle('hl', g.dataset.id === id);
  });
  svg.querySelectorAll('path.edge').forEach((p, i) => {
    const e = state.viewEdges[i];
    if (!e) return;
    const on = e.source === id || e.target === id;
    p.classList.toggle('dim', !on);
    p.classList.toggle('hl', on);
  });
}

function clearHover() {
  const svg = $('#graph');
  if (!svg) return;
  svg.querySelectorAll('.dim, .hl').forEach((el) => el.classList.remove('dim', 'hl'));
}

function highlightSelected() {
  const svg = $('#graph');
  const id = state.selectedId;
  svg.querySelectorAll('g.node').forEach((g) => g.classList.toggle('selected', g.dataset.id === id));
}

function ensureNodeVisible(id) {
  const n = state.nodeMap.get(id);
  const svg = $('#graph');
  if (!n || !svg) return;
  const W = svg.clientWidth, H = svg.clientHeight;
  if (!W || !H) return;
  const t = state.viewT;
  const sx = n.x * t.s + t.tx;
  const sy = n.y * t.s + t.ty;
  const padX = n.hw * t.s + 28, padY = n.hh * t.s + 28;
  if (sx - padX < 0 || sx + padX > W || sy - padY < 0 || sy + padY > H) {
    t.tx = W / 2 - n.x * t.s;
    t.ty = H / 2 - n.y * t.s;
    state.userCam = true;
    applyTransform();
  }
}

function incidentEdgeEls(ids) {
  const svg = $('#graph');
  const out = [];
  state.viewEdges.forEach((ed, i) => {
    if (!ids.has(ed.source) && !ids.has(ed.target)) return;
    const p = svg.querySelector(`path.edge[data-i="${i}"]`);
    if (p) out.push({ ed, p });
  });
  return out;
}

function redrawEdges(edgeEls) {
  for (const { ed, p } of edgeEls) p.setAttribute('d', edgePath(ed, state.nodeMap, state.viewEdges));
}

function bindGraphEvents() {
  const svg = $('#graph');
  svg.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const g = e.target.closest('g.node');
    const gb = g ? null : e.target.closest('g.group-box');
    const w = toWorld(e);
    if (g) {
      const n = state.nodeMap.get(g.dataset.id);
      if (!n) return;
      const ids = new Set([n.id]);
      state.dragging = {
        id: n.id, node: n, g, wx: w.x, wy: w.y, ox: n.x, oy: n.y,
        sx: e.clientX, sy: e.clientY, moved: false,
        edgeEls: incidentEdgeEls(ids),
      };
    } else if (gb) {
      const gi = parseInt(gb.dataset.gi, 10);
      const group = (state.layoutGroups || [])[gi];
      if (!group || !group.nodes.length) return;
      clearHover();
      const orig = group.nodes.map((n) => ({ n, x: n.x, y: n.y }));
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const o of orig) {
        minX = Math.min(minX, o.x - o.n.hw);
        maxX = Math.max(maxX, o.x + o.n.hw);
        minY = Math.min(minY, o.y - o.n.hh);
        maxY = Math.max(maxY, o.y + o.n.hh);
      }
      const ids = new Set(orig.map((o) => o.n.id));
      const nodeEls = new Map();
      svg.querySelectorAll('g.nodes g.node').forEach((el) => nodeEls.set(el.dataset.id, el));
      state.groupDrag = {
        group, el: gb, wx: w.x, wy: w.y, orig, ids,
        bounds: { minX, minY, maxX, maxY },
        nodeEls,
        sx: e.clientX, sy: e.clientY, moved: false,
        edgeEls: incidentEdgeEls(ids),
      };
      gb.classList.add('dragging');
      svg.classList.add('grabbing');
    } else {
      state.panning = { sx: e.clientX, sy: e.clientY, tx: state.viewT.tx, ty: state.viewT.ty, moved: false };
      svg.classList.add('grabbing');
    }
    try {
      svg.setPointerCapture(e.pointerId);
    } catch (_) {}
    e.preventDefault();
  });
  svg.addEventListener('pointermove', (e) => {
    const dr = state.dragging;
    if (dr) {
      if (Math.abs(e.clientX - dr.sx) + Math.abs(e.clientY - dr.sy) > 3) dr.moved = true;
      if (!dr.moved) return;
      const w = toWorld(e);
      const n = dr.node;
      const nx = clamp(dr.ox + (w.x - dr.wx), n.hw + 8, Math.max(n.hw + 8, state.ww - n.hw - 8));
      const ny = clamp(dr.oy + (w.y - dr.wy), n.hh + 8, Math.max(n.hh + 8, state.wh - n.hh - 8));
      n.x = nx;
      n.y = ny;
      dr.g.setAttribute('transform', `translate(${n.x.toFixed(1)},${n.y.toFixed(1)})`);
      redrawEdges(dr.edgeEls);
      state.pos.set(n.id, { x: n.x, y: n.y });
      updateGroupBoxes();
      return;
    }
    const gd = state.groupDrag;
    if (gd) {
      if (Math.abs(e.clientX - gd.sx) + Math.abs(e.clientY - gd.sy) > 3) gd.moved = true;
      if (!gd.moved) return;
      const w = toWorld(e);
      let dx = w.x - gd.wx;
      let dy = w.y - gd.wy;
      const b = gd.bounds;
      const loX = 8 - b.minX, hiX = state.ww - 8 - b.maxX;
      const loY = 8 - b.minY, hiY = state.wh - 8 - b.maxY;
      if (loX <= hiX) dx = clamp(dx, loX, hiX);
      if (loY <= hiY) dy = clamp(dy, loY, hiY);
      for (const o of gd.orig) {
        const n = o.n;
        n.x = o.x + dx;
        n.y = o.y + dy;
        state.pos.set(n.id, { x: n.x, y: n.y });
        const el = gd.nodeEls.get(n.id);
        if (el) el.setAttribute('transform', `translate(${n.x.toFixed(1)},${n.y.toFixed(1)})`);
      }
      redrawEdges(gd.edgeEls);
      updateGroupBoxes();
      return;
    }
    const pn = state.panning;
    if (pn) {
      if (Math.abs(e.clientX - pn.sx) + Math.abs(e.clientY - pn.sy) > 3) {
        pn.moved = true;
        state.userCam = true;
        state.viewT.tx = pn.tx + (e.clientX - pn.sx);
        state.viewT.ty = pn.ty + (e.clientY - pn.sy);
        applyTransform();
      }
    }
  });
  const endPointer = (e) => {
    const dr = state.dragging;
    if (dr) {
      state.dragging = null;
      try {
        svg.releasePointerCapture(e.pointerId);
      } catch (_) {}
      if (!dr.moved) {
        clearHover();
        if (dr.node.missing) {
          toast('No skill by that name yet', 'warn');
        } else {
          openSkill(dr.id);
        }
      }
      return;
    }
    const gd = state.groupDrag;
    if (gd) {
      state.groupDrag = null;
      if (gd.el) gd.el.classList.remove('dragging');
      svg.classList.remove('grabbing');
      try {
        svg.releasePointerCapture(e.pointerId);
      } catch (_) {}
      return;
    }
    if (state.panning) {
      state.panning = null;
      svg.classList.remove('grabbing');
      try {
        svg.releasePointerCapture(e.pointerId);
      } catch (_) {}
    }
  };
  svg.addEventListener('pointerup', endPointer);
  svg.addEventListener('pointercancel', () => {
    state.dragging = null;
    state.groupDrag = null;
    state.panning = null;
    svg.querySelectorAll('g.group-box.dragging').forEach((el) => el.classList.remove('dragging'));
    svg.classList.remove('grabbing');
  });
  svg.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      const r = svg.getBoundingClientRect();
      zoomAt(e.clientX - r.left, e.clientY - r.top, Math.exp(-e.deltaY * 0.0014));
    },
    { passive: false }
  );
  svg.addEventListener('dblclick', (e) => {
    if (e.target.closest('g.node')) return;
    state.userCam = false;
    fitView();
    applyTransform();
  });
  svg.addEventListener('pointerover', (e) => {
    const g = e.target.closest('g.node');
    if (g && !state.dragging && !state.groupDrag && !state.panning) setHover(g.dataset.id);
  });
  svg.addEventListener('pointerout', (e) => {
    if (!e.relatedTarget || !(e.relatedTarget.closest && e.relatedTarget.closest('g.node'))) clearHover();
  });
  svg.addEventListener('pointerleave', () => {
    if (!state.dragging && !state.groupDrag && !state.panning) clearHover();
  });
}

/* ------------------------------------------------------------------ wiring */
function bindStatic() {
  let dragFolder = null;
  const clearDropMarks = () => {
    $$('#skill-list .tree-folder').forEach((el) => el.classList.remove('drop-target', 'dragging'));
  };

  async function moveFolder(from, to) {
    if (!from || from === to || to.startsWith(from + '/')) return;
    const name = from.split('/').pop();
    const newPrefix = to ? `${to}/${name}` : name;
    const curId = state.current ? state.current.id : null;
    const curFile = state.file;
    let remap = null;
    if (curId === from) remap = newPrefix;
    else if (curId && curId.startsWith(from + '/')) remap = newPrefix + curId.slice(from.length);
    try {
      const res = await api('/api/folder/move', { method: 'POST', body: { from, to } });
      if (res.unchanged) return;
      toast(`Moved folder ${from} → ${res.to}`, 'ok');
      await refreshData(true);
      if (state.view === 'graph') renderGraph(true);
      if (remap) {
        const still = state.skills.some((s) => s.id === remap);
        if (still) await openSkill(remap, curFile || 'SKILL.md');
      }
    } catch (err) {
      toast(err.message, 'err');
    }
  }

  $('#skill-list').addEventListener('click', (e) => {
    const f = e.target.closest('.tree-folder');
    if (f) {
      const path = f.dataset.folder;
      if (state.treeCollapsed.has(path)) state.treeCollapsed.delete(path);
      else state.treeCollapsed.add(path);
      renderSidebar();
      return;
    }
    const b = e.target.closest('.skill-item');
    if (b) openSkill(b.dataset.id);
  });
  $('#skill-list').addEventListener('dragstart', (e) => {
    const f = e.target.closest('.tree-folder[draggable="true"]');
    if (!f || !f.dataset.dragFolder) return;
    dragFolder = f.dataset.dragFolder;
    e.dataTransfer.effectAllowed = 'move';
    try { e.dataTransfer.setData('text/plain', dragFolder); } catch (_) {}
    f.classList.add('dragging');
  });
  $('#skill-list').addEventListener('dragend', () => {
    dragFolder = null;
    clearDropMarks();
  });
  $('#skill-list').addEventListener('dragover', (e) => {
    const f = e.target.closest('.tree-folder');
    if (!f || !dragFolder) return;
    const dest = f.dataset.folder || '';
    if (dest === dragFolder || dest.startsWith(dragFolder + '/')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    $$('#skill-list .tree-folder').forEach((el) => el.classList.toggle('drop-target', el === f));
  });
  $('#skill-list').addEventListener('drop', async (e) => {
    const f = e.target.closest('.tree-folder');
    if (!f) return;
    e.preventDefault();
    const from = dragFolder || (e.dataTransfer ? e.dataTransfer.getData('text/plain') : '');
    const to = f.dataset.folder || '';
    clearDropMarks();
    dragFolder = null;
    await moveFolder(from, to);
  });
  $('#search').addEventListener('input', renderSidebar);
  $('#btn-new').addEventListener('click', openNewSkill);
  $('#btn-folder').addEventListener('click', openFolderModal);
  $('#btn-export').addEventListener('click', () => {
    const a = document.createElement('a');
    a.href = '/api/export';
    a.download = '';
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
  });
  $('#btn-import').addEventListener('click', () => $('#import-file').click());
  $('#import-file').addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!file) return;
    try {
      toast('Importing archive…', 'ok');
      const res = await fetch('/api/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/zip' },
        body: file,
      });
      let data = null;
      try {
        data = await res.json();
      } catch (_) {}
      if (!res.ok) throw new Error((data && data.error) || `Import failed (${res.status})`);
      await refreshData(true);
      if (state.view === 'graph') renderGraph(true);
      if (state.current) {
        const still = state.skills.some((s) => s.id === state.current.id);
        if (!still) {
          state.current = null;
          state.selectedId = null;
          $('#editor-pane').classList.add('hidden');
          $('#editor-empty').classList.remove('hidden');
          setView('graph');
        } else if (!state.dirty) {
          openSkill(state.current.id);
        }
      }
      toast(
        `Imported ${data.files} file${data.files === 1 ? '' : 's'} · ${data.skills} skill${data.skills === 1 ? '' : 's'}`,
        'ok'
      );
    } catch (err) {
      toast(err.message, 'err');
    }
  });
  $('#btn-save').addEventListener('click', saveCurrent);
  $('#btn-delete').addEventListener('click', deleteCurrent);
  $('#btn-relayout').addEventListener('click', () => {
    state.pos.clear();
    state.userCam = false;
    renderGraph(true);
  });
  $('#show-mentions').addEventListener('change', (e) => {
    state.showMentions = e.target.checked;
    state.graphDirty = true;
    renderGraph(false);
  });
  const zoomStep = (f) => {
    const svg = $('#graph');
    zoomAt(svg.clientWidth / 2, svg.clientHeight / 2, f);
  };
  $('#zoom-in').addEventListener('click', () => zoomStep(1.25));
  $('#zoom-out').addEventListener('click', () => zoomStep(0.8));
  $('#zoom-fit').addEventListener('click', () => {
    state.userCam = false;
    fitView();
    applyTransform();
  });
  $$('.tab').forEach((t) => t.addEventListener('click', () => setView(t.dataset.view)));
  $('#file-tabs').addEventListener('click', (e) => {
    const b = e.target.closest('.file-tab');
    if (b) openFile(b.dataset.file);
  });
  $('#refs-head').addEventListener('click', () => {
    state.refsOpen = !state.refsOpen;
    renderRefsPanel();
  });
  $('#refs-body').addEventListener('click', (e) => {
    const lineBtn = e.target.closest('.ref-line');
    if (lineBtn) {
      const line = parseInt(lineBtn.dataset.line, 10) || 1;
      const col = parseInt(lineBtn.dataset.col, 10) || 0;
      const end = parseInt(lineBtn.dataset.end, 10) || 0;
      if (lineBtn.dataset.in) {
        openSkill(lineBtn.dataset.in, 'SKILL.md', { line, col, end });
      } else {
        state.activeRef = { line, col };
        renderRefsPanel();
        jumpToRef(line, col, end);
      }
      return;
    }
    const nameBtn = e.target.closest('.ref-name');
    if (nameBtn) {
      const id = nameBtn.dataset.open;
      if (!id || id.startsWith('ghost:')) toast('No skill by that name yet', 'warn');
      else openSkill(id);
    }
  });
  const ta = $('#editor');
  ta.addEventListener('input', onEditorInput);
  ta.addEventListener('scroll', syncScroll, { passive: true });
  ta.addEventListener('keyup', updatePos);
  ta.addEventListener('click', updatePos);
  ta.addEventListener('focus', updatePos);
  document.addEventListener('selectionchange', () => {
    if (document.activeElement === $('#editor')) updatePos();
  });
  document.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
      if (state.view === 'editor') {
        e.preventDefault();
        saveCurrent();
      }
    }
  });
  window.addEventListener('beforeunload', (e) => {
    if (state.dirty) {
      e.preventDefault();
      e.returnValue = '';
    }
  });
  let rzT = null;
  const scheduleResize = () => {
    clearTimeout(rzT);
    rzT = setTimeout(() => {
      if (state.graph.nodes.length) renderGraph(false);
    }, 140);
  };
  if (window.ResizeObserver) new ResizeObserver(scheduleResize).observe($('#graph-wrap'));
  window.addEventListener('resize', scheduleResize);
}

async function init() {
  bindStatic();
  bindGraphEvents();
  state.view = null;
  try {
    await refreshData(true);
  } catch (err) {
    toast(err.message, 'err');
  }
  const m = location.hash.match(/^#skill=(.+)$/);
  if (m) {
    const id = decodeURIComponent(m[1]);
    const exists = state.skills.some((s) => s.id === id);
    if (exists) {
      await openSkill(id);
      return;
    }
  }
  setView('graph');
  renderGraph(true);
}

document.addEventListener('DOMContentLoaded', init);