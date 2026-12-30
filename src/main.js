import {workspaceWidths} from './js/workspace-layout.js';
import { definedEnvironmentNames } from './js/environment-input.js';
/**
 * TeXora renderer entry: boot, layout, documents, build pipeline, panels.
 */
import { ctx } from './js/ctx.js';
import { openOverleaf, openOverleafSettings } from './js/overleaf-ui.js';
import { playOverleafTransition } from './js/overleaf-transition.js';
import { openUpdateDownload } from './js/external-links.js';
import { enumLabelEdit } from './js/live-math.js';
import { packageInsertion } from './js/code-blocks.js';
import { projectOutline } from './js/project-outline.js';
import { EditorController, monaco, clearMathPreviewCache } from './js/editor.js';
import { PreviewController } from './js/preview.js';
import { texHealth } from './js/tex-health.js';
import { detectProjectEngine } from './js/engine-detect.js';
import { Sidebar } from './js/sidebar.js';
import { createCommands } from './js/commands.js';
import { createRibbon } from './js/ribbon.js';
import { setLanguage } from './js/i18n.js';
import { toggleSize } from './js/format-toggle.js';
import { initTooltips } from './js/tooltip.js';
import { createDialogs } from './js/dialogs.js';
import { createSettingsUI } from './js/settings-ui.js';
import { createAI } from './js/ai.js';
import { parseBib } from './js/bib.js';
import { beautify, normalizePunctuation, applyDisplayStyle, splitLines, ENVIRONMENTS } from './js/latex.js';
import { renderMarkdown } from './js/markdown.js';
import { parseFindQuery, computeFindMatches, computeSingleReplacement, computeReplaceAll } from './js/find-engine.js';
import {
  $, $$, el, icon, escapeHtml, toast, joinPath, baseName, extOf, relPath, isPathInside, debounce, clamp, textStats, formatBytes, copyText, openMenu, openPopover, fileIcon } from './js/util.js';

const api = window.texora;
ctx.api = api;

const INSTALLABLE_TEX_FILE_RE = /\.(?:sty|cls|def|cfg|fd|bbx|cbx|lbx|dbx|bst|clo|lco|dfu|enc|map|tfm|vf|pfb|pfa|mf|ist|lua)$/i;
const ENCODING_CHOICES = [
  ['utf-8', 'UTF-8'],
  ['gb18030', 'GB18030 / GBK'],
  ['big5', 'Big5'],
  ['shift_jis', 'Shift-JIS'],
  ['euc-jp', 'EUC-JP'],
  ['euc-kr', 'EUC-KR'],
  ['windows-1252', 'Windows-1252 / Latin-1'],
  ['utf-16le', 'UTF-16 LE'],
  ['utf-16be', 'UTF-16 BE']
];
let promptedShellEscapeProjects = new Set();

let info = null;
let mdMode = false;
let autosaveTimers = new Map();
let liveTimer = null;
let problemsTab = 'all';
let problemsOpen = false;
let problemCursor = -1;
const pendingExternalPaths = new Set();
const externalConflicts = new Map();
const promptedMissingFiles = new Set();
let installPromptOpen = false;
let lastPages = [];
let buildStartedAt = 0;
let dirtyStatusTimer = null;
let buildPreparing = false;
let pendingBuild = null; // options of a build asked for while another one was running
let currentBuild = null; // { opts, revision } of the running build
let editRevision = 0; // counts edits, to tell whether a finished build is already out of date

/* --------------------------------------------------------------------- boot */
async function bootPdfPopout() {
  document.body.classList.add('pdf-popout-mode');
  ctx.state.isPdfPopout = true;
  info = await api.info();
  document.documentElement.dataset.platform = info.platform;
  ctx.state.settings = info.settings;
  ctx.state.theme = resolveTheme(info.settings.appearance.theme);
  applyAppearance({ initial: true });
  setLanguage(info.settings.general?.language);

  ctx.preview = new PreviewController();
  ctx.preview.init();
  ctx.commands = createCommands();
  initTooltips();

  const applyPdfPayload = async (payload) => {
    if (!payload?.file) return;
    ctx.state.overleafLive = { ...(ctx.state.overleafLive || {}), active: Boolean(payload.overleafLive) };
    if (payload.title) document.title = payload.title;
    $('#previewPane')?.classList.remove('collapsed');
    await ctx.preview.openPdf(payload.file, {
      identity: payload.identity || payload.file,
      standalone: Boolean(payload.standalone),
      at: payload.at || Date.now()
    });
  };

  api.pdf.onPopoutUpdate?.((payload) => { void applyPdfPayload(payload); });
  api.pdf.onPopoutFlash?.((target) => {
    if (target?.page) ctx.preview.flashAt(target.page, target.x, target.y, target.height || 12, target.width || 0);
  });
  api.settings.onChange?.((next) => {
    ctx.state.settings = next;
    applyAppearance();
  });

  for (const btn of $$('#previewPane [data-cmd]')) {
    btn.addEventListener('click', () => ctx.cmd(btn.dataset.cmd));
  }
  window.addEventListener('resize', () => ctx.preview.relayout());

  const initial = await api.pdf.popoutState?.().catch(() => null);
  if (initial?.pdf?.file) await applyPdfPayload(initial.pdf);
  requestAnimationFrame(() => document.body.classList.add('ready'));
}

async function boot() {
  if (new URLSearchParams(window.location.search).get('pdfPopout') === '1') {
    await bootPdfPopout();
    return;
  }
  info = await api.info();
  document.documentElement.dataset.platform = info.platform;
  ctx.state.settings = info.settings;
  ctx.state.capture = { ...info.capture, version: info.version };
  ctx.state.theme = resolveTheme(info.settings.appearance.theme);
  applyAppearance({ initial: true });
  setLanguage(info.settings.general?.language);

  // controllers
  ctx.editor = new EditorController();
  ctx.editor.init($('#editorHost'));
  ctx.preview = new PreviewController();
  ctx.preview.init();
  ctx.sidebar = new Sidebar();
  ctx.sidebar.init();
  ctx.dialogs = createDialogs();
  ctx.settingsUI = createSettingsUI();
  ctx.commands = createCommands();
  ctx.ribbon = createRibbon();
  ctx.ribbon.init();
  initTooltips();
  ctx.ai = createAI();

  wireWindowControls();
  wireTitlebar();
  $('#overleafBtn').addEventListener('click', openOverleaf);
  $('#overleafSettingsBtn')?.addEventListener('click', openOverleafSettings);
  $('#sbEngine')?.addEventListener('click', () => {
    if (ctx.state.overleafLive?.active) openOverleafSettings();
  });
  wireSplitters();
  wireStatusbar();
  wireFindBar();
  wireProblems();
  wireShortcutsExtras();
  wireIpc();
  let openQueue=Promise.resolve();
  api.onOpenTarget(file=>{openQueue=openQueue.then(()=>openTarget(file)).catch(err=>toast({type:'error',title:'打开失败',body:err.message}));});
  document.addEventListener('dragover',e=>{if(e.dataTransfer?.types.includes('Files'))e.preventDefault();});
  document.addEventListener('drop',e=>{
    if(!e.dataTransfer?.files.length)return;e.preventDefault();
    for(const file of e.dataTransfer.files){const target=api.droppedPath(file);if(target)openQueue=openQueue.then(()=>openTarget(target)).catch(error=>toast({type:'error',title:'打开失败',body:error.message}));}
  });
  document.addEventListener('click',event=>{const link=event.target.closest('.markdown-body a,.md-preview a');if(link){event.preventDefault();if(/^(https?:|mailto:)/i.test(link.getAttribute('href')||''))api.openExternal(link.getAttribute('href'));}});
  window.matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => {
    if (ctx.state.settings?.appearance?.theme === 'system') applyAppearance();
  });

  const proj = info.initialProject || {};
  if (proj.root) {
    ctx.state.project = { ...proj };
    await onProjectOpened(proj, { openRoot: true, silent: true });
  } else {
    renderTabs();
    renderEmptyRecent(proj.recent || []);
    setEmptyState(true);
  }
  updateStats();

  // background environment discovery
  refreshTexInfo();
  ctx.state.fonts = (info.settings.tex.fonts ? [] : []);
  api.tex.fonts().then((res) => (ctx.state.fonts = res.fonts || [])).catch(() => {});
  api.systemFonts().then((res) => (ctx.state.systemFonts = res.fonts || [])).catch(() => {});
  loadPackages();
  api.project.onFsChange((payload) => onExternalChange(payload));
  api.overleaf?.onLiveEvent?.((event) => onOverleafLiveEvent(event));
  api.pdf?.onPopoutGoto?.((loc) => { if (loc?.file) void gotoLocation(loc); });
  $('#sbOverleafUsers')?.addEventListener('click', () => {
    const users = (ctx.state.overleafLive?.users || []).filter((u) => !u.isSelf);
    const items = users.length
      ? [{ group: '在线协作者（点击跳转到对方位置）' }, ...users.map((u) => ({
          label: `${u.name}${u.fileName ? ` · ${u.fileName}:${(u.row || 0) + 1}` : ' · 尚未定位文档'}`,
          icon: 'target',
          onClick: () => {
            if (u.path) void openDocument(u.path, { line: (u.row || 0) + 1, column: (u.column || 0) + 1, flash: true });
            else toast({ type: 'info', title: u.name, body: '对方尚未定位到具体文档，待其点击编辑器后即可跳转。' });
          }
        }))]
      : [{ group: '当前仅你一人在线' }];
    openMenu($('#sbOverleafUsers'), items, { align: 'left', minWidth: 260 });
  });

  if (info.capture?.enabled) await applyCaptureView();

  window.__texora = ctx;
  if(info.initialFile)await openDocument(info.initialFile,{silent:true});
  for(const target of await api.takeOpenTargets())await openTarget(target);
  api.ready();
  if (info.settings.appearance.uiStyle !== 'endfield' && !info.capture?.enabled && !info.secondary) {
    toast({title:'推荐使用 Endfield 主题风格', timeout:10000, onClick:() => {
      ctx.settingsUI.open('appearance');
      const control = document.querySelector('[data-setting="appearance.uiStyle"]');
      control?.scrollIntoView({block:'center'});
      control?.focus();
    }});
  }
  if (info.credentialIssue === 'locked') {
    toast({ type: 'warn', title: '无法读取已保存的 API Key', body: '系统凭据服务不可用或已变更，请在 AI 设置中重新填写', timeout: 12000, onClick: () => ctx.settingsUI.open('ai') });
  } else if (info.credentialIssue === 'session') {
    toast({ type: 'warn', title: 'API Key 仅在本次运行中有效', body: '系统凭据加密不可用，无法安全保存到磁盘', timeout: 12000 });
  }
  setTimeout(() => {
    const g = ctx.state.settings?.general || {};
    if (g.autoCheckUpdates !== false && Date.now() - Number(g.lastUpdateCheck || 0) > 24 * 3600 * 1000) {
      checkUpdates(false);
    }
  }, 5000);
  requestAnimationFrame(() => document.body.classList.add('ready'));
}

function resolveTheme(pref) {
  if (pref === 'system') {
    return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  }
  return pref === 'light' ? 'light' : 'dark';
}

function applyAppearance({ initial = false } = {}) {
  const s = ctx.state.settings;
  const theme = resolveTheme(s.appearance.theme);
  ctx.state.theme = theme;
  document.documentElement.setAttribute('data-theme', theme);
  document.documentElement.dataset.style = s.appearance.uiStyle === 'endfield' ? 'endfield' : 'studio';
  document.documentElement.dataset.efVariant = 'standard';
  // 2.0.1 stored 'cyan'; its nearest accent in the current set is ice.
  const efAccent = s.appearance.endfieldColor === 'cyan' ? 'ice' : s.appearance.endfieldColor;
  document.documentElement.dataset.efAccent = ['yellow', 'lime', 'ice', 'amber'].includes(efAccent) ? efAccent : 'yellow';
  // Studio presets include whole palettes; preserve the saved choice outside
  // Endfield's cascade, then restore it when switching back to Studio.
  if (s.appearance.uiStyle === 'endfield') document.documentElement.removeAttribute('data-accent');
  else document.documentElement.setAttribute('data-accent', s.appearance.accent || 'blue');
  document.documentElement.toggleAttribute('data-compact', !!s.appearance.compact);
  document.documentElement.setAttribute('data-reduce-motion', s.appearance.reduceMotion ? '1' : '0');
  scheduleWorkspaceLayout();
  let custom = document.getElementById('texora-custom-css');
  if (!custom) {
    custom = document.createElement('style');
    custom.id = 'texora-custom-css';
    document.head.appendChild(custom);
  }
  custom.textContent = s.appearance.customCss || '';
  api.theme.native(theme === 'dark');
  if (initial) api.window.setZoom?.((s.appearance.uiScale || 100) / 100);
  else api.window.setZoom?.((s.appearance.uiScale || 100) / 100);
  ctx.editor?.applySettings();
  ctx.preview?.applyInvert();
}

/* ---------------------------------------------------------------- window ui */
function wireWindowControls() {
  $('#winMin').addEventListener('click', () => api.window.minimize());
  $('#winMax').addEventListener('click', () => api.window.toggleMaximize());
  $('#winClose').addEventListener('click', () => api.window.close());
  api.window.onState(({ maximized }) => {
    const use = $('#winMax');
    if (use) use.innerHTML = icon(maximized ? 'restore' : 'maximize');
    scheduleWorkspaceLayout();
  });
  $('.titlebar').addEventListener('dblclick', (e) => {
    if (e.target.closest('button, .cmdk, .project-pill')) return;
    api.window.toggleMaximize();
  });
  $('#themeToggle').addEventListener('click', () => ctx.cmd('view.toggleTheme'));
  $('#updateBtn').addEventListener('click', async () => { const btn=$('#updateBtn');if(btn.disabled)return;btn.disabled=true;try{await checkUpdates(true);}finally{btn.disabled=false;} });
  $('#settingsBtn').addEventListener('click', () => ctx.cmd('settings.open'));
  $('#commandBar').addEventListener('click', () => ctx.commands.openPalette());
  $('#brand').addEventListener('click', () => ctx.cmd('view.sidebar', 'files'));
}

function wireTitlebar() {
  const pill = $('#projectPill');
  pill.addEventListener('click', () => {
    const recent = (ctx.state.project.recent || []).slice(0, 8);
    const items = [
      { label: '打开文件夹…', icon: 'folder', key: 'Ctrl+O', onClick: () => ctx.cmd('project.open') },
      { label: '在新窗口打开项目…', icon: 'external', key: 'Ctrl+Alt+O', onClick: () => ctx.cmd('project.openInNewWindow') },
      { label: '新建窗口', icon: 'plus', key: 'Ctrl+Shift+N', onClick: () => ctx.cmd('window.new') },
      { separator: true },
      { label: '新建文档…', icon: 'plus', key: 'Ctrl+N', onClick: () => ctx.cmd('project.new') },
      { label: '模板中心', icon: 'layers', onClick: () => ctx.cmd('templates.open') }
    ];
    if (recent.length) {
      items.push({ separator: true }, { group: ctx.state.project.root ? '最近项目（Ctrl / ⌘ + 点击在新窗口打开）' : '最近项目' });
      for (const r of recent) {
        items.push({
          label: r.name || baseName(r.path),
          icon: 'folder',
          tooltip: r.path,
          onClick: (event) => openRecentProject(r.path, event)
        });
      }
    }
    if (ctx.state.project.root) {
      items.push({ separator: true }, { label: '在资源管理器中显示', icon: 'external', onClick: () => api.showItemInFolder(ctx.state.project.root) });
      items.push({ label: '关闭项目', icon: 'close', onClick: () => ctx.cmd('project.close') });
    }
    openMenu(pill, items, { align: 'left', minWidth: 260 });
  });
  $('#sbRootFile').addEventListener('click', () => chooseRootFile());
}

function updateDocumentMetaStatus(doc) {
  const encEl = $('.sb-encoding');
  const eolEl = $('.sb-eol');
  if (encEl) {
    const enc = (doc?.encoding || 'utf-8').toUpperCase() + (doc?.bom ? ' (BOM)' : '');
    encEl.textContent = enc;
    encEl.title = '当前文件编码 · 点击切换重新读取或转换保存';
    encEl.style.cursor = doc && !doc.isOverleafLive ? 'pointer' : '';
  }
  if (eolEl) {
    eolEl.textContent = doc?.eol || 'LF';
  }
}

function chooseDocumentEncoding(anchor) {
  const doc = ctx.state.docs.get(ctx.state.activePath);
  if (!doc || doc.isOverleafLive) return;
  const current = (doc.encoding || 'utf-8').toLowerCase();
  const items = [
    { group: '使用指定编码重新读取' },
    ...ENCODING_CHOICES.map(([enc, label]) => ({
      label,
      checked: current === enc,
      onClick: async () => {
        if (doc.dirty) {
          const ok = await ctx.dialogs.confirm({
            title: '重新读取文件',
            message: '当前文件有未保存的修改，按新编码重新读取将丢失未保存改动，确定继续吗？',
            confirmText: '重新读取',
            danger: true
          });
          if (!ok) return;
        }
        const res = await api.fs.read(doc.path, { encoding: enc });
        if (!res?.ok) return toast({ type: 'error', title: '重新读取失败', body: res?.error || '' });
        doc.encoding = res.encoding || enc;
        doc.bom = Boolean(res.bom);
        doc.eol = res.eol || doc.eol || 'LF';
        doc.savedText = res.text;
        doc.mtime = res.mtime;
        doc.dirty = false;
        doc.model.setValue(res.text);
        externalConflicts.delete(doc.path);
        renderExternalConflictBanner();
        updateDocumentMetaStatus(doc);
        renderTabs();
        toast({ type: 'info', title: '已切换编码读取', body: label });
      }
    })),
    { separator: true },
    { group: '转换为指定编码并保存' },
    ...ENCODING_CHOICES.map(([enc, label]) => ({
      label: `转为 ${label} 保存`,
      onClick: async () => {
        const text = doc.model.getValue();
        const res = await writeDocument(doc, text, { encoding: enc });
        if (res?.conflict) return notifyExternalConflict(doc);
        if (!res?.ok) return toast({ type: 'error', title: '编码转换保存失败', body: res?.error || '' });
        doc.encoding = res.encoding || enc;
        doc.bom = enc === 'utf-16le' || enc === 'utf-16be';
        doc.savedText = text;
        doc.dirty = false;
        doc.mtime = res.mtime;
        updateDocumentMetaStatus(doc);
        renderTabs();
        toast({ type: 'success', title: '已转换编码保存', body: label });
      }
    }))
  ];
  openMenu(anchor, items, { align: 'right', minWidth: 230 });
}

function wireStatusbar() {
  const sb = $('#sbBuild');
  sb.addEventListener('click', () => (ctx.state.build.running ? ctx.cmd('build.stop') : ctx.cmd('build.run')));
  $('#sbProblems').addEventListener('click', () => ctx.cmd('build.toggleProblems'));
  $('#sbLive').addEventListener('click', () => ctx.cmd('view.livePreview'));
  $('#sbWrap').addEventListener('click', () => ctx.cmd('view.toggleWordWrap'));
  const encEl = $('.sb-encoding');
  if (encEl) encEl.addEventListener('click', () => chooseDocumentEncoding(encEl));
}

