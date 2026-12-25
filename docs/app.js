'use strict';
/* なんでも統計 静的版 v1.22 */
const STORE_KEY = 'nandemo-stats-v1';
const APP_VERSION = 'v1.22';

const COLOR_SETS = [
  ['#e8590c', '#1971c2', '#2f9e44', '#a61e4d', '#6741d9', '#0b7285'],
  ['#ffa94d', '#74c0fc', '#8ce99a', '#faa2c1', '#b197fc', '#66d9e8'],
  ['#ff2255', '#00b4d8', '#ffd60a', '#38b000', '#8338ec', '#ff7a30'],
  ['#868e96', '#5c7cfa', '#66a80f', '#b08968', '#748ffc', '#40916c']
];
const AGGS = [['sum', '合算'], ['avg', '平均'], ['max', '最大'], ['count', '件数']];
const CHARTS = [['line', '折れ線'], ['bar', '棒'], ['pie', '円']];
const UNITS = [['minute', '分'], ['hour', '時間'], ['day', '日'], ['month', '月'], ['year', '年']];

let uidC = 0;
function uid() { return 'id' + Date.now().toString(36) + (uidC++).toString(36) + Math.floor(Math.random() * 1e6).toString(36); }
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function num(v) { const n = Number(v); return Number.isFinite(n) ? n : 0; }
function fmtNum(v) { if (!Number.isFinite(v)) return '0'; const r = Math.round(v * 100) / 100; return String(r); }
function pad(n) { return String(n).padStart(2, '0'); }

/* ---------------- state ---------------- */
let state = loadState();
let view = 'dashboard'; /* dashboard | list | favorites | help | settings | notifications */
let listSearch = ''; /* dashboard list filter (UI state only, never saved) */
let editMode = false;
/* v1.19: ids of thresholds added during this edit session. While one of
   these is being edited, its baseline (below) is refreshed on every edit so
   no notification fires from the edit screen; the set is cleared when the
   edit session ends. */
const freshThr = new Set();
let rangeOpen = false;
let sidebarOpen = false;
let deferredInstall = null;

function emptyState() { return { dashboards: [], notifications: [], theme: 'system', currentId: null, lastOpenedId: null }; }
/* Normalize a parsed state object (from localStorage or an imported backup
   file). Returns null when the shape is not a nandemo-stats state at all;
   missing optional arrays are filled in so a hand-edited or older file
   cannot crash the render. */
function normalizeState(s) {
    if (!s || typeof s !== 'object' || !Array.isArray(s.dashboards)) return null;
    for (const d of s.dashboards) {
      if (!d || typeof d !== 'object') return null;
      if (d.panels === undefined) d.panels = [];
      if (!Array.isArray(d.panels)) return null;
      for (const pn of d.panels) {
        if (!pn || typeof pn !== 'object') return null;
        if (pn.series === undefined) pn.series = [];
        if (pn.thresholds === undefined) pn.thresholds = [];
        if (!Array.isArray(pn.series) || !Array.isArray(pn.thresholds)) return null;
        for (const sr of pn.series) {
          if (!sr || typeof sr !== 'object') return null;
          if (sr.points === undefined) sr.points = [];
          if (!Array.isArray(sr.points)) return null;
        }
      }
    }
    s.notifications = Array.isArray(s.notifications) ? s.notifications.filter(n => n && typeof n === 'object') : [];
    s.theme = ['system', 'light', 'dark'].includes(s.theme) ? s.theme : 'system';
    for (const d of s.dashboards) {
      /* v1.18: pin -> favorite migration; updatedAt drives the list order
         (last updated first). Legacy dashboards get 0 so their relative
         order is kept until they are actually edited. */
      if (d.favorite === undefined) d.favorite = !!d.pinned;
      delete d.pinned;
      if (typeof d.updatedAt !== 'number' || !Number.isFinite(d.updatedAt)) d.updatedAt = 0;
    }
    for (const d of s.dashboards) for (const p of (d.panels || [])) {
      /* give every metric a fixed tag (m1, m2, ...) in order; tags never
         change on reorder/delete afterwards */
      ensureTags(p);
      for (const t of (p.thresholds || [])) {
        if (!t || typeof t !== 'object') continue;
        /* canonicalize stored threshold periods so loose/legacy values resolve
           to the period the user selected (see thrPeriod) */
        t.periodType = thrPeriod(t);
        /* convert legacy term-based thresholds to the formula form */
        migrateThreshold(p, t);
      }
    }
    if (!s.dashboards.some(d => d.id === s.currentId)) s.currentId = s.dashboards[0] ? s.dashboards[0].id : null;
    /* v1.22: last opened dashboard (quick-record target). Legacy states
       have none recorded, so fall back to the current dashboard. */
    if (!s.dashboards.some(d => d.id === s.lastOpenedId)) s.lastOpenedId = s.currentId;
    return s;
}
function loadState() {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (!raw) return emptyState();
    return normalizeState(JSON.parse(raw)) || emptyState();
  } catch (e) { return emptyState(); }
}
/* ---------------- backup (JSON export / import) ---------------- */
function exportBackup() {
  const payload = { app: 'nandemo-stats', version: APP_VERSION, exportedAt: new Date().toISOString(), state };
  const text = JSON.stringify(payload, null, 2);
  const d = new Date();
  const name = 'nandemo-stats-' + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '.json';
  /* In the installed (home-screen) app a blob download may go nowhere on
     iOS, so hand the file to the share sheet there ("ファイルに保存"). */
  if (isStandalone() && navigator.canShare && navigator.share) {
    const file = new File([text], name, { type: 'application/json' });
    if (navigator.canShare({ files: [file] })) { navigator.share({ files: [file] }).catch(() => {}); return; }
  }
  const blob = new Blob([text], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}
function importBackupFile(file) {
  file.text().then(text => {
    let parsed;
    try { parsed = JSON.parse(text); } catch (e) { parsed = null; }
    /* accept both the wrapped export format and a raw state object */
    const candidate = parsed && parsed.app === 'nandemo-stats' && parsed.state ? parsed.state : parsed;
    const next = candidate ? normalizeState(JSON.parse(JSON.stringify(candidate))) : null;
    if (!next) { openModal('<h3>読み込めませんでした</h3><div class="row"><button class="btn primary" data-act="close-overlay">閉じる</button></div>'); return; }
    confirmModal('現在のデータを、ファイルの内容（ダッシュボード' + next.dashboards.length + '件）で置き換えますか？', '置き換える', () => {
      state = next; editMode = false; freshThr.clear();
      save(); applyTheme(); view = 'settings'; render();
    });
  }).catch(() => {
    openModal('<h3>読み込めませんでした</h3><div class="row"><button class="btn primary" data-act="close-overlay">閉じる</button></div>');
  });
}
function save() { try { localStorage.setItem(STORE_KEY, JSON.stringify(state)); } catch (e) {} }
/* mark a dashboard as updated now (list order is last-updated first) */
function touch(d) { if (d) d.updatedAt = Date.now(); }
/* v1.22: remember the dashboard the user last opened (quick record) */
function markOpened(d) { if (d) state.lastOpenedId = d.id; }

function curDash() { return state.dashboards.find(d => d.id === state.currentId) || state.dashboards[0] || null; }
function findPanel(pid) { for (const d of state.dashboards) { const p = d.panels.find(p => p.id === pid); if (p) return { dash: d, panel: p }; } return null; }
function findSeries(sid) { for (const d of state.dashboards) for (const p of d.panels) { const s = p.series.find(s => s.id === sid); if (s) return { dash: d, panel: p, series: s }; } return null; }
function newDashboard(name) { return { id: uid(), name: name || 'ダッシュボード', favorite: false, updatedAt: Date.now(), unit: 'day', preset: 'all', rangeStart: '', rangeEnd: '', panels: [] }; }
function newPanel(name, kind) { return { id: uid(), name: name || 'パネル', kind: kind || 'ts', colorSet: 0, notify: true, series: [], thresholds: [] }; }
function newSeries(o) { return Object.assign({ id: uid(), name: 'メトリクス', chart: 'line', unit: '', agg: 'sum', cumulative: false, points: [] }, o || {}); }
function newThreshold(panel) { const s0 = panel.series[0]; return { id: uid(), name: '閾値', formula: s0 && s0.tag ? s0.tag + ' > 0' : '', periodType: 'none', days: 7, agg: 'sum' }; }

/* ---------------- metric tags (m1, m2, ...) ---------------- */
/* tags are fixed per metric within a panel: assigned in order to legacy
   metrics on load, and as max+1 when a metric is created, so reordering or
   deleting a metric never renumbers the others (gaps stay). */
function panelTagSet(panel) { return new Set(panel.series.map(s => s.tag).filter(Boolean)); }
function nextTag(panel) {
  let mx = 0;
  for (const s of panel.series) { const m = /^m(\d+)$/.exec(s.tag || ''); if (m) mx = Math.max(mx, Number(m[1])); }
  return 'm' + (mx + 1);
}
function ensureTags(panel) {
  const used = new Set();
  for (const s of panel.series) {
    if (s.tag && /^m\d+$/.test(s.tag) && !used.has(s.tag)) used.add(s.tag);
    else s.tag = null;
  }
  let n = 1;
  for (const s of panel.series) {
    if (!s.tag) { while (used.has('m' + n)) n++; s.tag = 'm' + n; used.add(s.tag); }
  }
}
/* convert a legacy term-based threshold ({terms, op, value}) into a formula
   string ({formula}); terms pointing at deleted metrics are dropped */
function migrateThreshold(panel, thr) {
  if (typeof thr.formula === 'string') return;
  if (Array.isArray(thr.terms)) {
    const parts = [];
    for (const t of thr.terms) {
      const sr = panel.series.find(s => s.id === t.seriesId);
      if (!sr || !sr.tag) continue;
      const c = num(t.coef);
      parts.push(c === 1 ? sr.tag : sr.tag + ' * ' + fmtNum(c));
    }
    const opMap = { '≧': '>=', '≦': '<=', '>': '>', '<': '<' };
    thr.formula = parts.length ? parts.join(' + ') + ' ' + (opMap[thr.op] || '>') + ' ' + fmtNum(num(thr.value)) : '';
    delete thr.terms; delete thr.op; delete thr.value;
  } else {
    thr.formula = '';
  }
}

/* ---------------- dates / buckets ---------------- */
function pdate(str) { const d = new Date(str); return Number.isNaN(d.getTime()) ? null : d; }
function bucketKey(date, unit) {
  const y = date.getFullYear(), m = pad(date.getMonth() + 1), dd = pad(date.getDate()), h = pad(date.getHours()), mi = pad(date.getMinutes());
  if (unit === 'minute') return y + '-' + m + '-' + dd + 'T' + h + ':' + mi;
  if (unit === 'hour') return y + '-' + m + '-' + dd + 'T' + h;
  if (unit === 'day') return y + '-' + m + '-' + dd;
  if (unit === 'month') return y + '-' + m;
  return String(y);
}
function bucketLabel(key, unit) {
  if (unit === 'minute') return key.slice(5).replace('T', ' ');
  if (unit === 'hour') return key.slice(5).replace('T', ' ') + ':00';
  if (unit === 'day') return key.slice(5).replace('-', '/');
  if (unit === 'month') return key.replace('-', '/');
  return key;
}
function aggValues(vals, agg) {
  if (!vals.length) return null;
  if (agg === 'count') return vals.length;
  if (agg === 'avg') return vals.reduce((a, b) => a + b, 0) / vals.length;
  if (agg === 'max') return Math.max.apply(null, vals);
  return vals.reduce((a, b) => a + b, 0);
}
function rangeOf(dash) {
  /* returns {start:Date|null, end:Date|null} applied to time-series panels */
  const s = dash.rangeStart ? pdate(dash.rangeStart) : null;
  const e = dash.rangeEnd ? pdate(dash.rangeEnd) : null;
  if (s || e) return { start: s, end: e };
  if (dash.preset === '7' || dash.preset === '30') {
    /* presets are anchored to now: right edge = current time, left edge = 7/30 days before */
    const days = Number(dash.preset);
    const now = new Date();
    return { start: new Date(now.getTime() - days * 86400000), end: now };
  }
  return { start: null, end: null };
}
function inRange(dash, date) { const r = rangeOf(dash); if (r.start && date < r.start) return false; if (r.end && date > r.end) return false; return true; }
function rangeText(dash) {
  const f = v => v ? v.replace('T', ' ') : '指定なし';
  if (dash.rangeStart || dash.rangeEnd) return f(dash.rangeStart) + ' 〜 ' + f(dash.rangeEnd);
  if (dash.preset === '7') return '直近7日';
  if (dash.preset === '30') return '直近30日';
  return '全期間';
}
/* series values for a time-series panel: [{key, value}] sorted by bucket */
function seriesBuckets(dash, series) {
  const map = new Map();
  for (const pt of series.points) {
    const d = pdate(pt.at); if (!d) continue;
    if (!inRange(dash, d)) continue;
    const k = bucketKey(d, dash.unit);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(num(pt.value));
  }
  const keys = Array.from(map.keys()).sort();
  let run = 0;
  return keys.map(k => {
    let v = aggValues(map.get(k), series.agg);
    if (series.cumulative) { run += v; v = run; }
    return { key: k, value: v };
  });
}
/* category series values: [{label, value}] aggregated by label (insertion order) */
function seriesCats(series) {
  const map = new Map();
  for (const pt of series.points) {
    const k = String(pt.at == null ? '' : pt.at);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(num(pt.value));
  }
  return Array.from(map.entries()).map(([label, vals]) => ({ label, value: aggValues(vals, series.agg) }));
}
function sortedDesc(arr) { return arr.slice().sort((a, b) => b.value - a.value); }

/* ---------------- thresholds ---------------- */
/* canonical period kind of a threshold. Stored values are normalized through
   this helper everywhere (judge, expression line, edit form) so a loose or
   legacy stored value ('monthly', 'Month', ' month ', a `period` field, ...)
   still resolves to the period aggregation the user selected, instead of
   silently falling through to the no-period (daily) value column. */
function thrPeriod(thr) {
  let p = thr.periodType != null ? thr.periodType : (thr.period != null ? thr.period : '');
  p = String(p).trim().toLowerCase();
  if (p === 'month' || p === 'monthly') return 'month';
  if (p === 'year' || p === 'yearly' || p === 'annual' || p === 'annually') return 'year';
  if (p === 'days') return 'days';
  return 'none';
}
function seriesWindowValue(dash, series, thr) {
  /* aggregated value of a series under a threshold's period setting; returns {value, periodKey} or null */
  const pts = series.points.map(pt => ({ d: pdate(pt.at), v: num(pt.value) })).filter(x => x.d);
  if (!pts.length) return null;
  if (panelKindOf(series) === 'cat') {
    const v = aggValues(pts.map(x => x.v), series.agg);
    return v === null ? null : { value: v, periodKey: 'all' };
  }
  const latest = pts.reduce((a, b) => (b.d > a ? b.d : a), pts[0].d);
  const period = thrPeriod(thr);
  if (period === 'days') {
    const from = new Date(latest.getTime() - Number(thr.days || 7) * 86400000);
    const vals = pts.filter(x => x.d > from && x.d <= latest).map(x => x.v);
    const v = aggValues(vals, thr.agg);
    return v === null ? null : { value: v, periodKey: bucketKey(latest, 'day') };
  }
  if (period === 'month' || period === 'year') {
    const unit = period;
    const gk = bucketKey(latest, unit);
    const vals = pts.filter(x => bucketKey(x.d, unit) === gk).map(x => x.v);
    const v = aggValues(vals, thr.agg);
    return v === null ? null : { value: v, periodKey: gk };
  }
  /* none: latest bucket under dashboard unit */
  const bk = seriesBuckets(dash, series);
  if (!bk.length) return null;
  return { value: bk[bk.length - 1].value, periodKey: bk[bk.length - 1].key };
}
function panelKindOf(series) { const f = findSeries(series.id); return f ? f.panel.kind : 'ts'; }

/* ---------------- threshold formulas ---------------- */
/* A threshold is one line of text: an arithmetic expression over metric tags
   (m1, m2, ...; case-insensitive), numbers, + - * / and parentheses, one
   comparison operator (> >= < <= ==), and a right-hand side that is a number
   or another expression. Parsed by hand (tokenizer + recursive descent);
   eval() is never used. */
function normalizeFormulaText(s) {
  return String(s == null ? '' : s)
    .replace(/[\uFF01-\uFF5E]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
    .replace(/　/g, ' ')
    .replace(/≧/g, '>=').replace(/≦/g, '<=')
    .replace(/×/g, '*').replace(/÷/g, '/').replace(/−/g, '-');
}
/* returns {left, cmp, right, rightConst} or {error: '...'}.
   rightConst is the numeric value of the right side when it uses no tags. */
function parseFormula(src, validTags) {
  const text = normalizeFormulaText(src);
  if (!text.trim()) return { error: '式が入力されていません' };
  const toks = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === ' ' || c === '\t' || c === '\n') { i++; continue; }
    if ((c >= '0' && c <= '9') || (c === '.' && text[i + 1] >= '0' && text[i + 1] <= '9')) {
      let j = i;
      while (j < text.length && /[0-9.]/.test(text[j])) j++;
      const v = Number(text.slice(i, j));
      if (!Number.isFinite(v)) return { error: '数値が不正です' };
      toks.push({ t: 'num', v }); i = j; continue;
    }
    if (/[a-zA-Z]/.test(c)) {
      let j = i;
      while (j < text.length && /[a-zA-Z0-9]/.test(text[j])) j++;
      const w = text.slice(i, j).toLowerCase();
      if (!/^m\d+$/.test(w)) return { error: 'タグは m1 の形で入力してください' };
      if (validTags && !validTags.has(w)) return { error: w + ' はこのパネルにありません' };
      toks.push({ t: 'tag', v: w }); i = j; continue;
    }
    const two = text.substr(i, 2);
    if (two === '>=' || two === '<=' || two === '==') { toks.push({ t: 'cmp', v: two }); i += 2; continue; }
    if (c === '>' || c === '<') { toks.push({ t: 'cmp', v: c }); i++; continue; }
    if (c === '=') { toks.push({ t: 'cmp', v: '==' }); i++; continue; }
    if (c === '+' || c === '-' || c === '*' || c === '/') { toks.push({ t: 'op', v: c }); i++; continue; }
    if (c === '(') { toks.push({ t: 'lp' }); i++; continue; }
    if (c === ')') { toks.push({ t: 'rp' }); i++; continue; }
    return { error: '使えない文字があります：' + c };
  }
  let pos = 0, errMsg = '';
  const peek = () => toks[pos];
  function parseExpr() {
    let l = parseTerm(); if (!l) return null;
    while (peek() && peek().t === 'op' && (peek().v === '+' || peek().v === '-')) { const op = toks[pos++].v; const r = parseTerm(); if (!r) return null; l = { t: 'bin', op, l, r }; }
    return l;
  }
  function parseTerm() {
    let l = parseFactor(); if (!l) return null;
    while (peek() && peek().t === 'op' && (peek().v === '*' || peek().v === '/')) { const op = toks[pos++].v; const r = parseFactor(); if (!r) return null; l = { t: 'bin', op, l, r }; }
    return l;
  }
  function parseFactor() {
    const tk = peek(); if (!tk) return null;
    if (tk.t === 'op' && (tk.v === '-' || tk.v === '+')) { pos++; const x = parseFactor(); if (!x) return null; return tk.v === '-' ? { t: 'neg', x } : x; }
    if (tk.t === 'num') { pos++; return { t: 'num', v: tk.v }; }
    if (tk.t === 'tag') { pos++; return { t: 'tag', v: tk.v }; }
    if (tk.t === 'lp') {
      pos++;
      const x = parseExpr(); if (!x) return null;
      if (!peek() || peek().t !== 'rp') { errMsg = '括弧が閉じていません'; return null; }
      pos++; return x;
    }
    return null;
  }
  const left = parseExpr();
  if (!left) return { error: errMsg || '式が不正です' };
  const cmpTok = peek();
  if (!cmpTok || cmpTok.t !== 'cmp') return { error: '比較演算子（>、>=、<、<=、==）が必要です' };
  pos++;
  const right = parseExpr();
  if (!right) return { error: errMsg || '式が不正です' };
  if (pos !== toks.length) return { error: '式の終わりが不正です' };
  const rightConst = astHasTag(right) ? null : evalAst(right, () => null);
  return { left, cmp: cmpTok.v, right, rightConst };
}
function astHasTag(node) {
  if (!node) return false;
  if (node.t === 'tag') return true;
  if (node.t === 'neg') return astHasTag(node.x);
  if (node.t === 'bin') return astHasTag(node.l) || astHasTag(node.r);
  return false;
}
/* evaluate an AST with resolve(tag) -> number|null. Returns null when any
   operand cannot be evaluated (missing tag value, division by zero). */
