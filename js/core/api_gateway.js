// CK gateway adapter. Keep this request shape aligned with ck-panel /ck/chat.
(function () {
    const DEFAULT_GATEWAY_URL = 'https://ck-gateway-kbjndwjdwa.cn-hangzhou.fcapp.run';
    const SESSION_KEY = 'ck_chat_gateway_session_id';

    function trimSlash(value) {
        return String(value || '').trim().replace(/\/+$/, '');
    }

    function pickRandomValue(value) {
        const str = String(value || '');
        if (!str.includes(',')) return str;
        const list = str.split(',').map(s => s.trim()).filter(Boolean);
        return list[Math.floor(Math.random() * list.length)] || '';
    }

    function sessionId(fallback) {
        if (fallback) return String(fallback);
        try {
            let saved = localStorage.getItem(SESSION_KEY);
            if (!saved) {
                saved = 'chat_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2);
                localStorage.setItem(SESSION_KEY, saved);
            }
            return saved;
        } catch (_) {
            return 'chat_' + Date.now().toString(36);
        }
    }

    function normalizeConfig(config) {
        const cfg = config || {};
        const apiBase = cfg.apiBase || cfg.url || cfg.apiUrl || '';
        const upstreamKey = cfg.upstreamKey || cfg.key || cfg.apiKey || '';
        return {
            ...cfg,
            gatewayUrl: cfg.gatewayUrl || DEFAULT_GATEWAY_URL,
            panelKey: cfg.panelKey || cfg.ckPanelKey || '',
            apiBase,
            upstreamKey,
            url: apiBase,
            key: upstreamKey
        };
    }

    function hasGatewayConfig(config) {
        const cfg = normalizeConfig(config);
        return !!(cfg.gatewayUrl && cfg.panelKey);
    }

    function chatEndpoint(config) {
        let base = trimSlash(normalizeConfig(config).gatewayUrl || DEFAULT_GATEWAY_URL);
        if (/\/ck\/chat$/.test(base)) return base;
        return base + '/ck/chat';
    }

    function providerModelsEndpoint(config) {
        let base = trimSlash(normalizeConfig(config).gatewayUrl || DEFAULT_GATEWAY_URL);
        if (/\/ck\/chat$/.test(base)) base = base.replace(/\/ck\/chat$/, '');
        return base + '/provider-models';
    }

    function contentToText(content) {
        if (typeof content === 'string') return content;
        if (!Array.isArray(content)) return String(content || '');
        return content.map(part => {
            if (!part) return '';
            if (typeof part === 'string') return part;
            if (part.type === 'text') return part.text || '';
            if (part.text) return part.text;
            if (part.type === 'image_url' || part.inline_data) return '[image]';
            return '';
        }).filter(Boolean).join('\n');
    }

    function splitOpenAiMessages(messages) {
        const system = [];
        const chat = [];
        (messages || []).forEach(msg => {
            if (!msg) return;
            const text = contentToText(msg.content).trim();
            if (!text) return;
            if (msg.role === 'system') {
                system.push(text);
            } else {
                chat.push({
                    role: msg.role === 'assistant' ? 'assistant' : 'user',
                    text,
                    ts: Date.now()
                });
            }
        });
        const lastUserIndex = (() => {
            for (let i = chat.length - 1; i >= 0; i--) {
                if (chat[i].role === 'user') return i;
            }
            return -1;
        })();
        const text = lastUserIndex >= 0 ? chat[lastUserIndex].text : '';
        const history = lastUserIndex >= 0 ? chat.slice(0, lastUserIndex) : chat;
        return { system: system.join('\n\n'), history, text };
    }

    function splitGeminiContents(body) {
        const system = body?.system_instruction?.parts?.map(contentToText).filter(Boolean).join('\n\n') || '';
        const chat = (body?.contents || []).map(item => {
            const text = contentToText(item.parts || []).trim();
            if (!text) return null;
            return {
                role: item.role === 'model' ? 'assistant' : 'user',
                text,
                ts: Date.now()
            };
        }).filter(Boolean);
        const lastUserIndex = (() => {
            for (let i = chat.length - 1; i >= 0; i--) {
                if (chat[i].role === 'user') return i;
            }
            return -1;
        })();
        return {
            system,
            history: lastUserIndex >= 0 ? chat.slice(0, lastUserIndex) : chat,
            text: lastUserIndex >= 0 ? chat[lastUserIndex].text : ''
        };
    }

    function buildChatBody(config, requestBody, options) {
        const cfg = normalizeConfig(config);
        const body = requestBody || {};
        const split = Array.isArray(body.messages) ? splitOpenAiMessages(body.messages) : splitGeminiContents(body);
        return {
            key: cfg.panelKey,
            session_id: sessionId(options && options.sessionId),
            text: split.text,
            model: body.model || cfg.model || '',
            system: split.system,
            history: split.history,
            worldbook_pack: options?.worldbookPack || '',
            api_base: cfg.apiBase,
            upstream_key: pickRandomValue(cfg.upstreamKey),
            recall: cfg.recall !== false,
            use_mcp: false
        };
    }

    async function fetchProviderModels(config) {
        const cfg = normalizeConfig(config);
        const res = await fetch(providerModelsEndpoint(cfg) + '?key=' + encodeURIComponent(cfg.panelKey || ''), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-api-key': cfg.panelKey || '' },
            body: JSON.stringify({ url: cfg.apiBase, key: pickRandomValue(cfg.upstreamKey) })
        });
        const json = await res.json().catch(() => ({}));
        if (!res.ok || json.ok === false) throw new Error(json.error || `HTTP ${res.status}`);
        return Array.isArray(json.models) ? json.models : [];
    }

    function parseGatewayData(data) {
        if (!data || data === '[DONE]') return '';
        try {
            const json = JSON.parse(data);
            return json.text || json.delta || json.content || json.choices?.[0]?.delta?.content || json.choices?.[0]?.message?.content || '';
        } catch (_) {
            return data;
        }
    }

    async function readGatewayText(response, onDelta) {
        const contentType = response.headers.get('content-type') || '';
        if (!response.body) {
            const text = await response.text();
            if (onDelta && text) onDelta(text);
            return text;
        }
        if (contentType.includes('application/json')) {
            const json = await response.json();
            const text = json.text || json.content || json.message || json.choices?.[0]?.message?.content || '';
            if (onDelta && text) onDelta(text);
            return text;
        }

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let full = '';
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const blocks = buffer.split('\n\n');
            buffer = blocks.pop() || '';
            for (const block of blocks) {
                const lines = block.split('\n').map(line => line.trim());
                const dataLines = lines.filter(line => line.startsWith('data: ')).map(line => line.slice(6));
                if (!dataLines.length) continue;
                const delta = parseGatewayData(dataLines.join('\n'));
                if (delta) {
                    full += delta;
                    if (onDelta) onDelta(delta);
                }
            }
        }
        const tail = buffer.trim();
        if (tail) {
            const delta = parseGatewayData(tail.replace(/^data:\s*/, ''));
            if (delta) {
                full += delta;
                if (onDelta) onDelta(delta);
            }
        }
        return full;
    }

    async function fetchChatCompletions(config, requestBody, options) {
        const cfg = normalizeConfig(config);
        return fetch(chatEndpoint(cfg), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(buildChatBody(cfg, requestBody, options || {})),
            signal: options && options.signal
        });
    }

    window.CKGateway = {
        DEFAULT_GATEWAY_URL,
        normalizeConfig,
        hasGatewayConfig,
        fetchProviderModels,
        fetchChatCompletions,
        readGatewayText
    };
})();
