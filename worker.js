function jsonResponse(data, status = 200) {
    return new Response(JSON.stringify(data), {
        status,
        headers: {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*',
        },
    });
}

function corsPreflightResponse() {
    return new Response(null, {
        headers: {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'OPTIONS, POST, GET',
            'Access-Control-Allow-Headers': 'Content-Type, Authorization',
        },
    });
}

function responsesInputToChatMessages(input, instructions) {
    const messages = [];
    if (instructions) {
        messages.push({ role: 'system', content: instructions });
    }
    if (Array.isArray(input)) {
        for (const item of input) {
            if (!item || typeof item !== 'object') continue;
            const type = item.type;

            // 工具调用
            if (type === 'function_call') {
                const callId = item.call_id || item.id || `call_${crypto.randomUUID().replace(/-/g, '')}`;
                const toolCall = {
                    id: callId,
                    type: 'function',
                    function: {
                        name: item.name || '',
                        arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {}),
                    },
                };
                const lastMsg = messages[messages.length - 1];
                if (lastMsg && lastMsg.role === 'assistant' && lastMsg.tool_calls) {
                    lastMsg.tool_calls.push(toolCall);
                } else {
                    messages.push({ role: 'assistant', content: null, tool_calls: [toolCall] });
                }
                continue;
            }

            // 工具输出
            if (type === 'function_call_output') {
                messages.push({
                    role: 'tool',
                    tool_call_id: item.call_id || item.id || '',
                    content: item.output || '',
                });
                continue;
            }

            // 普通消息
            const role = item.role || 'user';
            let content = item.content;

            if (Array.isArray(content)) {
                const parts = [];
                for (const part of content) {
                    if (typeof part === 'string') {
                        parts.push({ type: 'text', text: part });
                    } else if (part && typeof part === 'object') {
                        if (part.type === 'input_text' || part.type === 'output_text' || part.type === 'text') {
                            parts.push({ type: 'text', text: part.text || '' });
                        } else if (part.type === 'input_image' || part.type === 'image_url') {
                            const url = part.image_url || part.url || '';
                            if (url) parts.push({ type: 'image_url', image_url: { url } });
                        }
                    }
                }
                content = parts;
            } else if (content == null) {
                content = '';
            }

            messages.push({ role, content });
        }
    }
    return messages;
}

function buildChatCompletionsRequest(responsesBody) {
    // 如果客户端错误地发送了 Chat Completions 格式（包含 messages），直接透传
    if (responsesBody.messages && Array.isArray(responsesBody.messages)) {
        return responsesBody;
    }

    const messages = responsesInputToChatMessages(responsesBody.input, responsesBody.instructions);
    const chatReq = {
        model: responsesBody.model || '',
        messages,
        stream: Boolean(responsesBody.stream),
    };

    if (Array.isArray(responsesBody.tools)) {
        chatReq.tools = responsesBody.tools.map(tool => ({
            type: 'function',
            function: {
                name: tool.name || '',
                description: tool.description || '',
                parameters: tool.parameters || { type: 'object', properties: {} },
            },
        }));
    }

    if (responsesBody.tool_choice) {
        if (typeof responsesBody.tool_choice === 'string') {
            chatReq.tool_choice = responsesBody.tool_choice;
        } else if (responsesBody.tool_choice.type === 'function') {
            chatReq.tool_choice = {
                type: 'function',
                function: { name: responsesBody.tool_choice.name || '' },
            };
        }
    }

    if (responsesBody.max_output_tokens != null) chatReq.max_tokens = responsesBody.max_output_tokens;
    if (responsesBody.temperature != null) chatReq.temperature = responsesBody.temperature;
    if (responsesBody.top_p != null) chatReq.top_p = responsesBody.top_p;
    if (responsesBody.stop != null) chatReq.stop = responsesBody.stop;
    if (responsesBody.reasoning?.effort) chatReq.reasoning_effort = responsesBody.reasoning.effort;
    if (responsesBody.text?.format) {
        chatReq.response_format = {
            type: 'json_schema',
            json_schema: responsesBody.text.format,
        };
    }

    return chatReq;
}

