'use strict';
/**
 * TeXora — Electron main process.
 * Serves the bundled UI over a privileged app:// protocol, wires IPC to the
 * TeX toolchain, keeps settings/history/state and supports screenshot capture
 * for automated visual verification.
 */
const { app, BrowserWindow, ipcMain, protocol, net, screen, shell, dialog: electronDialog, clipboard, Menu, nativeImage, nativeTheme, safeStorage } = require('electron');
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const os = require('node:os');

const { AsyncLocalStorage } = require('node:async_hooks');

const { Store } = require('./lib/store');
const { WindowStore, projectKey, findOwner, chooseWindow, assignCacheNamespace } = require('./lib/window-scope');
const { ProjectService, projectRootKey } = require('./lib/fsops');
const { TexEnv, captureLoginShellEnv } = require('./lib/texenv');
const { CodeTools, trustShellEscape } = require('./lib/code-tools');
const { readTextFile } = require('./lib/encoding');
const { Compiler } = require('./lib/compiler');
const { History } = require('./lib/history');
const { AiService } = require('./lib/ai');
const { AiHistory } = require('./lib/ai-history');
const { Overleaf } = require('./lib/overleaf');
const { OverleafSession } = require('./lib/overleaf-session');
const { OverleafLiveManager } = require('./lib/overleaf-live');
const { GitService, findGit } = require('./lib/git');
const { searchProject, replaceProject } = require('./lib/search');
const { checkForUpdates } = require('./lib/updater');
const PKG = require('../package.json');
const {launchTargets,resolveOpenTarget}=require('./lib/open-target');

const { registerProtocols } = require('./lib/protocols');
const i18n = require('./lib/i18n');
const { withLastFolder } = require('./lib/dialog-folder');
const { readClipboardImage } = require('./lib/clipboard-image');
// Electron's own modules are left untouched; dialogs and menus go through these translating wrappers.
const DIST = path.join(__dirname, '..', 'dist');
app.setName('TeXora');
const isMac = process.platform === 'darwin';
if (process.platform !== 'win32') {
  try {
    const shellEnv = captureLoginShellEnv();
    for (const [key, val] of Object.entries(shellEnv || {})) {
      if (!val) continue;
      if (key === 'PATH') {
        const merged = [...(process.env.PATH || '').split(path.delimiter), ...val.split(path.delimiter)].filter(Boolean);
        process.env.PATH = [...new Set(merged)].join(path.delimiter);
      } else if (!process.env[key]) {
        process.env[key] = val;
      }
    }
  } catch {}
}
if (isMac) {
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  dirs.push('/Library/TeX/texbin', path.join(os.homedir(), 'Library/TinyTeX/bin/universal-darwin'),
    '/opt/homebrew/bin', '/usr/local/bin', '/opt/local/bin', '/usr/bin', '/bin');
  process.env.PATH = [...new Set(dirs)].join(path.delimiter);
}
// Packaged builds keep the stable %APPDATA%\\TeXora store (settings survive updates).
// Development runs use an isolated store, and tests can override it explicitly.
function ensureDir(dir) {
  try { fs.mkdirSync(dir, { recursive: true }); } catch (err) { console.error('[userData]', dir, err.message); }
  return fs.existsSync(dir);
}
let USER_DATA =
  process.env.TEXORA_USER_DATA ||
  (app.isPackaged ? app.getPath('userData') : path.join(app.getPath('appData'), 'TeXora-dev'));
// Development runs fall back to a project-local store when the AppData folder cannot be created
// (seen on machines where security software blocks the unpackaged electron.exe there).
if (!ensureDir(USER_DATA) && !app.isPackaged && !process.env.TEXORA_USER_DATA) {
  USER_DATA = path.join(__dirname, '..', '.tmp', 'dev-profile');
  ensureDir(USER_DATA);
  console.warn('[userData] using', USER_DATA);
}
app.setPath('userData',USER_DATA);
const cliBuild=process.argv.includes('--build');
const pendingOpenTargets=launchTargets(process.argv.slice(app.isPackaged?1:2));
const primaryInstance=cliBuild||app.requestSingleInstanceLock({openTargets:pendingOpenTargets});
if(!primaryInstance)app.quit();
let windowInitialized = false;
app.on('second-instance',(_event,args,cwd,data)=>{
  // Chromium can reorder arguments and append the app directory on Windows.
  const targets=Array.isArray(data?.openTargets)?data.openTargets.filter(file=>typeof file==='string'):launchTargets(args.slice(app.isPackaged?1:2),cwd);
  if(!windowInitialized)pendingOpenTargets.push(...targets);
  else if(targets.length)for(const file of targets)routeOpenTarget(file);
  else if(contexts.size)activateWindow(currentContext());
  else void openWindow();
});
app.on('open-file',(event,file)=>{event.preventDefault();if(windowInitialized)routeOpenTarget(file);else pendingOpenTargets.push(file);});

// ---------------------------------------------------------------- CLI options
const argv = process.argv.slice(1);
function arg(name, fallback = '') {
  const hit = argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return fallback;
  const idx = hit.indexOf('=');
  if(idx>=0)return hit.slice(idx+1);
  const next=argv[argv.indexOf(hit)+1];return next&&!next.startsWith('-')?next:'1';
}

const capture = {
  enabled: argv.includes('--capture') || argv.some((a) => a.startsWith('--capture=')),
  out: arg('capture', '').startsWith('--') ? '' : arg('capture', ''),
  delay: Number(arg('capture-delay', '1600')) || 1600,
  view: arg('view', ''),
  subview: arg('subview', ''),
  theme: arg('theme', ''),
  width: Number(arg('width', '1600')) || 1600,
  height: Number(arg('height', '1000')) || 1000,
  project: arg('project', ''),
  zoom: arg('zoom', '')
};
if (capture.enabled && capture.out && !path.isAbsolute(capture.out)) capture.out = path.resolve(capture.out);
if (capture.enabled) app.commandLine.appendSwitch('force-device-scale-factor', '1');
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');

// --------------------------------------------------------------- scheme setup
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'app',
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true }
  },
  {
    scheme: 'asset',
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true, bypassCSP: true }
  }
]);

// -------------------------------------------------------------------- services
const store = new Store(USER_DATA);
const dialog = withLastFolder(i18n.wrapDialog(electronDialog), store);
i18n.setLanguage(store.get('general.language', 'zh-CN'));
const tex = new TexEnv(store, USER_DATA);
const ai = new AiService(store);
const aiHistory = new AiHistory(path.join(USER_DATA, 'ai-history.json'));
const { AgentSession } = require('./lib/agent-session');

// ------------------------------------------------------------- window contexts
// One context per project window: everything tied to a project lives here.
// Settings, the TeX environment, AI and the Overleaf account are shared.
const contexts = new Set();
let lastContext = null;
let lastClosedRoot = '';
const requestContext = new AsyncLocalStorage();
const overleafSession = new OverleafSession(() => requestContext.getStore()?.win || currentContext()?.win, path.join(USER_DATA,'overleaf','browser'));
const overleaf = new Overleaf({dir:path.join(USER_DATA,'overleaf'),transport:overleafSession});

function currentContext() {
  if (lastContext && contexts.has(lastContext)) return lastContext;
  return [...contexts].at(-1) || null;
}

/** Preview PDFs a window may still read. A command-line build must not judge that for a running app. */
const livePdfs = cliBuild ? null : () => [...contexts].flatMap((ctx) => [
  ctx.lastPopoutPdf?.file,
  ctx.compiler.lastResult?.previewPdf,
  ctx.overleafLive._mirrorCompiler?.lastResult?.previewPdf
]).filter(Boolean);