/* -------------------------------------------------------------- find bar */
const findState = {
  matches: [],
  index: 0,
  open: false,
  replace: false,
  caseSensitive: false,
  wholeWord: false,
  regex: false,
  inSelection: false,
  selectionRange: null,
  decor: null,
  timer: 0
};

function findBarEl() { return $('#findBar'); }

function ensureFindDecor() {
  if (!findState.decor && ctx.editor?.editor) {
    findState.decor = ctx.editor.editor.createDecorationsCollection([]);
  }
  return findState.decor;
}

function syncFindToggleButtons() {
  const map = [
    ['#findCase', findState.caseSensitive],
    ['#findWord', findState.wholeWord],
    ['#findRegex', findState.regex],
    ['#findInSelection', findState.inSelection]
  ];
  for (const [sel, active] of map) {
    const btn = $(sel);
    if (!btn) continue;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  }
}

function captureFindSelectionScope() {
  const ed = ctx.editor?.editor;
  const model = ctx.editor?.model;
  if (!ed || !model) {
    findState.selectionRange = null;
    return null;
  }
  const sel = ed.getSelection();
  if (!sel || sel.isEmpty()) {
    findState.selectionRange = null;
    return null;
  }
  const start = model.getOffsetAt({ lineNumber: sel.startLineNumber, column: sel.startColumn });
  const end = model.getOffsetAt({ lineNumber: sel.endLineNumber, column: sel.endColumn });
  findState.selectionRange = end > start ? { start, end } : null;
  return findState.selectionRange;
}

function openFind(replaceMode = false) {
  const bar = findBarEl();
  if (!bar) return;
  findState.open = true;
  findState.replace = !!replaceMode;
  bar.classList.add('open');
  bar.querySelector('.find-replace-line').classList.toggle('hidden', !replaceMode);
  const ed = ctx.editor?.editor;
  if (ed) {
    const sel = ed.getSelection();
    if (sel && !sel.isEmpty()) {
      const txt = ed.getModel().getValueInRange(sel);
      if (txt && txt.includes('\n')) {
        captureFindSelectionScope();
        findState.inSelection = Boolean(findState.selectionRange);
      } else if (txt && txt.length < 160) {
        $('#findInput').value = txt;
        findState.inSelection = false;
        findState.selectionRange = null;
      }
    } else if (findState.inSelection) {
      findState.inSelection = false;
      findState.selectionRange = null;
    }
    syncFindToggleButtons();
    $('#findInput').focus();
    $('#findInput').select();
  }
  runFind(false);
}

function closeFind() {
  const bar = findBarEl();
  if (!bar) return;
  findState.open = false;
  findState.inSelection = false;
  findState.selectionRange = null;
  syncFindToggleButtons();
  bar.classList.remove('open');
  ensureFindDecor()?.clear();
  findState.matches = [];
  ctx.editor?.editor?.focus();
}

function findOptions() {
  return {
    caseSensitive: findState.caseSensitive,
    regex: findState.regex,
    wholeWord: findState.wholeWord,
    selectionOffsetRange: findState.inSelection ? findState.selectionRange : null
  };
}

function findQueryInfo() {
  return parseFindQuery($('#findInput').value, findOptions());
}

function runFind(keep = false) {
  if (!ctx.editor?.model) return;
  const model = ctx.editor.model;
  const raw = $('#findInput').value;
  const info = parseFindQuery(raw, findOptions());
  const bar = findBarEl();
  if (!bar) return;
  if (!info.query) {
    findState.matches = [];
    ensureFindDecor()?.clear();
    $('#findCount').textContent = '0/0';
    return;
  }
  let matches = [];
  try {
    const spans = computeFindMatches(model.getValue(), raw, findOptions());
    matches = spans.map(({ startOffset, endOffset }) => {
      const start = model.getPositionAt(startOffset);
      const end = model.getPositionAt(endOffset);
      return new monaco.Range(start.lineNumber, start.column, end.lineNumber, end.column);
    });
  } catch (err) {
    toast({ type: 'error', title: '查找表达式无效', body: err.message, timeout: 2200 });
    return;
  }
  findState.matches = matches;
  if (!keep || findState.index >= matches.length) findState.index = 0;
  const dec = ensureFindDecor();
  if (dec) {
    dec.set(matches.map((r) => ({ range: r, options: { className: 'find-match' } })));
  }
  if (matches.length) selectFindMatch(findState.index);
  else $('#findCount').textContent = '0/0';
}

function selectFindMatch(idx) {
  const matches = findState.matches;
  if (!matches.length) return;
  findState.index = ((idx % matches.length) + matches.length) % matches.length;
  const range = matches[findState.index];
  const ed = ctx.editor.editor;
  ed.setSelection(range);
  ed.revealRangeInCenter(range);
  $('#findCount').textContent = (findState.index + 1) + '/' + matches.length;
  ensureFindDecor()?.set([
    ...matches.map((r, i) => ({ range: r, options: { className: i === findState.index ? 'find-match-current' : 'find-match' } }))
  ]);
}

function stepFind(delta) {
  if (!findState.matches.length) runFind(false);
  if (!findState.matches.length) return;
  selectFindMatch(findState.index + delta);
}

function replacementForMatch(range) {
  const text = ctx.editor.model.getValueInRange(range);
  return computeSingleReplacement(text, $('#findInput').value, $('#findReplace').value, findOptions());
}

function replaceCurrent() {
  if (!ctx.editor?.model) return;
  if (!findState.matches.length) runFind(false);
  if (!findState.matches.length) return;
  const range = findState.matches[findState.index];
  const text = replacementForMatch(range);
  const deltaLen = text.length - ctx.editor.model.getValueInRange(range).length;
  ctx.editor.editor.executeEdits('find-replace', [{ range, text }]);
  if (findState.inSelection && findState.selectionRange) {
    findState.selectionRange = {
      start: findState.selectionRange.start,
      end: Math.max(findState.selectionRange.start, findState.selectionRange.end + deltaLen)
    };
  }
  runFind(true);
}

function replaceAllLocal() {
  if (!ctx.editor?.model) return;
  const raw = $('#findInput').value;
  const info = findQueryInfo();
  if (!info.query) return;
  const replacement = $('#findReplace').value;
  const model = ctx.editor.model;
  const text = model.getValue();
  let res;
  try {
    res = computeReplaceAll(text, raw, replacement, findOptions());
  } catch (err) {
    return toast({ type: 'error', title: '替换失败', body: err.message });
  }
  if (!res.count) return toast({ type: 'info', title: '没有匹配项' });
  const scopeLabel = findState.inSelection && findState.selectionRange ? '选区' : '当前文件';
  model.pushEditOperations([], [{ range: model.getFullModelRange(), text: res.text }], () => null);
  if (findState.inSelection && findState.selectionRange) {
    const delta = res.text.length - text.length;
    findState.selectionRange = {
      start: findState.selectionRange.start,
      end: Math.max(findState.selectionRange.start, findState.selectionRange.end + delta)
    };
  }
  toast({ type: 'success', title: `已替换 ${res.count} 处（${scopeLabel}）` });
  runFind(false);
}

function wireFindBar() {
  const bar = findBarEl();
  if (!bar) return;
  const input = $('#findInput');
  input.addEventListener('input', () => {
    clearTimeout(findState.timer);
    findState.timer = setTimeout(() => runFind(false), 180);
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); stepFind(e.shiftKey ? -1 : 1); }
    if (e.key === 'Escape') { e.preventDefault(); closeFind(); }
  });
  $('#findReplace').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); replaceCurrent(); }
    if (e.key === 'Escape') { e.preventDefault(); closeFind(); }
  });
  $('#findNext').addEventListener('click', () => stepFind(1));
  $('#findPrev').addEventListener('click', () => stepFind(-1));
  $('#findCase').addEventListener('click', () => {
    findState.caseSensitive = !findState.caseSensitive;
    syncFindToggleButtons();
    runFind(false);
  });
  $('#findWord')?.addEventListener('click', () => {
    findState.wholeWord = !findState.wholeWord;
    syncFindToggleButtons();
    runFind(false);
  });
  $('#findRegex')?.addEventListener('click', () => {
    findState.regex = !findState.regex;
    syncFindToggleButtons();
    runFind(false);
  });
  $('#findInSelection')?.addEventListener('click', () => {
    if (!findState.inSelection) {
      const scope = captureFindSelectionScope();
      if (!scope) {
        toast({ type: 'info', title: '请先在编辑器中选中一段文本' });
        return;
      }
      findState.inSelection = true;
    } else {
      findState.inSelection = false;
      findState.selectionRange = null;
    }
    syncFindToggleButtons();
    runFind(false);
  });
  $('#findClose').addEventListener('click', closeFind);
  $('#findToggleReplace').addEventListener('click', () => {
    findState.replace = !findState.replace;
    bar.querySelector('.find-replace-line').classList.toggle('hidden', !findState.replace);
    if (findState.replace) $('#findReplace').focus();
  });
  $('#findReplaceOne').addEventListener('click', replaceCurrent);
  $('#findReplaceAll').addEventListener('click', replaceAllLocal);
  window.addEventListener('keydown', (e) => {
    const mod = e.ctrlKey || e.metaKey;
    if (!mod || e.shiftKey || e.altKey) return;
    const key = String(e.key || '').toLowerCase();
    if (key !== 'f' && key !== 'h') return;
    if (document.querySelector('#modalLayer .modal, #paletteLayer .palette')) return;
    e.preventDefault();
    openFind(key === 'h');
  });
}

function wireProblems() {
  for (const tab of $$('.ptab')) {
    tab.addEventListener('click', () => {
      problemsTab = tab.dataset.problems;
      for (const t of $$('.ptab')) t.classList.toggle('active', t === tab);
      renderProblems();
    });
  }
}

function wireShortcutsExtras() {
  window.addEventListener('beforeunload', event => {
    ctx.editor?.saveViewState();
    if ([...ctx.state.docs.values()].some(doc => doc.dirty && !doc.isOverleafLive)) {
      event.preventDefault();
      event.returnValue = '';
    }
  });
}

let workspaceFrame = 0;
const savePaneWidths = debounce(() => {
  if (ctx.state.settings?.ui) api.settings.set({ui: {
    sidebarWidth: ctx.state.settings.ui.sidebarWidth,
    previewWidth: ctx.state.settings.ui.previewWidth
  }}).catch(console.warn);
}, 180);
function fitWorkspace() {
  const workspace = $('.workspace');
  if (!workspace || workspace.clientWidth < 100 || !ctx.state.settings?.ui) return;
  const ui = ctx.state.settings.ui;
  const sizes = workspaceWidths(workspace.clientWidth, {
    sidebar:ui.sidebarWidth, preview:ui.previewWidth,
    showSidebar:!$('#sidebar').classList.contains('collapsed'),
    showPreview:!$('#previewPane').classList.contains('collapsed')
  });
  let changed = false;
  for (const key of ['sidebar','preview']) {
    if (!sizes[key]) continue;
    document.documentElement.style.setProperty('--' + key + '-w', sizes[key] + 'px');
    if (ui[key+'Width'] !== sizes[key]) { ui[key+'Width'] = sizes[key]; changed = true; }
  }
  ctx.editor?.resize();
  ctx.preview?.relayout();
  if (changed) savePaneWidths();
}
function scheduleWorkspaceLayout() {
  cancelAnimationFrame(workspaceFrame);
  workspaceFrame = requestAnimationFrame(fitWorkspace);
}

function wireSplitters() {
  window.addEventListener('resize', scheduleWorkspaceLayout);
  const workspace = $('.workspace');
  if (workspace && typeof ResizeObserver !== 'undefined') new ResizeObserver(scheduleWorkspaceLayout).observe(workspace);
  const ribbonScroll = $('.ribbon-scroll');
  ribbonScroll?.addEventListener('wheel', event => {
    if (ribbonScroll.scrollWidth <= ribbonScroll.clientWidth || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
    ribbonScroll.scrollLeft += event.deltaY;
    event.preventDefault();
  }, {passive:false});
  scheduleWorkspaceLayout();
  const setup = (splitterId, side) => {
    const sp = $(splitterId);
    if (!sp) return;
    sp.addEventListener('pointerdown', (e) => {
      if (e.target.closest('.splitter-sync-controls')) return;
      e.preventDefault();
      try { sp.setPointerCapture(e.pointerId); } catch {}
      sp.classList.add('dragging');
      document.body.style.cursor = 'col-resize';
      const startX = e.clientX;
      const sidebar = $('#sidebar');
      const preview = $('#previewPane');
      const start = side === 'sidebar' ? sidebar.getBoundingClientRect().width : preview.getBoundingClientRect().width;
      const move = (ev) => {
        const wsWidth = ($('.workspace')?.clientWidth || window.innerWidth);
        const sideW = sidebar && !sidebar.classList.contains('collapsed') ? sidebar.getBoundingClientRect().width : 0;
        const maxPreview = Math.max(200, wsWidth - 49 - sideW - 242);
        const delta = side === 'sidebar' ? ev.clientX - startX : startX - ev.clientX;
        const width = side === 'sidebar' ? clamp(start + delta, 180, 520) : clamp(start + delta, 200, maxPreview);
        if (side === 'sidebar') {
          document.documentElement.style.setProperty('--sidebar-w', width + 'px');
          ctx.state.settings.ui.sidebarWidth = Math.round(width);
        } else {
          document.documentElement.style.setProperty('--preview-w', width + 'px');
          ctx.state.settings.ui.previewWidth = Math.round(width);
        }
        fitWorkspace();
      };
      const up = (ev) => {
        try { sp.releasePointerCapture(ev.pointerId); } catch {}
        sp.classList.remove('dragging');
        document.body.style.cursor = '';
        sp.removeEventListener('pointermove', move);
        sp.removeEventListener('pointerup', up);
        sp.removeEventListener('pointercancel', up);
        document.removeEventListener('pointermove', move);
        document.removeEventListener('pointerup', up);
        if (side === 'sidebar') api.settings.set('ui.sidebarWidth', ctx.state.settings.ui.sidebarWidth);
        else api.settings.set('ui.previewWidth', ctx.state.settings.ui.previewWidth);
      };
      sp.addEventListener('pointermove', move);
      sp.addEventListener('pointerup', up);
      sp.addEventListener('pointercancel', up);
      document.addEventListener('pointermove', move);
      document.addEventListener('pointerup', up);
    });
    sp.addEventListener('dblclick', (e) => {
      if (e.target.closest('.splitter-sync-controls')) return;
      const def = side === 'sidebar' ? 292 : 468;
      document.documentElement.style.setProperty(side === 'sidebar' ? '--sidebar-w' : '--preview-w', def + 'px');
      ctx.state.settings.ui[side === 'sidebar' ? 'sidebarWidth' : 'previewWidth'] = def;
      api.settings.set(side === 'sidebar' ? 'ui.sidebarWidth' : 'ui.previewWidth', def);
      fitWorkspace();
    });
  };
  setup('#splitterSidebar', 'sidebar');
  setup('#splitterPreview', 'preview');
  $('#syncToPdfBtn')?.addEventListener('click', (e) => { e.stopPropagation(); void ctx.app.synctexForward(); });
  $('#syncToCodeBtn')?.addEventListener('click', (e) => { e.stopPropagation(); void ctx.preview.syncInverseFromViewport(); });
}

function wireIpc() {
  api.settings.onChange((next) => {
    const prevAppearance = JSON.stringify(ctx.state.settings.appearance || {});
    ctx.state.settings = next;
    // Another window may have opened or removed a recent project.
    const recent = next.ui?.recent || [];
    if (JSON.stringify(recent) !== JSON.stringify(ctx.state.project.recent || [])) {
      ctx.state.project.recent = recent;
      if (!ctx.state.project.root) renderEmptyRecent(recent);
    }
    setLanguage(next.general?.language);
    if (prevAppearance !== JSON.stringify(next.appearance || {})) applyAppearance();
    else {
      ctx.editor?.applySettings();
      ctx.preview?.applyInvert();
    }
    ctx.emit('settings:changed');
  });
  api.project.onChange((payload) => {
    if (payload.reason === 'close') {
      resetProjectPreview();
      ctx.state.project = { root: '', name: '', rootFile: '', recent: payload.recent || [] };
      closeAllDocuments();
      setEmptyState(true);
      renderEmptyRecent(payload.recent || []);
      renderTabs();
      $('#projectName').textContent = '未打开项目';
      ctx.sidebar.refreshAll(true);
      ctx.emit('project:changed', payload);
    } else if (payload.reason === 'open') {
      /* handled by caller of open() */
    }
  });

  api.build.onStatus((st) => {
    if (previewSuspended || (st.projectRoot && (st.projectRoot !== ctx.state.project.root || st.revision !== ctx.state.project.revision))) return;
    if (st.state === 'running') {
      ctx.state.build.running = true;
      ctx.state.build.state = 'running';
      setBuildStatus('building', st.pass ? `编译中 ${st.pass}/${st.total || st.runs || '?'}` : '编译中…');
      ctx.preview.setBusy(true);
      $('#btnBuild')?.classList.add('busy');
    } else {
      if (ctx.state.build.state === 'running') ctx.state.build.state = 'idle';
      ctx.state.build.running = false;
      ctx.preview.setBusy(false);
      if (ctx.state.build.state !== 'ok' && ctx.state.build.state !== 'error') setBuildStatus('idle', ctx.state.build.stopping ? '已停止' : '空闲');
    }
  });
  api.build.onLog((payload) => {
    if (payload.reset) ctx.state.log = '';
    ctx.state.log += payload.chunk || '';
    if (ctx.state.log.length > 400000) ctx.state.log = ctx.state.log.slice(-300000);
    if (problemsOpen && problemsTab === 'log') renderProblems();
  });
  api.build.onDone((result) => handleBuildDone(result));
}

/* ------------------------------------------------------------- project ops */
async function autoSelectEngine(silent = false) {
  if (ctx.state.settings.build.autoEngine === false) return;
  const root = ctx.state.project.root;
  const rootFile = ctx.state.project.rootFile;
  if (!root || !rootFile) return;
  const detected = await detectProjectEngine({
    rootFile,
    root,
    readFile: async (file) => api.fs.read(file).catch(() => null)
  });
  const engine = detected?.engine || 'pdflatex';
  if (engine === ctx.state.settings.build.engine) return;
  ctx.state.settings.build.engine = engine;
  await api.settings.set('build.engine', engine);
  ctx.ribbon.refresh();
  if (!silent) {
    const labels = {
      xelatex: 'XeLaTeX（中文项目）',
      lualatex: 'LuaLaTeX（Lua 项目）',
      pdflatex: 'pdfLaTeX（英文项目）',
      'latex-dvipdfmx': 'LaTeX + dvipdfmx',
      'latex-dvips': 'LaTeX + dvips + ps2pdf',
      latexmk: 'latexmk',
      platex: 'pLaTeX',
      uplatex: 'upLaTeX',
      latex: 'LaTeX'
    };
    const suffix = detected?.source === 'magic' ? '（% !TeX program）' : '';
    toast({ type: 'info', title: '已自动切换编译引擎', body: (labels[engine] || engine) + suffix, timeout: 2200 });
  }
}

async function refreshEnvDefs() {
  const rootFile = ctx.state.project.rootFile;
  const local = {};
  ctx.state.envDefs = {};
  if (!rootFile) return;
  try {
    const files = [];
    for (const rel of (ctx.state.assets?.tex || []).slice(0, 60)) {
      files.push(rel);
    }
    for (const rel of (ctx.state.assets?.styles || []).slice(0, 30)) {
      files.push(rel);
    }
    const texts = [];
    const fileTexts = [];
    const seen = new Set();
    for (const rel of files) {
      const full = joinPath(ctx.state.project.root, rel);
      if (seen.has(full)) continue;
      seen.add(full);
      const res = await api.fs.read(full);
      if (res.ok && res.text) { texts.push(res.text); fileTexts.push({ file: full, text: res.text }); }
    }
    const rootRes = await api.fs.read(rootFile);
    if (rootRes.ok && rootRes.text) { texts.push(rootRes.text); fileTexts.push({ file: rootFile, text: rootRes.text }); }
    const joined = texts.join('\n');
    const labelIndex = {};
    for (const ft of fileTexts) {
      const ls = ft.text.split(/\r?\n/);
      for (let i = 0; i < ls.length; i++) {
        const re = /\\label\{([^}]+)\}/g;
        let lm;
        while ((lm = re.exec(ls[i]))) labelIndex[lm[1].trim()] = { file: ft.file, line: i + 1 };
      }
    }
    ctx.state.labelIndex = labelIndex;
    ctx.state.projectOutline = await projectOutline(rootFile, async file => {
      const entry = [...ctx.state.docs].find(([p]) => p.replace(/\\/g, '/').toLowerCase() === file.toLowerCase());
      if (entry?.[1]?.model) return entry[1].model.getValue();
      const res = await api.fs.read(file);
      return res.ok ? res.text : '';
    });
    const cls = (joined.match(/\\documentclass(?:\[[^\]]*\])?\{([^}]+)\}/) || [])[1] || '';
    const packages = [];
    for (const mm of joined.matchAll(/\\usepackage(?:\[[^\]]*\])?\{([^}]+)\}/g)) {
      for (const p of mm[1].split(',')) if (p.trim() && !packages.includes(p.trim())) packages.push(p.trim());
    }
    for (const name of definedEnvironmentNames(joined)) local[name] = '本文档';
    const out = await api.tex.envDefs({ cls, packages });
    ctx.state.envDefs = { ...local, ...(out?.defs || {}) };
    window.__envDefsDebug = { cls, packages: packages.length, local: Object.keys(local).length, defs: Object.keys(ctx.state.envDefs).length };
    if (ctx.editor?.model) ctx.editor.updateEnvDiagnostics(ctx.state.parsed, ctx.editor.model.getValue());
  } catch (err) {
    window.__envDefsDebug = { error: err.message };
    console.warn('[envDefs]', err.message);
  }
  if (ctx.sidebar?.panel === 'outline') ctx.sidebar.renderOutline();
  else if (ctx.sidebar?.panel === 'math') ctx.sidebar.renderMathPanel();
  else if (ctx.sidebar?.panel === 'labels') ctx.sidebar.renderLabels();
}