function buildResponsesApiResponse(chatJson, originalBody) {
    const output = [];
    if (chatJson.choices && Array.isArray(chatJson.choices)) {
        for (const choice of chatJson.choices) {
            if (choice.message) {
                const msg = choice.message;
                if (msg.content) {
                    output.push({
                        type: 'message',
                        role: 'assistant',
                        content: [{ type: 'output_text', text: msg.content }],
                    });
                }
                if (msg.tool_calls && Array.isArray(msg.tool_calls)) {
                    for (const tc of msg.tool_calls) {
                        const callId = tc.id || `call_${crypto.randomUUID().replace(/-/g, '')}`;
                        output.push({
                            type: 'function_call',
                            id: callId,
                            call_id: callId,
                            name: tc.function?.name || '',
                            arguments: typeof tc.function?.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc.function?.arguments ?? {}),
                        });
                    }
                }
            }
        }
    }
    return {
        id: chatJson.id || `resp_${Date.now().toString(36)}`,
        object: 'response',
        created_at: chatJson.created || Math.floor(Date.now() / 1000),
        model: originalBody.model || chatJson.model || 'unknown',
        output,
        usage: {
            input_tokens: chatJson.usage?.prompt_tokens || 0,
            output_tokens: chatJson.usage?.completion_tokens || 0,
            total_tokens: chatJson.usage?.total_tokens || 0,
        },
    };
}


