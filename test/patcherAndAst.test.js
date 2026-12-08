const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const patcher = require('../src/patcher');
const { buildFrameScript } = require('../src/runtime/main');
const astAnalyzer = require('../src/inspector/astAnalyzer');
const auditor = require('../src/inspector/auditor');
const templateCompiler = require('../src/templateCompiler');
const { createTranslator } = require('../src/runtime/translator');
const utils = require('../src/utils');

test('patcher: frameConfig 仅保留 frame 自身 fragmentPatterns，不再复制 98 条 Hub fragmentPatterns', () => {
    const config = utils.loadConfig();
    const expectedFrameFragCount = Array.isArray(config?.frame?.fragmentPatterns)
        ? config.frame.fragmentPatterns.length
        : 0;

    const fakeAsarReader = {
        readFile(rel) {
            if (rel === 'dist/main.js') return "'use strict';\nmodule.exports = {};\n";
            if (rel === 'dist/preload.js') return "'use strict';\n";
            return null;
        }
    };

    const patchMap = patcher.generatePatchMap(fakeAsarReader);
    assert.ok(patchMap['dist/l10n/data.json'], '应生成 dist/l10n/data.json');

    const l10nData = JSON.parse(patchMap['dist/l10n/data.json']);
    assert.ok(
        Array.isArray(l10nData.hubConfig.fragmentPatterns) && l10nData.hubConfig.fragmentPatterns.length >= 90,
        `hubConfig.fragmentPatterns 应包含全部 Hub 片段规则，实际=${l10nData.hubConfig.fragmentPatterns?.length}`
    );
    assert.equal(
        l10nData.frameConfig.fragmentPatterns.length,
        expectedFrameFragCount,
        `frameConfig.fragmentPatterns 不应再包含 Hub 规则，期望=${expectedFrameFragCount}，实际=${l10nData.frameConfig.fragmentPatterns.length}`
    );

    const frameScript = buildFrameScript(l10nData);
    new vm.Script(frameScript, { filename: 'framePayload.js' });
    const frameBytes = Buffer.byteLength(frameScript, 'utf8');
    assert.ok(
        frameBytes < 270 * 1024,
        `剥离零命中 Hub fragmentPatterns 后 buildFrameScript 体积应明显小于原 294.7 KB，实际=${(frameBytes / 1024).toFixed(1)} KB`
    );
});