async function refreshOutlineNow() {
  const rootFile = ctx.state.project.rootFile;
  if (!rootFile) {
    ctx.state.projectOutline = [];
    if (ctx.sidebar?.panel === 'outline') ctx.sidebar.renderOutline();
    return;
  }
  const outline = await projectOutline(rootFile, async file => {
    const doc = [...ctx.state.docs].find(([p]) => p.replace(/\\/g, '/').toLowerCase() === file.toLowerCase())?.[1];
    if (doc?.model) return doc.model.getValue();
    const result = await api.fs.read(file);
    return result.ok ? result.text : '';
  });
  if (rootFile !== ctx.state.project.rootFile) return;
  ctx.state.projectOutline = outline;
  if (ctx.sidebar?.panel === 'outline') ctx.sidebar.renderOutline();
}

const refreshOutlineSoon = debounce(() => { void refreshOutlineNow(); }, 350);

let previewGeneration = 0;
let previewSuspended = false;
function resetProjectPreview() {
  previewGeneration++;
  previewSuspended = true;
  ctx.state.build.running = false;
  lastPages = [];
  ctx.state.build.result = null;
  ctx.state.externalPdf='';
  ctx.state.problems=[];ctx.state.log='';ctx.state.build.stopping=false;
  pendingBuild = null;
  currentBuild = null;
  clearTimeout(liveTimer);
  setBuildStatus('idle','空闲');updateBadges();renderProblems();ctx.editor?.setProblems([]);
  ctx.preview.clear();
  ctx.preview.setBusy(false);
}

async function onProjectOpened(proj, { openRoot = true, silent = false } = {}) {
  clearMathPreviewCache();
  resetProjectPreview();
  const generation = previewGeneration;
  const current = () => generation === previewGeneration;
  closeAllDocuments();
  ctx.state.project = { ...proj };
  previewSuspended = false;
  void openPreviewOnLoad(generation);
  $('#projectName').textContent = proj.name || baseName(proj.root);
  document.title = `TeXora — ${proj.name || ''}`;
  await ctx.sidebar.refreshFiles();
  if (!current()) return;
  $('#sbRootName').textContent = proj.rootFile ? baseName(proj.rootFile) : '未识别主文档';
  await refreshAssets();
  if (!current()) return;
  await refreshBibEntries();
  if (!current()) return;
  ctx.state.gitStatus = await api.git.status().catch(() => null);
  if (!current()) return;
  if (proj.rootFile) {
    const docDir = proj.rootFile.replace(/[\\/][^\\/]+$/, '');
    if (docDir !== proj.root && !silent && !info?.capture?.enabled) {
      toast({ type: 'info', title: '主文档位于子目录', body: `编译工作目录：${baseName(docDir)}/（已自动切换，无需手动 cd）`, timeout: 4200 });
    }
  }
  if (openRoot && proj.rootFile) {
    await openDocument(proj.rootFile, { silent: true });
    if (!current()) return;
    await autoSelectEngine(silent);
    if (!current()) return;
    window.__boot = 'doc';
    if (!silent) toast({ type: 'success', title: '项目已打开', body: proj.name });
  }
  refreshEnvDefs();
  ctx.emit('project:changed', { ...proj, reason: 'open' });
  ctx.sidebar.refreshAll(true);
}

async function openProjectWindow(path) {
  const res = await api.window.openProject(path);
  if (!res?.ok && !res?.canceled) toast({ type: 'error', title: '打开项目失败', body: res?.error || '' });
}

function openRecentProject(path, event) {
  return event?.ctrlKey || event?.metaKey ? openProjectWindow(path) : openProject(path);
}

let projectOpenRequest = 0;
let overleafOpenRequest = 0; // the last request that connects to Overleaf
async function openProject(path) {
  // Already open elsewhere: switch to that window before touching anything in this one.
  if (path && (await api.project.focusOther(path))?.focused) return;
  if ([...ctx.state.docs.values()].some(doc => doc.dirty && !doc.isOverleafLive)) {
    const ok = await ctx.dialogs.confirm({ title: '切换项目', message: '当前项目有未保存的修改，保存全部文件后切换？', confirmText: '保存并切换' });
    if (!ok || !(await saveAll())) return;
  }
  if (ctx.state.overleafLive?.active) {
    await api.overleaf.liveDisconnect().catch(() => {});
    ctx.state.overleafLive = { active: false, projectId: '', name: '', access: 'unknown', writable: false, status: 'disconnected', users: [] };
    syncOverleafModeUi();
    syncOverleafReadOnly();
    renderOverleafUsers();
  }
  const request = ++projectOpenRequest;
  resetProjectPreview();
  const res = await api.project.open(path);
  if (request !== projectOpenRequest) return;
  if (!res || res.canceled || !res.ok) {
    previewSuspended = false;
    if (ctx.state.project.root) void openPreviewOnLoad();
    if (!res || res.canceled) return;
  }
  if (!res.ok) return toast({ type: 'error', title: '打开项目失败', body: res.error || '' });
  await onProjectOpened(res, { openRoot: true });
  return true;
}

async function openTarget(file){
  if(isOverleafLivePath(file))return openDocument(file);
  if(!file){const choice=await api.dialog.openFiles({title:'打开文档或 PDF',filters:[{name:'文档与 PDF',extensions:['tex','ltx','sty','cls','bib','md','txt','pdf']},{name:'所有文件',extensions:['*']}]});if(!choice.ok)return;file=choice.paths[0];}
  if(ctx.state.project.root&&isPathInside(file,ctx.state.project.root)){
    const st=await api.fs.stat(file).catch(()=>null);
    if(st?.ok&&!st.dir)return openDocument(file);
  }
  const target=await api.resolveOpenTarget(file);if(!target.ok)return toast({type:'error',title:'打开失败',body:target.error});
  if(target.kind==='pdf')return openPdf(target.file);
  const same=(a,b)=>String(a||'').replace(/\\/g,'/').toLowerCase()===String(b||'').replace(/\\/g,'/').toLowerCase();
  if(!same(target.root,ctx.state.project.root)){if(!await openProject(target.root))return;}
  if(target.rootFile&&!same(target.rootFile,ctx.state.project.rootFile)){
    resetProjectPreview();await api.project.setRootFile(target.rootFile);ctx.state.project.rootFile=target.rootFile;$('#sbRootName').textContent=baseName(target.rootFile);previewSuspended=false;void openPreviewOnLoad();
  }
  if(target.file)await openDocument(target.file);
}

async function openPdf(file){
  if(!file){const choice=await api.dialog.openFiles({title:'打开 PDF',filters:[{name:'PDF 文档',extensions:['pdf']}]});if(!choice.ok)return;file=choice.paths[0];}
  const result=await api.pdf.open(file);if(!result.ok)return toast({type:'error',title:'无法打开 PDF',body:result.error});
  ctx.state.previewMode='pdf';mdMode=false;
  ctx.state.externalPdf=result.pdf;
  $('#previewPane').classList.remove('collapsed');
  await ctx.preview.openPdf(result.pdf,{identity:result.pdf,standalone:!result.syncable,at:result.at});
}

async function closeProject() {
  const doc = ctx.state.docs.get(ctx.state.activePath);
  if ([...ctx.state.docs.values()].some(doc => doc.dirty && !doc.isOverleafLive)) {
    const ok = await ctx.dialogs.confirm({ title: '关闭项目', message: '有未保存的修改，仍要关闭项目吗？', confirmText: '关闭', danger: true });
    if (!ok) return;
  }
  projectOpenRequest++;
  resetProjectPreview();
  if (ctx.state.overleafLive?.active) {
    await api.overleaf.liveDisconnect().catch(() => {});
    ctx.state.overleafLive = { active: false, projectId: '', name: '', access: 'unknown', writable: false, status: 'disconnected', users: [] };
    syncOverleafModeUi();
    syncOverleafReadOnly();
    renderOverleafUsers();
  } else {
    await api.project.close();
  }
  ctx.state.project = { root: '', name: '', rootFile: '', recent: ctx.state.project.recent };
  closeAllDocuments();
  renderTabs();
  setEmptyState(true);
  renderEmptyRecent(ctx.state.project.recent || []);
  $('#projectName').textContent = '未打开项目';
  ctx.sidebar.refreshAll(true);
  ctx.emit('project:changed', { root: '', reason: 'close' });
}

function isOverleafLivePath(p) {
  return typeof p === 'string' && p.startsWith('overleaf://');
}

function pushOverleafEdit(doc, changes) {
  const seq = ++doc.sentEdits;
  doc.unsent = false;
  void api.overleaf.liveApplyChanges(doc.docId, changes, doc.model.getValue(), { seq, seen: doc.seenOps }).then((r) => {
    if (!r || r.ok) return;
    doc.unsent = true;
    toast({ type: 'error', title: 'Overleaf 同步失败', body: r.error || '' });
  });
}

function applyRemoteOpToModel(model, op) {
  for (const c of op || []) {
    if (typeof c.i === 'string' && c.i.length > 0) {
      const pos = model.getPositionAt(c.p);
      model.applyEdits([{
        range: new monaco.Range(pos.lineNumber, pos.column, pos.lineNumber, pos.column),
        text: c.i,
        forceMoveMarkers: true
      }]);
    } else if (typeof c.d === 'string' && c.d.length > 0) {
      const start = model.getPositionAt(c.p);
      const end = model.getPositionAt(c.p + c.d.length);
      model.applyEdits([{
        range: new monaco.Range(start.lineNumber, start.column, end.lineNumber, end.column),
        text: '',
        forceMoveMarkers: true
      }]);
    }
  }
}

async function openOverleafLive(projectId, projectName = '') {
  if ([...ctx.state.docs.values()].some(doc => doc.dirty && !doc.isOverleafLive)) {
    const ok = await ctx.dialogs.confirm({ title: '切换项目', message: '当前本地项目有未保存的修改，保存全部文件后进入 Overleaf 实时模式？', confirmText: '保存并切换' });
    if (!ok || !(await saveAll())) return;
  }
  const request = overleafOpenRequest = ++projectOpenRequest;
  clearMathPreviewCache();
  resetProjectPreview();
  setBuildStatus('building', '正在连接 Overleaf…');
  const transition = playOverleafTransition({ projectName: projectName || 'Overleaf', stage: '正在建立实时连接…' });
  const res = await api.overleaf.liveConnect(projectId);
  if (request !== projectOpenRequest) {
    // Another project was opened meanwhile. Close this connection, unless a newer one replaced it.
    if (res?.ok && request === overleafOpenRequest) await api.overleaf.liveDisconnect().catch(() => {});
    await transition.finish(true);
    return;
  }
  if (!res?.ok) {
    // The previous project is still open: give it its preview and build state back.
    previewSuspended = false;
    setBuildStatus('idle', '连接失败');
    if (ctx.state.project.root && !ctx.state.overleafLive?.active) void openPreviewOnLoad();
    await transition.finish(true);
    return toast({ type: 'error', title: 'Overleaf 实时连接失败', body: res?.error || '请检查登录状态后重试' });
  }
  await api.project.close().catch(() => {});
  closeAllDocuments();
  const preferredOlMode = ctx.state.settings?.build?.overleafCompileMode === 'cloud' ? 'cloud' : 'local';
  if (preferredOlMode === 'local' && !Object.values(ctx.state.texInfo?.engines || {}).some(Boolean)) {
    const info = await api.tex.info().catch(() => null);
    if (info?.ok) ctx.state.texInfo = info;
  }
  const hasLocalTex = Object.values(ctx.state.texInfo?.engines || {}).some(Boolean);
  const initialCompileMode = preferredOlMode === 'local' && hasLocalTex ? 'local' : 'cloud';
  ctx.state.overleafLive = {
    active: true,
    projectId: res.projectId,
    name: res.name || 'Overleaf Project',
    access: res.access || 'unknown',
    writable: Boolean(res.writable),
    status: res.status || 'connected',
    compiler: res.compiler || 'pdflatex',
    imageName: res.imageName || '',
    compileMode: initialCompileMode,
    mirrorReady: Boolean(res.mirrorReady),
    stopOnFirstError: false,
    users: Array.isArray(res.users) ? res.users : []
  };
  ctx.state.project = {
    root: res.root,
    name: `${res.name} (Overleaf)`,
    rootFile: res.rootFile || '',
    recent: ctx.state.project.recent || []
  };
  ctx.state.tree = res.tree || [];
  ctx.state.assets = res.assets || { tex: [], images: [], bib: [], all: [] };
  ctx.state.projectOutline = [];
  ctx.state.labelIndex = {};
  ctx.state.envDefs = {};
  ctx.state.gitStatus = null;
  $('#projectName').textContent = `${res.name} · Overleaf 实时`;
  document.title = `TeXora — ${res.name} (Overleaf 实时)`;
  $('#sbRootName').textContent = res.rootFile ? baseName(res.rootFile) : '未识别主文档';
  setBuildStatus('ok', 'Overleaf 实时已连接');
  previewSuspended = false;
  syncOverleafModeUi();
  syncOverleafReadOnly();
  renderOverleafUsers();
  ctx.sidebar.renderTree();
  transition.update({
    projectName: res.name || projectName || 'Overleaf',
    compiler: res.compiler || 'pdflatex',
    writable: Boolean(res.writable),
    stage: res.rootFile ? `正在加载主文档 ${baseName(res.rootFile)}…` : '已连接云端项目'
  });
  if (res.rootFile) {
    await openDocument(res.rootFile, { silent: true });
    if (request !== projectOpenRequest) {
      await transition.finish(true);
      return;
    }
    transition.update({ stage: initialCompileMode === 'local' ? '文档已就绪 · 准备本地极速镜像编译' : '文档已就绪 · 准备云端编译' });
  } else {
    setEmptyState(true);
  }
  ctx.emit('project:changed', { ...ctx.state.project, reason: 'overleaf-live' });
  ctx.sidebar.refreshAll(true);
  void refreshEnvDefs();
  await transition.finish();
  if (initialCompileMode === 'local' && res.cachedMirrorPdf && ctx.state.previewMode !== 'markdown') {
    void ctx.preview.openPdf(res.cachedMirrorPdf, { identity: ctx.state.project.rootFile, at: Date.now() });
    ctx.preview.updateDocumentStatus('已加载上次本地镜像 PDF · 正在后台同步并重编…');
  }
  if (res.rootFile && request === projectOpenRequest) {
    void runBuild({ background: true, retryOnThrottle: true });
  }
  toast({
    type: 'success',
    title: '已进入 Overleaf 实时协作模式',
    body: res.writable
      ? (initialCompileMode === 'local'
        ? `已直连「${res.name}」，编辑将实时同步云端，预览已开启本地极速镜像编译。`
        : `已直连「${res.name}」，编辑将实时同步云端；可在编译菜单中切换「本地极速预览」以跳过云端排队。`)
      : `已以只读权限直连「${res.name}」，编辑器已锁定为只读。`,
    timeout: 5200
  });
}

async function setOverleafCompileMode(mode) {
  if (!ctx.state.overleafLive?.active) return false;
  const next = mode === 'local' ? 'local' : 'cloud';
  if (next === 'local') {
    if (!Object.values(ctx.state.texInfo?.engines || {}).some(Boolean)) {
      const info = await api.tex.refresh().catch(() => null);
      if (info?.ok) ctx.state.texInfo = info;
    }
    if (!Object.values(ctx.state.texInfo?.engines || {}).some(Boolean)) {
      toast({
        type: 'warn',
        title: '未检测到本地 LaTeX 环境',
        body: '本地极速预览需要本机安装 TeX Live 或 MiKTeX（可在设置 → 宏包与 TeX 环境中配置路径），当前保持 Overleaf 云端编译。',
        timeout: 6500
      });
      return false;
    }
  }
  ctx.state.overleafLive.compileMode = next;
  await api.settings.set('build.overleafCompileMode', next).catch(() => {});
  if (ctx.state.settings?.build) ctx.state.settings.build.overleafCompileMode = next;
  syncOverleafModeUi();
  toast({
    type: 'success',
    title: next === 'local' ? '已切换为 Overleaf 本地极速预览' : '已切换为 Overleaf 云端编译',
    body: next === 'local'
      ? '编辑依然实时同步到 Overleaf 云端，预览将通过本地镜像自动增量编译。'
      : '将使用 Overleaf 服务器编译并与云端终稿保持完全一致。',
    timeout: 3600
  });
  if (ctx.state.project.rootFile && !ctx.state.build.running) {
    void runBuild({ background: true, retryOnThrottle: true });
  }
  return true;
}

