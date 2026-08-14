# chat-to-responses-proxy-2

一个运行在 Cloudflare Workers 上的**通用双向协议转换代理**，支持 Chat Completions 与 Responses API 之间的自动转换，适用于任何 OpenAI 兼容的 API 服务。

## 与[原项目](https://github.com/cxy13h/chat-to-responses-proxy)的区别

原项目仅支持客户端 Chat Completions → 上游 Responses API 的单向转换，以及 Responses API 直接透传。  
本改版实现了**双向自动转换**，并支持上游格式自动检测，完整覆盖流式与非流式场景下的工具调用。

## 适用场景

- 客户端只支持 Chat Completions，但上游只提供 Responses API  
- 客户端只支持 Responses API，但上游只提供 Chat Completions  
- 需要同时兼容两种客户端格式，且上游格式可配置  
- 使用 Codex 等 Responses API 客户端连接仅支持 Chat Completions 的供应商（如 NVIDIA）

## 功能特性

-  双向协议转换：Chat Completions ↔ Responses API 自动互转  
-  上游格式自动检测：根据 `TARGET_URL` 自动判断上游格式，也可手动指定  
-  工具调用：完整支持 `function_call` 和 `function_call_output` 转换  
-  流式响应（SSE）：实时转换两种协议的流式事件，包括工具调用增量  
-  非流式响应：JSON 格式双向转换  
-  多模态：支持图片输入（`image_url` / `input_image`）  
-  API 密钥回退：客户端未提供 `Authorization` 时自动使用配置的默认密钥  
-  健康检查：`GET /health`  
-  CORS 支持

## 项目结构

```text
chat-to-responses-proxy-改/
├── worker.js           # Worker 主脚本（包含全部转换逻辑）
├── wrangler.toml       # Cloudflare Wrangler 配置文件
├── .dev.vars.example   # 本地开发环境变量示例（复制为 .dev.vars）
└── README.md           # 项目说明文档
```

## 快速开始

### 1. 部署到 Cloudflare Workers

1. 在 Cloudflare Dashboard 中创建一个新的 Worker。  
2. 将 `worker.js` 中的代码完整粘贴到编辑器中。  
3. 在 Worker 的「设置」→「变量和机密」中添加环境变量（见下方配置）。  
4. 保存并部署。

### 2. 环境变量配置

| 变量名 | 是否必填 | 说明 |
| :--- | :--- | :--- |
| `TARGET_URL` | 必填 | 上游基础地址，如 `https://api.openai.com` |
| `UPSTREAM_FORMAT` | 可选 | 上游格式：`chat`、`responses` 或 `auto`（默认 `auto`，自动判断） |
| `API_KEY` | 可选 | 默认 API 密钥，客户端未提供 `Authorization` 时自动使用 |

> 若 `UPSTREAM_FORMAT` 为 `auto`，则当 `TARGET_URL` 包含 `/responses` 时判定上游为 Responses API，否则默认为 Chat Completions。

### 3. 本地开发

```bash
# 安装 Wrangler CLI
npm install -g wrangler

# 创建本地环境变量文件
cp .dev.vars.example .dev.vars

# 编辑 .dev.vars 填入你的配置
# 启动本地开发服务器
wrangler dev
```

`.dev.vars.example` 示例：

```env
TARGET_URL=[https://api.openai.com](https://api.openai.com)
UPSTREAM_FORMAT=auto
API_KEY=sk-your-default-key
```

### 4. 测试

**健康检查**
```bash
curl -s [https://your-worker.workers.dev/health](https://your-worker.workers.dev/health)
```
预期返回：
```json
{"ok":true,"time":1723456789}
```

**客户端 Chat Completions → 上游 Chat Completions（直接透传）**
```bash
curl -X POST [https://your-worker.workers.dev/v1/chat/completions](https://your-worker.workers.dev/v1/chat/completions) \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer YOUR_API_KEY" \
  -d '{
    "model": "gpt-4",
    "messages": [{"role": "user", "content": "你好"}]
  }'
```

