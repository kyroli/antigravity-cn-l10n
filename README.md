# antigravity-cn-l10n

Antigravity（Windows）简体中文汉化补丁。通过 `app.asar` 运行时注入、本地 `/main.js` 改写代理与静态模板替换实现界面汉化。

## 使用方法

运行前需安装 [Node.js](https://nodejs.org/)，补丁部署与运行零外部依赖。

- **安装 / 更新**：下载单文件启动器 [Antigravity-L10n.bat](https://github.com/kyroli/antigravity-cn-l10n/releases/download/launcher/Antigravity-L10n.bat)（数据保存在同级 `antigravity-cn\` 目录），或克隆仓库后双击运行。
- **还原英文**：双击 `Antigravity-Restore.bat`（单文件版位于 `antigravity-cn\` 目录内）。

## 项目结构

- `dicts/`：静态词典（`menus.json`、`agents.json`、`common.json`）、声明式句式模板（`templates.json`）、多子节点槽位模板（`fragments.json`）、正则规则（`rules.json`）及运行时策略配置（`config.json`）。
- `src/runtime/`：注入 Electron 主进程与渲染进程的运行时脚本与 `/main.js` 静态改写代理。
- `src/inspector/`：基于 `acorn` AST 的客户端资产解包、文本提取、质量审计模块及审计配置（`auditConfig.json`）。
- `src/` 与根目录：ASAR 补丁构建（`patcher.js`、`asar.js`）、统一模板编译器（`templateCompiler.js`）、自动更新器（`updater.js`）、部署入口（`patch.js`）与版本同步审计（`sync.js`）。