async function syncOverleafMirror() {
  if (!ctx.state.overleafLive?.active) return;
  try {
    setBuildStatus('building', '正在同步 Overleaf 云端文件到本地镜像…');
    const res = await api.overleaf.liveSyncMirror({ force: true });
    if (res?.ok) {
      ctx.state.overleafLive.mirrorReady = true;
      setBuildStatus('ok', `本地镜像已同步（${res.filesCount || 0} 个文件）`);
      toast({ type: 'success', title: 'Overleaf 本地镜像已同步', body: `共同步 ${res.filesCount || 0} 个文件，正在本地编译…`, timeout: 2800 });
      if (ctx.state.overleafLive.compileMode === 'local') void runBuild({ background: true });
    } else {
      setBuildStatus('idle', '同步失败');
      toast({ type: 'error', title: '本地镜像同步失败', body: res?.error || '' });
    }
  } catch (err) {
    setBuildStatus('idle', '同步失败');
    toast({ type: 'error', title: '本地镜像同步失败', body: err?.message || String(err) });
  }
}

function syncOverleafModeUi() {
  const isLive = Boolean(ctx.state.overleafLive?.active);
  const settingsBtn = $('#overleafSettingsBtn');
  if (settingsBtn) settingsBtn.hidden = !isLive;
  for (const el of $$('[data-local-only]')) el.hidden = isLive;
  for (const el of $$('[data-overleaf-only]')) el.hidden = !isLive;
  if (ctx.sidebar?.ready) {
    if (isLive && ctx.sidebar.panel === 'git') ctx.sidebar.show('files', true);
    if (!isLive && (ctx.sidebar.panel === 'olChat' || ctx.sidebar.panel === 'olComments')) ctx.sidebar.show('files', true);
    if (!isLive) ctx.sidebar.resetOverleafCollab?.();
  }
  ctx.ribbon?.refresh?.();
}

function syncOverleafReadOnly() {
  if (!ctx.editor?.editor) return;
  const live = ctx.state.overleafLive;
  if (!live?.active) {
    ctx.editor.editor.updateOptions({ readOnly: false });
    return;
  }
  const locked = !live.writable || live.status !== 'connected';
  ctx.editor.editor.updateOptions({ readOnly: locked });
}

function renderOverleafUsers() {
  const btn = $('#sbOverleafUsers');
  const live = ctx.state.overleafLive;
  const users = Array.isArray(live?.users) ? live.users : [];
  if (btn) {
    if (!live?.active) {
      btn.hidden = true;
      btn.innerHTML = '';
    } else {
      const others = users.filter((u) => !u.isSelf);
      const count = others.length + 1;
      btn.hidden = false;
      btn.innerHTML = `<span class="ol-presence-dot"></span><span>${others.length ? `${count} 人在线` : '1 人在线'}</span>`;
    }
  }
  ctx.editor?.setRemoteCursors?.(live?.active ? users : []);
}

async function disconnectOverleafLive() {
  if (!ctx.state.overleafLive?.active) return;
  await closeProject();
  syncOverleafModeUi();
  syncOverleafReadOnly();
  renderOverleafUsers();
  setBuildStatus('idle', '已断开 Overleaf');
  toast({ type: 'info', title: '已断开 Overleaf 实时连接' });
}

function onOverleafLiveEvent(event) {
  if (!event || !ctx.state.overleafLive?.active) return;
  if (event.type === 'mirrorStatus') {
    ctx.state.overleafLive.mirrorReady = Boolean(event.ready);
    ctx.ribbon?.refresh?.();
    return;
  }
  if (event.type === 'mirrorProgress') {
    if (event.message && (ctx.state.build.running || buildPreparing)) {
      setBuildStatus('building', event.message);
    }
    return;
  }
  if (event.type === 'mirrorPreview') {
    if (previewSuspended || ctx.state.previewMode === 'markdown') return;
    if (event.rootFile && event.rootFile !== ctx.state.project.rootFile) return;
    if (event.previewPdf) {
      ctx.state.externalPdf = '';
      void ctx.preview.openPdf(event.previewPdf, { identity: ctx.state.project.rootFile, at: event.at || Date.now() });
      ctx.preview.updateDocumentStatus('已展示初稿 · 正在完成参考文献与目录排版…');
    }
    return;
  }
  if (event.type === 'chatMessage' || event.type === 'commentEvent') {
    ctx.sidebar?.handleOverleafCollabEvent?.(event);
    return;
  }
  if (event.type === 'settingsChanged') {
    if (event.compiler) ctx.state.overleafLive.compiler = event.compiler;
    if (event.imageName !== undefined) ctx.state.overleafLive.imageName = event.imageName;
    if (event.rootFile) {
      ctx.state.project.rootFile = event.rootFile;
      $('#sbRootName').textContent = baseName(event.rootFile);
    }
    syncOverleafModeUi();
    return;
  }
  if (event.type === 'usersChanged') {
    ctx.state.overleafLive.users = Array.isArray(event.users) ? event.users : [];
    renderOverleafUsers();
    return;
  }
  if (event.type === 'status') {
    ctx.state.overleafLive.status = event.status || 'disconnected';
    syncOverleafReadOnly();
    if (event.status === 'connected') {
      setBuildStatus('ok', event.reconnected ? 'Overleaf 已重连' : 'Overleaf 实时已连接');
      if (event.reconnected) toast({ type: 'success', title: 'Overleaf 已恢复连接', body: '已自动重新同步文档并恢复编辑。' });
    } else if (event.status === 'reconnecting') {
      setBuildStatus('building', 'Overleaf 重连中…');
    } else if (event.status === 'disconnected') {
      setBuildStatus('warn', 'Overleaf 连接已断开');
      toast({ type: 'warn', title: 'Overleaf 连接暂时断开', body: event.error || '为防止丢字已暂时锁定编辑，正在等待恢复连接…', timeout: 5000 });
    }
    return;
  }
  if (event.type === 'treeChanged') {
    ctx.state.tree = event.tree || [];
    ctx.state.assets = event.assets || ctx.state.assets;
    if (event.rootFile) {
      ctx.state.project.rootFile = event.rootFile;
      $('#sbRootName').textContent = baseName(event.rootFile);
    }
    ctx.sidebar.renderTree();
    return;
  }
  if (event.type === 'remoteOp') {
    const doc = [...ctx.state.docs.values()].find((d) => d.docId === event.docId || d.path === event.path);
    if (!doc) return;
    // An op that crossed an edit on its way here no longer fits this text. It comes again,
    // rebased, once the main process has received that edit.
    if (event.base !== doc.sentEdits || event.n !== doc.seenOps + 1) return;
    doc.seenOps = event.n;
    editRevision++;
    doc.applyingRemote = true;
    try {
      applyRemoteOpToModel(doc.model, event.op);
      doc.savedText = doc.model.getValue();
      doc.dirty = false;
    } finally {
      doc.applyingRemote = false;
    }
    if (ctx.state.overleafLive.compileMode === 'local') scheduleLivePreview();
    if (ctx.state.activePath === doc.path) {
      updateStats();
      refreshOutlineSoon();
    }
    return;
  }
  if (event.type === 'docResynced') {
    const doc = [...ctx.state.docs.values()].find((d) => d.docId === event.docId || d.path === event.path);
    if (!doc) return;
    // The new text itself arrives as a remote op. Edits that were refused while offline go out now.
    if (doc.unsent) pushOverleafEdit(doc, []);
    if (ctx.state.overleafLive.compileMode === 'local') scheduleLivePreview();
    toast({ type: 'info', title: 'Overleaf 文档已重新同步', body: doc.name });
    return;
  }
  if (event.type === 'docSyncState') {
    if (ctx.state.overleafLive.status === 'connected') {
      setBuildStatus('ok', event.pending ? 'Overleaf 同步中…' : 'Overleaf 实时已同步');
    }
    return;
  }
  if (event.type === 'error' && event.message) {
    toast({ type: 'error', title: 'Overleaf 实时协作', body: event.message });
  }
}

async function refreshAssets() {
  const res = await api.project.assets();
  if (res.ok) ctx.state.assets = { tex: res.tex || [], images: res.images || [], bib: res.bib || [], all: res.all || [] };
}

async function reloadOpenDocuments() {
  for (const [path, doc] of ctx.state.docs) {
    if (doc.dirty) continue;
    const res = await api.fs.read(path);
    if (doc.dirty || ctx.state.docs.get(path) !== doc) continue;
    if (res.ok && typeof res.text === 'string' && res.text !== doc.model.getValue()) doc.model.setValue(res.text);
    if(res.ok && typeof res.text === 'string') { doc.savedText=res.text;doc.mtime=res.mtime;doc.dirty=false; }
  }
  updateStats();
  renderTabs();
}

async function refreshBibEntries() {
  const entries = [];
  if (ctx.state.overleafLive?.active) {
    for (const [p, doc] of ctx.state.docs) {
      if (/\.bib$/i.test(p) && doc?.model) entries.push(...parseBib(doc.model.getValue()));
    }
    ctx.state.bibEntries = entries;
    return;
  }
  for (const file of ctx.state.assets.bib || []) {
    const full = joinPath(ctx.state.project.root, file);
    const res = await api.fs.read(full);
    if (res.ok && res.text) entries.push(...parseBib(res.text));
  }
  ctx.state.bibEntries = entries;
  if (ctx.state.settings.editor.spellcheck) void 0;
}

async function refreshTexInfo() {
  const res = await api.tex.info();
  if (res.ok) {
    ctx.state.texInfo = res;
    ctx.ribbon.refresh();
    ctx.sidebar.refreshAiStatus();
  }
}

async function loadPackages() {
  const res = await api.tex.packages('', 1);
  if (res.ok) ctx.state.packages = res.items?.length ? res.items : ctx.state.packages;
  // fetch a broader list lazily for completions
  api.tex.styFiles().then((r) => {
    if (r.ok && r.files?.length) {
      const merged = new Set([...(ctx.state.packages || []), ...r.files]);
      ctx.state.packages = Array.from(merged).sort();
    }
  });
}

async function chooseRootFile() {
  if (!ctx.state.project.root) return;
  const isLive = Boolean(ctx.state.overleafLive?.active);
  const fullFor = (f) => (isLive ? `${ctx.state.project.root}/${f}` : joinPath(ctx.state.project.root, f));
  const items = (ctx.state.assets.tex || [])
    .filter((f) => /\.(tex|ltx)$/i.test(f))
    .slice(0, 40)
    .map((f) => ({
      label: f,
      icon: 'paper',
      checked: ctx.state.project.rootFile === fullFor(f),
      onClick: async () => {
        const full = fullFor(f);
        if (isLive) {
          const res = await api.overleaf.liveSetRootDoc(full);
          if (res && res.ok === false) return toast({ type: 'error', title: '切换主文档失败', body: res.error || '' });
          ctx.state.project.rootFile = res?.rootFile || full;
        } else {
          await api.project.setRootFile(full);
          ctx.state.project.rootFile = full;
        }
        $('#sbRootName').textContent = baseName(ctx.state.project.rootFile);
        toast({ type: 'success', title: '主文档已切换', body: f });
        ctx.cmd('build.run');
      }
    }));
  if (!items.length) return toast({ type: 'info', title: '项目中还没有 .tex 文件' });
  openMenu($('#sbRootFile'), [{ group: '编译主文档（含 \\documentclass）' }, ...items], { align: 'left', minWidth: 280 });
}

function setEmptyState(empty) {
  $('#editorEmpty').classList.toggle('hidden', !empty);
  if (empty) {
    $('#tabs').innerHTML = '';
    $('#breadcrumbs').innerHTML = '';
  }
}

function renderEmptyRecent(recent) {
  const box = $('#emptyRecent');
  if (!box) return;
  if (!recent?.length) {
    box.innerHTML = '';
    return;
  }
  box.innerHTML = `<div class="empty-recent-title">最近打开</div>${recent
    .slice(0, 5)
    .map(
      (r) => `<div class="empty-recent-row"><button class="empty-recent-item" data-path="${escapeHtml(r.path)}">${icon('folder')}<span class="er-name">${escapeHtml(r.name || baseName(r.path))}</span><span class="er-path">${escapeHtml(r.path)}</span></button><button class="er-remove" data-remove="${escapeHtml(r.path)}" title="从最近列表中移除" aria-label="从最近列表中移除 ${escapeHtml(r.name || baseName(r.path))}">${icon('close')}</button></div>`
    )
    .join('')}`;
  for (const item of $$('.empty-recent-item', box)) {
    item.addEventListener('click', (event) => openRecentProject(item.dataset.path, event));
  }
  for (const button of $$('.er-remove', box)) {
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      removeRecentProject(button.dataset.remove);
    });
  }
}

/** Drop a project from the recent list only; nothing on disk changes. */
async function removeRecentProject(path) {
  const res = await api.project.removeRecent(path).catch(() => null);
  if (!res?.ok) { toast({ type: 'error', title: '未能移除', body: '请重试。' }); return; }
  ctx.state.project.recent = res.recent || [];
  renderEmptyRecent(ctx.state.project.recent);
  const next = $('#emptyRecent .empty-recent-item');
  if (next) next.focus(); else $('#editorEmpty .empty-actions .btn')?.focus();
  toast({ type: 'info', title: '已从最近列表中移除', body: '项目文件不受影响', timeout: 2200 });
}

/* ---------------------------------------------------------------- documents */
async function openDocument(path, opts = {}) {
  const generation = previewGeneration;
  if (!path) return;
  if (isOverleafLivePath(path) && /\.(pdf|png|jpg|jpeg|gif|svg|webp)$/i.test(path)) {
    const res = await api.overleaf.liveFetchFile(path);
    if (!res?.ok) return toast({ type: 'error', title: '无法加载云端文件', body: res?.error || '' });
    if (/\.pdf$/i.test(path)) return openPdf(res.localPath);
    ctx.dialogs.modal({
      title: res.name || baseName(path),
      width: 760,
      subtitle: 'Overleaf 云端图片预览',
      body: `<div style="display:flex;justify-content:center;align-items:center;max-height:70vh;overflow:auto"><img src="${escapeHtml(api.assetUrl(res.localPath))}" alt="${escapeHtml(res.name || '')}" style="max-width:100%;max-height:66vh;object-fit:contain" /></div>`
    });
    return;
  }
  if(/\.pdf$/i.test(path))return openPdf(path);
  if (!/\.(tex|ltx|sty|cls|bib|md|txt|cfg|def|dtx|ins|json|latexmkrc|bst)$/i.test(path) && extOf(path)) {
    if (['png', 'jpg', 'jpeg', 'pdf', 'gif', 'svg', 'webp', 'eps'].includes(extOf(path))) {
      return toast({ type: 'info', title: '二进制文件', body: baseName(path) + ' 无法在编辑器中打开' });
    }
  }
  let doc = ctx.state.docs.get(path);
  if (!doc) {
    if (isOverleafLivePath(path)) {
      const res = await api.overleaf.liveJoinDoc(path);
      if (generation !== previewGeneration) return;
      if (!res?.ok) return toast({ type: 'error', title: '打开 Overleaf 文档失败', body: res?.error || '' });
      const model = ctx.editor.createModel(path, res.text || '');
      model.setEOL(monaco.editor.EndOfLineSequence.LF);
      doc = {
        path,
        name: res.name || baseName(path),
        model,
        dirty: false,
        mtime: Date.now(),
        viewState: null,
        savedText: res.text || '',
        isOverleafLive: true,
        docId: res.docId,
        applyingRemote: false,
        sentEdits: 0,
        seenOps: 0,
        unsent: false
      };
      ctx.state.docs.set(path, doc);
      // Collaborators may have typed between joining and this point.
      void api.overleaf.liveResendOps(doc.docId, 0);
      model.onDidChangeContent((event) => {
        if (doc.applyingRemote) return;
        const changes = (event?.changes || []).map((c) => ({
          rangeOffset: c.rangeOffset,
          rangeLength: c.rangeLength,
          text: c.text
        }));
        doc.savedText = doc.model.getValue();
        doc.dirty = false;
        editRevision++;
        pushOverleafEdit(doc, changes);
        if (ctx.state.overleafLive?.compileMode === 'local') scheduleLivePreview();
        refreshOutlineSoon();
        updateStats();
      });
    } else {
      const res = await api.fs.read(path);
      if (generation !== previewGeneration) return;
      if (!res.ok) return toast({ type: 'error', title: '读取失败', body: res.error || '' });
      if (res.binary) return toast({ type: 'info', title: '暂不支持预览此类型', body: baseName(path) });
      const model = ctx.editor.createModel(path, res.text);
      doc = {
        path,
        name: baseName(path),
        model,
        dirty: false,
        mtime: res.mtime,
        viewState: null,
        savedText: res.text,
        encoding: res.encoding || 'utf-8',
        bom: Boolean(res.bom),
        eol: res.eol || 'LF'
      };
      ctx.state.docs.set(path, doc);
      model.onDidChangeContent(() => {
        doc.dirty = doc.model.getValue() !== doc.savedText;
        editRevision++;
        scheduleAutosave(doc);
        scheduleLivePreview();
        refreshOutlineSoon();
        renderTabs();
        updateStats();
      });
    }
  }
  if (ctx.state.activePath && ctx.state.activePath !== path) {
    ctx.editor.saveViewState();
  }
  ctx.state.activePath = path;
  ctx.editor.attach(doc, doc.viewState);
  setEmptyState(false);
  renderTabs();
  renderBreadcrumbs();
  renderExternalConflictBanner();
  updateDocumentMetaStatus(doc);
  updateStats();
  ctx.editor.doParse();
  ctx.state.previewMode = extOf(path) === 'md' ? 'markdown' : 'pdf';
  if (ctx.state.previewMode === 'markdown') showMarkdownPane();
  else restorePdfPane();
  if (opts.line) ctx.editor.revealLine(opts.line, opts.column || 1, opts.flash);
  renderOverleafUsers();
  ctx.sidebar.refreshLive();
  if (!isOverleafLivePath(path)) api.settings.set('ui.lastFile.' + hashRoot(), path);
  return doc;
}

function hashRoot() {
  return BufferLikeHash(ctx.state.project.root);
}
function BufferLikeHash(str) {
  let h = 0;
  for (let i = 0; i < (str || '').length; i++) h = (h * 31 + str.charCodeAt(i)) | 0;
  return Math.abs(h).toString(36).slice(0, 10);
}

async function newDocument() {
  if (!ctx.state.project.root) return ctx.cmd('project.new');
  const name = await ctx.dialogs.prompt({ title: '新建 LaTeX 文件', label: '文件名', value: 'untitled.tex', confirmText: '创建' });
  if (!name) return;
  const cls = ctx.state.settings.files.defaultDocClass || 'ctexart';
  const content = `\\documentclass[11pt]{${cls}}\n\\usepackage{amsmath,amssymb}\n\\usepackage{graphicx}\n\n\\begin{document}\n\n\\end{document}\n`;
  const res = await api.fs.createFile(ctx.state.project.root, name, content);
  if (!res.ok) return toast({ type: 'error', title: '创建失败', body: res.error });
  await ctx.sidebar.refreshFiles();
  await refreshAssets();
  openDocument(res.path);
}

