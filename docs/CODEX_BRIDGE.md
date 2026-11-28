# SI 与 Codex 联动

安装本地 MCP 连接后，可以直接在 Codex 聊天中读取 Zotero 当前选中的 PDF，生成总结、表格总结或双栏批注 HTML，并保存回对应文献。SI 面板会显示任务进度和结果入口。分析使用当前 Codex 聊天；这条链路不调用 SI 配置的模型 API 或 MinerU。

## 安装

需要 Zotero 10、Python 3.11 或更新版本，以及支持本地 stdio MCP 的 Codex 客户端和 CLI。

1. 解压 `zotero-si-codex-2.3.0.zip`。在 Zotero → 工具 → 插件 → 从文件安装插件，选择包内的 `zotero-superior-intelligence-2.3.0.xpi`，然后重启 Zotero。
2. 打开 **SI 文献助手 → 文献分析 → 通过 Codex 阅读 → 连接 Codex**，点击 **启用本地连接**，再点击 **复制连接目录**。
3. 在解压目录打开终端，先预览配置，再执行安装，把示例路径替换为刚复制的目录：

```powershell
python bridge/install.py --bridge-dir "C:\你的Zotero数据目录\si-codex-bridge"
python bridge/install.py --bridge-dir "C:\你的Zotero数据目录\si-codex-bridge" --install
```

安装器通过 `codex mcp add` 注册名为 `si-zotero` 的服务器，将连接脚本复制到 Codex 配置目录的 `si-zotero/`，将阅读 skill 复制到 `skills/si-zotero/`。已有文件先做带时间戳的备份；注册失败会恢复这些文件。其他 MCP 和模型设置保留。它只配置连接，不会调用模型。

默认配置目录为 `CODEX_HOME` 或用户目录下的 `.codex`；可用 `--codex-home "目录"` 指定。Windows 上会查找 PATH 和 Codex 桌面版自带的 CLI；如果找不到，用 `--codex "codex可执行文件的完整路径"` 指定。使用安装时的 Python 环境运行连接，之后请保留该 Python 安装。

4. 重新加载 Codex 的 MCP 连接，或重启 Codex 并新开聊天。保持 Zotero 运行且连接已启用。可让 Codex 调用 `si_status` 确认在线；旧聊天不一定会自动发现新工具。

## 使用

在 Zotero 文献列表选中一篇论文或其 PDF，然后在 Codex 输入：

> 用 SI 读取我在 Zotero 当前选中的论文，按研究问题、方法、主要结果和局限总结，并保存回 Zotero。

> 用 SI 把当前论文整理成研究概览表、定量结果表和综合评价，保存为 Zotero 笔记。

> 用 SI 为当前论文生成双栏批注 HTML，逐段翻译并分析论证，保留关键数字、公式和页码，保存到这篇文献下。

Codex 会先确认选择，建立阅读任务，分批读取正文，再按插件提供的 JSON 格式提交。总结和表格总结保存为带 `SI AI` 标签的笔记；HTML 由插件模板生成，包含原文、翻译、批注、总览和可定位的 PDF 页码链接。完成后可以从 SI 的 Codex 任务卡片打开结果。

同一任务重复提交相同结果会复用已有输出；修改结果会创建新版本，保留旧笔记/附件。目标文件丢失时可以重建。PDF 文件、所属文献或写入权限在任务期间变化，会阻止保存，需重新读取确认。独立 PDF 的 HTML 保存在同一库中。

单次准备一篇论文；多选时需指定当前选区中的条目。全文没有文字层时需先完成 OCR；夹有空白页或图像页时会提示跳过的页，保留真实物理页码。这些图像内容不会进入分析。长篇 HTML 需要逐批完成全部段落，仍受 Codex 的上下文和使用额度限制。

## 状态、数据和故障排查

- 任务状态：`preparing`（提取正文）、`ready`（等待 Codex 分析）、`completed`（已保存）、`failed`（准备失败）。关闭 Zotero 时尚未完成的准备任务不会自动重跑。
- 连接默认关闭，手动启用后会记住设置；点击 **停用连接** 可立即停止接受新操作。已经提交完成的 Zotero 保存不能被取消；已有结果和任务记录会保留。
- 本地数据在 `<Zotero 数据目录>/si-codex-bridge/`：`status.json` 为心跳，`inbox/`、`outbox/` 为请求/响应，`tasks/` 保存正文快照、任务和结果回执。它们不是 Zotero 附件同步对象。连接使用本地文件与 stdio，不监听网络端口；发给 Codex 的正文仍由所用 Codex 服务处理。
- 最多保留 40 个任务，每个任务记录及单个请求/响应最多 5 MiB；插件不会自动删除旧结果以腾空间。达到上限时，停用连接并备份后，手动移走 `tasks/` 中不再需要的任务 JSON，再重启 Zotero。对应 Zotero 笔记/附件仍保留。异常退出留下的旧请求/响应可在停止连接后清理。
- 显示离线：检查 Zotero 是否运行、SI 是否启用连接、安装时的目录是否与面板一致，以及 Python 是否仍可运行。心跳超过 15 秒视为离线。
- 提交超时或中断：先查询原 `taskID` 的状态，检查是否已保存，不要直接另建任务重提。插件保存与回执写入是不同步骤；磁盘故障时应先在 Zotero 中核对结果。
- 需要移除连接时，执行 `codex mcp remove si-zotero` 并停用 SI 连接。阅读 skill 可从 Codex 配置目录的 `skills/si-zotero/` 移走。

原来的复制提示词、导出/导入文件方式继续可用，见 [手动文件交接](CODEX_READING.md)。本功能提供 MCP 工具供当前聊天调用，不会自动创建聊天或控制已有聊天窗口。

## 开发接口

| 工具 | 用途 |
| --- | --- |
| `si_status` | 即使离线也能返回本地连接诊断 |
| `si_get_selection` | 返回 Zotero 当前选区的条目元数据 |
| `si_prepare_reading` | 为当前选区中的条目建立总结、表格总结或双栏批注任务 |
| `si_get_task` | 查询状态、结果格式、来源与保存回执 |
| `si_read_passages` | 按 offset 分批读取正文，默认 8 段，最多 20 段 |
| `si_submit_result` | 校验来源和格式后保存结果，返回回执 |
| `si_list_tasks` | 列出持久化任务，默认 20 项，最多 40 项 |

MCP 服务入口：`python bridge/si_codex_mcp.py --bridge-dir "绝对路径"`。标准输出只包含换行分隔的 JSON-RPC；支持 MCP `2025-03-26` 和 `2024-11-05`。传输超时为 120 秒，安装器将 Codex 单工具超时设为 150 秒。正文准备为异步任务，避免提取过程占用工具调用。

测试入口：`npm run test:codex`；完整回归：`npm run test:all`。Python 测试使用标准库。`codex_bridge_integration.js` 启动真实 Python MCP 进程并连接插件 JS 与文件队列，Zotero 条目/PDF 提取由隔离夹具模拟，不调用模型。
