'use strict';
/**
 * Zero-dependency text encoding detection, decoding, and lossless re-encoding.
 * Supports UTF-8 (with/without BOM), UTF-16LE/BE (with/without BOM),
 * GB18030/GBK/GB2312, Big5, Shift-JIS, EUC-JP, EUC-KR, Windows-1252, ISO-8859-1.
 */
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');

const SUPPORTED_ENCODINGS = Object.freeze([
  'utf-8',
  'utf-16le',
  'utf-16be',
  'gb18030',
  'big5',
  'shift_jis',
  'euc-jp',
  'euc-kr',
  'windows-1252',
  'iso-8859-1'
]);

const ENCODING_ALIASES = Object.freeze({
  // UTF-8
  'utf-8': 'utf-8',
  'utf8': 'utf-8',
  'utf-8-unicode': 'utf-8',
  'utf8x': 'utf-8',
  'unicode': 'utf-8',
  'csutf8': 'utf-8',
  // UTF-16LE
  'utf-16le': 'utf-16le',
  'utf16le': 'utf-16le',
  'utf-16': 'utf-16le',
  'utf16': 'utf-16le',
  'ucs-2': 'utf-16le',
  'ucs2': 'utf-16le',
  'ucs-2le': 'utf-16le',
  // UTF-16BE
  'utf-16be': 'utf-16be',
  'utf16be': 'utf-16be',
  'ucs-2be': 'utf-16be',
  // GB18030 / GBK / GB2312
  'gb18030': 'gb18030',
  'gb-18030': 'gb18030',
  'gbk': 'gb18030',
  'gb2312': 'gb18030',
  'gb': 'gb18030',
  'gb-2312': 'gb18030',
  'gb-2312-80': 'gb18030',
  'cp936': 'gb18030',
  'ms936': 'gb18030',
  'windows-936': 'gb18030',
  'x-gbk': 'gb18030',
  'euc-cn': 'gb18030',
  'cn-gb': 'gb18030',
  // Big5
  'big5': 'big5',
  'big-5': 'big5',
  'bg5': 'big5',
  'cp950': 'big5',
  'ms950': 'big5',
  'windows-950': 'big5',
  'big5-hkscs': 'big5',
  'csbig5': 'big5',
  // Shift-JIS
  'shift-jis': 'shift_jis',
  'shiftjis': 'shift_jis',
  'sjis': 'shift_jis',
  's-jis': 'shift_jis',
  'cp932': 'shift_jis',
  'ms932': 'shift_jis',
  'windows-31j': 'shift_jis',
  'x-sjis': 'shift_jis',
  // EUC-JP
  'euc-jp': 'euc-jp',
  'eucjp': 'euc-jp',
  'ujis': 'euc-jp',
  'x-euc-jp': 'euc-jp',
  // EUC-KR
  'euc-kr': 'euc-kr',
  'euckr': 'euc-kr',
  'cp949': 'euc-kr',
  'ms949': 'euc-kr',
  'uhc': 'euc-kr',
  'ks-c-5601-1987': 'euc-kr',
  'korean': 'euc-kr',
  // Windows-1252 / Latin-1 aliases
  'windows-1252': 'windows-1252',
  'windows1252': 'windows-1252',
  'cp1252': 'windows-1252',
  'win1252': 'windows-1252',
  'ansinew': 'windows-1252',
  'latin1': 'windows-1252',
  'latin-1': 'windows-1252',
  'l1': 'windows-1252',
  // ISO-8859-1 (exact 1:1 0x00..0xFF)
  'iso-8859-1': 'iso-8859-1',
  'iso8859-1': 'iso-8859-1',
  'iso88591': 'iso-8859-1'
});

const LEGACY_CANDIDATES = ['gb18030', 'big5', 'shift_jis', 'euc-jp', 'euc-kr', 'windows-1252'];
const MULTIBYTE_LEGACY = new Set(['gb18030', 'big5', 'shift_jis', 'euc-jp', 'euc-kr']);
const REVERSE_MAPS = new Map();
let GB18030_BMP4_MAP = null;

// Standard high-frequency Korean Hangul syllables, Simplified Chinese Hanzi, and CJK fullwidth punctuation
// used as statistical linguistic signals to disambiguate overlapping 0xB0A1..0xC8FE GB2312 / KS X 1001 bytes.
const COMMON_KO_SYLLABLES = new Set(Array.from(
  '은이가는을를의에서다하한합니습로으고도와과수것있되때그보아어지기나대정인안일성제사용면해할요까위전부상중동시리자만무우여오유주구사연결방문서학국어논실험법등및또따라통명개원점년월생말선초특별울민력계화신발변표현조적운행작품내외간차본녕세테스입트장글코딩감확알리즘안제출분석고찰향후결과목적배경요약참고헌수식그림교공컴터'
));
// Single-syllable Korean postpositions (조사) that legitimately attach directly to the end of an ASCII Latin word (e.g. Python은, LaTeX는).
const KO_POSTPOSITION_PARTICLES = new Set(Array.from('은는이가을를의에와과로도만'));
const COMMON_ZH_HANZI = new Set(Array.from(
  '的一是在不了有和人这中大为上个国我以要他时来用们生到作地于出就分对成会可主发年动同工也能下过子说产种面而方后多定行学法所民得经十三之进着等部度家电力里如水化高自二理起小物现实加量都两体制机当使点从业本去把性好应开它合还因由其些然前外天政四日那社义事平形相全表间样与关各重新线内数正心反你明看原又么利比或但质气第向道命此变条只没结解问意建月公无系军很情者最立代想已通并提直题程展五果料象员革位入常文总次品式活设及管特件长求老头基资边流路级少图山统接知较将组见计别论运节案改给'
));
const COMMON_TW_HANZI = new Set(Array.from(
  '這為個國時來們於對會發動過說產種後學經進著電裡裏現實兩體製機當點從業應開還義間樣與關線內數麼質氣變條沒結問無係繫軍並題員設長頭資邊級圖統較將組見計別論運節給總構網語譯驗導報傳轉選參專軟檔寫讀書術處據訊詞編碼臺灣'
));
const CJK_FULLWIDTH_PUNCT = new Set(Array.from('，。、；：“”《》！？（）【】—…'));

function stripInlineComment(val) {
  const s = String(val || '').trim();
  if (!s) return '';
  if (s[0] === '"' || s[0] === "'") {
    const closeIdx = s.indexOf(s[0], 1);
    if (closeIdx > 0) {
      const rest = s.slice(closeIdx + 1);
      if (/^\s*(?:%.*)?$/.test(rest)) {
        return s.slice(0, closeIdx + 1).trim();
      }
      const cleanedRest = rest.replace(/\s+%.*$/, '');
      return (s.slice(0, closeIdx + 1) + cleanedRest).trim();
    }
  }
  const idx = s.search(/\s+%/);
  return idx >= 0 ? s.slice(0, idx).trim() : s;
}

