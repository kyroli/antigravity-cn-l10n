const test = require('node:test');
const assert = require('node:assert/strict');
const { createTranslator } = require('../src/runtime/translator');
const { installDomTranslator } = require('../src/runtime/dom');
const { installMainHooks } = require('../src/runtime/main');
const templateCompiler = require('../src/templateCompiler');
const utils = require('../src/utils');

test('translator: safeGroups 跳过无空格单词查词，transGroups 正确翻译 Accessibility', () => {
    const dict = {
        'Accessibility': '辅助功能',
        'Screen Recording': '屏幕录制'
    };
    const safeEntry = templateCompiler.compileTemplateEntry(
        'The app needs {?0} to use your computer.',
        '应用需要 {0} 才能操作您的电脑。'
    );
    const transEntry = templateCompiler.compileTemplateEntry(
        'The app needs {~0} to use your computer.',
        '应用需要 {0} 才能操作您的电脑。'
    );

    const safeTranslator = createTranslator(dict, [safeEntry.rule], {});
    assert.equal(
        safeTranslator.translateString('The app needs Accessibility to use your computer.'),
        '应用需要 Accessibility 才能操作您的电脑。'
    );
    assert.equal(
        safeTranslator.translateString('The app needs Screen Recording to use your computer.'),
        '应用需要 屏幕录制 才能操作您的电脑。'
    );

    const transTranslator = createTranslator(dict, [transEntry.rule], {});
    assert.equal(
        transTranslator.translateString('The app needs Accessibility to use your computer.'),
        '应用需要 辅助功能 才能操作您的电脑。'
    );
});

test('translator: wildPrefilter 长文本性能保护且不误杀词典合法长译文', () => {
    const allDict = utils.loadDictionary();
    const rawRules = utils.loadRules();
    const templates = utils.loadTemplates();
    const config = utils.loadConfig();
    const { mergedRules } = templateCompiler.compileAndMergeRules(templates, rawRules);
    const translator = createTranslator(allDict, mergedRules, config);

    // 1. 确保词典中最长的合法条目仍能正常命中
    let longestKey = '';
    for (const k of Object.keys(allDict)) {
        if (k.length > longestKey.length) longestKey = k;
    }
    assert.equal(translator.translateString(longestKey), allDict[longestKey]);

    // 2. 5400+ 字符超长未命中文本 1,000 次应极快返回（原 305.6ms，应远低于 80ms）
    const longLog = ('INFO [2026-12-08] worker processed batch payload without matching ui rule; ').repeat(75);
    assert.ok(longLog.length > 5000);
    // 预热
    translator.translateString(longLog + 'warmup');

    const t0 = performance.now();
    for (let i = 0; i < 1000; i++) {
        assert.equal(translator.translateString(longLog + i), null);
    }
    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 80, `超长文本 1000 次未命中扫描耗时过高: ${elapsedMs.toFixed(1)}ms（期望 < 80ms）`);
});

test('translator: translateMenuLabel 正确处理单 & 快捷键与 Electron && 转义字面量 &', () => {
    const translator = createTranslator({
        'File': '文件',
        'Deny & Stop': '拒绝并停止',
        'Save && Exit': '保存并退出'
    }, [], {});

    assert.equal(translator.translateMenuLabel('&File'), '文件(&F)');
    assert.equal(translator.translateMenuLabel('Deny && Stop'), '拒绝并停止');
    assert.equal(translator.translateMenuLabel('&Deny && Stop'), '拒绝并停止(&D)');
});

test('translator: 支持零重编译复用 compiledRules 且保留动态托盘规则', () => {
    const rule = templateCompiler.compileTemplateEntry('{#0} agent(s) running', '{0} 个 Agent 运行中').rule;
    const allTranslator = createTranslator({ 'Settings': '设置' }, [rule], {});
    const menuTranslator = createTranslator({ 'Quit': '退出' }, allTranslator.compiledRules, {});

    assert.equal(menuTranslator.compiledRules, allTranslator.compiledRules);
    assert.equal(menuTranslator.translateMenuLabel('Quit'), '退出');
    assert.equal(menuTranslator.translateMenuLabel('2 agents running'), '2 个 Agent 运行中');
    assert.equal(menuTranslator.translateMenuLabel('Settings'), null);
});

