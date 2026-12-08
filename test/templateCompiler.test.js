const test = require('node:test');
const assert = require('node:assert/strict');
const templateCompiler = require('../src/templateCompiler');
const { createTranslator } = require('../src/runtime/translator');
const utils = require('../src/utils');

const {
    calcRuleSpecificity,
    compileTemplateEntry,
    compileAndMergeRules
} = templateCompiler;

test('calcRuleSpecificity: (s) 复数模板不应计入 openSlots 且不误算可选 s 长度', () => {
    const entry = compileTemplateEntry('{#0} file(s) changed', '已更改 {0} 个文件');
    const spec = calcRuleSpecificity(entry.rule.pattern);

    assert.equal(spec.numSlots, 1);
    assert.equal(spec.openSlots, 0, `(?:s)? 不应被计入 openSlots，实际 pattern=${entry.rule.pattern}`);

    // 与单数形态对比，(?:s)? 不应增加额外 literalLen
    const singularEntry = compileTemplateEntry('{#0} file changed', '已更改 {0} 个文件');
    const singularSpec = calcRuleSpecificity(singularEntry.rule.pattern);
    assert.equal(spec.literalLen, singularSpec.literalLen);
});

test('calcRuleSpecificity: (?:a|b) 非捕获多选组应计入最短分支长度且不增加 openSlots', () => {
    const spec = calcRuleSpecificity('^(\\d+) agents? (?:is|are) working quietly in the background\\.$');
    assert.equal(spec.numSlots, 1);
    assert.equal(spec.openSlots, 0, '(?:is|are) 不应计入 openSlots');
    // " agent " + "is"(最短2) + " working quietly in the background." >= 40
    assert.ok(spec.literalLen >= 40, `期望 literalLen >= 40，实际为 ${spec.literalLen}`);
});

test('calcRuleSpecificity: 含标点的 SSH 报错多选组不应排序下沉', () => {
    const sshPattern = "^(It's a binary file|It holds a key or certificate|It holds SSH public keys, like a \\.pub or authorized_keys file|It lists SSH host keys, like known_hosts|It starts with a byte-order mark|It's saved as UTF-16)\\. (Choose a file of ssh settings, such as ~/.ssh/config\\.|Save it as UTF-8 without a byte-order mark\\.)$";
    const spec = calcRuleSpecificity(sshPattern);

    assert.equal(spec.openSlots, 0, '含标点的字面量多选组不应被判为 openSlots');
    // 最短第一分支 "It's a binary file"(18) + ". "(2) + 最短第二分支 "Save it as UTF-8 without a byte-order mark."(43) => ~63
    assert.ok(spec.literalLen >= 55, `SSH 报错多选组 literalLen 过低: ${spec.literalLen}`);

    // 验证合并排序时排在较短的通用规则之前
    const genericRule = { pattern: '^(.+)\\. (.+)$', replacement: '$1。$2' };
    const sshRule = { pattern: sshPattern, replacement: '$1。$2' };
    const { mergedRules } = compileAndMergeRules({}, [genericRule, sshRule]);
    assert.equal(mergedRules[0].pattern, sshPattern);
});

test('calcRuleSpecificity: 可选字符 ?/* 与可选组 (?:...)? 不计入 literalLen', () => {
    const s1 = calcRuleSpecificity('^Deleted (\\d+) recordings?$');
    const s2 = calcRuleSpecificity('^Deleted (\\d+) recording$');
    assert.equal(s1.literalLen, s2.literalLen, 'recordings? 中的可选 s 不应计入 literalLen');
    assert.equal(s1.numSlots, 1);
    assert.equal(s1.openSlots, 0);

    const optGroup = calcRuleSpecificity('^Updated (?:on )?(.+)$');
    const noOptGroup = calcRuleSpecificity('^Updated (.+)$');
    assert.equal(optGroup.literalLen, noOptGroup.literalLen, '可选组 (?:on )? 不应计入 literalLen');
    assert.equal(optGroup.openSlots, 1);

    const starChar = calcRuleSpecificity('^Wait\\.* (.+)$');
    const plainChar = calcRuleSpecificity('^Wait (.+)$');
    assert.equal(starChar.literalLen, plainChar.literalLen, '带 * 量词的字符不应计入 literalLen');
});

test('calcRuleSpecificity: 小数数字捕获计入 numSlots，后行断言不计入 openSlots', () => {
    const decimalSpec = calcRuleSpecificity('^Took (\\d+(?:\\.\\d+)?)s$');
    assert.equal(decimalSpec.numSlots, 1, '(\\d+(?:\\.\\d+)?) 应计入 numSlots');
    assert.equal(decimalSpec.openSlots, 0, '(\\d+(?:\\.\\d+)?) 不应计入 openSlots');

    const lookbehindSpec = calcRuleSpecificity('^(?<=foo )bar (?<!baz )(.+)$');
    assert.equal(lookbehindSpec.openSlots, 1, '后行断言 (?<=...) 和 (?<!...) 不应计入 openSlots');
});

test('compileTemplateSegment: 面向已归一化文本生成纯字面量正则，避免不必要落入 wildRules', () => {
    const ellipsisTpl = compileTemplateEntry('Loading... {0}', '正在加载... {0}');
    assert.ok(!ellipsisTpl.rule.pattern.includes('(?:\\.\\.\\.|…)'), `模板正则不应包含灵活省略号组: ${ellipsisTpl.rule.pattern}`);
    assert.ok(!ellipsisTpl.rule.pattern.includes('\\s+'), `模板正则不应包含 \\s+: ${ellipsisTpl.rule.pattern}`);

    const quoteTpl = compileTemplateEntry("You're using {0}", '您正在使用 {0}');
    assert.ok(!quoteTpl.rule.pattern.includes("['’]"), `模板正则不应包含灵活引号字符类: ${quoteTpl.rule.pattern}`);

    // 确认 translator 实际可将带省略号/缩写的模板收入 wordBuckets（能正常翻译）
    const translator = createTranslator({}, [ellipsisTpl.rule, quoteTpl.rule], {});
    assert.equal(translator.translateString('Loading… workspace'), '正在加载... workspace');
    assert.equal(translator.translateString('You’re using Pro'), '您正在使用 Pro');
});

test('真实词典模板编译与分桶回归：全部 (s) 模板无误加 openSlots 且 wildRules 明显缩减', () => {
    const templates = utils.loadTemplates();
    const rawRules = utils.loadRules();
    const { templateEntries, mergedRules } = compileAndMergeRules(templates, rawRules);

    // 验证所有纯数字 + (s) 模板 openSlots 为 0
    for (const entry of templateEntries) {
        if (entry.sourceKey.includes('(s)') && entry.slots.every(s => s.kind === 'num')) {
            const spec = calcRuleSpecificity(entry.rule.pattern);
            assert.equal(
                spec.openSlots,
                0,
                `纯数字复数模板 "${entry.sourceKey}" 的 openSlots 应为 0，实际=${spec.openSlots} (${entry.rule.pattern})`
            );
        }
    }

    // 使用 translator.js 真实编译分桶结果验证 wildRules 相比原 184 条已有明显缩减
    const translator = createTranslator({}, mergedRules, {});
    const wildCount = translator.compiledRules.wildRules.length;
    assert.ok(wildCount < 170, `期望优化后 wildRules 数量显著低于原 184 条（<170），实际=${wildCount}`);
});