function saveDocument(path = ctx.state.activePath, options = {}) {
  const doc = ctx.state.docs.get(path);
  if (!doc) return Promise.resolve(false);
  const pending = (doc.saveQueue || Promise.resolve()).catch(() => false).then(() => {
    if (ctx.state.docs.get(path) !== doc) return false;
    return saveDocumentNow(path, options);
  });
  doc.saveQueue = pending;
  return pending;
}

/**
 * Write an open document unless its file changed on disk since it was last read or saved.
 * In that case nothing is written and the conflict banner offers the choice.
 */
async function writeDocument(doc, text, opts = {}) {
  if (externalConflicts.has(doc.path)) return { ok: false, conflict: true };
  for (;;) {
    const res = await api.fs.write(doc.path, text, { ...opts, expectedMtime: doc.mtime });
    if (!res?.conflict) return res;
    // Touched, but with the text we already know: nothing would be lost.
    if (res.disk.text === doc.savedText || res.disk.text === text) { doc.mtime = res.disk.mtime; continue; }
    setExternalConflict(doc.path, res.disk);
    renderExternalConflictBanner();
    return res;
  }
}

function setExternalConflict(path, disk) {
  externalConflicts.set(path, {
    path,
    diskText: disk.text,
    diskMtime: disk.mtime,
    diskEncoding: disk.encoding,
    diskBom: disk.bom,
    diskEol: disk.eol
  });
}

function notifyExternalConflict(doc) {
  toast({
    type: 'warn',
    title: '文件已被外部程序修改，尚未保存',
    body: `${doc.name}：请在编辑器上方选择重新加载或保留我的`,
    timeout: 7000,
    onClick: () => { void openDocument(doc.path); }
  });
}

async function saveDocumentNow(path, { silent = false, auto = false } = {}) {
  const doc = ctx.state.docs.get(path);
  if (!doc) return false;
  if (doc.isOverleafLive) {
    doc.dirty = false;
    if (!silent) {
      setBuildStatus('ok', '已实时同步到 Overleaf');
      if (ctx.state.settings.build.buildOnSave) ctx.cmd('build.run', { background: true });
    }
    return true;
  }
  const text = doc.model.getValue();
  const res = await writeDocument(doc, text);
  if (res.conflict) {
    if (!auto) notifyExternalConflict(doc);
    return false;
  }
  if (!res.ok) {
    toast({ type: 'error', title: '保存失败', body: res.error });
    return false;
  }
  if (ctx.state.docs.get(path) !== doc) return false;
  doc.dirty = doc.model.getValue() !== text;
  doc.savedText = text;
  doc.mtime = res.mtime;
  if (ctx.state.settings.files.historyEnabled) await api.history.snapshot(path, text, 'save');
  renderTabs();
  if (!silent) {
    setBuildStatus(ctx.state.build.state, ctx.state.build.state === 'ok' ? '已保存 · 编译成功' : '已保存');
    if (ctx.state.settings.build.buildOnSave) ctx.cmd('build.run', { background: true });
  }
  return true;
}

async function saveAll() {
  for (const [path, doc] of ctx.state.docs) {
    if (doc.dirty && !(await saveDocument(path, { silent: true }))) return false;
  }
  const saved = ![...ctx.state.docs.values()].some(doc => doc.dirty);
  if (saved) toast({ type: 'success', title: '全部文件已保存' });
  return saved;
}

async function closeDocument(path = ctx.state.activePath) {
  const doc = ctx.state.docs.get(path);
  if (!doc) {
    if (!ctx.state.docs.size) return;
    return;
  }
  if (doc.dirty && !doc.isOverleafLive) {
    const keep = await ctx.dialogs.confirm({
      title: '未保存的修改',
      message: `「${doc.name}」有未保存的修改，是否保存后关闭？`,
      confirmText: '保存并关闭',
      cancelText: '取消'
    });
    if (!keep) return;
    const ok = await saveDocument(path, { silent: true });
    if (!ok || doc.dirty) return;
  }
  if (doc.isOverleafLive && doc.docId) {
    void api.overleaf.liveLeaveDoc(doc.docId).catch(() => {});
  }
  const paths = Array.from(ctx.state.docs.keys());
  const idx = paths.indexOf(path);
  ctx.state.docs.delete(path);
  externalConflicts.delete(path);
  try {
    doc.model.dispose();
  } catch {}
  clearTimeout(autosaveTimers.get(path));
  autosaveTimers.delete(path);
  if (ctx.state.activePath === path) {
    const next = paths[idx + 1] || paths[idx - 1];
    ctx.state.activePath = '';
    if (next && ctx.state.docs.has(next)) {
      const nextDoc = ctx.state.docs.get(next);
      ctx.state.activePath = next;
      ctx.editor.attach(nextDoc, nextDoc.viewState);
      ctx.editor.doParse();
      renderBreadcrumbs();
      updateStats();
    } else {
      ctx.editor.editor.setModel(null);
      ctx.editor.model = null;
      ctx.editor.activeDoc = null;
      ctx.editor.blocks = [];
      setEmptyState(true);
    }
  }
  renderTabs();
  renderExternalConflictBanner();
}

function closeAllDocuments() {
  for (const timer of autosaveTimers.values()) clearTimeout(timer);
  autosaveTimers.clear();
  externalConflicts.clear();
  for (const [path, doc] of ctx.state.docs) {
    try {
      doc.model.dispose();
    } catch {}
  }
  ctx.state.docs.clear();
  ctx.state.activePath = '';
  ctx.editor.editor.setModel(null);
  ctx.editor.model = null;
  ctx.editor.activeDoc = null;
  renderExternalConflictBanner();
}

function remapOpenDocPaths(oldPath, newPath) {
  if (!oldPath || !newPath || oldPath === newPath) return 0;
  const norm = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
  const oldNorm = norm(oldPath);
  const oldClean = String(oldPath).replace(/[\\/]+$/, '');
  const newClean = String(newPath).replace(/[\\/]+$/, '');
  const matches = (p) => {
    const n = norm(p);
    return n === oldNorm || n.startsWith(oldNorm + '/');
  };
  const remap = (p) => {
    const n = norm(p);
    if (n === oldNorm) return newClean;
    const suffix = String(p).slice(oldClean.length);
    return newClean + suffix;
  };

  let remapped = 0;
  const entries = Array.from(ctx.state.docs.entries());
  for (const [p, doc] of entries) {
    if (!matches(p)) continue;
    const nextPath = remap(p);
    ctx.state.docs.delete(p);
    doc.path = nextPath;
    doc.name = baseName(nextPath);
    ctx.state.docs.set(nextPath, doc);
    if (autosaveTimers.has(p)) {
      clearTimeout(autosaveTimers.get(p));
      autosaveTimers.delete(p);
      if (doc.dirty) scheduleAutosave(doc);
    }
    if (externalConflicts.has(p)) {
      const c = externalConflicts.get(p);
      externalConflicts.delete(p);
      externalConflicts.set(nextPath, { ...c, path: nextPath });
    }
    if (ctx.state.activePath === p) {
      ctx.state.activePath = nextPath;
    }
    try {
      if (doc.model && ctx.editor?.languageFor) {
        monaco.editor.setModelLanguage(doc.model, ctx.editor.languageFor(nextPath));
      }
    } catch {}
    remapped += 1;
  }

  if (ctx.state.project.rootFile && matches(ctx.state.project.rootFile)) {
    ctx.state.project.rootFile = remap(ctx.state.project.rootFile);
    const rn = $('#sbRootName');
    if (rn) rn.textContent = baseName(ctx.state.project.rootFile);
  }
  if (remapped > 0) {
    renderTabs();
    renderBreadcrumbs();
    renderExternalConflictBanner();
  }
  return remapped;
}

async function reloadDocument(path = ctx.state.activePath) {
  const doc = ctx.state.docs.get(path);
  if (!doc) return;
  if (doc.dirty) {
    const ok = await ctx.dialogs.confirm({ title: '重新载入', message: '放弃未保存的修改并从磁盘重新载入？', confirmText: '重新载入', danger: true });
    if (!ok) return;
  }
  const res = await api.fs.read(path);
  if (!res.ok) return toast({ type: 'error', title: '读取失败', body: res.error });
  doc.model.pushEditOperations([], [{ range: doc.model.getFullModelRange(), text: res.text }], () => null);
  doc.savedText = res.text;
  doc.dirty = false;
  doc.mtime = res.mtime;
  externalConflicts.delete(path);
  renderExternalConflictBanner();
  renderTabs();
  ctx.editor.doParse();
  updateStats();
}

function scheduleAutosave(doc) {
  if (!ctx.state.settings.editor.autosave) return;
  const delay = Number(ctx.state.settings.editor.autosaveDelay) || 1500;
  clearTimeout(autosaveTimers.get(doc.path));
  autosaveTimers.set(
    doc.path,
    setTimeout(() => {
      if (doc.dirty) saveDocument(doc.path, { silent: true, auto: true });
    }, delay)
  );
}

function scheduleLivePreview() {
  if (!ctx.state.settings.build.livePreview) return;
  if (!ctx.state.project.root) return;
  if (extOf(ctx.state.activePath) !== 'tex') return;
  clearTimeout(liveTimer);
  const delay = Number(ctx.state.settings.build.liveDelay) || 900;
  liveTimer = setTimeout(() => ctx.cmd('build.run', { live: true }), delay);
}

async function cycleTab(delta) {
  const paths = Array.from(ctx.state.docs.keys());
  if (paths.length < 2) return;
  const idx = paths.indexOf(ctx.state.activePath);
  const next = paths[(idx + delta + paths.length) % paths.length];
  await openDocument(next);
}

function markDirty() {
  const doc = ctx.state.docs.get(ctx.state.activePath);
  if (!doc) return;
  doc.dirty = doc.isOverleafLive ? false : doc.model.getValue() !== doc.savedText;
  renderTabs();
}

/* --------------------------------------------------------------------- tabs */
function renderTabs() {
  const tabs = $('#tabs');
  if (!tabs) return;
  const docs = Array.from(ctx.state.docs.values());
  if (!docs.length) {
    tabs.innerHTML = '';
    return;
  }
  tabs.innerHTML = docs
    .map((doc) => {
      const active = doc.path === ctx.state.activePath;
      return `<div class="tab ${active ? 'active' : ''}" data-path="${escapeHtml(doc.path)}" title="${escapeHtml(doc.path)}">
        <svg aria-hidden="true" class="ico t-ico"><use href="#i-${doc.icon || iconForPath(doc.path)}"/></svg>
        <span class="t-name">${escapeHtml(doc.name)}</span>
        ${doc.dirty ? '<span class="t-dirty"></span>' : ''}
        <button class="t-close" title="关闭">${icon('close')}</button>
      </div>`;
    })
    .join('');
  for (const tab of $$('.tab', tabs)) {
    const path = tab.dataset.path;
    tab.addEventListener('click', (e) => {
      if (e.target.closest('.t-close')) {
        e.stopPropagation();
        closeDocument(path);
        return;
      }
      if (path !== ctx.state.activePath) openDocument(path);
    });
    tab.addEventListener('auxclick', (e) => {
      if (e.button === 1) closeDocument(path);
    });
    tab.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      openMenu({ getBoundingClientRect: () => ({ left: e.clientX, right: e.clientX, top: e.clientY, bottom: e.clientY }), contains: () => false }, [
        { label: '关闭', icon: 'close', onClick: () => closeDocument(path) },
        { label: '关闭其他', icon: 'close', onClick: async () => {
          for (const p of Array.from(ctx.state.docs.keys())) if (p !== path) await closeDocument(p);
        } },
        { label: '关闭全部', icon: 'close', onClick: async () => {
          for (const p of Array.from(ctx.state.docs.keys())) await closeDocument(p);
        } },
        { separator: true },
        { label: '复制路径', icon: 'copy', onClick: () => copyText(path) },
        { label: '在资源管理器中显示', icon: 'external', onClick: () => api.showItemInFolder(path) }
      ], { align: 'left' });
    });
  }
}

function iconForPath(path) {
  const ext = extOf(path);
  return fileIcon(ext);
}

function renderBreadcrumbs() {
  const box = $('#breadcrumbs');
  if (!box) return;
  const doc = ctx.state.docs.get(ctx.state.activePath);
  if (!doc) {
    box.innerHTML = '';
    return;
  }
  const rel = relPath(ctx.state.project.root, doc.path);
  const parts = rel.split(/[\\/]/);
  const crumbs = parts.map((p, i) => `<span class="bc-item ${i === parts.length - 1 ? 'current' : 'clickable'}" data-i="${i}">${i === parts.length - 1 ? '' : icon('chevron-right') .replace('class="ico', 'class="bc-sep ico')}${escapeHtml(p)}</span>`);
  const maxLine = ctx.editor?.model ? ctx.editor.model.getLineCount() : 1;
  const cursorLine = Math.min(maxLine, ctx.editor?.lastCursor?.line || 1);
  const env = ctx.editor?.model ? ctx.editor.envStackAt(cursorLine, ctx.editor.lastCursor.col) : [];
  box.innerHTML = `${icon(iconForPath(doc.path))}${crumbs.join('')}
    <span class="bc-ctx">${env.length ? `<span class="chip accent">${escapeHtml(env[env.length - 1])}</span>` : ''}<span class="chip">${extOf(doc.path).toUpperCase() || 'TEXT'}</span></span>`;
}

/* --------------------------------------------------------------------- build */
async function loadCachedPreview(generation = previewGeneration) {
  try {
    const res = await api.build.existing();
    if (generation !== previewGeneration) return false;
    window.__cachedDebug = res;
    if (res?.ok && (res.pdf || res.pages?.length)) {
      handleBuildDone({ ...res, ok: true, cached: true, live: true, problems: [], duration: 0 });
      return true;
    }
  } catch (err) {
    console.warn('[cached pdf]', err.message);
  }
  return false;
}

async function openPreviewOnLoad(generation = previewGeneration) {
  let loaded = await loadCachedPreview(generation);
  if (generation !== previewGeneration) return;
  if (!loaded) {
    // TeX tools may still be detecting when the first project opens.
    try { ctx.state.texInfo = await api.tex.refresh(); } catch {}
    if (generation !== previewGeneration) return;
    loaded = await loadCachedPreview(generation);
  }
  if (!loaded) {
    await new Promise((r) => setTimeout(r, 450));
    if (generation !== previewGeneration) return;
    loaded = await loadCachedPreview(generation);
  }
  if (loaded || generation !== previewGeneration) return;
  if (ctx.state.settings.build.livePreview && !info?.capture?.enabled) {
    setTimeout(() => { if (generation === previewGeneration) ctx.cmd('build.run', { live: true }); }, 500);
  }
}