**客户端 Responses API → 上游 Chat Completions（自动转换）**
```bash
curl -X POST [https://your-worker.workers.dev/v1/responses](https://your-worker.workers.dev/v1/responses) \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer YOUR_API_KEY" \
  -d '{
    "model": "gpt-4",
    "input": [
      {"role": "user", "content": [{"type": "input_text", "text": "你好"}]}
    ]
  }'
```

**客户端 Chat Completions → 上游 Responses API（自动转换）**
```bash
curl -X POST [https://your-worker.workers.dev/v1/chat/completions](https://your-worker.workers.dev/v1/chat/completions) \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer YOUR_API_KEY" \
  -d '{
    "model": "gpt-4",
    "messages": [{"role": "user", "content": "你好"}]
  }'
```

**流式请求（自动转换 SSE）**
```bash
curl -N -X POST [https://your-worker.workers.dev/v1/chat/completions](https://your-worker.workers.dev/v1/chat/completions) \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer YOUR_API_KEY" \
  -d '{
    "model": "gpt-4",
    "stream": true,
    "messages": [{"role": "user", "content": "你好"}]
  }'
```

**工具调用测试（示例）**
```bash
curl -X POST [https://your-worker.workers.dev/v1/responses](https://your-worker.workers.dev/v1/responses) \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer YOUR_API_KEY" \
  -d '{
    "model": "gpt-4",
    "input": [{"role": "user", "content": [{"type": "input_text", "text": "请调用工具获取天气"}]}],
    "tools": [{
      "type": "function",
      "name": "get_weather",
      "description": "获取指定城市的天气",
      "parameters": {
        "type": "object",
        "properties": {
          "city": {"type": "string", "description": "城市名称"}
        },
        "required": ["city"]
      }
    }]
  }'
```

## 在客户端中使用

部署完成后，你可以在任何兼容 OpenAI API 的客户端中使用，只需将 `BASE_URL` 设置为你的 Worker 地址：

- **Chat Completions 客户端**：`https://your-worker.workers.dev/v1/chat/completions`
- **Responses API 客户端**：`https://your-worker.workers.dev/v1/responses`

API Key 填写你上游供应商的密钥，或留空（若已在 Worker 中配置 `API_KEY`）。

## API 端点

| 方法 | 路径 | 说明 |
| :--- | :--- | :--- |
| POST | `/v1/chat/completions` | Chat Completions 入站，根据上游格式自动转换或透传 |
| POST | `/v1/responses` | Responses API 入站，根据上游格式自动转换或透传 |
| GET | `/health` | 健康检查 |

## 协议转换对照表

### 请求转换

| Chat Completions | Responses API |
| :--- | :--- |
| `messages (system)` | `instructions` |
| `messages (user/assistant)` | `input[]` |
| `messages (tool)` | `input[]` → `function_call_output` |
| `tool_calls` | `function_call` items |
| `tools[].function.{name,params}` | `tools[].{name,params}`（平铺） |
| `max_tokens` | `max_output_tokens` |
| `response_format.json_schema` | `text.format` |

> *反向转换时按上述映射逆向执行。*

### 响应转换

| Responses API | Chat Completions |
| :--- | :--- |
| `output[].content[].output_text` | `choices[].message.content` |
| `output[]` → `function_call` | `choices[].message.tool_calls` |
| `usage.input_tokens` | `usage.prompt_tokens` |
| `usage.output_tokens` | `usage.completion_tokens` |

## wrangler.toml 示例

```toml
name = "chat-to-responses-proxy-改"
main = "worker.js"
compatibility_date = "2024-11-01"

# 可选：在此定义非敏感环境变量（会公开，不要放密钥）
[vars]
TARGET_URL = "[https://api.openai.com](https://api.openai.com)"
UPSTREAM_FORMAT = "auto"
```

> **注意**：`API_KEY` 等敏感信息请在 Cloudflare Dashboard 的 “Secrets” 中添加，不要写入 `wrangler.toml` 或 `.dev.vars`（除非用于本地测试且不提交）。

## 致谢

协议转换逻辑参考了 `any-api` 和原项目 `chat-to-responses-proxy`。

## License

MIT