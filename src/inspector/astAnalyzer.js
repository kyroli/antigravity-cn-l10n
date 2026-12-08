const utils = require('../utils');
const {
    detectReactIdent,
    isTechnicalTemplate,
    UI_PROP_KEYS,
    OBJ_UI_PROP_KEYS,
    SKIP_TAGS,
    SCHEMA_SIBLING_KEYS
} = require('../runtime/bundleRewriter');

let acornModule = null;
function getAcorn() {
    if (!acornModule) {
        try {
            acornModule = require('acorn');
        } catch {
            throw new Error('缺少开发依赖 acorn，请先在项目根目录运行 npm install');
        }
    }
    return acornModule;
}

const STATIC_UI_EXTRA_KEYS = new Set(['message', 'detail']);

const NOISE_CALLEE_NAMES = new Set([
    'logRejection', 'checkName', 'toFailure', 'stopAll', 'stopAllComputerAgents',
    'errRes', 'failOffer', 'failFrame', 'failCmd', 'purge', 'must', 'die', 'failure', 'fail'
]);
const NOISE_THIS_METHODS = new Set([
    'log', 'logWarn', 'logInfo', 'logDebug', 'abandon', 'protocolViolation',
    'killAndFail', 'failAll', 'resync', 'teardownWindow', 'tabGoneOrFailed', 'sendCommandWithAck'
]);
const LOG_METHOD_NAMES = new Set(['log', 'warn', 'error', 'info', 'debug']);
const NOISE_NEW_NAMES = new Set(['CdpError', 'ConnectError']);
const COMPARED_OPS = new Set(['===', '!==', '==', '!=']);

function computeNoiseRanges(code) {
    const ranges = [];
    const elkRe = /\/\*[\s\S]{0,600}?Kiel University[\s\S]*?\.ELK\.default;/g;
    let m;
    while ((m = elkRe.exec(code))) ranges.push([m.index, m.index + m[0].length]);
    const vsRe = /"vscode:\/\/schemas\/workbench-colors"[\s\S]*?"vscode:\/\/schemas\/token-styling"[\s\S]{0,1500}?terminal\."\+[a-zA-Z0-9_$]+\);/g;
    while ((m = vsRe.exec(code))) ranges.push([m.index, m.index + m[0].length]);
    return ranges;
}

function parseJs(source) {
    if (!source || typeof source !== 'string') return null;
    const acorn = getAcorn();
    const cleaned = utils.cleanInjectedPatches(source);
    const noiseRanges = computeNoiseRanges(cleaned);
    try {
        return {
            ast: acorn.parse(cleaned, {
                ecmaVersion: 'latest',
                sourceType: 'script',
                allowReturnOutsideFunction: true,
                allowHashBang: true
            }),
            code: cleaned,
            noiseRanges
        };
    } catch {
        try {
            return {
                ast: acorn.parse(cleaned, {
                    ecmaVersion: 'latest',
                    sourceType: 'module',
                    allowHashBang: true
                }),
                code: cleaned,
                noiseRanges
            };
        } catch {
            return null;
        }
    }
}