function createContext({ primary = false } = {}) {
  const ctx = { primary, win: null, pdfPopoutWin: null, lastPopoutPdf: null, ready: false, revealed: false, claim: '', initialFile: '', openTargets: [] };
  const send = ctx.send = (channel, payload) => {
    if (ctx.win && !ctx.win.isDestroyed()) {
      try { ctx.win.webContents.send(channel, payload); } catch {}
    }
  };
  ctx.store = new WindowStore(store);
  ctx.project = new ProjectService(ctx.store, USER_DATA);
  if (cliBuild) ctx.project.pushRecent = () => {};
  ctx.history = new History('', path.join(USER_DATA, 'history'));
  ctx.git = new GitService(ctx.project);
  ctx.compiler = new Compiler({ store: ctx.store, project: ctx.project, tex, history: ctx.history, send, fallbackCacheRoot: USER_DATA, livePdfs });
  ctx.agentSession = new AgentSession(send, USER_DATA, url => shell.openExternal(url));
  ctx.codeTools = new CodeTools({ tex, store: ctx.store, project: ctx.project, userData: USER_DATA });
  ctx.overleafLive = new OverleafLiveManager({
    session: overleafSession,
    parentWindow: () => ctx.win,
    cacheDir: path.join(USER_DATA, 'overleaf', 'compile'),
    mirrorDir: path.join(USER_DATA, 'overleaf', 'mirror'),
    localCompilerOpts: { store: ctx.store, tex, send, fallbackCacheRoot: USER_DATA, livePdfs },
    emitToRenderer: (event) => send('overleaf:liveEvent', event)
  });
  ctx.project.on('changed', (payload) => send('fs:changed', payload));
  contexts.add(ctx);
  return ctx;
}

function stopContext(ctx) {
  try { ctx.compiler.stop(); } catch {}
  try { ctx.overleafLive._mirrorCompiler?.stop?.(); } catch {}
  try { ctx.agentSession.stop(); } catch {}
  try { void ctx.overleafLive.disconnect().catch(() => {}); } catch {}
}

function disposeContext(ctx) {
  if (!contexts.delete(ctx)) return;
  if (lastContext === ctx) lastContext = null;
  if (ctx.win) lastClosedRoot = ctx.project.root;
  ctx.ready = false;
  if (store.get('build.cleanOnExit', false)) {
    try { ctx.compiler.clean(false); } catch {}
  }
  stopContext(ctx);
  ctx.project.close();
  if (ctx.pdfPopoutWin && !ctx.pdfPopoutWin.isDestroyed()) {
    try { ctx.pdfPopoutWin.close(); } catch {}
  }
  ctx.pdfPopoutWin = null;
  ctx.win = null;
}

/** Open a project in a window. The same project never runs in two windows: they would share one build cache. */
async function openProjectIn(ctx, root) {
  const claim = ctx.claim = projectKey(root);
  try {
    ctx.compiler.stop();
    ctx.compiler.lastResult = null;
    ctx.agentSession.stop();
    const info = await ctx.project.open(root);
    if (info.cancelled) return info;
    assignCacheNamespace(contexts, ctx, ctx.project.root);
    ctx.history.setRoot(ctx.project.root, store.get('files.historyMaxDays', 14), store.get('files.snapshotInterval', 8));
    ctx.git = new GitService(ctx.project);
    return info;
  } finally {
    if (ctx.claim === claim) ctx.claim = '';
  }
}

function activateWindow(ctx) {
  // A window still loading shows and focuses itself once its first frame is ready.
  if (!ctx?.win || ctx.win.isDestroyed() || !ctx.revealed) return;
  if (ctx.win.isMinimized()) ctx.win.restore();
  ctx.win.show();
  ctx.win.focus();
}

function deliverTarget(ctx, file) {
  if (ctx.ready) ctx.send('app:open-target', file);
  else ctx.openTargets.push(file);
  activateWindow(ctx);
}

async function openWindow({ root = '', file = '', rootFile = '' } = {}) {
  const owner = findOwner(contexts, root);
  if (owner) {
    if (file) deliverTarget(owner, file);
    else activateWindow(owner);
    return owner;
  }
  const ctx = createContext();
  if (root) {
    try {
      await openProjectIn(ctx, root);
      if (rootFile) ctx.project.rootFile = rootFile;
      ctx.initialFile = file;
    } catch (err) {
      disposeContext(ctx);
      throw err;
    }
  }
  createWindow(ctx);
  return ctx;
}

// Files handed over by the system are routed one by one, so two files of one project share a window.
let routeQueue = Promise.resolve();
function routeOpenTarget(file) {
  routeQueue = routeQueue.then(async () => {
    let target = null;
    try { target = await resolveOpenTarget(file); } catch {}
    // An unreadable target still goes to a window, which reports the error.
    const ctx = target ? chooseWindow(contexts, target, currentContext()) : currentContext();
    if (!ctx && target && target.kind !== 'pdf') return openWindow(target);
    const receiver = ctx || await openWindow();
    if (target?.root && !receiver.project.root) {
      // Reserve the empty window until its renderer has opened the project.
      const claim = receiver.claim = projectKey(target.root);
      setTimeout(() => { if (receiver.claim === claim) receiver.claim = ''; }, 15000).unref();
    }
    deliverTarget(receiver, file);
  }).catch((err) => console.error('[open-target]', err.message));
  return routeQueue;
}

handle('agent:list', (ctx) => ctx.agentSession.list());
handle('agent:models', (ctx, id, refresh) => ctx.agentSession.models(id,ctx.project.root,refresh === true));
handle('agent:environment', (ctx) => ctx.agentSession.environment());
handle('agent:status', (ctx, id) => ctx.agentSession.status(id));
handle('agent:login-code', (ctx, code) => ctx.agentSession.loginCode(code));
handle('agent:history', (ctx, id) => ctx.agentSession.history(id, ctx.project.root));
handle('agent:start', (ctx, id,kind,request) => ctx.agentSession.start(id, ctx.project.root,kind,{...request,cacheDir:ctx.project.root ? ctx.compiler.cacheDir() : ''}));
handle('agent:stop', (ctx) => ctx.agentSession.stop());

// --------------------------------------------------------------------- window
/** New windows step down-right from the current one instead of covering it exactly. */
function initialBounds() {
  const from = currentContext()?.win;
  if (!from || from.isDestroyed()) {
    const saved = store.get('ui.window', null);
    return { width: saved?.width || 1480, height: saved?.height || 920, x: saved?.x, y: saved?.y };
  }
  const { x, y, width, height } = from.getNormalBounds();
  const area = screen.getDisplayMatching({ x, y, width, height }).workArea;
  const fits = x + 32 + width <= area.x + area.width && y + 32 + height <= area.y + area.height;
  return { width, height, x: fits ? x + 32 : area.x, y: fits ? y + 32 : area.y };
}

