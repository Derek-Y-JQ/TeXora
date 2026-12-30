'use strict';
/**
 * Persistent settings store (JSON in app userData).
 * Deep-merged against defaults, supports dotted-path get/set and change events.
 */
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { SYSTEM_PROMPT, BLOCK_ACTIONS, migratePrompts, migrateEditPrompts } = require('./ai-defaults');

const DEFAULT_SETTINGS = {
  version: 2,
  general: {
    language: 'zh-CN',
    autoCheckUpdates: true,
    lastUpdateCheck: 0,
    reopenLastProject: false,
    confirmExit: true,
    recentLimit: 12
  },
  appearance: {
    uiStyle: 'studio',
    endfieldColor: 'yellow',
    theme: 'light',
    accent: 'blue',
    codeTheme: 'auto',
    customCss: '',
    uiScale: 100,
    compact: false,
    reduceMotion: false,
    pdfInvertInDark: true,
    pdfZoom: 100,
    pdfFitWidth: true,
    pdfContinuous: true
  },
  editor: {
    blockMode: true,
    blockHover: true,
    blockDrag: true,
    lineNumbers: true,
    relativeLineNumbers: false,
    folding: true,
    indentSize: 2,
    tabSize: 2,
    insertSpaces: true,
    wordWrap: false,
    minimap: false,
    ligatures: true,
    fontSize: 14.5,
    lineHeight: 1.72,
    editorFont: 'Cascadia Code',
    autoCloseEnv: true,
    autoCloseEnd: true,
    autoCloseBrackets: true,
    autoCloseQuotes: true,
    envErrorHint: true,
    listItemAuto: true,
    inlineMathPreview: true,
    imagePreview: true,
    tikzPreview: true,
    tablePreview: true,
    refPreview: true,
    ignoreWarnings: false,
    autosave: true,
    autosaveDelay: 1500,
    spellcheck: false,
    chktex: false,
    formatter: {
      mergeParagraphLines: true,
      normalizeIndent: true,
      beautifyEnvironments: true,
      sectionBanners: true,
      preambleDivider: true,
      cjkPunct: false,
      displaystyle: false,
      collapseBlankLines: true
    }
  },
  build: {
    engine: 'xelatex',
    autoEngine: true,
    bibliography: 'auto',
    recipe: 'auto',
    shellEscape: 'ask',
    shellEscapeProjects: {},
    outputMode: 'auto',
    compileTarget: 'auto',
    miktexAutoInstall: 'always',
    livePreview: true,
    liveDelay: 900,
    buildOnSave: true,
    precompilePreamble: true,
    overleafCompileMode: 'local',
    autoDetectRoot: true,
    cacheDir: '.latex_cache',
    cleanOnExit: false,
    pdfInRoot: true,
    extraArgs: '',
    maxRuns: 5,
    timeout: 180,
    autoInstallMissing: 'ask',
    mirror: 'https://mirrors.tuna.tsinghua.edu.cn/CTAN/',
    forwardTrigger: 'line-dblclick',
    inverseTrigger: 'pdf-dblclick',
    highlightColor: '#8b5cf6'
  },
  tex: {
    distro: 'auto',
    binPath: '',
    texinputs: '',
    bibinputs: '',
    bstinputs: '',
    extraPath: '',
    fontMode: 'ctex',
    fonts: process.platform === 'darwin' ? { latin: 'Times', cjk: 'Songti SC', mono: 'Menlo', sans: 'PingFang SC' } : { latin: 'Times New Roman', cjk: 'Microsoft YaHei', mono: 'Consolas', sans: 'Microsoft YaHei' }
  },
  agent: {
    provider: '',
    models: {codex:'', claude:'', agy:''}
  },
  ai: {
    provider: 'deepseek',
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: '',
    model: 'deepseek-flash',
    temperature: 0.4,
    maxTokens: 10000,
    timeout: 90,
    systemPrompt: SYSTEM_PROMPT,
    contextScope: 'file-with-preamble',
    crossFile: true,
    includePreamble: true,
    blockActions: BLOCK_ACTIONS,
    skills: [],
    ocrModel: ''
  },
  files: {
    historyEnabled: true,
    historyMaxDays: 14,
    snapshotOnBuild: true,
    snapshotInterval: 8,
    imageDir: 'figures',
    defaultDocClass: 'ctexart',
    templatesDir: ''
  },
  keys: { preset: 'vscode', custom: {} },
  ui: {
    lastProject: '',
    recent: [],
    sidebarTab: 'files',
    sidebarWidth: 292,
    previewWidth: 468,
    ribbonExpanded: true,
    showPreview: true,
    showSidebar: true,
    problemsOpen: false
  },
  project: {
    rootFiles: {}
  }
};