function stripMatchingQuotes(str) {
  let s = String(str || '').trim();
  if (s.length >= 2 && ((s[0] === '"' && s[s.length - 1] === '"') || (s[0] === "'" && s[s.length - 1] === "'"))) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

function normalizeEncoding(label) {
  if (typeof label !== 'string') return '';
  const cleaned = stripMatchingQuotes(label).toLowerCase();
  if (!cleaned) return '';
  const key = cleaned.replace(/[\s_]+/g, '-');
  return Object.hasOwn(ENCODING_ALIASES, key) ? ENCODING_ALIASES[key] : '';
}

function toBuffer(buf) {
  if (Buffer.isBuffer(buf)) return buf;
  if (buf instanceof Uint8Array) return Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  if (typeof buf === 'string') return Buffer.from(buf, 'utf8');
  return Buffer.alloc(0);
}

function isUtf32Bom(buf) {
  if (!buf || buf.length < 4) return false;
  if (buf[0] === 0xFF && buf[1] === 0xFE && buf[2] === 0x00 && buf[3] === 0x00) return true;
  if (buf[0] === 0x00 && buf[1] === 0x00 && buf[2] === 0xFE && buf[3] === 0xFF) return true;
  return false;
}

function isAsciiPrintable(b) {
  return b === 9 || b === 10 || b === 13 || (b >= 0x20 && b <= 0x7E);
}

function detectBomlessUtf16(buf, { allowOdd = false } = {}) {
  if (!buf || buf.length < 4 || (!allowOdd && buf.length % 2 !== 0)) return '';
  if (isUtf32Bom(buf)) return '';
  const len = Math.min(buf.length, 4096) & ~1;
  const pairs = len / 2;
  if (pairs < 2) return '';
  let evenNull = 0;
  let oddNull = 0;
  let evenPrintable = 0;
  let oddPrintable = 0;
  for (let i = 0; i < len; i += 2) {
    const b0 = buf[i];
    const b1 = buf[i + 1];
    if (b0 === 0) evenNull++;
    else if (isAsciiPrintable(b0)) evenPrintable++;
    if (b1 === 0) oddNull++;
    else if (isAsciiPrintable(b1)) oddPrintable++;
  }
  if (oddNull / pairs >= 0.4 && evenNull / pairs <= 0.05 && evenPrintable / pairs >= 0.4) {
    return 'utf-16le';
  }
  if (evenNull / pairs >= 0.4 && oddNull / pairs <= 0.05 && oddPrintable / pairs >= 0.4) {
    return 'utf-16be';
  }
  return '';
}

function isBinaryBuffer(buf, _filePath = '') {
  const b = toBuffer(buf);
  if (b.length === 0) return false;
  if (isUtf32Bom(b)) return true;
  // Check UTF-16 BOM BEFORE NUL-byte heuristic
  if (b.length >= 2 && ((b[0] === 0xFF && b[1] === 0xFE) || (b[0] === 0xFE && b[1] === 0xFF))) {
    return false;
  }
  // Check BOM-less UTF-16 heuristic BEFORE NUL-byte heuristic
  if (detectBomlessUtf16(b)) return false;
  const sample = b.subarray(0, Math.min(b.length, 8192));
  return sample.includes(0);
}

function detectEol(text) {
  if (!text) return 'LF';
  let crlf = 0;
  let lf = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      if (i > 0 && text.charCodeAt(i - 1) === 13) crlf++;
      else lf++;
    }
  }
  return crlf > 0 && crlf >= lf ? 'CRLF' : 'LF';
}

function decodeWith(buf, encoding, fatal = false) {
  if (encoding === 'iso-8859-1') return buf.toString('latin1');
  const decoder = new TextDecoder(encoding, { fatal, ignoreBOM: true });
  return decoder.decode(buf);
}

function stripSimpleComments(head) {
  return head.split(/\r?\n/).map((line) => {
    for (let i = 0; i < line.length; i++) {
      if (line[i] !== '%') continue;
      let slashes = 0;
      for (let j = i - 1; j >= 0 && line[j] === '\\'; j--) slashes++;
      if (slashes % 2 === 0) return line.slice(0, i);
    }
    return line;
  }).join('\n');
}

function extractAsciiHeaderHint(buf) {
  const head = buf.subarray(0, Math.min(buf.length, 4096)).toString('latin1');
  // Priority 1: leading % !TeX encoding = ... (max 40 leading blank/comment lines)
  const lines = head.split(/\r?\n/);
  const limit = Math.min(lines.length, 40);
  for (let i = 0; i < limit; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    if (!trimmed.startsWith('%')) break;
    const m = trimmed.match(/^%\s*!\s*TeX\s+encoding\s*=\s*(.+?)\s*$/i);
    if (m) {
      const norm = normalizeEncoding(stripInlineComment(m[1]));
      if (norm) return norm;
    }
  }
  // Strip % comments so commented-out \usepackage / \begin{CJK} are ignored
  const stripped = stripSimpleComments(head);
  // Priority 2: \usepackage[...]{inputenc}
  const inputencRe = /\\usepackage\s*\[([^\]]+)\]\s*\{\s*inputenc\s*\}/gi;
  let m;
  while ((m = inputencRe.exec(stripped))) {
    for (const part of m[1].split(',')) {
      const norm = normalizeEncoding(part);
      if (norm) return norm;
    }
  }
  // Priority 3: \begin{CJK*}{...} / \begin{CJK}{...}
  const cjkMatch = stripped.match(/\\begin\s*\{\s*CJK\*?\s*\}\s*\{([^}]+)\}/i);
  if (cjkMatch) {
    const norm = normalizeEncoding(cjkMatch[1]);
    if (norm) return norm;
  }
  return '';
}

function isAsciiUpperByte(b) {
  return b >= 0x41 && b <= 0x5A;
}

function isAsciiLetterByte(b) {
  return (b >= 0x41 && b <= 0x5A) || (b >= 0x61 && b <= 0x7A);
}

function isAsciiLowerByte(b) {
  return b >= 0x61 && b <= 0x7A;
}

function isWin1252LatinLetterByte(b) {
  return (b >= 0xC0 && b <= 0xD6) || (b >= 0xD8 && b <= 0xF6) || (b >= 0xF8 && b <= 0xFF) ||
    b === 0x8A || b === 0x8C || b === 0x8E || b === 0x9A || b === 0x9C || b === 0x9E || b === 0x9F;
}

function isWin1252UpperLatinLetterByte(b) {
  return (b >= 0xC0 && b <= 0xD6) || (b >= 0xD8 && b <= 0xDE) ||
    b === 0x8A || b === 0x8C || b === 0x8E || b === 0x9F;
}

function isWin1252LowerLatinLetterByte(b) {
  return (b >= 0xDF && b <= 0xF6) || (b >= 0xF8 && b <= 0xFF) ||
    b === 0x9A || b === 0x9C || b === 0x9E;
}

function isWin1252LeadPunctByte(b) {
  return b === 0x84 || (b >= 0x91 && b <= 0x94) || b === 0xA1 || b === 0xAB || b === 0xBF;
}

function isWin1252TrailPunctByte(b) {
  return b === 0x92 || b === 0x93 || b === 0x94 || b === 0xBB;
}

