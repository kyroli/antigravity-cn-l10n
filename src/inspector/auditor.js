const fs = require('fs');
const path = require('path');
const vm = require('vm');
const utils = require('../utils');
const bundleRewriter = require('../runtime/bundleRewriter');
const templateCompiler = require('../templateCompiler');
const astAnalyzer = require('./astAnalyzer');
const extractor = require('./extractor');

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

const BACKREF_RE = /(?:^|[^\\])(?:\\\\)*\\[1-9]/;

const ALLOWED_TEMPLATE_TECH_WORDS = new Set([
    'api', 'cdn', 'cli', 'css', 'csv', 'dns', 'dom', 'gif', 'html', 'http', 'https', 'ipc', 'iso',
    'jpg', 'json', 'jwt', 'localhost', 'mfa', 'oauth', 'oidc', 'pat', 'pdf', 'png', 'rpc', 'sdk',
    'sql', 'ssh', 'ssl', 'sso', 'svg', 'tcp', 'tls', 'udp', 'uri', 'url', 'utc', 'xml', 'wsl',
    'acl', 'ai', 'app', 'bot', 'ci', 'cd', 'cpu', 'cron', 'dev', 'dll', 'env', 'exe', 'git', 'gpu',
    'hid', 'hook', 'hooks', 'ide', 'id', 'io', 'ip', 'kb', 'kib', 'linux', 'llm', 'log', 'mac', 'macos', 'mb', 'mib', 'gb', 'ms',
    'os', 'pr', 'pro', 'px', 'qr', 'ram', 'repo', 'root', 'tar', 'tz', 'uac', 'ui', 'ux', 'usb', 'vm', 'vps', 'vs', 'v2', 'v3',
    'web', 'windows', 'zip',
    'calc', 'cel', 'hex', 'hsl', 'rgb', 'var', 'latex', 'mermaid',
    'alt', 'cmd', 'ctrl', 'enter', 'escape', 'go', 'n', 'ok', 'shift', 'tab', 'to', 'faq',
    'adc', 'antigravity', 'chrome', 'cider', 'citc', 'claude', 'cloudtop', 'fig', 'g1', 'gemini',
    'github', 'google', 'google3', 'gpt', 'jetski', 'remote', 'desktop', 'voice',
    'agent', 'agents', 'amend', 'artifact', 'artifacts', 'best', 'of', 'branch', 'code', 'commit',
    'context', 'cookie', 'cookies', 'deadline', 'diff', 'exceeded', 'fatal', 'file', 'fork', 'host',
    'iframe', 'main', 'markdown', 'mcp', 'notebook', 'origin', 'patch', 'path', 'plugin', 'plugins',
    'port', 'prompt', 'prompts', 'push', 'sandbox', 'sidecar', 'skill', 'skills', 'stage', 'swarm',
    'timeout', 'token', 'tokens', 'tree', 'view', 'workflow', 'workflows', 'working', 'worktree', 'workspace',
    'd', 'h', 'm', 'mo', 's', 'w', 'x', 'yr'
]);

function loadRawDictionaries() {
    const rawByFile = {};
    for (const dictFile of utils.DICT_FILES) {
        const filePath = path.join(utils.DICTS_DIR, dictFile);
        if (!fs.existsSync(filePath)) continue;
        const raw = fs.readFileSync(filePath, 'utf8');
        let parsed;
        try {
            parsed = JSON.parse(raw);
        } catch (err) {
            throw new Error(`词典 ${dictFile} JSON 解析失败: ${err.message}`);
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error(`词典 ${dictFile} 必须为 JSON 对象`);
        }
        rawByFile[dictFile] = parsed;
    }
    return rawByFile;
}

