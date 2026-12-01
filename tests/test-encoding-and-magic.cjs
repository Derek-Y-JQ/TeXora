'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');

const encoding = require('../electron/lib/encoding');
const magic = require('../electron/lib/magic-comments');
const { resolveOpenTarget } = require('../electron/lib/open-target');

async function testEncoding() {
  const {
    SUPPORTED_ENCODINGS,
    normalizeEncoding,
    isBinaryBuffer,
    detectEol,
    detectAndDecode,
    encodeText,
    readTextFile,
    readTextFileSync,
    writeTextFile
  } = encoding;

  // 1. SUPPORTED_ENCODINGS & normalizeEncoding
  assert.deepEqual([...SUPPORTED_ENCODINGS], [
    'utf-8', 'utf-16le', 'utf-16be', 'gb18030', 'big5',
    'shift_jis', 'euc-jp', 'euc-kr', 'windows-1252', 'iso-8859-1'
  ]);
  for (const canonical of SUPPORTED_ENCODINGS) {
    assert.equal(normalizeEncoding(canonical), canonical);
    assert.equal(normalizeEncoding(canonical.toUpperCase()), canonical);
  }
  assert.equal(normalizeEncoding('utf8'), 'utf-8');
  assert.equal(normalizeEncoding('"UTF-8"'), 'utf-8');
  assert.equal(normalizeEncoding('gbk'), 'gb18030');
  assert.equal(normalizeEncoding('GB2312'), 'gb18030');
  assert.equal(normalizeEncoding('cp936'), 'gb18030');
  assert.equal(normalizeEncoding('latin1'), 'windows-1252');
  assert.equal(normalizeEncoding('ansinew'), 'windows-1252');
  assert.equal(normalizeEncoding('cp1252'), 'windows-1252');
  assert.equal(normalizeEncoding('iso-8859-1'), 'iso-8859-1');
  assert.equal(normalizeEncoding('sjis'), 'shift_jis');
  assert.equal(normalizeEncoding('cp932'), 'shift_jis');
  assert.equal(normalizeEncoding('bg5'), 'big5');
  assert.equal(normalizeEncoding('cp950'), 'big5');
  assert.equal(normalizeEncoding('cp949'), 'euc-kr');
  assert.equal(normalizeEncoding('euc_jp'), 'euc-jp');
  assert.equal(normalizeEncoding('unknown-codec-999'), '');
  assert.equal(normalizeEncoding('__proto__'), '');
  assert.equal(normalizeEncoding(null), '');

  // 2. isBinaryBuffer: UTF-16 BOM & BOM-less UTF-16 MUST NOT be treated as binary
  assert.equal(isBinaryBuffer(Buffer.alloc(0)), false);
  assert.equal(isBinaryBuffer(Buffer.from('Hello UTF-8 中文', 'utf8')), false);
  assert.equal(isBinaryBuffer(encodeText('中文测试文档', 'gb18030').buffer), false);
  assert.equal(isBinaryBuffer(encodeText('\\documentclass{article}\nHello', 'utf-16le', { bom: true }).buffer), false);
  assert.equal(isBinaryBuffer(encodeText('\\documentclass{article}\nHello', 'utf-16be', { bom: true }).buffer), false);
  assert.equal(isBinaryBuffer(encodeText('\\documentclass{article}\nHello world', 'utf-16le', { bom: false }).buffer), false);
  assert.equal(isBinaryBuffer(encodeText('\\documentclass{article}\nHello world', 'utf-16be', { bom: false }).buffer), false);
  assert.equal(isBinaryBuffer(Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D])), true);
  assert.equal(isBinaryBuffer(Buffer.from([0xFF, 0xFE, 0x00, 0x00, 0x41, 0x00, 0x00, 0x00])), true); // UTF-32LE treated as binary

  // 3. detectAndDecode: empty, UTF-8 with/without BOM, UTF-16LE/BE with/without BOM
  assert.deepEqual(detectAndDecode(Buffer.alloc(0)), { text: '', encoding: 'utf-8', bom: false, eol: 'LF' });
  const utf8NoBom = detectAndDecode(Buffer.from('Hello\n世界', 'utf8'));
  assert.deepEqual(utf8NoBom, { text: 'Hello\n世界', encoding: 'utf-8', bom: false, eol: 'LF' });

  const utf8BomBuf = encodeText('Hello\r\n世界\r\n', 'utf-8', { bom: true }).buffer;
  assert.deepEqual(utf8BomBuf.subarray(0, 3), Buffer.from([0xEF, 0xBB, 0xBF]));
  const utf8Bom = detectAndDecode(utf8BomBuf);
  assert.equal(utf8Bom.text, 'Hello\r\n世界\r\n');
  assert.equal(utf8Bom.encoding, 'utf-8');
  assert.equal(utf8Bom.bom, true);
  assert.equal(utf8Bom.eol, 'CRLF');

  for (const utf16Enc of ['utf-16le', 'utf-16be']) {
    const withBom = encodeText('\\documentclass{article}\n你好世界', utf16Enc, { bom: true }).buffer;
    const decBom = detectAndDecode(withBom);
    assert.equal(decBom.encoding, utf16Enc);
    assert.equal(decBom.bom, true);
    assert.equal(decBom.text, '\\documentclass{article}\n你好世界');

    const withoutBom = encodeText('\\documentclass{article}\n\\begin{document}\nHello\n\\end{document}', utf16Enc, { bom: false }).buffer;
    const decNoBom = detectAndDecode(withoutBom);
    assert.equal(decNoBom.encoding, utf16Enc);
    assert.equal(decNoBom.bom, false);
    assert.equal(decNoBom.text, '\\documentclass{article}\n\\begin{document}\nHello\n\\end{document}');
  }

  // 4. ASCII header hints (including trailing inline % comments)
  assert.equal(detectAndDecode(Buffer.from('\\documentclass{article}\nHello', 'ascii')).encoding, 'utf-8');
  assert.equal(detectAndDecode(Buffer.from('% !TeX encoding = GBK\n\\documentclass{article}\n', 'ascii')).encoding, 'gb18030');
  assert.equal(detectAndDecode(Buffer.from('% !TeX encoding = gbk % legacy file\n\\documentclass{article}\n', 'ascii')).encoding, 'gb18030');
  assert.equal(detectAndDecode(Buffer.from('\\documentclass{article}\n\\usepackage[latin1]{inputenc}\n', 'ascii')).encoding, 'windows-1252');
  assert.equal(detectAndDecode(Buffer.from('% \\usepackage[latin1]{inputenc}\n\\documentclass{article}\n', 'ascii')).encoding, 'utf-8');
  assert.equal(detectAndDecode(Buffer.from('\\begin{CJK*}{GBK}{song}\nHello\n\\end{CJK*}\n', 'ascii')).encoding, 'gb18030');

  // 5. Real legacy encodings (with & without hints)
  const gbkText = '\\documentclass{ctexart}\n\\begin{document}\n这是一篇使用GBK编码的中文论文测试，包含标点符号与公式。\n\\end{document}\n';
  const gbkBuf = encodeText(gbkText, 'gb18030').buffer;
  const decGbk = detectAndDecode(gbkBuf, { defaultLocale: 'zh-CN' });
  assert.equal(decGbk.encoding, 'gb18030');
  assert.equal(decGbk.text, gbkText);

  // Simplified Chinese GBK prose (including Pinyin A-M heavy, mixed ASCII+Chinese, and short headings)
  const gbkProseCases = [
    '\\section{结论}\n本节对方法进行了对比，并给出了多个案例的改进方案。\n',
    '本文对方法进行了对比分析。',
    '在LaTeX中使用XeLaTeX编译中文文档，参考Algorithm 1和Table 2。',
    '\\section{中文}\nA类B型，LaTeX中文排版，C语言程序设计。',
    'CPU或GPU',
    'Ubuntu版、Debian版、Fedora版',
    'Windows版\nPython库\nGitHub库\n',
    '\\section{TeXora版}\n',
    '用python写代码',
    '用python实现',
    '在latex中使用',
    '读PDF',
    '中文测试',
    '第一章 引言',
    '附录A',
    '杭州西湖风景名胜区',
    '\\section{杭州西湖风景名胜区}\n',
    '碳排放权交易市场',
    '\\section{碳排放权交易市场}\n',
    '厦门鼓浪屿钢琴馆',
    '拉萨布达拉宫广场'
  ];
  for (const zhSample of gbkProseCases) {
    const buf = encodeText(zhSample, 'gb18030').buffer;
    for (const opts of [{}, { defaultLocale: 'zh-CN' }]) {
      const dec = detectAndDecode(buf, opts);
      assert.equal(dec.encoding, 'gb18030', `GBK prose misdetected (${JSON.stringify(opts)}): ${zhSample}`);
      assert.equal(dec.text, zhSample);
    }
  }

  // Conflicting wrong header hint (% !TeX encoding = UTF-8 on actual GBK bytes) must fall back cleanly
  const wrongHintGbk = encodeText('% !TeX encoding = UTF-8\n这是一篇实际使用GBK保存的文档内容测试。\n', 'gb18030').buffer;
  const decWrongHint = detectAndDecode(wrongHintGbk, { defaultLocale: 'zh-CN' });
  assert.equal(decWrongHint.encoding, 'gb18030');
  assert.equal(decWrongHint.text.includes('实际使用GBK保存的文档'), true);
  assert.equal(decWrongHint.text.includes('\uFFFD'), false);

  // Quoted header hint with trailing non-comment token must NOT be accepted as gbk
  assert.equal(detectAndDecode(Buffer.from('% !TeX encoding = "gbk" -evil\n\\documentclass{article}\n', 'ascii')).encoding, 'utf-8');
  assert.equal(detectAndDecode(Buffer.from('% !TeX encoding = "gbk" % valid comment\n\\documentclass{article}\n', 'ascii')).encoding, 'gb18030');

  const big5Cases = [
    '\\documentclass{article}\n繁體中文測試內容，臺灣地區常用字體與標點符號。\n',
    '\\section{緒論}\n本研究探討繁體中文編碼偵測與處理機制。\n',
    '\\documentclass{article}\n\\title{計算機組織與結構}\n\\begin{document}\n離散數學與圖論\n\\end{document}\n',
    '離散數學與圖論',
    '這是中文，Python與LaTeX測試。',
    '許功蓋',
    '資料庫系統',
    '分散式資料庫與交易一致性演算法',
    '許功蓋測試與繁體中文檔案讀取'
  ];
  for (const big5Text of big5Cases) {
    const big5Buf = encodeText(big5Text, 'big5').buffer;
    for (const opts of [{}, { defaultLocale: 'zh-TW' }, { defaultLocale: 'en-US' }]) {
      const decBig5 = detectAndDecode(big5Buf, opts);
      assert.equal(decBig5.encoding, 'big5', `Big5 prose misdetected (${JSON.stringify(opts)}): ${big5Text}`);
      assert.equal(decBig5.text, big5Text);
    }
  }
  const big5ShortTitle = '緒論';
  const decBig5Title = detectAndDecode(encodeText(big5ShortTitle, 'big5').buffer, { defaultLocale: 'zh-TW' });
  assert.equal(decBig5Title.encoding, 'big5');
  assert.equal(decBig5Title.text, big5ShortTitle);

  const sjisText = '\\documentclass{jsarticle}\n日本語のテスト文書です。ひらがなとカタカナと漢字。\n';
  const sjisBuf = encodeText(sjisText, 'shift_jis').buffer;
  for (const opts of [{}, { defaultLocale: 'ja-JP' }]) {
    const decSjis = detectAndDecode(sjisBuf, opts);
    assert.equal(decSjis.encoding, 'shift_jis');
    assert.equal(decSjis.text, sjisText);
  }

  const eucJpText = '\\documentclass{jsarticle}\n日本語のテスト文書です。ひらがなとカタカナと漢字。\n';
  const eucJpBuf = encodeText(eucJpText, 'euc-jp').buffer;
  for (const opts of [{}, { defaultLocale: 'ja-JP' }]) {
    const decEucJp = detectAndDecode(eucJpBuf, opts);
    assert.equal(decEucJp.encoding, 'euc-jp');
    assert.equal(decEucJp.text, eucJpText);
  }

  const allSixLocales = [{}, { defaultLocale: 'zh-CN' }, { defaultLocale: 'zh-TW' }, { defaultLocale: 'en-US' }, { defaultLocale: 'ko-KR' }, { defaultLocale: 'ja-JP' }];
  const eucKrCases = [
    '\\documentclass{oblivoir}\n한국어 문서 테스트입니다. 한글 인코딩 감지 확인.\n',
    '\\section{서론}\n이 논문에서는 한국어 문서를 테스트합니다.\n',
    '안녕하세요 한국어 테스트입니다.',
    '대한민국 서울특별시',
    'Python은 좋은 언어입니다.',
    'Java은 좋은 언어입니다.',
    'C++은 빠른 언어입니다.',
    '오늘 날씨는 맑은 편입니다.',
    '\\documentclass{article}\n\\begin{document}\nPython은 좋은 언어입니다.\n\\end{document}\n',
    'LaTeX는 문서 작성 도구입니다.'
  ];
  for (const koSample of eucKrCases) {
    const koBuf = encodeText(koSample, 'euc-kr').buffer;
    for (const opts of allSixLocales) {
      const decKo = detectAndDecode(koBuf, opts);
      assert.equal(decKo.encoding, 'euc-kr', `EUC-KR prose misdetected (${JSON.stringify(opts)}): ${koSample}`);
      assert.equal(decKo.text, koSample);
    }
  }
  // Unspaced 11-char Korean compound under ko-KR locale
  const koCompound = '서울대학교컴퓨터공학부';
  const decKoCompound = detectAndDecode(encodeText(koCompound, 'euc-kr').buffer, { defaultLocale: 'ko-KR' });
  assert.equal(decKoCompound.encoding, 'euc-kr');
  assert.equal(decKoCompound.text, koCompound);

  // Windows-1252 Western European regression matrix across zh-CN, zh-TW, en-US, and no locale
  const win1252Cases = [
    '\\documentclass{article}\ncafé résumé naïve über €100 “quoted”\n',
    [
      '\\documentclass{article}',
      '\\title{Übung zur Größenordnung}',
      '\\author{Hans Müller}',
      '\\begin{document}',
      '\\section{Einleitung}',
      'In dieser Arbeit untersuchen wir größere Straßen und Maßnahmen.',
      '\\section{Schlussfolgerung}',
      'Die Ergebnisse zeigen eine deutliche Verbesserung der Lösung.',
      '\\end{document}',
      ''
    ].join('\n'),
    'straße, größer, Übung, Maßnahme, Öl',
    'Straße und Größe',
    '\\section{Maßnahmen}\nDie Straße ist größer.\n',
    '\\title{Übung zur Größenordnung}\n\\author{Müller}\n',
    '\\section{Introdução}\nSolução ótima para equações diferenciais.\n',
    'INTRODUÇÃO E SOLUÇÃO DE EQUAÇÕES',
    '\\section{Résumé}\nL’œuvre française café naïve « bonjour » à ç ê ô ù.\n',
    '\\section{Introducción}\n¿Cómo estás? ¡Hola! España, año, niño, ecuación, solución.\n',
    '“Quoted” — €100 © 2025'
  ];
  for (const winText of win1252Cases) {
    const winBuf = encodeText(winText, 'windows-1252').buffer;
    for (const opts of [{}, { defaultLocale: 'en-US' }, { defaultLocale: 'zh-CN' }, { defaultLocale: 'zh-TW' }]) {
      const decWin = detectAndDecode(winBuf, opts);
      assert.equal(decWin.encoding, 'windows-1252', `Windows-1252 misdetected (${JSON.stringify(opts)}): ${winText.slice(0, 60)}`);
      assert.equal(decWin.text, winText);
    }
  }

  // European ALL-CAPS headings & Spanish/French lead/trail punctuation across all 6 locales
  const euroAllLocalesCases = [
    'FUNÇÕES E AÇÕES',
    'SOLUÇÕES E EQUAÇÕES',
    'OPÇÕES E CONDIÇÕES',
    '\\section{AÇÕES E FUNÇÕES}\n',
    'ÁREA DE ESTUDO',
    'ÁLGEBRA LINEAR',
    'ÄNDERUNG DER DATEN',
    'SÃO PAULO',
    'AÇÃO E REAÇÃO',
    'DOCUMENT CRÉÉ',
    '¿Éxito o fracaso? ¡Ánimo!',
    '¿Éxito o fracaso?',
    '¡Ánimo!',
    '¿ÉXITO O FRACASO? ¡ÁNIMO!',
    '«Été»',
    '\\documentclass{article}\n\\begin{document}\n¡Hola mundo! ¡Gracias por su visita!\n\\end{document}\n',
    '¡Hola mundo!',
    '¡HOLA MUNDO!',
    '¡Gracias!',
    '¡Felicidades!',
    '¡Cuidado con el perro!',
    '¡Bienvenidos!',
    '¡Excelente!',
    '¡A trabajar!'
  ];
  for (const euroText of euroAllLocalesCases) {
    const euroBuf = encodeText(euroText, 'windows-1252').buffer;
    for (const opts of allSixLocales) {
      const decEuro = detectAndDecode(euroBuf, opts);
      assert.equal(decEuro.encoding, 'windows-1252', `European Win-1252 misdetected (${JSON.stringify(opts)}): ${euroText}`);
      assert.equal(decEuro.text, euroText);
    }
  }

  // ReDoS linear-time guard: long ASCII letter runs (65KB & 260KB) + legacy bytes must complete quickly (< 200ms)
  for (const size of [65000, 260000]) {
    for (const ch of ['A', 'a']) {
      const advBuf = Buffer.concat([Buffer.from(ch.repeat(size)), Buffer.from([0xB0, 0xA1, 0x61])]);
      const t0 = performance.now();
      detectAndDecode(advBuf, { defaultLocale: 'zh-CN' });
      const elapsed = performance.now() - t0;
      assert.ok(elapsed < 200, `ReDoS guard failed for ${ch}*${size}: took ${elapsed.toFixed(1)}ms`);
    }
  }
  const win50kText = '% ' + 'x'.repeat(50000) + '\n\\section{Maßnahmen zur Größenordnung}\nHans Müller untersucht größere Straßen und die Lösung der Übung.\n';
  const win50kBuf = encodeText(win50kText, 'windows-1252').buffer;
  const tWin50k = performance.now();
  const decWin50k = detectAndDecode(win50kBuf, { defaultLocale: 'zh-CN' });
  const elapsedWin50k = performance.now() - tWin50k;
  assert.ok(elapsedWin50k < 200, `ReDoS guard failed for 50KB Windows-1252: took ${elapsedWin50k.toFixed(1)}ms`);
  assert.equal(decWin50k.encoding, 'windows-1252');
  assert.equal(decWin50k.text, win50kText);

  // Explicit hintEncoding forces decode
  const forcedLatin1 = detectAndDecode(Buffer.from([0x61, 0x80, 0xE9]), { hintEncoding: 'iso-8859-1' });
  assert.equal(forcedLatin1.encoding, 'iso-8859-1');
  assert.equal(forcedLatin1.text, 'a\u0080é');

  // 6. EOL detection
  assert.equal(detectEol('a\r\nb\r\nc'), 'CRLF');
  assert.equal(detectEol('a\nb\nc'), 'LF');
  assert.equal(detectEol('a\r\nb\nc\r\nd'), 'CRLF');
  assert.equal(detectEol('a\nb\nc\r\nd'), 'LF');
  assert.equal(detectEol('single line without newline'), 'LF');

  // 7. encodeText lossless round-trip for all 10 supported encodings + unencodable surrogate pairs
  const roundTripCases = [
    ['utf-8', 'Hello 中文 日本語 한국어 café € 😀', true],
    ['utf-16le', 'Hello 中文 café € 😀', true],
    ['utf-16be', 'Hello 中文 café € 😀', true],
    ['gb18030', '中文测试标点符号，价格€100！', false],
    ['big5', '繁體中文測試內容！', false],
    ['shift_jis', '日本語テストｶﾀｶﾅ漢字', false],
    ['euc-jp', '日本語テスト漢字ｶﾀｶﾅ', false],
    ['euc-kr', '한국어 테스트 문서', false],
    ['windows-1252', 'café résumé über €100 “quotes” — dash', false],
    ['iso-8859-1', 'café résumé über £50 ©', false]
  ];
  for (const [enc, sample, bom] of roundTripCases) {
    const res = encodeText(sample, enc, { bom });
    assert.equal(res.encoding, enc);
    assert.equal(res.unencodableCount, 0, `expected 0 unencodable for ${enc}`);
    const dec = detectAndDecode(res.buffer, { hintEncoding: bom ? undefined : enc });
    assert.equal(dec.text, sample, `round-trip mismatch for ${enc}`);
    assert.equal(dec.bom, bom, `bom mismatch for ${enc}`);
  }

  // 7b. GB18030 4-byte BMP & astral round-trip (©, ™, ½, ¦, 😀, 𠀀, 𠮷)
  for (const ch of ['©', '™', '½', '¦', '😀', '𠀀', '𠮷']) {
    const enc4 = encodeText(ch, 'gb18030');
    assert.equal(enc4.unencodableCount, 0, `GB18030 must encode 4-byte char ${ch}`);
    assert.equal(enc4.buffer.length, 4, `GB18030 char ${ch} must encode to 4 bytes`);
    const dec4 = detectAndDecode(enc4.buffer, { hintEncoding: 'gb18030' });
    assert.equal(dec4.text, ch, `GB18030 4-byte round-trip failed for ${ch}`);
  }
  const mixedGb18030 = '% !TeX encoding = gb18030\n中文测试：© ™ ½ ¦ 😀 𠀀 𠮷\n';
  const encMixed = encodeText(mixedGb18030, 'gb18030');
  assert.equal(encMixed.unencodableCount, 0);
  const decMixed = detectAndDecode(encMixed.buffer);
  assert.equal(decMixed.encoding, 'gb18030');
  assert.equal(decMixed.text, mixedGb18030);

  for (const legacyEnc of ['big5', 'shift_jis', 'windows-1252', 'iso-8859-1']) {
    const res = encodeText('Hi 😀!', legacyEnc);
    assert.equal(res.unencodableCount, 1, `emoji surrogate pair must count as 1 in ${legacyEnc}`);
    assert.equal(res.buffer.toString('latin1'), 'Hi ?!');
  }

  // 8. readTextFile / readTextFileSync / writeTextFile + mid-char maxBytes truncation safeguards
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'texora-enc-test-'));
  try {
    const utf8File = path.join(tmpDir, 'utf8.tex');
    // Put a 3-byte UTF-8 char ('中' = E4 B8 AD) right across byte boundary 16
    const utf8Str = '123456789012345中后面的文字';
    await writeTextFile(utf8File, utf8Str, { encoding: 'utf-8' });
    const cutAsync = await readTextFile(utf8File, { maxBytes: 16 });
    const cutSync = readTextFileSync(utf8File, { maxBytes: 16 });
    assert.equal(cutAsync.encoding, 'utf-8');
    assert.equal(cutSync.encoding, 'utf-8');
    assert.equal(cutAsync.text, '123456789012345');
    assert.equal(cutSync.text, '123456789012345');

    // Small UTF-8 maxBytes (2, 4, 5) splitting 2-byte and 3-byte chars
    const smallUtf8File = path.join(tmpDir, 'small-utf8.tex');
    await writeTextFile(smallUtf8File, 'aé中文', { encoding: 'utf-8' });
    for (const [mb, expected] of [[2, 'a'], [4, 'aé'], [5, 'aé']]) {
      const rA = await readTextFile(smallUtf8File, { maxBytes: mb });
      const rS = readTextFileSync(smallUtf8File, { maxBytes: mb });
      assert.equal(rA.encoding, 'utf-8', `small UTF-8 async maxBytes=${mb}`);
      assert.equal(rS.encoding, 'utf-8', `small UTF-8 sync maxBytes=${mb}`);
      assert.equal(rA.text, expected, `small UTF-8 async text maxBytes=${mb}`);
      assert.equal(rS.text, expected, `small UTF-8 sync text maxBytes=${mb}`);
      assert.equal(rA.text.includes('\uFFFD'), false);
    }

    const gbkFile = path.join(tmpDir, 'gbk.tex');
    const gbkStr = '123456789012345中文测试内容后面还有很多汉字';
    const wr = await writeTextFile(gbkFile, gbkStr, { encoding: 'gbk' });
    assert.equal(wr.encoding, 'gb18030');
    assert.equal(wr.unencodableCount, 0);
    // Cut mid-GBK character at byte 16 ('中' is bytes 15..16)
    const cutGbk = await readTextFile(gbkFile, { maxBytes: 16, defaultLocale: 'zh-CN' });
    assert.equal(cutGbk.text, '123456789012345');
    const fullGbk = await readTextFile(gbkFile, { defaultLocale: 'zh-CN' });
    assert.equal(fullGbk.encoding, 'gb18030');
    assert.equal(fullGbk.text, gbkStr);

    // >64B pure GBK CJK run: both complete even cut (100) and odd cut (101) must stay gb18030
    const pureGbkFile = path.join(tmpDir, 'pure-gbk.tex');
    await writeTextFile(pureGbkFile, '中文'.repeat(60), { encoding: 'gb18030' });
    const gbkEven = await readTextFile(pureGbkFile, { maxBytes: 100, defaultLocale: 'zh-CN' });
    assert.equal(gbkEven.encoding, 'gb18030');
    assert.equal(gbkEven.text, '中文'.repeat(25));
    assert.equal(gbkEven.text.includes('\uFFFD'), false);
    const gbkOdd = await readTextFile(pureGbkFile, { maxBytes: 101, defaultLocale: 'zh-CN' });
    assert.equal(gbkOdd.encoding, 'gb18030');
    assert.equal(gbkOdd.text, '中文'.repeat(25));
    assert.equal(gbkOdd.text.includes('\uFFFD'), false);

    // GB18030 4-byte sequence split at byte 1, 2 (0x30..0x39), and 3
    const gb4File = path.join(tmpDir, 'gb4-split.tex');
    const gb4Prefix = '% !TeX encoding = gb18030\nABC';
    await writeTextFile(gb4File, gb4Prefix + '😀后面中文内容\n', { encoding: 'gb18030' });
    const prefixLen = Buffer.byteLength(gb4Prefix, 'ascii');
    for (const splitLen of [1, 2, 3]) {
      const cut4 = await readTextFile(gb4File, { maxBytes: prefixLen + splitLen });
      assert.equal(cut4.encoding, 'gb18030', `GB18030 4-byte split at byte ${splitLen}`);
      assert.equal(cut4.text, gb4Prefix);
      assert.equal(cut4.text.includes('\uFFFD'), false);
    }

    // Large >262KB GB18030 file where byte 65536 splits a 4-byte GB18030 sequence at byte 2
    const pad64k = '中文'.repeat(16383) + 'AB'; // 65532 + 2 = 65534 bytes
    const bigGb4Buf = encodeText(pad64k + '😀' + '中文测试段落\n'.repeat(20000), 'gb18030').buffer;
    assert.ok(bigGb4Buf.length > 262144);
    const bigDec = detectAndDecode(bigGb4Buf, { defaultLocale: 'zh-CN' });
    assert.equal(bigDec.encoding, 'gb18030');
    assert.equal(bigDec.text.includes('😀'), true);
    assert.equal(bigDec.text.includes('\uFFFD'), false);

    // Pure-CJK >262KB GB18030 file with zero ASCII bytes where byte 65536 splits a 4-byte char
    const pureBigGb4Buf = encodeText('中文'.repeat(16383) + '中' + '😀' + '中文'.repeat(60000), 'gb18030').buffer;
    assert.ok(pureBigGb4Buf.length > 262144);
    const pureBigDec = detectAndDecode(pureBigGb4Buf, { defaultLocale: 'zh-CN' });
    assert.equal(pureBigDec.encoding, 'gb18030');
    assert.equal(pureBigDec.text.includes('😀'), true);
    assert.equal(pureBigDec.text.includes('\uFFFD'), false);

    // >256KB files with 71KB pure-ASCII header + >200KB non-ASCII body across all 5 legacy encodings (zh-CN & en-US)
    const ascii71kHeader = ('% ' + 'x'.repeat(68) + '\n').repeat(1000); // 71,000B pure ASCII
    const largeLateCases = [
      ['windows-1252', '\\section{Maßnahmen zur Größenordnung}\nHans Müller untersucht größere Straßen und die Lösung.\n'.repeat(2200)],
      ['gb18030', '\\section{中文正文}\n这是一段标准的简体中文学术论文正文内容，包含标点符号和数学公式。\n'.repeat(2800)],
      ['shift_jis', '\\section{はじめに}\n日本語のテスト文書です。カタカナと漢字が混在しています。\n'.repeat(3000)],
      ['euc-kr', '\\section{서론}\n이 논문에서는 한국어 문서를 테스트합니다. 한글 인코딩 감지 확인.\n'.repeat(3000)],
      ['big5', '\\section{緒論}\n本研究探討繁體中文編碼偵測與處理機制，包含常用字體與標點符號。\n'.repeat(3000)]
    ];
    for (const [legacyEnc, bodyText] of largeLateCases) {
      const fullText = ascii71kHeader + bodyText;
      const fullBuf = encodeText(fullText, legacyEnc).buffer;
      assert.ok(fullBuf.length > 262144, `large late-body fixture for ${legacyEnc} must exceed 256KB`);
      for (const locale of ['zh-CN', 'en-US']) {
        const t0 = performance.now();
        const decLate = detectAndDecode(fullBuf, { defaultLocale: locale });
        const elapsed = performance.now() - t0;
        assert.ok(elapsed < 200, `large late-body ${legacyEnc} (${locale}) exceeded 200ms: ${elapsed.toFixed(1)}ms`);
        assert.equal(decLate.encoding, legacyEnc, `large late-body misdetected (${locale}): ${legacyEnc}`);
        assert.equal(decLate.text, fullText, `large late-body corrupted (${locale}): ${legacyEnc}`);
      }
    }

    // BOM-less UTF-16LE / UTF-16BE at odd maxBytes
    for (const u16 of ['utf-16le', 'utf-16be']) {
      const u16NoBomFile = path.join(tmpDir, `bomless-${u16}.tex`);
      await writeTextFile(u16NoBomFile, '\\documentclass{article}\nHello world\n', { encoding: u16, bom: false });
      const oddRes = await readTextFile(u16NoBomFile, { maxBytes: 15 });
      assert.equal(oddRes.encoding, u16, `BOM-less ${u16} odd maxBytes`);
      assert.equal(oddRes.text, '\\docume');
      assert.equal(oddRes.text.includes('\0'), false);
      assert.equal(oddRes.text.includes('\uFFFD'), false);
    }

    // UTF-16LE / UTF-16BE surrogate pair split at even maxBytes (BOM + 'ABCD' + high surrogate = 12 bytes)
    for (const u16 of ['utf-16le', 'utf-16be']) {
      const u16SurFile = path.join(tmpDir, `surrogate-${u16}.tex`);
      await writeTextFile(u16SurFile, 'ABCD😀EFGH\n', { encoding: u16, bom: true });
      const surRes = await readTextFile(u16SurFile, { maxBytes: 12 });
      assert.equal(surRes.encoding, u16);
      assert.equal(surRes.bom, true);
      assert.equal(surRes.text, 'ABCD');
      assert.equal(surRes.text.includes('\uFFFD'), false);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function testMagicCommentsAndOpenTarget() {
  const {
    ALLOWED_PROGRAMS,
    ALLOWED_BIB_PROGRAMS,
    parseMagicComments,
    resolveMagicRoot,
    resolveMagicRootChain
  } = magic;

  assert.equal(ALLOWED_PROGRAMS.includes('xelatex'), true);
  assert.equal(ALLOWED_PROGRAMS.includes('latex-dvipdfmx'), true);
  assert.equal(ALLOWED_PROGRAMS.includes('latex-dvips'), true);
  assert.equal(ALLOWED_BIB_PROGRAMS.includes('biber'), true);
  assert.equal(ALLOWED_BIB_PROGRAMS.includes('bibtex8'), true);

  // 1. Standard TeXstudio / TeXShop / TeXworks magic comments
  const parsed = parseMagicComments([
    '\uFEFF% !TeX root = "../main doc.tex"',
    '% !TeX TS-program = txs:///XeLaTeX.exe',
    '% !BIB TS-program = BibTeX8.exe',
    '% !TeX encoding = GBK',
    '% !TeX spellcheck = en_US',
    '\\documentclass{article}',
    '% !TeX program = lualatex'
  ].join('\n'));
  assert.equal(parsed.root, '../main doc.tex');
  assert.equal(parsed.program, 'xelatex');
  assert.equal(parsed.bibProgram, 'bibtex8');
  assert.equal(parsed.encoding, 'gb18030');
  assert.equal(parsed.spellcheck, 'en_US');

  // 2. Program aliases & bibliography aliases
  const programAliasCases = [
    ['% !TeX program = pdftex', 'pdflatex'],
    ['% !TeX program = pdflatex-dev', 'pdflatex'],
    ['% !TeX program = xetex', 'xelatex'],
    ['% !TeX program = luatex', 'lualatex'],
    ['% !TeX txs-program:compile = txs:///latex+dvips+ps2pdf', 'latex-dvips'],
    ['% !TeX program = dvipdfmx', 'latex-dvipdfmx'],
    ['% !TeX program = latex+dvipdfmx', 'latex-dvipdfmx'],
    ['% !TeX program = platex', 'platex'],
    ['% !TeX program = uplatex-dev', 'uplatex'],
    ['% !TeX program = latexmk', 'latexmk']
  ];
  for (const [line, expected] of programAliasCases) {
    assert.equal(parseMagicComments(line).program, expected, `alias failed for: ${line}`);
  }

  const bibAliasCases = [
    ['% !BIB program = biber', 'biber'],
    ['% !TeX bib = bibtex', 'bibtex'],
    ['% !TeX txs-program:bibliography = txs:///upbibtex.exe', 'upbibtex'],
    ['% !BIB TS-program = pbibtex', 'pbibtex'],
    ['% !BIB program = none', 'none']
  ];
  for (const [line, expected] of bibAliasCases) {
    assert.equal(parseMagicComments(line).bibProgram, expected, `bib alias failed for: ${line}`);
  }

  // 3. Header boundary & maxLines
  const afterContent = '\\documentclass{article}\n% !TeX program = lualatex\n% !TeX root = main.tex\n';
  const parsedAfter = parseMagicComments(afterContent);
  assert.equal(parsedAfter.program, '');
  assert.equal(parsedAfter.root, '');

  const beyondMaxLines = Array.from({ length: 42 }, () => '% comment').join('\n') + '\n% !TeX program = xelatex\n';
  assert.equal(parseMagicComments(beyondMaxLines).program, '');
  assert.equal(parseMagicComments(beyondMaxLines, { maxLines: 50 }).program, 'xelatex');

  // 3b. Trailing inline % comments & null-prototype result.raw hardening
  const withComments = parseMagicComments([
    '% !TeX program = xelatex % use xelatex for CJK',
    '% !BIB program = biber % biblatex',
    '% !TeX encoding = gbk % legacy',
    '% !TeX root = "../main doc.tex" % root comment',
    '% !TeX spellcheck = en_US % English',
    '% !TeX constructor = hacked',
    '% !TeX __proto__ = hacked',
    '% !TeX prototype = hacked'
  ].join('\n'));
  assert.equal(withComments.program, 'xelatex');
  assert.equal(withComments.bibProgram, 'biber');
  assert.equal(withComments.encoding, 'gb18030');
  assert.equal(withComments.root, '../main doc.tex');
  assert.equal(withComments.spellcheck, 'en_US');
  assert.equal(Object.getPrototypeOf(withComments.raw), null);
  assert.equal('constructor' in withComments.raw, false);
  assert.equal('__proto__' in withComments.raw, false);
  assert.equal('prototype' in withComments.raw, false);

  // 4. Security rejections: arbitrary binaries, flags, shell-escape, quoted-flag bypass, prototype pollution
  const maliciousLines = [
    '% !TeX program = pdflatex -shell-escape',
    '% !TeX program = pdflatex -shell-escape % sneaky comment',
    '% !TeX program = "pdflatex" -shell-escape',
    '% !TeX program = "pdflatex" -shell-escape % sneaky comment',
    '% !TeX program = xelatex --shell-escape',
    '% !TeX program = /bin/sh',
    '% !TeX program = xelatex && whoami',
    '% !TeX program = __proto__',
    '% !TeX program = constructor',
    '% !BIB program = biber --evil',
    '% !BIB program = "biber" --shell-escape',
    '% !BIB program = /usr/bin/rm -rf /',
    '% !BIB program = toString'
  ];
  for (const line of maliciousLines) {
    const p = parseMagicComments(line);
    assert.equal(p.program, '', `must reject program: ${line}`);
    assert.equal(p.bibProgram, '', `must reject bibProgram: ${line}`);
  }
  // Quoted root with trailing non-comment token must NOT silently truncate to "foo"
  const quotedTrailingRoot = parseMagicComments('% !TeX root = "foo" bar.tex\n');
  assert.notEqual(quotedTrailingRoot.root, 'foo');
  assert.equal(quotedTrailingRoot.root, '"foo" bar.tex');
  // Quoted values with % inside quotes and trailing % comment still work
  const quotedWithPercent = parseMagicComments([
    '% !TeX root = "file with % sign.tex" % trailing comment',
    '% !TeX program = "xelatex" % use xelatex'
  ].join('\n'));
  assert.equal(quotedWithPercent.root, 'file with % sign.tex');
  assert.equal(quotedWithPercent.program, 'xelatex');

  // 5. resolveMagicRoot & resolveMagicRootChain (both sync and async, cycles, depth cap)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'texora-magic-test-'));
  try {
    const chaptersDir = path.join(tmpDir, 'chapters');
    const secDir = path.join(chaptersDir, 'sec');
    fs.mkdirSync(secDir, { recursive: true });

    const mainTex = path.join(tmpDir, 'main.tex');
    const ch1Tex = path.join(chaptersDir, 'ch1.tex');
    const sec1Tex = path.join(secDir, 'sec1.tex');
    const selfTex = path.join(tmpDir, 'self.tex');
    const cycA = path.join(tmpDir, 'cycA.tex');
    const cycB = path.join(tmpDir, 'cycB.tex');
    const plainTex = path.join(tmpDir, 'plain.tex');
    const missingRefTex = path.join(tmpDir, 'missing.tex');

    // Write main.tex in GBK to test cross-encoding chain resolution too!
    await encoding.writeTextFile(mainTex, '\\documentclass{ctexart}\n\\begin{document}\n中文主文档\n\\end{document}\n', { encoding: 'gbk' });
    await encoding.writeTextFile(ch1Tex, '% !TeX root = "../main"\n第一章内容\n', { encoding: 'gbk' });
    fs.writeFileSync(sec1Tex, '% !TeX TS-root = ../ch1.tex\nSection 1\n', 'utf8');
    fs.writeFileSync(selfTex, '% !TeX root = self.tex\n\\documentclass{article}\n', 'utf8');
    fs.writeFileSync(cycA, '% !TeX root = cycB.tex\nA\n', 'utf8');
    fs.writeFileSync(cycB, '% !TeX root = cycA.tex\nB\n', 'utf8');
    fs.writeFileSync(plainTex, '\\documentclass{article}\n', 'utf8');
    fs.writeFileSync(missingRefTex, '% !TeX root = nonexistent.tex\n', 'utf8');

    // resolveMagicRoot exact & extensionless fallback
    assert.equal(resolveMagicRoot(ch1Tex, '"../main"'), mainTex);
    assert.equal(resolveMagicRoot(ch1Tex, '../main.tex'), mainTex);
    assert.equal(resolveMagicRoot(ch1Tex, '../does-not-exist.tex'), '');

    // Sync chain
    assert.equal(resolveMagicRootChain(ch1Tex), mainTex);
    assert.equal(resolveMagicRootChain(sec1Tex), mainTex);
    assert.equal(resolveMagicRootChain(selfTex), selfTex);
    assert.equal(resolveMagicRootChain(cycA), cycB);
    assert.equal(resolveMagicRootChain(plainTex), '');
    assert.equal(resolveMagicRootChain(missingRefTex), '');
    // maxDepth = 1 stops at ch1Tex instead of mainTex
    assert.equal(resolveMagicRootChain(sec1Tex, undefined, 1), ch1Tex);

    // Async chain
    const asyncReader = async (f) => (await encoding.readTextFile(f, { maxBytes: 8192 })).text;
    assert.equal(await resolveMagicRootChain(ch1Tex, asyncReader), mainTex);
    assert.equal(await resolveMagicRootChain(sec1Tex, asyncReader), mainTex);
    assert.equal(await resolveMagicRootChain(selfTex, asyncReader), selfTex);
    assert.equal(await resolveMagicRootChain(cycA, asyncReader), cycB);
    assert.equal(await resolveMagicRootChain(plainTex, asyncReader), '');
    assert.equal(await resolveMagicRootChain(sec1Tex, asyncReader, 1), ch1Tex);

    // open-target.js with GBK + chained magic root + commented \documentclass
    const resSec = await resolveOpenTarget(sec1Tex);
    assert.equal(resSec.kind, 'source');
    assert.equal(resSec.rootFile, mainTex);
    assert.equal(resSec.root, tmpDir);

    const commentedDoc = path.join(chaptersDir, 'commented.tex');
    fs.writeFileSync(commentedDoc, '% \\documentclass{article}\nJust a fragment\n', 'utf8');
    const resCommented = await resolveOpenTarget(commentedDoc);
    assert.equal(resCommented.rootFile, mainTex);
    assert.equal(resCommented.root, tmpDir);

    // 6. GBK >16KB chapter with % !TeX root = ../中文主文档.tex crossing maxBytes: 16384 mid-character ('啊' = B0 A1)
    const zhMainTex = path.join(tmpDir, '中文主文档.tex');
    const zhChTex = path.join(chaptersDir, 'zh_ch_long.tex');
    await encoding.writeTextFile(zhMainTex, '\\documentclass{ctexart}\n\\begin{document}\n主文档\n\\end{document}\n', { encoding: 'gbk' });
    const header = '% !TeX root = ../中文主文档.tex\n\\section{第一章}\n';
    const prose = '这是一篇使用中文撰写的长段落测试内容，用于验证截断边界处理。'.repeat(270);
    const baseLen = encoding.encodeText(header + prose, 'gbk').buffer.length;
    const padAscii = baseLen < 16283 ? 'A'.repeat(16283 - baseLen) : '';
    // Ensure byte index 16383 (the 16384th byte) is 0xB0, the lead byte of '啊' (0xB0 0xA1), inside >100B CJK run
    const prefixForOdd = header + prose + padAscii;
    const prefixBytes = encoding.encodeText(prefixForOdd, 'gbk').buffer.length;
    const alignAscii = prefixBytes % 2 === 0 ? 'X' : '';
    const gbkLongBody = prefixForOdd + alignAscii + '啊'.repeat(200) + '\n';
    await encoding.writeTextFile(zhChTex, gbkLongBody, { encoding: 'gbk' });
    const rawZhCh = fs.readFileSync(zhChTex);
    assert.equal(rawZhCh[16383], 0xB0, 'byte 16383 must be lead byte 0xB0 of GBK char 啊');
    const head16k = await encoding.readTextFile(zhChTex, { maxBytes: 16384 });
    assert.equal(head16k.encoding, 'gb18030');
    assert.equal(head16k.text.startsWith('% !TeX root = ../中文主文档.tex'), true);
    assert.equal(head16k.text.includes('\uFFFD'), false);
    assert.equal(resolveMagicRootChain(zhChTex), zhMainTex);
    const zhTarget = await resolveOpenTarget(zhChTex);
    assert.equal(zhTarget.rootFile, zhMainTex);
    assert.equal(zhTarget.root, tmpDir);

    // 7. Symlink cycle detection in resolveMagicRootChain (directory symlink & file symlink)
    const symDir = path.join(tmpDir, 'sym_cycle');
    fs.mkdirSync(symDir, { recursive: true });
    const loopLink = path.join(symDir, 'loop');
    fs.symlinkSync(symDir, loopLink, 'dir');
    const loopA = path.join(symDir, 'a.tex');
    fs.writeFileSync(loopA, '% !TeX root = loop/a.tex\n\\documentclass{article}\n', 'utf8');
    const symChainRes = resolveMagicRootChain(loopA, undefined, 5);
    assert.equal(symChainRes, loopA, 'directory symlink cycle must stop immediately without expanding loop/');
    assert.equal(symChainRes.includes(`${path.sep}loop${path.sep}`), false);

    const fileSym = path.join(symDir, 'alias.tex');
    fs.symlinkSync(loopA, fileSym);
    const loopB = path.join(symDir, 'b.tex');
    fs.writeFileSync(loopB, '% !TeX root = alias.tex\n', 'utf8');
    const symChainB = resolveMagicRootChain(loopB, undefined, 5);
    assert.equal(symChainB, fileSym);

    // 8. Security: reject non-TeX files (/etc/passwd), sibling escape, excessive ancestor traversal, and malicious subfiles
    const siblingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'texora-sibling-outside-'));
    const secProj = fs.mkdtempSync(path.join(os.tmpdir(), 'texora-evil-proj-'));
    const outsideTex = path.join(siblingDir, 'outside.tex');
    try {
      fs.writeFileSync(outsideTex, '\\documentclass{article}\n\\begin{document}outside\\end{document}\n', 'utf8');

      // Non-TeX file rejected directly by resolveMagicRoot
      assert.equal(resolveMagicRoot(path.join(secProj, 'a.tex'), '/etc/passwd'), '');

      const evilPasswd = path.join(secProj, 'evil_passwd.tex');
      fs.writeFileSync(evilPasswd, '% !TeX root = /etc/passwd\n\\documentclass{article}\n', 'utf8');
      const rPasswd = await resolveOpenTarget(evilPasswd);
      assert.equal(rPasswd.root, secProj);
      assert.equal(rPasswd.rootFile, evilPasswd);

      const evilSubPasswd = path.join(secProj, 'evil_sub_passwd.tex');
      fs.writeFileSync(evilSubPasswd, '\\documentclass[/etc/passwd]{subfiles}\n\\begin{document}hi\\end{document}\n', 'utf8');
      const rSubPasswd = await resolveOpenTarget(evilSubPasswd);
      assert.equal(rSubPasswd.root, secProj);
      assert.notEqual(rSubPasswd.rootFile, '/etc/passwd');

      const relOutside = path.relative(secProj, outsideTex);
      const evilOutside = path.join(secProj, 'evil_outside.tex');
      fs.writeFileSync(evilOutside, `% !TeX root = ${relOutside}\n\\documentclass{article}\n`, 'utf8');
      const rOutside = await resolveOpenTarget(evilOutside);
      assert.equal(rOutside.root, secProj);
      assert.equal(rOutside.rootFile, evilOutside);

      const evilSubOutside = path.join(secProj, 'evil_sub_outside.tex');
      fs.writeFileSync(evilSubOutside, `\\documentclass[${relOutside}]{subfiles}\n\\begin{document}hi\\end{document}\n`, 'utf8');
      const rSubOutside = await resolveOpenTarget(evilSubOutside);
      assert.equal(rSubOutside.root, secProj);
      assert.notEqual(rSubOutside.rootFile, outsideTex);

      // Excessive depth (>6 ancestors up) also rejected
      const deepSub = path.join(tmpDir, 'd1', 'd2', 'd3', 'd4', 'd5', 'd6', 'd7');
      fs.mkdirSync(deepSub, { recursive: true });
      const deepChild = path.join(deepSub, 'deep.tex');
      fs.writeFileSync(deepChild, '% !TeX root = ../../../../../../../main.tex\n\\documentclass{article}\n', 'utf8');
      const rDeep = await resolveOpenTarget(deepChild);
      assert.equal(rDeep.root, deepSub);
      assert.equal(rDeep.rootFile, deepChild);

      // GBK >16KB chapter with % !TeX root = ../中文主文档.tex + ASCII pad + 200x'啊' and 2 parent .tex files
      const gbk2Proj = path.join(secProj, 'gbk_2parents');
      const gbk2ChDir = path.join(gbk2Proj, 'chapters');
      fs.mkdirSync(gbk2ChDir, { recursive: true });
      const gbk2Main = path.join(gbk2Proj, '中文主文档.tex');
      const gbk2Other = path.join(gbk2Proj, 'other.tex');
      const gbk2Ch = path.join(gbk2ChDir, 'ch1.tex');
      await encoding.writeTextFile(gbk2Main, '\\documentclass{ctexart}\n\\begin{document}主文档\\end{document}\n', { encoding: 'gbk' });
      fs.writeFileSync(gbk2Other, '\\documentclass{article}\n\\begin{document}Other\\end{document}\n', 'utf8');
      const gbk2Text = '% !TeX root = ../中文主文档.tex\n' + 'x'.repeat(16254) + '啊'.repeat(200) + '\n';
      await encoding.writeTextFile(gbk2Ch, gbk2Text, { encoding: 'gbk' });
      const gbk2HeadNone = await encoding.readTextFile(gbk2Ch, { maxBytes: 16384 });
      const gbk2HeadZh = await encoding.readTextFile(gbk2Ch, { maxBytes: 16384, defaultLocale: 'zh-CN' });
      assert.equal(gbk2HeadNone.encoding, 'gb18030');
      assert.equal(gbk2HeadZh.encoding, 'gb18030');
      assert.equal(gbk2HeadNone.text.startsWith('% !TeX root = ../中文主文档.tex'), true);
      const gbk2Target = await resolveOpenTarget(gbk2Ch);
      assert.equal(gbk2Target.rootFile, gbk2Main);
      assert.equal(gbk2Target.root, gbk2Proj);

      // Security: .tex symlink pointing to non-TeX files (/etc/passwd, secret.key, ancestor .netrc) rejected
      const symNonTexProj = path.join(secProj, 'sym_nontex');
      const symNonTexSub = path.join(symNonTexProj, 'a', 'b');
      fs.mkdirSync(symNonTexSub, { recursive: true });
      const secretKey = path.join(symNonTexProj, 'secret.key');
      const fakeNetrc = path.join(symNonTexProj, '.netrc');
      fs.writeFileSync(secretKey, 'SECRET_KEY=123\n', 'utf8');
      fs.writeFileSync(fakeNetrc, 'machine example login root password secret\n', 'utf8');
      const passwdLink = path.join(symNonTexSub, 'passwd.tex');
      const secretKeyLink = path.join(symNonTexProj, 'evil_key.tex');
      const netrcLink = path.join(symNonTexSub, 'link.tex');
      fs.symlinkSync('/etc/passwd', passwdLink);
      fs.symlinkSync(secretKey, secretKeyLink);
      fs.symlinkSync(fakeNetrc, netrcLink);
      const docNonTex = path.join(symNonTexSub, 'doc.tex');
      fs.writeFileSync(docNonTex, '% !TeX root = link.tex\n\\documentclass{article}\n', 'utf8');
      assert.equal(resolveMagicRoot(docNonTex, 'passwd.tex'), '');
      assert.equal(resolveMagicRoot(docNonTex, 'link.tex'), '');
      assert.equal(resolveMagicRoot(docNonTex, '../../evil_key.tex'), '');
      const rNetrc = await resolveOpenTarget(docNonTex);
      assert.equal(rNetrc.root, symNonTexSub);
      assert.equal(rNetrc.rootFile, docNonTex);

      const docKey = path.join(symNonTexSub, 'doc_key.tex');
      fs.writeFileSync(docKey, '% !TeX root = ../../evil_key.tex\n\\documentclass{article}\n', 'utf8');
      const rKey = await resolveOpenTarget(docKey);
      assert.equal(rKey.root, symNonTexSub);
      assert.equal(rKey.rootFile, docKey);

      // Containment: sibling symlink sub/a/link.tex -> ../../main.tex opened from sub/b/ch1.tex must NOT return root=sub/a
      const sibProj = path.join(secProj, 'sym_sibling');
      const sibA = path.join(sibProj, 'sub', 'a');
      const sibB = path.join(sibProj, 'sub', 'b');
      fs.mkdirSync(sibA, { recursive: true });
      fs.mkdirSync(sibB, { recursive: true });
      const sibMain = path.join(sibProj, 'main.tex');
      fs.writeFileSync(sibMain, '\\documentclass{article}\n\\begin{document}Main\\end{document}\n', 'utf8');
      fs.symlinkSync(sibMain, path.join(sibA, 'link.tex'));
      const sibCh1 = path.join(sibB, 'ch1.tex');
      fs.writeFileSync(sibCh1, '% !TeX root = ../a/link.tex\nChapter 1\n', 'utf8');
      const rSib = await resolveOpenTarget(sibCh1);
      const relFromRoot = path.relative(rSib.root, rSib.file);
      assert.equal(!relFromRoot.startsWith('..') && !path.isAbsolute(relFromRoot), true, `root must contain file, got root=${rSib.root} file=${rSib.file}`);
      assert.notEqual(rSib.root, sibA);
    } finally {
      fs.rmSync(siblingDir, { recursive: true, force: true });
      fs.rmSync(secProj, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

(async () => {
  await testEncoding();
  await testMagicCommentsAndOpenTarget();
  console.log('test-encoding-and-magic: PASS');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