function scoreLegacyCandidate(enc, sampleBuf, sampleText, defaultLocale) {
  let score = 0;

  // 1. Character-level penalties and script signals
  let hasFullwidthKana = false;
  let halfwidthKanaCount = 0;
  let hangulCount = 0;
  let commonHangulCount = 0;
  let hanziCount = 0;
  let commonZhCount = 0;
  let commonTwCount = 0;
  let cjkPunctCount = 0;
  for (let i = 0; i < sampleText.length; i++) {
    const ch = sampleText[i];
    const cp = sampleText.charCodeAt(i);
    if (cp < 0x20 && cp !== 9 && cp !== 10 && cp !== 13 && cp !== 12 && cp !== 11) {
      score -= 100;
    } else if (cp >= 0x80 && cp <= 0x9F) {
      score -= 80;
    } else if (cp >= 0xE000 && cp <= 0xF8FF) {
      score -= 50;
    } else if (cp >= 0xF900 && cp <= 0xFAFF) {
      // CJK Compatibility Ideographs (frequent mojibake when GBK 0xCA..0xFD is decoded as EUC-KR Hanja)
      score -= 4;
    } else if (cp === 0xFFFD) {
      score -= 100;
    } else if (cp >= 0xAC00 && cp <= 0xD7AF) {
      hangulCount++;
      if (COMMON_KO_SYLLABLES.has(ch)) {
        commonHangulCount++;
        score += 5.5;
      } else {
        score += 2.5;
      }
    } else if ((cp >= 0x3040 && cp <= 0x309F) || (cp >= 0x30A0 && cp <= 0x30FF)) {
      hasFullwidthKana = true;
      score += (enc === 'shift_jis' || enc === 'euc-jp') ? 8 : 1;
    } else if (cp >= 0x4E00 && cp <= 0x9FFF) {
      hanziCount++;
      score += 2;
      if (COMMON_ZH_HANZI.has(ch)) {
        commonZhCount++;
        if (enc === 'gb18030') score += 1.5;
      }
      if (enc === 'big5' && (COMMON_ZH_HANZI.has(ch) || COMMON_TW_HANZI.has(ch))) {
        commonTwCount++;
        score += 1.5;
      }
    } else if ((cp >= 0x3000 && cp <= 0x303F) || (cp >= 0xFF01 && cp <= 0xFF5E)) {
      score += 2;
    } else if (cp >= 0xFF61 && cp <= 0xFF9F) {
      halfwidthKanaCount++;
    }
    if ((enc === 'gb18030' || enc === 'big5') && CJK_FULLWIDTH_PUNCT.has(ch)) {
      cjkPunctCount++;
      score += 3;
    }
  }
  if (halfwidthKanaCount > 0 && !hasFullwidthKana) {
    score -= halfwidthKanaCount;
  }

  // 1b. Linguistic structure signals for Korean Hangul vs Chinese GBK overlap (0xB0A1..0xC8FE)
  if (enc === 'euc-kr' && hangulCount > 0) {
    // Genuine Korean prose separates short Hangul words with ASCII spaces and uses ASCII punctuation
    const koWordSpaces = (sampleText.match(/[\uAC00-\uD7AF]{1,8}[ \t]+[\uAC00-\uD7AF]/g) || []).length;
    const koAsciiPunct = (sampleText.match(/[\uAC00-\uD7AF][.,!?]/g) || []).length;
    score += koWordSpaces * 6 + koAsciiPunct * 4;
    // Penalize abnormally long uninterrupted Hangul runs (>14 chars without spaces, typical of GBK prose)
    const longRuns = sampleText.match(/[\uAC00-\uD7AF]{15,}/g) || [];
    for (const run of longRuns) {
      score -= (run.length - 14) * 2.5;
    }
    // Penalize mojibake Hangul where very few syllables are common Korean syllables
    if (hangulCount >= 6 && commonHangulCount / hangulCount < 0.25) {
      score -= hangulCount * 2;
    }
  }

  // 2. Byte-pair frequency signals
  let gbLevel1Count = 0;
  let gbPunctCount = 0;
  let gbLevel2Count = 0;
  let gbAsciiTrailCount = 0;
  let gb4ByteCount = 0;
  let big5Level1Count = 0;
  let big5PunctCount = 0;
  let big5PunctAsciiTrailCount = 0;
  let big5Level2Count = 0;
  let big5AsciiTrailCount = 0;
  let big5Level2AsciiTrailCount = 0;
  let sjisLevel1Count = 0;
  let eucJpLevel1Count = 0;

  if (enc === 'gb18030') {
    for (let i = 0; i < sampleBuf.length; i++) {
      const b1 = sampleBuf[i];
      if (b1 < 0x80) continue;
      if (b1 === 0x80) continue; // Euro sign
      if (i + 1 < sampleBuf.length) {
        const b2 = sampleBuf[i + 1];
        if (b2 >= 0x30 && b2 <= 0x39 && i + 3 < sampleBuf.length) {
          // 4-byte GB18030 sequence
          gb4ByteCount++;
          i += 3;
          continue;
        }
        if (b1 >= 0xB0 && b1 <= 0xD7 && b2 >= 0xA1 && b2 <= 0xFE) {
          gbLevel1Count++;
          score += 3;
        } else if (b1 >= 0xA1 && b1 <= 0xA3 && b2 >= 0xA1 && b2 <= 0xFE) {
          gbPunctCount++;
          score += 2.5;
        } else if (b2 < 0xA1) {
          gbAsciiTrailCount++;
          score -= isAsciiLetterByte(b2) ? 3 : 2.5;
        } else if (b1 > 0xD7 && b2 >= 0xA1 && b2 <= 0xFE) {
          gbLevel2Count++;
        }
        i++;
      }
    }
    // Rare Level-2 Hanzi alone with zero Level-1 Hanzi and zero CJK punctuation strongly indicates mojibake
    if (gbLevel1Count === 0 && gbPunctCount === 0 && cjkPunctCount === 0 && gbLevel2Count > 0) {
      score -= gbLevel2Count * 3.5;
    }
  } else if (enc === 'euc-kr') {
    for (let i = 0; i < sampleBuf.length; i++) {
      const b1 = sampleBuf[i];
      if (b1 < 0x80) continue;
      if (i + 1 < sampleBuf.length) {
        const b2 = sampleBuf[i + 1];
        // UHC / CP949 Hangul extension bytes (outside GB2312 Level-1)
        if (b1 >= 0x81 && b1 <= 0xC6 && ((b2 >= 0x41 && b2 <= 0x5A) || (b2 >= 0x61 && b2 <= 0x7A) || (b2 >= 0x81 && b2 <= 0xA0))) {
          score += 4;
        }
        i++;
      }
    }
  } else if (enc === 'big5') {
    for (let i = 0; i < sampleBuf.length; i++) {
      const b1 = sampleBuf[i];
      if (b1 < 0x80) continue;
      if (i + 1 < sampleBuf.length) {
        const b2 = sampleBuf[i + 1];
        const validTrail = (b2 >= 0x40 && b2 <= 0x7E) || (b2 >= 0xA1 && b2 <= 0xFE);
        if (validTrail) {
          if (b1 >= 0xA4 && b1 <= 0xC6) {
            big5Level1Count++;
            if (isAsciiLetterByte(b2)) big5AsciiTrailCount++;
            score += 3;
          } else if (b1 >= 0xA1 && b1 <= 0xA3) {
            big5PunctCount++;
            if (isAsciiLetterByte(b2)) big5PunctAsciiTrailCount++;
            score += 3;
          } else if (b1 >= 0xC9 && b1 <= 0xF9) {
            big5Level2Count++;
            if (b2 < 0xA1) {
              big5Level2AsciiTrailCount++;
              if (isAsciiLetterByte(b2)) big5AsciiTrailCount++;
              score -= isAsciiLetterByte(b2) ? 3 : 2.5;
            } else {
              score -= 0.5;
            }
          }
        }
        i++;
      }
    }
    // Rare Level-2 Big5 pairs without any common Level-1 Hanzi strongly indicate Western mojibake
    if (big5Level1Count === 0 && big5Level2Count > 0) {
      score -= big5Level2Count * 3;
    }
    // Big5 punctuation with ASCII-letter trail byte and zero Hanzi strongly indicates Western Windows-1252 (e.g. ¡Hola, ¡A trabajar!, £Pound)
    if (hanziCount === 0 && big5PunctAsciiTrailCount > 0) {
      score -= big5PunctAsciiTrailCount * 6;
    }
  } else if (enc === 'shift_jis') {
    for (let i = 0; i < sampleBuf.length; i++) {
      const b1 = sampleBuf[i];
      if (b1 < 0x80) continue;
      if (b1 >= 0xA1 && b1 <= 0xDF) continue; // 1-byte halfwidth katakana
      if (i + 1 < sampleBuf.length) {
        if (b1 >= 0x88 && b1 <= 0x98) {
          sjisLevel1Count++;
          score += 2;
        }
        i++;
      }
    }
  } else if (enc === 'euc-jp') {
    for (let i = 0; i < sampleBuf.length; i++) {
      const b1 = sampleBuf[i];
      if (b1 < 0x80) continue;
      if (b1 === 0x8F && i + 2 < sampleBuf.length) {
        i += 2;
        continue;
      }
      if (i + 1 < sampleBuf.length) {
        const b2 = sampleBuf[i + 1];
        if (b1 >= 0xB0 && b1 <= 0xCF && b2 >= 0xA1 && b2 <= 0xFE) {
          eucJpLevel1Count++;
          score += 2;
        }
        i++;
      }
    }
  } else if (enc === 'windows-1252') {
    let i = 0;
    let singleRuns = 0;
    let multiRuns = 0;
    while (i < sampleBuf.length) {
      if (sampleBuf[i] < 0x80) {
        i++;
        continue;
      }
      let runEnd = i;
      while (runEnd < sampleBuf.length && sampleBuf[runEnd] >= 0x80) runEnd++;
      const runLen = runEnd - i;
      if (runLen === 1) {
        const b = sampleBuf[i];
        // Accented Latin, Euro, smart quotes, dashes, copyright/section/degree, ligatures (œ/Œ)
        if (
          b === 0x80 ||
          b === 0x8A || b === 0x8C || b === 0x8E ||
          (b >= 0x91 && b <= 0x97) ||
          b === 0x9A || b === 0x9C || b === 0x9E || b === 0x9F ||
          (b >= 0xA0 && b <= 0xFF)
        ) {
          score += 3;
          singleRuns++;
        }
      } else if (runLen === 2) {
        const b0 = sampleBuf[i];
        const b1 = sampleBuf[i + 1];
        const prev = i > 0 ? sampleBuf[i - 1] : 0;
        const prev2 = i > 1 ? sampleBuf[i - 2] : 0;
        const next = runEnd < sampleBuf.length ? sampleBuf[runEnd] : 0;
        const next2 = runEnd + 1 < sampleBuf.length ? sampleBuf[runEnd + 1] : 0;
        const isLeadPunctPair =
          isWin1252LeadPunctByte(b0) && (
            (isWin1252LatinLetterByte(b1) && isAsciiLowerByte(next)) ||
            (isWin1252UpperLatinLetterByte(b1) && isAsciiUpperByte(next))
          );
        const isLeadPunctStrong =
          isLeadPunctPair && (
            (isAsciiLowerByte(next) && isAsciiLowerByte(next2)) ||
            (isWin1252UpperLatinLetterByte(b1) && isAsciiUpperByte(next) && isAsciiUpperByte(next2))
          );
        const isTrailPunctPair =
          isWin1252LatinLetterByte(b0) && isWin1252TrailPunctByte(b1) && isAsciiLetterByte(prev);
        // 2-byte Western accented letter pairs inside Latin words (e.g. größer, Introdução, equações, süß, INTRODUÇÃO, AÇÕES, AÇÃO, CRÉÉ, “über”, ¿Éxito, ¡Ánimo, «Été»)
        const inLatinWord =
          (isWin1252LatinLetterByte(b0) && isWin1252LatinLetterByte(b1) &&
            isAsciiLetterByte(prev) && isAsciiLowerByte(next)) ||
          (isWin1252UpperLatinLetterByte(b0) && isWin1252UpperLatinLetterByte(b1) &&
            ((isAsciiUpperByte(prev) && isAsciiUpperByte(next)) ||
             (isAsciiUpperByte(prev2) && isAsciiUpperByte(prev) && !isAsciiLetterByte(next)))) ||
          (isWin1252LowerLatinLetterByte(b0) && isWin1252LowerLatinLetterByte(b1) &&
            isAsciiLetterByte(prev) && !isAsciiLetterByte(next)) ||
          isLeadPunctPair ||
          isTrailPunctPair;
        if (inLatinWord) {
          score += isLeadPunctStrong ? 4.5 : 3;
          singleRuns++;
        } else {
          multiRuns++;
          score -= 2;
        }
      } else {
        // Longer consecutive high-byte runs strongly indicate CJK rather than Western prose
        multiRuns++;
        score -= 6 * runLen;
      }
      i = runEnd;
    }
    if (multiRuns > 0 && singleRuns === 0) {
      score -= multiRuns * 8;
    }
  }

  // 2a. Penalize mojibake Hanzi runs with zero common Chinese Hanzi and zero CJK punctuation
  //     (mirrors euc-kr's mojibake guard; prevents Korean EUC-KR prose from claiming zh-CN/zh-TW bonus),
  //     and symmetrically penalize zero-Kana pure-Kanji euc-jp so it cannot steal GB2312 Chinese headings.
  const gbZeroCommonHanziMojibake =
    enc === 'gb18030' && hanziCount >= 6 && commonZhCount === 0 && cjkPunctCount === 0 && gbPunctCount === 0;
  const big5ZeroCommonHanziMojibake =
    enc === 'big5' && hanziCount >= 6 && commonTwCount === 0 && cjkPunctCount === 0 && big5PunctCount === 0;
  if (gbZeroCommonHanziMojibake || big5ZeroCommonHanziMojibake) {
    score -= hanziCount * 0.5;
  }
  if (enc === 'euc-jp' && hanziCount >= 6 && !hasFullwidthKana) {
    score -= hanziCount * 0.5;
  }

  // 2b. Penalize isolated CJK characters embedded inside ASCII Latin words (Windows-1252 mojibake
  //     such as M黮ler, gr鲞er, Stra遝, Stra絽, Introdu玢o, equa珲es, 躡ung, 鏒ima, INTRODU敲O, SOLU합ES, A합ES, A敲O, CR缮).
  //     All quantifiers are strictly bounded ({2}) to guarantee O(N) linear-time matching.
  if (MULTIBYTE_LEGACY.has(enc)) {
    const isCommonCjk = (ch) => COMMON_ZH_HANZI.has(ch) || COMMON_KO_SYLLABLES.has(ch);
    // Sandwiched single CJK char inside a Latin word (trailing lowercase protects A类B型)
    for (const m of sampleText.matchAll(/[A-Za-z]([\u4E00-\u9FFF\uAC00-\uD7AF])(?=[a-z])/g)) {
      score -= isCommonCjk(m[1]) ? 2 : 8;
    }
    // Sandwiched single CJK char inside an ALL-CAPS Latin word (e.g. INTRODU敲O, EQUA钦ES, SOLU합ES, A합ES, A敲O).
    // Exempt COMMON_ZH_HANZI only (protects CPU或GPU & A类B型); never exempt Hangul inside ALL-CAPS Latin words.
    for (const m of sampleText.matchAll(/(?:[A-Z]{2}([\u4E00-\u9FFF\uAC00-\uD7AF])(?=[A-Z])|[A-Z]([\u4E00-\u9FFF\uAC00-\uD7AF])(?=[A-Z]{2})|[A-Z]([\u4E00-\u9FFF\uAC00-\uD7AF])(?=[A-Z](?:$|[^A-Za-z\u4E00-\u9FFF\uAC00-\uD7AF])))/g)) {
      const ch = m[1] || m[2] || m[3];
      if (!COMMON_ZH_HANZI.has(ch)) score -= 8;
    }
    // Word-initial single CJK char followed by 2+ lowercase ASCII letters (e.g. 躡ung, 鈁ung, 髏ima, 可xito)
    for (const m of sampleText.matchAll(/(?:^|[^A-Za-z\u4E00-\u9FFF\uAC00-\uD7AF])([\u4E00-\u9FFF\uAC00-\uD7AF])(?=[a-z]{2})/g)) {
      score -= isCommonCjk(m[1]) ? 4 : 8;
    }
    // Isolated non-ASCII math/symbol char glued immediately before 2+ ASCII letters (e.g. ¡Ánimo -> ×nimo / ℅nimo, ¡ÁNIMO -> ×NIMO)
    for (const _m of sampleText.matchAll(/(?:^|[^A-Za-z\u4E00-\u9FFF\uAC00-\uD7AF])[×÷±℅№～≠§°℃℉](?=[a-z]{2}|[A-Z]{2})/g)) {
      score -= 7;
    }
    // Isolated CJK fullwidth punctuation with no preceding CJK char glued before 2+ ASCII letters
    // (e.g. Spanish Windows-1252 ¡Hola -> Big5 ？ola, ¡Gracias -> ：racias, ¡Felicidades -> ；elicidades, ¡Cuidado -> 。uidado, ¡HOLA -> ？OLA)
    if ((enc === 'big5' || enc === 'gb18030') && (hanziCount === 0 || (enc === 'big5' && big5PunctAsciiTrailCount > 0))) {
      for (const _m of sampleText.matchAll(/(?:^|[^A-Za-z\u4E00-\u9FFF\uAC00-\uD7AF])[，。、；：？！…．‧︰‥﹐﹑﹒·﹔﹕﹖﹗–—](?=[a-z]{2}|[A-Z]{2})/g)) {
        score -= 9;
      }
    }
    // Single lowercase ASCII letter sandwiched between two rare non-common Hanzi (e.g. «Été» -> Big5 宥t暺)
    for (const m of sampleText.matchAll(/([\u4E00-\u9FFF])[a-z](?=([\u4E00-\u9FFF]))/g)) {
      if (!COMMON_ZH_HANZI.has(m[1]) && !COMMON_ZH_HANZI.has(m[2])) score -= 6;
    }
    // Word-initial rare single CJK char before 2+ uppercase ASCII letters when ASCII-trail mojibake evidence exists
    // (e.g. ÁREA -> 糠EA, ÁLGEBRA -> 簇GEBRA, ÄNDERUNG -> 鵲DERUNG; protects GBK/Big5 读PDF, 写HTML, 讀PDF).
    const applyUpperLeadPenalty =
      enc === 'big5' ? big5AsciiTrailCount > 0 :
      enc === 'gb18030' ? gbAsciiTrailCount > 0 :
      true;
    if (applyUpperLeadPenalty) {
      for (const m of sampleText.matchAll(/(?:^|[^A-Za-z\u4E00-\u9FFF\uAC00-\uD7AF])([\u4E00-\u9FFF\uAC00-\uD7AF])(?=[A-Z]{2})/g)) {
        if (!COMMON_ZH_HANZI.has(m[1])) score -= 8;
      }
    }
    // Word-final single CJK char after 2+ lowercase ASCII letters (e.g. Stra遝, Stra絽, Introducci鏮).
    // Only apply to gb18030/big5 when ASCII-trail or zero Level-1 mojibake evidence is present (protects Windows版, Python库, TeXora版).
    // For euc-kr, exempt only genuine single-syllable Korean postposition particles (e.g. Python은, LaTeX는).
    const applyWordFinalPenalty =
      enc === 'gb18030' ? (gbAsciiTrailCount > 0 || gbLevel1Count === 0) :
      enc === 'big5' ? (big5Level2AsciiTrailCount > 0 || big5Level1Count === 0) :
      true;
    if (applyWordFinalPenalty) {
      for (const m of sampleText.matchAll(/[a-z]{2}([\u4E00-\u9FFF\uAC00-\uD7AF])(?=$|[^A-Za-z\u4E00-\u9FFF\uAC00-\uD7AF])/g)) {
        const ch = m[1];
        if (enc === 'euc-kr') {
          if (!KO_POSTPOSITION_PARTICLES.has(ch)) score -= 7;
        } else if (!isCommonCjk(ch)) {
          score -= 7;
        }
      }
    }
    // Word-final rare single CJK char after 2+ uppercase ASCII letters (e.g. DOCUMENT CRÉÉ -> CR缮 / CR圪 / CR鰭)
    for (const m of sampleText.matchAll(/[A-Z]{2}([\u4E00-\u9FFF\uAC00-\uD7AF])(?=$|[^A-Za-z\u4E00-\u9FFF\uAC00-\uD7AF])/g)) {
      const ch = m[1];
      if (enc === 'euc-kr') {
        if (!KO_POSTPOSITION_PARTICLES.has(ch)) score -= 8;
      } else if (!COMMON_ZH_HANZI.has(ch)) {
        score -= 7;
      }
    }
    // Word-final rare single CJK char after 1 uppercase ASCII letter when ASCII-trail mojibake evidence exists (e.g. SÃO PAULO -> S鬃 / S肙)
    if ((enc === 'big5' && big5AsciiTrailCount > 0) || (enc === 'gb18030' && gbAsciiTrailCount > 0)) {
      for (const m of sampleText.matchAll(/(?:^|[^A-Za-z\u4E00-\u9FFF\uAC00-\uD7AF])[A-Z]([\u4E00-\u9FFF\uAC00-\uD7AF])(?=$|[^A-Za-z\u4E00-\u9FFF\uAC00-\uD7AF])/g)) {
        if (!COMMON_ZH_HANZI.has(m[1])) score -= 7;
      }
    }
  }

  // 3. Locale tie-breaker (applied only when candidate has genuine script evidence)
  const hasGenuineCjkEvidence =
    (enc === 'gb18030' && score >= 4 && !gbZeroCommonHanziMojibake && (gbLevel1Count > 0 || gbPunctCount > 0 || cjkPunctCount > 0 || gb4ByteCount > 0)) ||
    (enc === 'big5' && score >= 4 && !big5ZeroCommonHanziMojibake && ((big5Level1Count > big5AsciiTrailCount) || (big5PunctCount > big5PunctAsciiTrailCount)) && big5Level1Count >= big5Level2AsciiTrailCount) ||
    (enc === 'shift_jis' && score >= 4 && (hasFullwidthKana || sjisLevel1Count > 0)) ||
    (enc === 'euc-jp' && score >= 4 && (hasFullwidthKana || eucJpLevel1Count > 0)) ||
    (enc === 'euc-kr' && score >= 4 && hangulCount > 0);

  const loc = String(defaultLocale || '').toLowerCase();
  if (loc.startsWith('zh-tw') || loc.startsWith('zh-hk') || loc.startsWith('zh-hant')) {
    if (enc === 'big5' && hasGenuineCjkEvidence) score += 10;
    else if (enc === 'gb18030' && hasGenuineCjkEvidence) score += 3;
  } else if (loc.startsWith('zh')) {
    if (enc === 'gb18030' && hasGenuineCjkEvidence) score += 10;
    else if (enc === 'big5' && hasGenuineCjkEvidence) score += 3;
  } else if (loc.startsWith('ja')) {
    if (enc === 'shift_jis' && hasGenuineCjkEvidence) score += 10;
    else if (enc === 'euc-jp' && hasGenuineCjkEvidence) score += 7;
  } else if (loc.startsWith('ko')) {
    if (enc === 'euc-kr' && hasGenuineCjkEvidence) score += 10;
  } else {
    if (enc === 'windows-1252' && score >= 0) score += 1;
  }

  return score;
}