function isObject(v) {
  return v && typeof v === 'object' && !Array.isArray(v);
}

function deepMerge(base, patch) {
  if (!isObject(patch)) return base === undefined ? patch : base;
  const out = Array.isArray(base) ? base.slice() : { ...(isObject(base) ? base : {}) };
  for (const [k, v] of Object.entries(patch)) {
    if (isObject(v) && isObject(out[k])) out[k] = deepMerge(out[k], v);
    else if (Array.isArray(v)) out[k] = v.slice();
    else if (v !== undefined) out[k] = v;
  }
  return out;
}

class Store extends EventEmitter {
  constructor(dir) {
    super();
    this.file = path.join(dir, 'settings.json');
    this.data = structuredClone(DEFAULT_SETTINGS);
    this._load();
  }

  _load() {
    const read = (file) => {
      const raw = fs.readFileSync(file, 'utf8');
      return deepMerge(structuredClone(DEFAULT_SETTINGS), JSON.parse(raw));
    };
    try {
      this.data = read(this.file);
    } catch {
      try {
        this.data = read(this.file + '.bak');
      } catch {
        this.data = structuredClone(DEFAULT_SETTINGS);
      }
    }
    if (this.data.agent?.provider === 'dsh') this.data.agent.provider = '';
    if (this.data.agent?.models) delete this.data.agent.models.dsh;
    const actions = this.data.ai?.blockActions;
    let migrated = false;
    if (!this.data.migrations?.prompts133) {
      migratePrompts(this.data.ai);
      this.data.migrations = { ...this.data.migrations, prompts133: true };
      migrated = true;
    }
    if (!this.data.migrations?.editOutputs134) {
      migrateEditPrompts(this.data.ai);
      this.data.migrations = { ...this.data.migrations, editOutputs134: true };
      migrated = true;
    }
    if (!this.data.migrations?.maxTokens10000) {
      if (this.data.ai?.maxTokens === 2048) this.data.ai.maxTokens = 10000;
      this.data.migrations = { ...this.data.migrations, maxTokens10000: true };
      migrated = true;
    }
    if (!this.data.migrations?.deepseekFlash131) {
      if (this.data.ai?.provider === 'deepseek' && this.data.ai.model === 'deepseek-chat' && /^https:\/\/api\.deepseek\.com\/?(?:v1\/?)?$/.test(this.data.ai.baseUrl || 'https://api.deepseek.com/v1')) this.data.ai.model = 'deepseek-flash';
      this.data.migrations = { ...this.data.migrations, deepseekFlash131: true };
      migrated = true;
    }
    // 2.0.2: start on the welcome page; reopening the last project is opt-in.
    if (!this.data.migrations?.welcomeOnLaunch202) {
      if (this.data.general) this.data.general.reopenLastProject = false;
      this.data.migrations = { ...this.data.migrations, welcomeOnLaunch202: true };
      migrated = true;
    }
    // 2.3.5: auto-detect bibliography tool (Biber vs BibTeX) by default;
    // migrate the legacy default ('biber') once while preserving explicit user choices.
    if (!this.data.migrations?.bibAuto235) {
      if (this.data.build?.bibliography === 'biber') this.data.build.bibliography = 'auto';
      this.data.migrations = { ...this.data.migrations, bibAuto235: true };
      migrated = true;
    }
    // 2.0.2: the Endfield accents are yellow / lime / ice / amber; the earlier cyan maps to ice.
    if (this.data.appearance?.endfieldColor === 'cyan') {
      this.data.appearance.endfieldColor = 'ice';
      migrated = true;
    }
    if (Array.isArray(actions)) {
      for (const a of actions) if (a.id === 'ask' && a.label === '提问') a.label = '解释';
    }
    // Persist migrations only after the OS credential service is ready.
  }

