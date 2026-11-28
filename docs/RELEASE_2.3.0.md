# Zotero Superior Intelligence 2.3.0

适用于 Zotero 10.0.x。

## 双栏批注 HTML 与设置界面

- 新生成的双栏批注 HTML 在标题下集中显示第一作者、可识别的通讯作者和最多两家机构。首页识别出的通讯邮箱、获奖说明、收稿与修订日期不再逐条生成双语段落。已有 HTML 附件保留原样。
- 测试 API 连接时，进度、成功提示和错误信息显示在对应配置区上方，便于对照地址、模型和密钥排查。

## Claude 官方接口和 CC Switch

- 新增 Anthropic Messages 协议，支持普通响应和流式文本。模型名称可以填写代理映射的别名，最大输出默认 4096 tokens。
- 使用 CC Switch 时，在模型服务商中选择 **Anthropic (Claude / 本地代理)**，Base URL 填 `http://127.0.0.1:15721`，模型名填代理实际配置的别名。若代理会注入上游凭据，API Key 可填非空占位值；若网关要求客户端鉴权，则填写网关要求的密钥。保存后点击“测试大模型连接响应”。

## Codex 阅读与安装

- 新增本地连接器，可将 Zotero 中选定的 PDF 交给 Codex 阅读，并将摘要、表格汇总或双栏批注 HTML 保存回该文献。也支持通过文件手动交接。
- 仅使用 Zotero 插件或 CC Switch，下载 `zotero-superior-intelligence-2.3.0.xpi`，在 Zotero 的“工具 → 插件”中选择“从文件安装插件”。
- 同时使用 Codex 阅读，下载 `zotero-si-codex-2.3.0.zip`，解压后按包内的 `docs/CODEX_BRIDGE.md` 安装。ZIP 已包含同一份 XPI。
