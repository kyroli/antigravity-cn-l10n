const test = require('node:test');
const assert = require('node:assert/strict');
const utils = require('../src/utils');
const templateCompiler = require('../src/templateCompiler');
const { createTranslator } = require('../src/runtime/translator');

function createFullTranslator() {
    const allDict = utils.loadDictionary();
    const rawRules = utils.loadRules();
    const templates = utils.loadTemplates();
    const config = utils.loadConfig();
    const { mergedRules } = templateCompiler.compileAndMergeRules(templates, rawRules);
    return createTranslator(allDict, mergedRules, config);
}

test('词典专项: common.json 4 条 "· ..." 译文无多余前导空格', () => {
    const byFile = utils.loadDictionariesByFile();
    const common = byFile['common.json'] || {};
    const expected = {
        '· Connected': '· 已连接',
        '· Expired': '· 已过期',
        '· Not signed in': '· 未登录',
        '· Retry': '· 重试'
    };
    for (const [k, v] of Object.entries(expected)) {
        assert.equal(common[k], v, `common.json["${k}"] 不应带前导空格`);
    }
});

test('词典专项: target in {0} filter 译文修饰关系正确', () => {
    const templates = utils.loadTemplates();
    assert.equal(templates['target in {0} filter'], '{0} 过滤器中的目标');

    const translator = createFullTranslator();
    assert.equal(translator.translateString('target in allowlist filter'), 'allowlist 过滤器中的目标');
});

test('词典专项: agents.json 中 3 条 the host 校验提示译为 "宿主应用"', () => {
    const byFile = utils.loadDictionariesByFile();
    const agents = byFile['agents.json'] || {};
    const hostKeys = [
        'Allow stays disabled until the host verifies this app. You can wait, retry, or deny.',
        "Couldn't verify this app with the host. Allow stays disabled — deny this request.",
        "Couldn't verify this app with the host. Allow stays disabled — retry or deny."
    ];
    for (const key of hostKeys) {
        const val = agents[key];
        assert.ok(typeof val === 'string' && val.length > 0, `缺少词条: ${key}`);
        assert.ok(val.includes('宿主应用'), `期望译文包含 "宿主应用"，实际: ${val}`);
        assert.ok(!val.includes('主机'), `译文不应再将 the host 译为 "主机"，实际: ${val}`);
    }
});

test('词典专项: 过宽全局规则不再误伤常见英文句子', () => {
    const translator = createFullTranslator();

    const afterRes = translator.translateString('After 5 minutes');
    assert.ok(!afterRes || !afterRes.startsWith('变更后：'), `After 5 minutes 被过宽规则误伤: ${afterRes}`);

    const beforeRes = translator.translateString('Before continuing');
    assert.ok(!beforeRes || !beforeRes.startsWith('变更前：'), `Before continuing 被过宽规则误伤: ${beforeRes}`);

    const whenRes = translator.translateString('When you close this window, agents keep running.');
    assert.ok(!whenRes || !whenRes.startsWith('触发条件：'), `When you close... 被过宽规则误伤: ${whenRes}`);

    const usingRes = translator.translateString('Using default configuration');
    assert.ok(!usingRes || !usingRes.includes('default configuration'), `Using default configuration 被过宽规则半截误伤: ${usingRes}`);

    const fromRes = translator.translateString('From the settings page');
    assert.ok(!fromRes || !fromRes.includes('the settings page'), `From the settings page 被过宽规则半截误伤: ${fromRes}`);
});

test('词典专项: Accessibility 权限提示正确译为 "辅助功能"', () => {
    const translator = createFullTranslator();
    const res1 = translator.translateString('The app needs Accessibility to use your computer.');
    assert.ok(res1 && res1.includes('辅助功能') && !res1.includes('Accessibility'), `实际输出: ${res1}`);

    const res2 = translator.translateString('Antigravity needs Accessibility to use your computer.');
    assert.ok(res2 && res2.includes('辅助功能') && !res2.includes('Accessibility'), `实际输出: ${res2}`);
});

test('词典专项: Notebook、Started during、open threads 术语统一', () => {
    const byFile = utils.loadDictionariesByFile();
    const agents = byFile['agents.json'] || {};
    const templates = utils.loadTemplates();

    // 1. Notebook 术语统一（不混用“笔记本”）
    const notebookKeys = [
        'Executed notebook',
        'Executed notebook cells',
        'Executing notebook',
        'Executing notebook cells',
        'Failed to execute notebook',
        'Failed to execute notebook cells'
    ];
    for (const k of notebookKeys) {
        assert.ok(agents[k] && agents[k].includes('Notebook'), `agents.json["${k}"] 应使用 Notebook，实际=${agents[k]}`);
        assert.ok(!agents[k].includes('笔记本'), `agents.json["${k}"] 不应混用 "笔记本"，实际=${agents[k]}`);
    }
    assert.ok(
        templates['Invalid notebook JSON: {0}'] && templates['Invalid notebook JSON: {0}'].includes('Notebook') && !templates['Invalid notebook JSON: {0}'].includes('笔记本'),
        `Invalid notebook JSON 模板应统一用 Notebook，实际=${templates['Invalid notebook JSON: {0}']}`
    );

    // 2. Started during 风格对齐
    assert.equal(
        templates['Started during "{0}". Show in main conversation'],
        '在“{0}”期间启动。在主对话中显示'
    );
    assert.equal(
        templates['Started during "{0}". Show in subagent conversation'],
        '在“{0}”期间启动。在子 Agent 对话中显示'
    );

    // 3. open threads 不再直译为“打开的话题”
    for (const [k, v] of Object.entries(agents)) {
        if (/\bopen threads\b/i.test(k)) {
            assert.ok(!v.includes('打开的话题') && !v.includes('打开话题'), `agents.json["${k}"] 不应译为“打开的话题”，实际=${v}`);
        }
    }
});

