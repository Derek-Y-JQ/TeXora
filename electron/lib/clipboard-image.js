'use strict';
/** Read the clipboard image as a nativeImage, or null. Electron 44 replaced clipboard.readImage(). */
async function readClipboardImage(clipboard, nativeImage) {
  const items = await clipboard.read();
  for (const type of ['image/png', 'image/jpeg']) {
    const item = items.find((entry) => entry.types.includes(type));
    if (!item) continue;
    const blob = await item.getType(type);
    const image = nativeImage.createFromBuffer(Buffer.from(await blob.arrayBuffer()));
    if (!image.isEmpty()) return image;
  }
  return null;
}

module.exports = { readClipboardImage };