function chatSseToResponsesSse(upstreamBody, model) {
    if (!upstreamBody) return null;
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    let buffer = '';
    const respId = `resp_${Date.now().toString(36)}`;
    const created = Math.floor(Date.now() / 1000);
    let sequenceNumber = 0;
    let fullText = '';
    const messageItemId = `msg_${Date.now().toString(36)}`;
    let outputItemAddedSent = false; // 是否已经发送过文本的 output_item.added
    let outputCount = 0; // 用于分配 output_index

    // 工具调用状态
    const toolCalls = new Map(); // key: index, value: { id, name, arguments, outputIndex, itemId, addedSent }
    let toolCallOutputIndex = -1; // 工具调用输出项的索引（如果有）

    return new ReadableStream({
        async start(controller) {
            // 1. response.created
            const createdEvent = {
                type: 'response.created',
                sequence_number: sequenceNumber++,
                response: {
                    id: respId,
                    object: 'response',
                    created_at: created,
                    model: model || 'unknown',
                    status: 'in_progress',
                    output: [],
                },
            };
            controller.enqueue(encoder.encode(`event: response.created\ndata: ${JSON.stringify(createdEvent)}\n\n`));

            // 2. response.in_progress
            const inProgressEvent = {
                type: 'response.in_progress',
                sequence_number: sequenceNumber++,
                response: {
                    id: respId,
                    object: 'response',
                    created_at: created,
                    model: model || 'unknown',
                    status: 'in_progress',
                    output: [],
                },
            };
            controller.enqueue(encoder.encode(`event: response.in_progress\ndata: ${JSON.stringify(inProgressEvent)}\n\n`));

            const reader = upstreamBody.getReader();
            try {
                while (true) {
                    const { value, done } = await reader.read();
                    if (done) break;
                    buffer += decoder.decode(value, { stream: true });
                    const lines = buffer.split('\n');
                    buffer = lines.pop() || '';
                    for (const line of lines) {
                        if (!line.startsWith('data:')) continue;
                        const data = line.slice(5).trim();
                        if (!data || data === '[DONE]') continue;
                        let payload;
                        try { payload = JSON.parse(data); } catch { continue; }
                        if (!payload.choices || !Array.isArray(payload.choices)) continue;
                        for (const choice of payload.choices) {
                            const delta = choice.delta || {};

                            // ---- 处理文本增量 ----
                            if (delta.content) {
                                if (!outputItemAddedSent) {
                                    outputItemAddedSent = true;
                                    // 发送文本的 output_item.added
                                    const outputIndex = outputCount++;
                                    const outputItemAdded = {
                                        type: 'response.output_item.added',
                                        sequence_number: sequenceNumber++,
                                        output_index: outputIndex,
                                        item: {
                                            id: messageItemId,
                                            type: 'message',
                                            role: 'assistant',
                                            content: [],
                                        },
                                    };
                                    controller.enqueue(encoder.encode(`event: response.output_item.added\ndata: ${JSON.stringify(outputItemAdded)}\n\n`));

                                    // 发送文本的 content_part.added
                                    const contentPartAdded = {
                                        type: 'response.content_part.added',
                                        sequence_number: sequenceNumber++,
                                        item_id: messageItemId,
                                        output_index: outputIndex,
                                        content_index: 0,
                                        part: {
                                            type: 'output_text',
                                            text: '',
                                        },
                                    };
                                    controller.enqueue(encoder.encode(`event: response.content_part.added\ndata: ${JSON.stringify(contentPartAdded)}\n\n`));
                                }

                                fullText += delta.content;
                                const deltaEvent = {
                                    type: 'response.output_text.delta',
                                    sequence_number: sequenceNumber++,
                                    item_id: messageItemId,
                                    output_index: 0, // 文本输出项的索引始终为 0（因为是第一个输出项）
                                    content_index: 0,
                                    delta: delta.content,
                                };
                                controller.enqueue(encoder.encode(`event: response.output_text.delta\ndata: ${JSON.stringify(deltaEvent)}\n\n`));
                            }

                            // ---- 处理工具调用增量 ----
                            if (delta.tool_calls && Array.isArray(delta.tool_calls)) {
                                for (const tcDelta of delta.tool_calls) {
                                    const index = tcDelta.index ?? 0;
                                    if (!toolCalls.has(index)) {
                                        // 新工具调用出现，创建状态
                                        const callId = tcDelta.id || `call_${crypto.randomUUID().replace(/-/g, '')}`;
                                        const name = tcDelta.function?.name || '';
                                        const outputIndex = outputCount++; // 分配新的输出项索引
                                        const itemId = `fc_${callId}`;
                                        toolCalls.set(index, {
                                            id: callId,
                                            name,
                                            arguments: '',
                                            outputIndex,
                                            itemId,
                                            addedSent: false,
                                        });

                                        // 发送该工具调用的 output_item.added
                                        const toolOutputAdded = {
                                            type: 'response.output_item.added',
                                            sequence_number: sequenceNumber++,
                                            output_index: outputIndex,
                                            item: {
                                                id: itemId,
                                                type: 'function_call',
                                                name: name,
                                                arguments: '',
                                                call_id: callId,
                                            },
                                        };
                                        controller.enqueue(encoder.encode(`event: response.output_item.added\ndata: ${JSON.stringify(toolOutputAdded)}\n\n`));
                                        toolCalls.get(index).addedSent = true;
                                    }

                                    const toolCall = toolCalls.get(index);
                                    // 更新名称（如果之前为空且现在有）
                                    if (!toolCall.name && tcDelta.function?.name) {
                                        toolCall.name = tcDelta.function.name;
                                    }
                                    // 更新参数
                                    if (tcDelta.function?.arguments) {
                                        toolCall.arguments += tcDelta.function.arguments;
                                        const argDeltaEvent = {
                                            type: 'response.function_call_arguments.delta',
                                            sequence_number: sequenceNumber++,
                                            item_id: toolCall.itemId,
                                            output_index: toolCall.outputIndex,
                                            delta: tcDelta.function.arguments,
                                        };
                                        controller.enqueue(encoder.encode(`event: response.function_call_arguments.delta\ndata: ${JSON.stringify(argDeltaEvent)}\n\n`));
                                    }
                                }
                            }
                        }
                    }
                }

                // ---- 流结束：发送文本完成事件（如果有文本） ----
                if (fullText) {
                    const outputTextDone = {
                        type: 'response.output_text.done',
                        sequence_number: sequenceNumber++,
                        item_id: messageItemId,
                        output_index: 0,
                        content_index: 0,
                        text: fullText,
                    };
                    controller.enqueue(encoder.encode(`event: response.output_text.done\ndata: ${JSON.stringify(outputTextDone)}\n\n`));

                    const contentPartDone = {
                        type: 'response.content_part.done',
                        sequence_number: sequenceNumber++,
                        item_id: messageItemId,
                        output_index: 0,
                        content_index: 0,
                        part: {
                            type: 'output_text',
                            text: fullText,
                        },
                    };
                    controller.enqueue(encoder.encode(`event: response.content_part.done\ndata: ${JSON.stringify(contentPartDone)}\n\n`));

                    const outputItemDone = {
                        type: 'response.output_item.done',
                        sequence_number: sequenceNumber++,
                        output_index: 0,
                        item: {
                            id: messageItemId,
                            type: 'message',
                            role: 'assistant',
                            content: [
                                {
                                    type: 'output_text',
                                    text: fullText,
                                },
                            ],
                        },
                    };
                    controller.enqueue(encoder.encode(`event: response.output_item.done\ndata: ${JSON.stringify(outputItemDone)}\n\n`));
                }

                // ---- 发送工具调用完成事件 ----
                for (const [index, toolCall] of toolCalls) {
                    // arguments.done
                    const argsDone = {
                        type: 'response.function_call_arguments.done',
                        sequence_number: sequenceNumber++,
                        item_id: toolCall.itemId,
                        output_index: toolCall.outputIndex,
                        arguments: toolCall.arguments,
                    };
                    controller.enqueue(encoder.encode(`event: response.function_call_arguments.done\ndata: ${JSON.stringify(argsDone)}\n\n`));

                    // output_item.done
                    const toolItemDone = {
                        type: 'response.output_item.done',
                        sequence_number: sequenceNumber++,
                        output_index: toolCall.outputIndex,
                        item: {
                            id: toolCall.itemId,
                            type: 'function_call',
                            name: toolCall.name,
                            arguments: toolCall.arguments,
                            call_id: toolCall.id,
                        },
                    };
                    controller.enqueue(encoder.encode(`event: response.output_item.done\ndata: ${JSON.stringify(toolItemDone)}\n\n`));
                }

                // ---- 构造 output 数组用于 response.completed ----
                const output = [];
                if (fullText) {
                    output[0] = {
                        type: 'message',
                        role: 'assistant',
                        content: [{ type: 'output_text', text: fullText }],
                    };
                }
                for (const [index, toolCall] of toolCalls) {
                    output[toolCall.outputIndex] = {
                        type: 'function_call',
                        id: toolCall.id,
                        call_id: toolCall.id,
                        name: toolCall.name,
                        arguments: toolCall.arguments,
                    };
                }

                const completedEvent = {
                    type: 'response.completed',
                    sequence_number: sequenceNumber++,
                    response: {
                        id: respId,
                        object: 'response',
                        created_at: created,
                        model: model || 'unknown',
                        status: 'completed',
                        output,
                    },
                };
                controller.enqueue(encoder.encode(`event: response.completed\ndata: ${JSON.stringify(completedEvent)}\n\n`));
                controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            } catch (err) {
                console.error('[Worker] SSE 转换出错:', err);
                const errorEvent = {
                    type: 'error',
                    sequence_number: sequenceNumber++,
                    message: err.message || 'Stream conversion error',
                };
                controller.enqueue(encoder.encode(`event: error\ndata: ${JSON.stringify(errorEvent)}\n\n`));
            } finally {
                reader.releaseLock();
                controller.close();
            }
        },
    });
}