  /**
   * Never throws: a key that cannot be unlocked must not keep the app from starting.
   * `credentialIssue` tells the UI what happened:
   *   'locked'  - a stored key could not be decrypted; its ciphertext stays on disk until replaced.
   *   'session' - a readable key cannot be stored safely, so it only lasts for this run.
   */
  enableEncryption(storage) {
    this.secureStorage = storage;
    this.credentialIssue = '';
    const encrypted = this.data.ai?.apiKeyEncrypted;
    if (encrypted) {
      try {
        if (!storage.isEncryptionAvailable()) throw new Error('OS credential encryption is unavailable');
        this.data.ai.apiKey = storage.decryptString(Buffer.from(encrypted, 'base64'));
      } catch (err) {
        console.warn('[store] API key locked:', err.message);
        this.data.ai.apiKey = '';
        this.lockedKey = encrypted;
        this.credentialIssue = 'locked';
      }
    }
    const key = this.data.ai?.apiKey;
    if (key && !this._canEncrypt()) {
      this.sessionKey = key;
      // Ciphertext that is already on disk is kept, so the key is only session-bound without one.
      if (encrypted) this.lockedKey = encrypted;
      else this.credentialIssue = 'session';
    }
    try { this._save(); } catch (err) { console.warn('[store] save failed:', err.message); }
  }

  _canEncrypt() {
    return Boolean(this.secureStorage?.isEncryptionAvailable()) && this.secureStorage.getSelectedStorageBackend?.() !== 'basic_text';
  }

  _save() {
    // Plaintext exists only in memory. Both primary and backup contain ciphertext.
    const disk = structuredClone(this.data);
    const key = disk.ai?.apiKey || '';
    delete disk.ai.apiKey;
    if (this.lockedKey && (!key || key === this.sessionKey)) {
      disk.ai.apiKeyEncrypted = this.lockedKey;
    } else if (key && key !== this.sessionKey) {
      if (!this._canEncrypt()) {
        throw new Error('Cannot persist API key: OS credential encryption is unavailable');
      }
      disk.ai.apiKeyEncrypted = this.secureStorage.encryptString(key).toString('base64');
    } else {
      delete disk.ai.apiKeyEncrypted;
    }
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const text = JSON.stringify(disk, null, 2);
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, this.file);
    // Overwrite legacy plaintext backups after the encrypted primary is durable.
    fs.writeFileSync(this.file + '.bak', text, { encoding: 'utf8', mode: 0o600 });
  }

  all() {
    const result = structuredClone(this.data);
    delete result.ai.apiKeyEncrypted;
    return result;
  }

  get(key, fallback) {
    if (!key) return this.data;
    const parts = key.split('.');
    let cur = this.data;
    for (const p of parts) {
      if (cur == null) return fallback;
      cur = cur[p];
    }
    return cur === undefined ? fallback : cur;
  }

  set(patchOrKey, value) {
    const before = structuredClone(this.data);
    // Entering or clearing the key replaces one that could not be unlocked.
    if (patchOrKey === 'ai.apiKey' && this.lockedKey && value !== this.sessionKey) {
      const { lockedKey, credentialIssue } = this;
      this.lockedKey = '';
      this.credentialIssue = '';
      try { return this.set(patchOrKey, value); } catch (err) { Object.assign(this, { lockedKey, credentialIssue }); throw err; }
    }
    if (typeof patchOrKey === 'string') {
      const parts = patchOrKey.split('.');
      let cur = this.data;
      for (let i = 0; i < parts.length - 1; i++) {
        if (!isObject(cur[parts[i]])) cur[parts[i]] = {};
        cur = cur[parts[i]];
      }
      cur[parts[parts.length - 1]] = value;
      try { this._save(); } catch (err) { this.data = before; throw err; }
      this.emit('change', this.data, patchOrKey);
      return this.data;
    }
    this.data = deepMerge(this.data, patchOrKey);
    try { this._save(); } catch (err) { this.data = before; throw err; }
    this.emit('change', this.data, null);
    return this.data;
  }

  reset(section) {
    // Credentials and skill bindings are user assets: never drop them on reset.
    const keepAi = this.data.ai ? { apiKey: this.data.ai.apiKey, baseUrl: this.data.ai.baseUrl, provider: this.data.ai.provider, model: this.data.ai.model, skills: this.data.ai.skills } : null;
    const keepMigrations = this.data.migrations ? structuredClone(this.data.migrations) : null;
    if (!section) this.data = structuredClone(DEFAULT_SETTINGS);
    else this.data[section] = structuredClone(DEFAULT_SETTINGS[section]);
    if (keepAi && this.data.ai) Object.assign(this.data.ai, keepAi);
    if (keepMigrations) this.data.migrations = keepMigrations;
    this._save();
    this.emit('change', this.data, section || null);
    return this.data;
  }
}

module.exports = { Store, DEFAULT_SETTINGS, deepMerge };
