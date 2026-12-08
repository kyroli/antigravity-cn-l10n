const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const bundleRewriter = require('../src/runtime/bundleRewriter');
const templateCompiler = require('../src/templateCompiler');
const { createTranslator } = require('../src/runtime/translator');

function makeReactPrefix(count = 55) {
    let prefix = '';
    for (let i = 0; i < count; i++) {
        prefix += 'R.createElement("div",null,"");';
    }
    return prefix;
}

function makeTranslatorAndConfig(dict = {}, templates = {}, extraConfig = {}) {
    const { templateEntries, mergedRules } = templateCompiler.compileAndMergeRules(templates, []);
    const staticTemplateIndex = templateCompiler.buildStaticTemplateIndex(templateEntries);
    const translator = createTranslator(dict, mergedRules, {});
    const config = Object.assign({ staticTemplateIndex }, extraConfig);
    return { translator, config };
}

function evalExpressionInBundle(rewrittenCode, exportVarName, ctx = {}) {
    const sandbox = Object.assign({
        R: {
            createElement: (tag, props, ...children) => ({ tag, props, children })
        }
    }, ctx);
    vm.runInNewContext(rewrittenCode, sandbox, { filename: 'test-bundle.js' });
    return sandbox[exportVarName];
}

test('bundleRewriter: 导出共享常量与辅助函数供 astAnalyzer 复用', () => {
    assert.equal(typeof bundleRewriter.detectReactIdent, 'function');
    assert.equal(typeof bundleRewriter.isTechnicalTemplate, 'function');
    assert.ok(bundleRewriter.UI_PROP_KEYS instanceof Set);
    assert.ok(bundleRewriter.OBJ_UI_PROP_KEYS instanceof Set);
    assert.ok(bundleRewriter.SKIP_TAGS instanceof Set);
    assert.ok(bundleRewriter.SCHEMA_SIBLING_KEYS instanceof Set);
});

test('bundleRewriter: 重叠编辑保留内层静态译文 ("Error: " + (p || "Run command step not found")) 且 stats.rewrittenSites 准确', () => {
    const { translator, config } = makeTranslatorAndConfig(
        { 'Run command step not found': '未找到运行命令步骤' },
        { 'Error: {0}': '错误：{0}' }
    );
    const source = makeReactPrefix()
        + 'var result = R.createElement("div", null, "Error: " + (p || "Run command step not found"));';

    const { code, stats } = bundleRewriter.rewriteBundleSource(source, translator, config);

    // 语法合法且可运行求值
    new vm.Script(code, { filename: 'overlap.js' });
    const node = evalExpressionInBundle(code, 'result', { p: '' });
    assert.equal(node.children[0], '错误：未找到运行命令步骤');

    const nodeWithP = evalExpressionInBundle(code, 'result', { p: 'EACCES' });
    assert.equal(nodeWithP.children[0], '错误：EACCES');

    // stats.rewrittenSites 应准确反映实际应用到最终输出的编辑数（外层合并后应为 1，而不是虚报重叠丢弃的 2）
    assert.equal(stats.templateSites, 1);
    assert.equal(stats.rewrittenSites, 1, `重叠编辑不应重复计数，实际 rewrittenSites=${stats.rewrittenSites}`);
});

test('bundleRewriter: >>>= 操作符正常词法扫描且不破坏后续 UI 站点重写', () => {
    const { translator, config } = makeTranslatorAndConfig({
        'Settings': '设置',
        'Cancel': '取消'
    });
    const source = makeReactPrefix()
        + 'var x = 16; x >>>= 2;'
        + 'var ui = R.createElement("div", { title: "Settings" }, (x >>>= 1) ? "Cancel" : "Settings");';

    const { code } = bundleRewriter.rewriteBundleSource(source, translator, config);
    new vm.Script(code, { filename: 'ushr-assign.js' });
    const ui = evalExpressionInBundle(code, 'ui');
    assert.equal(ui.props.title, '设置');
    assert.equal(ui.children[0], '取消');
});

test('bundleRewriter: decodeJsStringBody 正确处理转义反斜杠 \\\\u0041 而不误解码为 \\A', () => {
    // 词典中收录字面量 "Literal \\u0041 ok"（带真实反斜杠 + u0041）
    const { translator, config } = makeTranslatorAndConfig({
        'Literal \\u0041 ok': '字面量 \\u0041 正常',
        'Literal \\A ok': '错误误解码'
    });
    // JS 源码字面量: "Literal \\u0041 ok" 运行时值为 Literal \u0041 ok
    const source = makeReactPrefix()
        + 'var ui = R.createElement("span", null, "Literal \\\\u0041 ok");';

    const { code } = bundleRewriter.rewriteBundleSource(source, translator, config);
    new vm.Script(code, { filename: 'escape-backslash.js' });
    const ui = evalExpressionInBundle(code, 'ui');
    assert.equal(ui.children[0], '字面量 \\u0041 正常');
});

test('bundleRewriter: expandStringTernaryExpr 支持 ${(...)} 嵌套括号复数三元展开', () => {
    const { translator, config } = makeTranslatorAndConfig(
        {},
        { '{#0} file(s)': '{0} 个文件' }
    );
    const source = makeReactPrefix()
        + 'var ui = R.createElement("span", null, `${count} file${(count === 1 ? "" : "s")}`);';

    const { code, stats } = bundleRewriter.rewriteBundleSource(source, translator, config);
    new vm.Script(code, { filename: 'paren-ternary.js' });
    assert.equal(stats.templateSites, 1, '带括号的 ${(count === 1 ? "" : "s")} 应命中静态模板');
    assert.equal(evalExpressionInBundle(code, 'ui', { count: 1 }).children[0], '1 个文件');
    assert.equal(evalExpressionInBundle(code, 'ui', { count: 3 }).children[0], '3 个文件');
});

test('bundleRewriter: 关键字前导 (return/typeof/await/yield 等) 后接括号或模板不被误判为 call 或 tagged template', () => {
    const { translator, config } = makeTranslatorAndConfig(
        {
            'Settings': '设置',
            'Cancel': '取消'
        },
        {
            'Error: {0}': '错误：{0}',
            'Status: {0}': '状态：{0}'
        }
    );
    // 1. await ("Settings") 与 typeof ("Cancel") 在 ce-child 内不应因误判为 call 而丢失 inCeChild
    // 2. "Status: " + await `Settings` 中的无插值模板不应被误判为 tagged template 而破坏 concat
    // 3. return (`Error: ${msg}`) 在对象或函数体内正常解析且不破坏后续扫描
    const source = makeReactPrefix()
        + 'async function render(msg, flag) {'
        + '  const a = R.createElement("div", null, await ("Settings"));'
        + '  const b = R.createElement("div", null, flag ? (typeof ("Cancel")) : "Cancel");'
        + '  const c = R.createElement("div", null, "Status: " + await `ok`);'
        + '  function inner() { return (`Error: ${msg}`); }'
        + '  return { a, b, c, inner };'
        + '}';

    const { code } = bundleRewriter.rewriteBundleSource(source, translator, config);
    new vm.Script(code, { filename: 'keyword-preceder.js' });

    assert.ok(code.includes('"设置"'), 'await ("Settings") 中的 "Settings" 应被正确识别并改写');
    assert.ok(code.includes('"取消"'), 'typeof ("Cancel") / 三元中的 "Cancel" 应被正确改写');
    assert.ok(code.includes('状态：'), '"Status: " + await `ok` 不应因 isTagged 误判而破坏拼接模板');
});
