# dsh-rea-direct

在 [DeepSeek Harness（DSH）](https://ds.hi.deepseek.com) 上**直连 REA（[rea-agents](https://www.npmjs.com/package/rea-agents)）** 的桥插件。

## 它解决什么问题

DSH 通过 plugin 的 `cordis.patch.yml` 声明 MCP stdio 服务器，由内置的 `@deepseek-ai/dsh-mcp-client` 负责拉起子进程。在部分机器上（本项目实测：Windows，DSH 0.2.2-rc.5），**配置齐全、行已启用，但 dsh-mcp-client 始终不 spawn stdio 子进程**（无错误日志、无任何 node 进程），导致 `mcp-client(rea): server is disconnected` 且无法诊断。

本插件**完全绕开 dsh-mcp-client**：自己 spawn `node rea.mjs mcp`、自带极简 MCP stdio 客户端（newline-delimited JSON-RPC 2.0），把 REA 的 274 个反编译/逆向工具以 3 个 DSH 工具暴露给模型。

## 提供

| 工具 | 作用 |
| --- | --- |
| `rea_direct_status` | 懒启动 REA 子进程，汇报 ready / pid / serverInfo / 最后错误 / stderr 尾部 |
| `rea_direct_tools` | 列出 REA 的 MCP 工具目录（缓存；`refresh` 强制刷新，`contains` 子串过滤） |
| `rea_direct_call` | 把一次调用透传给 REA 的 `tools/call`（返回文本，截断到 60k 字符） |

## 配置

优先级：插件 config > 环境变量 > 内置默认。

| 键 | 环境变量 | 默认 |
| --- | --- | --- |
| `node` | `REA_FILTER_NODE` | `node`（要求 node ≥ REA 官方 Node 矩阵） |
| `script` | `REA_FILTER_SCRIPT` | `%USERPROFILE%/.dsh/profiles/desktop/node_modules/rea-agents/scripts/rea.mjs` |

> 默认 script 里的 `desktop` 是本机 profile 名。其他 profile 名或全局安装请显式设置 `REA_FILTER_SCRIPT`。

## 已验证环境（本插件的实测边界）

- Windows 11（MSYS / PowerShell / cmd 均通过），用户目录非 ASCII（`C:\Users\苍蓝`）实测无碍
- DSH 0.2.2-rc.5（desktop profile，pnpm profile 模型）
- Node v26.14.0（系统安装，PATH 可达）
- rea-agents 7.0.0，`tools/list` 实测 274 工具；RE 反编译流程由 REA 自身负责

未测试（非排除，但未验证）：Linux/macOS；非 desktop profile；同机多 DSH 实例并发（两个实例会各起一份 REA，子进程互不知晓）。

## 适用

- dsh-mcp-client 不拉起 stdio 的故障绕行（本插件的诞生场景）
- 想直连 REA 而不占用 MCP 全量工具目录的场合（模型按需 `rea_direct_tools` 发现、`rea_direct_call` 调用）

## 不适用 / 已知限制

- **单消费者**：一次调用独占一个 REA 子进程；无并发调用排队（REA 自身可能阻塞长任务）
- 不实现 MCP 协议完整生命周期（无 sampling / prompts / resources），纯 stdio 客户端
- 无工具白名单/curated 裁剪——@codemody/dsh-rea 的 `rea-tool-filter.mjs` 路线更省 token，本插件选择全量目录 + 按需 list
- `timeoutMs` 静态（握手 60s、调用 10min）

## 安装

```bash
# 在 DSH profile 里（pnpm file: 或 npm 包名皆可）
dsh 插件面板 → install → file:<本目录> 或 dsh-rea-direct
```

也可 `plugin_manager` / `cordis.patch.yml` 手动引入（包已自带 `dsh.bundle.patch`）。

## 开发同步（file: 安装的坑）

pnpm `file:` 是**快照拷贝**——改完本目录后要同步：

```bash
cp index.js "C:/Users/苍蓝/.dsh/profiles/desktop/node_modules/dsh-rea-direct/index.js"
```

disable→enable **不会**热重载模块缓存，重载需重启 DSH。

## 入口契约（DSH 0.2.2-rc.5 实测教训）

- 插件入口只能**命名导出** `{ name, inject, apply }`；同时出现 default 导出会让宿主跳过 `inject` 声明，报 `cannot get property "tools" without inject`。
- `defineTool` 必须声明 `output: { schema, render }`，且 `render` 返回 content block 数组。

## License

MIT
