'use strict';
/** Launches a packaged TeXora and checks that the editor and the PDF preview draw. */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { UNUSED_WINDOWS_LIBRARIES } = require('./packaging-hooks.cjs');

const app = path.resolve(process.argv[2]);
if (process.platform === 'win32') {
  const left = UNUSED_WINDOWS_LIBRARIES.filter((name) => fs.existsSync(path.join(path.dirname(app), name)));
  if (left.length) throw Error('Package still contains ' + left.join(', '));
}
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'texora-packaged-'));
const project = path.join(root, 'project');
fs.mkdirSync(project);
fs.writeFileSync(path.join(project, 'main.tex'), '\\documentclass{article}\n\\begin{document}Packaged\\end{document}\n');
const content = 'BT /F1 24 Tf 20 150 Td (Packaged) Tj ET 1 0 0 rg 0 0 200 100 re f';
const objects = [
  '<</Type/Catalog/Pages 2 0 R>>',
  '<</Type/Pages/Kids[3 0 R]/Count 1>>',
  '<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>',
  `<</Length ${content.length}>>\nstream\n${content}\nendstream`,
  '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>'
];
let pdf = '%PDF-1.4\n';
const offsets = objects.map((body, i) => {
  const at = pdf.length;
  pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
  return String(at).padStart(10, '0') + ' 00000 n \n';
});
const xref = pdf.length;
pdf += `xref\n0 6\n0000000000 65535 f \n${offsets.join('')}trailer\n<</Size 6/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF\n`;
fs.writeFileSync(path.join(project, 'sample.pdf'), pdf);

const result = spawnSync(process.execPath, ['scripts/cdp.mjs', '--script', 'tests/ui-packaged.mjs', '--wait', '650', '--', '--project=' + project], {
  env: { ...process.env, TEXORA_APP: app, TEXORA_USER_DATA: path.join(root, 'profile'), TEXORA_TEST_PDF: path.join(project, 'sample.pdf') },
  stdio: 'inherit',
  timeout: 90000
});
if (result.error) console.error(result.error);
process.exit(result.status ?? 1);
