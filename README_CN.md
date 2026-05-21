# Claude Code 第三方提供商集成

基于 Anthropic 官方 Claude Code CLI（`@anthropic-ai/claude-code` v2.1.89），通过本地代理实现 DeepSeek 和 FAIA（OpenAI 兼容）两种后端接入。

## 架构

```
┌─────────────┐      Anthropic Messages API       ┌──────────────────┐      OpenAI Chat Completions      ┌──────────┐
│  cli.js     │ ─────────────────────────────────> │  faia-proxy.mjs  │ ───────────────────────────────> │  FAIA    │
│  (Claude    │      /v1/messages (SSE)            │  (本地 :3456)     │      /chat/completions (SSE)     │  上游     │
│   Code)     │ <───────────────────────────────── │                  │ <─────────────────────────────── │          │
└─────────────┘      content_block_start/delta/stop │                  │      tool_calls delta chunks     └──────────┘
                                                     └──────────────────┘
```

- **DeepSeek 模式**：直连 `api.deepseek.com/anthropic`，无需本地代理（DeepSeek 原生支持 Anthropic Messages API）
- **FAIA 模式**：通过本地代理将 Anthropic 格式的 SSE 事件流转换为 OpenAI Chat Completions 格式，并将响应转回 Anthropic 格式

## 文件说明

| 文件 | 用途 |
|------|------|
| `cli.js` | Claude Code 主程序（Anthropic 官方构建） |
| `config.ini` | 配置文件，选择提供商并填入 API Key |
| `deepseek-config.mjs` | 读取 config.ini 并设置 DeepSeek 环境变量，cli.js 启动时加载 |
| `faia-anthropic-proxy.mjs` | FAIA 本地代理：Anthropic ↔ OpenAI 协议转换 |
| `log-init.mjs` | 日志初始化模块，自动记录运行日志到 `logs/` |
| `start.cmd` | Windows 启动脚本，启动代理 + cli.js |

## 配置（config.ini）

```ini
# 选择提供商：deepseek 或 faia
provider=deepseek

[deepseek]
api_key=sk-xxxxxxxx          # DeepSeek API Key
base_url=https://api.deepseek.com/anthropic
model=deepseek-v4-pro[1m]
small_fast_model=deepseek-v4-flash
effort_level=max

[faia]
api_key=sk-...               # FAIA API Key
base_url=https://your-upstream/proxy/v1
proxy_port=3456
model=gpt-5.5
small_fast_model=gpt-5.5
effort_level=max

[ui]
fullscreen=off               # off 使用普通 cmd 回滚，避免 conhost 重绘问题
mouse=off                    # 全屏模式下禁用鼠标更稳定
```

## 启动

```batch
# 普通窗口模式
start.cmd

# 全屏模式
start.cmd fullscreen

# 附加参数直接传给 cli.js
start.cmd --version
start.cmd -p "你的提示词"
```

`start.cmd` 会：
1. 启动 FAIA 代理后台进程
2. 轮询 `http://127.0.0.1:3456/health` 等待代理就绪
3. 启动 `cli.js`

## FAIA 代理协议转换细节

### Anthropic → OpenAI（请求方向）

| Anthropic | OpenAI |
|-----------|--------|
| `messages[].content` (text/工具结果) | `messages[].content` (string) |
| `system` (string/array) | `messages[0].role: "system"` |
| `tools[]` (name/description/input_schema) | `tools[].function` (name/description/parameters) |

### OpenAI → Anthropic（响应方向）

| OpenAI SSE 事件 | Anthropic SSE 事件 |
|-----------------|-------------------|
| `delta.content` (文本) | `content_block_start` (text) → `content_block_delta` (text_delta) → `content_block_stop` |
| `delta.tool_calls[]` (工具调用) | `content_block_start` (tool_use) → `content_block_delta` (input_json_delta) → `content_block_stop` |
| `finish_reason: "tool_calls"` | `stop_reason: "tool_use"` |
| `finish_reason: "length"` | `stop_reason: "max_tokens"` |

### 工具调用流式传输（2026-05 修复）

**之前的问题**：代理将 OpenAI 流式响应中的 `tool_calls` delta 全部缓冲到内存，等 SSE 流结束后一次性拼装完整 Anthropic 块发送。Claude Code 在流进行中只看到 text 事件，工具调用块要等流结束才出现，导致 UI 显示 spinner 但实际不执行工具操作。

**修复后**：代理在收到每个 `tool_calls` delta 时立即渐进式发送 Anthropic SSE 事件：
- 首次出现 tool call（收到 id 时）→ 发送 `content_block_start` (tool_use)
- 每次收到 `function.arguments` delta → 发送 `content_block_delta` (input_json_delta)
- 流结束 → 发送 `content_block_stop`

非流式请求（token 计数、标题生成等短请求）绕开串行队列直接并发执行，不阻塞在长流式请求后面。

## Release 目录

`release/` 是脱敏后的发布副本：
- `config.ini` 中的真实 API Key 已替换为 `sk-...` 占位符
- 已排除：`node_modules/`、`out/node_modules/`、`logs/`、`.claude/`、`*.log`
- 包含完整代理、配置脚本和 `.gitignore`

## 依赖

- Node.js >= 18
- Windows Terminal 或 cmd（推荐 Windows Terminal 以获得更好体验）
- FAIA 模式需要网络访问上游 API