function trimIncompleteUtf8Tail(buf) {
  if (!buf.length) return buf;
  const maxBack = Math.min(3, buf.length);
  let cont = 0;
  while (cont < maxBack && (buf[buf.length - 1 - cont] & 0xC0) === 0x80) {
    cont++;
  }
  const leadIdx = buf.length - 1 - cont;
  if (leadIdx < 0) return buf;
  const lead = buf[leadIdx];
  let expected = 0;
  if ((lead & 0xE0) === 0xC0) expected = 2;
  else if ((lead & 0xF0) === 0xE0) expected = 3;
  else if ((lead & 0xF8) === 0xF0) expected = 4;
  if (expected > 0 && cont + 1 < expected) {
    return buf.subarray(0, leadIdx);
  }
  return buf;
}

function trimUtf16Tail(buf, isBe) {
  let end = buf.length & ~1;
  if (end >= 2) {
    const lastUnit = isBe
      ? ((buf[end - 2] << 8) | buf[end - 1])
      : (buf[end - 2] | (buf[end - 1] << 8));
    if (lastUnit >= 0xD800 && lastUnit <= 0xDBFF) {
      end -= 2;
    }
  }
  return buf.subarray(0, end);
}

function tryDecodeStrict(buf, encoding, truncated = false) {
  if (encoding === 'utf-16le' || encoding === 'utf-16be') {
    const slice = truncated ? trimUtf16Tail(buf, encoding === 'utf-16be') : buf;
    return { text: decodeWith(slice, encoding, true), buf: slice };
  }
  if (encoding === 'utf-8') {
    try {
      return { text: decodeWith(buf, 'utf-8', true), buf };
    } catch (err) {
      if (!truncated) throw err;
      const trimmed = trimIncompleteUtf8Tail(buf);
      if (trimmed.length === buf.length) throw err;
      return { text: decodeWith(trimmed, 'utf-8', true), buf: trimmed };
    }
  }
  if (truncated && MULTIBYTE_LEGACY.has(encoding)) {
    const maxTrim = Math.min(3, buf.length);
    for (let trim = 0; trim <= maxTrim; trim++) {
      const end = buf.length - trim;
      if (trim > 0 && end === 0) break;
      const slice = trim === 0 ? buf : buf.subarray(0, end);
      try {
        return { text: decodeWith(slice, encoding, true), buf: slice };
      } catch {}
    }
    throw new TypeError(`Invalid ${encoding} byte sequence`);
  }
  return { text: decodeWith(buf, encoding, true), buf };
}