function createWindow(ctx) {
  const bounds = capture.enabled
    ? { width: capture.width, height: capture.height }
    : initialBounds();

  const appearance = store.get('appearance') || {};
  const initialStyle = appearance.uiStyle === 'endfield' ? 'endfield' : 'studio';
  const rawTheme = (capture.enabled && capture.theme) || appearance.theme || 'dark';
  const initialTheme = rawTheme === 'system'
    ? (nativeTheme.shouldUseDarkColors ? 'dark' : 'light')
    : (rawTheme === 'light' ? 'light' : 'dark');
  const rawEfAccent = appearance.endfieldColor === 'cyan' ? 'ice' : appearance.endfieldColor;
  const initialEfAccent = ['yellow', 'lime', 'ice', 'amber'].includes(rawEfAccent) ? rawEfAccent : 'yellow';
  const initialAccent = appearance.accent || 'blue';
  const initialBg = initialStyle === 'endfield'
    ? (initialTheme === 'light' ? '#f4f4f2' : '#191919')
    : (initialTheme === 'light' ? '#f4f5f8' : '#0d0f16');

  const win = ctx.win = new BrowserWindow({
    ...bounds,
    minWidth: 900,
    minHeight: 680,
    show: false,
    frame: isMac,
    ...(isMac && { titleBarStyle: 'hiddenInset' }),
    backgroundColor: initialBg,
    title: 'TeXora',
    icon: path.join(__dirname, '..', 'build', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      webviewTag: false,
      backgroundThrottling: false
    }
  });

  win.setMenuBarVisibility(false);
  lastContext = ctx;
  win.on('focus', () => { lastContext = ctx; });

  const query = new URLSearchParams();
  query.set('bootStyle', initialStyle);
  query.set('bootTheme', initialTheme);
  query.set('bootEfAccent', initialEfAccent);
  query.set('bootAccent', initialAccent);
  if (appearance.compact) query.set('bootCompact', '1');
  if (appearance.reduceMotion) query.set('bootReduceMotion', '1');
  if (capture.enabled) {
    query.set('capture', '1');
    if (capture.view) query.set('view', capture.view);
    if (capture.subview) query.set('subview', capture.subview);
    if (capture.theme) query.set('theme', capture.theme);
    if (capture.zoom) query.set('zoom', capture.zoom);
  }
  const qs = query.toString();
  win.loadURL('app://texora/index.html' + (qs ? '?' + qs : ''));

  win.webContents.on('console-message', ({ level, message, lineNumber, sourceId }) => {
    if (capture.enabled) console.log('[renderer]', level, message, lineNumber ? sourceId + ':' + lineNumber : '');
  });
  win.webContents.on('render-process-gone', (e, details) => console.error('[renderer-gone]', details));

  let shown = false;
  let showFallback = null;
  const revealWindow = () => {
    if (shown || win.isDestroyed()) return;
    shown = ctx.revealed = true;
    if (showFallback) { clearTimeout(showFallback); showFallback = null; }
    win.show();
    if (capture.enabled) win.setBounds({ x: 0, y: 0, width: capture.width, height: capture.height });
  };
  win._revealWindow = revealWindow;
  win.once('ready-to-show', () => {
    if (!shown && !showFallback) showFallback = setTimeout(revealWindow, 1200);
  });

  const persist = () => {
    if (win.isDestroyed() || win.isMaximized() || win.isFullScreen()) return;
    store.set('ui.window', win.getBounds());
  };
  win.on('resize', debounce(persist, 400));
  win.on('move', debounce(persist, 400));
  win.on('maximize', () => ctx.send('window:state', { maximized: true }));
  win.on('unmaximize', () => ctx.send('window:state', { maximized: false }));
  win.webContents.on('did-start-navigation', (_event,_url,inPlace,mainFrame) => { if (mainFrame && !inPlace) ctx.agentSession.stop(); });
  win.on('closed', () => disposeContext(ctx));
  win.webContents.on('will-prevent-unload', event => {
    const response = dialog.showMessageBoxSync(win, {
      type: 'warning', title: '未保存的修改',
      message: '有未保存的文件，仍要退出或重新载入吗？',
      detail: '选择取消后，可先保存所有文件。',
      buttons: ['取消', '放弃修改并继续'], defaultId: 0, cancelId: 0, noLink: true
    });
    if (response === 1) event.preventDefault();
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('app://')) event.preventDefault();
  });

  // clipboard images pasted as files (read in the main process via IPC)
  win.webContents.on('before-input-event', (event, input) => {
    if (input.key === 'F12' && input.type === 'keyDown') {
      win.webContents.toggleDevTools();
      event.preventDefault();
    }
  });
}

function debounce(fn, ms) {
  let t;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
}

// ---------------------------------------------------------------- app protocol
app.whenReady().then(async () => {
  if(!primaryInstance)return;
  store.enableEncryption(safeStorage);
  if(cliBuild&&!pendingOpenTargets.length){console.error('请指定 --project=<项目目录或主文档>');app.exit(2);return;}
  registerProtocols(protocol, DIST);

  const ctx = createContext({ primary: true });
  const cliTarget=pendingOpenTargets.shift();
  const cliProject = capture.project || cliTarget;
  if (cliProject) {
    try {
      const target=await resolveOpenTarget(cliProject);
      if(target.kind!=='pdf'){await openProjectIn(ctx,target.root);if(target.rootFile)ctx.project.rootFile=target.rootFile;}
      ctx.initialFile=target.file||'';
    } catch (err) { ctx.openTargets.push(cliProject);console.error('[startup] project open failed', err.message); }
  } else if (store.get('general.reopenLastProject', false)) {
    const last = store.get('ui.lastProject', '');
    if (last && fs.existsSync(last)) {
      try { await openProjectIn(ctx, last); } catch {}
    }
  }
  tex.detect();
  try { ai.ensureBuiltinSkill(path.join(__dirname, '..', 'skills', 'lieflat-less-ai-tone.md')); } catch (err) { console.warn('[skill]', err.message); }
  tex.version().then((v) => { if(v){tex.cache.version = v; tex._writeCache();} }).catch(() => {});
  if (!ctx.project.root) ctx.history.setRoot('', store.get('files.historyMaxDays', 14));

  if(cliBuild){
    try{const result=await ctx.compiler.build({engine:arg('engine','')||undefined});console.log(JSON.stringify(result));app.exit(result.ok?0:1);}
    catch(error){console.error(error.message);app.exit(1);}return;
  }

  createWindow(ctx);
  windowInitialized = true;
  setupMenu();
  for (const file of pendingOpenTargets.splice(0)) routeOpenTarget(file);

  app.on('activate', () => {
    // macOS: clicking the Dock icon after closing every window brings the last project back.
    if (!contexts.size) openWindow({ root: lastClosedRoot && fs.existsSync(lastClosedRoot) ? lastClosedRoot : '' }).catch((err) => console.error('[activate]', err.message));
  });
});

// Closing a window disposes its context, including cleanOnExit and running builds.
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  // Nothing is stopped here: an unsaved-changes prompt can still cancel the quit.
  try {
    const win = currentContext()?.win;
    if (win && !win.isDestroyed() && !win.isMaximized()) store.set('ui.window', win.getBounds());
  } catch {}
});

app.on('will-quit', () => {
  for (const ctx of [...contexts]) stopContext(ctx);
});

function setupMenu() {
  const newWindow = { label: '新建窗口', click: () => void openWindow() };
  const template = [
    {
      label: '项目',
      submenu: [
        { ...newWindow, accelerator: 'CmdOrCtrl+Shift+N' },
        { label: '在新窗口打开项目…', accelerator: 'CmdOrCtrl+Alt+O', click: () => void pickProjectWindow(currentContext()) }
      ]
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' }
      ]
    },
    {
      label: '视图',
      submenu: [
        { role: 'resetZoom', label: '重置缩放' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { type: 'separator' },
        { role: 'toggleDevTools', label: '开发者工具', accelerator: 'F12' }
      ]
    }
  ];
  if (isMac) {
    template.unshift({ role: 'appMenu' });
    template.push({ role: 'windowMenu' });
  }
  const menu = Menu.buildFromTemplate(i18n.menu(template));
  Menu.setApplicationMenu(menu);
  if (isMac) app.dock?.setMenu(Menu.buildFromTemplate(i18n.menu([newWindow])));
  for (const { win } of contexts) if (win && !win.isDestroyed()) win.setMenuBarVisibility(false);
}

// ------------------------------------------------------------------ IPC utils
function contextOf(frame) {
  for (const ctx of contexts) {
    for (const win of [ctx.win, ctx.pdfPopoutWin]) {
      if (win && !win.isDestroyed() && frame === win.webContents.mainFrame) return ctx;
    }
  }
  return null;
}

/** Register an IPC handler. fn receives the context of the calling window first. */
function handle(channel, fn) {
  ipcMain.handle(channel, async (event, ...args) => {
    try {
      const ctx = contextOf(event.senderFrame);
      if (!ctx) throw Error('无效的窗口请求');
      return await requestContext.run(ctx, () => fn(ctx, ...args));
    } catch (err) {
      console.error(`[ipc] ${channel}`, err);
      return { ok: false, error: err.message || String(err) };
    }
  });
}

function sendAll(channel, payload) {
  for (const ctx of contexts) ctx.send(channel, payload);
}

function sendToPopout(ctx, channel, payload) {
  if (ctx.pdfPopoutWin && !ctx.pdfPopoutWin.isDestroyed()) {
    try { ctx.pdfPopoutWin.webContents.send(channel, payload); } catch {}
  }
}