test('dom.js: 支持 matchNested: true 嵌套片段匹配，且非 matchNested 规则不越级误匹配', () => {
    // 构造轻量零依赖 Mock DOM
    const ELEMENT_NODE = 1;
    const TEXT_NODE = 3;
    const DOCUMENT_FRAGMENT_NODE = 11;
    const DOCUMENT_NODE = 9;

    class MockText {
        constructor(value) {
            this.nodeType = TEXT_NODE;
            this.nodeValue = value;
            this.parentNode = null;
            this.parentElement = null;
        }
        get textContent() {
            return this.nodeValue;
        }
    }

    class MockElement {
        constructor(tagName, attrs = {}) {
            this.nodeType = ELEMENT_NODE;
            this.tagName = tagName.toUpperCase();
            this.className = attrs.class || '';
            this._attrs = { ...attrs };
            this.childNodes = [];
            this.parentNode = null;
            this.parentElement = null;
        }
        appendChild(child) {
            child.parentNode = this;
            child.parentElement = this;
            this.childNodes.push(child);
            return child;
        }
        get childElementCount() {
            return this.childNodes.filter(n => n.nodeType === ELEMENT_NODE).length;
        }
        get textContent() {
            return this.childNodes.map(n => n.textContent).join('');
        }
        getAttribute(name) {
            return Object.prototype.hasOwnProperty.call(this._attrs, name) ? this._attrs[name] : null;
        }
        setAttribute(name, val) {
            this._attrs[name] = String(val);
        }
        hasAttribute(name) {
            return Object.prototype.hasOwnProperty.call(this._attrs, name);
        }
        matches() {
            return false;
        }
    }

    const prevNode = global.Node;
    const prevDocument = global.document;
    const prevMO = global.MutationObserver;

    try {
        global.Node = { ELEMENT_NODE, TEXT_NODE, DOCUMENT_FRAGMENT_NODE, DOCUMENT_NODE };
        global.MutationObserver = class {
            observe() {}
            disconnect() {}
        };

        const root = new MockElement('html');
        const body = root.appendChild(new MockElement('body'));

        // 用例 1: 嵌套结构 <p><span>Messages now send immediately. Configure in </span><a>Settings</a><span>.</span></p>
        const pNested = body.appendChild(new MockElement('p'));
        const spanPrefix = pNested.appendChild(new MockElement('span'));
        const nestedPrefixText = spanPrefix.appendChild(new MockText('Messages now send immediately. Configure in '));
        const link = pNested.appendChild(new MockElement('a'));
        const linkText = link.appendChild(new MockText('Settings'));
        const spanDot = pNested.appendChild(new MockElement('span'));
        const nestedDotText = spanDot.appendChild(new MockText('.'));

        // 用例 2: 非 matchNested 规则遇到嵌套结构不应触发容器级联替换
        const pNonNested = body.appendChild(new MockElement('p'));
        const innerWrap = pNonNested.appendChild(new MockElement('span'));
        const nonNestedText = innerWrap.appendChild(new MockText('Only direct prefix '));
        const innerTarget = pNonNested.appendChild(new MockElement('strong'));
        innerTarget.appendChild(new MockText('Alice'));

        global.document = {
            documentElement: root,
            readyState: 'complete'
        };

        const fragmentRule = templateCompiler.compileSlotFragment(
            'Messages now send immediately. Configure in {0}.',
            { zh: '消息现在会立即发送。请在{0}中配置。', nested: true }
        ).rule;

        const directOnlyRule = templateCompiler.compileSlotFragment(
            'Only direct prefix {0}',
            '仅直接子节点前缀 {0}'
        ).rule;

        const translator = createTranslator({ 'Settings': '设置' }, [], {});
        installDomTranslator(translator, {
            fragmentPatterns: [fragmentRule, directOnlyRule]
        });

        assert.equal(nestedPrefixText.nodeValue, '消息现在会立即发送。请在');
        assert.equal(linkText.nodeValue, '设置');
        assert.equal(nestedDotText.nodeValue, '中配置。');

        // 非 matchNested 规则不应匹配嵌套在 <span> 内的文本节点
        assert.equal(nonNestedText.nodeValue, 'Only direct prefix ');
    } finally {
        if (prevNode === undefined) delete global.Node; else global.Node = prevNode;
        if (prevDocument === undefined) delete global.document; else global.document = prevDocument;
        if (prevMO === undefined) delete global.MutationObserver; else global.MutationObserver = prevMO;
    }
});

test('main.js: translateLiveMenuItems 更新状态时不发生 _rawLabel 过期回退覆盖', () => {
    const rule = templateCompiler.compileTemplateEntry('{#0} agent(s) running', '{0} 个 Agent 运行中').rule;
    const translator = createTranslator({ 'Quit': '退出' }, [rule], {});

    function FakeTray() {}
    FakeTray.prototype.setContextMenu = function (menu) {
        this._lastMenu = menu;
    };

    const fakeElectron = {
        Menu: {
            buildFromTemplate: t => ({ items: t }),
            setApplicationMenu: () => {}
        },
        Tray: FakeTray,
        dialog: {
            showMessageBox: () => {},
            showOpenDialog: () => {},
            showErrorBox: () => {}
        },
        app: {
            isReady: () => true
        }
    };

    installMainHooks(fakeElectron, translator, {});

    let clickedLabel = null;
    const item = {
        label: '1 agent running',
        click(menuItem) {
            clickedLabel = menuItem.label;
        }
    };
    const menu = { items: [item] };
    const tray = new FakeTray();

    // 第 1 次：命中规则译为中文
    tray.setContextMenu(menu);
    assert.equal(item.label, '1 个 Agent 运行中');
    item.click(item);
    assert.equal(clickedLabel, '1 agent running');

    // 第 2 次：动态更新为未命中词典的新英文状态，绝不能回退覆盖回旧译文 "1 个 Agent 运行中"
    item.label = 'Custom dynamic task #42';
    tray.setContextMenu(menu);
    assert.equal(item.label, 'Custom dynamic task #42', '未命中新文案不应被旧 _rawLabel 覆盖回旧译文');
    item.click(item);
    assert.equal(clickedLabel, 'Custom dynamic task #42');

    // 第 3 次：再次更新为新的可翻译英文状态，应更新译文且 _rawLabel 同步指向新英文
    item.label = '3 agents running';
    tray.setContextMenu(menu);
    assert.equal(item.label, '3 个 Agent 运行中');
    item.click(item);
    assert.equal(clickedLabel, '3 agents running', '更新为新命中译文后 click proxy 应返回新 _rawLabel');
});