function makeScoringSample(buf, truncated = false) {
  if (buf.length <= 262144) return { buf, truncated };
  let firstHigh = -1;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] >= 0x80) {
      firstHigh = i;
      break;
    }
  }
  if (firstHigh < 0) {
    return { buf: buf.subarray(0, 65536), truncated: false };
  }
  // Every byte in [0, firstHigh) is strictly < 0x80 (pure ASCII), so start is guaranteed on a clean boundary.
  const start = firstHigh >= 32768 ? Math.max(0, firstHigh - 4096) : 0;
  const initialEnd = Math.min(buf.length, start + 65536);
  if (initialEnd === buf.length) {
    return { buf: buf.subarray(start, initialEnd), truncated: Boolean(truncated) };
  }
  let end = initialEnd;
  const minEnd = Math.max(firstHigh + 1, initialEnd - 4096);
  let hitSafeBoundary = false;
  // Walk back to a safe ASCII boundary: newline/CR, or two consecutive <0x80 bytes
  // (no UTF-8/GB18030/Big5/Shift-JIS/EUC-JP/EUC-KR multi-byte char contains \n, \r, or two consecutive <0x80 bytes).
  while (end > minEnd) {
    const prev = buf[end - 1];
    if (prev === 0x0A || prev === 0x0D || (prev < 0x80 && end >= start + 2 && buf[end - 2] < 0x80)) {
      hitSafeBoundary = true;
      break;
    }
    end--;
  }
  if (!hitSafeBoundary) end = initialEnd;
  return { buf: buf.subarray(start, end), truncated: !hitSafeBoundary };
}