function validateRegexRules(ruleList, sourceLabel = 'rules.json') {
    if (!Array.isArray(ruleList)) {
        throw new Error(`${sourceLabel} 必须为 JSON 数组`);
    }
    return ruleList.map((rule, index) => {
        if (!rule || typeof rule.pattern !== 'string' || rule.pattern.length === 0) {
            throw new Error(`${sourceLabel}[${index}] 缺少有效 pattern`);
        }
        if (BACKREF_RE.test(rule.pattern)) {
            throw new Error(`${sourceLabel}[${index}] 包含不支持的反向引用 (\\1-\\9): ${rule.pattern}`);
        }
        let regex;
        try {
            regex = new RegExp(rule.pattern, rule.caseSensitive ? '' : 'i');
        } catch (err) {
            throw new Error(`${sourceLabel}[${index}] 正则编译失败 (${rule.pattern}): ${err.message}`);
        }
        return {
            index,
            pattern: rule.pattern,
            replacement: rule.replacement,
            caseSensitive: Boolean(rule.caseSensitive),
            regex
        };
    });
}

function loadExistingTranslations() {
    const rawByFile = loadRawDictionaries();
    const translated = new Set();
    for (const dict of Object.values(rawByFile)) {
        for (const key of Object.keys(dict)) {
            const normKey = utils.normalizeText(key);
            if (normKey) translated.add(normKey.toLowerCase());
        }
    }
    const templatesObj = utils.loadTemplates();
    if (!templatesObj || typeof templatesObj !== 'object' || Array.isArray(templatesObj)) {
        throw new Error('词典 templates.json 必须为 JSON 对象');
    }
    const rawRules = utils.loadRules();
    const { templateEntries, mergedRules } = templateCompiler.compileAndMergeRules(templatesObj, rawRules);
    const staticTemplateIndex = templateCompiler.buildStaticTemplateIndex(templateEntries);
    const ruleEntries = validateRegexRules(mergedRules, 'compiledRules');
    return {
        rawByFile,
        templatesObj,
        templateEntries,
        staticTemplateIndex,
        rawRules,
        mergedRules,
        translated,
        rules: ruleEntries.map(rule => rule.regex),
        ruleEntries
    };
}

function writeSortedDictFile(dictFile, dictObj) {
    const sorted = {};
    for (const key of Object.keys(dictObj).sort(utils.naturalCompare)) {
        sorted[key] = dictObj[key];
    }
    fs.writeFileSync(
        path.join(utils.DICTS_DIR, dictFile),
        JSON.stringify(sorted, null, 4).replace(/\n/g, '\r\n') + '\r\n',
        'utf8'
    );
}

function logAuditList(items, warnMsg, okMsg, formatItem) {
    if (items.length > 0) {
        console.log(`  [!] 发现 ${items.length} 个${warnMsg}:`);
        items.forEach(item => console.log(`      - ${formatItem(item)}`));
    } else if (okMsg) {
        console.log(`  [√] ${okMsg}`);
    }
}

