const { normalizeText } = require('./runtime/translator');

const SLOT_PLACEHOLDER_RE = /\{(#?)(\d+)\}/g;
const TEMPLATE_SLOT_RE = /\{([#~?]?)(\d+)\}/g;
const ZH_SLOT_RE = /\{(\d+)\}/g;
const PLURAL_WORD_RE = /([A-Za-z]+)\(s\)/g;
const PLURAL_PHRASE_RE = /([A-Za-z]+(?:\s+[A-Za-z]+)*)\(s\)/g;
const PLURAL_PHRASE_TEST_RE = /\b[A-Za-z]+\(s\)/;
const FLEX_PUNCT_RE = /(\.\.\.|…|\s+|["“”]|['’])/g;
const NUMERIC_GROUP_RE = /^\((?:\\d\+(?:\(\?:\\\.\\d\+\)\?|\\\+\?)?|\[\\d[.,\\]+\]\+)\)$/;

const escapeRegExp = str => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function escapeNormalizedText(text) {
    if (!text) return '';
    return escapeRegExp(
        text
            .replace(/[\s\u00A0\u2009\u202F]+/g, ' ')
            .replace(/['\u2018\u2019\u02bc]/g, "'")
            .replace(/["\u201c\u201d]/g, '"')
            .replace(/…/g, '...')
    );
}

function escapeFlexibleText(text) {
    if (!text) return '';
    return text.split(FLEX_PUNCT_RE).map(token => {
        if (!token) return '';
        if (token === '...' || token === '…') return '(?:\\.\\.\\.|…)';
        if (/^\s+$/.test(token)) return '\\s+';
        if (token === '"' || token === '“' || token === '”') return '[“”"]';
        if (token === "'" || token === '’') return "['’]";
        return escapeRegExp(token);
    }).join('');
}

function compileSegmentBody(coreText, { forContainer }) {
    let output = '';
    let lastIndex = 0;
    for (const match of coreText.matchAll(PLURAL_PHRASE_RE)) {
        if (match.index > lastIndex) output += escapeFlexibleText(coreText.slice(lastIndex, match.index));
        const phraseRe = escapeFlexibleText(match[1]);
        // 容器整句在静态三元并列扫描时可能呈现 `wordwords` 拼接形态
        output += forContainer ? `(?:${phraseRe}(?:s|${phraseRe}s)?)` : `${phraseRe}(?:s)?`;
        lastIndex = match.index + match[0].length;
    }
    if (lastIndex < coreText.length) output += escapeFlexibleText(coreText.slice(lastIndex));
    return output;
}

function buildTemplateLookupKey(quasis, normFn = normalizeText) {
    if (!Array.isArray(quasis) || quasis.length === 0) return '';
    return normFn(quasis.join('\u0001')).toLowerCase();
}

function compileTemplateSegment(segment) {
    let output = '';
    let lastIndex = 0;
    for (const match of segment.matchAll(PLURAL_WORD_RE)) {
        if (match.index > lastIndex) output += escapeNormalizedText(segment.slice(lastIndex, match.index));
        output += `${escapeRegExp(match[1])}(?:s)?`;
        lastIndex = match.index + match[0].length;
    }
    if (lastIndex < segment.length) output += escapeNormalizedText(segment.slice(lastIndex));
    return output;
}

function parseTemplateEntry(enTemplate, zhTemplate) {
    if (typeof enTemplate !== 'string' || !enTemplate.trim()) {
        throw new Error('模板英文键必须为非空字符串');
    }
    if (typeof zhTemplate !== 'string' || !zhTemplate.trim()) {
        throw new Error(`模板 "${enTemplate}" 缺少有效中文译文`);
    }

    const segments = [];
    const slots = [];
    let lastIndex = 0;
    for (const match of enTemplate.matchAll(TEMPLATE_SLOT_RE)) {
        segments.push(enTemplate.slice(lastIndex, match.index));
        const mod = match[1];
        const idx = Number(match[2]);
        const kind = mod === '#' ? 'num' : (mod === '~' ? 'trans' : (mod === '?' ? 'safe' : 'raw'));
        slots.push({ kind, idx });
        lastIndex = match.index + match[0].length;
    }
    segments.push(enTemplate.slice(lastIndex));

    if (slots.length === 0) {
        throw new Error(`模板 "${enTemplate}" 至少需要一个槽位 ({0})`);
    }
    for (let i = 0; i < slots.length; i++) {
        if (slots[i].idx !== i) {
            throw new Error(`模板 "${enTemplate}" 槽位编号必须按 {0}..{${slots.length - 1}} 顺序连续`);
        }
    }

    const zhSegments = [];
    const zhOrder = [];
    let zhLast = 0;
    for (const match of zhTemplate.matchAll(ZH_SLOT_RE)) {
        const idx = Number(match[1]);
        if (idx < 0 || idx >= slots.length) {
            throw new Error(`模板 "${enTemplate}" 中文译文引用了越界槽位 {${idx}}`);
        }
        zhSegments.push(zhTemplate.slice(zhLast, match.index));
        zhOrder.push(idx);
        zhLast = match.index + match[0].length;
    }
    zhSegments.push(zhTemplate.slice(zhLast));

    return { segments, slots, zhSegments, zhOrder };
}

function compileTemplateEntry(enTemplate, zhTemplate) {
    const { segments, slots, zhSegments, zhOrder } = parseTemplateEntry(enTemplate, zhTemplate);
    let pattern = '^';
    const rawGroups = [];
    const safeGroups = [];

    for (let i = 0; i < segments.length; i++) {
        pattern += compileTemplateSegment(segments[i]);
        if (i < slots.length) {
            const slot = slots[i];
            const groupNum = i + 1;
            const isTrailingOpen = i === slots.length - 1 && segments[i + 1] === '';
            if (slot.kind === 'num') {
                pattern += '(\\d+)';
                rawGroups.push(groupNum);
            } else {
                pattern += isTrailingOpen ? '(.+)' : '(.+?)';
                if (slot.kind === 'raw') rawGroups.push(groupNum);
                else if (slot.kind === 'safe') safeGroups.push(groupNum);
            }
        }
    }
    pattern += '$';
    new RegExp(pattern, 'i');

    const replacement = zhTemplate.replace(ZH_SLOT_RE, (_, num) => `$${Number(num) + 1}`);
    const rule = { pattern, replacement };
    if (rawGroups.length > 0) rule.rawGroups = rawGroups;
    if (safeGroups.length > 0) rule.safeGroups = safeGroups;

    const fixedChunks = [];
    for (const seg of segments) {
        const pieces = seg.replace(PLURAL_WORD_RE, '|$1|').split('|');
        for (const piece of pieces) {
            const chunk = normalizeText(piece).replace(/^[^a-zA-Z0-9]+|[^a-zA-Z0-9]+$/g, '').trim();
            if (chunk.length >= 5 && /[a-zA-Z]{4,}/.test(chunk) && !fixedChunks.includes(chunk)) {
                fixedChunks.push(chunk);
            }
        }
    }

    return {
        sourceKey: enTemplate,
        segments,
        slots,
        zhSegments,
        zhOrder,
        fixedChunks,
        rule,
        isStaticEligible: slots.every(slot => slot.kind === 'raw' || slot.kind === 'num')
    };
}

function readQuantifier(str, pos) {
    const ch = str[pos];
    if (ch === '?' || ch === '*') {
        const end = str[pos + 1] === '?' ? pos + 2 : pos + 1;
        return { end, minCount: 0, maxCount: ch === '?' ? 1 : Infinity, isOptional: true };
    }
    if (ch === '+') {
        const end = str[pos + 1] === '?' ? pos + 2 : pos + 1;
        return { end, minCount: 1, maxCount: Infinity, isOptional: false };
    }
    if (ch === '{') {
        const m = str.slice(pos).match(/^\{(\d+)(?:,(\d*))?\}\??/);
        if (m) {
            const minCount = Number(m[1]);
            const maxCount = m[2] === undefined ? minCount : (m[2] === '' ? Infinity : Number(m[2]));
            return { end: pos + m[0].length, minCount, maxCount, isOptional: minCount === 0 };
        }
    }
    return { end: pos, minCount: 1, maxCount: 1, isOptional: false };
}

function splitTopLevelAlt(inner) {
    const parts = [];
    let depth = 0;
    let start = 0;
    for (let i = 0; i < inner.length; i++) {
        if (inner[i] === '\\') {
            i++;
            continue;
        }
        if (inner[i] === '[') {
            i++;
            while (i < inner.length && inner[i] !== ']') {
                if (inner[i] === '\\') i++;
                i++;
            }
            continue;
        }
        if (inner[i] === '(') depth++;
        else if (inner[i] === ')') depth--;
        else if (inner[i] === '|' && depth === 0) {
            parts.push(inner.slice(start, i));
            start = i + 1;
        }
    }
    parts.push(inner.slice(start));
    return parts;
}

function measureLiteralBranch(branch) {
    let len = 0;
    let i = 0;
    while (i < branch.length) {
        const ch = branch[i];
        if (ch === '\\') {
            const next = branch[i + 1] || '';
            if (!next || 'dwDSWbB'.includes(next)) return null;
            const q = readQuantifier(branch, i + 2);
            if (next === 's') {
                if (!q.isOptional) len += q.minCount;
                i = q.end;
                continue;
            }
            if (q.end > i + 2 && !q.isOptional && q.minCount !== q.maxCount) return null;
            len += q.isOptional ? 0 : q.minCount;
            i = q.end;
            continue;
        }
        if (ch === '[' || ch === '(' || ch === ')' || ch === '+' || ch === '*' || ch === '?' || ch === '{' || ch === '}') {
            return null;
        }
        const q = readQuantifier(branch, i + 1);
        if (q.end > i + 1) {
            if (ch === '.') return null;
            if (q.isOptional) {
                i = q.end;
                continue;
            }
            if (q.minCount !== q.maxCount) return null;
            len += q.minCount;
            i = q.end;
            continue;
        }
        len += 1;
        i++;
    }
    return len;
}

function calcRuleSpecificity(pattern) {
    const body = String(pattern || '').replace(/^\^|\$$/g, '');
    let literalLen = 0;
    let numSlots = 0;
    let openSlots = 0;
    let i = 0;

    while (i < body.length) {
        if (body[i] === '\\') {
            const next = body[i + 1] || '';
            const atomEnd = i + (next ? 2 : 1);
            const q = readQuantifier(body, atomEnd);
            if (next === 's') {
                if (!q.isOptional) literalLen += q.minCount;
            } else if (!'dwDSWbB'.includes(next)) {
                if (!q.isOptional) literalLen += q.minCount;
            }
            i = q.end;
            continue;
        }
        if (body[i] === '[') {
            let j = i + 1;
            while (j < body.length) {
                if (body[j] === '\\') {
                    j += 2;
                    continue;
                }
                if (body[j] === ']') {
                    j++;
                    break;
                }
                j++;
            }
            const charClass = body.slice(i, j);
            const q = readQuantifier(body, j);
            if (q.end === j && !charClass.startsWith('[^')) literalLen += 1;
            i = q.end;
            continue;
        }
        if (body[i] === '(') {
            let depth = 1;
            let j = i + 1;
            while (j < body.length && depth > 0) {
                if (body[j] === '\\') {
                    j += 2;
                    continue;
                }
                if (body[j] === '[') {
                    j++;
                    while (j < body.length) {
                        if (body[j] === '\\') {
                            j += 2;
                            continue;
                        }
                        if (body[j] === ']') {
                            j++;
                            break;
                        }
                        j++;
                    }
                    continue;
                }
                if (body[j] === '(') depth++;
                else if (body[j] === ')') depth--;
                j++;
            }
            const group = body.slice(i, j);
            const q = readQuantifier(body, j);
            if (
                group.startsWith('(?=')
                || group.startsWith('(?!')
                || group.startsWith('(?<=')
                || group.startsWith('(?<!')
            ) {
                i = q.end;
                continue;
            }
            if (NUMERIC_GROUP_RE.test(group)) {
                if (!q.isOptional) numSlots++;
                i = q.end;
                continue;
            }
            if (group === '(?:\\.\\.\\.|…)' || group === '(?:\\.{3}|…)') {
                if (!q.isOptional) literalLen += 3 * q.minCount;
                i = q.end;
                continue;
            }
            const isNonCapturing = group.startsWith('(?:');
            if (q.isOptional) {
                if (!isNonCapturing) {
                    const inner = group.slice(1, -1);
                    const branches = splitTopLevelAlt(inner);
                    if (branches.some(branch => measureLiteralBranch(branch) === null)) {
                        openSlots++;
                    }
                }
                i = q.end;
                continue;
            }
            if (group === '(.+?)' || group === '(.+)' || group === '(.*)') {
                openSlots++;
                i = q.end;
                continue;
            }
            const inner = isNonCapturing ? group.slice(3, -1) : group.slice(1, -1);
            const branches = splitTopLevelAlt(inner);
            const lens = branches.map(measureLiteralBranch);
            if (lens.length > 0 && lens.every(len => len !== null)) {
                literalLen += Math.min(...lens) * q.minCount;
            } else {
                openSlots++;
            }
            i = q.end;
            continue;
        }
        if ('+*?{}|'.includes(body[i])) {
            i++;
            continue;
        }
        const q = readQuantifier(body, i + 1);
        if (body[i] !== '.' && !q.isOptional) {
            literalLen += q.minCount;
        }
        i = q.end;
    }
    return { literalLen, numSlots, openSlots };
}

function compileAndMergeRules(templatesObj, rawRules) {
    const templateEntries = templatesObj && typeof templatesObj === 'object' && !Array.isArray(templatesObj)
        ? Object.entries(templatesObj).map(([enTpl, zhTpl]) => compileTemplateEntry(enTpl, zhTpl))
        : [];
    const regexList = Array.isArray(rawRules) ? rawRules : [];

    const tagged = [
        ...templateEntries.map((entry, idx) => ({
            rule: entry.rule,
            ...calcRuleSpecificity(entry.rule.pattern),
            srcIdx: idx,
            sourceRank: 1
        })),
        ...regexList.map((rule, idx) => ({
            rule,
            ...calcRuleSpecificity(rule.pattern),
            srcIdx: idx,
            sourceRank: 0
        }))
    ];

    tagged.sort((a, b) => (
        (b.literalLen - a.literalLen)
        || (b.numSlots - a.numSlots)
        || (a.openSlots - b.openSlots)
        || (a.sourceRank - b.sourceRank)
        || (a.srcIdx - b.srcIdx)
    ));

    return {
        templateEntries,
        mergedRules: tagged.map(item => item.rule)
    };
}

function expandSegmentPluralVariants(segment) {
    const matches = Array.from(segment.matchAll(PLURAL_WORD_RE));
    if (matches.length === 0 || matches.length > 4) {
        return [segment.replace(PLURAL_WORD_RE, '$1')];
    }
    let variants = [''];
    let lastIndex = 0;
    for (const match of matches) {
        const prefix = segment.slice(lastIndex, match.index);
        const word = match[1];
        const nextVariants = [];
        for (const v of variants) {
            nextVariants.push(v + prefix + word);
            nextVariants.push(v + prefix + word + 's');
        }
        variants = nextVariants;
        lastIndex = match.index + match[0].length;
    }
    const tail = segment.slice(lastIndex);
    return variants.map(v => v + tail);
}

function buildStaticTemplateIndex(templateEntries) {
    const index = Object.create(null);
    for (const entry of templateEntries || []) {
        if (!entry || !entry.isStaticEligible) continue;
        const plan = { s: entry.zhSegments, o: entry.zhOrder };
        const segVariants = entry.segments.map(expandSegmentPluralVariants);
        let combos = [[]];
        for (const opts of segVariants) {
            const nextCombos = [];
            for (const combo of combos) {
                for (const opt of opts) {
                    nextCombos.push([...combo, opt]);
                }
            }
            combos = nextCombos;
            if (combos.length > 32) break;
        }
        if (combos.length > 32) combos = [entry.segments.map(seg => seg.replace(PLURAL_WORD_RE, '$1'))];
        for (const quasis of combos) {
            const key = buildTemplateLookupKey(quasis);
            if (key && !Object.prototype.hasOwnProperty.call(index, key)) {
                index[key] = plan;
            }
        }
    }
    return index;
}

function parseSlotTemplate(template, label) {
    if (typeof template !== 'string' || !template.trim()) {
        throw new Error(`槽位模板 ${label} 必须为非空字符串`);
    }
    let body = template;
    const wildStart = body.startsWith('{*}');
    if (wildStart) body = body.slice(3);
    const wildEnd = body.endsWith('{*}');
    if (wildEnd) body = body.slice(0, -3);
    if (body.includes('{*}')) {
        throw new Error(`槽位模板 ${label} 中的 {*} 只能出现在开头或结尾: ${template}`);
    }

    const segments = [];
    const slots = [];
    let lastIndex = 0;
    for (const match of body.matchAll(SLOT_PLACEHOLDER_RE)) {
        segments.push(body.slice(lastIndex, match.index));
        slots.push({ isNum: match[1] === '#', idx: Number(match[2]) });
        lastIndex = match.index + match[0].length;
    }
    segments.push(body.slice(lastIndex));
    return { wildStart, wildEnd, segments, slots };
}

function validateTemplatePair(enTemplate, enParsed, zhParsed) {
    if (enParsed.wildStart !== zhParsed.wildStart || enParsed.wildEnd !== zhParsed.wildEnd) {
        throw new Error(`槽位模板 "${enTemplate}" 中英文 {*} 头尾通配位置不一致`);
    }
    if (enParsed.slots.length === 0) {
        throw new Error(`槽位模板 "${enTemplate}" 至少需要一个槽位 ({0})`);
    }
    if (enParsed.slots.length !== zhParsed.slots.length) {
        throw new Error(`槽位模板 "${enTemplate}" 中英文槽位数量不一致`);
    }
    for (let i = 0; i < enParsed.slots.length; i++) {
        const enSlot = enParsed.slots[i];
        const zhSlot = zhParsed.slots[i];
        if (enSlot.idx !== i || zhSlot.idx !== i || enSlot.isNum !== zhSlot.isNum) {
            throw new Error(`槽位模板 "${enTemplate}" 槽位编号必须按 {0}..{${enParsed.slots.length - 1}} 顺序对齐且类型一致`);
        }
    }
}

function formatSegmentPattern(segment, allowTrailingPluralS = false) {
    const core = segment.trim();
    if (!core) return '\\s*';
    const lead = /^\s/.test(segment) ? '\\s*' : '';
    const trail = /\s$/.test(segment) ? '\\s*' : '';
    return `${lead}${compileSegmentBody(core, { forContainer: true })}${allowTrailingPluralS ? 's?' : ''}${trail}`;
}

function formatSlotPattern(slot, isTrailingOpen) {
    if (slot.isNum) return '\\d+';
    return isTrailingOpen ? '.+' : '.+?';
}

function buildContainerPattern(enParsed, zhParsed) {
    const hasAsymmetricEmptySegment = enParsed.segments.some(
        (seg, index) => Boolean(seg.trim()) !== Boolean(zhParsed.segments[index].trim())
    );
    const wrapAnchors = body => `^${enParsed.wildStart ? '.*' : ''}${body}${enParsed.wildEnd ? '.*' : ''}$`;

    // 某段译文为空时若逐段独立二选一，英文前缀可配空尾越界匹配；将英中两分支整体隔离并允许 DOM 翻译中间态
    if (hasAsymmetricEmptySegment) {
        const buildWholeBranch = isZhSide => {
            const parts = [];
            for (let i = 0; i < enParsed.segments.length; i++) {
                const enSeg = enParsed.segments[i];
                const zhSeg = zhParsed.segments[i];
                const segment = isZhSide ? zhSeg : enSeg;
                const core = segment.trim();
                const hasPlural = PLURAL_PHRASE_TEST_RE.test(enSeg);
                if (isZhSide && !core && enSeg.trim()) {
                    parts.push(`(?:${formatSegmentPattern(enSeg)})?`);
                } else if (!core) {
                    parts.push('\\s*');
                } else {
                    parts.push(formatSegmentPattern(segment, isZhSide && hasPlural));
                }
                if (i < enParsed.slots.length) {
                    const nextSeg = isZhSide ? zhParsed.segments[i + 1] : enParsed.segments[i + 1];
                    const isTrailingOpen = i === enParsed.slots.length - 1 && !nextSeg.trim() && !enParsed.wildEnd;
                    parts.push(formatSlotPattern(enParsed.slots[i], isTrailingOpen));
                }
            }
            return parts.join('');
        };
        return wrapAnchors(`(?:${buildWholeBranch(false)}|${buildWholeBranch(true)})`);
    }

    const parts = [];
    for (let i = 0; i < enParsed.segments.length; i++) {
        const enSeg = enParsed.segments[i];
        const zhSeg = zhParsed.segments[i];
        const hasPlural = PLURAL_PHRASE_TEST_RE.test(enSeg);
        if (!enSeg.trim() && !zhSeg.trim()) {
            parts.push('\\s*');
        } else {
            parts.push(`(?:${formatSegmentPattern(enSeg)}|${formatSegmentPattern(zhSeg, hasPlural)})`);
        }
        if (i < enParsed.slots.length) {
            const isTrailingOpen = i === enParsed.slots.length - 1
                && !enParsed.segments[i + 1].trim()
                && !zhParsed.segments[i + 1].trim()
                && !enParsed.wildEnd;
            parts.push(formatSlotPattern(enParsed.slots[i], isTrailingOpen));
        }
    }
    return wrapAnchors(parts.join(''));
}

function buildEdgeWhitespace(enHasWs, zhHasWs, absorbFallbackWs, allocGroup) {
    if (enHasWs && zhHasWs) return { regex: '(\\s*)', output: `$${allocGroup()}` };
    if (!enHasWs && zhHasWs) return { regex: absorbFallbackWs ? '\\s*' : '', output: ' ' };
    return { regex: (enHasWs || absorbFallbackWs) ? '\\s*' : '', output: '' };
}

function buildNodeReplacements(enParsed, zhParsed) {
    const replacements = [];
    const optionalMatches = new Set();
    let needsPluralS = false;

    for (let i = 0; i < enParsed.segments.length; i++) {
        const enSeg = enParsed.segments[i];
        const zhSeg = zhParsed.segments[i];
        const enCore = enSeg.trim();
        const zhCore = zhSeg.trim();
        if (!enCore) continue;

        const enLead = /^\s/.test(enSeg);
        const enTrail = /\s$/.test(enSeg);
        const zhLead = /^\s/.test(zhSeg);
        const zhTrail = /\s$/.test(zhSeg);
        const hasPlural = PLURAL_PHRASE_TEST_RE.test(enCore);
        if (hasPlural) needsPluralS = true;

        if (enCore === zhCore && enLead === zhLead && enTrail === zhTrail && !hasPlural) continue;

        const coreRe = compileSegmentBody(enCore, { forContainer: false });
        const isFirst = i === 0 && !enParsed.wildStart;
        const isLast = i === enParsed.segments.length - 1;

        if (!zhCore) {
            const leadRe = (enLead || isFirst) ? '\\s*' : '';
            const trailRe = (enTrail || isLast) ? '\\s*' : '';
            replacements.push({ match: `^${leadRe}${coreRe}${trailRe}$`, replace: '' });
            continue;
        }

        let nextGroup = 1;
        const allocGroup = () => nextGroup++;
        const hasWordChar = /[a-zA-Z0-9]/.test(enCore);
        const lead = buildEdgeWhitespace(enLead, zhLead, isFirst && hasWordChar, allocGroup);
        const trail = buildEdgeWhitespace(enTrail, zhTrail, isLast && hasWordChar, allocGroup);

        replacements.push({
            match: `^${lead.regex}${coreRe}${trail.regex}$`,
            replace: `${lead.output}${zhCore}${trail.output}`
        });
    }

    if (needsPluralS && !replacements.some(replacement => replacement.match === '^s$')) {
        replacements.push({ match: '^s$', replace: '' });
        optionalMatches.add('^s$');
    }

    return { replacements, optionalMatches };
}

function compileSlotFragment(enTemplate, rawSpec) {
    const isObj = rawSpec && typeof rawSpec === 'object' && !Array.isArray(rawSpec);
    const zhTemplate = isObj ? rawSpec.zh : rawSpec;
    const matchNested = Boolean(isObj && rawSpec.nested);
    const enParsed = parseSlotTemplate(enTemplate, `EN(${enTemplate})`);
    const zhParsed = parseSlotTemplate(zhTemplate, `ZH(${enTemplate})`);

    validateTemplatePair(enTemplate, enParsed, zhParsed);

    const containerPattern = buildContainerPattern(enParsed, zhParsed);
    const { replacements, optionalMatches } = buildNodeReplacements(enParsed, zhParsed);

    new RegExp(containerPattern, 'i');
    for (const replacement of replacements) new RegExp(replacement.match, 'i');

    const rule = { containerPattern, nodeReplacements: replacements };
    if (matchNested) rule.matchNested = true;

    const weight = enParsed.segments.reduce((acc, seg) => acc + normalizeText(seg).length, 0);
    return {
        sourceKey: enTemplate,
        weight,
        slotCount: enParsed.slots.length,
        optionalMatches,
        rule
    };
}

function compileSlotFragmentEntries(fragmentsObj) {
    if (!fragmentsObj || typeof fragmentsObj !== 'object' || Array.isArray(fragmentsObj)) return [];
    const entries = Object.entries(fragmentsObj).map(([enTpl, spec]) => compileSlotFragment(enTpl, spec));
    entries.sort((a, b) => (
        (b.weight - a.weight)
        || (b.slotCount - a.slotCount)
        || a.sourceKey.localeCompare(b.sourceKey)
    ));
    return entries;
}

const compileSlotFragments = fragmentsObj => compileSlotFragmentEntries(fragmentsObj).map(entry => entry.rule);

function resolveFragmentPatterns(config, fragmentsObj) {
    const manual = Array.isArray(config?.fragmentPatterns) ? config.fragmentPatterns : [];
    return [...compileSlotFragments(fragmentsObj), ...manual];
}

module.exports = {
    buildTemplateLookupKey,
    compileTemplateSegment,
    compileTemplateEntry,
    calcRuleSpecificity,
    compileAndMergeRules,
    buildStaticTemplateIndex,
    compileSlotFragment,
    compileSlotFragmentEntries,
    compileSlotFragments,
    resolveFragmentPatterns
};
