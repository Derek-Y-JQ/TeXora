// Use typed builder options on both PowerShell and Bash.
const { build, Platform, Arch } = require('electron-builder');
const mac = process.platform === 'darwin';
const arch = process.argv[2] || process.arch;
if (!['x64','arm64'].includes(arch)) throw Error('Unsupported architecture ' + arch);
const platform = mac ? Platform.MAC : Platform.WINDOWS;
const config = {forceCodeSigning:true};
if (mac) {
  if (!process.env.CSC_LINK) throw Error('Developer ID certificate required for a macOS release');
  config.mac = {hardenedRuntime:true, notarize:false};
  config.dmg = {sign:true};
  // Apple's timestamp server fails now and then. electron-builder retries when it signs the app, but not the DMG.
  const { retry } = require('builder-util');
  const { DmgTarget } = require('dmg-builder');
  const signDmg = DmgTarget.prototype.signDmg;
  DmgTarget.prototype.signDmg = function (file) {
    return retry(() => signDmg.call(this, file), {retries:4, interval:10000, backoff:10000});
  };
}
build({targets:platform.createTarget(mac ? 'dmg' : 'nsis', Arch[arch]), config, publish:'never'})
  .catch(error => { console.error(error); process.exitCode = 1; });