function evalAst(node, resolve) {
  if (!node) return null;
  if (node.t === 'num') return node.v;
  if (node.t === 'tag') { const v = resolve(node.v); return (v == null || !Number.isFinite(v)) ? null : v; }
  if (node.t === 'neg') { const v = evalAst(node.x, resolve); return v === null ? null : -v; }
  const l = evalAst(node.l, resolve), r = evalAst(node.r, resolve);
  if (l === null || r === null) return null;
  if (node.op === '+') return l + r;
  if (node.op === '-') return l - r;
  if (node.op === '*') return l * r;
  if (node.op === '/') return r === 0 ? null : l / r;
  return null;
}
function cmpValues(l, op, r) {
  return op === '>' ? l > r : op === '>=' ? l >= r : op === '<' ? l < r : op === '<=' ? l <= r : l === r;
}
function evalThreshold(dash, panel, thr) {
  const parsed = parseFormula(thr.formula || '', panelTagSet(panel));
  if (!parsed || parsed.error) return null;
  let periodKey = '';
  const resolve = tag => {
    const sr = panel.series.find(s => s.tag === tag);
    if (!sr) return null;
    const r = seriesWindowValue(dash, sr, thr);
    if (!r) return null;
    if (r.periodKey > periodKey) periodKey = r.periodKey;
    return r.value;
  };
  const lv = evalAst(parsed.left, resolve);
  if (lv === null) return null;
  const rv = evalAst(parsed.right, resolve);
  if (rv === null) return null;
  return { current: lv, exceeded: cmpValues(lv, parsed.cmp, rv), periodKey };
}
function periodSuffix(thr) {
  const aggName = (AGGS.find(a => a[0] === thr.agg) || [])[1] || '';
  const period = thrPeriod(thr);
  if (period === 'days') return '（過去' + thr.days + '日の' + aggName + '）';
  if (period === 'month') return '（月ごとの' + aggName + '）';
  if (period === 'year') return '（年ごとの' + aggName + '）';
  return '';
}
function exprText(panel, thr) {
  return String(thr.formula || '') + periodSuffix(thr);
}
function fmtDateTime(d) { return d.getFullYear() + '/' + pad(d.getMonth() + 1) + '/' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()); }
/* v1.19: baseline a newly added threshold. If it is already exceeded at
   creation time, record the current period key in thr.baseKey so the
   pre-existing exceedance never notifies. Later exceedances (a new period
   key, or falling below and exceeding again in a later period) notify as
   usual. Thresholds created before v1.19 have no baseKey and are
   unaffected. */
function baselineThreshold(dash, panel, thr) {
  const r = evalThreshold(dash, panel, thr);
  thr.baseKey = (r && r.exceeded) ? r.periodKey : null;
}
function checkNotifications() {
  let changed = false;
  for (const dash of state.dashboards) {
    for (const panel of dash.panels) {
      if (!panel.notify) continue;
      for (const thr of panel.thresholds) {
        const r = evalThreshold(dash, panel, thr);
        if (!r || !r.exceeded) continue;
        const key = thr.id + '|' + r.periodKey;
        if (thr.baseKey && thr.baseKey === r.periodKey) continue;
        if (state.notifications.some(n => n.key === key)) continue;
        state.notifications.unshift({
          id: uid(), key, at: new Date().toISOString(),
          dashboardId: dash.id, panelId: panel.id,
          dashboardName: dash.name, panelName: panel.name,
          expr: exprText(panel, thr), current: r.current, threshold: thr.name
        });
        changed = true;
      }
    }
  }
  if (changed) save();
}
/* aggregated value of one series over the raw points inside the calendar period
   (month/year) that contains endD, counting only points up to endD. This is the
   "period so far" value: for 合算/件数 it grows as points accumulate within the
   period, for 最大/平均 it is the running max/average. null when no points yet. */
