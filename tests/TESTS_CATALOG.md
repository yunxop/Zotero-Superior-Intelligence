# 自动化测试套件架构设计（Automated Test Suite Catalog）

本目录负责承载 Zotero Superior Intelligence (SI) 核心逻辑模块的离线端到端与单元测试。
输入为 mock 的 Zotero 运行时沙箱环境、虚拟 PDF 文本流、以及大模型模拟响应。
输出为各模块逻辑断言结果、回归校验报告与安全脱敏合规性验证。

---

## 关键测试文件清单

| 测试文件名 | 地位 | 功能描述 | 输入数据 | 期望断言与输出 |
| :--- | :--- | :--- | :--- | :--- |
| `TESTS_CATALOG.md` | 目录架构文档 | 描述测试目录职责、运行方式与用例索引 | 测试目录树 | 架构全景索引 |
| `smoke.js` | 核心冒烟测试 | 校验 Markdown/KaTeX 安全转义、ZoteroAdapter 笔记落库、Token 统计与主链路 | 模拟富文本与 DOM 节点 | 确保无 XSS、笔记数据结构完整无误 |
| `auto_highlight.js` | 智能高亮测试 | 检验学术要点（结论、方法、机制）在 PDF 坐标中的定位与标引算法 | 模拟 PDF 页面与字符流 | 准确提取学术要点并规避原型污染 |
| `batch.js` | 批量处理测试 | 验证多篇文献串行队列调度、中断保护、单篇失败容错与进度汇总 | 选中文献 ID 数组 | 任务状态转换正确，失败不阻断队列 |
| `dashboard.js` | 科研工作台测试 | 验证工作台文献状态同步、任务卡片渲染与多模型配置联动 | 模拟条目集合与首选项 | 工作台 UI 状态与历史记录渲染正确 |
| `errors.js` | 异常与脱敏测试 | 校验 API 请求失败时的诊断信息提取及敏感凭据（API Key/Token）抹除 | 包含 Bearer Token 的错误栈 | 错误提示明确且绝不泄漏任何密钥 |
| `library.js` | 全库检索测试 | 验证文献库倒排索引生成、跨篇关键词语义混合检索与引文卡片装配 | 全库元数据与摘要集合 | 检索匹配度排序正确，引文溯源准确 |
| `library_ui.js` | 全库对话 UI 测试 | 校验全库问答窗口的 DOM 节点注入、流式问答追加与事件解绑 | 交互事件与提问文本 | 聊天面板正常挂载与卸载，无内存泄漏 |
| `llm_controls.js` | 模型配置测试 | 验证多模型配置（Profiles）轮换、参数序列化与激活状态切换 | 预设配置 JSON 字典 | 默认模型回退正确，多配置读写隔离 |
| `summary_text_cache.js` | 提取正文缓存测试 | 验证会话级文献提取结果的内存哈希指纹缓存与并发加锁机制 | PDF 路径与文献指纹 | 重复请求命中缓存，并发请求不重复提取 |
| `usage_layout.js` | Token 消耗统计测试 | 验证大模型消耗计量计算、多模型费用估算与持久化聚合 | Prompt/Completion Tokens | 计费计量准确且支持按模型维度统计 |

---

## 新增行为回归

- `math_rendering.js`：真实 KaTeX、四类公式分隔符、代码隔离、原生笔记和 XML 文档导入。
- `reader_protection.js`：清空后另建笔记、并发保存、迟到回答取消和阅读器设置重开。
- `task_settings.js`：全局思考、各任务 Token 上限及工作台任务类型保存。
- `task_resume.js`：跨运行时检查点恢复、参数变化失效和 LLM/MinerU 取消。
- `task_integration.js`：总结笔记去重、批处理重启恢复和高亮取消回滚。
- `attachment_selection.js`：指定附件、同父多 PDF、父子重叠选择及笔记归属。
- `network_resilience.js`：流式结束状态、错误帧、UTF-8 拆分、损坏响应禁止缓存，MinerU 请求/正文/总流程超时及取消清理。
- `background_tasks.js`：关闭窗口后保存、任务重连与暂停、批处理继续、高亮及提取、界面解绑、后台异常和插件退出取消。
- `summary_presets.js`：旧提示词保留、角度选择持久化、独立保存/恢复预设、启动快照、续跑及批处理提示词隔离。
- `dashboard_browser.js`：真实浏览器中的重开无弹窗、详情按钮、当前选择保留、提示词切换/编辑/重开及响应布局。
- `ui_performance.js`：千次流式片段合并、任务历史节点复用、完成刷新、附件续跑以及直接提取暂停与关闭后保存。
- `paper_annotation.js`：原文与高亮校验、双栏/窄屏布局、离线字体、页码链接、OCR 页码缺失提示与不完整响应保护。
- `paper_annotation_resume.js`：无标题/全大写正文、跨页来源、跨运行时的分组/总览续跑、缓存身份失效、取消与存储失败、附件复用与缺失文件重建。
- `paper_content.js`：Markdown/HTML 表格及合并单元格、科学符号实体、额外数据列、离线公式/字体、源文本隔离、断词与跨页来源、窄屏表格滚动、折叠参考文献，以及 HTML 长表格跨页重复表头的实际 PDF 打印检查。
- `codex_reading.js`：本地导出导入、请求身份校验、独立 PDF 的 HTML 附件归属、空白页提示与原始页码保留、全扫描 PDF 拦截、权限和重复导入保护。
- `codex_bridge.js`：连接生命周期、文件队列、任务恢复、分页、结果版本、容量和停用保护。
- `codex_bridge_integration.js`：真实 Python stdio MCP 到插件 JS 的文件传输、选择限制、来源校验、权限、Zotero 笔记适配器、重复/修订结果与停用；使用合成正文与隔离条目。
- `codex_mcp.py`：MCP 协议、参数、心跳、请求响应、错误和取消；Python 标准库运行。
- `codex_install.py`：安装预览、保留原配置、重复安装及注册失败回滚。
- `annotation_json.js`：JSON 输出模式、公式转义恢复、有限重试、额度错误和取消传播。

阅读器与文献库 UI 回归同时检查流式合并、取消后的迟到更新，以及最终回答与引文按钮完整性。

浏览器测试使用 Playwright；安装依赖后运行 `npx playwright install chromium`，也可设置 `CHROME_PATH` 使用系统 Chrome。

## 运行方式

测试套件基于 Node.js 原生 `node:assert/strict` 与 `node:vm` 沙箱执行，无需额外安装重型依赖：

```bash
# 执行全部测试
npm run test:all

# 或单项运行冒烟测试
node tests/smoke.js

# Codex 联动（需要 Python 3.11+）
npm run test:codex
```

## 科研写作知识库（1.2.0）

`writing_knowledge.js`：原文核验、SQLite、去重审核、Voyage 与批处理/导出，以及自动生成笔记的 AI 来源标签。`library.js` 同时验证历史写作笔记的 AI 分类与旧索引重建。`writing_ui.js`：浏览器交互、审核编辑、定位与布局。

2.0.0：`writing_topics.js` 验证旧版迁移、事务回滚、固定 ID、归档/回收站、合并/移动、历史和分页；浏览器测试扩展到主题编辑、合并、恢复和窄屏布局。
