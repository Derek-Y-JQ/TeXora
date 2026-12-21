import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  parseFindQuery,
  computeFindMatches,
  computeSingleReplacement,
  computeReplaceAll
} from '../src/js/find-engine.js';

// 1. P0-1: Regex shorthand `/pattern/flags` and multi-line regex offsets
{
  const doc = '\\section{Intro}\nHello world\n\\section{Method}\nworldwide world';
  const info = parseFindQuery('/\\\\section\\{[^}]+\\}/');
  assert.equal(info.regex, true);

  const matches = computeFindMatches(doc, '/\\\\section\\{[^}]+\\}/');
  assert.equal(matches.length, 2);
  assert.equal(doc.slice(matches[0].startOffset, matches[0].endOffset), '\\section{Intro}');
  assert.equal(doc.slice(matches[1].startOffset, matches[1].endOffset), '\\section{Method}');

  // Multi-line regex match spans across newline cleanly
  const multi = computeFindMatches(doc, '/Intro\\}\\nHello/');
  assert.equal(multi.length, 1);
  assert.equal(doc.slice(multi[0].startOffset, multi[0].endOffset), 'Intro}\nHello');

  // Regex capture-group single replacement
  assert.equal(
    computeSingleReplacement('\\section{Intro}', '/\\\\section\\{([^}]+)\\}/', '\\subsection{$1}'),
    '\\subsection{Intro}'
  );

  // Invalid regex throws SyntaxError cleanly
  assert.throws(() => computeFindMatches(doc, '[unclosed', { regex: true }), SyntaxError);
}

// 2. Feature A: Regex toggle, Whole-Word toggle, Case-Sensitive toggle, In-Selection scope
{
  const doc = 'alpha Alpha alpha1 _alpha alpha\n\\section{foo} \\sections{foo}\nbeta alpha gamma';

  // Whole-word match excludes alpha1 and _alpha
  const ww = computeFindMatches(doc, 'alpha', { wholeWord: true, caseSensitive: false });
  assert.equal(ww.length, 4);
  assert.deepEqual(
    ww.map((m) => doc.slice(m.startOffset, m.endOffset)),
    ['alpha', 'Alpha', 'alpha', 'alpha']
  );

  // Case-sensitive + whole-word excludes Alpha
  const wwCase = computeFindMatches(doc, 'alpha', { wholeWord: true, caseSensitive: true });
  assert.equal(wwCase.length, 3);

  // LaTeX command whole-word does not match \sections
  const cmdMatches = computeFindMatches(doc, '\\section', { wholeWord: true });
  assert.equal(cmdMatches.length, 1);

  // Regex toggle without /.../ wrapper
  const reToggle = computeFindMatches(doc, 'alpha\\d+', { regex: true });
  assert.equal(reToggle.length, 1);
  assert.equal(doc.slice(reToggle[0].startOffset, reToggle[0].endOffset), 'alpha1');

  // Find & Replace-All scoped to selection range only
  const line3Start = doc.indexOf('beta');
  const line3End = doc.length;
  const scoped = computeFindMatches(doc, 'alpha', {
    wholeWord: true,
    selectionOffsetRange: { start: line3Start, end: line3End }
  });
  assert.equal(scoped.length, 1);
  assert.equal(scoped[0].startOffset, doc.indexOf('alpha', line3Start));

  const replaced = computeReplaceAll(doc, 'alpha', 'OMEGA', {
    wholeWord: true,
    caseSensitive: true,
    selectionOffsetRange: { start: line3Start, end: line3End }
  });
  assert.equal(replaced.count, 1);
  assert.ok(replaced.text.startsWith('alpha Alpha alpha1 _alpha alpha\n'));
  assert.ok(replaced.text.endsWith('beta OMEGA gamma'));
}

// 3. Structural regression checks for renderer fixes (modal sublayer, F8, rename remap, conflict banner)
{
  const root = path.resolve('.');
  const dialogsSrc = fs.readFileSync(path.join(root, 'src/js/dialogs.js'), 'utf8');
  assert.match(dialogsSrc, /modal-sublayer/, 'dialogs.js must render nested modals inside .modal-sublayer');
  assert.match(dialogsSrc, /if \(!previous\) return;/, 'closeModal must not clear #modalLayer when no dialog is active');

  const settingsSrc = fs.readFileSync(path.join(root, 'src/js/settings-ui.js'), 'utf8');
  assert.match(settingsSrc, /#modalLayer \.modal-sublayer/, 'settings-ui escHandler must yield to nested modal-sublayer');

  const sidebarSrc = fs.readFileSync(path.join(root, 'src/js/sidebar.js'), 'utf8');
  assert.match(sidebarSrc, /remapOpenDocPaths/, 'sidebar rename/move must remap all open document paths');

  const commandsSrc = fs.readFileSync(path.join(root, 'src/js/commands.js'), 'utf8');
  assert.match(commandsSrc, /\['f8',\s*'build\.nextProblem'\]/, 'F8 must bind to build.nextProblem');
  assert.match(commandsSrc, /\['shift\+f8',\s*'build\.prevProblem'\]/, 'Shift+F8 must bind to build.prevProblem');
  assert.match(commandsSrc, /#modalLayer\.open/, 'commands onKeyDown must guard against open modals');

  const mainSrc = fs.readFileSync(path.join(root, 'src/main.js'), 'utf8');
  assert.match(mainSrc, /externalConflictBar/, 'src/main.js must wire external conflict banner');
  assert.match(mainSrc, /if \(!mod \|\| e\.shiftKey \|\| e\.altKey\) return;/, 'Ctrl+Shift+F/H must not open in-file find bar');
}

console.log('PASS v2.3.7 frontend fixes: find-engine (regex/whole-word/selection), nested modal, F8, rename remap, external conflict banner.');