function auditAndCleanDictionaries(currentGlobalCorpus, oldGlobalCorpus, options = {}) {
    const { loaded = null } = options;
    const state = loaded || loadExistingTranslations();
    const dictData = state.rawByFile || loadRawDictionaries();

    const toLowerSet = collection => new Set(
        Array.from(collection || [], str => utils.normalizeText(str).toLowerCase()).filter(Boolean)
    );
    const currentLower = toLowerSet(currentGlobalCorpus);
    const oldLower = toLowerSet(oldGlobalCorpus);

    const globalLowerMap = new Map();
    const redundancies = [];
    const deadKeys = [];
    const dictHits = [];
    let totalEntries = 0;
    let coveredInCorpus = 0;

    for (const dictFile of utils.DICT_FILES) {
        if (!dictData[dictFile]) continue;
        for (const [key, val] of Object.entries(dictData[dictFile])) {
            totalEntries++;
            const lowerKey = utils.normalizeText(key).toLowerCase();
            if (!lowerKey) continue;

            if (typeof val === 'string' && val === key) deadKeys.push({ file: dictFile, key });
            if (globalLowerMap.has(lowerKey)) {
                const prev = globalLowerMap.get(lowerKey);
                redundancies.push({ file: dictFile, key, reason: `已在 ${prev.file} 中存在 "${prev.originalKey}"` });
            } else {
                globalLowerMap.set(lowerKey, { file: dictFile, originalKey: key });
            }

            if (currentLower.has(lowerKey)) {
                coveredInCorpus++;
            } else if (oldLower.has(lowerKey)) {
                dictHits.push({ file: dictFile, key, val, reason: '当前版本语料中已移除' });
            }
        }
    }

    logAuditList(redundancies, '大小写或跨文件重复词条', '词典无大小写或跨文件重复', item => `[${item.file}] "${item.key}" (${item.reason})`);
    logAuditList(deadKeys, '恒等空转死键 (key === value)', '词典无恒等死键', item => `[${item.file}] "${item.key}"`);
    console.log(`  [统计] 静态词条总数 ${totalEntries} 条（命中当前提取语料 ${coveredInCorpus} 条），声明式模板 ${Object.keys(state.templatesObj || {}).length} 条，正则规则 ${state.rawRules ? state.rawRules.length : state.ruleEntries.length} 条`);

    if (dictHits.length > 0) {
        logAuditList(dictHits, '疑似已废弃词条', '', hit => `[${hit.file}] "${hit.key}" (${hit.reason})`);
        console.log('  [提示] 默认只读模式未修改词典；如需清理全量未命中历史条目，可运行 npm run prune-dead');
    } else {
        console.log('  [√] 未发现已废弃词条');
    }

    return { redundancies, deadKeys, dictHits, totalEntries, coveredInCorpus };
}

