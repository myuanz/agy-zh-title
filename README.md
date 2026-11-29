# agy-zh-title

适用于 **Google Antigravity 2.0 桌面端**的极简自动中文会话标题插件。

采用**纯单 Sidecar 架构**（无 Hook、无 Python 依赖、无磁盘队列），在后台静默发现新创建的桌面端主对话，调用你选定的套餐模型生成简短中文标题（4~10 字），**零主会话上下文占用、零额外工具调用**。

## 工作原理与特性

* **纯单 Sidecar 发现与防覆盖**：常驻 Sidecar 通过本地回环接口轮询 `ConversationService/ListConversations`（天然过滤 Subagent 与 CLI 会话），检测到新对话即异步调用 `agy --model <selected> -p` 生成中文标题并写回 `UpdateConversation`；若第一轮结束时被官方内置英文标题器覆盖，会自动将已缓存的中文标题恢复。
* **原生模型选择器面板**：内置自适应亮/暗主题的右侧辅助面板（`Auto ZH Title`），自动读取 `agy models` 当前套餐全部可用模型（默认 `gpt-oss-120b-medium`），严格使用所选模型、不做静默兜底切换。
* **试跑与历史记录**：支持在面板中输入示例消息实时测试所选模型的效果与耗时，并查看最近 30 条自动命名记录。
* **快捷呼出**：输入 `/zh-title` 或通过侧边栏 `+ → Auto ZH Title` 打开设置面板。

## 安装

直接从 GitHub 安装：

```bash
agy plugin install https://github.com/myuanz/agy-zh-title
```

或从本地目录安装：

```bash
agy plugin install ~/projects/antigravity/agy-zh-title
```

## 前置要求

* **Antigravity 2.0 桌面端** + 已登录认证的 `agy` CLI
* Node.js ≥ 22

## License

[MIT](./LICENSE)