function openPdfPopoutWindow(ctx, payload = {}) {
  ctx.lastPopoutPdf = { ...payload };
  if (ctx.pdfPopoutWin && !ctx.pdfPopoutWin.isDestroyed()) {
    if (ctx.pdfPopoutWin.isMinimized()) ctx.pdfPopoutWin.restore();
    ctx.pdfPopoutWin.show();
    ctx.pdfPopoutWin.focus();
    if (payload.title) ctx.pdfPopoutWin.setTitle(payload.title);
    sendToPopout(ctx, 'pdf:popoutUpdate', ctx.lastPopoutPdf);
    return { ok: true };
  }

  const saved = store.get('ui.pdfPopoutWindow', null);
  const appearance = store.get('appearance') || {};
  const style = appearance.uiStyle === 'endfield' ? 'endfield' : 'studio';
  const rawTheme = appearance.theme || 'dark';
  const theme = rawTheme === 'system'
    ? (nativeTheme.shouldUseDarkColors ? 'dark' : 'light')
    : (rawTheme === 'light' ? 'light' : 'dark');
  const rawEfAccent = appearance.endfieldColor === 'cyan' ? 'ice' : appearance.endfieldColor;
  const efAccent = ['yellow', 'lime', 'ice', 'amber'].includes(rawEfAccent) ? rawEfAccent : 'yellow';
  const bg = style === 'endfield'
    ? (theme === 'light' ? '#f4f4f2' : '#191919')
    : (theme === 'light' ? '#f4f5f8' : '#0d0f16');

  ctx.pdfPopoutWin = new BrowserWindow({
    width: saved?.width || 880,
    height: saved?.height || 980,
    ...(typeof saved?.x === 'number' && typeof saved?.y === 'number' && ![...contexts].some((item) => item.pdfPopoutWin) ? { x: saved.x, y: saved.y } : {}),
    minWidth: 420,
    minHeight: 420,
    show: false,
    frame: true,
    autoHideMenuBar: true,
    backgroundColor: bg,
    title: payload.title || 'PDF 预览 — TeXora',
    icon: path.join(__dirname, '..', 'build', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      webviewTag: false,
      backgroundThrottling: false
    }
  });

  const query = new URLSearchParams({
    pdfPopout: '1',
    bootStyle: style,
    bootTheme: theme,
    bootEfAccent: efAccent,
    bootAccent: appearance.accent || 'blue'
  });
  if (appearance.compact) query.set('bootCompact', '1');
  if (appearance.reduceMotion) query.set('bootReduceMotion', '1');
  ctx.pdfPopoutWin.loadURL('app://texora/index.html?' + query.toString());

  ctx.pdfPopoutWin.once('ready-to-show', () => {
    ctx.pdfPopoutWin?.show();
  });
  ctx.pdfPopoutWin.webContents.once('did-finish-load', () => {
    if (ctx.lastPopoutPdf) sendToPopout(ctx, 'pdf:popoutUpdate', ctx.lastPopoutPdf);
  });

  const persistPopout = () => {
    if (!ctx.pdfPopoutWin || ctx.pdfPopoutWin.isDestroyed() || ctx.pdfPopoutWin.isMaximized() || ctx.pdfPopoutWin.isFullScreen()) return;
    store.set('ui.pdfPopoutWindow', ctx.pdfPopoutWin.getBounds());
  };
  ctx.pdfPopoutWin.on('resize', debounce(persistPopout, 400));
  ctx.pdfPopoutWin.on('move', debounce(persistPopout, 400));
  ctx.pdfPopoutWin.on('closed', () => { ctx.pdfPopoutWin = null; });
  return { ok: true };
}

function broadcastSettings() {
  for (const ctx of contexts) {
    const settings = ctx.store.all();
    ctx.send('settings:changed', settings);
    sendToPopout(ctx, 'settings:changed', settings);
  }
}

handle('pdf:popoutOpen', async (ctx, payload) => openPdfPopoutWindow(ctx, payload || {}));
handle('pdf:popoutUpdate', async (ctx, payload) => {
  ctx.lastPopoutPdf = payload || ctx.lastPopoutPdf;
  if (ctx.pdfPopoutWin && !ctx.pdfPopoutWin.isDestroyed()) {
    if (payload?.title) ctx.pdfPopoutWin.setTitle(payload.title);
    sendToPopout(ctx, 'pdf:popoutUpdate', ctx.lastPopoutPdf);
  }
  return { ok: true, open: Boolean(ctx.pdfPopoutWin && !ctx.pdfPopoutWin.isDestroyed()) };
});
handle('pdf:popoutClose', async (ctx) => {
  if (ctx.pdfPopoutWin && !ctx.pdfPopoutWin.isDestroyed()) ctx.pdfPopoutWin.close();
  return { ok: true };
});
handle('pdf:popoutState', async (ctx) => ({ ok: true, pdf: ctx.lastPopoutPdf }));
handle('pdf:popoutGoto', async (ctx, loc) => {
  if (ctx.win && !ctx.win.isDestroyed()) {
    if (ctx.win.isMinimized()) ctx.win.restore();
    ctx.win.focus();
    ctx.send('pdf:popoutGoto', loc);
  }
  return { ok: true };
});
handle('pdf:popoutFlash', async (ctx, target) => {
  sendToPopout(ctx, 'pdf:popoutFlash', target);
  return { ok: true };
});