function periodSoFarValue(series, periodUnit, endD, agg) {
  const gk = bucketKey(endD, periodUnit);
  const vals = [];
  for (const pt of series.points) {
    const d = pdate(pt.at);
    if (d && d <= endD && bucketKey(d, periodUnit) === gk) vals.push(num(pt.value));
  }
  return aggValues(vals, agg);
}
/* per-tag values of every series in the panel, aligned to slotKeys, under a
   threshold's period setting: Map tag -> [number|null] (null = no value at
   that slot yet, e.g. before the first point of a month/year period).
   month/year uses the within-period aggregate accumulated from the period
   start up to each slot, resetting at every period boundary; days uses a
   rolling window ending at each slot; no period uses the aligned buckets. */
function thrSlotArrays(dash, panel, thr, slotKeys) {
  const period = thrPeriod(thr);
  const map = new Map();
  for (const sr of panel.series) {
    if (!sr.tag) continue;
    let arr;
    if (period === 'month' || period === 'year') {
      arr = slotKeys.map(k => periodSoFarValue(sr, period, bucketEnd(k, dash.unit), thr.agg));
    } else if (period === 'days') {
      arr = slotKeys.map(k => {
        const endD = bucketEnd(k, dash.unit);
        const from = new Date(endD.getTime() - Number(thr.days || 7) * 86400000);
        const vals = sr.points.map(pt => ({ d: pdate(pt.at), v: num(pt.value) })).filter(x => x.d && x.d > from && x.d <= endD).map(x => x.v);
        return aggValues(vals, thr.agg);
      });
    } else {
      arr = alignToSlots(seriesBuckets(dash, sr), slotKeys, sr.cumulative).map(b => b.value);
    }
    map.set(sr.tag, arr);
  }
  return map;
}
/* evaluate both sides of a parsed formula at every index of per-tag arrays.
   A tag with no value at an index counts as 0 for line drawing (as the old
   term lines did); a slot whose expression cannot be evaluated (e.g.
   division by zero) stays null and breaks the line. */
function formulaSides(arrays, parsed, count) {
  const left = [], right = parsed.rightConst === null ? [] : null;
  for (let i = 0; i < count; i++) {
    const resolve = tag => {
      const a = arrays.get(tag);
      if (!a) return null;
      const v = a[i];
      return v == null ? 0 : v;
    };
    left.push(evalAst(parsed.left, resolve));
    if (right) right.push(evalAst(parsed.right, resolve));
  }
  if (!left.some(v => v !== null)) return null;
  return { left: left.map(v => ({ value: v })), right: right ? right.map(v => ({ value: v })) : null };
}
function exprSlotSides(dash, panel, thr, parsed, slotKeys) {
  if (!parsed || parsed.error || !slotKeys || !slotKeys.length) return null;
  return formulaSides(thrSlotArrays(dash, panel, thr, slotKeys), parsed, slotKeys.length);
}
function bucketEnd(key, unit) {
  if (unit === 'minute') return new Date(key.replace(' ', 'T') + ':59');
  if (unit === 'hour') return new Date(key + ':59');
  if (unit === 'day') return new Date(key + 'T23:59');
  if (unit === 'month') { const p = key.split('-'); return new Date(Number(p[0]), Number(p[1]), 0, 23, 59); }
  return new Date(key + '-12-31T23:59');
}
function bucketStart(key, unit) {
  if (unit === 'minute') return new Date(key + ':00');
  if (unit === 'hour') return new Date(key + ':00:00');
  if (unit === 'day') return new Date(key + 'T00:00:00');
  if (unit === 'month') return new Date(key + '-01T00:00:00');
  return new Date(key + '-01-01T00:00:00');
}
function nextBucketDate(d, unit) {
  const n = new Date(d.getTime());
  if (unit === 'minute') n.setMinutes(n.getMinutes() + 1);
  else if (unit === 'hour') n.setHours(n.getHours() + 1);
  else if (unit === 'day') n.setDate(n.getDate() + 1);
  else if (unit === 'month') n.setMonth(n.getMonth() + 1);
  else n.setFullYear(n.getFullYear() + 1);
  return n;
}
/* every bucket key from the bucket containing startDate through the bucket containing endDate, equally spaced by unit */
const MAX_SLOTS = 5000;
function enumerateSlotKeys(startDate, endDate, unit) {
  const keys = [];
  const lastKey = bucketKey(endDate, unit);
  let cur = bucketStart(bucketKey(startDate, unit), unit);
  while (bucketKey(cur, unit) <= lastKey) {
    keys.push(bucketKey(cur, unit));
    if (keys.length > MAX_SLOTS) return null; /* too many slots: caller falls back to data keys */
    cur = nextBucketDate(cur, unit);
  }
  return keys;
}
/* align [{key,value}] buckets onto slotKeys: [{key, value}]. Missing slot -> 0 (filled, so lines connect through 0);
   cumulative series treat a missing slot as +0, i.e. they keep the running total (0 before the first data slot). */
function alignToSlots(buckets, slotKeys, cumulative) {
  const m = new Map(buckets.map(b => [b.key, b.value]));
  let last = 0;
  return slotKeys.map(k => {
    if (m.has(k)) { last = m.get(k); return { key: k, value: last }; }
    return { key: k, value: cumulative ? last : 0 };
  });
}
/* when the unit buckets in the display range exceed SLOT_LIMIT, the range is split into
   SLOT_LIMIT equal-width intervals and raw points are re-aggregated per interval */
const SLOT_LIMIT = 60;
function intervalSeriesValues(dash, series, startMs, width, count) {
  const per = Array.from({ length: count }, () => []);
  for (const pt of series.points) {
    const d = pdate(pt.at); if (!d) continue;
    if (!inRange(dash, d)) continue;
    let idx = Math.floor((d.getTime() - startMs) / width);
    if (idx < 0) idx = 0;
    if (idx >= count) idx = count - 1;
    per[idx].push(num(pt.value));
  }
  let run = 0;
  return per.map(vals => {
    const v = aggValues(vals, series.agg);
    if (v === null) return series.cumulative ? run : 0;
    if (series.cumulative) { run += v; return run; }
    return v;
  });
}
/* per-tag values over equal-width intervals (the >60-bucket mode), under a
   threshold's period setting: Map tag -> [number|null] */
function thrIntervalArrays(dash, panel, thr, startMs, width, count) {
  const period = thrPeriod(thr);
  const map = new Map();
  for (const sr of panel.series) {
    if (!sr.tag) continue;
    let arr;
    if (period === 'month' || period === 'year') {
      /* within-period aggregate accumulated up to each interval's end (the period is
         the one containing the interval's last instant), resetting at period boundaries */
      arr = Array.from({ length: count }, (_, i) => periodSoFarValue(sr, period, new Date(startMs + (i + 1) * width - 1), thr.agg));
    } else if (period === 'days') {
      /* rolling window of raw points ending at each interval end */
      arr = Array.from({ length: count }, (_, i) => {
        const endMs = startMs + (i + 1) * width;
        const from = endMs - Number(thr.days || 7) * 86400000;
        const vals = sr.points.map(pt => ({ d: pdate(pt.at), v: num(pt.value) })).filter(x => x.d && x.d.getTime() > from && x.d.getTime() <= endMs).map(x => x.v);
        return aggValues(vals, thr.agg);
      });
    } else {
      arr = intervalSeriesValues(dash, sr, startMs, width, count);
    }
    map.set(sr.tag, arr);
  }
  return map;
}
function exprIntervalSides(dash, panel, thr, parsed, startMs, width, count) {
  if (!parsed || parsed.error) return null;
  return formulaSides(thrIntervalArrays(dash, panel, thr, startMs, width, count), parsed, count);
}
function fmtIntervalLabel(d, spanMs) {
  const y = d.getFullYear(), mo = pad(d.getMonth() + 1), dd = pad(d.getDate()), h = pad(d.getHours()), mi = pad(d.getMinutes());
  if (spanMs >= 2 * 365 * 86400000) return y + '/' + mo;
  if (spanMs >= 60 * 86400000) return mo + '/' + dd;
  return mo + '/' + dd + ' ' + h + ':' + mi;
}

/* ---------------- charts (SVG) ---------------- */
const CW = 720, CH = 260, PL = 52, PR = 10, PT = 12, PB = 28;
function yScale(maxV) {
  let max = maxV > 0 ? maxV : 1;
  const pow = Math.pow(10, Math.floor(Math.log10(max)));
  let step = pow;
  for (const m of [1, 2, 2.5, 5, 10]) { if (pow * m >= max / 4) { step = pow * m; break; } step = pow * 10; }
  const top = Math.ceil(max / step) * step;
  const ticks = [];
  for (let v = 0; v <= top + 1e-9; v += step) ticks.push(Math.round(v * 100) / 100);
  return { top, ticks };
}
function axisSVG(scale, unitLabel) {
  const ih = CH - PT - PB;
  let s = '<g class="grid">';
  for (const t of scale.ticks) { const y = PT + ih - (t / scale.top) * ih; s += '<line x1="' + PL + '" y1="' + y + '" x2="' + (CW - PR) + '" y2="' + y + '"/>'; }
  s += '</g><g class="axis">';
  for (const t of scale.ticks) { const y = PT + ih - (t / scale.top) * ih; s += '<text x="' + (PL - 6) + '" y="' + (y + 4) + '" text-anchor="end">' + fmtNum(t) + '</text>'; }
  if (unitLabel) s += '<text x="' + (PL + 4) + '" y="' + (PT - 2) + '">' + esc(unitLabel) + '</text>';
  return s + '</g>';
}
let chartSeq = 0;
/* combined line/bar chart for a time-series panel.
   X axis: the display range is divided into equally spaced slots. Normally one slot per
   aggregation-unit bucket; if those exceed SLOT_LIMIT, the whole range is split into
   SLOT_LIMIT equal-width intervals and points are re-aggregated per interval.
   Missing slots are treated as 0: lines connect through the 0 points, bars have zero height,
   cumulative series add +0 and keep the running total. */