async function checkUpdates(manual = false) {
  if (checkUpdates._inFlight) return;
  checkUpdates._inFlight = true;
  try {
    const res = await api.update.check().catch((err) => ({ ok: false, error: err.message }));
    if (!res || !res.ok) {
      if (manual) {
        toast({
          type: 'warn',
          title: '无法检查更新',
          body: res?.error || '网络请求失败，点击前往发布页查看',
          timeout: 5200,
          onClick: () => openUpdateDownload(api, {}, toast)
        });
      }
      return;
    }
    const now = Date.now();
    ctx.state.settings.general.lastUpdateCheck = now;
    await api.settings.set('general.lastUpdateCheck', now);
    if (!res.hasUpdate) {
      if (manual) toast({ type: 'success', title: '已是最新版本', body: '当前 ' + res.current, timeout: 2600 });
      return;
    }
    const go = await ctx.dialogs.confirm({
      title: '发现新版本 ' + res.latest,
      message: '当前版本 ' + res.current + '，最新版本 ' + res.latest + '。',
      detail: String(res.notes || '').replace(/[#*_\u0060>]/g, '').slice(0, 500),
      confirmText: '前往下载',
      cancelText: '稍后'
    });
    if (go) await openUpdateDownload(api, res, toast);
  } finally {
    checkUpdates._inFlight = false;
  }
}

const isAutoBuild = (opts) => Boolean(opts?.live || opts?.background);

/** A build asked for during another one runs afterwards, if there is anything new to compile. */
function queueBuild(opts) {
  if (pendingBuild && isAutoBuild(opts)) pendingBuild = { ...pendingBuild, live: Boolean(pendingBuild.live && opts.live) };
  else pendingBuild = opts;
}

function flushPendingBuild() {
  if (!pendingBuild || buildPreparing || ctx.state.build.running) return;
  const opts = pendingBuild;
  pendingBuild = null;
  const edited = !currentBuild || currentBuild.revision !== editRevision;
  if (edited || (!isAutoBuild(opts) && isAutoBuild(currentBuild.opts))) void runBuild(opts);
}

async function runBuild(opts = {}) {
  if (buildPreparing || ctx.state.build.running) return queueBuild(opts);
  currentBuild = { opts, revision: editRevision };
  try { await runBuildNow(opts); } finally { setTimeout(flushPendingBuild, 0); }
}

async function runBuildNow(opts) {
  const generation = previewGeneration;
  if (ctx.state.overleafLive?.active) {
    const isLocalMirror = ctx.state.overleafLive.compileMode === 'local';
    if (isLocalMirror) {
      if (opts.live && !ctx.state.settings.build.livePreview) return;
      buildPreparing = true;
      try {
        if (!Object.values(ctx.state.texInfo?.engines || {}).some(Boolean)) {
          const info = await api.tex.refresh();
          ctx.state.texInfo = info;
          if (!Object.values(info.engines || {}).some(Boolean)) {
            toast({ type: 'error', title: '未检测到本地 LaTeX 引擎', body: '请安装 TeX Live / MiKTeX，或在编译菜单切回 Overleaf 云端编译', timeout: 7000 });
            return;
          }
        }
        if (generation !== previewGeneration) return;
        buildStartedAt = Date.now();
        ctx.state.log = '';
        setBuildStatus('building', (!ctx.state.overleafLive.mirrorReady || opts.forceSync) ? '同步 Overleaf 镜像并本地编译…' : '本地极速编译中…');
        ctx.preview.setBusy(true);
        const res = await api.overleaf.liveCompileLocal({
          live: Boolean(opts.live),
          background: Boolean(opts.background),
          forceSync: Boolean(opts.forceSync)
        });
        if (generation !== previewGeneration) return;
        if (res?.cancelled || res?.queued) {
          ctx.preview.setBusy(false);
          setBuildStatus('idle', '空闲');
          return;
        }
        if (res?.needsProjectBuild) {
          ctx.preview.setBusy(false);
          setBuildStatus('idle', '点击编译以加载项目配置');
          return;
        }
        ctx.state.overleafLive.mirrorReady = true;
        handleBuildDone({
          ...res,
          ok: Boolean(res?.ok),
          rootFile: res?.rootFile || ctx.state.project.rootFile,
          live: Boolean(opts.live || opts.background)
        });
      } catch (err) {
        handleBuildDone({ ok: false, error: err.message, rootFile: ctx.state.project.rootFile });
      } finally {
        buildPreparing = false;
      }
      return;
    }
    if (opts.live) return;
    buildPreparing = true;
    try {
      buildStartedAt = Date.now();
      ctx.state.log = '';
      setBuildStatus('building', 'Overleaf 云端编译中…');
      ctx.preview.setBusy(true);
      const res = await api.overleaf.liveCompile({
        stopOnFirstError: Boolean(ctx.state.overleafLive?.stopOnFirstError),
        retryOnThrottle: Boolean(opts.retryOnThrottle),
        draft: Boolean(ctx.state.overleafLive?.draft)
      });
      if (generation !== previewGeneration) return;
      ctx.state.log = res?.log || '';
      handleBuildDone({
        ...res,
        ok: Boolean(res?.ok),
        rootFile: res?.rootFile || ctx.state.project.rootFile,
        live: Boolean(opts.background)
      });
    } catch (err) {
      handleBuildDone({ ok: false, error: err.message, rootFile: ctx.state.project.rootFile });
    } finally {
      buildPreparing = false;
    }
    return;
  }
  if (!ctx.state.project.root) {
    toast({ type: 'warn', title: '请先打开项目', body: '编译需要一个包含主文档的项目文件夹' });
    return;
  }
  if (opts.live && !ctx.state.settings.build.livePreview) return;
  buildPreparing = true;
  try {
    if (!Object.values(ctx.state.texInfo?.engines || {}).some(Boolean)) {
      const res = await api.tex.refresh();
      ctx.state.texInfo = res;
      if (!Object.values(res.engines || {}).some(Boolean)) {
        return toast({ type: 'error', title: '未检测到 LaTeX 引擎', body: '请在设置 → 宏包与 TeX 环境中指定 TeX 发行版路径', timeout: 7000 });
      }
    }
    // Compilation reads disk, including included files, regardless of build-on-save.
    for (const [path, doc] of ctx.state.docs) {
      if (doc.dirty && !(await saveDocument(path, { silent: true, auto: isAutoBuild(opts) }))) return;
    }
    if (generation !== previewGeneration) return;
    buildStartedAt = Date.now();
    setBuildStatus('building', '编译中…');
    ctx.preview.setBusy(true);
    const res = await api.build.run({
      file: opts.file || ctx.state.activePath,
      forceFile: Boolean(opts.forceFile),
      live: !!opts.live,
      background: !!opts.background
    });
    if (generation !== previewGeneration) return;
    if (res?.needsProjectBuild) {
      ctx.preview.setBusy(false);
      setBuildStatus('idle', '点击编译以加载项目配置');
    }
    if (res && res.error) {
      if(ctx.state.build.state!=='error')handleBuildDone({...res,ok:false,rootFile:res.rootFile||ctx.state.project.rootFile});
    }
  } catch (err) {
    handleBuildDone({ok:false,error:err.message,rootFile:ctx.state.project.rootFile});
  } finally {
    buildPreparing = false;
  }
}

async function stopBuild() {
  if (ctx.state.build.stopping) return;
  pendingBuild = null;
  ctx.state.build.stopping = true;
  ctx.ribbon.refresh();
  try {
    if (ctx.state.overleafLive?.active) {
      await api.overleaf.liveStopCompile();
      setBuildStatus('idle', ctx.state.overleafLive.compileMode === 'local' ? '本地镜像编译已停止' : '云端编译已停止');
      if (ctx.preview.currentPdf()) ctx.preview.updateDocumentStatus('编译已停止 · 当前显示上次成功的 PDF');
      ctx.preview.setBusy(false);
      return;
    }
    await api.build.stop();
    if (!(await api.build.state()).running) {
      setBuildStatus('idle', '已停止');
      if(ctx.preview.currentPdf())ctx.preview.updateDocumentStatus('编译已停止 · 当前显示上次成功的 PDF');
      ctx.preview.setBusy(false);
    }
  } catch (err) {
    ctx.state.build.stopping = false;
    ctx.ribbon.refresh();
    toast({ type: 'error', title: '停止编译失败', body: err.message });
  }
}

async function cleanBuild(all = false) {
  if (ctx.state.overleafLive?.active) {
    if (ctx.state.overleafLive.compileMode === 'local') {
      const res = await api.overleaf.liveCleanMirror(all);
      if (res?.ok) {
        toast({ type: 'success', title: '已清理本地镜像编译缓存', body: `删除 ${res.removed || 0} 项，正在重新编译…` });
        void runBuild();
      } else {
        toast({ type: 'error', title: '清理本地镜像缓存失败', body: res?.error || '' });
      }
      return;
    }
    const res = await api.overleaf.liveClearCompileCache();
    if (res?.ok) {
      toast({ type: 'success', title: '已清除 Overleaf 云端缓存', body: '正在从头重新编译…' });
      void runBuild();
    } else {
      toast({ type: 'error', title: '清除云端缓存失败', body: res?.error || '' });
    }
    return;
  }
  const plan=await api.build.cleanPlan(all);
  if(!plan.ok)return toast({type:'error',title:'无法清理',body:plan.error});
  if(!plan.files.length)return toast({type:'info',title:'没有可清理的文件'});
  if(!await ctx.dialogs.confirm({title:'清理编译产物',message:`将清理 ${plan.files.length} 项，共 ${formatBytes(plan.bytes)}。${all?'包含生成的 PDF。':'保留 PDF。'}`,detail:plan.files.map(f=>f.file).join('\n'),confirmText:'清理',danger:true}))return;
  const res = await api.build.clean(all);
  if (res.ok) toast({ type: 'success', title: '已清理过程文件', body: `删除 ${res.removed} 项` });
  else toast({ type: 'error', title: '清理失败', body: res.error });
}

function setBuildStatus(state, text) {
  state = state === 'building' ? 'running' : state;
  ctx.state.build.state = state;
  ctx.state.build.running = state === 'running';
  if (state !== 'running') ctx.state.build.stopping = false;
  const sb = $('#sbBuild');
  const dot = $('#sbDot');
  const label = $('#sbBuildText');
  if (!sb) return;
  sb.classList.remove('building', 'ok', 'err');
  if (state === 'running') sb.classList.add('building');
  else if (state === 'ok') sb.classList.add('ok');
  else if (state === 'error') sb.classList.add('err');
  if (label) label.textContent = text || (state === 'ok' ? '编译成功' : state === 'error' ? '编译失败' : '空闲');
  ctx.emit('build:state', { state, text });
  if (pendingBuild && state !== 'running') setTimeout(flushPendingBuild, 0);
}

function handleBuildDone(result) {
  if (previewSuspended) return;
  if(result.cached&&ctx.state.externalPdf)return;
  if (result.projectRoot && (result.projectRoot !== ctx.state.project.root || result.revision !== ctx.state.project.revision)) return;
  const isStandaloneTarget = Boolean(result.rootFile && result.rootFile !== ctx.state.project.rootFile && !result.cached);
  if (result.cached && result.rootFile && result.rootFile !== ctx.state.project.rootFile) return;
  const hasUsablePdf = Boolean((result.ok || result.partialOk) && (result.previewPdf || result.pdf));
  ctx.state.build.running = false;
  ctx.state.build.result = result;
  ctx.state.build.state = result.ok ? 'ok' : 'error';
  ctx.state.problems = [...(result.problems || [])];
  problemCursor = -1;
  if(!result.ok&&!result.partialOk&&!ctx.state.problems.some(p=>p.severity==='error'))ctx.state.problems.push({severity:'error',file:result.rootFile||ctx.state.project.rootFile,line:0,message:result.error||'编译未成功，请查看原始日志末尾',source:'texora'});
  const errorCount=ctx.state.problems.filter(p=>p.severity==='error').length;
  if(!result.ok)ctx.state.log+='\n— 本次失败的日志末尾 —\n'+(result.transcriptTail||result.error||'未收到排版日志，请检查引擎与文件写入权限。')+'\n';
  ctx.preview.setBusy(false);
  const statusText = result.cached
    ? '已加载 PDF'
    : result.ok
      ? `编译成功 · ${(result.duration / 1000).toFixed(1)}s`
      : result.partialOk
        ? `已生成 PDF（含 ${errorCount} 个错误）`
        : `编译失败 · ${errorCount} 个错误`;
  setBuildStatus(result.ok ? 'ok' : 'error', statusText);
  lastPages = result.pages || [];
  const pdfIdentity = result.rootFile || ctx.state.project.rootFile;
  if (ctx.state.previewMode !== 'markdown') {
    if (hasUsablePdf) {
      ctx.state.externalPdf = '';
      void ctx.preview.openPdf(result.previewPdf || result.pdf, { identity: pdfIdentity, at: result.at || Date.now() });
    } else if (result.ok && result.pages?.length) {
      ctx.preview.render(result.pages, { keepZoom: true });
    } else if (!result.ok && ctx.preview.currentPdf()) {
      ctx.preview.hidePlaceholder();
    } else {
      ctx.preview.showPlaceholder(result.ok ? 'PDF 已生成，但预览渲染失败；请查看编译日志或用外部阅读器打开' : '编译失败，请查看问题面板');
    }
  }
  renderProblems();
  updateBadges();
  ctx.editor.setProblems(ctx.state.problems);
  setTimeout(() => ctx.editor.refreshMathZones(), 1200);
  ctx.sidebar.refreshLive();
  ctx.ribbon.refresh();
  if (result.effectiveEngine && !ctx.state.overleafLive?.active) {
    const sbEngine = $('#sbEngine');
    if (sbEngine) {
      sbEngine.textContent = result.effectiveEngine;
      sbEngine.title = result.magicSource
        ? `由魔法注释指定（${baseName(result.magicSource)}）`
        : isStandaloneTarget
          ? `编译目标：${baseName(result.rootFile)}`
          : '当前本地编译引擎';
    }
  }
  const firstErr = ctx.state.problems.find((p) => p.severity === 'error');
  if (!result.ok) {
    if (result.partialOk) {
      ctx.preview.updateDocumentStatus(`已更新 PDF · 含 ${errorCount} 个非致命错误`);
    } else if (ctx.preview.currentPdf()) {
      ctx.preview.updateDocumentStatus('编译失败 · 当前显示上次成功的 PDF');
    }
    problemsTab = 'log';
    openProblems(true);
    if (!result.live && (!ctx.state.build.lastToast || Date.now() - ctx.state.build.lastToast > 4000)) {
      ctx.state.build.lastToast = Date.now();
      toast({
        type: result.partialOk ? 'warn' : 'error',
        title: result.partialOk ? '已生成 PDF（存在非致命错误）' : '编译失败',
        body: firstErr ? `${baseName(firstErr.file || '')}${firstErr.line ? ':' + firstErr.line : ''} ${firstErr.message}`.slice(0, 140) : '请查看问题面板',
        timeout: 6000
      });
    }
  } else if (!result.live && !result.cached) {
    toast({ type: 'success', title: '编译成功', body: `${((result.duration || 0) / 1000).toFixed(1)}s`, timeout: 2600 });
  }
  // Shell-escape per-project trust prompt
  const shellTrustRoot = result.shellEscapeRoot || result.projectRoot || ctx.state.project.root;
  if (result.needsShellEscape && !result.live && ctx.state.settings.build.shellEscape === 'ask' && shellTrustRoot) {
    const projKey = String(shellTrustRoot).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    if (!promptedShellEscapeProjects.has(projKey)) {
      promptedShellEscapeProjects.add(projKey);
      void promptTrustShellEscape(shellTrustRoot, result.shellEscapePackages || []);
    }
  }
  // Missing package / TeX file prompt (broad allowlist: .sty/.cls/.def/.fd/.bst/.tfm/...)
  const missing = (result.problems || []).find((p) => p.missingFile && !/[\\/]/.test(p.missingFile) && INSTALLABLE_TEX_FILE_RE.test(p.missingFile));
  if (missing && ctx.state.settings.build.autoInstallMissing === 'ask') {
    // Automatic builds repeat on every edit: ask once per file and project. A manual build asks again.
    const key = `${shellTrustRoot}\n${missing.missingFile}`;
    if (!installPromptOpen && (!isAutoBuild(result) || !promptedMissingFiles.has(key))) {
      promptedMissingFiles.add(key);
      installPromptOpen = true;
      void promptInstallPackage(missing.missingFile).finally(() => { installPromptOpen = false; });
    }
  }
  updateStats();
}

async function promptTrustShellEscape(projectRoot, pkgs = []) {
  const pkgText = pkgs.length ? `（${pkgs.join(', ')}）` : '';
  const ok = await ctx.dialogs.confirm({
    title: '启用 -shell-escape 外部命令权限',
    message: `当前项目使用的宏包${pkgText}需要启用 -shell-escape 才能完成编译，是否信任此项目并重新编译？`,
    detail: `项目路径：${projectRoot}\n仅对该项目生效，可在「设置 → 编译与预览」中随时修改策略。`,
    confirmText: '信任并重编'
  });
  if (!ok) return;
  const res = await api.build.trustShellEscape(projectRoot);
  if (!res?.ok) return toast({ type: 'error', title: '设置失败', body: res?.error || '' });
  toast({ type: 'success', title: '已信任此项目的 -shell-escape', body: '正在重新编译…' });
  ctx.cmd('build.run');
}

async function promptInstallPackage(missingFile) {
  const display = String(missingFile || '').trim();
  const ok = await ctx.dialogs.confirm({
    title: '缺少宏包或 TeX 文件',
    message: `检测到缺失文件 ${display}，是否立即查找并下载安装所属宏包？`,
    detail: `使用镜像：${ctx.state.settings.build.mirror || '默认 CTAN'} · 安装完成后将自动重新编译`,
    confirmText: '安装并重编'
  });
  if (!ok) return;
  const res = await api.tex.installPackage(display);
  if (!res.ok) return toast({ type: 'error', title: '安装失败', body: res.error, timeout: 7000 });
  toast({ type: 'success', title: `${display} 已安装`, body: '正在重新编译…' });
  ctx.cmd('build.run');
}

function updateBadges() {
  const errors = ctx.state.problems.filter((p) => p.severity === 'error').length;
  const warnings = ctx.state.problems.filter((p) => p.severity === 'warning').length;
  $('#badgeAll').textContent = String(ctx.state.problems.length);
  $('#badgeErr').textContent = String(errors);
  $('#badgeWarn').textContent = String(warnings);
  const sb = $('#sbProblemsText');
  if (sb) sb.textContent = `${errors} 错误 · ${warnings} 警告`;
  const sbProblems = $('#sbProblems');
  if (sbProblems) { sbProblems.classList.toggle('has-error', errors > 0); sbProblems.classList.toggle('has-warning', !errors && warnings > 0); }
}

function openProblems(open = true) {
  problemsOpen = open;
  $('#problems').classList.toggle('open', open);
  ctx.state.settings.ui.problemsOpen = open;
  if (open) renderProblems();
}

function toggleProblems() {
  openProblems(!problemsOpen);
}

async function stepProblem(delta = 1) {
  const all = ctx.state.problems || [];
  const errors = all.filter((p) => p.severity === 'error');
  const navList = errors.length ? errors : all;
  if (!navList.length) {
    toast({ type: 'info', title: '没有编译错误或问题', timeout: 1800 });
    return;
  }
  if (problemCursor < 0 || problemCursor >= navList.length) {
    problemCursor = delta >= 0 ? 0 : navList.length - 1;
  } else {
    problemCursor = ((problemCursor + delta) % navList.length + navList.length) % navList.length;
  }
  const p = navList[problemCursor];
  if (!p) return;

  if (p.file && p.file !== ctx.state.activePath) {
    if (isOverleafLivePath(p.file)) {
      await gotoLocation({ file: p.file, line: p.line || 1, column: p.column || 1, flash: true });
    } else {
      const st = await api.fs.stat(p.file);
      if (st.ok && !st.dir) {
        await gotoLocation({ file: p.file, line: p.line || 1, column: p.column || 1, flash: true });
      } else {
        toast({ type: 'info', title: '无法定位', body: p.message || '该问题没有可跳转的源码位置' });
        return;
      }
    }
  } else {
    await gotoLocation({ line: p.line || 1, column: p.column || 1, flash: true });
  }

  // Highlight active row in problems panel if visible
  const body = $('#problemsBody');
  if (problemsOpen && body && problemsTab !== 'log') {
    const visibleList = ctx.state.problems.filter((item) => problemsTab === 'all' || item.severity === problemsTab);
    const visIdx = visibleList.indexOf(p);
    for (const row of $$('.problem-row', body)) {
      const isMatch = Number(row.dataset.i) === visIdx;
      row.classList.toggle('active', isMatch);
      if (isMatch) row.scrollIntoView({ block: 'nearest' });
    }
  }

  const label = errors.length ? '错误' : '问题';
  const loc = `${p.file ? baseName(p.file) : ''}${p.line ? ':' + p.line : ''}`;
  toast({
    type: p.severity === 'error' ? 'error' : 'info',
    title: `${label} ${problemCursor + 1}/${navList.length}${loc ? ' · ' + loc : ''}`,
    body: String(p.message || '').slice(0, 140),
    timeout: 2600
  });
}

function renderProblems() {
  const body = $('#problemsBody');
  if (!body) return;
  if (problemsTab === 'log') {
    body.innerHTML = `<div class="log-view">${colorizeLog(ctx.state.log || '（暂无编译输出）')}</div>`;
    body.scrollTop = body.scrollHeight;
    return;
  }
  const list = ctx.state.problems.filter((p) => problemsTab === 'all' || p.severity === problemsTab);
  if (!list.length) {
    body.innerHTML = `<div class="empty-hint">${ctx.state.problems.length ? '当前分类没有条目' : '没有问题 · 编译输出与警告会显示在这里'}</div>`;
    return;
  }
  body.innerHTML = list
    .slice(0, 300)
    .map((p, i) => {
      const file = p.file ? baseName(p.file) : '';
      return `<div class="problem-row ${p.severity}" data-i="${i}">
        ${icon(p.severity === 'error' ? 'error' : p.severity === 'warning' ? 'alert' : 'info')}
        <span class="p-msg">${escapeHtml(p.message)}${p.detail ? `<span class="p-detail">${escapeHtml(String(p.detail).slice(0, 180))}</span>` : ''}</span>
        <span class="p-source">${escapeHtml(p.source || 'latex')}</span>
        <span class="p-loc">${escapeHtml(file)}${p.line ? ':' + p.line : ''}</span>
      </div>`;
    })
    .join('');
  for (const row of $$('.problem-row', body)) {
    const p = list[Number(row.dataset.i)];
    row.addEventListener('click', () => {
      if (!p) return;
      if (p.file && p.file !== ctx.state.activePath) {
        const file = p.file;
        api.fs.stat(file).then((st) => {
          if (st.ok && !st.dir) gotoLocation({ file, line: p.line || 1, column: p.column || 1, flash: true });
          else toast({ type: 'info', title: '无法定位', body: '该问题没有可跳转的源码位置' });
        });
      } else {
        gotoLocation({ line: p.line || 1, column: p.column || 1, flash: true });
      }
    });
  }
}

function colorizeLog(text) {
  const esc = escapeHtml(text);
  return esc
    .split('\n')
    .map((line) => {
      if (/^!|^.*:\d+: /.test(line)) return `<span class="log-err">${line}</span>`;
      if (/warning|overfull|underfull/i.test(line)) return `<span class="log-warn">${line}</span>`;
      return line;
    })
    .join('\n');
}

/* ----------------------------------------------------------------- goto etc */
async function gotoLocation({ file, line = 1, column = 1, flash = false } = {}) {
  if (file && file !== ctx.state.activePath) {
    await openDocument(file, { silent: true });
    // The file did not open: its line number means nothing in the current one.
    if (ctx.state.activePath !== file) return;
  }
  if (!ctx.state.activePath) return;
  ctx.editor.revealLine(line, column, flash);
}

/* ------------------------------------------------------------------- status */
function updateSelectionStats(selectedText) {
  const el = $('#sbSelectionStats');
  if (!el) return;
  const text = typeof selectedText === 'string' ? selectedText : (ctx.editor?.getSelectionText?.() || '');
  if (!text) {
    el.hidden = true;
    el.textContent = '';
    el.removeAttribute('title');
    return;
  }
  const st = textStats(text);
  const parts = [`选中 ${st.cjkChars} 汉字`, `${st.latinWords} 词`];
  if (st.formulas > 0) parts.push(`${st.formulas} 公式`);
  el.textContent = parts.join(' · ');
  el.title = `已选中 ${text.length} 字符（${st.cjkChars} 汉字，${st.latinWords} 英文词，${st.formulas} 公式）`;
  el.hidden = false;
}

function updateStats() {
  const doc = ctx.state.docs.get(ctx.state.activePath);
  const statsEl = $('#sbStats');
  if (!doc || !statsEl) {
    if (statsEl) statsEl.textContent = '0 字 · 0 词';
    updateSelectionStats('');
    return;
  }
  const text = doc.model.getValue();
  const st = textStats(text);
  statsEl.textContent = `${st.cjkChars} 汉字 · ${st.latinWords} 词 · ${st.formulas} 公式`;
  updateSelectionStats();
  const rootName = ctx.state.project.rootFile ? baseName(ctx.state.project.rootFile) : '未识别主文档';
  $('#sbRootName').textContent = rootName;
  $('#sbSpaces').textContent = `空格: ${ctx.state.settings.editor.indentSize || 2}`;
}

ctx.on('selection:changed', (text) => updateSelectionStats(text));

ctx.on('cursor', ({ line, col }) => {
  const elx = $('#sbCursor');
  if (!elx) return;
  const ed = ctx.editor;
  const sel = ed?.editor.getSelection();
  const extra = sel && !sel.isEmpty() ? ` (已选 ${Math.abs(sel.endLineNumber - sel.startLineNumber) + 1} 行)` : '';
  elx.textContent = `Ln ${line}, Col ${col}${extra}`;
  renderBreadcrumbs();
});

ctx.on('doc:changed', () => {
  renderTabs();
});

/* --------------------------------------------------------------- appearance */
function setTheme(mode) {
  ctx.state.settings.appearance.theme = mode;
  api.settings.set('appearance.theme', mode);
  applyAppearance();
  toast({ type: 'info', title: mode === 'light' ? '已切换到白天主题' : mode === 'dark' ? '已切换到夜晚主题' : '跟随系统主题', timeout: 1600 });
}

function toggleTheme() {
  const current = resolveTheme(ctx.state.settings.appearance.theme);
  setTheme(current === 'dark' ? 'light' : 'dark');
}

function setAccent(accent) {
  ctx.state.settings.appearance.accent = accent;
  api.settings.set('appearance.accent', accent);
  applyAppearance();
}

function toggleSidebar() {
  const sb = $('#sidebar');
  const splitter = $('#splitterSidebar');
  const collapsed = sb.classList.toggle('collapsed');
  splitter.style.display = collapsed ? 'none' : '';
  ctx.state.settings.ui.showSidebar = !collapsed;
  api.settings.set('ui.showSidebar', !collapsed);
  ctx.ribbon.refresh();
  ctx.sidebar.syncActivityButtons();
  scheduleWorkspaceLayout();
}

function togglePreview() {
  const pv = $('#previewPane');
  const splitter = $('#splitterPreview');
  const collapsed = pv.classList.toggle('collapsed');
  splitter.style.display = collapsed ? 'none' : '';
  ctx.state.settings.ui.showPreview = !collapsed;
  api.settings.set('ui.showPreview', !collapsed);
  ctx.ribbon.refresh();
  scheduleWorkspaceLayout();
}

function toggleWordWrap() {
  const next = !ctx.state.settings.editor.wordWrap;
  ctx.state.settings.editor.wordWrap = next;
  api.settings.set('editor.wordWrap', next);
  ctx.editor?.editor?.updateOptions({
    wordWrap: next ? 'on' : 'off',
    scrollBeyondLastColumn: next ? 0 : 5,
    scrollbar: { horizontal: next ? 'hidden' : 'auto' }
  });
  ctx.editor?.syncWrapClass();
  ctx.ribbon.refresh();
  toast({ type: 'info', title: next ? '自动换行已开启' : '自动换行已关闭', timeout: 1500 });
}

function toggleLivePreview() {
  if (ctx.state.overleafLive?.active && ctx.state.overleafLive.compileMode !== 'local') {
    toast({ type: 'info', title: 'Overleaf 云端编译模式', body: '云端编译请手动点击编译或按 Ctrl+S，避免触发限流；如需自动编译请切换「本地极速预览」。' });
    return;
  }
  const next = !ctx.state.settings.build.livePreview;
  api.settings.set('build.livePreview', next);
  ctx.state.settings.build.livePreview = next;
  ctx.ribbon.refresh();
  toast({ type: 'info', title: next ? '自动编译已开启' : '自动编译已关闭', timeout: 1800 });
  if (next) ctx.cmd('build.run', { live: true });
}

function toggleFocusMode() {
  if (document.fullscreenElement) document.exitFullscreen?.();
  else document.documentElement.requestFullscreen?.();
  const hide = !$('#sidebar').classList.contains('collapsed') || !$('#previewPane').classList.contains('collapsed');
  if (hide) {
    if (!$('#sidebar').classList.contains('collapsed')) toggleSidebar();
    if (!$('#previewPane').classList.contains('collapsed')) togglePreview();
    toast({ type: 'info', title: '专注模式', body: '按 F11 退出全屏（Ctrl+Shift+F 可恢复侧栏搜索）', timeout: 2600 });
  }
}

/* ------------------------------------------------------------ editor helpers */
function wrapWith(command) {
  if (!ctx.editor.model) return;
  const sel = ctx.editor.editor.getSelection();
  const text = sel.isEmpty() ? '' : ctx.editor.model.getValueInRange(sel);
  ctx.editor.editor.executeEdits('texora-wrap', [{ range: sel, text: `${command}{${text}}` }]);
  ctx.editor.editor.focus();
}

function insertBlock(code) {
  if (!ctx.editor.model) {
    toast({ type: 'warn', title: '请先打开一个文档' });
    return;
  }
  const pos = ctx.editor.editor.getPosition();
  const model = ctx.editor.model;
  const lineContent = model.getLineContent(pos.lineNumber);
  const prefix = pos.column > 1 && lineContent.slice(0, pos.column - 1).trim() ? '\n' : '';
  const suffix = lineContent.slice(pos.column - 1).trim() ? '\n' : '';
  ctx.editor.editor.executeEdits('texora-insert-block', [
    { range: { startLineNumber: pos.lineNumber, startColumn: pos.column, endLineNumber: pos.lineNumber, endColumn: pos.column }, text: prefix + code + suffix }
  ]);
  ctx.editor.editor.focus();
}

function insertEnvironment(env) {
  if (!ctx.editor.model) return;
  const templates = {
    equation: '\\begin{equation}\n\t\n\\end{equation}',
    align: '\\begin{align}\n\t\n\\end{align}',
    gather: '\\begin{gather}\n\t\n\\end{gather}',
    figure: '\\begin{figure}[htbp]\n\t\\centering\n\t\\includegraphics[width=0.8\\linewidth]{}\n\t\\caption{}\n\t\\label{fig:}\n\\end{figure}',
    table: '\\begin{table}[htbp]\n\t\\centering\n\t\\caption{}\n\t\\label{tab:}\n\t\\begin{tabular}{lcc}\n\t\t\\toprule\n\t\t & & \\\\\n\t\t\\midrule\n\t\t & & \\\\\n\t\t\\bottomrule\n\t\\end{tabular}\n\\end{table}',
    itemize: '\\begin{itemize}\n\t\\item \n\\end{itemize}',
    enumerate: '\\begin{enumerate}\n\t\\item \n\\end{enumerate}',
    tikzpicture: '\\begin{tikzpicture}\n\t\\draw (0,0) -- (1,1);\n\\end{tikzpicture}',
    theorem: '\\begin{theorem}[标题]\n\t\n\\end{theorem}',
    proof: '\\begin{proof}\n\t\n\\end{proof}'
  };
  const body = templates[env] || `\\begin{${env}}\n\t\n\\end{${env}}`;
  const pos = ctx.editor.editor.getPosition();
  const line = ctx.editor.model.getLineContent(pos.lineNumber);
  const indent = (line.match(/^\s*/) || [''])[0];
  const text = body
    .split('\n')
    .map((l, i) => (i === 0 ? l : indent + l))
    .join('\n');
  insertBlock(text);
  const targetLine = pos.lineNumber + 1;
  ctx.editor.editor.setPosition({ lineNumber: targetLine, column: indent.length + 2 });
  ctx.editor.editor.focus();
}

function applyFontSize(size) {
  api.settings.set('editor.lastSize', size);
  ctx.state.settings.editor.lastSize = size;
  ctx.ribbon.refresh();
  const ed = ctx.editor;
  if (!ed.model) return;
  const sel = ed.editor.getSelection();
  if (!sel.isEmpty()) {
    // Same size again removes it; a different size replaces it. Never nest size groups.
    const edit = toggleSize(ed.model.getValue(), ed.model.getOffsetAt(sel.getStartPosition()), ed.model.getOffsetAt(sel.getEndPosition()), size);
    const a = ed.model.getPositionAt(edit.start), b = ed.model.getPositionAt(edit.end);
    ed.editor.pushUndoStop();
    ed.editor.executeEdits('texora-size', [{ range: new monaco.Range(a.lineNumber, a.column, b.lineNumber, b.column), text: edit.text }]);
    const x = ed.model.getPositionAt(edit.selectionStart), y = ed.model.getPositionAt(edit.selectionEnd);
    ed.editor.setSelection(new monaco.Selection(x.lineNumber, x.column, y.lineNumber, y.column));
  } else {
    ed.insertText(`{\\${size} }`);
    const pos = ed.editor.getPosition();
    ed.editor.setPosition({ lineNumber: pos.lineNumber, column: Math.max(1, pos.column - 2) });
  }
  ed.editor.focus();
}

function insertSection(anchor) {
  const element = anchor && anchor.getBoundingClientRect ? anchor : document.activeElement;
  const anchorObj = element && element.getBoundingClientRect && element.getBoundingClientRect().width
    ? element
    : $('#ribbon');
  openMenu(
    anchorObj,
    [
      { group: '章节层级' },
      ...['part', 'chapter', 'section', 'subsection', 'subsubsection'].map((level) => ({
        label: `\\${level}{…}`,
        icon: 'outline',
        onClick: () => {
          ctx.editor.insertText(`\\${level}{} \n`);
          const pos = ctx.editor.editor.getPosition();
          ctx.editor.editor.setPosition({ lineNumber: pos.lineNumber - 1, column: level.length + 3 });
        }
      }))
    ],
    { align: 'left', minWidth: 200 }
  );
}

function insertList(kind) {
  const labels = { itemize: 'itemize', enumerate: 'enumerate', description: 'description' };
  const env = labels[kind] || 'itemize';
  insertEnvironment(env);
}

function insertAlignment(kind) {
  const ed = ctx.editor;
  if (!ed.model) return;
  const sel = ed.editor.getSelection();
  const text = sel.isEmpty() ? '\n' : ed.model.getValueInRange(sel);
  ed.editor.executeEdits('texora-align', [{ range: sel, text: `\\begin{${kind}}\n\t${text.trim()}\n\\end{${kind}}` }]);
  ed.editor.focus();
}

async function setEnumLabel(option) {
  const model = ctx.editor.model;
  if (!model) return;
  const editor = ctx.editor.editor;
  const position = editor.getPosition();
  const patch = enumLabelEdit(model.getValue(), model.getOffsetAt(position), option);
  if (!patch) return toast({ type: 'info', title: '请把光标放在 enumerate 环境内', body: '支持列表项目正文和嵌套列表，无需移动到 begin 行' });
  try {
    const root = ctx.state.project.root;
    await editProjectPreamble(text => {
      const packages=['enumitem'];
      const chinese=option.includes('\\chinese');
      const p=packageInsertion(text,packages);
      let result=text.slice(0,p.offset)+p.text+text.slice(p.offset);
      if(chinese && !/\\(?:documentclass|usepackage)(?:\[[^\]]*\])?\{[^}]*ctex/.test(result.split('\\begin{document}')[0])) {
        const extra=packageInsertion(result,['ctex']);
        result=result.slice(0,extra.offset)+extra.text+result.slice(extra.offset);
      }
      return result;
    });
    if(root!==ctx.state.project.root || ctx.editor.model!==model)return;
    // Preamble edits may shift the list. Recompute against Monaco's tracked cursor.
    const latest=enumLabelEdit(model.getValue(),model.getOffsetAt(editor.getPosition()),option);
    if(!latest)return;
    const a=model.getPositionAt(latest.start),b=model.getPositionAt(latest.end);
    editor.executeEdits('texora-enum',[{range:{startLineNumber:a.lineNumber,startColumn:a.column,endLineNumber:b.lineNumber,endColumn:b.column},text:latest.text}]);
    if(option.includes('\\chinese') && ctx.state.settings.build.engine==='pdflatex') {ctx.state.settings.build.engine='xelatex';await api.settings.set('build.engine','xelatex');}
    editor.focus();
  } catch(error) { toast({type:'warn',title:'编号样式未应用',body:error.message}); }
}

function replaceModelText(model, text) {
  const before=model.getValue();
  if(before===text)return;
  let a=0,b=before.length,c=text.length;
  while(a<b && a<c && before[a]===text[a])a++;
  while(b>a && c>a && before[b-1]===text[c-1]){b--;c--;}
  const start=model.getPositionAt(a),end=model.getPositionAt(b);
  model.pushEditOperations([],[{range:{startLineNumber:start.lineNumber,startColumn:start.column,endLineNumber:end.lineNumber,endColumn:end.column},text:text.slice(a,c)}],()=>null);
}

async function editProjectPreamble(transform) {
  const project=ctx.state.project, rootFile=project.rootFile;
  if(!rootFile)throw Error('请先打开项目并指定主文档');
  const doc=ctx.state.docs.get(rootFile);
  const read=doc?null:await api.fs.read(rootFile);
  if(!doc && !read?.ok)throw Error(read?.error || '无法读取主文档');
  if(ctx.state.project!==project)throw Error('项目已切换，请重试');
  const before=doc?doc.model.getValue():read.text;
  const text=transform(before);
  if(text===before)return;
  if(doc)replaceModelText(doc.model,text);
  else {const written=await api.fs.write(rootFile,text,{expectedMtime:read.mtime});if(!written.ok)throw Error(written.error || '主文档写入失败');}
}

function insertTodo() {
  if (!ctx.editor.model) return;
  const sel = ctx.editor.getSelectionText();
  ctx.editor.insertText(`\\todo{${sel || '待补充'}}`);
  ensurePreamblePackage('todonotes');
}

async function applyLocalFont(kind, name) {
  const cmd = kind === 'cjk' ? 'setCJKmainfont' : kind === 'mono' ? 'setmonofont' : 'setmainfont';
  try {
    await editProjectPreamble(source => {
      let text=source;
      const begin=text.indexOf('\\begin{document}');
      if(begin<0)throw Error('主文档缺少 begin{document}');
      const pre=text.slice(0,begin);
      const hasCjk=/\\(?:documentclass|usepackage)(?:\[[^\]]*\])?\{[^}]*ctex|\\usepackage(?:\[[^\]]*\])?\{[^}]*xeCJK/.test(pre);
      const patch=packageInsertion(text,kind==='cjk'?(hasCjk?[]:['xeCJK']):['fontspec']);
      text=text.slice(0,patch.offset)+patch.text+text.slice(patch.offset);
      const command=new RegExp('\\\\'+cmd+'\\s*(?:\\[[^\\]]*\\])?\\s*\\{[^}]*\\}');
      const currentEnd=text.indexOf('\\begin{document}');
      let head=text.slice(0,currentEnd);
      head=command.test(head)?head.replace(command,()=>`\\${cmd}{${name}}`):head+`\\${cmd}{${name}}\n`;
      return head+text.slice(currentEnd);
    });
    const fonts={...ctx.state.settings.tex.fonts,[kind]:name};
    await api.settings.set('tex.fonts',fonts);ctx.state.settings.tex.fonts=fonts;
    if(kind==='cjk' || ctx.state.settings.build.engine==='pdflatex') {ctx.state.settings.build.engine='xelatex';await api.settings.set('build.engine','xelatex');}
    for(const button of document.querySelectorAll('[data-font="'+kind+'"] span'))button.textContent=name;
    toast({type:'success',title:'主文档字体已更新',body:`\\${cmd}{${name}} · 保存并编译后生效`});
  } catch(error) {toast({type:'warn',title:'字体未应用',body:error.message});}
}

