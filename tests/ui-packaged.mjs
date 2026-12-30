import assert from 'node:assert/strict';

export default async function ({evalJs, sleep, shot}) {
  async function until(expression) {
    for (let attempt = 0; attempt < 150; attempt++) {
      if (await evalJs(expression)) return;
      await sleep(100);
    }
    throw Error('Timed out waiting for ' + expression);
  }
  await until("!!window.__texora && !!document.querySelector('.monaco-editor .view-line')?.textContent.trim()");
  await evalJs(`window.__texora.app.openPdf(${JSON.stringify(process.env.TEXORA_TEST_PDF)})`);
  await until("document.querySelector('.pdf-page canvas')?.width > 0");
  // The lower half of the sample page is solid red and the top is white.
  const pixel = (y) => evalJs(`(() => { const c = document.querySelector('.pdf-page canvas'); return [...c.getContext('2d').getImageData(c.width / 2, c.height * ${y}, 1, 1).data]; })()`);
  await until("(() => { const c = document.querySelector('.pdf-page canvas'); return c.getContext('2d').getImageData(c.width / 2, c.height * .75, 1, 1).data[3] === 255; })()");
  assert.deepEqual(await pixel(0.75), [255, 0, 0, 255]);
  assert.deepEqual(await pixel(0.02), [255, 255, 255, 255]);
  await shot('.capture/packaged.png');
}