handle('overleaf:login',async ()=>{if(overleaf.busy)throw Error('请等待当前 Overleaf 操作完成');await overleafSession.login(()=>sendAll('overleaf:loginComplete',{ok:true}));return {ok:true};});
handle('overleaf:logout',async ()=>{if(overleaf.busy)throw Error('请等待同步完成');await Promise.all([...contexts].map(item=>item.overleafLive.disconnect()));await overleafSession.logout();overleaf.plans.clear();return {ok:true};});
handle('overleaf:projects',async ()=>({ok:true,projects:await overleaf.projects()}));
handle('overleaf:load',async (ctx, id,requestId)=>{
  if(typeof requestId!=='string'||!/^[\w-]{1,80}$/.test(requestId))throw Error('无效的项目加载请求');
  return {ok:true,...await overleaf.load(id,progress=>ctx.send('overleaf:loadProgress',{...progress,requestId}))};
});
handle('overleaf:binding',async (ctx)=>({ok:true,binding:await overleaf.binding(ctx.project.root)}));
handle('overleaf:plan',async (ctx)=>({ok:true,...await overleaf.plan(ctx.project.root)}));
handle('overleaf:apply',async (ctx, token)=>{if(overleafSession.loginWindow)throw Error('请先关闭 Overleaf 登录窗口，再确认同步');const plan=overleaf.plans.get(token);if(plan?.root!==ctx.project.root)throw Error('当前项目已切换，请重新检查');return {ok:true,...await overleaf.apply(token)};});
handle('overleaf:liveConnect',async (ctx, id)=>{
  // Two live sessions of one project would write the same local mirror.
  const owner=[...contexts].find(item=>item!==ctx&&item.overleafLive.projectId===id);
  if(owner){activateWindow(owner);throw Error('此 Overleaf 项目已在另一个窗口中打开');}
  const result=await ctx.overleafLive.connect(id);
  assignCacheNamespace(contexts,ctx,'overleaf:'+id);
  return {ok:true,...result};
});
handle('overleaf:liveDisconnect',async (ctx)=>{await ctx.overleafLive.disconnect();return {ok:true};});
handle('overleaf:liveState',async ctx=>({ok:true,...ctx.overleafLive.state()}));
handle('overleaf:liveJoinDoc',async (ctx, docIdOrPath)=>({ok:true,...await ctx.overleafLive.joinDoc(docIdOrPath)}));
handle('overleaf:liveLeaveDoc',async (ctx, docIdOrPath)=>({ok:true,...await ctx.overleafLive.leaveDoc(docIdOrPath)}));
handle('overleaf:liveApplyChanges',async (ctx, docIdOrPath,changes,finalText,sync)=>({ok:true,...ctx.overleafLive.applyLocalChanges(docIdOrPath,changes,finalText,sync)}));
handle('overleaf:liveResendOps',async (ctx, docId,seen)=>ctx.overleafLive.resendRemoteOps(docId,seen));
handle('overleaf:liveCompile',async (ctx, opts)=>await ctx.overleafLive.compile(opts||{}));
handle('overleaf:liveCompileLocal',async (ctx, opts)=>await ctx.overleafLive.compileLocal(opts||{}));
handle('overleaf:liveSyncMirror',async (ctx, opts)=>await ctx.overleafLive.syncMirror(opts||{}));
handle('overleaf:liveCleanMirror',async (ctx, includePdf)=>await ctx.overleafLive.cleanLocalMirrorCache(Boolean(includePdf)));
handle('overleaf:liveStopCompile',async (ctx)=>await ctx.overleafLive.stopCompile());
handle('overleaf:liveSyncForward',async (ctx, file,line,col)=>await ctx.overleafLive.synctexForward(file,line,col));
handle('overleaf:liveSyncInverse',async (ctx, page,x,y)=>await ctx.overleafLive.synctexInverse(page,x,y));
handle('overleaf:liveUpdatePosition',async (ctx, docIdOrPath,row,col)=>ctx.overleafLive.updatePosition(docIdOrPath,row,col));
handle('overleaf:liveCreateDoc',async (ctx, parent,name)=>await ctx.overleafLive.createDoc(parent,name));
handle('overleaf:liveCreateFolder',async (ctx, parent,name)=>await ctx.overleafLive.createFolder(parent,name));
handle('overleaf:liveRename',async (ctx, target,newName)=>await ctx.overleafLive.renameEntity(target,newName));
handle('overleaf:liveMove',async (ctx, target,destFolder)=>await ctx.overleafLive.moveEntity(target,destFolder));
handle('overleaf:liveDelete',async (ctx, target)=>await ctx.overleafLive.deleteEntity(target));
handle('overleaf:liveSetRootDoc',async (ctx, target)=>await ctx.overleafLive.setRootDoc(target));
handle('overleaf:liveUploadFile',async (ctx, parent,localPath)=>await ctx.overleafLive.uploadFile(parent,localPath));
handle('overleaf:liveFetchFile',async (ctx, target)=>await ctx.overleafLive.fetchFile(target));
handle('overleaf:liveUpdateSettings',async (ctx, patch)=>await ctx.overleafLive.updateSettings(patch));
handle('overleaf:liveClearCompileCache',async (ctx)=>await ctx.overleafLive.clearCompileCache());
handle('overleaf:liveFetchHistory',async (ctx, opts)=>await ctx.overleafLive.fetchHistory(opts||{}));
handle('overleaf:liveFetchHistoryDiff',async (ctx, opts)=>await ctx.overleafLive.fetchHistoryDiff(opts||{}));
handle('overleaf:liveSearch',async (ctx, opts)=>await ctx.overleafLive.searchProject(opts||{}));
handle('overleaf:liveFetchChat',async (ctx, opts)=>await ctx.overleafLive.fetchChatMessages(opts||{}));
handle('overleaf:liveSendChat',async (ctx, content)=>await ctx.overleafLive.sendChatMessage(content));
handle('overleaf:liveFetchComments',async (ctx)=>await ctx.overleafLive.fetchCommentThreads());
handle('overleaf:liveAddComment',async (ctx, payload)=>await ctx.overleafLive.addCommentThread(payload||{}));
handle('overleaf:liveReplyComment',async (ctx, threadId,content)=>await ctx.overleafLive.replyCommentThread(threadId,content));
handle('overleaf:liveResolveComment',async (ctx, threadId)=>await ctx.overleafLive.resolveCommentThread(threadId));
handle('overleaf:liveReopenComment',async (ctx, threadId)=>await ctx.overleafLive.reopenCommentThread(threadId));
handle('overleaf:liveDeleteComment',async (ctx, threadId)=>await ctx.overleafLive.deleteCommentThread(threadId));

// ----------------------------------------------------------------- app / window
handle('app:systemFonts', async (ctx) => {
  try {
    if (isMac) return { ok: true, fonts: (await tex.fonts()).filter(font => font.kind === 'mono').map(font => font.name) };
    const { execFile } = require('node:child_process');
    const query = (key) => new Promise((resolve) => {
      execFile('reg', ['query', key], { windowsHide: true }, (err, stdout) => resolve(err ? '' : String(stdout || '')));
    });
    const outputs = [
      await query('HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts'),
      await query('HKCU\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts')
    ];
    const seen = new Set();
    for (const out of outputs) {
      for (const line of out.split(/\r?\n/)) {
        if (!line.includes('REG_SZ')) continue;
        let name = line.slice(0, line.indexOf('REG_SZ')).trim();
        name = name.replace(/\s*\((TrueType|OpenType|Type 1|All res)\)\s*$/i, '');
        name = name.replace(/\s+(Regular|Bold|Italic|Bold Italic|Light|Medium|Black|Semibold|SemiBold|Thin|ExtraLight|ExtraBold)\s*$/i, '');
        if (!name || seen.has(name) || /\d+,\d+/.test(name) || /math/i.test(name)) continue;
        if (!/(mono|\bcode\b|consolas|courier|fira|jetbrains|cascadia|hack|inconsolata|source|dejavu|ubuntu|menlo|monaco|terminal|typewriter|fixed)/i.test(name)) continue;
        seen.add(name);
      }
    }
    return { ok: true, fonts: Array.from(seen).sort((a, b) => a.localeCompare(b)) };
  } catch (err) {
    return { ok: false, fonts: [], error: err.message };
  }
});

function githubRepo() {
  const value = typeof PKG.repository === 'string' ? PKG.repository : (PKG.repository && PKG.repository.url) || '';
  const m = String(value).match(/github\.com[\/:]([^\/]+)\/([^\/.]+)/i);
  return m ? m[1] + '/' + m[2].replace(/\.git$/i, '') : '';
}