function detectAndDecode(buf, { hintEncoding, defaultLocale, truncated = false } = {}) {
  const b = toBuffer(buf);
  const forcedHint = normalizeEncoding(hintEncoding);
  const isTruncated = Boolean(truncated);

  if (b.length === 0) {
    return { text: '', encoding: forcedHint || 'utf-8', bom: false, eol: 'LF' };
  }

  // 1. BOM check
  if (b.length >= 3 && b[0] === 0xEF && b[1] === 0xBB && b[2] === 0xBF) {
    const body = isTruncated ? trimIncompleteUtf8Tail(b.subarray(3)) : b.subarray(3);
    const text = decodeWith(body, 'utf-8', false);
    return { text, encoding: 'utf-8', bom: true, eol: detectEol(text) };
  }
  if (!isUtf32Bom(b) && b.length >= 2 && b[0] === 0xFF && b[1] === 0xFE) {
    const body = isTruncated ? trimUtf16Tail(b.subarray(2), false) : b.subarray(2);
    const text = decodeWith(body, 'utf-16le', false);
    return { text, encoding: 'utf-16le', bom: true, eol: detectEol(text) };
  }
  if (!isUtf32Bom(b) && b.length >= 2 && b[0] === 0xFE && b[1] === 0xFF) {
    const body = isTruncated ? trimUtf16Tail(b.subarray(2), true) : b.subarray(2);
    const text = decodeWith(body, 'utf-16be', false);
    return { text, encoding: 'utf-16be', bom: true, eol: detectEol(text) };
  }

  // 2. Explicit hintEncoding (e.g. user "Reopen with Encoding")
  if (forcedHint) {
    let text;
    if (isTruncated) {
      try {
        text = tryDecodeStrict(b, forcedHint, true).text;
      } catch {
        const body = forcedHint === 'utf-16le' || forcedHint === 'utf-16be'
          ? trimUtf16Tail(b, forcedHint === 'utf-16be')
          : (forcedHint === 'utf-8' ? trimIncompleteUtf8Tail(b) : b);
        text = decodeWith(body, forcedHint, false);
      }
    } else {
      text = decodeWith(b, forcedHint, false);
    }
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return { text, encoding: forcedHint, bom: false, eol: detectEol(text) };
  }

  // 3. BOM-less UTF-16LE / UTF-16BE heuristic
  const bomlessUtf16 = detectBomlessUtf16(b, { allowOdd: isTruncated });
  if (bomlessUtf16) {
    const body = isTruncated ? trimUtf16Tail(b, bomlessUtf16 === 'utf-16be') : b;
    const text = decodeWith(body, bomlessUtf16, false);
    return { text, encoding: bomlessUtf16, bom: false, eol: detectEol(text) };
  }

  // 4. ASCII header hints (% !TeX encoding / inputenc / CJK)
  const headerHint = extractAsciiHeaderHint(b);
  if (headerHint) {
    try {
      const { text } = tryDecodeStrict(b, headerHint, isTruncated);
      return { text, encoding: headerHint, bom: false, eol: detectEol(text) };
    } catch {
      // Header hint disagrees with actual bytes — fall through to strict UTF-8 / legacy scoring
    }
  }

  // 5. Strict UTF-8 check
  try {
    const { text } = tryDecodeStrict(b, 'utf-8', isTruncated);
    return { text, encoding: 'utf-8', bom: false, eol: detectEol(text) };
  } catch {
    // Not valid UTF-8 — fall through to scored legacy fallback
  }

  // 6. Scored legacy fallback
  const sample = makeScoringSample(b, isTruncated);
  let bestEnc = '';
  let bestScore = -Infinity;
  let bestFullText = null;
  for (const enc of LEGACY_CANDIDATES) {
    let decoded;
    try {
      decoded = tryDecodeStrict(sample.buf, enc, sample.truncated);
    } catch {
      continue;
    }
    const score = scoreLegacyCandidate(enc, decoded.buf, decoded.text, defaultLocale);
    if (score > bestScore) {
      bestScore = score;
      bestEnc = enc;
      bestFullText = sample.buf === b ? decoded.text : null;
    }
  }
  const winner = bestEnc || 'windows-1252';
  let text;
  if (bestFullText !== null) {
    text = bestFullText;
  } else if (isTruncated) {
    try {
      text = tryDecodeStrict(b, winner, true).text;
    } catch {
      text = decodeWith(b, winner, false);
    }
  } else {
    text = decodeWith(b, winner, false);
  }
  return { text, encoding: winner, bom: false, eol: detectEol(text) };
}