test('astAnalyzer: TemplateLiteral 拼接不产生奇数反引号截断区间', () => {
    const source = [
        'const a = `Hello ${name}` + " world";',
        'const b = "Prefix: " + `${value}`;',
        'const c = `${left} - ` + `${right}`;',
        'const d = "Start " + `mid ${x}` + " end";'
    ].join('\n');

    const analysis = astAnalyzer.analyzeJs(source, {
        collectStrings: false,
        collectTemplates: true,
        collectUi: false,
        normalizeFn: utils.normalizeText
    });

    assert.ok(analysis.allConcatTemplates.length >= 4, `期望提取到 4 条拼接模板，实际=${analysis.allConcatTemplates.length}`);
    for (const tpl of analysis.allConcatTemplates) {
        const snippet = source.slice(tpl.start, tpl.end);
        const backtickCount = (snippet.match(/`/g) || []).length;
        assert.equal(
            backtickCount % 2,
            0,
            `拼接模板区间出现奇数反引号截断: snippet=${JSON.stringify(snippet)} [${tpl.start}..${tpl.end}]`
        );
    }
});

test('astAnalyzer: ObjectExpression 中直接字符串 Literal 与条件表达式对 comparedLiterals 过滤保持一致', () => {
    const source = [
        'const obj = {',
        '  label: "status_ready",',
        '  title: cond ? "status_busy" : "Visible Title",',
        '  description: "Standalone Description"',
        '};',
        'if (state === "status_ready" || state === "status_busy") {',
        '  doWork();',
        '}'
    ].join('\n');

    const analysis = astAnalyzer.analyzeJs(source, {
        collectStrings: true,
        collectTemplates: false,
        collectUi: true,
        normalizeFn: utils.normalizeText
    });

    assert.equal(
        analysis.uiStrings.has('status_ready'),
        false,
        'ObjectExpression 直接字符串 Literal 被 === 比较后应同样被 comparedLiterals 过滤'
    );
    assert.equal(
        analysis.uiStrings.has('status_busy'),
        false,
        'ObjectExpression 条件表达式字符串被 === 比较后应被 comparedLiterals 过滤'
    );
    assert.equal(analysis.uiStrings.has('Visible Title'), true);
    assert.equal(analysis.uiStrings.has('Standalone Description'), true);
});

test('utils.getResourcesDir: 传入有效 installDir 时直接复用而不忽略参数', () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-l10n-test-'));
    try {
        const resDir = path.join(tmpBase, 'resources');
        fs.mkdirSync(resDir, { recursive: true });
        fs.writeFileSync(path.join(resDir, 'app.asar'), '');

        const detected = utils.getResourcesDir(tmpBase);
        assert.equal(
            path.resolve(detected),
            path.resolve(resDir),
            'getResourcesDir(installDir) 应复用调用方传入的 installDir'
        );
    } finally {
        fs.rmSync(tmpBase, { recursive: true, force: true });
    }
});

test('auditor.auditTemplateRuleOverlaps: 检出跨文件遮蔽与等价重复规则', () => {
    const templates = {
        'Deleted {#0} recording(s) ({~1})': '已删除 {0} 条录音 ({1})',
        'Invalid embed: {0} ({1})': '无效的嵌入项：{0} ({1})'
    };
    const rawRules = [
        { pattern: '^Deleted (\\d+) recordings? \\(([^)]+)\\)$', replacement: '已删除 $1 条录音 ($2)', rawGroups: [1, 2] },
        { pattern: '^Invalid embed: (.+) \\((.+)\\)$', replacement: '无效的嵌入项：$1 ($2)', rawGroups: [1, 2] }
    ];
    const { templateEntries, mergedRules } = templateCompiler.compileAndMergeRules(templates, rawRules);
    const { shadowedTemplates, crossFileDuplicates } = auditor.auditTemplateRuleOverlaps({
        templateEntries,
        rawRules,
        mergedRules
    });

    assert.ok(
        shadowedTemplates.some(item => item.key === 'Deleted {#0} recording(s) ({~1})'),
        '应检出被 rules.json 遮蔽的 Deleted recording(s) 模板'
    );
    assert.ok(
        shadowedTemplates.some(item => item.key === 'Invalid embed: {0} ({1})')
        || crossFileDuplicates.some(item => item.key === 'Invalid embed: {0} ({1})'),
        '应检出与 rules.json 冲突/重复的 Invalid embed 模板'
    );
});

test('auditor.auditBundleRewriteQuality: 准确检出内层未翻译用户英文，但不对非用户态技术标识符误报', () => {
    let prefix = '';
    for (let i = 0; i < 55; i++) prefix += 'R.createElement("div",null,"");';

    const translator = createTranslator({ 'Run command step not found': '未找到运行命令步骤' }, [], {});

    // 1. 故意放入已译外层但内层未翻译用户态英文的模板，应被检出
    const badCode = prefix + 'const x = `错误：${p || "Run command step not found"}`;';
    const badRes = auditor.auditBundleRewriteQuality({
        mainJs: badCode,
        translator,
        config: {},
        fragmentEntries: [],
        fragments: {}
    });
    assert.ok(
        badRes.mixedTemplates.some(m => m.residual.includes('Run command step not found')),
        `应检出内层未翻译英文，实际=${JSON.stringify(badRes.mixedTemplates)}`
    );

    // 2. 内层为非用户态代码标识符（未命中词典且不符合 isLikelyUserFacingText）不应因 null !== lit 误报
    const okCode = prefix + 'const x = `错误：${p || "status-idle"}`;';
    const okRes = auditor.auditBundleRewriteQuality({
        mainJs: okCode,
        translator,
        config: {},
        fragmentEntries: [],
        fragments: {}
    });
    assert.equal(
        okRes.mixedTemplates.length,
        0,
        `非用户态技术标识符不应误报为 mixedTemplates，实际=${JSON.stringify(okRes.mixedTemplates)}`
    );
});
