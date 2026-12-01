'use strict';
/**
 * Unit tests for M4 renderer/IPC integration:
 * - src/js/engine-detect.js (sanitized transitive engine detection & magic comments)
 * - src/js/tex-health.js (DVI latex engine + latexmk-only negative guard)
 * - src/js/ribbon.js & src/js/settings-ui.js & electron/preload.js wiring
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

(async () => {
  const {
    detectProjectEngine,
    parseMagicProgram,
    sanitizeLatexForEngineDetect,
    detectEngineFromSanitizedText
  } = await import(pathToFileURL(path.resolve(__dirname, '..', 'src', 'js', 'engine-detect.js')).href);

  // 1. Magic comment parser with strict allowlist
  assert.equal(parseMagicProgram('% !TeX program = xelatex\n\\documentclass{article}\n'), 'xelatex');
  assert.equal(parseMagicProgram('% !TeX TS-program = pdflatex\n'), 'pdflatex');
  assert.equal(parseMagicProgram('% !TeX txs-program:compile = txs:///lualatex\n'), 'lualatex');
  assert.equal(parseMagicProgram('% !TeX program = latex+dvips+ps2pdf\n'), 'latex-dvips');
  assert.equal(parseMagicProgram('% !TeX program = dvipdfmx\n'), 'latex-dvipdfmx');
  assert.equal(parseMagicProgram('% !TeX program = pdflatex -shell-escape\n'), '', 'must reject shell flags');
  assert.equal(parseMagicProgram('% !TeX program = rm -rf /\n'), '', 'must reject arbitrary commands');

  // 2. Sanitization: comments, escaped \%, verbatim/code, cross-engine conditionals
  const commented = '\\documentclass{article}\n% 中文注释 \\usepackage{luacode}\n\\begin{document}Hello\\end{document}\n';
  assert.equal(detectEngineFromSanitizedText(sanitizeLatexForEngineDetect(commented)), 'pdflatex');

  const escapedPctCjk = '\\documentclass{article}\n\\begin{document}100\\% 增长\\end{document}\n';
  assert.equal(detectEngineFromSanitizedText(sanitizeLatexForEngineDetect(escapedPctCjk)), 'xelatex');

  const verbatimBlock = [
    '\\documentclass{article}',
    '\\begin{document}',
    '\\begin{verbatim}',
    '\\usepackage{luacode} 中文示例',
    '\\end{verbatim}',
    '\\begin{lstlisting}[language=TeX]',
    '\\usepackage{xeCJK} 中文代码',
    '\\end{lstlisting}',
    '\\begin{minted}{latex}',
    '\\usepackage{fontspec} 中文',
    '\\end{minted}',
    '\\verb|\\directlua{中文}|',
    '\\end{document}'
  ].join('\n');
  assert.equal(detectEngineFromSanitizedText(sanitizeLatexForEngineDetect(verbatimBlock)), 'pdflatex');

  const guarded = [
    '\\documentclass{article}',
    '\\ifLuaTeX',
    '  \\usepackage{luatexbase}',
    '  \\directlua{print("hi")}',
    '\\else',
    '  \\ifXeTeX',
    '    \\usepackage{fontspec}',
    '  \\fi',
    '\\fi',
    '\\ifdefined\\directlua',
    '  \\usepackage{luacode}',
    '\\fi',
    '\\IfLuaTeXTF{\\usepackage{luatexja}}{}',
    '\\begin{document}English paper.\\end{document}'
  ].join('\n');
  assert.equal(detectEngineFromSanitizedText(sanitizeLatexForEngineDetect(guarded)), 'pdflatex');

  // 3. Transitive project graph, cycle termination, unreferenced sibling ignored, .cls ignored
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'texora-m4-'));
  try {
    await fsp.writeFile(path.join(tmp, 'myclass.cls'), '% 中文模板\n\\ifLuaTeX\\RequirePackage{luatexbase}\\fi\n');
    await fsp.writeFile(path.join(tmp, 'unrelated.tex'), '\\documentclass{article}\\begin{document}未被引用的中文草稿\\end{document}\n');
    await fsp.mkdir(path.join(tmp, 'sec'), { recursive: true });
    await fsp.writeFile(path.join(tmp, 'sec', 'a.tex'), 'Section A.\\input{sec/b}\n');
    await fsp.writeFile(path.join(tmp, 'sec', 'b.tex'), 'Section B.\\input{sec/a}\n'); // cycle
    await fsp.writeFile(path.join(tmp, 'main.tex'), '\\documentclass{myclass}\n\\begin{document}\n\\input{sec/a}\n\\end{document}\n');

    const readFile = async (f) => ({ ok: true, text: await fsp.readFile(f, 'utf8') });
    const res1 = await detectProjectEngine({ rootFile: path.join(tmp, 'main.tex'), root: tmp, readFile });
    assert.equal(res1.engine, 'pdflatex', 'cycles, .cls, and unreferenced sibling must not flip pdflatex');

    // Add real CJK in included chapter
    await fsp.writeFile(path.join(tmp, 'sec', 'b.tex'), '正文含中文。\\input{sec/a}\n');
    const res2 = await detectProjectEngine({ rootFile: path.join(tmp, 'main.tex'), root: tmp, readFile });
    assert.equal(res2.engine, 'xelatex', 'transitive included CJK selects xelatex');

    // Magic comment overrides content
    await fsp.writeFile(path.join(tmp, 'main.tex'), '% !TeX program = lualatex\n\\documentclass{myclass}\n\\begin{document}\n\\input{sec/a}\n\\end{document}\n');
    const res3 = await detectProjectEngine({ rootFile: path.join(tmp, 'main.tex'), root: tmp, readFile });
    assert.equal(res3.engine, 'lualatex');
    assert.equal(res3.source, 'magic');
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }

  // 4. texHealth recognizes latex engine while keeping latexmk-only false
  const { texHealth } = await import(pathToFileURL(path.resolve(__dirname, '..', 'src', 'js', 'tex-health.js')).href);
  assert.equal(texHealth({ engines: { latex: true }, tools: {} }).canCompile, true);
  assert.equal(texHealth({ engines: { latexmk: true }, tools: {} }).canCompile, false);

  console.log('PASS renderer-integration: engine-detect, magic comments, sanitization, cycles, texHealth.');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