function buildReverseMap(enc) {
  const cached = REVERSE_MAPS.get(enc);
  if (cached) return cached;

  const map = new Map();
  const decoder = new TextDecoder(enc, { fatal: false });

  const addBatch = (sequences) => {
    if (!sequences.length) return;
    let totalLen = 0;
    for (const seq of sequences) totalLen += seq.length + 1;
    const raw = new Uint8Array(totalLen);
    let pos = 0;
    for (const seq of sequences) {
      for (let k = 0; k < seq.length; k++) raw[pos++] = seq[k];
      raw[pos++] = 0x00;
    }
    const decoded = decoder.decode(raw);
    const parts = decoded.split('\0');
    const count = Math.min(sequences.length, parts.length);
    for (let i = 0; i < count; i++) {
      const s = parts[i];
      if (!s || s === '\uFFFD') continue;
      // Ensure single Unicode code point
      const cps = [...s];
      if (cps.length !== 1) continue;
      const cp = cps[0].codePointAt(0);
      // Skip C1 control artifacts (e.g. EUC-KR single-byte 0x80..0x9F)
      if (enc === 'euc-kr' && cp >= 0x80 && cp <= 0x9F) continue;
      if (!map.has(s)) map.set(s, sequences[i]);
    }
  };

  if (enc === 'windows-1252') {
    const seqs = [];
    for (let b = 0x80; b <= 0xFF; b++) seqs.push([b]);
    addBatch(seqs);
  } else if (enc === 'gb18030') {
    addBatch([[0x80]]); // Euro sign U+20AC
    for (let b1 = 0x81; b1 <= 0xFE; b1++) {
      const seqs = [];
      for (let b2 = 0x40; b2 <= 0xFE; b2++) {
        if (b2 === 0x7F) continue;
        seqs.push([b1, b2]);
      }
      addBatch(seqs);
    }
  } else if (enc === 'big5') {
    for (let b1 = 0x81; b1 <= 0xFE; b1++) {
      const seqs = [];
      for (let b2 = 0x40; b2 <= 0x7E; b2++) seqs.push([b1, b2]);
      for (let b2 = 0xA1; b2 <= 0xFE; b2++) seqs.push([b1, b2]);
      addBatch(seqs);
    }
  } else if (enc === 'shift_jis') {
    const singles = [];
    for (let b = 0xA1; b <= 0xDF; b++) singles.push([b]);
    addBatch(singles);
    for (let b1 = 0x81; b1 <= 0xFC; b1++) {
      if (b1 > 0x9F && b1 < 0xE0) continue;
      const seqs = [];
      for (let b2 = 0x40; b2 <= 0xFC; b2++) {
        if (b2 === 0x7F) continue;
        seqs.push([b1, b2]);
      }
      addBatch(seqs);
    }
  } else if (enc === 'euc-jp') {
    const kana = [];
    for (let b2 = 0xA1; b2 <= 0xDF; b2++) kana.push([0x8E, b2]);
    addBatch(kana);
    for (let b1 = 0xA1; b1 <= 0xFE; b1++) {
      const seqs = [];
      for (let b2 = 0xA1; b2 <= 0xFE; b2++) seqs.push([b1, b2]);
      addBatch(seqs);
    }
  } else if (enc === 'euc-kr') {
    for (let b1 = 0x81; b1 <= 0xFE; b1++) {
      const seqs = [];
      for (let b2 = 0x41; b2 <= 0x5A; b2++) seqs.push([b1, b2]);
      for (let b2 = 0x61; b2 <= 0x7A; b2++) seqs.push([b1, b2]);
      for (let b2 = 0x81; b2 <= 0xFE; b2++) seqs.push([b1, b2]);
      addBatch(seqs);
    }
  }

  REVERSE_MAPS.set(enc, map);
  return map;
}