handle('update:check', async (ctx) => {
  try {
    return await checkForUpdates({ repo: githubRepo(), current: app.getVersion() });
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

handle('app:info', async (ctx) => ({
  version: app.getVersion(),
  electron: process.versions.electron,
  chrome: process.versions.chrome,
  node: process.versions.node,
  platform: process.platform,
  userData: USER_DATA,
  osVersion: os.release(),
  home: os.homedir(),
  git: findGit() || '',
  initialProject: ctx.project.info(),
  initialFile: ctx.initialFile,
  secondary: !ctx.primary,
  settings: ctx.store.all(),
  credentialIssue: ctx.primary ? store.credentialIssue : '',
  capture: { enabled: capture.enabled, view: capture.view, subview: capture.subview, theme: capture.theme }
}));
handle('app:ready', async (ctx) => {
  ctx.ready = true;
  return { ok: true };
});
handle('app:takeOpenTargets',async ctx=>{ctx.ready=true;return ctx.openTargets.splice(0);});
handle('app:resolveOpenTarget',async (ctx, file)=>({ok:true,...await resolveOpenTarget(file)}));
handle('window:minimize', async (ctx) => { ctx.win?.minimize(); return { ok: true }; });
handle('window:toggleMaximize', async (ctx) => {
  if (!ctx.win) return { ok: false };
  if (ctx.win.isMaximized()) ctx.win.unmaximize();
  else ctx.win.maximize();
  return { ok: true, maximized: ctx.win.isMaximized() };
});
handle('window:close', async (ctx) => { ctx.win?.close(); return { ok: true }; });
handle('window:isMaximized', async (ctx) => ({ maximized: !!ctx.win?.isMaximized() }));
handle('app:openExternal', async (ctx, url) => {
  if (!/^(https?:|mailto:)/i.test(url)) return { ok: false, error: 'unsupported url' };
  await shell.openExternal(url);
  return { ok: true };
});
handle('app:showItemInFolder', async (ctx, p) => { if (p) shell.showItemInFolder(p); return { ok: true }; });
handle('app:openPath', async (ctx, p) => {
  if (!p) return { ok: false, error: '未指定路径' };
  const err = await shell.openPath(p);
  return err ? { ok: false, error: err } : { ok: true };
});
handle('window:setZoom', async (ctx, factor) => {
  const f = Math.max(0.75, Math.min(1.5, Number(factor) || 1));
  try { ctx.win?.webContents.setZoomFactor(f); } catch {}
  return { ok: true, factor: f };
});

handle('app:captureNow', async (ctx, outPath) => {
  if (!ctx.win) return { ok: false };
  const image = await ctx.win.webContents.capturePage();
  const target = path.isAbsolute(outPath || '') ? outPath : path.join(DIST, '..', outPath || '.capture/shot.png');
  await fsp.mkdir(path.dirname(target), { recursive: true });
  await fsp.writeFile(target, image.toPNG());
  return { ok: true, path: target, size: image.getSize() };
});

// ------------------------------------------------------------------- settings
handle('settings:get', async (ctx) => ctx.store.all());
handle('settings:set', async (ctx, patchOrKey, value) => {
  ctx.store.set(patchOrKey, value);
  broadcastSettings();
  const touchesKey = (prefix) => {
    if (typeof patchOrKey === 'string') return patchOrKey === prefix || patchOrKey.startsWith(prefix + '.');
    if (patchOrKey && typeof patchOrKey === 'object') {
      const [head, tail] = prefix.split('.');
      if (tail) return Boolean(patchOrKey[head] && Object.prototype.hasOwnProperty.call(patchOrKey[head], tail));
      return Object.prototype.hasOwnProperty.call(patchOrKey, head);
    }
    return false;
  };
  if (touchesKey('tex.binPath') || touchesKey('tex.extraPath') || touchesKey('build.engine')) {
    tex.detect();
  } else if (
    touchesKey('tex.texinputs') || touchesKey('tex.bibinputs') || touchesKey('tex.bstinputs') ||
    touchesKey('build.autoInstallMissing') || touchesKey('build.miktexAutoInstall')
  ) {
    tex.refreshEnv();
  }
  return ctx.store.all();
});
handle('settings:reset', async (ctx, section) => {
  ctx.store.reset(section);
  broadcastSettings();
  if (!section || section === 'tex' || section === 'build') tex.detect();
  return ctx.store.all();
});
handle('settings:defaults', async () => require('./lib/store').DEFAULT_SETTINGS);
handle('theme:native', async (ctx, shouldUseDark) => {
  nativeTheme.themeSource = shouldUseDark ? 'dark' : 'light';
  return { ok: true };
});

// --------------------------------------------------------------------- dialog
handle('dialog:openFolder', async (ctx) => {
  const res = await dialog.showOpenDialog(ctx.win, { properties: ['openDirectory'], title: '打开项目文件夹' });
  return { ok: !res.canceled, path: res.filePaths[0] || '' };
});
handle('dialog:openFiles', async (ctx, opts = {}) => {
  const res = await dialog.showOpenDialog(ctx.win, {
    properties: opts.multiple ? ['openFile', 'multiSelections'] : ['openFile'],
    filters: opts.filters || [
      { name: 'LaTeX', extensions: ['tex', 'ltx', 'sty', 'cls', 'bib'] },
      { name: '所有文件', extensions: ['*'] }
    ],
    title: opts.title || '选择文件'
  });
  return { ok: !res.canceled, paths: res.filePaths };
});
handle('dialog:saveFile', async (ctx, opts = {}) => {
  const res = await dialog.showSaveDialog(ctx.win, {
    title: opts.title || '保存文件',
    defaultPath: opts.defaultPath || undefined,
    filters: opts.filters || [{ name: '所有文件', extensions: ['*'] }]
  });
  return { ok: !res.canceled, path: res.filePath || '' };
});
handle('dialog:message', async (ctx, opts = {}) => {
  const res = await dialog.showMessageBox(ctx.win, {
    type: opts.type || 'info',
    title: opts.title || 'TeXora',
    message: opts.message || '',
    detail: opts.detail || '',
    buttons: opts.buttons || ['确定'],
    cancelId: opts.cancelId ?? 0,
    defaultId: opts.defaultId ?? 0,
    noLink: true
  });
  return { ok: true, response: res.response };
});

// -------------------------------------------------------------------- project
async function pickProjectFolder(ctx) {
  const options = { properties: ['openDirectory'], title: '打开 LaTeX 项目文件夹' };
  const parent = ctx?.win && !ctx.win.isDestroyed() ? [ctx.win] : [];
  const res = await dialog.showOpenDialog(...parent, options);
  return res.canceled ? '' : res.filePaths[0] || '';
}

/** Open a project in a window of its own, asking for the folder when none is given. */
async function pickProjectWindow(ctx, target = '') {
  try {
    const root = target || await pickProjectFolder(ctx);
    if (!root) return { ok: false, canceled: true };
    await openWindow({ root });
    return { ok: true };
  } catch (err) {
    if (!ctx) dialog.showErrorBox('打开项目失败', err.message);
    return { ok: false, error: err.message };
  }
}

handle('window:new', async () => { await openWindow(); return { ok: true }; });
handle('window:openProject', async (ctx, target) => pickProjectWindow(ctx, String(target || '')));
handle('project:focusOther', async (ctx, target) => {
  const owner = target ? findOwner(contexts, target, ctx) : null;
  if (owner) activateWindow(owner);
  return { ok: true, focused: Boolean(owner) };
});
handle('project:open', async (ctx, target) => {
  let root = target;
  if (!root || !fs.existsSync(root)) {
    root = await pickProjectFolder(ctx);
    if (!root) return { ok: false, canceled: true };
  }
  const owner = findOwner(contexts, root, ctx);
  if (owner) {
    activateWindow(owner);
    return { ok: false, canceled: true, focusedOther: true };
  }
  const info = await openProjectIn(ctx, root);
  if (info.cancelled) return { ok: false, canceled: true };
  ctx.send('project:changed', { ...info, reason: 'open' });
  return { ok: true, ...info };
});
handle('project:info', async (ctx) => ({ ok: true, ...ctx.project.info() }));
handle('project:removeRecent', async (ctx, root) => ({ ok: true, recent: ctx.project.removeRecent(String(root || '')) }));
handle('project:close', async (ctx) => {
  ctx.compiler.stop();
  ctx.compiler.lastResult = null;
  ctx.agentSession.stop();
  ctx.project.close();
  ctx.send('project:changed', { root: '', reason: 'close', recent: ctx.project.recent() });
  return { ok: true };
});
handle('project:tree', async (ctx, opts = {}) => ({ ok: true, tree: await ctx.project.tree(undefined, 0, opts), info: ctx.project.info() }));
handle('project:assets', async (ctx) => ({ ok: true, ...(await ctx.project.assets()) }));
handle('project:setRootFile', async (ctx, file) => {
  ctx.compiler.stop();ctx.compiler.lastResult=null;
  ctx.project.rootFile = file;
  if (ctx.project.root) {
    store.set('project.rootFiles.' + projectRootKey(ctx.project.root), file);
  }
  return { ok: true, rootFile: file };
});
handle('project:refreshRoot', async (ctx) => {
  ctx.project.rootFile = await ctx.project.detectRootFile();
  return { ok: true, rootFile: ctx.project.rootFile };
});

// ------------------------------------------------------------------- file ops
handle('fs:read', async (ctx, file, opts) => {
  if (typeof file === 'string' && file.startsWith('overleaf://')) {
    return await ctx.overleafLive.readDocText(file);
  }
  return { ok: true, ...(await ctx.project.read(file, opts)) };
});
handle('pdf:open',async (ctx, file)=>{
  if(!/\.pdf$/i.test(file))throw Error('请选择 PDF 文件');
  const stat=await fsp.stat(file);if(!stat.isFile())throw Error('PDF 文件不存在');
  let syncable=false;
  const last=ctx.compiler.lastResult,trace=last?.synctexPdf||last?.pdf;
  if((last?.ok||last?.partialOk)&&trace&&(fs.existsSync(trace.replace(/\.pdf$/i,'.synctex.gz'))||fs.existsSync(trace.replace(/\.pdf$/i,'.synctex')))){
    const hash=bytes=>require('node:crypto').createHash('sha256').update(bytes).digest('hex');
    try{syncable=hash(await fsp.readFile(file))===hash(await fsp.readFile(trace));}catch{}
  }
  return {ok:true,pdf:path.resolve(file),at:stat.mtimeMs,size:stat.size,syncable};
});
handle('fs:write', async (ctx, file, text, opts) => {
  const res = await ctx.project.write(file, text, opts);
  if (res.conflict) return { ok: false, ...res, error: '文件已被外部程序修改，未写入' };
  return { ok: true, ...res };
});
handle('fs:stat', async (ctx, file) => {
  try {
    const st = await fsp.stat(file);
    return { ok: true, size: st.size, mtime: st.mtimeMs, dir: st.isDirectory() };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});
handle('fs:createFile', async (ctx, dir, name, content) => ({ ok: true, path: await ctx.project.createFile(dir, name, content) }));
handle('fs:createDir', async (ctx, dir, name) => ({ ok: true, path: await ctx.project.createDir(dir, name) }));
handle('fs:rename', async (ctx, from, to) => ({ ok: true, path: await ctx.project.rename(from, to) }));
handle('fs:delete', async (ctx, target) => {
  const res = await dialog.showMessageBox(ctx.win, {
    type: 'warning',
    title: '删除确认',
    message: `确定删除 ${path.basename(target)} 吗？`,
    detail: '此操作不可撤销。',
    buttons: ['删除', '取消'],
    defaultId: 1,
    cancelId: 1,
    noLink: true
  });
  if (res.response !== 0) return { ok: false, canceled: true };
  await ctx.project.remove(target);
  return { ok: true };
});
handle('fs:saveImage', async (ctx, dir, filename, base64) => ({ ok: true, ...(await ctx.project.saveImage(dir, filename, base64)) }));
handle('fs:readBinary', async (ctx, file) => {
  const buf = await fsp.readFile(file);
  return { ok: true, base64: buf.toString('base64'), size: buf.length };
});
handle('fs:moveInto', async (ctx, file, dir) => {
  const dest = await ctx.project.moveInto(file, dir);
  return { ok: true, path: dest };
});

// ------------------------------------------------------------------ clipboard
handle('clipboard:readImage', async (ctx) => {
  const img = await readClipboardImage(clipboard, nativeImage);
  if (!img) return { ok: false, empty: true };
  const size = img.getSize();
  return { ok: true, dataUrl: img.toDataURL(), size };
});
handle('clipboard:writeText', async (ctx, text) => { await clipboard.writeText(String(text ?? '')); return { ok: true }; });
handle('clipboard:readText', async () => ({ ok: true, text: await clipboard.readText() }));

// ---------------------------------------------------------------------- build
handle('build:run', async (ctx, opts = {}) => ctx.compiler.build(opts));
handle('build:stop', async (ctx) => { ctx.compiler.stop(); return { ok: true }; });
handle('build:clean', async (ctx, all = false) => ctx.compiler.clean(!!all));
handle('build:cleanPlan',async (ctx, all)=>ctx.compiler.cleanPlan(!!all));
handle('build:last', async (ctx) => ctx.compiler.lastResult || { ok: false });
handle('build:existing', async (ctx) => ctx.compiler.loadExisting());
handle('build:state', async (ctx) => ({ running: ctx.compiler.running }));
handle('build:trustShellEscape', async (ctx, root) => {
  const target = root || ctx.project.root;
  if (!target) return { ok: false, error: '尚未打开项目' };
  trustShellEscape(ctx.store, target);
  return { ok: true, root: target };
});

// --------------------------------------------------------------------- TeX env
handle('tex:info', async () => ({ ok: true, ...tex.info() }));
handle('tex:refresh', async (ctx) => {
  tex.detect();
  const v = await tex.version();
  if (v) { tex.cache.version = v; tex._writeCache(); }
  return { ok: true, ...tex.info() };
});
handle('tex:packages', async (ctx, query, limit) => ({ ok: true, ...(await tex.searchPackages(query || '', limit || 200)) }));
handle('tex:fonts', async (ctx, force) => ({ ok: true, fonts: await tex.fonts(!!force) }));
handle('tex:installPackage', async (ctx, name) => ({ ok: true, ...(await tex.installPackage(name)) }));
handle('tex:codeStatus', async (ctx, options) => ctx.codeTools.status(options));
handle('tex:prepareCode', async (ctx, options) => ctx.codeTools.prepare(options));
handle('tex:styFiles', async () => ({ ok: true, files: await tex.styFiles() }));

handle('tex:envDefs', async (ctx, payload = {}) => {
  const exe = tex.get('kpsewhich');
  const { run } = require('./lib/run');
  const root = ctx.project.root || '';
  const rootDir = ctx.project.rootFile ? path.dirname(ctx.project.rootFile) : root;
  const targets = [];
  if (payload.cls) {
    const clsName = String(payload.cls).trim();
    if (clsName) targets.push({ name: clsName, file: /\.(sty|cls)$/i.test(clsName) ? clsName : clsName + '.cls' });
  }
  for (const pkg of (payload.packages || [])) {
    const pkgName = String(pkg || '').trim();
    if (pkgName) targets.push({ name: pkgName, file: /\.(sty|cls)$/i.test(pkgName) ? pkgName : pkgName + '.sty' });
  }
  const defs = {};
  for (const { name, file } of targets.slice(0, 60)) {
    let found = '';
    for (const dir of [rootDir, root]) {
      if (!dir) continue;
      const local = path.join(dir, file);
      if (fs.existsSync(local)) { found = local; break; }
    }
    if (!found && exe) {
      try {
        const res = await run(exe, [file], { cwd: rootDir || root || undefined, env: tex.env, timeout: 15000 });
        found = (res.output || '').split(/\r?\n/).map((s) => s.trim()).find((s) => /\.(sty|cls)$/i.test(s)) || '';
      } catch {}
    }
    if (!found) continue;
    const decoded = await readTextFile(found).catch(() => null);
    const content = decoded?.text || '';
    if (!content) continue;
    const label = name.replace(/\.(sty|cls)$/i, '');
    for (const m of content.matchAll(/\\(?:newenvironment|NewDocumentEnvironment|DeclareDocumentEnvironment|newtheorem)\*?\{([^}]+)\}/g)) {
      const env = m[1].trim();
      if (env && !defs[env]) defs[env] = label;
    }
  }
  if (!exe && !Object.keys(defs).length) return { ok: false, defs: {}, error: '未检测到 kpsewhich' };
  return { ok: true, defs };
});
handle('tex:synctexForward', async (ctx, file, line, column) => ctx.compiler.synctexForward(file, line, column));
handle('tex:synctexInverse', async (ctx, page, x, y) => ctx.compiler.synctexInverse(page, x, y));
handle('tex:snippet', async (ctx, payload) => ctx.compiler.snippet(payload));
handle('tex:lint', async (ctx, file) => ctx.compiler.lint(file));
handle('tex:latexdiff', async (ctx, a, b, outName) => ctx.compiler.latexdiff(a, b, outName));
handle('tex:kpsewhich', async (ctx, name) => {
  if (!tex.get('kpsewhich')) return { ok: false, error: 'kpsewhich 不可用' };
  const { capture: cap } = require('./lib/run');
  const out = await cap(tex.get('kpsewhich'), [name], { env: tex.env, timeout: 20000 });
  return { ok: true, path: out.trim().split(/\r?\n/)[0] || '' };
});

// ------------------------------------------------------------- DOI / arXiv
handle('lookup:doi', async (ctx, rawId) => {
  const id = String(rawId || '').trim().replace(/^https?:\/\/(dx\.)?doi\.org\//i, '');
  if (!id) return { ok: false, error: '请输入 DOI 或 arXiv ID' };
  const escapeBib = (s) => String(s || '').replace(/[{}]/g, '').replace(/\s+/g, ' ').trim();
  const keyFor = (family, year, title) => {
    const word = String(title || '').split(/\s+/).find((w) => w.length > 3) || 'ref';
    return (String(family || 'ref').toLowerCase().replace(/[^a-z]/g, '') + (year || '') + word.toLowerCase().replace(/[^a-z]/g, '').slice(0, 4)) || 'ref';
  };
  try {
    if (/^\d{4}\.\d{4,5}(v\d+)?$/.test(id) || /arxiv\.org/i.test(rawId)) {
      const arxivId = id.replace(/^arxiv:/i, '').replace(/v\d+$/, '');
      const res = await fetch(`https://export.arxiv.org/api/query?id_list=${encodeURIComponent(arxivId)}`, { signal: AbortSignal.timeout(20000) });
      if (!res.ok) return { ok: false, error: `arXiv 请求失败（HTTP ${res.status}）` };
      const xml = await res.text();
      const entry = (xml.match(/<entry>([\s\S]*?)<\/entry>/) || [])[1] || '';
      if (!entry) return { ok: false, error: '未找到该 arXiv 条目' };
      const title = escapeBib((entry.match(/<title>([\s\S]*?)<\/title>/) || [])[1]);
      const authors = Array.from(entry.matchAll(/<name>([\s\S]*?)<\/name>/g)).map((m) => escapeBib(m[1]));
      const published = (entry.match(/<published>(\d{4})/) || [])[1] || '';
      const doi = (entry.match(/<arxiv:doi[^>]*>([\s\S]*?)<\/arxiv:doi>/) || [])[1] || '';
      const journal = escapeBib((entry.match(/<arxiv:journal_ref[^>]*>([\s\S]*?)<\/arxiv:journal_ref>/) || [])[1]);
      const key = keyFor(authors[0]?.split(/\s+/).pop(), published, title);
      const bibtex = `@article{${key},
  title         = {{${title}}},
  author        = {${authors.join(' and ')}},
  year          = {${published}},
  eprint        = {${arxivId}},
  archivePrefix = {arXiv},${journal ? `\n  journal       = {${journal}},` : ''}${doi ? `\n  doi           = {${doi}},` : ''}
  url           = {https://arxiv.org/abs/${arxivId}}
}`;
      return { ok: true, bibtex, source: 'arXiv' };
    }
    const res = await fetch(`https://api.crossref.org/works/${encodeURIComponent(id)}`, {
      headers: { 'User-Agent': 'TeXora/1.0 (mailto:texora@example.com)' },
      signal: AbortSignal.timeout(20000)
    });
    if (!res.ok) return { ok: false, error: `Crossref 请求失败（HTTP ${res.status}），请检查 DOI 是否正确` };
    const data = await res.json();
    const m = data.message || {};
    const title = escapeBib((m.title || [])[0]);
    const authors = (m.author || []).map((a) => (a.family ? `${a.family}${a.given ? ', ' + a.given : ''}` : a.name || '')).filter(Boolean);
    const year = m.issued?.['date-parts']?.[0]?.[0] || m.published?.['date-parts']?.[0]?.[0] || '';
    const journal = escapeBib((m['container-title'] || [])[0] || '');
    const typeMap = { 'journal-article': 'article', proceedings: 'inproceedings', 'proceedings-article': 'inproceedings', book: 'book', 'book-chapter': 'incollection', dissertation: 'phdthesis', report: 'techreport' };
    const type = typeMap[m.type] || 'article';
    const key = keyFor((m.author || [])[0]?.family, year, title);
    const lines = [`@${type}{${key},`, `  title        = {{${title}}},`, `  author       = {${authors.join(' and ')}},`, `  year         = {${year}},`];
    if (journal) lines.push(`  ${type === 'article' ? 'journal' : 'booktitle'}      = {${journal}},`);
    if (m.volume) lines.push(`  volume       = {${m.volume}},`);
    if (m.issue) lines.push(`  number       = {${m.issue}},`);
    if (m.page) lines.push(`  pages        = {${m.page}},`);
    if (m.publisher) lines.push(`  publisher    = {${escapeBib(m.publisher)}},`);
    lines.push(`  doi          = {${m.DOI || id}},`);
    lines.push(`  url          = {https://doi.org/${m.DOI || id}}`);
    lines.push('}');
    return { ok: true, bibtex: lines.join('\n'), source: 'Crossref' };
  } catch (err) {
    return { ok: false, error: `网络请求失败：${err.message}` };
  }
});

// -------------------------------------------------------------------- search
handle('search:project', async (ctx, options) => searchProject(ctx.project.root, options || {}));
handle('search:replace', async (ctx, options) => replaceProject(ctx.project.root, options || {}));

// ------------------------------------------------------------------- history
handle('history:list', async (ctx, file) => ({ ok: true, items: ctx.history.list(file) }));
handle('history:read', async (ctx, id) => ctx.history.read(id));
handle('history:restore', async (ctx, id) => ctx.history.restore(id));
handle('history:snapshot', async (ctx, file, content, reason) => {
  const id = ctx.history.snapshot(file, content, reason || 'manual');
  return { ok: !!id, id };
});

// ------------------------------------------------------------------------ AI
handle('ai:providers', async () => ({ ok: true, providers: ai.providers() }));
handle('ai:chat', async (ctx, payload) => ai.chat(payload));
handle('ai:cancel', async (ctx, id) => ai.cancel(id));
handle('ai:historyList', async (ctx, root) => ({ ok: true, records: aiHistory.list(root) }));
handle('ai:historySave', async (ctx, record) => aiHistory.save(record));
handle('ai:test', async (ctx, payload) => ai.test(payload));
handle('ai:skills', async () => ({ ok: true, skills: await ai.listSkills() }));
handle('ai:skillAdd', async (ctx, filePath) => ai.addSkill(filePath));
handle('ai:skillRemove', async (ctx, id) => ai.removeSkill(id));
handle('ai:skillToggle', async (ctx, id, enabled) => ai.toggleSkill(id, enabled));
handle('ai:skillRead', async (ctx, id) => ai.readSkill(id));
handle('ai:skillSave', async (ctx, id, content) => ai.saveSkillContent(id, content));

// ----------------------------------------------------------------------- git
handle('git:status', async (ctx) => ctx.git.status());
handle('git:log', async (ctx, limit) => ctx.git.log(limit));
handle('git:diff', async (ctx, file, staged) => ctx.git.diff(file, staged));
handle('git:stage', async (ctx, file) => ctx.git.stage(file));
handle('git:commit', async (ctx, message, all) => ctx.git.commit(message, all));
handle('git:pull', async (ctx) => ctx.git.pull());
handle('git:push', async (ctx) => ctx.git.push());
handle('git:branches', async (ctx) => ctx.git.branches());
handle('git:checkout', async (ctx, branch) => ctx.git.checkout(branch));
handle('git:init', async (ctx) => ctx.git.init());

// settings change → every window
store.on('change', () => {
  const language = store.get('general.language', 'zh-CN');
  const before = i18n.language;
  i18n.setLanguage(language);
  if (i18n.language !== before && app.isReady()) { try { setupMenu(); } catch (err) { console.warn('[i18n] menu', err.message); } }
  broadcastSettings();
});

// ------------------------------------------------------------------- capture
ipcMain.on('capture:done', () => {});
async function runCapture(ctx) {
  if (!capture.enabled) return;
  setTimeout(async () => {
    try {
      if (!capture.out) {
        app.quit();
        return;
      }
      const image = await ctx.win.webContents.capturePage();
      await fsp.mkdir(path.dirname(capture.out), { recursive: true });
      await fsp.writeFile(capture.out, image.toPNG());
      console.log('[capture] saved', capture.out, image.getSize());
    } catch (err) {
      console.error('[capture] failed', err);
    } finally {
      setTimeout(() => app.quit(), 150);
    }
  }, capture.delay);
}

ipcMain.on('app:renderer-ready', (event) => {
  const ctx = contextOf(event.senderFrame);
  if (!ctx) return;
  ctx.win._revealWindow?.();
  if (capture.enabled) runCapture(ctx);
});