function ensurePreamblePackage(pkg) {
  const doc = ctx.state.docs.get(ctx.state.activePath);
  if (!doc) return;
  const text = doc.model.getValue();
  if (new RegExp(`\\\\usepackage(\\[[^\\]]*\\])?\\{[^}]*\\b${pkg}\\b`).test(text)) return;
  const anchor = text.lastIndexOf('\\usepackage');
  if (anchor < 0) return;
  const insertAt = text.indexOf('\n', anchor) + 1;
  doc.model.pushEditOperations([], [{ range: { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1 }, text: '' }], () => null);
  const pos = doc.model.getPositionAt(insertAt);
  doc.model.pushEditOperations([], [{ range: { startLineNumber: pos.lineNumber, startColumn: 1, endLineNumber: pos.lineNumber, endColumn: 1 }, text: `\\usepackage{${pkg}}\n` }], () => null);
}

/* ---------------------------------------------------------------- TeX tools */
function beautifyDocument() {
  const doc = ctx.state.docs.get(ctx.state.activePath);
  if (!doc) return;
  const cfg = ctx.state.settings.editor.formatter || {};
  const selection=ctx.editor.editor.getSelection();
  const range=selection&&!selection.isEmpty()?selection:doc.model.getFullModelRange();
  const before = doc.model.getValueInRange(range);
  const after = beautify(before, {
    indentSize: ctx.state.settings.editor.indentSize || 2,
    mergeParagraphLines: cfg.mergeParagraphLines !== false,
    normalizeIndent: cfg.normalizeIndent !== false,
    sectionBanners: cfg.sectionBanners !== false,
    preambleDivider: cfg.preambleDivider !== false,
    collapseBlankLines: cfg.collapseBlankLines !== false
  });
  if(before===after)return toast({type:'info',title:'格式无需调整'});
  const preview=ctx.dialogs.showDiff({title:'预览格式整理',subtitle:selection&&!selection.isEmpty()?'仅整理所选源码；确认后应用，可撤销':'整理当前文件；确认后应用，可撤销',left:before,right:after,onRestore:()=>{
    if(!ctx.state.docs.has(doc.path)||doc.model.getValueInRange(range)!==before)return toast({type:'warn',title:'源码已改变，请重新整理'});
    doc.model.pushStackElement();doc.model.pushEditOperations([], [{range,text:after}], () => null);doc.model.pushStackElement();
    toast({type:'success',title:'格式整理完成'});
  }});
  preview.root.querySelector('#dlgRestore').textContent='应用整理';
}