function tsChart(dash, panel) {
  const colors = COLOR_SETS[panel.colorSet] || COLOR_SETS[0];
  const lineBar = panel.series.filter(s => s.chart !== 'pie');
  const rawBuckets = lineBar.map(s => seriesBuckets(dash, s));
  const dataKeys = [];
  rawBuckets.forEach(bs => bs.forEach(b => dataKeys.push(b.key)));
  dataKeys.sort();
  /* slot range: dashboard range if set, otherwise oldest..newest data bucket */
  const r = rangeOf(dash);
  let startD = null, endD = null;
  if (dataKeys.length || r.start || r.end) {
    startD = r.start || (dataKeys.length ? bucketStart(dataKeys[0], dash.unit) : null);
    endD = r.end || (dataKeys.length ? bucketEnd(dataKeys[dataKeys.length - 1], dash.unit) : null);
    if (startD && endD && startD > endD) { startD = null; endD = null; }
  }
  const unitKeys = (startD && endD) ? enumerateSlotKeys(startD, endD, dash.unit) : null;
  const tagSet = panelTagSet(panel);
  const thrParsed = new Map(panel.thresholds.map(thr => [thr.id, parseFormula(thr.formula || '', tagSet)]));
  let labels = [], perSeries = lineBar.map(() => []), exprs = [];
  if (unitKeys && unitKeys.length <= SLOT_LIMIT) {
    /* one slot per aggregation-unit bucket */
    labels = unitKeys.map(k => bucketLabel(k, dash.unit));
    perSeries = lineBar.map((sr, si) => alignToSlots(rawBuckets[si], unitKeys, sr.cumulative));
    exprs = panel.thresholds.map(thr => {
      const sides = exprSlotSides(dash, panel, thr, thrParsed.get(thr.id), unitKeys);
      return sides ? { thr, left: sides.left, right: sides.right } : null;
    }).filter(Boolean);
  } else if (startD && endD) {
    /* too many unit buckets: split the whole range into SLOT_LIMIT equal intervals */
    const startMs = bucketStart(bucketKey(startD, dash.unit), dash.unit).getTime();
    const endMs = nextBucketDate(bucketStart(bucketKey(endD, dash.unit), dash.unit), dash.unit).getTime();
    const width = (endMs - startMs) / SLOT_LIMIT;
    const spanMs = endMs - startMs;
    labels = Array.from({ length: SLOT_LIMIT }, (_, i) => fmtIntervalLabel(new Date(startMs + i * width), spanMs));
    perSeries = lineBar.map(sr => intervalSeriesValues(dash, sr, startMs, width, SLOT_LIMIT).map(v => ({ value: v })));
    exprs = panel.thresholds.map(thr => {
      const sides = exprIntervalSides(dash, panel, thr, thrParsed.get(thr.id), startMs, width, SLOT_LIMIT);
      return sides ? { thr, left: sides.left, right: sides.right } : null;
    }).filter(Boolean);
  }
  let maxV = 0;
  perSeries.forEach(bs => bs.forEach(b => { if (b.value != null && b.value > maxV) maxV = b.value; }));
  exprs.forEach(x => {
    x.left.forEach(p => { if (p.value != null && p.value > maxV) maxV = p.value; });
    if (x.right) x.right.forEach(p => { if (p.value != null && p.value > maxV) maxV = p.value; });
  });
  panel.thresholds.forEach(thr => {
    const p = thrParsed.get(thr.id);
    if (p && !p.error && p.rightConst !== null && p.rightConst > maxV) maxV = p.rightConst;
  });
  const scale = yScale(maxV);
  const iw = CW - PL - PR, ih = CH - PT - PB;
  const slotW = labels.length ? iw / labels.length : iw;
  const X = i => PL + slotW * i + slotW / 2;
  const Y = v => PT + ih - (v / scale.top) * ih;
  const unitLabel = (lineBar.find(s => s.unit) || {}).unit || '';
  let s = '<svg viewBox="0 0 ' + CW + ' ' + CH + '" role="img">';
  s += axisSVG(scale, unitLabel);
  /* bars: slots without data have value 0, so their rect has zero height (position only) */
  const barSeriesIdx = lineBar.map((s2, i) => s2.chart === 'bar' ? i : -1).filter(i => i >= 0);
  barSeriesIdx.forEach((si, bi) => {
    const bw = Math.min(26, (slotW * 0.7) / Math.max(barSeriesIdx.length, 1));
    perSeries[si].forEach((b, i) => {
      if (b.value == null) return;
      const x = X(i) - (bw * barSeriesIdx.length) / 2 + bi * bw;
      s += '<rect x="' + x.toFixed(1) + '" y="' + Y(b.value).toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + Math.max(0, (PT + ih) - Y(b.value)).toFixed(1) + '" fill="' + colors[si % colors.length] + '"/>';
    });
  });
  /* lines: missing slots are filled with 0, so the polyline connects through the 0 points */
  lineBar.forEach((sr, si) => {
    if (sr.chart !== 'line') return;
    let seg = [];
    const flush = () => {
      if (seg.length > 1) s += '<polyline fill="none" stroke="' + colors[si % colors.length] + '" stroke-width="2.5" points="' + seg.map(p => p[0].toFixed(1) + ',' + p[1].toFixed(1)).join(' ') + '"/>';
      seg = [];
    };
    perSeries[si].forEach((b, i) => {
      if (b.value == null) { flush(); return; }
      const p = [X(i), Y(b.value)];
      seg.push(p);
      s += '<circle cx="' + p[0].toFixed(1) + '" cy="' + p[1].toFixed(1) + '" r="3.5" fill="' + colors[si % colors.length] + '"/>';
    });
    flush();
  });
  /* threshold lines: a horizontal line only when the formula's right side is
     a plain number; when the right side uses tags it is drawn as a line too */
  for (const thr of panel.thresholds) {
    const p = thrParsed.get(thr.id);
    if (!p || p.error || p.rightConst === null) continue;
    const y = Y(p.rightConst);
    s += '<line class="thr-line" x1="' + PL + '" y1="' + y + '" x2="' + (CW - PR) + '" y2="' + y + '"/>';
    s += '<text class="thr-label" x="' + (CW - PR) + '" y="' + (y - 5) + '" text-anchor="end">' + esc(thr.name) + '</text>';
  }
  for (const x of exprs) {
    const drawLine = (pts, cls) => {
      let seg = [];
      const flush = () => {
        if (seg.length > 1) s += '<polyline class="' + cls + '" points="' + seg.map(p => p[0].toFixed(1) + ',' + p[1].toFixed(1)).join(' ') + '"/>';
        seg = [];
      };
      pts.forEach((p, i) => {
        if (p.value == null) { flush(); return; }
        seg.push([X(i), Y(p.value)]);
      });
      flush();
    };
    drawLine(x.left, 'expr-line');
    if (x.right) drawLine(x.right, 'expr-line rhs');
  }
  /* x labels: thinned out so they never overflow */
  s += '<g class="axis">';
  const stepL = Math.max(1, Math.ceil(labels.length / 6));
  labels.forEach((lb, i) => { if (i % stepL === 0 || i === labels.length - 1) { const last = i === labels.length - 1 && labels.length > 1; s += '<text x="' + X(i) + '" y="' + (CH - 8) + '" text-anchor="' + (last ? 'end' : 'middle') + '">' + esc(lb) + '</text>'; } });
  s += '</g>';
  /* hover overlays: one zone per slot */
  labels.forEach((lb, i) => {
    const items = lineBar.map((sr, si) => { const b = perSeries[si][i]; return b && b.value != null ? { name: sr.name, value: b.value, color: colors[si % colors.length] } : null; }).filter(Boolean);
    s += '<rect class="hover-zone" x="' + (PL + slotW * i).toFixed(1) + '" y="' + PT + '" width="' + Math.max(1, slotW).toFixed(1) + '" height="' + ih + '" fill="transparent" data-tip="' + esc(JSON.stringify({ title: lb, items })) + '"/>';
  });
  s += '</svg>';
  const legend = lineBar.map((sr, si) => '<span class="li"><span class="dot" style="background:' + colors[si % colors.length] + '"></span>' + esc(sr.name) + '</span>').join('');
  return { svg: s, legend };
}
/* bar/line chart for one category series */
function catChart(panel, series) {
  const colors = COLOR_SETS[panel.colorSet] || COLOR_SETS[0];
  const data = seriesCats(series);
  const idx = panel.series.indexOf(series);
  const color = colors[idx % colors.length];
  let maxV = 0; data.forEach(d => { if (d.value > maxV) maxV = d.value; });
  const scale = yScale(maxV);
  const iw = CW - PL - PR, ih = CH - PT - PB;
  const Y = v => PT + ih - (v / scale.top) * ih;
  let s = '<svg viewBox="0 0 ' + CW + ' ' + CH + '" role="img">';
  s += axisSVG(scale, series.unit || '');
  const slot = data.length ? iw / data.length : iw;
  data.forEach((d, i) => {
    const cx = PL + slot * i + slot / 2;
    if (series.chart === 'line') { /* drawn below as polyline */ }
    else {
      const bw = Math.min(44, slot * 0.6);
      s += '<rect x="' + (cx - bw / 2) + '" y="' + Y(d.value) + '" width="' + bw + '" height="' + Math.max(0, (PT + ih) - Y(d.value)) + '" fill="' + color + '"/>';
    }
    s += '<rect class="hover-zone" x="' + (PL + slot * i) + '" y="' + PT + '" width="' + slot + '" height="' + ih + '" fill="transparent" data-tip="' + esc(JSON.stringify({ title: d.label, items: [{ name: series.name, value: d.value, color }] })) + '"/>';
  });
  if (series.chart === 'line' && data.length) {
    const pts = data.map((d, i) => [PL + slot * i + slot / 2, Y(d.value)]);
    if (pts.length > 1) s += '<polyline fill="none" stroke="' + color + '" stroke-width="2.5" points="' + pts.map(p => p[0].toFixed(1) + ',' + p[1].toFixed(1)).join(' ') + '"/>';
    pts.forEach(p => { s += '<circle cx="' + p[0] + '" cy="' + p[1] + '" r="3.5" fill="' + color + '"/>'; });
  }
  s += '<g class="axis">';
  const stepL = Math.max(1, Math.ceil(data.length / 8));
  data.forEach((d, i) => { if (i % stepL === 0) s += '<text x="' + (PL + slot * i + slot / 2) + '" y="' + (CH - 8) + '" text-anchor="middle">' + esc(d.label.length > 8 ? d.label.slice(0, 8) : d.label) + '</text>'; });
  s += '</g></svg>';
  return s;
}
/* pie chart: slices from 0 o'clock, clockwise, descending */
function pieChart(panel, entries, seriesName) {
  const colors = COLOR_SETS[panel.colorSet] || COLOR_SETS[0];
  const data = sortedDesc(entries.filter(e => e.value > 0));
  const total = data.reduce((a, b) => a + b.value, 0);
  if (!total) return { svg: '', legend: '' };
  const R = 100, CX = 110, CY = 110;
  let s = '<svg viewBox="0 0 220 220" role="img" style="max-width:240px;margin:0 auto;">';
  let ang = -Math.PI / 2;
  data.forEach((d, i) => {
    const frac = d.value / total;
    const a2 = ang + frac * Math.PI * 2;
    const large = frac > 0.5 ? 1 : 0;
    const x1 = CX + R * Math.cos(ang), y1 = CY + R * Math.sin(ang);
    const x2 = CX + R * Math.cos(a2), y2 = CY + R * Math.sin(a2);
    const color = colors[i % colors.length];
    if (data.length === 1) s += '<circle cx="' + CX + '" cy="' + CY + '" r="' + R + '" fill="' + color + '" data-tip="' + esc(JSON.stringify({ title: d.label, items: [{ name: seriesName || d.label, value: d.value, color }] })) + '"/>';
    else s += '<path d="M' + CX + ',' + CY + ' L' + x1.toFixed(1) + ',' + y1.toFixed(1) + ' A' + R + ',' + R + ' 0 ' + large + ' 1 ' + x2.toFixed(1) + ',' + y2.toFixed(1) + ' Z" fill="' + color + '" data-tip="' + esc(JSON.stringify({ title: d.label, items: [{ name: seriesName || d.label, value: d.value, color }] })) + '"/>';
    ang = a2;
  });
  s += '</svg>';
  const legend = data.map((d, i) => '<span class="li"><span class="dot" style="background:' + colors[i % colors.length] + '"></span>' + esc(d.label) + ' ' + fmtNum(Math.round(d.value / total * 1000) / 10) + '%</span>').join('');
  return { svg: s, legend, total };
}

/* ---------------- render ---------------- */
const $main = document.getElementById('main');
const $header = document.getElementById('header');
const $sidebar = document.getElementById('sidebar');
const $fab = document.getElementById('fab');
/* Icons: Lucide line SVG, matching the Space version (viewBox 24, fill none,
   stroke currentColor, strokeWidth 2, round caps/joins). No emoji/text glyphs. */