async function sendRequest(upstreamUrl, headers, body) {
    try {
        return await fetch(upstreamUrl, {
            method: 'POST',
            headers,
            body: JSON.stringify(body),
        });
    } catch (err) {
        console.error('[Worker] 上游请求失败:', err);
        return null;
    }
}

export default {
    async fetch(request, env) {
        if (request.method === 'OPTIONS') {
            return corsPreflightResponse();
        }

        const url = new URL(request.url);
        const path = url.pathname.replace(/\/+$/, '') || '/';

        if (request.method === 'GET' && (path === '/health' || path === '/v1/health' || path === '/')) {
            return jsonResponse({
                ok: true,
                time: Math.floor(Date.now() / 1000),
                upstream: env.TARGET_URL || 'https://integrate.api.nvidia.com/v1/chat/completions',
            });
        }

        if (request.method !== 'POST') {
            return new Response('Only POST requests are supported', { status: 405 });
        }

        try {
            const clientBody = await request.json();

            const clientAuth = request.headers.get('Authorization');
            const apiKey = clientAuth?.replace('Bearer ', '') || env.NVIDIA_API_KEY || env.OPENAI_API_KEY || '';
            const authHeader = apiKey ? `Bearer ${apiKey}` : '';
            const headers = {
                'Content-Type': 'application/json',
                ...(authHeader ? { 'Authorization': authHeader } : {}),
            };

            const nvidiaUrl = env.TARGET_URL || 'https://integrate.api.nvidia.com/v1/chat/completions';

            const isResponsesRequest = path === '/v1/responses' || path === '/responses';
            const isChatCompletionsRequest = path === '/v1/chat/completions' || path === '/chat/completions';

            if (!isResponsesRequest && !isChatCompletionsRequest) {
                return jsonResponse({
                    error: {
                        message: 'Not found. Use /v1/responses or /v1/chat/completions',
                        type: 'invalid_request_error',
                        code: 'not_found',
                    },
                }, 404);
            }

            let upstreamBody;
            let isStream = Boolean(clientBody.stream);

            if (isResponsesRequest) {
                upstreamBody = buildChatCompletionsRequest(clientBody);
                isStream = Boolean(clientBody.stream);
            } else {
                upstreamBody = clientBody;
            }

            const resp = await sendRequest(nvidiaUrl, headers, upstreamBody);
            if (!resp) {
                return jsonResponse({ error: { message: '上游请求失败' } }, 502);
            }

            if (!resp.ok) {
                let errorBody;
                try {
                    errorBody = await resp.json();
                } catch {
                    const errorText = await resp.text();
                    errorBody = { error: { message: errorText } };
                }
                if (isResponsesRequest) {
                    return jsonResponse({
                        error: {
                            message: errorBody.error?.message || errorBody.message || '上游错误',
                            type: 'upstream_error',
                            code: errorBody.error?.code || 'upstream_error',
                            status_code: resp.status,
                        },
                    }, resp.status);
                }
                return jsonResponse(errorBody, resp.status);
            }

            if (isStream) {
                let stream;
                if (isResponsesRequest) {
                    stream = chatSseToResponsesSse(resp.body, clientBody.model);
                } else {
                    stream = resp.body;
                }
                return new Response(stream, {
                    headers: {
                        'Content-Type': 'text/event-stream; charset=utf-8',
                        'Cache-Control': 'no-cache',
                        'Connection': 'keep-alive',
                        'Access-Control-Allow-Origin': '*',
                    },
                });
            }

            const responseContentType = resp.headers.get('Content-Type') || '';
            if (responseContentType.includes('application/json')) {
                const upstreamJson = await resp.json();
                if (isResponsesRequest) {
                    return jsonResponse(buildResponsesApiResponse(upstreamJson, clientBody));
                } else {
                    return jsonResponse(upstreamJson, resp.status);
                }
            } else {
                return new Response(resp.body, {
                    status: resp.status,
                    headers: {
                        'Content-Type': responseContentType,
                        'Access-Control-Allow-Origin': '*',
                    },
                });
            }
        } catch (err) {
            console.error('[Worker] 未捕获异常:', err);
            return jsonResponse({
                error: {
                    message: err.message || '内部错误',
                    type: 'server_error',
                },
            }, 500);
        }
    },
};