function isPartialMultiChildFragment(str) {
    if (!str || /^[a-z.,?!;:—–·)\]]/.test(str) || /[(\-,]$/.test(str)) return true;
    if (!/[:.?!)]$/.test(str)) {
        if (str.split(/\s+/).length <= 2) return true;
        if (/(?:\b(?:to|by|with|of|for|in|on|at|from|as|and|or|the|a|an|our|your|their|its|is|are|was|were)|#)$/i.test(str)) return true;
    }
    return false;
}

function getStaticStringValue(node) {
    if (!node || typeof node !== 'object') return null;
    if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
    if (node.type === 'TemplateLiteral' && node.expressions.length === 0) {
        return node.quasis[0]?.value?.cooked ?? node.quasis[0]?.value?.raw ?? '';
    }
    if (node.type === 'BinaryExpression' && node.operator === '+') {
        const left = getStaticStringValue(node.left);
        if (left === null) return null;
        const right = getStaticStringValue(node.right);
        return right === null ? null : left + right;
    }
    return null;
}

function extractTernaryStrings(node) {
    if (!node || node.type !== 'ConditionalExpression') return null;
    const a = getStaticStringValue(node.consequent);
    const b = getStaticStringValue(node.alternate);
    return a !== null && b !== null ? [a, b] : null;
}

function extractPlusTemplate(node) {
    const rawItems = [];
    const stack = [node];
    while (stack.length > 0) {
        const cur = stack.pop();
        if (cur.type === 'BinaryExpression' && cur.operator === '+') {
            stack.push(cur.right);
            stack.push(cur.left);
        } else {
            rawItems.push(cur);
        }
    }

    const parts = [];
    for (const item of rawItems) {
        if (item.type === 'TemplateLiteral' && item.expressions.length > 0) {
            const lastQuasiIdx = item.quasis.length - 1;
            for (let i = 0; i < item.quasis.length; i++) {
                const quasi = item.quasis[i];
                const qVal = quasi?.value?.cooked ?? quasi?.value?.raw ?? '';
                const qStart = i === 0 ? item.start : quasi.start;
                const qEnd = i === lastQuasiIdx ? item.end : quasi.end;
                if (qVal || i === 0 || i === lastQuasiIdx) {
                    parts.push({ start: qStart, end: qEnd, isStr: true, strVal: qVal, node: quasi });
                }
                if (i < item.expressions.length) {
                    const ex = item.expressions[i];
                    parts.push({ start: ex.start, end: ex.end, isStr: false, strVal: null, node: ex });
                }
            }
            continue;
        }
        const strVal = getStaticStringValue(item);
        if (strVal !== null) {
            parts.push({ start: item.start, end: item.end, isStr: true, strVal, node: item });
        } else {
            parts.push({ start: item.start, end: item.end, isStr: false, strVal: null, node: item });
        }
    }

    if (parts.length < 2) return null;
    const firstStrIdx = parts.findIndex(p => p.isStr);
    if (firstStrIdx === -1) return null;

    if (parts.every(p => p.isStr)) {
        return { kind: 'static', value: parts.map(p => p.strVal).join(''), start: node.start, end: node.end };
    }

    const normalized = [];
    if (firstStrIdx > 0) {
        const headExprNodes = parts.slice(0, firstStrIdx).map(p => p.node);
        normalized.push({
            start: parts[0].start,
            end: parts[firstStrIdx - 1].end,
            isStr: false,
            strVal: null,
            exprNode: headExprNodes.length === 1 ? headExprNodes[0] : null
        });
    }
    for (let i = firstStrIdx; i < parts.length; i++) {
        normalized.push({ ...parts[i], exprNode: parts[i].node });
    }

    const start = node.start;
    const end = node.end;
    if (end - start > 800) return null;

    const quasis = [];
    const exprs = [];
    const exprNodes = [];
    let curQuasi = '';
    for (const part of normalized) {
        if (part.isStr) {
            curQuasi += part.strVal;
        } else {
            quasis.push(curQuasi);
            exprs.push({ start: part.start, end: part.end });
            exprNodes.push(part.exprNode || null);
            curQuasi = '';
        }
    }
    quasis.push(curQuasi);
    if (exprs.length === 0 || exprs.length > 6) return null;
    return {
        kind: 'concat',
        start,
        end,
        quasis,
        exprs,
        ternaries: exprNodes.map(extractTernaryStrings),
        isConcat: true
    };
}

function getPropertyKeyName(prop) {
    if (!prop || prop.type !== 'Property' || prop.computed) return null;
    if (prop.key.type === 'Identifier') return prop.key.name;
    if (prop.key.type === 'Literal' && typeof prop.key.value === 'string') return prop.key.value;
    return null;
}

function getMemberCallee(node) {
    if (!node) return null;
    if (node.type === 'ChainExpression') return getMemberCallee(node.expression);
    return node;
}

function isNoiseCall(node) {
    const callee = getMemberCallee(node.callee);
    if (!callee) return false;
    if (callee.type === 'Identifier') {
        if (NOISE_CALLEE_NAMES.has(callee.name)) return true;
        if (callee.name === 'reject' && node.arguments[0]?.type === 'NewExpression' &&
            node.arguments[0].callee?.type === 'Identifier' && node.arguments[0].callee.name === 'Error') {
            return true;
        }
        return false;
    }
    if (callee.type === 'MemberExpression' && !callee.computed && callee.property.type === 'Identifier') {
        const propName = callee.property.name;
        const obj = callee.object;
        if (obj.type === 'ThisExpression' && NOISE_THIS_METHODS.has(propName)) return true;
        if (obj.type === 'Identifier' && obj.name === 'console' && LOG_METHOD_NAMES.has(propName)) return true;
        if (obj.type === 'Identifier' && obj.name === 'opts' && propName === 'log') return true;
        if (obj.type === 'MemberExpression' && !obj.computed && obj.object.type === 'Identifier' &&
            /^main_\d+$/.test(obj.object.name) && obj.property.type === 'Identifier' &&
            obj.property.name === 'default' && LOG_METHOD_NAMES.has(propName)) {
            return true;
        }
    }
    return false;
}

function isCasePairHelperCall(node) {
    if (node.arguments.length !== 3) return false;
    const a = getStaticStringValue(node.arguments[1]);
    const b = getStaticStringValue(node.arguments[2]);
    return a !== null && b !== null && /^[A-Z][a-zA-Z]+$/.test(a) && /^[a-z][a-zA-Z]+$/.test(b) && a.toLowerCase() === b.toLowerCase();
}

function containsActuatorStatus(expr) {
    let cur = expr;
    while (cur && cur.type === 'MemberExpression' && !cur.computed) {
        if (cur.property?.type === 'Identifier' && cur.property.name === 'ActuatorStatus') return true;
        if (cur.object?.type === 'Identifier' && cur.object.name === 'ActuatorStatus') return true;
        cur = cur.object;
    }
    return false;
}

function isNoiseObjectTable(node) {
    let hasCompactDecimal = false;
    let hasAed = false;
    let hasZar = false;
    let hasActuatorDetail = false;
    for (const prop of node.properties) {
        const key = getPropertyKeyName(prop);
        if (!key) continue;
        if (key === 'COMPACT_DECIMAL_SHORT_PATTERN' || key === 'COMPACT_DECIMAL_LONG_PATTERN') hasCompactDecimal = true;
        if (key === 'AED') hasAed = true;
        if (key === 'ZAR') hasZar = true;
        if (containsActuatorStatus(prop.value)) {
            hasActuatorDetail = true;
        }
    }
    if (hasCompactDecimal || (hasAed && hasZar)) return { skipAll: true, skipDetail: false };
    return { skipAll: false, skipDetail: hasActuatorDetail };
}

function isReactCreateElement(node, reactIdent) {
    if (!reactIdent || node.type !== 'CallExpression') return false;
    const callee = node.callee;
    return callee.type === 'MemberExpression' && !callee.computed &&
        callee.object.type === 'Identifier' && callee.object.name === reactIdent &&
        callee.property.type === 'Identifier' && callee.property.name === 'createElement';
}

function buildReactTemplateEntry(templateData, kind, key, code, normalize) {
    const rawExprSources = templateData.exprs.map(expr => code.slice(expr.start, expr.end));
    const exprSources = rawExprSources.map(expr => `\${${expr}}`);
    const raw = templateData.quasis.map((q, idx) => (idx < exprSources.length ? `${q}${exprSources[idx]}` : q)).join('');
    const templateKey = normalize(
        templateData.quasis.map((q, idx) => (idx < templateData.exprs.length ? `${q}\${${idx}}` : q)).join('')
    );
    if (!templateKey) return null;

    let variants = [''];
    for (let idx = 0; idx < templateData.quasis.length; idx++) {
        const quasi = templateData.quasis[idx];
        if (idx < exprSources.length) {
            const choices = (templateData.ternaries && templateData.ternaries[idx]) || ['SampleName', '5'];
            const next = [];
            for (const prefix of variants) {
                for (const choice of choices) next.push(prefix + quasi + choice);
                if (next.length > 16) break;
            }
            variants = next;
        } else {
            variants = variants.map(v => v + quasi);
        }
    }
    return {
        templateKey,
        sims: Array.from(new Set(variants.map(normalize).filter(Boolean))),
        kind,
        key: key || '',
        raw,
        start: templateData.start,
        end: templateData.end
    };
}

function analyzeJs(source, options = {}) {
    const {
        collectStrings = true,
        collectTemplates = true,
        collectUi = true,
        normalizeFn = utils.normalizeText,
        textFilterFn = null
    } = options;

    const emptyResult = {
        reactIdent: null,
        strings: new Set(),
        uiStrings: new Map(),
        allTemplates: [],
        allConcatTemplates: [],
        reactUiTemplates: [],
        reactUiMultiChild: []
    };

    const parsed = parseJs(source);
    if (!parsed) return emptyResult;

    const { ast, code, noiseRanges } = parsed;
    const inNoiseRange = node => {
        if (!noiseRanges.length || typeof node.start !== 'number') return false;
        for (let i = 0; i < noiseRanges.length; i++) {
            const [ns, ne] = noiseRanges[i];
            if (node.start >= ns && node.end <= ne) return true;
        }
        return false;
    };
    const reactIdent = collectUi ? detectReactIdent(code) : null;

    const strings = new Set();
    const uiStrings = new Map();
    const allTemplates = [];
    const allConcatTemplates = [];
    const reactUiTemplatesMap = new Map();
    const reactUiMultiChild = [];
    const seenMultiChild = new Set();
    const comparedLiterals = new Set();
    const objPropPending = [];

    const recordString = raw => {
        if (!collectStrings || typeof raw !== 'string') return;
        const norm = normalizeFn(raw);
        if (norm && (!textFilterFn || textFilterFn(norm))) strings.add(norm);
    };

    const recordUiString = (raw, tag) => {
        if (!collectUi || typeof raw !== 'string') return;
        const norm = normalizeFn(raw);
        if (!norm || (textFilterFn && !textFilterFn(norm))) return;
        let tags = uiStrings.get(norm);
        if (!tags) {
            tags = new Set();
            uiStrings.set(norm, tags);
        }
        tags.add(tag);
    };

    const recordUiTemplate = (tplData, kind, key) => {
        if (!collectUi || !tplData || isTechnicalTemplate(tplData.quasis)) return;
        const entry = buildReactTemplateEntry(tplData, kind, key, code, normalizeFn);
        if (entry && !reactUiTemplatesMap.has(entry.templateKey)) {
            reactUiTemplatesMap.set(entry.templateKey, entry);
        }
    };

    const recordTemplateLiteral = node => {
        if (!collectTemplates || node.expressions.length === 0 || node.expressions.length > 6 || (node.end - node.start) > 800) {
            return;
        }
        allTemplates.push({
            start: node.start,
            end: node.end,
            quasis: node.quasis.map(q => q.value?.cooked ?? q.value?.raw ?? ''),
            exprs: node.expressions.map(expr => ({ start: expr.start, end: expr.end })),
            ternaries: node.expressions.map(extractTernaryStrings)
        });
    };

    function collectExprValueSites(exprNode, kind, key, ceFrame, skipStrings) {
        if (!exprNode || typeof exprNode !== 'object') return;
        const staticVal = getStaticStringValue(exprNode);
        if (staticVal !== null) {
            if (ceFrame) {
                ceFrame.hasLiteral = true;
                ceFrame.curArgHasSlot = true;
                ceFrame.childParts.push({ type: 'lit', val: staticVal });
            }
            if (!skipStrings && staticVal) {
                if (kind === 'obj-prop') objPropPending.push({ val: staticVal, tag: `obj:prop:${key}` });
                else if (!ceFrame) recordUiString(staticVal, `ce:prop:${key}`);
            }
            return;
        }
        if (exprNode.type === 'TemplateLiteral' && exprNode.expressions.length >= 1 && exprNode.expressions.length <= 6 && (exprNode.end - exprNode.start) <= 800) {
            const tplData = {
                start: exprNode.start,
                end: exprNode.end,
                quasis: exprNode.quasis.map(q => q.value?.cooked ?? q.value?.raw ?? ''),
                exprs: exprNode.expressions.map(e => ({ start: e.start, end: e.end })),
                ternaries: exprNode.expressions.map(extractTernaryStrings),
                isConcat: false
            };
            recordUiTemplate(tplData, kind, key);
            if (ceFrame) {
                ceFrame.curArgHasSlot = true;
                ceFrame.hasExprSlot = true;
                ceFrame.childParts.push({ type: 'slot', text: tplData.quasis.join('1') || '1' });
            }
            return;
        }
        if (exprNode.type === 'BinaryExpression' && exprNode.operator === '+') {
            const plus = extractPlusTemplate(exprNode);
            if (plus && plus.kind === 'concat') {
                recordUiTemplate(plus, kind, key);
                if (ceFrame) {
                    ceFrame.curArgHasSlot = true;
                    ceFrame.hasExprSlot = true;
                    ceFrame.childParts.push({ type: 'slot', text: plus.quasis.join('1') || '1' });
                }
                return;
            }
        }
        if (exprNode.type === 'ConditionalExpression') {
            collectExprValueSites(exprNode.consequent, kind, key, ceFrame, skipStrings);
            collectExprValueSites(exprNode.alternate, kind, key, ceFrame, skipStrings);
            return;
        }
        if (exprNode.type === 'LogicalExpression') {
            if (exprNode.operator === '&&') {
                collectExprValueSites(exprNode.right, kind, key, ceFrame, skipStrings);
            } else {
                collectExprValueSites(exprNode.left, kind, key, ceFrame, skipStrings);
                collectExprValueSites(exprNode.right, kind, key, ceFrame, skipStrings);
            }
            return;
        }
        if (ceFrame && exprNode.type === 'ArrayExpression') {
            for (const el of exprNode.elements) {
                if (el) collectExprValueSites(el, kind, key, ceFrame, skipStrings);
            }
            return;
        }
        if (!ceFrame && (exprNode.type === 'ArrowFunctionExpression' || exprNode.type === 'FunctionExpression')) {
            if (exprNode.body) {
                if (exprNode.body.type !== 'BlockStatement') {
                    collectExprValueSites(exprNode.body, kind, key, null, skipStrings);
                } else {
                    for (const stmt of exprNode.body.body || []) {
                        if (stmt.type === 'ReturnStatement' && stmt.argument) {
                            collectExprValueSites(stmt.argument, kind, key, null, skipStrings);
                        }
                    }
                }
            }
            return;
        }
        if (ceFrame && reactIdent && isReactCreateElement(exprNode, reactIdent)) {
            const childFrame = visitCreateElement(exprNode, skipStrings, ceFrame.inSkippedSubtree);
            ceFrame.curArgHasSlot = true;
            ceFrame.hasExprSlot = true;
            ceFrame.childParts.push({ type: 'slot', text: childFrame.flatText || '1', childCe: childFrame });
            return;
        }
    }

    function collectChildNestedLiterals(ceFrame, out = []) {
        for (const part of ceFrame.childParts) {
            if (part.type === 'lit') out.push(part.val);
            else if (part.childCe && !part.childCe.inSkippedSubtree) collectChildNestedLiterals(part.childCe, out);
        }
        return out;
    }

    function visitCreateElement(node, skipStrings, parentSkipped) {
        const tagVal = node.arguments.length >= 1 ? getStaticStringValue(node.arguments[0]) : null;
        const tagLower = tagVal ? tagVal.toLowerCase() : '';
        const isSkippedTag = Boolean(tagLower && SKIP_TAGS.has(tagLower));
        const inSkippedSubtree = Boolean(parentSkipped || isSkippedTag);
        const collectFlatOnly = Boolean(!parentSkipped && tagLower === 'code');

        const ceFrame = {
            inSkippedSubtree,
            collectFlatOnly,
            childParts: [],
            hasLiteral: false,
            hasExprSlot: false,
            curArgHasSlot: false,
            flatText: ''
        };

        // arg 0: tag (may contain subexpressions if dynamic component)
        if (node.arguments[0] && getStaticStringValue(node.arguments[0]) === null) {
            visit(node.arguments[0], skipStrings, false, inSkippedSubtree);
        }

        // arg 1: props
        const propsNode = node.arguments[1];
        if (propsNode) {
            if (!inSkippedSubtree && propsNode.type === 'ObjectExpression') {
                for (const prop of propsNode.properties) {
                    const propKey = getPropertyKeyName(prop);
                    if (propKey && UI_PROP_KEYS.has(propKey) && prop.value) {
                        collectExprValueSites(prop.value, 'ce-prop', propKey, null, skipStrings);
                    }
                    visit(prop, skipStrings, true, inSkippedSubtree);
                }
            } else {
                visit(propsNode, skipStrings, false, inSkippedSubtree);
            }
        }

        // arg 2+: children
        for (let i = 2; i < node.arguments.length; i++) {
            const childArg = node.arguments[i];
            if (!childArg) continue;
            if (!inSkippedSubtree) {
                ceFrame.curArgHasSlot = false;
                collectExprValueSites(childArg, 'ce-child', null, ceFrame, skipStrings);
                if (!ceFrame.curArgHasSlot) {
                    ceFrame.hasExprSlot = true;
                    ceFrame.childParts.push({ type: 'slot', text: '1' });
                }
                if (!isReactCreateElement(childArg, reactIdent)) {
                    visit(childArg, skipStrings, false, inSkippedSubtree);
                }
            } else if (collectFlatOnly) {
                const flatLit = getStaticStringValue(childArg);
                if (flatLit) ceFrame.childParts.push({ type: 'slot', text: flatLit });
                visit(childArg, skipStrings, false, inSkippedSubtree);
            } else {
                visit(childArg, skipStrings, false, inSkippedSubtree);
            }
        }

        ceFrame.flatText = ceFrame.childParts.map(p => (p.type === 'lit' ? p.val : p.text)).join('');
        if (!inSkippedSubtree) {
            for (const part of ceFrame.childParts) {
                if (part.type !== 'lit') continue;
                const norm = normalizeFn(part.val);
                if (!norm || (ceFrame.hasExprSlot && isPartialMultiChildFragment(norm))) continue;
                recordUiString(part.val, 'ce:child');
            }
            if (ceFrame.childParts.length >= 2 && (ceFrame.hasExprSlot || node.arguments.length >= 4) && ceFrame.hasLiteral) {
                const flat = normalizeFn(ceFrame.flatText);
                if (flat && /[a-zA-Z]{2,}/.test(flat)) {
                    const lits = ceFrame.childParts.filter(p => p.type === 'lit').map(p => p.val);
                    const alphaJoined = normalizeFn(lits.join(' '));
                    const words = alphaJoined.split(/\s+/).filter(Boolean);
                    if (words.length >= 2 || lits.length !== 1 || /[()/:?!.]/.test(alphaJoined)) {
                        const slotView = normalizeFn(ceFrame.childParts.map(p => (p.type === 'lit' ? p.val : '{x}')).join(''));
                        if (!seenMultiChild.has(slotView)) {
                            seenMultiChild.add(slotView);
                            reactUiMultiChild.push({
                                flat,
                                slotView,
                                lits,
                                nestedLits: collectChildNestedLiterals(ceFrame)
                            });
                        }
                    }
                }
            }
        }
        return ceFrame;
    }

    function visit(node, skipStrings = false, insideCeProps = false, inSkippedSubtree = false) {
        if (!node || typeof node !== 'object') return;
        if (Array.isArray(node)) {
            for (let i = 0; i < node.length; i++) visit(node[i], skipStrings, false, inSkippedSubtree);
            return;
        }
        if (inNoiseRange(node)) return;

        switch (node.type) {
            case 'ThrowStatement':
                visit(node.argument, true, false, inSkippedSubtree);
                return;
            case 'NewExpression': {
                const isNoiseNew = node.callee?.type === 'Identifier' && NOISE_NEW_NAMES.has(node.callee.name);
                visit(node.callee, skipStrings, false, inSkippedSubtree);
                visit(node.arguments, skipStrings || isNoiseNew, false, inSkippedSubtree);
                return;
            }
            case 'CallExpression': {
                if (collectUi && reactIdent && isReactCreateElement(node, reactIdent)) {
                    visitCreateElement(node, skipStrings, inSkippedSubtree);
                    return;
                }
                const nextSkip = skipStrings || isNoiseCall(node);
                visit(node.callee, skipStrings, false, inSkippedSubtree);
                if (!nextSkip && isCasePairHelperCall(node)) {
                    visit(node.arguments[0], false, false, inSkippedSubtree);
                    return;
                }
                visit(node.arguments, nextSkip, false, inSkippedSubtree);
                return;
            }
            case 'TaggedTemplateExpression':
                visit(node.tag, skipStrings, false, inSkippedSubtree);
                recordTemplateLiteral(node.quasi);
                for (const expr of node.quasi.expressions) visit(expr, skipStrings, false, inSkippedSubtree);
                return;
            case 'TemplateLiteral':
                if (node.expressions.length === 0) {
                    if (!skipStrings) recordString(node.quasis[0]?.value?.cooked ?? node.quasis[0]?.value?.raw ?? '');
                } else {
                    recordTemplateLiteral(node);
                    if (collectStrings && !skipStrings) {
                        let hasHtml = false;
                        for (const q of node.quasis) {
                            const cooked = q.value?.cooked ?? q.value?.raw ?? '';
                            if (/<\/?[a-z!/]|(?:title|placeholder|aria-label|alt)\s*=\s*["']/i.test(cooked)) {
                                hasHtml = true;
                                break;
                            }
                        }
                        if (hasHtml) {
                            for (const q of node.quasis) {
                                const cooked = q.value?.cooked ?? q.value?.raw ?? '';
                                if (!cooked) continue;
                                let m;
                                const attrRe = /\b(?:title|placeholder|aria-label|alt)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
                                while ((m = attrRe.exec(cooked))) recordString(m[1] ?? m[2] ?? '');
                                const textRe = />([^<]+)</g;
                                while ((m = textRe.exec(cooked))) recordString(m[1]);
                            }
                        }
                    }
                    for (const expr of node.expressions) visit(expr, skipStrings, false, inSkippedSubtree);
                }
                return;
            case 'Literal':
                if (!skipStrings && typeof node.value === 'string') recordString(node.value);
                return;
            case 'LogicalExpression':
                if (node.operator === '||' && getStaticStringValue(node.right) === 'the app') {
                    visit(node.left, skipStrings, false, inSkippedSubtree);
                    return;
                }
                visit(node.left, skipStrings, false, inSkippedSubtree);
                visit(node.right, skipStrings, false, inSkippedSubtree);
                return;
            case 'AssignmentExpression':
                visit(node.left, skipStrings, false, inSkippedSubtree);
                if (node.operator === '+=' && getStaticStringValue(node.right) !== null) {
                    return;
                }
                visit(node.right, skipStrings, false, inSkippedSubtree);
                return;
            case 'BinaryExpression': {
                if (COMPARED_OPS.has(node.operator)) {
                    const lv = getStaticStringValue(node.left);
                    const rv = getStaticStringValue(node.right);
                    if (lv !== null) comparedLiterals.add(lv);
                    if (rv !== null) comparedLiterals.add(rv);
                }
                if (node.operator === '+') {
                    const plus = extractPlusTemplate(node);
                    if (plus) {
                        if (plus.kind === 'static') {
                            if (!skipStrings) recordString(plus.value);
                            return;
                        }
                        if (collectTemplates) allConcatTemplates.push(plus);
                        const stack = [node];
                        while (stack.length > 0) {
                            const cur = stack.pop();
                            if (cur.type === 'BinaryExpression' && cur.operator === '+') {
                                stack.push(cur.right);
                                stack.push(cur.left);
                            } else if (getStaticStringValue(cur) === null) {
                                visit(cur, skipStrings, false, inSkippedSubtree);
                            }
                        }
                        return;
                    }
                }
                visit(node.left, skipStrings, false, inSkippedSubtree);
                visit(node.right, skipStrings, false, inSkippedSubtree);
                return;
            }
            case 'SwitchCase':
                if (node.test) {
                    const tv = getStaticStringValue(node.test);
                    if (tv !== null) comparedLiterals.add(tv);
                    visit(node.test, skipStrings, false, inSkippedSubtree);
                }
                visit(node.consequent, skipStrings, false, inSkippedSubtree);
                return;
            case 'ObjectExpression': {
                const { skipAll, skipDetail } = isNoiseObjectTable(node);
                if (skipAll) return;
                let siblingKeys = null;
                if (collectUi && !insideCeProps && !inSkippedSubtree) {
                    siblingKeys = new Set();
                    for (const prop of node.properties) {
                        const k = getPropertyKeyName(prop);
                        if (k) siblingKeys.add(k);
                    }
                }
                const isSchema = siblingKeys ? Array.from(SCHEMA_SIBLING_KEYS).some(k => siblingKeys.has(k)) : false;
                for (const prop of node.properties) {
                    const propKey = getPropertyKeyName(prop);
                    if (skipDetail && propKey === 'detail' && getStaticStringValue(prop.value) !== null) {
                        continue;
                    }
                    if (collectUi && !insideCeProps && !inSkippedSubtree && propKey && prop.value && !(isSchema && propKey === 'title')) {
                        if (OBJ_UI_PROP_KEYS.has(propKey)) {
                            collectExprValueSites(prop.value, 'obj-prop', propKey, null, skipStrings);
                        } else if (!skipStrings && STATIC_UI_EXTRA_KEYS.has(propKey)) {
                            const staticExtra = getStaticStringValue(prop.value);
                            if (staticExtra) recordUiString(staticExtra, `prop:${propKey}`);
                        }
                    }
                    visit(prop, skipStrings, false, inSkippedSubtree);
                }
                return;
            }
            case 'Property':
                if (node.computed) visit(node.key, skipStrings, false, inSkippedSubtree);
                visit(node.value, skipStrings, false, inSkippedSubtree);
                return;
            case 'MethodDefinition':
            case 'PropertyDefinition':
                if (node.computed) visit(node.key, skipStrings, false, inSkippedSubtree);
                visit(node.value, skipStrings, false, inSkippedSubtree);
                return;
            case 'MemberExpression':
                visit(node.object, skipStrings, false, inSkippedSubtree);
                if (node.computed) visit(node.property, skipStrings, false, inSkippedSubtree);
                return;
            default:
                for (const key of Object.keys(node)) {
                    if (key === 'type' || key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue;
                    const child = node[key];
                    if (child && typeof child === 'object') visit(child, skipStrings, false, inSkippedSubtree);
                }
        }
    }

    visit(ast, false, false, false);

    if (collectUi) {
        for (const item of objPropPending) {
            if (!comparedLiterals.has(item.val)) recordUiString(item.val, item.tag);
        }
    }

    return {
        reactIdent,
        strings,
        uiStrings,
        allTemplates,
        allConcatTemplates,
        reactUiTemplates: Array.from(reactUiTemplatesMap.values()),
        reactUiMultiChild
    };
}

module.exports = {
    analyzeJs
};