function lucide(paths, size) {
  return '<svg viewBox="0 0 24 24" width="' + size + '" height="' + size + '" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + paths + '</svg>';
}
const ICONS = {
  menu: lucide('<line x1="4" x2="20" y1="6" y2="6"/><line x1="4" x2="20" y1="12" y2="12"/><line x1="4" x2="20" y1="18" y2="18"/>', 24),
  dash: lucide('<rect width="7" height="9" x="3" y="3" rx="1"/><rect width="7" height="5" x="14" y="3" rx="1"/><rect width="7" height="9" x="14" y="12" rx="1"/><rect width="7" height="5" x="3" y="16" rx="1"/>', 24),
  bell: lucide('<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/>', 24),
  plusCircle: lucide('<circle cx="12" cy="12" r="10"/><path d="M8 12h8"/><path d="M12 8v8"/>', 24),
  gear: lucide('<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>', 24),
  star: lucide('<polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26"/>', 20),
  star24: lucide('<polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26"/>', 24),
  help: lucide('<circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><line x1="12" x2="12.01" y1="17" y2="17"/>', 24),
  pencil: lucide('<path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/><path d="M15 5l4 4"/>', 20),
  trash: lucide('<path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><line x1="10" x2="10" y1="11" y2="17"/><line x1="14" x2="14" y1="11" y2="17"/>', 20),
  chevUp: lucide('<path d="m18 15-6-6-6 6"/>', 16),
  chevDown: lucide('<path d="m6 9 6 6 6-6"/>', 16),
  chevDown20: lucide('<path d="m6 9 6 6 6-6"/>', 20),
  plus: lucide('<path d="M5 12h14"/><path d="M12 5v14"/>', 16),
  x: lucide('<path d="M18 6 6 18"/><path d="m6 6 12 12"/>', 16),
  pencil16: lucide('<path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/><path d="M15 5l4 4"/>', 16),
  check: lucide('<path d="M20 6 9 17l-5-5"/>', 16),
  home: lucide('<path d="m3 9 9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><polyline points="9 22 9 12 15 12 15 22"/>', 20),
  refresh: lucide('<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/>', 20),
  monitor: lucide('<rect width="20" height="14" x="2" y="3" rx="2"/><line x1="8" x2="16" y1="21" y2="21"/><line x1="12" x2="12" y1="17" y2="21"/>', 16),
  sun: lucide('<circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/>', 16),
  moon: lucide('<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>', 16),
  download: lucide('<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" x2="12" y1="15" y2="3"/>', 20),
  upload: lucide('<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" x2="12" y1="3" y2="15"/>', 20)
};
function renderSidebar() {
  const unread = state.notifications.filter(n => !n.read).length;
  $sidebar.className = sidebarOpen ? 'expanded' : '';
  $sidebar.innerHTML =
    '<button class="rail-btn" data-act="menu"><span class="ic">' + ICONS.menu + '</span><span class="lb">メニュー</span></button>' +
    '<button class="rail-btn' + (view === 'dashboard' || view === 'list' ? ' active' : '') + '" data-act="go-list"><span class="ic">' + ICONS.dash + '</span><span class="lb">ダッシュボード</span></button>' +
    '<button class="rail-btn' + (view === 'favorites' ? ' active' : '') + '" data-act="go-fav"><span class="ic">' + ICONS.star24 + '</span><span class="lb">お気に入り</span></button>' +
    '<button class="rail-btn' + (view === 'notifications' ? ' active' : '') + '" data-act="go-notif"><span class="ic">' + ICONS.bell + '</span><span class="lb">通知</span>' + (unread ? '<span class="badge">' + unread + '</span>' : '') + '</button>' +
    '<button class="rail-btn" data-act="quick-record"><span class="ic">' + ICONS.plusCircle + '</span><span class="lb">記録</span></button>' +
    '<div class="spacer"></div>' +
    '<button class="rail-btn' + (view === 'help' ? ' active' : '') + '" data-act="go-help"><span class="ic">' + ICONS.help + '</span><span class="lb">ヘルプ</span></button>' +
    '<button class="rail-btn' + (view === 'settings' ? ' active' : '') + '" data-act="go-settings"><span class="ic">' + ICONS.gear + '</span><span class="lb">設定</span></button>';
}
function renderHeader() {
  const dash = curDash();
  let title = 'なんでも統計';
  if (view === 'list') title = 'ダッシュボード';
  else if (view === 'favorites') title = 'お気に入り';
  else if (view === 'help') title = 'ヘルプ';
  else if (view === 'settings') title = '設定';
  else if (view === 'notifications') title = '通知';
  else if (dash) title = dash.name;
  let h = '<div class="hrow"><h1>' + esc(title) + '</h1>';
  if (view === 'dashboard' && dash) h += '<button class="hbtn' + (editMode ? ' primary' : '') + '" data-act="toggle-edit">' + (editMode ? ICONS.check + '保存' : ICONS.pencil16 + '編集') + '</button>';
  h += '</div>';
  if (view === 'dashboard' && dash) {
    h += '<div id="range-tab" class="' + (rangeOpen ? 'open' : '') + '">' +
      '<button id="range-head" data-act="toggle-range"><span class="rt">集計範囲</span><span class="rv">' + esc(rangeText(dash)) + '</span><span class="chev">' + ICONS.chevDown20 + '</span></button>' +
      '<div id="range-body"><div class="inner">' +
      '<div class="row unit-row"><label>集計単位</label><span class="unit-btns">' + UNITS.map(u => '<button class="chip' + (dash.unit === u[0] ? ' on' : '') + '" data-act="set-unit" data-v="' + u[0] + '">' + u[1] + '</button>').join('') + '</span></div>' +
      '<div class="row"><label>期間</label>' +
      '<button class="chip' + (dash.preset === 'all' && !dash.rangeStart && !dash.rangeEnd ? ' on' : '') + '" data-act="set-preset" data-v="all">全期間</button>' +
      '<button class="chip' + (dash.preset === '7' && !dash.rangeStart && !dash.rangeEnd ? ' on' : '') + '" data-act="set-preset" data-v="7">直近7日</button>' +
      '<button class="chip' + (dash.preset === '30' && !dash.rangeStart && !dash.rangeEnd ? ' on' : '') + '" data-act="set-preset" data-v="30">直近30日</button></div>' +
      '<div class="row range-row"><label>開始</label><input type="datetime-local" id="range-start" value="' + esc(dash.rangeStart || '') + '"><span class="range-spacer" aria-hidden="true"></span></div>' +
      '<div class="row range-row"><label>終了</label><input type="datetime-local" id="range-end" value="' + esc(dash.rangeEnd || '') + '">' +
      '<button class="chip clear-chip" data-act="clear-range">解除</button></div>' +
      '</div></div></div>';
  }
  $header.innerHTML = h;
  const rs = document.getElementById('range-start'), re = document.getElementById('range-end');
  /* Do NOT rebuild the header on range input changes: render() replaces the
     input element itself, which closes the native datetime picker mid-edit
     (iOS fires change while the picker is still open). Update the summary
     text in place and re-render only the main area. */
  const onRange = () => {
    dash.rangeStart = rs ? rs.value : '';
    dash.rangeEnd = re ? re.value : '';
    touch(dash);
    save();
    const rv = $header.querySelector('#range-head .rv');
    if (rv) rv.textContent = rangeText(dash);
    renderMain();
  };
  if (rs) rs.addEventListener('change', onRange);
  if (re) re.addEventListener('change', onRange);
}
function summaryHTML(dash, panel, series) {
  if (series.chart === 'pie') return '';
  let vals = [];
  if (panel.kind === 'ts') { const bs = seriesBuckets(dash, series); vals = bs.map(b => b.value); var latest = bs.length ? bs[bs.length - 1].value : null; }
  else { const cs = seriesCats(series); vals = cs.map(c => c.value); var latest = vals.length ? vals[vals.length - 1] : null; }
  if (!vals.length) return '';
  const sum = vals.reduce((a, b) => a + b, 0);
  const avg = sum / vals.length;
  const u = series.unit ? ' ' + esc(series.unit) : '';
  return '<div class="summary">' +
    '<span class="sv"><span class="sk">最新</span><b>' + fmtNum(latest) + '</b>' + u + '</span>' +
    '<span class="sv"><span class="sk">合計</span><b>' + fmtNum(sum) + '</b>' + u + '</span>' +
    '<span class="sv"><span class="sk">平均</span><b>' + fmtNum(avg) + '</b>' + u + '</span></div>';
}
function panelViewHTML(dash, panel) {
  let h = '<section class="panel" data-panel="' + panel.id + '">';
  h += '<div class="phead"><h2>' + esc(panel.name) + '</h2></div>';
  if (panel.notify) {
    for (const thr of panel.thresholds) {
      const r = evalThreshold(dash, panel, thr);
      if (r && r.exceeded) h += '<div class="banner">' + esc(thr.name) + '：' + esc(exprText(panel, thr)) + '（現在 ' + fmtNum(r.current) + '）</div>';
    }
  }
  if (panel.kind === 'ts') {
    const chart = tsChart(dash, panel);
    if (chart.svg && panel.series.some(s => s.chart !== 'pie')) { h += '<div class="chart-wrap">' + chart.svg + '</div><div class="legend">' + chart.legend + '</div>'; }
    for (const sr of panel.series) {
      h += '<div class="series-block"><div class="series-name">' + esc(sr.name) + '</div>';
      if (sr.chart === 'pie') {
        const pie = pieChart(panel, seriesBuckets(dash, sr).map(b => ({ label: bucketLabel(b.key, dash.unit), value: b.value })), sr.name);
        if (pie.svg) h += '<div class="chart-wrap">' + pie.svg + '</div><div class="legend">' + pie.legend + '</div><div class="summary"><span class="sv"><span class="sk">合計</span><b>' + fmtNum(pie.total) + '</b>' + (sr.unit ? ' ' + esc(sr.unit) : '') + '</span></div>';
      } else h += summaryHTML(dash, panel, sr);
      h += '</div>';
    }
  } else {
    for (const sr of panel.series) {
      h += '<div class="series-block"><div class="series-name">' + esc(sr.name) + '</div>';
      if (sr.chart === 'pie') {
        const pie = pieChart(panel, seriesCats(sr), sr.name);
        if (pie.svg) h += '<div class="chart-wrap">' + pie.svg + '</div><div class="legend">' + pie.legend + '</div><div class="summary"><span class="sv"><span class="sk">合計</span><b>' + fmtNum(pie.total) + '</b>' + (sr.unit ? ' ' + esc(sr.unit) : '') + '</span></div>';
      } else {
        h += '<div class="chart-wrap">' + catChart(panel, sr) + '</div>' + summaryHTML(dash, panel, sr);
      }
      h += '</div>';
    }
  }
  return h + '</section>';
}
function renderDashboard() {
  const dash = curDash();
  if (!dash) { $main.innerHTML = ''; return; }
  if (editMode) { $main.innerHTML = dash.panels.map(p => panelEditHTML(dash, p)).join('') + '<button class="add-dashed" data-act="add-panel">' + ICONS.plus + ' パネルを追加</button>'; }
  else $main.innerHTML = dash.panels.map(p => panelViewHTML(dash, p)).join('');
}
/* dashboards sorted by last update (newest first); favorites are NOT
   pinned to the top */
