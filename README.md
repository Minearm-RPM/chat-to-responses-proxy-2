\# chat-to-responses-proxy-改



一个运行在 Cloudflare Workers 上的\*\*通用双向协议转换代理\*\*，支持 Chat Completions 与 Responses API 之间的自动转换，适用于任何 OpenAI 兼容的 API 服务。



\## 与[原项目](https://github.com/cxy13h/chat-to-responses-proxy)的区别



原项目仅支持客户端 Chat Completions → 上游 Responses API 的单向转换，以及 Responses API 直接透传。  

本改版实现了\*\*双向自动转换\*\*，并支持上游格式自动检测，完整覆盖流式与非流式场景下的工具调用。



\## 适用场景



\- 客户端只支持 Chat Completions，但上游只提供 Responses API  

\- 客户端只支持 Responses API，但上游只提供 Chat Completions  

\- 需要同时兼容两种客户端格式，且上游格式可配置  

\- 使用 Codex 等 Responses API 客户端连接仅支持 Chat Completions 的供应商（如 NVIDIA）



\## 功能特性



&#x20;双向协议转换：Chat Completions ↔ Responses API 自动互转  

&#x20;上游格式自动检测：根据 `TARGET\_URL` 自动判断上游格式，也可手动指定  

&#x20;工具调用：完整支持 `function\_call` 和 `function\_call\_output` 转换  

&#x20;流式响应（SSE）：实时转换两种协议的流式事件，包括工具调用增量  

&#x20;非流式响应：JSON 格式双向转换  

&#x20;多模态：支持图片输入（`image\_url` / `input\_image`）  

&#x20;API 密钥回退：客户端未提供 `Authorization` 时自动使用配置的默认密钥  

&#x20;健康检查：`GET /health`  

&#x20;CORS 支持



\## 快速开始



\### 1. 部署到 Cloudflare Workers



1\. 在 Cloudflare Dashboard 中创建一个新的 Worker。  

2\. 将项目中的 Worker 脚本完整粘贴到编辑器中。  

3\. 在 Worker 的「设置」→「变量和机密」中添加环境变量（见下方配置）。  

4\. 保存并部署。



也可以使用wrangler部署



\### 2. 环境变量配置



| 变量名           | 是否必填 | 说明                                                                                  |

|------------------|----------|---------------------------------------------------------------------------------------|

| `TARGET\_URL`     | 必填     | 上游基础地址，如 `https://api.openai.com` 或 `https://integrate.api.nvidia.com`     |

| `UPSTREAM\_FORMAT`| 可选     | 上游格式：`chat`、`responses` 或 `auto`（默认 `auto`，自动判断）                    |

| `API\_KEY`        | 可选     | 默认 API 密钥，客户端未提供 `Authorization` 时自动使用                              |



> 若 `UPSTREAM\_FORMAT` 为 `auto`，则当 `TARGET\_URL` 包含 `/responses` 时判定上游为 Responses API，否则默认为 Chat Completions。



\### 3. 测试



\#### 客户端 Chat Completions → 上游 Chat Completions（直接透传）



```bash

curl -X POST https://your-worker.workers.dev/v1/chat/completions \\

&#x20; -H "Content-Type: application/json" \\

&#x20; -H "Authorization: Bearer YOUR\_API\_KEY" \\

&#x20; -d '{

&#x20;   "model": "gpt-4",

&#x20;   "messages": \[{"role": "user", "content": "你好"}]

&#x20; }'

