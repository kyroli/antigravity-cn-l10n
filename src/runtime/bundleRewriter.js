const UI_PROP_KEYS = new Set([
    'title', 'placeholder', 'aria-label', 'ariaLabel', 'label', 'tooltip',
    'description', 'emptyMessage', 'buttonLabel', 'subtitle', 'heading',
    'message', 'detail', 'confirmText', 'cancelText', 'confirmLabel', 'cancelLabel',
    'helperText', 'emptyText'
]);
const OBJ_UI_PROP_KEYS = new Set([
    'label', 'title', 'aria-label', 'description', 'tooltip', 'placeholder',
    'subtitle', 'heading', 'emptyMessage', 'buttonLabel', 'helperText', 'emptyText'
]);
const OBJ_STRICT_KEYS = new Set(['aria-label', 'placeholder', 'tooltip']);
const SKIP_TAGS = new Set(['script', 'style', 'path', 'svg', 'code', 'pre', 'symbol', 'defs', 'lineargradient', 'stop']);
const SCHEMA_SIBLING_KEYS = new Set(['settings', 'prefix', 'hasSections']);
const NON_CALL_KEYWORDS = new Set([
    'return', 'typeof', 'yield', 'await', 'throw', 'case',
    'delete', 'void', 'new', 'in', 'of', 'instanceof', 'else', 'do', 'export', 'default'
]);
const SIMPLE_ESCAPES = Object.assign(Object.create(null), {
    n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', 0: '\0'
});
const JS_ESCAPE_RE = /\\(?:\r\n|\r|\n|u\{([0-9a-fA-F]+)\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|([\s\S]))/g;
const REGEX_PRECEDERS = new Set([
    '', '(', '[', '{', ',', ';', ':', '?', '=', '!', '&', '|', '^', '~', '+', '-', '*', '%', '<', '>',
    '&&', '||', '??', '==', '!=', '===', '!==', '=>',
    '+=', '-=', '*=', '/=', '%=', '<<=', '>>=', '>>>=', '&=', '|=', '^=',
    'return', 'case', 'throw', 'typeof', 'void', 'delete', 'in', 'of', 'instanceof', 'await', 'yield', 'else', 'do'
]);

const isIdentifierStart = ch => (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_' || ch === '$';
const isIdentifierChar = ch => isIdentifierStart(ch) || (ch >= '0' && ch <= '9');
const serializeJsString = str => JSON.stringify(str).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
const escapeTemplateQuasi = str => String(str)
    .replace(/\\/g, '\\\\')
    .replace(/`/g, '\\`')
    .replace(/\$\{/g, '\\${')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');

function detectReactIdent(source) {
    if (!source || typeof source !== 'string') return null;
    const needle = '.createElement(';
    let pos = source.indexOf(needle);
    if (pos === -1) return null;
    const counts = new Map();
    const exclude = new Set(['document', '_document', 'doc', 'mainDocument', 'ownerDocument', 'treeAdapter']);
    while (pos !== -1) {
        let start = pos;
        while (start > 0 && isIdentifierChar(source[start - 1])) start--;
        if (start < pos && isIdentifierStart(source[start])) {
            const ident = source.slice(start, pos);
            if (!exclude.has(ident)) counts.set(ident, (counts.get(ident) || 0) + 1);
        }
        pos = source.indexOf(needle, pos + needle.length);
    }
    let bestName = null;
    let bestCount = 0;
    for (const [name, count] of counts.entries()) {
        if (count > bestCount) {
            bestName = name;
            bestCount = count;
        }
    }
    return bestCount >= 50 ? bestName : null;
}

function skipStringLiteral(source, startIndex, length) {
    let index = startIndex;
    const quote = source[index++];
    while (index < length) {
        const ch = source[index++];
        if (ch === '\\') {
            index += (source[index] === '\r' && source[index + 1] === '\n') ? 2 : 1;
            continue;
        }
        if (ch === quote) return index;
    }
    return length;
}

function skipRegexLiteral(source, startIndex, length) {
    let index = startIndex + 1;
    let inCharClass = false;
    while (index < length) {
        const ch = source[index++];
        if (ch === '\\') {
            index++;
            continue;
        }
        if (ch === '[' && !inCharClass) inCharClass = true;
        else if (ch === ']' && inCharClass) inCharClass = false;
        else if ((ch === '/' && !inCharClass) || ch === '\n') break;
    }
    while (index < length && ((source[index] >= 'a' && source[index] <= 'z') || (source[index] >= 'A' && source[index] <= 'Z'))) {
        index++;
    }
    return index;
}

function skipWhitespaceAndComments(source, startIndex, length) {
    let index = startIndex;
    while (index < length) {
        const ch = source[index];
        if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
            index++;
            continue;
        }
        if (ch === '/' && source[index + 1] === '/') {
            index += 2;
            while (index < length && source[index] !== '\n') index++;
            continue;
        }
        if (ch === '/' && source[index + 1] === '*') {
            index += 2;
            while (index < length && !(source[index] === '*' && source[index + 1] === '/')) index++;
            index += 2;
            continue;
        }
        break;
    }
    return index;
}

const CONCAT_INVALID_OPS = new Set([
    ';', '=', '+=', '-=', '*=', '/=', '%=', '<<=', '>>=', '>>>=', '&=', '|=', '^=',
    '==', '!=', '===', '!==', '<', '>', '<=', '>=', '=>', '&', '|', '^', '<<', '>>', '>>>'
]);

function createConcatTracker() {
    return { invalid: false, expectOperand: true, ternaryDepth: 0, curStart: -1, curEnd: -1, curStr: null, hasNonStr: false, parts: [] };
}

function resetConcatTracker(tracker) {
    tracker.invalid = false;
    tracker.expectOperand = true;
    tracker.curStart = -1;
    tracker.curEnd = -1;
    tracker.curStr = null;
    tracker.hasNonStr = false;
    tracker.parts = [];
}

function pushConcatPart(tracker) {
    if (tracker.curStart !== -1) {
        tracker.parts.push({
            start: tracker.curStart,
            end: tracker.curEnd,
            isStr: !tracker.hasNonStr && tracker.curStr !== null,
            strVal: tracker.curStr
        });
        tracker.curStart = -1;
        tracker.curEnd = -1;
        tracker.curStr = null;
        tracker.hasNonStr = false;
    }
}

function addConcatAtom(tracker, start, end, isStr, strVal) {
    if (!tracker || tracker.invalid) return;
    if (tracker.curStart === -1) {
        tracker.curStart = start;
        tracker.curEnd = end;
        if (isStr) {
            tracker.curStr = strVal;
            tracker.hasNonStr = false;
        } else {
            tracker.curStr = null;
            tracker.hasNonStr = true;
        }
    } else {
        tracker.curEnd = end;
        tracker.curStr = null;
        tracker.hasNonStr = true;
    }
    tracker.expectOperand = false;
}

function buildConcatTemplateData(tracker) {
    if (!tracker || tracker.invalid) return null;
    pushConcatPart(tracker);
    const parts = tracker.parts;
    if (parts.length < 2) return null;
    const firstStrIdx = parts.findIndex(p => p.isStr);
    if (firstStrIdx === -1) return null;
    const normalizedParts = [];
    if (firstStrIdx > 0) {
        normalizedParts.push({ start: parts[0].start, end: parts[firstStrIdx - 1].end, isStr: false, strVal: null });
    }
    for (let k = firstStrIdx; k < parts.length; k++) normalizedParts.push(parts[k]);
    if (!normalizedParts.some(p => !p.isStr)) return null;
    const start = normalizedParts[0].start;
    const end = normalizedParts[normalizedParts.length - 1].end;
    if (end - start > 800) return null;
    const quasis = [];
    const exprs = [];
    let curQuasi = '';
    for (const part of normalizedParts) {
        if (part.isStr) {
            curQuasi += part.strVal;
        } else {
            quasis.push(curQuasi);
            exprs.push({ start: part.start, end: part.end });
            curQuasi = '';
        }
    }
    quasis.push(curQuasi);
    if (exprs.length === 0 || exprs.length > 6) return null;
    return { start, end, quasis, exprs, isConcat: true };
}

function readOperatorOrPunctuator(source, index) {
    const c0 = source.charCodeAt(index);
    if (c0 !== c0) return '';
    const c1 = source.charCodeAt(index + 1);
    switch (c0) {
        case 61: // '='
            if (c1 === 61) return source.charCodeAt(index + 2) === 61 ? '===' : '==';
            if (c1 === 62) return '=>';
            return '=';
        case 33: // '!'
            if (c1 === 61) return source.charCodeAt(index + 2) === 61 ? '!==' : '!=';
            return '!';
        case 62: // '>'
            if (c1 === 62) {
                const c2 = source.charCodeAt(index + 2);
                if (c2 === 62) return source.charCodeAt(index + 3) === 61 ? '>>>=' : '>>>';
                if (c2 === 61) return '>>=';
                return '>>';
            }
            if (c1 === 61) return '>=';
            return '>';
        case 60: // '<'
            if (c1 === 60) return source.charCodeAt(index + 2) === 61 ? '<<=' : '<<';
            if (c1 === 61) return '<=';
            return '<';
        case 38: // '&'
            if (c1 === 38) return '&&';
            if (c1 === 61) return '&=';
            return '&';
        case 124: // '|'
            if (c1 === 124) return '||';
            if (c1 === 61) return '|=';
            return '|';
        case 63: // '?'
            if (c1 === 63) return '??';
            if (c1 === 46) return '?.';
            return '?';
        case 43: // '+'
            if (c1 === 43) return '++';
            if (c1 === 61) return '+=';
            return '+';
        case 45: // '-'
            if (c1 === 45) return '--';
            if (c1 === 61) return '-=';
            return '-';
        case 42: // '*'
            return c1 === 61 ? '*=' : '*';
        case 47: // '/'
            return c1 === 61 ? '/=' : '/';
        case 37: // '%'
            return c1 === 61 ? '%=' : '%';
        case 94: // '^'
            return c1 === 61 ? '^=' : '^';
        default:
            return source[index];
    }
}

function decodeJsStringBody(inner) {
    if (!inner || !inner.includes('\\')) return inner;
    return inner.replace(JS_ESCAPE_RE, (full, cpHex, uHex, xHex, ch) => {
        if (cpHex !== undefined) {
            const cp = parseInt(cpHex, 16);
            return cp <= 0x10FFFF ? String.fromCodePoint(cp) : full;
        }
        if (uHex !== undefined) return String.fromCharCode(parseInt(uHex, 16));
        if (xHex !== undefined) return String.fromCharCode(parseInt(xHex, 16));
        if (ch !== undefined) return SIMPLE_ESCAPES[ch] || ch;
        return '';
    });
}

function parseTemplateLiteral(source, startIndex, length, collect = false) {
    let index = startIndex + 1;
    let chunkStart = index;
    const quasis = collect ? [] : null;
    const exprs = collect ? [] : null;
    while (index < length) {
        const ch = source[index];
        if (ch === '\\') {
            index += (source[index + 1] === '\r' && source[index + 2] === '\n') ? 3 : 2;
            continue;
        }
        if (ch === '`') {
            if (collect) quasis.push(decodeJsStringBody(source.slice(chunkStart, index)));
            return { end: index + 1, quasis, exprs };
        }
        if (ch === '$' && source[index + 1] === '{') {
            if (collect) quasis.push(decodeJsStringBody(source.slice(chunkStart, index)));
            const exprStart = index;
            index += 2;
            let depth = 1;
            let prev = '{';
            while (index < length && depth > 0) {
                index = skipWhitespaceAndComments(source, index, length);
                if (index >= length) break;
                const tokenChar = source[index];
                if (tokenChar === '"' || tokenChar === "'") {
                    index = skipStringLiteral(source, index, length);
                    prev = 'STR';
                } else if (tokenChar === '`') {
                    index = parseTemplateLiteral(source, index, length, false).end;
                    prev = 'STR';
                } else if (tokenChar === '/' && REGEX_PRECEDERS.has(prev)) {
                    index = skipRegexLiteral(source, index, length);
                    prev = 'REG';
                } else if (isIdentifierStart(tokenChar)) {
                    const tokenStart = index++;
                    while (index < length && isIdentifierChar(source[index])) index++;
                    prev = source.slice(tokenStart, index);
                } else if (tokenChar >= '0' && tokenChar <= '9') {
                    while (index < length && /[0-9a-zA-Z_.]/.test(source[index])) index++;
                    prev = 'NUM';
                } else if (tokenChar === '{') {
                    depth++;
                    prev = '{';
                    index++;
                } else if (tokenChar === '}') {
                    depth--;
                    prev = '}';
                    index++;
                } else {
                    prev = readOperatorOrPunctuator(source, index);
                    index += prev.length || 1;
                }
            }
            if (collect) exprs.push({ start: exprStart, end: index });
            chunkStart = index;
            continue;
        }
        index++;
    }
    return { end: length, quasis, exprs };
}

function peekNextToken(source, startIndex, length) {
    const nextIndex = skipWhitespaceAndComments(source, startIndex, length);
    return nextIndex < length ? readOperatorOrPunctuator(source, nextIndex) : '';
}

function classifyStringSite(frame, prevToken, nextCh) {
    if (!frame || frame.inSkippedSubtree) return null;
    if (frame.type === 'ce' && frame.argIdx >= 2 && /^[,?:]$|^(&&|\|\||\?\?)$/.test(prevToken) && /^[,):]$/.test(nextCh)) {
        return { kind: 'ce-child', key: null, targetCe: frame };
    }
    if (frame.type === 'paren' && frame.inCeChild && /^[(?:]$|^(&&|\|\||\?\?)$/.test(prevToken) && (nextCh === ')' || nextCh === ':')) {
        return { kind: 'ce-child', key: null, targetCe: frame.ceOwner };
    }
    if (frame.type === 'bracket' && frame.inCeChild && /^[[?:,]$/.test(prevToken) && /^[,:\]]$/.test(nextCh)) {
        return { kind: 'ce-child', key: null, targetCe: frame.ceOwner };
    }
    if (frame.type === 'brace' && frame.curKey && /^[:?]$|^(&&|\|\||\?\?)$/.test(prevToken) && /^[,}:]$/.test(nextCh)) {
        if (frame.isCeProps && UI_PROP_KEYS.has(frame.curKey)) return { kind: 'ce-prop', key: frame.curKey, targetCe: null };
        if (!frame.isCeProps && OBJ_UI_PROP_KEYS.has(frame.curKey)) return { kind: 'obj-prop', key: frame.curKey, targetCe: null };
        if (!frame.isCeProps && frame.curKey === 'open') return { kind: 'review-state-prop', key: frame.curKey, targetCe: null };
    }
    return null;
}

function scanUiSites(source, reactIdent) {
    const length = source.length;
    const sites = [];
    const templateSites = [];
    const elementFrames = [];
    const objPropCandidates = [];
    const objTplCandidates = [];
    const comparedLiterals = new Set();
    const stack = [];
    let index = 0;
    let prevToken = '';
    let lastIdent = '';
    let afterDot = false;
    let prevWasMember = false;

    const top = () => (stack.length ? stack[stack.length - 1] : null);
    const stepToken = (token, nextIndex, nextIdent = '', wasMember = false) => {
        prevToken = token;
        lastIdent = nextIdent;
        afterDot = false;
        prevWasMember = wasMember;
        index = nextIndex;
    };
    const setBraceKey = (frame, key) => {
        frame.curKey = key;
        const eligible = !frame.inSkippedSubtree && (frame.isCeProps ? UI_PROP_KEYS.has(key) : OBJ_UI_PROP_KEYS.has(key));
        frame.keyEligible = eligible;
        if (eligible) {
            if (!frame.concat) frame.concat = createConcatTracker();
            else {
                resetConcatTracker(frame.concat);
                frame.concat.ternaryDepth = 0;
            }
        }
        if (!frame.isCeProps) {
            if (SCHEMA_SIBLING_KEYS.has(key)) frame.hasSchemaKey = true;
            else if (key === 'draft') frame.reviewMask |= 1;
            else if (key === 'merged') frame.reviewMask |= 2;
            else if (key === 'closed') frame.reviewMask |= 4;
        }
    };
    const finalizeCeArg = frame => {
        if (frame && frame.type === 'ce' && frame.argIdx >= 2 && !frame.curArgHasSlot) {
            frame.curArgHasSlot = true;
            frame.hasExprSlot = true;
            frame.childParts.push({ type: 'slot', text: '1' });
        }
    };
    const pushLiteralSite = (frame, siteClass, start, end, val) => {
        const site = { start, end, val, kind: siteClass.kind, key: siteClass.key };
        if (siteClass.kind === 'obj-prop' || siteClass.kind === 'review-state-prop') {
            (frame.pendingObjProps || (frame.pendingObjProps = [])).push(site);
            return;
        }
        sites.push(site);
        if (siteClass.kind === 'ce-child' && siteClass.targetCe) {
            siteClass.targetCe.hasLiteral = true;
            siteClass.targetCe.curArgHasSlot = true;
            siteClass.targetCe.childParts.push({ type: 'lit', site });
        }
    };

    const pushConcatSite = (frame, siteClass, concatData) => {
        if (!siteClass || !concatData) return;
        const templateSite = {
            start: concatData.start,
            end: concatData.end,
            kind: siteClass.kind,
            key: siteClass.key,
            quasis: concatData.quasis,
            exprs: concatData.exprs,
            isConcat: true
        };
        if (siteClass.kind === 'obj-prop') {
            (frame.pendingObjTpls || (frame.pendingObjTpls = [])).push(templateSite);
        } else {
            templateSites.push(templateSite);
            if (siteClass.kind === 'ce-child' && siteClass.targetCe) {
                siteClass.targetCe.curArgHasSlot = true;
                siteClass.targetCe.hasExprSlot = true;
                siteClass.targetCe.childParts.push({ type: 'slot', text: concatData.quasis.join('1') || '1' });
            }
        }
    };
    const isConcatEligibleFrame = frame => {
        if (!frame || frame.inSkippedSubtree) return false;
        if (frame.type === 'ce') return frame.argIdx >= 2;
        if (frame.type === 'paren' || frame.type === 'bracket') return Boolean(frame.inCeChild);
        if (frame.type === 'brace') return frame.keyEligible;
        return false;
    };
    const getConcatSiteClass = frame => {
        if (!isConcatEligibleFrame(frame)) return null;
        if (frame.type === 'ce') return { kind: 'ce-child', key: null, targetCe: frame };
        if (frame.type === 'paren' || frame.type === 'bracket') return { kind: 'ce-child', key: null, targetCe: frame.ceOwner };
        if (frame.type === 'brace') {
            return { kind: frame.isCeProps ? 'ce-prop' : 'obj-prop', key: frame.curKey, targetCe: null };
        }
        return null;
    };
    const finalizeFrameConcat = (frame, allowCollect = true) => {
        if (!frame?.concat) return;
        if (allowCollect && isConcatEligibleFrame(frame)) {
            const data = buildConcatTemplateData(frame.concat);
            if (data) pushConcatSite(frame, getConcatSiteClass(frame), data);
        }
        resetConcatTracker(frame.concat);
    };
    const feedFrameConcatAtom = (frame, start, end, isStr, strVal) => {
        if (!frame?.concat) return;
        if (!isConcatEligibleFrame(frame)) {
            frame.concat.invalid = true;
            return;
        }
        addConcatAtom(frame.concat, start, end, isStr, strVal);
    };

    while (index < length) {
        index = skipWhitespaceAndComments(source, index, length);
        if (index >= length) break;
        const ch = source[index];

        if (ch === '"' || ch === "'") {
            const start = index;
            const end = skipStringLiteral(source, index, length);
            const nextToken = peekNextToken(source, end, length);
            const nextCh = nextToken[0] || '';
            let decodedVal;
            const getDecoded = () => {
                if (decodedVal === undefined) {
                    decodedVal = end - start >= 2 ? decodeJsStringBody(source.slice(start + 1, end - 1)) : null;
                }
                return decodedVal;
            };
            if (
                prevToken === '===' || prevToken === '==' || prevToken === '!==' || prevToken === '!=' || prevToken === 'case'
                || nextToken === '===' || nextToken === '==' || nextToken === '!==' || nextToken === '!='
            ) {
                const comparedVal = getDecoded();
                if (comparedVal !== null) comparedLiterals.add(comparedVal);
            }
            const frame = top();
            let consumedAsKeyOrTag = false;
            if (frame && frame.type === 'brace' && nextCh === ':' && (prevToken === '{' || prevToken === ',')) {
                const key = getDecoded();
                if (key !== null) setBraceKey(frame, key);
                consumedAsKeyOrTag = true;
            } else if (frame && frame.type === 'ce' && frame.argIdx === 0 && !frame.tagSet) {
                const tag = (getDecoded() || '').toLowerCase();
                if (tag && SKIP_TAGS.has(tag)) {
                    frame.inSkippedSubtree = true;
                    if (tag === 'code') frame.collectFlatOnly = true;
                }
                frame.tagSet = true;
                consumedAsKeyOrTag = true;
            } else if (frame && !frame.inSkippedSubtree) {
                const siteClass = classifyStringSite(frame, prevToken, nextCh);
                const val = siteClass ? getDecoded() : null;
                if (val) pushLiteralSite(frame, siteClass, start, end, val);
            } else if (frame && frame.type === 'ce' && frame.collectFlatOnly && frame.argIdx >= 2 &&
                (prevToken === ',' || prevToken === '?' || prevToken === ':') && (nextCh === ',' || nextCh === ')')) {
                const val = getDecoded();
                if (val) {
                    frame.curArgHasSlot = true;
                    frame.childParts.push({ type: 'slot', text: val });
                }
            }
            if (!consumedAsKeyOrTag && frame?.concat) {
                if (!isConcatEligibleFrame(frame)) {
                    frame.concat.invalid = true;
                } else if (!frame.concat.invalid) {
                    const strVal = frame.concat.curStart === -1 ? (getDecoded() || '') : null;
                    addConcatAtom(frame.concat, start, end, true, strVal);
                }
            }
            stepToken('STR', end);
            continue;
        }
        if (ch === '`') {
            const start = index;
            const frame = top();
            const isTagged = prevToken === ')' || prevToken === ']'
                || (isIdentifierStart(prevToken[0] || '') && (prevWasMember || !NON_CALL_KEYWORDS.has(prevToken)));
            const mayCollect = Boolean(!isTagged && frame && !frame.inSkippedSubtree && !(frame.type === 'ce' && frame.argIdx === 0));
            const parsedTpl = parseTemplateLiteral(source, index, length, mayCollect);
            if (mayCollect) {
                const nextToken = peekNextToken(source, parsedTpl.end, length);
                const nextCh = nextToken[0] || '';
                if (parsedTpl.exprs.length === 0) {
                    const val = parsedTpl.quasis[0] || '';
                    if (
                        prevToken === '===' || prevToken === '==' || prevToken === '!==' || prevToken === '!=' || prevToken === 'case'
                        || nextToken === '===' || nextToken === '==' || nextToken === '!==' || nextToken === '!='
                    ) {
                        comparedLiterals.add(val);
                    }
                    const siteClass = val ? classifyStringSite(frame, prevToken, nextCh) : null;
                    if (siteClass) pushLiteralSite(frame, siteClass, start, parsedTpl.end, val);
                    feedFrameConcatAtom(frame, start, parsedTpl.end, true, val);
                } else {
                    if (frame?.concat) frame.concat.invalid = true;
                    const siteClass = classifyStringSite(frame, prevToken, nextCh);
                    if (siteClass) {
                        const templateSite = {
                            start,
                            end: parsedTpl.end,
                            kind: siteClass.kind,
                            key: siteClass.key,
                            quasis: parsedTpl.quasis,
                            exprs: parsedTpl.exprs
                        };
                        if (siteClass.kind === 'obj-prop') {
                            (frame.pendingObjTpls || (frame.pendingObjTpls = [])).push(templateSite);
                        } else {
                            templateSites.push(templateSite);
                            if (siteClass.kind === 'ce-child' && siteClass.targetCe) {
                                siteClass.targetCe.curArgHasSlot = true;
                                siteClass.targetCe.hasExprSlot = true;
                                siteClass.targetCe.childParts.push({ type: 'slot', text: parsedTpl.quasis.join('1') || '1' });
                            }
                        }
                    }
                }
            } else if (frame?.concat) {
                frame.concat.invalid = true;
            }
            stepToken('STR', parsedTpl.end);
            continue;
        }
        if (ch === '/' && REGEX_PRECEDERS.has(prevToken)) {
            const end = skipRegexLiteral(source, index, length);
            feedFrameConcatAtom(top(), index, end, false, null);
            stepToken('REG', end);
            continue;
        }
        if (isIdentifierStart(ch)) {
            const tokenStart = index++;
            while (index < length && isIdentifierChar(source[index])) index++;
            const ident = source.slice(tokenStart, index);
            const frame = top();
            let consumedAsKey = false;
            if (frame && frame.type === 'brace' && (prevToken === '{' || prevToken === ',') && peekNextToken(source, index, length) === ':') {
                setBraceKey(frame, ident);
                consumedAsKey = true;
            }
            if (!consumedAsKey && frame) {
                if (ident === 'in' || ident === 'instanceof') {
                    if (frame.concat) frame.concat.invalid = true;
                } else {
                    const isPrefixKw = ident === 'typeof' || ident === 'void' || ident === 'delete' || ident === 'await' || ident === 'yield' || ident === 'new';
                    feedFrameConcatAtom(frame, tokenStart, index, false, null);
                    if (isPrefixKw && frame.concat) frame.concat.expectOperand = true;
                }
            }
            stepToken(ident, index, afterDot ? `${lastIdent}.${ident}` : ident, afterDot);
            continue;
        }
        if (ch >= '0' && ch <= '9') {
            const numStart = index;
            while (index < length && /[0-9a-zA-Z_.]/.test(source[index])) index++;
            feedFrameConcatAtom(top(), numStart, index, false, null);
            stepToken('NUM', index);
            continue;
        }
        if (ch === '.') {
            afterDot = true;
            prevToken = '.';
            prevWasMember = false;
            const frame = top();
            if (frame?.concat) {
                addConcatAtom(frame.concat, index, index + 1, false, null);
                frame.concat.expectOperand = true;
            }
            index++;
            continue;
        }

        if (ch === '(') {
            const parentFrame = top();
            const inSkippedSubtree = Boolean(parentFrame?.inSkippedSubtree);
            const isCe = Boolean(reactIdent && lastIdent === `${reactIdent}.createElement`);
            if (isCe) {
                stack.push({
                    type: 'ce',
                    openPos: index,
                    argIdx: 0,
                    tagSet: false,
                    inSkippedSubtree,
                    collectFlatOnly: false,
                    childParts: [],
                    hasExprSlot: false,
                    hasLiteral: false,
                    curArgHasSlot: false,
                    flatText: '',
                    concat: createConcatTracker()
                });
            } else if (
                prevToken === ')' || prevToken === ']'
                || (isIdentifierStart(prevToken[0] || '') && (prevWasMember || !NON_CALL_KEYWORDS.has(prevToken)))
            ) {
                stack.push({ type: 'call', openPos: index, inSkippedSubtree, inCeChild: false, ceOwner: null, concat: null });
            } else {
                const inCeChild = Boolean(
                    parentFrame && ((parentFrame.type === 'ce' && parentFrame.argIdx >= 2) || parentFrame.inCeChild) && !inSkippedSubtree
                );
                stack.push({
                    type: 'paren',
                    openPos: index,
                    inSkippedSubtree,
                    inCeChild,
                    ceOwner: parentFrame?.type === 'ce' ? parentFrame : parentFrame?.ceOwner || null,
                    concat: inCeChild ? createConcatTracker() : null
                });
            }
            stepToken('(', index + 1);
            continue;
        }
        if (ch === ')') {
            const frame = top();
            if (frame && (frame.type === 'ce' || frame.type === 'call' || frame.type === 'paren')) {
                const nextTokAfterClose = peekNextToken(source, index + 1, length);
                const isMemberOrCall = nextTokAfterClose === '.' || nextTokAfterClose === '?.' || nextTokAfterClose === '(' || nextTokAfterClose === '[';
                if (frame.concat) finalizeFrameConcat(frame, !isMemberOrCall);
                if (frame.type === 'ce') finalizeCeArg(frame);
                stack.pop();
                if (frame.type === 'ce') {
                    frame.flatText = frame.childParts.map(part => (part.type === 'lit' ? part.site.val : part.text)).join('');
                    if (!frame.inSkippedSubtree && frame.childParts.length >= 2 && (frame.hasExprSlot || frame.argIdx >= 3) && frame.hasLiteral) {
                        elementFrames.push(frame);
                    }
                    const outer = top();
                    if (outer && outer.type === 'ce' && outer.argIdx >= 2 && !outer.curArgHasSlot) {
                        outer.curArgHasSlot = true;
                        outer.hasExprSlot = true;
                        outer.childParts.push({ type: 'slot', text: frame.flatText || '1', childCe: frame });
                    }
                }
                const outerFrame = top();
                if (outerFrame && frame.openPos !== undefined) {
                    feedFrameConcatAtom(outerFrame, frame.openPos, index + 1, false, null);
                }
            }
            stepToken(')', index + 1);
            continue;
        }
        if (ch === '{') {
            const parentFrame = top();
            const isCeProps = Boolean(parentFrame && parentFrame.type === 'ce' && parentFrame.argIdx === 1 && !parentFrame.inSkippedSubtree);
            const inSkippedSubtree = Boolean(parentFrame?.inSkippedSubtree);
            stack.push({
                type: 'brace',
                openPos: index,
                isCeProps,
                inSkippedSubtree,
                curKey: null,
                keyEligible: false,
                hasSchemaKey: false,
                reviewMask: 0,
                pendingObjProps: null,
                pendingObjTpls: null,
                concat: null
            });
            stepToken('{', index + 1);
            continue;
        }
        if (ch === '}') {
            const frame = top();
            if (frame && frame.type === 'brace') {
                if (frame.concat) finalizeFrameConcat(frame, true);
                stack.pop();
                if (!frame.isCeProps && (frame.pendingObjProps || frame.pendingObjTpls)) {
                    const isSchema = frame.hasSchemaKey;
                    const isReviewStateMap = frame.reviewMask === 7;
                    if (frame.pendingObjProps) {
                        for (const site of frame.pendingObjProps) {
                            if (site.kind === 'review-state-prop') {
                                if (isReviewStateMap) objPropCandidates.push(site);
                            } else if (!(isSchema && site.key === 'title')) {
                                objPropCandidates.push(site);
                            }
                        }
                    }
                    if (frame.pendingObjTpls) {
                        for (const templateSite of frame.pendingObjTpls) {
                            if (!(isSchema && templateSite.key === 'title')) objTplCandidates.push(templateSite);
                        }
                    }
                }
                const outerFrame = top();
                if (outerFrame && frame.openPos !== undefined) {
                    feedFrameConcatAtom(outerFrame, frame.openPos, index + 1, false, null);
                }
            }
            stepToken('}', index + 1);
            continue;
        }
        if (ch === '[') {
            const parentFrame = top();
            const inSkippedSubtree = Boolean(parentFrame?.inSkippedSubtree);
            const inCeChild = Boolean(
                parentFrame && ((parentFrame.type === 'ce' && parentFrame.argIdx >= 2) || parentFrame.inCeChild) && !inSkippedSubtree
            );
            stack.push({
                type: 'bracket',
                openPos: index,
                inSkippedSubtree,
                inCeChild,
                ceOwner: parentFrame?.type === 'ce' ? parentFrame : parentFrame?.ceOwner || null,
                concat: inCeChild ? createConcatTracker() : null
            });
            stepToken('[', index + 1);
            continue;
        }
        if (ch === ']') {
            const frame = top();
            if (frame?.type === 'bracket') {
                const nextTokAfterClose = peekNextToken(source, index + 1, length);
                const isMemberOrCall = nextTokAfterClose === '.' || nextTokAfterClose === '?.' || nextTokAfterClose === '(' || nextTokAfterClose === '[';
                if (frame.concat) finalizeFrameConcat(frame, !isMemberOrCall);
                stack.pop();
                const outerFrame = top();
                if (outerFrame && frame.openPos !== undefined) {
                    feedFrameConcatAtom(outerFrame, frame.openPos, index + 1, false, null);
                }
            }
            stepToken(']', index + 1);
            continue;
        }
        if (ch === ',') {
            const frame = top();
            if (frame?.concat) {
                finalizeFrameConcat(frame, true);
                frame.concat.ternaryDepth = 0;
            }
            if (frame?.type === 'ce') {
                finalizeCeArg(frame);
                frame.argIdx++;
                frame.curArgHasSlot = false;
            }
            if (frame?.type === 'brace') {
                frame.curKey = null;
                frame.keyEligible = false;
            }
            stepToken(',', index + 1);
            continue;
        }
        if (ch === '+' && source[index + 1] !== '+' && source[index + 1] !== '=') {
            const frame = top();
            if (frame?.concat && isConcatEligibleFrame(frame)) {
                if (!frame.concat.invalid && !frame.concat.expectOperand && frame.concat.curStart !== -1) {
                    pushConcatPart(frame.concat);
                    frame.concat.expectOperand = true;
                } else {
                    addConcatAtom(frame.concat, index, index + 1, false, null);
                    frame.concat.expectOperand = true;
                }
            }
            stepToken('+', index + 1);
            continue;
        }
        const token = readOperatorOrPunctuator(source, index);
        const nextIndex = index + (token.length || 1);
        const frame = top();
        if (frame?.concat) {
            if (token === '?') {
                frame.concat.ternaryDepth++;
                finalizeFrameConcat(frame, false);
            } else if (token === '&&') {
                finalizeFrameConcat(frame, false);
            } else if (token === ':') {
                const allowBranch = frame.type !== 'brace' || frame.concat.ternaryDepth > 0;
                if (frame.concat.ternaryDepth > 0) frame.concat.ternaryDepth--;
                finalizeFrameConcat(frame, allowBranch);
            } else if (token === '||' || token === '??') {
                finalizeFrameConcat(frame, false);
            } else if (CONCAT_INVALID_OPS.has(token)) {
                frame.concat.invalid = true;
            } else if (token === '-' && !frame.concat.expectOperand && frame.concat.parts.some(p => p.isStr)) {
                frame.concat.invalid = true;
            } else {
                addConcatAtom(frame.concat, index, nextIndex, false, null);
                if (token !== '++' && token !== '--') frame.concat.expectOperand = true;
            }
        }
        stepToken(token, nextIndex);
    }

    for (const site of objPropCandidates) {
        if (site.kind === 'review-state-prop' || !comparedLiterals.has(site.val)) sites.push(site);
    }
    for (const templateSite of objTplCandidates) templateSites.push(templateSite);
    sites.sort((a, b) => a.start - b.start);
    templateSites.sort((a, b) => a.start - b.start);
    return { sites, tplSites: templateSites, ceFrames: elementFrames };
}

function stripOuterParens(expr) {
    let inner = expr.trim();
    while (inner.startsWith('(') && inner.endsWith(')')) {
        let depth = 0;
        let matchedEnd = true;
        for (let i = 0; i < inner.length; i++) {
            const ch = inner[i];
            if (ch === '"' || ch === "'") {
                i = skipStringLiteral(inner, i, inner.length) - 1;
                continue;
            }
            if (ch === '(') depth++;
            else if (ch === ')') {
                depth--;
                if (depth === 0 && i < inner.length - 1) {
                    matchedEnd = false;
                    break;
                }
            }
        }
        if (!matchedEnd || depth !== 0) break;
        inner = inner.slice(1, -1).trim();
    }
    return inner;
}

function expandStringTernaryExpr(exprCode) {
    if (!exprCode || typeof exprCode !== 'string') return null;
    let inner = exprCode.trim();
    if (inner.startsWith('${') && inner.endsWith('}')) {
        inner = inner.slice(2, -1).trim();
    }
    inner = stripOuterParens(inner);
    const ternary = inner.match(/^(?:[^?]|\?\.)+\?\s*(["'])((?:\\.|(?!\1)[^\\])*)\1\s*:\s*(["'])((?:\\.|(?!\3)[^\\])*)\3\s*$/);
    if (!ternary) return null;
    return [decodeJsStringBody(ternary[2]), decodeJsStringBody(ternary[4])];
}

function isTechnicalTemplate(quasis) {
    const joined = quasis.join(' ');
    if (!/[a-zA-Z]{2,}/.test(joined)) return true;
    if (/(?:^|\s):root\b|\bvar\(--|calc\(|data-[a-z-]+=|[{}]|^(?:https?|file|vscode|plugin):\/\/|^CRON_TZ=/i.test(joined)) return true;
    if (/^[!a-z0-9_]+\(\$\{\}/i.test(quasis.join('${}').trim())) return true;
    return false;
}

function isEnglishPluralSuffixPair(pair) {
    if (!pair) return false;
    const [first, second] = pair;
    return (first === '' && (second === 's' || second === 'es')) || (second === '' && (first === 's' || first === 'es'));
}

function buildTemplateLookupKey(quasis, normalize) {
    return normalize(quasis.join('\u0001')).toLowerCase();
}

function renderTemplatePlan(plan, exprSources) {
    if (!plan || !Array.isArray(plan.s) || !Array.isArray(plan.o)) return null;
    if (plan.o.some(slotIdx => slotIdx < 0 || slotIdx >= exprSources.length)) return null;
    let output = '`';
    for (let i = 0; i < plan.o.length; i++) {
        output += escapeTemplateQuasi(plan.s[i]) + exprSources[plan.o[i]];
    }
    return output + escapeTemplateQuasi(plan.s[plan.o.length] || '') + '`';
}

function applyInnerEdits(source, rangeStart, rangeEnd, sortedEdits) {
    let lo = 0;
    let hi = sortedEdits.length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (sortedEdits[mid][0] < rangeStart) lo = mid + 1;
        else hi = mid;
    }
    let parts = null;
    let cursor = rangeStart;
    for (let i = lo; i < sortedEdits.length; i++) {
        const [start, end, replacement] = sortedEdits[i];
        if (start >= rangeEnd) break;
        if (end > rangeEnd || start < cursor) continue;
        if (!parts) parts = [];
        parts.push(source.slice(cursor, start), replacement);
        cursor = end;
    }
    if (!parts) return source.slice(rangeStart, rangeEnd);
    parts.push(source.slice(cursor, rangeEnd));
    return parts.join('');
}

function insertSortedEdit(sortedEdits, edit) {
    let lo = 0;
    let hi = sortedEdits.length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        const cur = sortedEdits[mid];
        if (cur[0] < edit[0] || (cur[0] === edit[0] && cur[1] > edit[1])) lo = mid + 1;
        else hi = mid;
    }
    sortedEdits.splice(lo, 0, edit);
}

function rewriteTemplateSite(templateSite, source, staticTemplateIndex, normalize, innerEdits) {
    if (!staticTemplateIndex || isTechnicalTemplate(templateSite.quasis)) return null;
    const rawExprSources = templateSite.exprs.map(expr => source.slice(expr.start, expr.end));
    const buildExprSources = () => {
        const patched = innerEdits && innerEdits.length > 0
            ? templateSite.exprs.map(expr => applyInnerEdits(source, expr.start, expr.end, innerEdits))
            : rawExprSources;
        return templateSite.isConcat ? patched.map(expr => `\${${expr}}`) : patched;
    };

    const lead = (templateSite.quasis[0] || '').match(/^\s*/)[0];
    const trail = (templateSite.quasis[templateSite.quasis.length - 1] || '').match(/\s*$/)[0];
    const applyTrim = code => (
        code && (lead || trail)
            ? '`' + escapeTemplateQuasi(lead) + code.slice(1, -1) + escapeTemplateQuasi(trail) + '`'
            : code
    );

    const lookupPlan = quasis => {
        const key = buildTemplateLookupKey(quasis, normalize);
        return key && Object.prototype.hasOwnProperty.call(staticTemplateIndex, key)
            ? staticTemplateIndex[key]
            : null;
    };

    const pluralPairs = rawExprSources.map(exprCode => {
        const pair = expandStringTernaryExpr(exprCode);
        return isEnglishPluralSuffixPair(pair) ? pair : null;
    });
    if (pluralPairs.some(Boolean)) {
        const buildFoldedQuasis = branchIdx => {
            const out = [templateSite.quasis[0]];
            for (let idx = 0; idx < templateSite.exprs.length; idx++) {
                if (pluralPairs[idx]) {
                    out[out.length - 1] += pluralPairs[idx][branchIdx] + templateSite.quasis[idx + 1];
                } else {
                    out.push(templateSite.quasis[idx + 1]);
                }
            }
            return out;
        };
        const plan0 = lookupPlan(buildFoldedQuasis(0));
        const plan1 = lookupPlan(buildFoldedQuasis(1));
        if (plan0 && plan1 && JSON.stringify(plan0) === JSON.stringify(plan1)) {
            const exprSources = buildExprSources();
            const keptExprSources = [];
            for (let idx = 0; idx < exprSources.length; idx++) {
                if (!pluralPairs[idx]) keptExprSources.push(exprSources[idx]);
            }
            return applyTrim(renderTemplatePlan(plan0, keptExprSources));
        }
    }

    const plan = lookupPlan(templateSite.quasis);
    return plan ? applyTrim(renderTemplatePlan(plan, buildExprSources())) : null;
}

function applyFragmentNodeReplacement(val, rule, translator) {
    for (const replacement of rule.replacements) {
        const match = val.match(replacement.matchRe);
        if (!match) continue;
        let output = replacement.replace;
        for (let groupIndex = match.length - 1; groupIndex >= 1; groupIndex--) {
            let groupVal = match[groupIndex] ?? '';
            if (groupVal && (replacement.formatAll || replacement.formatGroupSet?.has(groupIndex)) && typeof translator.formatDuration === 'function') {
                groupVal = translator.formatDuration(groupVal) || groupVal;
            }
            output = output.split('$' + groupIndex).join(groupVal);
        }
        return output;
    }
    return null;
}

function collectElementLiteralSites(ceFrame, includeNested = false, out = []) {
    for (const part of ceFrame.childParts) {
        if (part.type === 'lit') {
            out.push(part.site);
        } else if (includeNested && part.childCe && !part.childCe.inSkippedSubtree) {
            collectElementLiteralSites(part.childCe, true, out);
        }
    }
    return out;
}

function rewriteBundleSource(source, translator, config = {}) {
    const startTime = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const reactIdent = detectReactIdent(source);
    if (!reactIdent || !translator) {
        return {
            code: source,
            stats: { reactIdent: reactIdent || null, rewrittenSites: 0, fragmentSites: 0, templateSites: 0, uniqueOriginals: 0, elapsedMs: 0 }
        };
    }

    const { sites, tplSites: templateSites, ceFrames: elementFrames } = scanUiSites(source, reactIdent);
    const normalize = typeof translator.norm === 'function'
        ? translator.norm
        : (str => String(str || '').replace(/[\s\u00A0\u2009\u202F]+/g, ' ').trim());
    const lowerExclude = new Set((config?.lowerWordsExclude || []).map(word => String(word).toLowerCase()));
    const staticTemplateIndex = config?.staticTemplateIndex || null;
    const protectedAttrsMap = new Map();
    for (const [attrName, vals] of Object.entries(config?.protectedAttrs || {})) {
        if (Array.isArray(vals) && vals.length > 0) {
            protectedAttrsMap.set(attrName.toLowerCase(), new Set(vals.map(v => String(v))));
        }
    }
    const contextOverrideMap = new Map();
    for (const rule of config?.contextOverrides || []) {
        if (rule && rule.kind && rule.match && rule.replace) {
            contextOverrideMap.set(`${rule.kind}\0${rule.key || ''}\0${rule.match}`, rule.replace);
        }
    }
    const fragmentRules = (config?.fragmentPatterns || [])
        .filter(rule => rule && !rule.containerSelector && rule.containerPattern)
        .map(rule => ({
            containerRe: new RegExp(rule.containerPattern, 'i'),
            matchNested: Boolean(rule.matchNested),
            replacements: (rule.nodeReplacements || []).map(replacement => ({
                matchRe: new RegExp(replacement.match, 'i'),
                replace: replacement.replace,
                formatAll: replacement.formatGroups === true,
                formatGroupSet: Array.isArray(replacement.formatGroups) ? new Set(replacement.formatGroups) : null
            }))
        }));

    let fragmentSites = 0;
    let rewrittenTemplateSites = 0;
    if (fragmentRules.length > 0) {
        for (const ceFrame of elementFrames) {
            const simText = normalize(ceFrame.flatText);
            const strippedSim = normalize(ceFrame.flatText.replace(/^1+(?=[A-Za-z])/, ''));
            const matchingRules = simText
                ? fragmentRules.filter(rule => rule.containerRe.test(simText) || (strippedSim !== simText && rule.containerRe.test(strippedSim)))
                : [];
            if (matchingRules.length === 0) continue;

            let directLiterals = null;
            let nestedLiterals = null;
            for (const rule of matchingRules) {
                const targets = rule.matchNested
                    ? (nestedLiterals || (nestedLiterals = collectElementLiteralSites(ceFrame, true)))
                    : (directLiterals || (directLiterals = collectElementLiteralSites(ceFrame, false)));
                for (const site of targets) {
                    if (site.handledByFragment) continue;
                    const replacedVal = applyFragmentNodeReplacement(site.val, rule, translator);
                    if (replacedVal !== null && replacedVal !== site.val) {
                        site.fragmentReplacement = replacedVal;
                        site.handledByFragment = true;
                        fragmentSites++;
                    }
                }
            }
        }
    }

    const edits = [];
    const uniqueOriginals = new Set();
    for (const site of sites) {
        let replacementText = null;
        if (site.handledByFragment) {
            replacementText = site.fragmentReplacement;
        } else if (/[a-zA-Z]/.test(site.val)) {
            const trimmedVal = site.val.trim();
            if (site.key && protectedAttrsMap.get(String(site.key).toLowerCase())?.has(trimmedVal)) continue;
            if (site.kind === 'obj-prop') {
                if (lowerExclude.has(trimmedVal.toLowerCase()) || (!OBJ_STRICT_KEYS.has(site.key) && /^[a-z0-9_-]+$/.test(trimmedVal))) continue;
            }
            const overrideTrans = contextOverrideMap.get(`${site.kind}\0${site.key || ''}\0${trimmedVal}`)
                || contextOverrideMap.get(`${site.kind}\0\0${trimmedVal}`);
            const translated = overrideTrans || translator.translateString(site.val);
            if (translated && translated !== site.val) {
                replacementText = site.val.match(/^\s*/)[0] + translated + site.val.match(/\s*$/)[0];
            }
        }
        if (replacementText !== null && replacementText !== site.val) {
            edits.push([site.start, site.end, serializeJsString(replacementText)]);
            uniqueOriginals.add(site.val);
        }
    }
    const sortedEdits = edits.slice().sort((a, b) => a[0] - b[0] || b[1] - a[1]);
    const orderedTemplateSites = templateSites.length > 1
        ? templateSites.slice().sort((a, b) => (a.end - a.start) - (b.end - b.start))
        : templateSites;
    for (const templateSite of orderedTemplateSites) {
        const rewrittenTemplate = rewriteTemplateSite(templateSite, source, staticTemplateIndex, normalize, sortedEdits);
        if (rewrittenTemplate) {
            const tplEdit = [templateSite.start, templateSite.end, rewrittenTemplate];
            edits.push(tplEdit);
            insertSortedEdit(sortedEdits, tplEdit);
            uniqueOriginals.add(templateSite.quasis.join('${}'));
            rewrittenTemplateSites++;
        }
    }
    edits.sort((a, b) => a[0] - b[0] || b[1] - a[1]);

    const parts = [];
    let cursor = 0;
    let appliedEdits = 0;
    for (const [start, end, replacement] of edits) {
        if (start < cursor) continue;
        parts.push(source.slice(cursor, start), replacement);
        cursor = end;
        appliedEdits++;
    }
    parts.push(
        source.slice(cursor),
        '\n;try{if(typeof document!=="undefined"&&document.documentElement)document.documentElement.dataset.agL10nBundle="1";}catch(e){}\n'
    );

    const endTime = typeof performance !== 'undefined' ? performance.now() : Date.now();
    return {
        code: parts.join(''),
        stats: {
            reactIdent,
            rewrittenSites: appliedEdits,
            fragmentSites,
            templateSites: rewrittenTemplateSites,
            uniqueOriginals: uniqueOriginals.size,
            elapsedMs: Math.round((endTime - startTime) * 10) / 10
        }
    };
}

module.exports = {
    detectReactIdent,
    rewriteBundleSource,
    isTechnicalTemplate,
    UI_PROP_KEYS,
    OBJ_UI_PROP_KEYS,
    SKIP_TAGS,
    SCHEMA_SIBLING_KEYS
};