function sortedDashboards() { return state.dashboards.slice().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)); }
function dashRowHTML(d) {
  return '<div class="list-row" data-dash="' + d.id + '">' +
    '<button class="tool-btn fav' + (d.favorite ? ' on' : '') + '" data-act="fav" data-id="' + d.id + '" aria-label="お気に入り">' + ICONS.star + '</button>' +
    '<button class="nm" data-act="open-dash" data-id="' + d.id + '">' + esc(d.name) + '</button>' +
    '<button class="tool-btn" data-act="rename-dash" data-id="' + d.id + '">' + ICONS.pencil + '</button>' +
    '<button class="tool-btn danger" data-act="del-dash" data-id="' + d.id + '">' + ICONS.trash + '</button></div>';
}
function dashRowsHTML(list, emptyMsg) {
  if (!list.length) return '<div class="empty-note">' + esc(emptyMsg) + '</div>';
  return list.map(dashRowHTML).join('');
}
function filteredDashboards() {
  const q = listSearch.trim().toLowerCase();
  const sorted = sortedDashboards();
  return q ? sorted.filter(d => String(d.name || '').toLowerCase().includes(q)) : sorted;
}
function renderList() {
  let h = '<div class="sect">' +
    '<div class="search-row"><input type="search" id="dash-search" placeholder="ダッシュボードを検索" value="' + esc(listSearch) + '" autocomplete="off"></div>' +
    '<div id="dash-rows" class="rows-wrap">' + dashRowsHTML(filteredDashboards(), '該当するダッシュボードがありません') + '</div>' +
    '<button class="add-dashed" data-act="add-dash">' + ICONS.plus + ' ダッシュボードを追加</button></div>';
  $main.innerHTML = h;
}
function renderFavorites() {
  const favs = sortedDashboards().filter(d => d.favorite);
  $main.innerHTML = '<div class="sect"><div class="rows-wrap">' +
    dashRowsHTML(favs, 'お気に入りはまだありません') + '</div></div>';
}
function renderHelp() {
  const sec = (t, p) => '<div class="help-sec"><h3>' + t + '</h3><p>' + p + '</p></div>';
  $main.innerHTML = '<div class="sect">' +
    sec('ダッシュボードを作る', 'サイドバーのダッシュボード一覧で「ダッシュボードを追加」を押します。名前の左の星でお気に入りに登録でき、サイドバーの星からお気に入りだけを開けます。一覧は最終更新順です。') +
    sec('データを追加する', 'ダッシュボード右下の＋ボタンから、メトリクスを選んで日時と数値を入力します。カテゴリ型のメトリクスではカテゴリ名と数値を入力します。') +
    sec('グラフを編集する', '右上の「編集」から、パネルの追加や、メトリクス名・グラフの種類・単位・集計方法（合算／平均／最大／件数）・累積・色を変更できます。集計単位と期間は画面上の「集計範囲」で切り替えます。') +
    sec('閾値と通知', '編集画面のパネル下部で閾値を追加します。計算式はメトリクスのタグ（m1、m2…）を使い、例は「m1 &gt;= 3000」です。期間（過去N日／月ごと／年ごと）と期間内の集計方法も選べます。条件を満たすと通知が届き、サイドバーのベルの一覧から確認できます。通知は左スワイプで削除できます。') +
    '</div>';
}
function renderSettings() {
  $main.innerHTML = '<div class="sect">' +
    (isStandalone() ? '' : '<button class="big-btn" data-act="install">' + ICONS.home + 'ホームに追加</button>') +
    '<div class="cap">テーマ変更</div>' +
    '<div class="theme-row">' +
    '<button class="chip' + (state.theme === 'system' ? ' on' : '') + '" data-act="theme" data-v="system">' + ICONS.monitor + 'システム</button>' +
    '<button class="chip' + (state.theme === 'light' ? ' on' : '') + '" data-act="theme" data-v="light">' + ICONS.sun + 'ライト</button>' +
    '<button class="chip' + (state.theme === 'dark' ? ' on' : '') + '" data-act="theme" data-v="dark">' + ICONS.moon + 'ダーク</button></div>' +
    '<button class="big-btn" data-act="export">' + ICONS.download + 'データを書き出す</button>' +
    '<button class="big-btn" data-act="import">' + ICONS.upload + 'データを読み込む</button>' +
    '<input type="file" id="import-file" accept="application/json,.json" hidden>' +
    '<button class="big-btn" data-act="reload">' + ICONS.refresh + '更新</button>' +
    '<button class="big-btn danger-btn" data-act="wipe">' + ICONS.trash + 'すべてのデータを削除</button>' +
    '<div class="version">なんでも統計 ' + APP_VERSION + '</div></div>';
}
function renderNotifications() {
  let h = '<div class="sect">';
  for (const n of state.notifications) {
    const d = pdate(n.at);
    h += '<div class="notif-wrap"><div class="notif-del">' + ICONS.trash + '<span>削除</span></div>' +
      '<div class="notif" data-act="open-notif" data-id="' + n.id + '" role="button"><div class="nt">' + (d ? fmtDateTime(d) : '') + '</div>' +
      '<div class="nx">' + esc(n.dashboardName) + ' ・ ' + esc(n.panelName) + '</div>' +
      '<div class="nx">' + esc(n.expr) + '（現在 ' + fmtNum(num(n.current)) + '）</div></div></div>';
  }
  $main.innerHTML = h + '</div>';
}
function renderMain() {
  if (view === 'list') renderList();
  else if (view === 'favorites') renderFavorites();
  else if (view === 'help') renderHelp();
  else if (view === 'settings') renderSettings();
  else if (view === 'notifications') renderNotifications();
  else renderDashboard();
  const dash = curDash();
  $fab.hidden = !(view === 'dashboard' && dash && !editMode);
  bindTooltips();
}
function render() {
  renderSidebar();
  renderHeader();
  renderMain();
}

/* ---------------- edit mode ---------------- */
function optList(pairs, cur) { return pairs.map(p => '<option value="' + p[0] + '"' + (p[0] === cur ? ' selected' : '') + '>' + p[1] + '</option>').join(''); }
/* collapsible detail sections in the edit screen (UI state only, never saved) */
const uiOpen = { series: new Set(), thr: new Set() };
function commaNum(v) { const s = fmtNum(v); const parts = s.split('.'); parts[0] = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ','); return parts.join('.'); }
function seriesSummary(sr) {
  const chart = (CHARTS.find(c => c[0] === sr.chart) || [])[1] || sr.chart;
  const agg = (AGGS.find(a => a[0] === sr.agg) || [])[1] || sr.agg;
  const parts = [chart, sr.unit, agg];
  if (sr.cumulative) parts.push('累積');
  parts.push('データ' + sr.points.length + '件');
  return parts.filter(Boolean).join(' ・ ');
}
function exprText(node, panel) {
  if (!node) return '';
  if (node.t === 'num') return commaNum(node.v);
  if (node.t === 'tag') { const sr = panel.series.find(s => s.tag === node.v); return sr ? sr.name : node.v; }
  if (node.t === 'neg') return '-' + exprText(node.x, panel);
  if (node.t === 'bin') {
    const op = { '+': '＋', '-': '－', '*': '×', '/': '÷' }[node.op] || node.op;
    const L = node.l.t === 'bin' ? '（' + exprText(node.l, panel) + '）' : exprText(node.l, panel);
    const R = node.r.t === 'bin' ? '（' + exprText(node.r, panel) + '）' : exprText(node.r, panel);
    return L + op + R;
  }
  return '';
}
/* one-line natural-language summary of a threshold, shown while collapsed */
function thrSummary(panel, thr) {
  if (!String(thr.formula || '').trim()) return '計算式が未入力です';
  const parsed = parseFormula(thr.formula || '', panelTagSet(panel));
  if (!parsed || parsed.error) return '計算式を確認してください';
  const tp = thrPeriod(thr);
  const agg = (AGGS.find(a => a[0] === thr.agg) || [])[1] || '合算';
  let period = '';
  if (tp === 'days') period = '過去' + (thr.days || 7) + '日の';
  else if (tp === 'month') period = '月ごとの';
  else if (tp === 'year') period = '年ごとの';
  const unit = parsed.left.t === 'tag' ? ((panel.series.find(s => s.tag === parsed.left.v) || {}).unit || '') : '';
  const right = (parsed.rightConst != null ? commaNum(parsed.rightConst) : exprText(parsed.right, panel)) + unit;
  const cmpWord = { '>': 'を超えたら', '>=': '以上になったら', '<': '未満になったら', '<=': '以下になったら', '==': 'になったら' }[parsed.cmp] || '';
  const core = tp === 'none'
    ? exprText(parsed.left, panel) + 'が' + right + cmpWord
    : period + exprText(parsed.left, panel) + 'の' + agg + 'が' + right + cmpWord;
  return core + (panel.notify ? '通知する' : '通知はオフ');
}
function panelEditHTML(dash, panel) {
  const colors = COLOR_SETS;
  let h = '<section class="panel" data-panel="' + panel.id + '"><div class="phead">' +
    '<input class="name-input" type="text" data-pfield="name" data-pid="' + panel.id + '" value="' + esc(panel.name) + '">' +
    '<button class="tool-btn" data-act="panel-up" data-id="' + panel.id + '">' + ICONS.chevUp + '</button>' +
    '<button class="tool-btn" data-act="panel-down" data-id="' + panel.id + '">' + ICONS.chevDown + '</button>' +
    '<button class="tool-btn quiet danger" data-act="del-panel" data-id="' + panel.id + '">削除</button></div>';
  h += '<div class="colorset-row">' + colors.map((set, i) =>
    '<button class="colorset-btn' + (panel.colorSet === i ? ' on' : '') + '" data-act="set-colorset" data-pid="' + panel.id + '" data-v="' + i + '">' +
    set.slice(0, 2).map(c => '<span class="dot" style="background:' + c + '"></span>').join('') + '</button>').join('') + '</div>';
  h += '<div class="sec-label">メトリクス</div>';
  for (const sr of panel.series) h += seriesEditHTML(dash, panel, sr);
  h += '<button class="add-dashed" data-act="add-series" data-pid="' + panel.id + '">' + ICONS.plus + ' 新しいメトリクスを追加</button>';
  /* thresholds */
  h += '<div class="thr-sec"><div class="thead"><span class="tt">閾値</span><span>通知</span>' +
    '<label class="switch"><input type="checkbox" data-pfield="notify" data-pid="' + panel.id + '"' + (panel.notify ? ' checked' : '') + '><span class="tr"></span></label></div>';
  for (const thr of panel.thresholds) h += thrEditHTML(panel, thr);
  h += '<button class="add-dashed" data-act="add-thr" data-pid="' + panel.id + '">' + ICONS.plus + ' 閾値を追加</button></div>';
  return h + '</section>';
}
function seriesEditHTML(dash, panel, sr) {
  const open = uiOpen.series.has(sr.id);
  let h = '<div class="series-block' + (open ? ' open' : '') + '" data-series="' + sr.id + '"><div class="phead">' +
    (sr.tag ? '<span class="tag-chip" title="計算式で使うタグ">' + esc(sr.tag) + '</span>' : '') +
    '<input class="name-input" type="text" data-sfield="name" data-sid="' + sr.id + '" value="' + esc(sr.name) + '">' +
    '<button class="tool-btn mini toggle-btn" data-act="toggle-series" data-id="' + sr.id + '" aria-label="詳細を開閉">' + ICONS.chevDown + '</button></div>' +
    '<div class="sum-line">' + esc(seriesSummary(sr)) + '</div>';
  if (!open) return h + '</div>';
  h += '<div class="series-body"><div class="act-row">' +
    '<button class="tool-btn mini" data-act="series-up" data-id="' + sr.id + '">' + ICONS.chevUp + '</button>' +
    '<button class="tool-btn mini" data-act="series-down" data-id="' + sr.id + '">' + ICONS.chevDown + '</button>' +
    '<button class="tool-btn mini" data-act="dup-series" data-id="' + sr.id + '">複製</button>' +
    '<button class="tool-btn mini quiet danger" data-act="del-series" data-id="' + sr.id + '">削除</button></div>';
  h += '<div class="set-grid">' +
    '<label>グラフ<select data-sfield="chart" data-sid="' + sr.id + '">' + optList(CHARTS, sr.chart) + '</select></label>' +
    '<label>単位<input type="text" data-sfield="unit" data-sid="' + sr.id + '" value="' + esc(sr.unit) + '"></label>' +
    '<label>集計方法<select data-sfield="agg" data-sid="' + sr.id + '">' + optList(AGGS, sr.agg) + '</select></label>' +
    '<label class="checkline"><input type="checkbox" data-sfield="cumulative" data-sid="' + sr.id + '"' + (sr.cumulative ? ' checked' : '') + '>累積</label></div>';
  /* data rows (edit screen only) */
  const pts = sr.points.slice().sort((a, b) => String(a.at).localeCompare(String(b.at)));
  h += '<div class="rows-head"><span>データ</span><span class="cnt">' + pts.length + '件</span></div><div class="rows-box">';
  for (const pt of pts) {
    h += '<div class="drow">' +
      (panel.kind === 'ts'
        ? '<input type="datetime-local" data-ptfield="at" data-ptid="' + pt.id + '" data-sid="' + sr.id + '" value="' + esc(pt.at) + '">'
        : '<input type="text" data-ptfield="at" data-ptid="' + pt.id + '" data-sid="' + sr.id + '" value="' + esc(pt.at) + '">') +
      '<input type="number" step="any" data-ptfield="value" data-ptid="' + pt.id + '" data-sid="' + sr.id + '" value="' + esc(pt.value) + '">' +
      '<button class="del" data-act="del-point" data-sid="' + sr.id + '" data-id="' + pt.id + '">' + ICONS.x + '</button></div>';
  }
  return h + '</div></div></div>';
}
function thrEditHTML(panel, thr) {
  const open = uiOpen.thr.has(thr.id);
  let h = '<div class="thr-item' + (open ? ' open' : '') + '" data-thr="' + thr.id + '"><div class="trow trow-name">' +
    '<input type="text" data-tfield="name" data-tid="' + thr.id + '" value="' + esc(thr.name) + '">' +
    '<button class="tool-btn mini toggle-btn" data-act="toggle-thr" data-id="' + thr.id + '" aria-label="詳細を開閉">' + ICONS.chevDown + '</button></div>' +
    '<div class="sum-line">' + esc(thrSummary(panel, thr)) + '</div>';
  if (!open) return h + '</div>';
  h += '<div class="thr-body">';
  h += '<div class="trow"><label>計算式</label>' +
    '<input type="text" class="formula-input" data-tfield="formula" data-tid="' + thr.id + '" value="' + esc(thr.formula || '') + '" placeholder="(m1 + m2) >= 100" autocomplete="off" spellcheck="false"></div>';
  const parsed = parseFormula(thr.formula || '', panelTagSet(panel));
  if (parsed && parsed.error && String(thr.formula || '').trim()) h += '<div class="thr-error">' + esc(parsed.error) + '</div>';
  const tp = thrPeriod(thr);
  h += '<div class="trow"><label>期間</label><select data-tfield="periodType" data-tid="' + thr.id + '">' +
    optList([['none', 'なし'], ['days', '過去N日'], ['month', '月ごと'], ['year', '年ごと']], tp) + '</select></div>';
  if (tp === 'days') {
    h += '<div class="trow"><label>日数</label><input type="number" min="1" max="3650" data-tfield="days" data-tid="' + thr.id + '" value="' + esc(thr.days) + '"><span class="trow-note">日分を集計</span></div>';
  }
  if (tp !== 'none') h += '<div class="trow"><label>期間内の集計</label><select data-tfield="agg" data-tid="' + thr.id + '">' + optList(AGGS, thr.agg) + '</select></div>';
  h += '<div class="act-row"><button class="tool-btn mini quiet danger" data-act="del-thr" data-id="' + thr.id + '">削除</button></div>';
  return h + '</div></div>';
}