test('词典专项: Open (Live|Voice) transcript 规则译文一致性与局部日期/时长翻译', () => {
    const translator = createFullTranslator();

    const r1 = translator.translateString('Open Live transcript, Today · 2m 10s');
    assert.ok(r1 && r1.startsWith('打开') && r1.includes('转录'), `Open Live transcript 未命中: ${r1}`);
    assert.ok(!r1.includes('Today') && !r1.includes('2m 10s'), `Open Live transcript 日期/时长未翻译: ${r1}`);

    const r2 = translator.translateString('Open Voice transcript, Today · 2m 10s. Summarizing call');
    assert.ok(r2 && r2.includes('正在总结通话'), `Open Voice transcript Summarizing 未命中: ${r2}`);
    assert.ok(!r2.includes('Today') && !r2.includes('2m 10s'), `Open Voice transcript Summarizing 日期/时长未翻译: ${r2}`);
});

test('词典专项: Electron 菜单 Deny && Stop 与动态托盘代理计数均可正常翻译', () => {
    const byFile = utils.loadDictionariesByFile();
    const menusDict = byFile['menus.json'] || {};
    const rawRules = utils.loadRules();
    const templates = utils.loadTemplates();
    const config = utils.loadConfig();
    const { mergedRules } = templateCompiler.compileAndMergeRules(templates, rawRules);
    const menuTranslator = createTranslator(menusDict, mergedRules, config);

    const denyStop = menuTranslator.translateMenuLabel('Deny && Stop');
    assert.ok(denyStop && denyStop !== 'Deny && Stop' && /[\u4e00-\u9fff]/.test(denyStop), `Deny && Stop 菜单应能正确译为中文，实际=${denyStop}`);

    const running1 = menuTranslator.translateMenuLabel('1 agent running');
    const running3 = menuTranslator.translateMenuLabel('3 agents running');
    assert.ok(running1 && /[\u4e00-\u9fff]/.test(running1), `1 agent running 托盘菜单未命中，实际=${running1}`);
    assert.ok(running3 && /[\u4e00-\u9fff]/.test(running3), `3 agents running 托盘菜单未命中，实际=${running3}`);
});

test('词典专项: templates.json 与 rules.json 无跨文件重复或完全遮蔽冲突', () => {
    const templates = utils.loadTemplates();
    const rawRules = utils.loadRules();

    // 确认审查报告中发现的两组跨文件冲突已消除（不会同时存在于两文件）
    const hasDeletedTpl = Object.keys(templates).some(k => /^Deleted \{#0\} recording\(s\)/i.test(k));
    const hasDeletedRule = rawRules.some(r => /^\^Deleted \(\\d\+\) recordings\?/i.test(r.pattern));
    assert.ok(!(hasDeletedTpl && hasDeletedRule), 'Deleted recordings 规则不应同时重复存在于 templates.json 与 rules.json');

    const hasEmbedTpl = Object.keys(templates).some(k => /^Invalid embed:/i.test(k));
    const hasEmbedRule = rawRules.some(r => /^\^Invalid embed:/i.test(r.pattern));
    assert.ok(!(hasEmbedTpl && hasEmbedRule), 'Invalid embed 规则不应同时重复存在于 templates.json 与 rules.json');
});

test('词典专项: v2.40.0 新增模板与保留字面量回归校验', () => {
    const translator = createFullTranslator();

    const quotaRes = translator.translateString('Out of quota · resets in 2h 30m');
    assert.ok(quotaRes && quotaRes.includes('配额已耗尽') && !quotaRes.includes('2h 30m'), `Out of quota 模板未正确翻译耗时: ${quotaRes}`);

    const embedRes = translator.translateString('Blocked or slow to embed. Open it in Workspace instead.');
    assert.ok(embedRes && embedRes.includes('工作区'), `embed 提示未正确翻译槽位: ${embedRes}`);

    assert.equal(
        translator.translateString('1 invite, review project invitations'),
        '1 个邀请，查看项目邀请'
    );

    assert.equal(
        translator.translateString('https://mcp.example.com · Connected'),
        'https://mcp.example.com · 已连接'
    );

    assert.equal(
        translator.translateString('extra high'),
        null,
        '内部推理强度标识符 extra high 不应被翻译'
    );
});
