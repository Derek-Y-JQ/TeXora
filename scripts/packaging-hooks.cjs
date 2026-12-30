'use strict';
/** electron-builder hooks that shrink the installers. Wired up in package.json "build". */
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

// Dawn (WebGPU) loads these at run time for HLSL compilation and falls back to FXC without them.
// TeXora does not use WebGPU, and ANGLE uses d3dcompiler_47.dll, which has to stay.
const UNUSED_WINDOWS_LIBRARIES = ['dxcompiler.dll', 'dxil.dll'];

async function afterPack(context) {
  if (context.electronPlatformName !== 'win32') return;
  for (const name of UNUSED_WINDOWS_LIBRARIES) {
    fs.rmSync(path.join(context.appOutDir, name), { force: true });
  }
}

/** Recompresses the DMG as LZMA (ULMO, macOS 10.15+), which the electron-builder schema does not accept.
 *  Conversion drops the image's signature, so a signed build signs the converted image again. */
async function artifactBuildCompleted(event, run = execFileSync) {
  if (!event.file.endsWith('.dmg')) return;
  const converted = event.file.replace(/\.dmg$/, '.lzma.dmg');
  fs.rmSync(converted, { force: true });
  run('hdiutil', ['convert', event.file, '-format', 'ULMO', '-o', converted, '-quiet'], { stdio: 'inherit' });
  fs.renameSync(converted, event.file);
  if (event.target.options.sign === true) await event.target.signDmg(event.file);
}

module.exports = { afterPack, artifactBuildCompleted, UNUSED_WINDOWS_LIBRARIES };