/* ---------------- modal / sheet ---------------- */
const $modal = document.getElementById('modal-root');
const $sheet = document.getElementById('sheet-root');
function closeOverlays() { $modal.innerHTML = ''; $sheet.innerHTML = ''; }
function openModal(html) { $modal.innerHTML = '<div class="overlay center" data-act-overlay="1"><div class="modal">' + html + '</div></div>'; }
function openSheet(html) { $sheet.innerHTML = '<div class="overlay" data-act-overlay="1"><div class="sheet">' + html + '</div></div>'; }
function confirmModal(msg, okLabel, onOk) {
  openModal('<h3>' + esc(msg) + '</h3><div class="row"><button class="btn" data-act="close-overlay">やめる</button><button class="btn danger" id="confirm-ok">' + esc(okLabel) + '</button></div>');
  document.getElementById('confirm-ok').addEventListener('click', () => { closeOverlays(); onOk(); });
}
function addDashboardModal() {
  openModal('<h3>ダッシュボードを追加</h3><label>名前<input type="text" id="m-dash-name"></label>' +
    '<div class="row"><button class="btn" data-act="close-overlay">やめる</button><button class="btn primary" id="m-dash-ok">追加</button></div>');
  document.getElementById('m-dash-ok').addEventListener('click', () => {
    const name = document.getElementById('m-dash-name').value.trim() || 'ダッシュボード';
    const d = newDashboard(name); state.dashboards.push(d); state.currentId = d.id; markOpened(d); save(); closeOverlays(); view = 'dashboard'; render();
  });
}
function addPanelModal(dash) {
  openModal('<h3>パネルを追加</h3><label>名前<input type="text" id="m-panel-name"></label>' +
    '<label>種類<select id="m-panel-kind"><option value="ts">時系列</option><option value="cat">カテゴリ</option></select></label>' +
    '<div class="row"><button class="btn" data-act="close-overlay">やめる</button><button class="btn primary" id="m-panel-ok">追加</button></div>');
  document.getElementById('m-panel-ok').addEventListener('click', () => {
    const name = document.getElementById('m-panel-name').value.trim() || 'パネル';
    dash.panels.push(newPanel(name, document.getElementById('m-panel-kind').value));
    touch(dash);
    save(); closeOverlays(); render();
  });
}
function addSeriesModal(panel) {
  openModal('<h3>メトリクスを追加</h3>' +
    '<label>名前<input type="text" id="m-s-name"></label>' +
    '<label>種類<select id="m-s-kind"><option value="ts"' + (panel.kind === 'ts' ? ' selected' : '') + '>時系列</option><option value="cat"' + (panel.kind === 'cat' ? ' selected' : '') + '>カテゴリ</option></select></label>' +
    '<label>グラフ<select id="m-s-chart">' + optList(CHARTS, 'line') + '</select></label>' +
    '<div class="row"><label>単位<input type="text" id="m-s-unit"></label>' +
    '<label>集計方法<select id="m-s-agg">' + optList(AGGS, 'sum') + '</select></label></div>' +
    '<label class="checkline"><input type="checkbox" id="m-s-cum">累積</label>' +
    '<div class="row"><button class="btn" data-act="close-overlay">やめる</button><button class="btn primary" id="m-s-ok">追加</button></div>');
  document.getElementById('m-s-ok').addEventListener('click', () => {
    panel.kind = document.getElementById('m-s-kind').value;
    const ns = newSeries({
      name: document.getElementById('m-s-name').value.trim() || 'メトリクス',
      chart: document.getElementById('m-s-chart').value,
      unit: document.getElementById('m-s-unit').value.trim(),
      agg: document.getElementById('m-s-agg').value,
      cumulative: document.getElementById('m-s-cum').checked
    });
    ns.tag = nextTag(panel);
    panel.series.push(ns);
    uiOpen.series.add(ns.id);
    const owner = findPanel(panel.id); if (owner) touch(owner.dash);
    save(); closeOverlays(); render();
  });
}
function addDataSheet(dash) {
  const opts = [];
  for (const p of dash.panels) for (const s of p.series) opts.push({ pid: p.id, sid: s.id, kind: p.kind, label: p.name + ' / ' + s.name });
  if (!opts.length) return;
  openSheet('<h3>データを追加</h3>' +
    '<label>メトリクス<select id="d-series">' + opts.map(o => '<option value="' + o.sid + '" data-kind="' + o.kind + '">' + esc(o.label) + '</option>').join('') + '</select></label>' +
    '<label id="d-at-wrap">日時<input type="datetime-local" id="d-at"></label>' +
    '<label>数値<input type="number" step="any" id="d-value"></label>' +
    '<div class="row"><button class="btn" data-act="close-overlay">やめる</button><button class="btn primary" id="d-ok">追加</button></div>');
  const sel = document.getElementById('d-series'), atWrap = document.getElementById('d-at-wrap');
  const syncKind = () => {
    const kind = sel.options[sel.selectedIndex].dataset.kind;
    if (kind === 'cat') atWrap.innerHTML = 'カテゴリ<input type="text" id="d-at">';
    else { atWrap.innerHTML = '日時<input type="datetime-local" id="d-at">'; const now = new Date(); document.getElementById('d-at').value = now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate()) + 'T' + pad(now.getHours()) + ':' + pad(now.getMinutes()); }
  };
  sel.addEventListener('change', syncKind); syncKind();
  document.getElementById('d-ok').addEventListener('click', () => {
    const f = findSeries(sel.value); if (!f) return;
    const at = document.getElementById('d-at').value;
    const val = document.getElementById('d-value').value;
    if (at === '' || val === '') return;
    f.series.points.push({ id: uid(), at, value: num(val) });
    touch(f.dash);
    save(); checkNotifications(); closeOverlays(); render();
  });
}

/* ---------------- tooltip ---------------- */
const $tip = document.getElementById('tooltip');
let tipTimer = null;
function showTip(x, y, data) {
  let h = '<div class="tt">' + esc(data.title) + '</div>';
  for (const it of data.items) h += '<div class="ti"><span class="dot" style="background:' + it.color + '"></span>' + esc(it.name) + '：' + fmtNum(num(it.value)) + '</div>';
  $tip.innerHTML = h; $tip.hidden = false;
  const r = $tip.getBoundingClientRect();
  $tip.style.left = Math.min(x + 12, window.innerWidth - r.width - 8) + 'px';
  $tip.style.top = Math.max(8, y - r.height - 10) + 'px';
  /* auto-dismiss after 3s; a new show resets the timer */
  if (tipTimer) clearTimeout(tipTimer);
  tipTimer = setTimeout(hideTip, 3000);
}
function hideTip() { if (tipTimer) { clearTimeout(tipTimer); tipTimer = null; } $tip.hidden = true; }
let tipTouchAt = 0, tipTouchX = 0, tipTouchY = 0;
function bindTooltips() {
  document.querySelectorAll('[data-tip]').forEach(el => {
    const data = JSON.parse(el.getAttribute('data-tip'));
    el.addEventListener('mousemove', e => {
      /* compatibility mouse events after a tap fire at the touch point;
         only a moved pointer counts as real mouse use */
      if (Math.abs(e.clientX - tipTouchX) > 2 || Math.abs(e.clientY - tipTouchY) > 2) tipTouchAt = 0;
      showTip(e.clientX, e.clientY, data);
    });
    el.addEventListener('mouseenter', e => showTip(e.clientX, e.clientY, data));
    el.addEventListener('mouseleave', () => {
      /* after a touch, browsers synthesize mouseleave right after the tap;
         ignore it and let the 3s auto-dismiss timer close the tooltip */
      if (Date.now() - tipTouchAt < 3000) return;
      hideTip();
    });
    el.addEventListener('touchstart', e => { const t = e.touches[0]; tipTouchAt = Date.now(); tipTouchX = t.clientX; tipTouchY = t.clientY; showTip(t.clientX, t.clientY, data); }, { passive: true });
  });
}

/* ---------------- theme ---------------- */
const mqDark = window.matchMedia('(prefers-color-scheme: dark)');
function applyTheme() {
  let t = state.theme;
  if (t === 'system') t = mqDark.matches ? 'dark' : 'light';
  document.documentElement.setAttribute('data-theme', t);
}
mqDark.addEventListener && mqDark.addEventListener('change', applyTheme);
window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); deferredInstall = e; });
function isStandalone() {
  return (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) || window.navigator.standalone === true;
}
const SHARE_ICON = '<span style="display:inline-flex;vertical-align:-3px;">' + lucide('<path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8"/><polyline points="16 6 12 2 8 6"/><line x1="12" x2="12" y1="2" y2="15"/>', 17) + '</span>';
function installGuide() {
  openSheet('<h3>ホームに追加</h3>' +
    '<div class="steps">' +
    '<div class="step"><span class="snum">1</span><span>共有ボタン ' + SHARE_ICON + ' をタップ</span></div>' +
    '<div class="step"><span class="snum">2</span><span>「ホーム画面に追加」を選ぶ</span></div>' +
    '</div>' +
    '<button class="btn" data-act="close-overlay">閉じる</button>');
}

/* ---------------- events ---------------- */
function move(arr, i, dir) { const j = i + dir; if (j < 0 || j >= arr.length) return; const t = arr[i]; arr[i] = arr[j]; arr[j] = t; }

/* ---------------- notification swipe-to-delete ---------------- */
/* Left swipe (touch or mouse drag) on a notification deletes it. A short
   movement stays a tap (open-notif); vertical movement scrolls the page
   (touch-action: pan-y keeps vertical panning native, and a mostly
   vertical drag cancels the swipe). */
