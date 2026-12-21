/**
 * Pure find & replace engine for the in-file find bar.
 * Supports plain text, regex (via toggle or `/pattern/flags` shorthand),
 * whole-word matching, case sensitivity, and scoped find-in-selection.
 */

export function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const WORD_CHAR_RE = /[A-Za-z0-9_]/;

function matchesWordBoundary(text, start, end) {
  if (start >= end) return false;
  const startsWord = WORD_CHAR_RE.test(text[start]);
  const endsWord = WORD_CHAR_RE.test(text[end - 1]);
  if (startsWord && start > 0 && WORD_CHAR_RE.test(text[start - 1])) return false;
  if (endsWord && end < text.length && WORD_CHAR_RE.test(text[end])) return false;
  return true;
}

/**
 * Parse raw user query and toggle state into a normalized query descriptor.
 */
export function parseFindQuery(raw, { caseSensitive = false, regex = false, wholeWord = false } = {}) {
  const input = String(raw ?? '');
  if (!regex) {
    const m = input.match(/^\/(.+)\/([gimsuy]*)$/);
    if (m) {
      let flags = m[2] || 'gi';
      if (caseSensitive) flags = flags.replace(/i/g, '');
      else if (!flags.includes('i')) flags += 'i';
      if (!flags.includes('g')) flags += 'g';
      return { query: m[1], regex: true, wholeWord: Boolean(wholeWord), caseSensitive: Boolean(caseSensitive), flags };
    }
  }
  const flags = caseSensitive ? 'g' : 'gi';
  return { query: input, regex: Boolean(regex), wholeWord: Boolean(wholeWord), caseSensitive: Boolean(caseSensitive), flags };
}

function buildSearchRegex(info) {
  const source = info.regex ? info.query : escapeRegExp(info.query);
  const flags = info.flags.includes('g') ? info.flags : info.flags + 'g';
  return new RegExp(source, flags);
}

/**
 * Compute all match offset spans `{ startOffset, endOffset }` in `text`.
 * Throws SyntaxError if regex is invalid.
 */
export function computeFindMatches(text, rawQuery, opts = {}) {
  const content = String(text ?? '');
  const info = parseFindQuery(rawQuery, opts);
  if (!info.query) return [];
  const maxMatches = Number(opts.maxMatches) || 5000;
  const scope = opts.selectionOffsetRange || null;
  const scopeStart = scope ? Math.max(0, Math.min(content.length, scope.start)) : 0;
  const scopeEnd = scope ? Math.max(scopeStart, Math.min(content.length, scope.end)) : content.length;

  const re = buildSearchRegex(info);
  re.lastIndex = scopeStart;
  const matches = [];
  let mm;
  while ((mm = re.exec(content))) {
    const startOffset = mm.index;
    const endOffset = startOffset + mm[0].length;
    if (startOffset > scopeEnd) break;
    if (!mm[0]) {
      re.lastIndex += 1;
      if (re.lastIndex > scopeEnd) break;
      continue;
    }
    if (endOffset <= scopeEnd) {
      if (!info.wholeWord || matchesWordBoundary(content, startOffset, endOffset)) {
        matches.push({ startOffset, endOffset });
        if (matches.length >= maxMatches) break;
      }
    }
  }
  return matches;
}

/**
 * Compute the replacement string for a single matched substring.
 */
export function computeSingleReplacement(matchedText, rawQuery, replacement, opts = {}) {
  const info = parseFindQuery(rawQuery, opts);
  const rep = String(replacement ?? '');
  if (!info.regex) return rep;
  try {
    const re = new RegExp(info.query, (info.flags || 'gi').replace(/g/g, ''));
    return String(matchedText ?? '').replace(re, rep);
  } catch {
    return rep;
  }
}

/**
 * Replace all matching spans (respecting regex, wholeWord, caseSensitive, and selection scope).
 */
export function computeReplaceAll(text, rawQuery, replacement, opts = {}) {
  const content = String(text ?? '');
  const info = parseFindQuery(rawQuery, opts);
  if (!info.query) return { text: content, count: 0 };
  const matches = computeFindMatches(content, rawQuery, { ...opts, maxMatches: 100000 });
  if (!matches.length) return { text: content, count: 0 };

  const rep = String(replacement ?? '');
  const singleRe = info.regex ? new RegExp(info.query, (info.flags || 'gi').replace(/g/g, '')) : null;

  let out = '';
  let cursor = 0;
  for (const { startOffset, endOffset } of matches) {
    out += content.slice(cursor, startOffset);
    const slice = content.slice(startOffset, endOffset);
    out += singleRe ? slice.replace(singleRe, rep) : rep;
    cursor = endOffset;
  }
  out += content.slice(cursor);
  return { text: out, count: matches.length };
}