function extractRuleLiteralChunks(pattern) {
    const cleaned = pattern
        .replace(/\\([.*+?^${}()|[\]\\/-])/g, '$1')
        .replace(/\(\?:|\(\?!|\(\?=|\(\?<=|\(\?<!/g, '|')
        .replace(/\[[^\]]+\]/g, '|')
        .replace(/\\[dswDSWbB]/g, '|')
        .replace(/[()^$+*?{}]/g, '|');
    return cleaned.split('|')
        .map(segment => segment.replace(/^[^a-zA-Z0-9]+|[^a-zA-Z0-9]+$/g, '').trim())
        .filter(segment => segment.length >= 5 && /[a-zA-Z]{4,}/.test(segment));
}

function existsInBinary(buf, str) {
    if (!buf || !str) return false;
    const variants = Array.from(new Set([str, str.replace(/\.\.\./g, '\u2026'), str.replace(/'/g, '\u2019')]));
    return variants.some(variant => buf.includes(Buffer.from(variant, 'utf8')));
}

function buildTemplateProbes(entry) {
    const numVals = ['1', '5', '12'];
    const textSets = [
        ['SampleName', 'WorkspaceA', 'ItemOne', 'AlphaVal'],
        ['Example Item', 'Target Value', 'Second Part', 'Extra Info'],
        ['foo_1', 'bar_2', 'baz_3', 'qux_4']
    ];
    const probes = [];
    for (let p = 0; p < 3; p++) {
        let out = '';
        for (let i = 0; i < entry.segments.length; i++) {
            const seg = entry.segments[i].replace(/([A-Za-z]+)\(s\)/g, p === 0 ? '$1' : '$1s');
            out += seg;
            if (i < entry.slots.length) {
                out += entry.slots[i].kind === 'num' ? numVals[p] : textSets[p][i % textSets[p].length];
            }
        }
        const norm = utils.normalizeText(out);
        if (norm) probes.push(norm);
    }
    return Array.from(new Set(probes));
}

function auditTemplateRuleOverlaps({ templateEntries = [], rawRules = [], mergedRules = null } = {}) {
    const effectiveMerged = Array.isArray(mergedRules)
        ? mergedRules
        : templateCompiler.compileAndMergeRules(
            Object.fromEntries(templateEntries.map(e => [e.sourceKey, e.zhSegments.map((s, idx) => (idx < e.zhOrder.length ? `${s}{${e.zhOrder[idx]}}` : s)).join('')])),
            rawRules
        ).mergedRules;

    const rawRuleSet = new Set(rawRules || []);
    const rawRuleIndexMap = new Map((rawRules || []).map((r, idx) => [r, idx]));
    const entryByRule = new Map((templateEntries || []).map(e => [e.rule, e]));
    const compiled = effectiveMerged.map((rule, idx) => ({
        idx,
        rule,
        isRaw: rawRuleSet.has(rule),
        regex: new RegExp(rule.pattern, rule.caseSensitive ? '' : 'i')
    }));

    const shadowedTemplates = [];
    const crossFileDuplicates = [];

    for (const item of compiled) {
        const entry = entryByRule.get(item.rule);
        if (!entry) continue;
        const probes = buildTemplateProbes(entry);
        if (probes.length === 0) continue;

        let shadowedByRule = null;
        for (let j = 0; j < item.idx; j++) {
            const prev = compiled[j];
            if (probes.every(pr => prev.regex.test(pr))) {
                shadowedByRule = prev.rule;
                const prevEntry = entryByRule.get(prev.rule);
                shadowedTemplates.push({
                    key: entry.sourceKey,
                    pattern: entry.rule.pattern,
                    bySource: prev.isRaw ? 'rules.json' : 'templates.json',
                    byPattern: prev.rule.pattern,
                    byKey: prevEntry ? prevEntry.sourceKey : null,
                    byRuleIndex: prev.isRaw ? rawRuleIndexMap.get(prev.rule) : null
                });
                break;
            }
        }

        const tplHasTransOrSafe = entry.slots.some(s => s.kind === 'trans' || s.kind === 'safe');
        for (const other of compiled) {
            if (!other.isRaw || other.rule === shadowedByRule) continue;
            if (!probes.every(pr => {
                if (!other.regex.test(pr)) return false;
                return pr.replace(item.regex, item.rule.replacement) === pr.replace(other.regex, other.rule.replacement);
            })) continue;
            const rawHasRawGroups = Array.isArray(other.rule.rawGroups) && other.rule.rawGroups.length > 0;
            if (tplHasTransOrSafe && rawHasRawGroups) continue;
            crossFileDuplicates.push({
                key: entry.sourceKey,
                ruleIndex: rawRuleIndexMap.get(other.rule),
                rulePattern: other.rule.pattern
            });
            break;
        }
    }

    return { shadowedTemplates, crossFileDuplicates };
}

function extractExprValueLiterals(exprStr) {
    if (!exprStr || !/["'`]/.test(exprStr)) return [];
    const acorn = getAcorn();
    let exprAst = null;
    try {
        exprAst = acorn.parseExpressionAt(exprStr, 0, { ecmaVersion: 'latest' });
    } catch {
        try {
            exprAst = acorn.parseExpressionAt(`(${exprStr})`, 0, { ecmaVersion: 'latest' });
        } catch {
            return [];
        }
    }
    const literals = [];
    const walkVal = node => {
        if (!node || typeof node !== 'object') return;
        switch (node.type) {
            case 'Literal':
                if (typeof node.value === 'string') literals.push(node.value);
                return;
            case 'TemplateLiteral':
                for (const q of node.quasis || []) {
                    const v = q?.value?.cooked ?? q?.value?.raw ?? '';
                    if (v) literals.push(v);
                }
                for (const ex of node.expressions || []) walkVal(ex);
                return;
            case 'ConditionalExpression':
                walkVal(node.consequent);
                walkVal(node.alternate);
                return;
            case 'LogicalExpression':
                if (node.operator === '&&') {
                    walkVal(node.right);
                } else {
                    walkVal(node.left);
                    walkVal(node.right);
                }
                return;
            case 'BinaryExpression':
                if (node.operator === '+') {
                    walkVal(node.left);
                    walkVal(node.right);
                }
                return;
            case 'ParenthesizedExpression':
                walkVal(node.expression);
                return;
            case 'SequenceExpression':
                if (Array.isArray(node.expressions) && node.expressions.length > 0) {
                    walkVal(node.expressions[node.expressions.length - 1]);
                }
                return;
            default:
                return;
        }
    };
    walkVal(exprAst);
    return literals;
}

function findUntranslatedExprLiterals(tpl, code, translator) {
    const hits = [];
    for (const expr of tpl.exprs || []) {
        const exprStr = code.slice(expr.start, expr.end);
        for (const lit of extractExprValueLiterals(exprStr)) {
            const norm = utils.normalizeText(lit);
            if (!norm || /[\u4e00-\u9fff]/.test(norm) || !/[a-zA-Z]{2,}/.test(norm)) continue;
            const nonTech = (norm.match(/\b[A-Za-z]{2,}\b/g) || [])
                .filter(word => !ALLOWED_TEMPLATE_TECH_WORDS.has(word.toLowerCase()));
            if (nonTech.length === 0) continue;
            const translated = translator && typeof translator.translateString === 'function'
                ? translator.translateString(lit)
                : null;
            const canTranslate = Boolean(translated && translated !== lit);
            if (canTranslate || extractor.isLikelyUserFacingText(norm)) {
                hits.push(norm);
            }
        }
    }
    return hits;
}

function auditFullLiveness(liveness, options = {}) {
    const { decodedSources = '', currentTextSet = null, tplMatchers = [], lsBinaryBuf = null, cloudTextSet = null, cloudTemplateSet = null, cloudRuleSet = null } = liveness || {};
    const { loaded = null, pruneDead = false } = options;
    const state = loaded || loadExistingTranslations();
    const dictData = state.rawByFile || loadRawDictionaries();

    const deadStatic = [];
    for (const dictFile of utils.DICT_FILES) {
        if (!dictData[dictFile]) continue;
        for (const [key, val] of Object.entries(dictData[dictFile])) {
            const lowerKey = utils.normalizeText(key).toLowerCase();
            if (!lowerKey) continue;
            if (cloudTextSet && cloudTextSet.has(lowerKey)) continue;
            if (currentTextSet && currentTextSet.has(lowerKey)) continue;
            if (decodedSources.includes(lowerKey)) continue;
            if (tplMatchers.some(re => re.test(lowerKey))) continue;
            if (existsInBinary(lsBinaryBuf, key)) continue;
            deadStatic.push({ file: dictFile, key, val });
        }
    }

    const templatesObj = state.templatesObj || utils.loadTemplates();
    const templateEntries = state.templateEntries || templateCompiler.compileAndMergeRules(templatesObj, []).templateEntries;
    const seenTemplates = new Map();
    const duplicateTemplates = [];
    const deadTemplates = [];
    const deadTemplateKeys = new Set();

    for (const entry of templateEntries) {
        const lowerKey = utils.normalizeText(entry.sourceKey).toLowerCase();
        if (seenTemplates.has(lowerKey)) {
            duplicateTemplates.push({ key: entry.sourceKey, prevKey: seenTemplates.get(lowerKey) });
        } else {
            seenTemplates.set(lowerKey, entry.sourceKey);
        }

        if (cloudTemplateSet && cloudTemplateSet.has(entry.sourceKey)) continue;
        const chunks = entry.fixedChunks && entry.fixedChunks.length > 0
            ? entry.fixedChunks
            : extractRuleLiteralChunks(entry.rule.pattern);
        if (chunks.length === 0) continue;
        const hitJs = chunks.some(chunk => decodedSources.includes(utils.normalizeText(chunk).toLowerCase()));
        if (hitJs) continue;
        if (chunks.some(chunk => existsInBinary(lsBinaryBuf, chunk))) continue;
        deadTemplates.push({ key: entry.sourceKey, zh: templatesObj[entry.sourceKey] });
        deadTemplateKeys.add(entry.sourceKey);
    }

    const rawRules = state.rawRules || utils.loadRules();
    const seenPatterns = new Map();
    const duplicateRules = [];
    const deadRules = [];
    const deadRuleIdx = new Set();

    for (let i = 0; i < rawRules.length; i++) {
        const rule = rawRules[i];
        const patternKey = `${rule.caseSensitive ? 'CS:' : 'CI:'}${rule.pattern}`;
        if (seenPatterns.has(patternKey)) {
            duplicateRules.push({ index: i, prevIndex: seenPatterns.get(patternKey), pattern: rule.pattern });
        } else {
            seenPatterns.set(patternKey, i);
        }

        if (cloudRuleSet && cloudRuleSet.has(rule.pattern)) continue;
        const chunks = extractRuleLiteralChunks(rule.pattern);
        if (chunks.length === 0) continue;
        const hitJs = chunks.some(chunk => decodedSources.includes(utils.normalizeText(chunk).toLowerCase()));
        if (hitJs) continue;
        if (chunks.some(chunk => existsInBinary(lsBinaryBuf, chunk))) continue;
        deadRules.push({ index: i, pattern: rule.pattern, replacement: rule.replacement });
        deadRuleIdx.add(i);
    }

    const { shadowedTemplates, crossFileDuplicates } = auditTemplateRuleOverlaps({
        templateEntries,
        rawRules,
        mergedRules: state.mergedRules
    });

    let pruned = false;
    if (pruneDead && (deadStatic.length > 0 || deadTemplates.length > 0 || deadRules.length > 0)) {
        const touched = new Set();
        for (const entry of deadStatic) {
            if (dictData[entry.file] && Object.prototype.hasOwnProperty.call(dictData[entry.file], entry.key)) {
                delete dictData[entry.file][entry.key];
                touched.add(entry.file);
            }
        }
        for (const dictFile of touched) writeSortedDictFile(dictFile, dictData[dictFile]);
        if (deadTemplates.length > 0) {
            const nextTemplates = { ...templatesObj };
            for (const key of deadTemplateKeys) delete nextTemplates[key];
            writeSortedDictFile('templates.json', nextTemplates);
        }
        if (deadRules.length > 0) {
            const nextRules = rawRules.filter((_, idx) => !deadRuleIdx.has(idx));
            fs.writeFileSync(
                path.join(utils.DICTS_DIR, 'rules.json'),
                JSON.stringify(nextRules, null, 4).replace(/\n/g, '\r\n') + '\r\n',
                'utf8'
            );
        }
        pruned = true;
    }

    return { deadStatic, deadTemplates, duplicateTemplates, deadRules, duplicateRules, shadowedTemplates, crossFileDuplicates, pruned };
}

function auditBundleRewriteQuality({ mainJs, mainAnalysis, translator, config, fragmentEntries, fragments }) {
    const { code: rewrittenMain } = bundleRewriter.rewriteBundleSource(mainJs, translator, config);
    new vm.Script(rewrittenMain, { filename: 'main.js' });

    const rewrittenUi = astAnalyzer.analyzeJs(rewrittenMain, {
        collectStrings: false,
        collectTemplates: true,
        collectUi: true,
        normalizeFn: utils.normalizeText
    });
    const mixedMap = new Map();
    const recordMixed = (raw, items) => {
        if (!items || items.length === 0) return;
        let bucket = mixedMap.get(raw);
        if (!bucket) {
            bucket = new Set();
            mixedMap.set(raw, bucket);
        }
        for (const item of items) bucket.add(item);
    };

    for (const tpl of rewrittenUi.reactUiTemplates) {
        if (!/[\u4e00-\u9fff]/.test(tpl.raw)) continue;
        const staticPart = tpl.raw
            .replace(/\$\{(?:[^{}]|\{[^{}]*\})*\}/g, ' ')
            .replace(/\bBuild\s+with\b/gi, ' ');
        const residual = (staticPart.match(/\b[A-Za-z]{2,}\b/g) || [])
            .filter(word => !ALLOWED_TEMPLATE_TECH_WORDS.has(word.toLowerCase()));
        recordMixed(tpl.raw, residual);
    }

    for (const tpl of [...rewrittenUi.allTemplates, ...rewrittenUi.allConcatTemplates]) {
        if (!/[\u4e00-\u9fff]/.test(tpl.quasis.join(''))) continue;
        const exprResiduals = findUntranslatedExprLiterals(tpl, rewrittenMain, translator);
        if (exprResiduals.length > 0) {
            const raw = tpl.quasis.map((q, idx) => (
                idx < tpl.exprs.length ? `${q}\${${rewrittenMain.slice(tpl.exprs[idx].start, tpl.exprs[idx].end)}}` : q
            )).join('');
            recordMixed(raw, exprResiduals);
        }
    }

    const mixedTemplates = Array.from(mixedMap.entries()).map(([raw, set]) => ({
        raw,
        residual: Array.from(set)
    }));

    const trackedRules = (fragmentEntries || []).map(entry => ({
        sourceKey: entry.sourceKey,
        containerRe: new RegExp(entry.rule.containerPattern, 'i'),
        matchNested: Boolean(entry.rule.matchNested),
        hits: 0,
        reps: (entry.rule.nodeReplacements || []).map(replacement => ({
            match: replacement.match,
            re: new RegExp(replacement.match, 'i'),
            optional: entry.optionalMatches.has(replacement.match),
            hits: 0
        }))
    }));
    const ruleByKey = new Map(trackedRules.map(rule => [rule.sourceKey, rule]));

    const multiChildFrames = mainAnalysis
        ? mainAnalysis.reactUiMultiChild
        : astAnalyzer.analyzeJs(mainJs, { collectStrings: false, collectTemplates: false, collectUi: true, normalizeFn: utils.normalizeText }).reactUiMultiChild;
    for (const ceFrame of multiChildFrames) {
        const sim = utils.normalizeText(ceFrame.flat);
        const stripped = utils.normalizeText(ceFrame.flat.replace(/^1+(?=[A-Za-z])/, ''));
        for (const rule of trackedRules) {
            if (!rule.containerRe.test(sim) && (stripped === sim || !rule.containerRe.test(stripped))) continue;
            rule.hits++;
            const targets = rule.matchNested ? (ceFrame.nestedLits || ceFrame.lits) : ceFrame.lits;
            for (const lit of targets) {
                for (const rep of rule.reps) {
                    if (rep.re.test(lit)) rep.hits++;
                }
            }
        }
    }

    const deadSubRules = [];
    for (const rule of trackedRules) {
        if (rule.hits === 0) continue;
        for (const rep of rule.reps) {
            if (!rep.optional && rep.hits === 0) {
                deadSubRules.push({ sourceKey: rule.sourceKey, match: rep.match });
            }
        }
    }

    const idempotencyIssues = [];
    for (const [enTpl, rawSpec] of Object.entries(fragments || {})) {
        const zhTpl = typeof rawSpec === 'object' ? rawSpec.zh : rawSpec;
        const zhProbe = utils.normalizeText(zhTpl.replace(/\{\*\}/g, '').replace(/\{#?\d+\}/g, '5'));
        const rule = ruleByKey.get(enTpl);
        if (rule && !rule.containerRe.test(zhProbe)) {
            idempotencyIssues.push(`中文译态未命中容器正则: ${enTpl}`);
        }
    }

    return { mixedTemplates, deadSubRules, idempotencyIssues };
}

module.exports = {
    validateRegexRules,
    loadExistingTranslations,
    auditAndCleanDictionaries,
    auditTemplateRuleOverlaps,
    auditFullLiveness,
    auditBundleRewriteQuality
};