const SWIPE_DELETE_DX = -80;
let swipe = null;
const swipeSuppress = { id: null, at: 0 };
document.addEventListener('pointerdown', e => {
  if (view !== 'notifications') return;
  const el = e.target.closest ? e.target.closest('.notif') : null;
  if (!el) return;
  swipe = { el, id: el.dataset.id, pid: e.pointerId, startX: e.clientX, startY: e.clientY, dx: 0, active: false };
});
document.addEventListener('pointermove', e => {
  if (!swipe || e.pointerId !== swipe.pid) return;
  const dx = e.clientX - swipe.startX, dy = e.clientY - swipe.startY;
  if (!swipe.active) {
    if (Math.abs(dy) > 10 && Math.abs(dy) >= Math.abs(dx)) { swipe = null; return; }
    if (dx > -8) return;
    swipe.active = true;
    swipe.el.classList.add('swiping');
  }
  swipe.dx = Math.min(0, dx);
  swipe.el.style.transform = 'translateX(' + swipe.dx + 'px)';
});
function endSwipe(e) {
  if (!swipe || e.pointerId !== swipe.pid) return;
  const s = swipe; swipe = null;
  const el = s.el;
  el.classList.remove('swiping');
  if (!s.active) return;
  swipeSuppress.id = s.id; swipeSuppress.at = Date.now();
  if (s.dx <= SWIPE_DELETE_DX) deleteNotif(el, s.id);
  else {
    el.classList.add('snap');
    el.style.transform = '';
    setTimeout(() => el.classList.remove('snap'), 300);
  }
}
document.addEventListener('pointerup', endSwipe);
document.addEventListener('pointercancel', endSwipe);
function deleteNotif(el, id) {
  const wrap = el.closest('.notif-wrap');
  el.classList.add('snap');
  el.style.transform = 'translateX(-110%)';
  if (wrap) {
    wrap.style.height = wrap.offsetHeight + 'px';
    requestAnimationFrame(() => { wrap.classList.add('removing'); wrap.style.height = '0px'; });
  }
  setTimeout(() => {
    state.notifications = state.notifications.filter(n => n.id !== id);
    save(); render();
  }, 280);
}
document.addEventListener('click', e => {
  if (e.target.classList && e.target.classList.contains('overlay')) { closeOverlays(); return; }
  const el = e.target.closest('[data-act]');
  if (!el) return;
  /* a click synthesized right after a swipe on the same notification is not a tap */
  if (el.dataset.act === 'open-notif' && swipeSuppress.id === el.dataset.id && Date.now() - swipeSuppress.at < 500) return;
  const act = el.dataset.act, id = el.dataset.id;
  const dash = curDash();
  switch (act) {
    case 'menu': sidebarOpen = !sidebarOpen; renderSidebar(); break;
    case 'go-list': view = 'list'; editMode = false; freshThr.clear(); sidebarOpen = false; render(); break;
    case 'go-fav': view = 'favorites'; editMode = false; sidebarOpen = false; render(); break;
    case 'go-help': view = 'help'; editMode = false; sidebarOpen = false; render(); break;
    case 'go-notif': view = 'notifications'; editMode = false; freshThr.clear(); sidebarOpen = false; state.notifications.forEach(n => n.read = true); save(); render(); break;
    case 'quick-record': {
      /* open the last opened dashboard (falling back to the most recently
         updated one) with its data-entry sheet already open */
      const target = state.dashboards.find(d => d.id === state.lastOpenedId) || sortedDashboards()[0] || null;
      editMode = false; freshThr.clear(); sidebarOpen = false;
      if (!target) { view = 'list'; render(); break; }
      state.currentId = target.id; markOpened(target); view = 'dashboard'; save(); render();
      addDataSheet(target);
      break;
    }
    case 'open-notif': {
      const n = state.notifications.find(x => x.id === id);
      if (!n) break;
      /* resolve the target dashboard: by stored ID, falling back to a name
         match for notifications recorded before IDs were stored */
      const target = (n.dashboardId && state.dashboards.find(d => d.id === n.dashboardId)) || state.dashboards.find(d => d.name === n.dashboardName) || null;
      if (!target) break;
      state.currentId = target.id; markOpened(target); view = 'dashboard'; editMode = false; sidebarOpen = false; save(); render();
      const panel = (n.panelId && target.panels.find(p => p.id === n.panelId)) || target.panels.find(p => p.name === n.panelName) || null;
      if (panel) {
        const sec = document.querySelector('section.panel[data-panel="' + panel.id + '"]');
        if (sec) { sec.scrollIntoView({ behavior: 'smooth', block: 'start' }); sec.classList.add('flash'); setTimeout(() => sec.classList.remove('flash'), 1600); }
      }
      break;
    }
    case 'go-settings': view = 'settings'; editMode = false; sidebarOpen = false; render(); break;
    case 'toggle-edit': editMode = !editMode; if (!editMode) freshThr.clear(); render(); break;
    case 'toggle-series': uiOpen.series.has(id) ? uiOpen.series.delete(id) : uiOpen.series.add(id); render(); break;
    case 'toggle-thr': uiOpen.thr.has(id) ? uiOpen.thr.delete(id) : uiOpen.thr.add(id); render(); break;
    case 'toggle-range': rangeOpen = !rangeOpen; renderHeader(); break;
    case 'set-unit': dash.unit = el.dataset.v; touch(dash); save(); render(); break;
    case 'set-preset': dash.preset = el.dataset.v; dash.rangeStart = ''; dash.rangeEnd = ''; touch(dash); save(); render(); break;
    case 'clear-range': dash.rangeStart = ''; dash.rangeEnd = ''; dash.preset = 'all'; touch(dash); save(); render(); break;
    case 'open-dash': state.currentId = id; state.lastOpenedId = id; view = 'dashboard'; editMode = false; freshThr.clear(); save(); render(); break;
    case 'fav': { const d = state.dashboards.find(d => d.id === id); if (d) { d.favorite = !d.favorite; save(); render(); } break; }
    case 'rename-dash': {
      const row = el.closest('.list-row'); const d = state.dashboards.find(d => d.id === id);
      if (row && d) {
        row.innerHTML = '<input type="text" id="rn-input" value="' + esc(d.name) + '" style="flex:1;"><button class="tool-btn" id="rn-ok">保存</button>';
        const inp = document.getElementById('rn-input'); inp.focus();
        document.getElementById('rn-ok').addEventListener('click', () => { d.name = inp.value.trim() || d.name; touch(d); save(); render(); });
      }
      break; }
    case 'del-dash': { const d = state.dashboards.find(d => d.id === id); if (d) confirmModal('ダッシュボード「' + d.name + '」を削除しますか？', '削除する', () => {
      state.dashboards = state.dashboards.filter(x => x.id !== id);
      if (state.currentId === id) state.currentId = state.dashboards[0] ? state.dashboards[0].id : null;
      if (state.lastOpenedId === id) state.lastOpenedId = state.currentId;
      save(); render(); }); break; }
    case 'add-dash': addDashboardModal(); break;
    case 'add-panel': if (dash) addPanelModal(dash); break;
    case 'panel-up': case 'panel-down': { if (dash) { const i = dash.panels.findIndex(p => p.id === id); move(dash.panels, i, act === 'panel-up' ? -1 : 1); touch(dash); save(); render(); } break; }
    case 'del-panel': if (dash) { const f = findPanel(id); if (f) confirmModal('パネル「' + f.panel.name + '」を削除しますか？', '削除する', () => { dash.panels = dash.panels.filter(p => p.id !== id); touch(dash); save(); render(); }); } break;
    case 'set-colorset': { const f = findPanel(el.dataset.pid); if (f) { f.panel.colorSet = Number(el.dataset.v); touch(f.dash); save(); render(); } break; }
    case 'add-series': { const f = findPanel(el.dataset.pid); if (f) addSeriesModal(f.panel); break; }
    case 'series-up': case 'series-down': { const f = findSeries(id); if (f) { const i = f.panel.series.findIndex(s => s.id === id); move(f.panel.series, i, act === 'series-up' ? -1 : 1); touch(f.dash); save(); render(); } break; }
    case 'dup-series': { const f = findSeries(id); if (f) { const c = JSON.parse(JSON.stringify(f.series)); c.id = uid(); c.tag = nextTag(f.panel); c.points = c.points.map(p => Object.assign({}, p, { id: uid() })); f.panel.series.splice(f.panel.series.findIndex(s => s.id === id) + 1, 0, c); touch(f.dash); save(); render(); } break; }
    case 'del-series': { const f = findSeries(id); if (f) confirmModal('メトリクス「' + f.series.name + '」を削除しますか？', '削除する', () => { f.panel.series = f.panel.series.filter(s => s.id !== id); touch(f.dash); save(); render(); }); break; }
    case 'del-point': { const f = findSeries(el.dataset.sid); if (f) { f.series.points = f.series.points.filter(p => p.id !== id); touch(f.dash); save(); checkNotifications(); render(); } break; }
    case 'add-thr': { const f = findPanel(el.dataset.pid); if (f) { const t = newThreshold(f.panel); f.panel.thresholds.push(t); baselineThreshold(f.dash, f.panel, t); freshThr.add(t.id); uiOpen.thr.add(t.id); touch(f.dash); save(); render(); } break; }
    case 'del-thr': { const f = thrOwner(id); if (f) confirmModal('閾値「' + f.thr.name + '」を削除しますか？', '削除する', () => { for (const d of state.dashboards) for (const p of d.panels) p.thresholds = p.thresholds.filter(t => t.id !== id); touch(f.dash); save(); render(); }); break; }
    case 'install': if (deferredInstall) { deferredInstall.prompt(); deferredInstall = null; } else { installGuide(); } break;
    case 'theme': state.theme = el.dataset.v; save(); applyTheme(); render(); break;
    case 'export': exportBackup(); break;
    case 'import': { const f = document.getElementById('import-file'); if (f) f.click(); break; }
    case 'reload': location.reload(); break;
    case 'wipe': confirmModal('すべてのデータを削除しますか？', '削除する', () => { state.dashboards = []; state.notifications = []; state.currentId = null; state.lastOpenedId = null; editMode = false; save(); view = 'list'; render(); }); break;
    case 'close-overlay': closeOverlays(); break;
  }
});
function thrOwner(tid) { for (const d of state.dashboards) for (const p of d.panels) { const t = p.thresholds.find(t => t.id === tid); if (t) return { dash: d, panel: p, thr: t }; } return null; }
$fab.addEventListener('click', () => { const dash = curDash(); if (dash) addDataSheet(dash); });

document.addEventListener('change', e => {
  const el = e.target;
  if (el.id === 'import-file') { if (el.files && el.files[0]) importBackupFile(el.files[0]); el.value = ''; return; }
  if (el.dataset.pfield) {
    const f = findPanel(el.dataset.pid); if (!f) return;
    if (el.dataset.pfield === 'name') f.panel.name = el.value.trim() || f.panel.name;
    if (el.dataset.pfield === 'notify') f.panel.notify = el.checked;
    touch(f.dash);
    save(); checkNotifications(); render(); return;
  }
  if (el.dataset.sfield) {
    const f = findSeries(el.dataset.sid); if (!f) return;
    const k = el.dataset.sfield;
    if (k === 'cumulative') f.series.cumulative = el.checked;
    else if (k === 'name') f.series.name = el.value.trim() || f.series.name;
    else f.series[k] = el.value;
    touch(f.dash);
    save(); checkNotifications(); render(); return;
  }
  if (el.dataset.ptfield) {
    const f = findSeries(el.dataset.sid); if (!f) return;
    const pt = f.series.points.find(p => p.id === el.dataset.ptid); if (!pt) return;
    if (el.dataset.ptfield === 'value') pt.value = num(el.value); else pt.at = el.value;
    touch(f.dash);
    save(); checkNotifications(); render(); return;
  }
  if (el.dataset.tfield) {
    const f = thrOwner(el.dataset.tid); if (!f) return;
    const k = el.dataset.tfield;
    if (k === 'days') f.thr[k] = num(el.value);
    else f.thr[k] = el.value;
    /* a threshold added in this edit session stays baselined while it is
       being edited, so changing its formula/period on the edit screen does
       not fire a notification for an already-exceeded state */
    if (freshThr.has(f.thr.id)) baselineThreshold(f.dash, f.panel, f.thr);
    touch(f.dash);
    save(); checkNotifications(); render(); return;
  }
});
document.addEventListener('keydown', e => {
  if (e.key === 'Enter' && e.target.matches && e.target.matches('input')) { e.target.blur(); }
});
/* dashboard search: re-render only the rows so the input keeps focus */
document.addEventListener('input', e => {
  if (e.target.id !== 'dash-search') return;
  listSearch = e.target.value;
  const rows = document.getElementById('dash-rows');
  if (rows) rows.innerHTML = dashRowsHTML(filteredDashboards(), '該当するダッシュボードがありません');
});

/* ---------------- init ---------------- */
/* persist load-time normalization at once (metric tags, threshold period
   canonicalization, legacy threshold -> formula migration) */
save();
applyTheme();
if (!curDash()) view = 'list';
/* the dashboard shown at launch counts as the last opened one */
const bootDash = curDash();
if (bootDash && state.lastOpenedId !== bootDash.id) { markOpened(bootDash); save(); }
checkNotifications();
render();