function normalizePunctuationDocument(direction = 'half') {
  const doc = ctx.state.docs.get(ctx.state.activePath);
  if (!doc) return toast({ type: 'warn', title: '请先打开文档' });
  const before = doc.model.getValue();
  const res = normalizePunctuation(before, { direction });
  if (!res.changes || res.text === before) {
    return toast({ type: 'info', title: '没有需要替换的标点' });
  }
  doc.model.pushEditOperations([], [{ range: doc.model.getFullModelRange(), text: res.text }], () => null);
  toast({
    type: 'success',
    title: `已替换 ${res.changes} 处标点`,
    body: direction === 'half' ? '中文标点 → 英文标点（顿号与引号保留，标点后已补英文空格）' : '英文标点 → 中文标点（已去除多余空格，顿号与引号保留）'
  });
}

function applyDisplayStyleDocument() {
  const doc = ctx.state.docs.get(ctx.state.activePath);
  if (!doc) return;
  const res = applyDisplayStyle(doc.model.getValue(), { addLinespread: true });
  doc.model.pushEditOperations([], [{ range: doc.model.getFullModelRange(), text: res.text }], () => null);
  toast({
    type: 'success',
    title: res.changes ? '已写入全局公式排版设置' : '导言区已包含相应设置',
    body: res.changes ? '已添加 \\everymath{\\displaystyle} 与 \\lineskiplimit / \\lineskip 行距补偿' : ''
  });
}

function collapseBlankLinesDocument() {
  const doc = ctx.state.docs.get(ctx.state.activePath);
  if (!doc) return;
  const text = doc.model.getValue().replace(/\n{3,}/g, '\n\n');
  doc.model.pushEditOperations([], [{ range: doc.model.getFullModelRange(), text }], () => null);
  toast({ type: 'success', title: '已压缩多余空行' });
}

async function runLint() {
  const res = await api.tex.lint(ctx.state.activePath);
  if (!res.ok) return toast({ type: 'warn', title: 'ChkTeX 不可用', body: res.error });
  const others = ctx.state.problems.filter((p) => p.source !== 'chktex');
  ctx.state.problems = [...res.problems.map((p) => ({ ...p, severity: p.severity === 'warning' ? 'warning' : 'info' })), ...others];
  ctx.editor.setProblems(ctx.state.problems);
  renderProblems();
  updateBadges();
  openProblems(true);
  toast({ type: 'success', title: 'ChkTeX 检查完成', body: `${res.problems.length} 条建议` });
}

async function exportLatexdiff() {
  const files = (ctx.state.assets.tex || []).filter((f) => /\.tex$/i.test(f));
  if (files.length < 1) return toast({ type: 'warn', title: '需要至少一个 .tex 文件' });
  const body = `
    <div class="field"><label>旧版本文件</label><select class="input" id="ldA">${files.map((f) => `<option>${escapeHtml(f)}</option>`).join('')}</select></div>
    <div class="field" style="margin-top:8px"><label>新版本文件</label><select class="input" id="ldB">${files.map((f, i) => `<option ${i === 1 ? 'selected' : ''}>${escapeHtml(f)}</option>`).join('')}</select></div>
    <div class="field" style="margin-top:8px"><label>输出文件名</label><input class="input" id="ldOut" value="diff" /></div>
    <div class="field-hint" style="margin-top:8px">调用本地 latexdiff 生成带增删标记的对比 PDF（需安装 latexdiff）。</div>`;
  ctx.dialogs.modal({
    title: 'LaTeXdiff 版本对比',
    iconName: 'code',
    width: 520,
    body,
    foot: `<button class="btn btn-sm" data-dialog-btn>取消</button><span class="spacer"></span><button class="btn btn-primary btn-sm" id="ldRun">生成对比 PDF</button>`,
    onMount: ({ root, close }) => {
      root.querySelector('[data-dialog-btn]').addEventListener('click', close);
      root.querySelector('#ldRun').addEventListener('click', async () => {
        const a = joinPath(ctx.state.project.root, root.querySelector('#ldA').value);
        const b = joinPath(ctx.state.project.root, root.querySelector('#ldB').value);
        const out = root.querySelector('#ldOut').value.trim() || 'diff';
        close();
        toast({ type: 'info', title: '正在生成对比 PDF…' });
        const res = await api.tex.latexdiff(a, b, out);
        if (!res.ok) return toast({ type: 'error', title: 'latexdiff 失败', body: res.error, timeout: 7000 });
        toast({ type: 'success', title: '对比 PDF 已生成', body: baseName(res.pdf) });
        api.openPath(res.pdf);
      });
    }
  });
}

async function openPdfExternal() {
  const pdf = ctx.preview.currentPdf();
  if (!pdf) return toast({ type: 'info', title: '尚未生成 PDF' });
  api.openPath(pdf);
}

async function checkTexEnvironment() {
  const res = await api.tex.refresh();
  ctx.state.texInfo = res;
  ctx.ribbon.refresh();
  const health=texHealth(res);
  toast({
    type: health.type,
    title: health.title,
    body: `${res.distro} · ${res.version || ''}\n${health.description}`,
    timeout: 7000
  });
  closeSettingsIfOpen();
}

function closeSettingsIfOpen() {
  ctx.settingsUI?.renderSection();
}

/* --------------------------------------------------------------- markdown */
function showMarkdownPane() {
  mdMode = true;
  const doc = ctx.state.docs.get(ctx.state.activePath);
  const stage = ctx.preview.stage;
  if (!stage || !doc) return;
  ctx.preview.clear();
  const markdown=document.createElement('div');markdown.className='md-preview md-in-pane';markdown.innerHTML=renderMarkdown(doc.model.getValue());stage.append(markdown);ctx.preview.hidePlaceholder();
  stage.scrollTop = 0;
}

function restorePdfPane() {
  if (!mdMode) return;
  mdMode = false;
  const pdf=ctx.state.build.result;
  if(pdf?.ok&&pdf.pdf)void ctx.preview.openPdf(pdf.previewPdf||pdf.pdf,{identity:ctx.state.project.rootFile,at:pdf.at});
  else if (lastPages?.length) ctx.preview.render(lastPages, { keepZoom: true });
  else ctx.preview.showPlaceholder('编译后在此显示 PDF 预览');
}

/* --------------------------------------------------------------- external fs */
function normalizeFsPathKey(p) {
  const s = String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
  return info?.platform === 'win32' ? s.toLowerCase() : s;
}

function applyExternalDiskReload(docPath, conflict) {
  const doc = ctx.state.docs.get(docPath);
  if (!doc || !conflict) return;
  doc.model.pushEditOperations([], [{ range: doc.model.getFullModelRange(), text: conflict.diskText }], () => null);
  doc.savedText = conflict.diskText;
  doc.mtime = conflict.diskMtime;
  doc.dirty = false;
  if (conflict.diskEncoding) doc.encoding = conflict.diskEncoding;
  if (conflict.diskBom !== undefined) doc.bom = Boolean(conflict.diskBom);
  if (conflict.diskEol) doc.eol = conflict.diskEol;
  externalConflicts.delete(docPath);
  renderTabs();
  renderExternalConflictBanner();
  if (ctx.state.activePath === docPath) {
    updateDocumentMetaStatus(doc);
    ctx.editor.doParse();
    updateStats();
  }
}

function renderExternalConflictBanner() {
  const bar = $('#externalConflictBar');
  if (!bar) return;
  const active = ctx.state.activePath;
  const conflict = active ? externalConflicts.get(active) : null;
  const doc = active ? ctx.state.docs.get(active) : null;
  if (!conflict || !doc || doc.isOverleafLive) {
    bar.classList.add('hidden');
    bar.innerHTML = '';
    return;
  }
  bar.classList.remove('hidden');
  bar.innerHTML = `
    ${icon('alert')}
    <span class="ext-conflict-msg">「${escapeHtml(doc.name)}」已被外部程序修改，当前标签页存在未保存更改。</span>
    <span class="ext-conflict-actions">
      <button class="btn btn-tiny btn-primary" id="extConflictReload">重新加载</button>
      <button class="btn btn-tiny" id="extConflictKeep">保留我的</button>
      <button class="btn btn-tiny" id="extConflictDiff">对比</button>
    </span>`;
  bar.querySelector('#extConflictReload')?.addEventListener('click', () => {
    applyExternalDiskReload(active, conflict);
    toast({ type: 'success', title: '已从磁盘重新加载', body: doc.name });
  });
  bar.querySelector('#extConflictKeep')?.addEventListener('click', () => {
    // The version being replaced stays recoverable in the local history.
    if (ctx.state.settings.files.historyEnabled) void api.history.snapshot(active, conflict.diskText, 'external');
    doc.mtime = conflict.diskMtime;
    doc.savedText = conflict.diskText;
    doc.dirty = doc.model.getValue() !== doc.savedText;
    externalConflicts.delete(active);
    renderExternalConflictBanner();
    scheduleAutosave(doc);
  });
  bar.querySelector('#extConflictDiff')?.addEventListener('click', () => {
    ctx.dialogs.showDiff({
      title: `外部修改对比 · ${doc.name}`,
      subtitle: '左侧为磁盘最新内容，右侧为当前未保存编辑',
      left: conflict.diskText,
      right: doc.model.getValue(),
      leftLabel: '磁盘最新内容',
      rightLabel: '当前未保存内容',
      onRestore: () => {
        applyExternalDiskReload(active, conflict);
        toast({ type: 'success', title: '已从磁盘重新加载', body: doc.name });
      }
    });
  });
}

async function checkExternalChange(docPath, doc) {
  const open = () => ctx.state.docs.get(docPath) === doc;
  if (!open()) return false;
  const st = await api.fs.stat(docPath);
  if (!st.ok || st.mtime === doc.mtime) return false;
  const res = await api.fs.read(docPath);
  if (!open() || !res.ok || res.binary) return false;
  if (res.text === doc.model.getValue() || res.text === doc.savedText) {
    doc.mtime = res.mtime;
    doc.savedText = res.text;
    doc.dirty = doc.model.getValue() !== res.text;
    if (externalConflicts.delete(docPath) && doc.dirty) scheduleAutosave(doc);
    return true;
  }
  setExternalConflict(docPath, res);
  if (!doc.dirty) applyExternalDiskReload(docPath, externalConflicts.get(docPath));
  return true;
}

const flushExternalChanges = debounce(async () => {
  const changedPaths = Array.from(pendingExternalPaths);
  pendingExternalPaths.clear();
  clearMathPreviewCache();
  refreshOutlineSoon();
  if (!ctx.state.project.root) return;
  await ctx.sidebar.refreshFiles();
  await refreshAssets();
  if (!changedPaths.length) return;

  const changedNorm = new Set(changedPaths.map(normalizeFsPathKey));
  let tabsChanged = false;
  for (const [docPath, doc] of ctx.state.docs) {
    if (doc.isOverleafLive || !changedNorm.has(normalizeFsPathKey(docPath))) continue;
    // In the save queue, so a save of our own is never mistaken for someone else's.
    doc.saveQueue = (doc.saveQueue || Promise.resolve()).catch(() => false).then(() => checkExternalChange(docPath, doc));
    if (await doc.saveQueue.catch(() => false)) tabsChanged = true;
  }
  if (tabsChanged) renderTabs();
  renderExternalConflictBanner();
}, 400);

function onExternalChange(payload) {
  if (Array.isArray(payload?.files)) {
    for (const f of payload.files) {
      if (f) pendingExternalPaths.add(f);
    }
  } else if (payload?.file) {
    pendingExternalPaths.add(payload.file);
  }
  flushExternalChanges();
}

/* ------------------------------------------------------------------ capture */
async function applyCaptureView() {
  const cap = info.capture;
  if (cap.theme) setTheme(cap.theme);
  const view = cap.view;
  const sub = cap.subview;
  await new Promise((r) => setTimeout(r, 350));
  if (!ctx.state.project.root) return;
  switch (view) {
    case 'settings':
      ctx.settingsUI.open(sub || 'editor');
      break;
    case 'templates':
      ctx.dialogs.openTemplates();
      break;
    case 'table':
      ctx.dialogs.openTableWizard();
      break;
    case 'newproject':
      ctx.dialogs.openNewProject();
      break;
    case 'symbols':
      ctx.dialogs.openSymbols(sub || '');
      break;
    case 'image':
      ctx.dialogs.openImageDialog();
      break;
    case 'bib':
      ctx.dialogs.openBibManager();
      break;
    case 'fonts':
      ctx.dialogs.openFontPicker(sub || 'cjk');
      break;
    case 'shortcuts':
      ctx.dialogs.openShortcuts();
      break;
    case 'markdown':
      ctx.dialogs.openMarkdownTools();
      break;
    case 'problems':
      openProblems(true);
      problemsTab = 'log';
      renderProblems();
      break;
    case 'ai':
      ctx.sidebar.show('ai');
      break;
    case 'outline':
      ctx.sidebar.show('outline');
      break;
    case 'math':
      ctx.sidebar.show('math');
      break;
    case 'labels':
      ctx.sidebar.show('labels');
      break;
    case 'search':
      ctx.sidebar.show('search');
      break;
    case 'history':
      ctx.sidebar.show('history');
      break;
    case 'git':
      ctx.sidebar.show('git');
      break;
    case 'diff':
      ctx.dialogs.showDiff({
        title: '本地历史对比 · main.tex',
        subtitle: '2 小时前 · 编译通过快照',
        left: '% 旧版本\n\\section{引言}\n对流扩散方程广泛应用于流体力学。\n',
        right: ctx.state.docs.get(ctx.state.activePath)?.model.getValue().slice(0, 1200) || '',
        leftLabel: '历史快照',
        rightLabel: '当前内容'
      });
      break;
    case 'project':
    default:
      if (!view) {
        await new Promise((r) => setTimeout(r, 200));
        ctx.cmd('build.run');
      }
      break;
  }
}

/* --------------------------------------------------------------- app facade */
ctx.app = {
  // projects
  openProject,
  openProjectWindow,
  openOverleafLive,
  disconnectOverleafLive,
  openOverleafSettings,
  syncOverleafModeUi,
  setOverleafCompileMode,
  syncOverleafMirror,
  openTarget,
  openPdf,
  closeProject,
  onProjectOpened,
  refreshRootFile: async () => {
    const res = await api.project.refreshRoot();
    if (res.ok && res.rootFile) {
      ctx.state.project.rootFile = res.rootFile;
      $('#sbRootName').textContent = baseName(res.rootFile);
      toast({ type: 'success', title: '主文档已重新识别', body: baseName(res.rootFile) });
    }
  },
  refreshAssets,
  refreshBibEntries,
  newDocument,
  openDocument,
  saveDocument,
  saveAll,
  closeDocument,
  remapOpenDocPaths,
  reloadDocument,
  reloadOpenDocuments,
  openFind,
  markDirty,
  cycleTab,
  runBuild,
  checkUpdates,
  loadCachedPreview,
  stopBuild,
  cleanBuild,
  toggleProblems,
  stepProblem,
  setEngine: (engine) => {
    api.settings.set('build.engine', engine);
    ctx.state.settings.build.engine = engine;
    ctx.ribbon.refresh();
    toast({ type: 'info', title: '编译引擎已切换', body: engine });
    if (ctx.state.project.root) ctx.cmd('build.run');
  },
  runLint,
  exportLatexdiff,
  toggleSidebar,
  togglePreview,
  toggleLivePreview,
  toggleWordWrap,
  toggleTheme,
  toggleFocusMode,
  beautify: beautifyDocument,
  normalizePunctuation: normalizePunctuationDocument,
  applyDisplayStyle: applyDisplayStyleDocument,
  collapseBlankLines: collapseBlankLinesDocument,
  applyFontSize,
  insertSection,
  wrapWith,
  insertList,
  insertAlignment,
  insertEnvironment,
  insertTodo,
  insertBlock,
  applyLocalFont,
  setEnumLabel,
  findInFile: () => openFind(false),
  replaceInFile: () => openFind(true),
  gotoLinePrompt: () => ctx.editor?.editor.getAction('editor.action.gotoLine')?.run(),
  triggerSuggest: () => ctx.editor?.editor.trigger('texora', 'editor.action.triggerSuggest', {}),
  toggleComment: () => ctx.editor?.editor.getAction('editor.action.commentLine')?.run(),
  duplicateLine: () => ctx.editor?.editor.getAction('editor.action.copyLinesDownAction')?.run(),
  openPdfPopout: async () => {
    const file = ctx.preview?.currentPdf?.() || ctx.state.build?.result?.previewPdf || ctx.state.build?.result?.pdf || ctx.state.externalPdf;
    if (!file) return toast({ type: 'info', title: '暂无可预览的 PDF', body: '请先编译文档或打开一个 PDF 文件。' });
    const res = await api.pdf.popoutOpen({
      file,
      identity: ctx.preview?.pdfIdentity || ctx.state.project.rootFile || file,
      standalone: Boolean(ctx.preview?.standalone),
      at: ctx.preview?.documentAt || Date.now(),
      title: `${ctx.state.project?.name ? ctx.state.project.name + ' — ' : ''}PDF 预览`,
      overleafLive: Boolean(ctx.state.overleafLive?.active)
    });
    if (!res?.ok) toast({ type: 'error', title: '无法打开独立 PDF 窗口', body: res?.error || '' });
  },
  synctexForward: async (line) => {
    if (!ctx.state.project.rootFile) return toast({ type: 'warn', title: '尚未识别主文档' });
    const file = ctx.state.activePath || ctx.state.project.rootFile;
    const target = line || ctx.editor.lastCursor.line;
    const generation = previewGeneration;
    let res;
    try {
      res = ctx.state.overleafLive?.active
        ? await api.overleaf.liveSyncForward(file, target, 1)
        : await api.tex.synctexForward(file, target, 1);
    } catch (err) {
      res = { ok: false, error: err?.message || String(err) };
    }
    if (generation !== previewGeneration) return;
    if (!res?.ok) return toast({ type: 'warn', title: '正向定位失败', body: res?.error || '请确认使用 -synctex=1 编译' });
    ctx.preview.flashAt(res.page, res.x, res.y, res.height || 12, res.width || 0);
    void api.pdf.popoutFlash?.({ page: res.page, x: res.x, y: res.y, height: res.height || 12, width: res.width || 0 }).catch?.(() => {});
    toast({ type: 'success', title: '已定位到 PDF', body: '第 ' + res.page + ' 页', timeout: 1500 });
  },
  refreshOutline: refreshOutlineNow,
  gotoLocation,
  openPdfExternal,
  checkTexEnvironment,
  setTheme,
  setAccent,
  applyAppearance,
  loadPackages,
  applyAppRefresh: () => {},
  appRefreshRootLabel: () => {
    $('#sbRootName').textContent = ctx.state.project.rootFile ? baseName(ctx.state.project.rootFile) : '未识别主文档';
  }
};

// boot
boot().catch((err) => {
  console.error('[boot]', err);
  document.body.innerHTML = `<div style="padding:40px;font-family:system-ui;color:#e6e9f2;background:#0d0f16;height:100vh"><h2>TeXora 启动失败</h2><pre>${escapeHtml(err.stack || err.message)}</pre></div>`;
});