function gb18030PointerToBytes(pointer) {
  let p = pointer;
  const b4 = (p % 10) + 0x30;
  p = Math.floor(p / 10);
  const b3 = (p % 126) + 0x81;
  p = Math.floor(p / 126);
  const b2 = (p % 10) + 0x30;
  p = Math.floor(p / 10);
  const b1 = p + 0x81;
  return [b1, b2, b3, b4];
}

function getGb18030Bmp4Map() {
  if (GB18030_BMP4_MAP) return GB18030_BMP4_MAP;
  const TOTAL = 39420; // WHATWG GB18030 BMP 4-byte pointers 0..39419 (0x81 0x30 0x81 0x30 .. 0x84 0x31 0xA4 0x39)
  const raw = new Uint8Array(TOTAL * 4);
  let pos = 0;
  for (let p = 0; p < TOTAL; p++) {
    let x = p;
    const b4 = (x % 10) + 0x30; x = Math.floor(x / 10);
    const b3 = (x % 126) + 0x81; x = Math.floor(x / 126);
    const b2 = (x % 10) + 0x30; x = Math.floor(x / 10);
    const b1 = x + 0x81;
    raw[pos++] = b1;
    raw[pos++] = b2;
    raw[pos++] = b3;
    raw[pos++] = b4;
  }
  const decoded = new TextDecoder('gb18030', { fatal: true }).decode(raw);
  const map = new Map();
  for (let p = 0; p < decoded.length; p++) {
    const cp = decoded.charCodeAt(p);
    if (!map.has(cp)) map.set(cp, p);
  }
  GB18030_BMP4_MAP = map;
  return map;
}

function encodeGb18030FourByte(cp) {
  if (cp >= 0x10000 && cp <= 0x10FFFF) {
    return gb18030PointerToBytes(189000 + (cp - 0x10000));
  }
  if (cp >= 0x80 && cp <= 0xFFFF && (cp < 0xD800 || cp > 0xDFFF)) {
    const pointer = getGb18030Bmp4Map().get(cp);
    if (pointer !== undefined) return gb18030PointerToBytes(pointer);
  }
  return null;
}

function encodeText(text, encoding = 'utf-8', { bom = false } = {}) {
  const enc = normalizeEncoding(encoding) || 'utf-8';
  const str = String(text ?? '');

  if (enc === 'utf-8') {
    const body = Buffer.from(str, 'utf8');
    const buffer = bom ? Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), body]) : body;
    return { buffer, encoding: 'utf-8', unencodableCount: 0 };
  }

  if (enc === 'utf-16le') {
    const body = Buffer.from(str, 'utf16le');
    const buffer = bom ? Buffer.concat([Buffer.from([0xFF, 0xFE]), body]) : body;
    return { buffer, encoding: 'utf-16le', unencodableCount: 0 };
  }

  if (enc === 'utf-16be') {
    const body = Buffer.from(str, 'utf16le');
    body.swap16();
    const buffer = bom ? Buffer.concat([Buffer.from([0xFE, 0xFF]), body]) : body;
    return { buffer, encoding: 'utf-16be', unencodableCount: 0 };
  }

  if (enc === 'iso-8859-1') {
    const out = [];
    let unencodableCount = 0;
    for (const ch of str) {
      const cp = ch.codePointAt(0);
      if (cp <= 0xFF) out.push(cp);
      else {
        unencodableCount++;
        out.push(0x3F);
      }
    }
    return { buffer: Buffer.from(out), encoding: 'iso-8859-1', unencodableCount };
  }

  const map = buildReverseMap(enc);
  const out = [];
  let unencodableCount = 0;
  for (const ch of str) {
    const cp = ch.codePointAt(0);
    if (cp < 0x80) {
      out.push(cp);
      continue;
    }
    let bytes = map.get(ch);
    if (!bytes && enc === 'gb18030') {
      bytes = encodeGb18030FourByte(cp);
    }
    if (bytes) {
      for (let i = 0; i < bytes.length; i++) out.push(bytes[i]);
    } else {
      unencodableCount++;
      out.push(0x3F);
    }
  }
  return { buffer: Buffer.from(out), encoding: enc, unencodableCount };
}

async function readTextFile(filePath, opts = {}) {
  let buf;
  let truncated = false;
  const maxBytes = Number(opts?.maxBytes) || 0;
  if (maxBytes > 0) {
    const fh = await fsp.open(filePath, 'r');
    try {
      const target = maxBytes + 1;
      const raw = Buffer.alloc(target);
      let total = 0;
      while (total < target) {
        const { bytesRead } = await fh.read(raw, total, target - total, total);
        if (bytesRead === 0) break;
        total += bytesRead;
      }
      truncated = total > maxBytes;
      buf = raw.subarray(0, Math.min(total, maxBytes));
    } finally {
      await fh.close();
    }
  } else {
    buf = await fsp.readFile(filePath);
  }
  return detectAndDecode(buf, { ...opts, truncated });
}

function readTextFileSync(filePath, opts = {}) {
  let buf;
  let truncated = false;
  const maxBytes = Number(opts?.maxBytes) || 0;
  if (maxBytes > 0) {
    const fd = fs.openSync(filePath, 'r');
    try {
      const target = maxBytes + 1;
      const raw = Buffer.alloc(target);
      let total = 0;
      while (total < target) {
        const bytesRead = fs.readSync(fd, raw, total, target - total, total);
        if (bytesRead === 0) break;
        total += bytesRead;
      }
      truncated = total > maxBytes;
      buf = raw.subarray(0, Math.min(total, maxBytes));
    } finally {
      fs.closeSync(fd);
    }
  } else {
    buf = fs.readFileSync(filePath);
  }
  return detectAndDecode(buf, { ...opts, truncated });
}

async function writeTextFile(filePath, text, opts = {}) {
  const encoded = encodeText(text, opts?.encoding || 'utf-8', { bom: Boolean(opts?.bom) });
  if (opts?.mkdir !== false) {
    await fsp.mkdir(path.dirname(filePath), { recursive: true });
  }
  await fsp.writeFile(filePath, encoded.buffer);
  return {
    encoding: encoded.encoding,
    unencodableCount: encoded.unencodableCount,
    bytes: encoded.buffer.length
  };
}

module.exports = {
  SUPPORTED_ENCODINGS,
  normalizeEncoding,
  isBinaryBuffer,
  detectEol,
  detectAndDecode,
  encodeText,
  readTextFile,
  readTextFileSync,
  writeTextFile
};
