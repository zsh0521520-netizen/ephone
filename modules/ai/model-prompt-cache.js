(function () {
  'use strict';

  const isClaude = model => /(?:^|[/:_-])claude(?:$|[-_.])/i.test(model || '');
  const isDeepSeek = model => /(?:^|[/:_-])deepseek(?:$|[-/_.])/i.test(model || '');
  const cacheControl = { type: 'ephemeral' };
  const enabled = () => window.state?.globalSettings?.modelPromptCache === true;

  function addressInfo(address) {
    try {
      const url = new URL(address);
      if (!/^https?:$/.test(url.protocol) || url.username || url.password) return null;
      return url;
    } catch (_) { return null; }
  }

  function claudeEndpoint(address, model = 'claude') {
    if (!isClaude(model)) return null;
    const url = addressInfo(address);
    if (!url) return null;
    if (/\/v1\/messages\/?$/.test(url.pathname)) {
      url.pathname = url.pathname.replace(/\/$/, '');
      return url;
    }
    if (url.origin === 'https://api.anthropic.com' && /^\/(?:v1(?:\/chat\/completions)?\/?)?$/.test(url.pathname)) {
      url.pathname = '/v1/messages';
      return url;
    }
    return null;
  }

  function claudeHeaders(url, key) {
    return {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + key,
      'anthropic-version': '2023-06-01',
      ...(url.origin === 'https://api.anthropic.com' ? { 'anthropic-dangerous-direct-browser-access': 'true' } : {})
    };
  }

  function claudeContent(content) {
    if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
    if (!Array.isArray(content)) return [];
    return content.map(part => {
      if (part.type !== 'image_url') return part;
      const url = part.image_url?.url || '';
      const inline = url.match(/^data:(image\/[^;,]+);base64,([\s\S]+)$/i);
      const source = inline ? { type: 'base64', media_type: inline[1], data: inline[2] } : { type: 'url', url };
      return { type: 'image', source };
    });
  }

  function claudeBody(body, useCache) {
    const system = [];
    const messages = [];
    for (const message of body.messages) {
      if (message.role === 'system' || message.role === 'developer') {
        system.push(...claudeContent(message.content));
        continue;
      }
      if (message.role === 'tool') {
        messages.push({ role: 'user', content: [{
          type: 'tool_result', tool_use_id: message.tool_call_id, content: message.content
        }] });
        continue;
      }
      const content = claudeContent(message.content);
      for (const call of message.tool_calls || []) {
        content.push({ type: 'tool_use', id: call.id, name: call.function.name, input: JSON.parse(call.function.arguments || '{}') });
      }
      if (content.length) messages.push({ role: message.role, content });
    }
    const tools = body.tools?.map(({ function: tool }) => ({
      name: tool.name, description: tool.description, input_schema: tool.parameters
    }));
    return {
      model: body.model,
      max_tokens: body.max_tokens > 0 ? body.max_tokens : 4096,
      stream: Boolean(body.stream),
      ...(system.length ? { system } : {}),
      messages,
      ...(tools?.length ? { tools, ...(body.tool_choice === 'none' ? { tool_choice: { type: 'none' } } : {}) } : {}),
      ...(useCache ? { cache_control: cacheControl } : {})
    };
  }

  function request(address, key, body, { useCache = enabled(), stablePrefix = '' } = {}) {
    const native = claudeEndpoint(address, body.model);
    const explicitNative = /\/v1\/messages\/?(?:[?#]|$)/.test(address);
    const openRouter = addressInfo(address)?.hostname === 'openrouter.ai';
    const useClaudeCache = useCache && (native || (openRouter && isClaude(body.model)));
    if (useClaudeCache && stablePrefix) {
      const [system, ...chat] = body.messages;
      if (system?.role === 'system' && typeof system.content === 'string' && system.content.startsWith(stablePrefix + '\n\n')) {
        body = { ...body, messages: [{ ...system, content: [
          { type: 'text', text: stablePrefix, cache_control: cacheControl },
          { type: 'text', text: system.content.slice(stablePrefix.length) }
        ] }, ...chat] };
      }
    }
    if (native && (useCache || explicitNative)) {
      return { url: native.href, headers: claudeHeaders(native, key), body: claudeBody(body, useCache), native: true };
    }
    const url = addressInfo(address);
    if (url) {
      const path = url.pathname.replace(/\/+$/, '');
      url.pathname = path.endsWith('/chat/completions') ? path : path + (path.endsWith('/v1') ? '' : '/v1') + '/chat/completions';
    }
    if (useClaudeCache) {
      body = { ...body, cache_control: cacheControl };
    }
    if (useCache && url?.hostname === 'api.deepseek.com' && body.stream) {
      body = { ...body, stream_options: { ...body.stream_options, include_usage: true } };
    }
    return {
      url: url?.href || address + '/v1/chat/completions',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
      body,
      native: false
    };
  }

  function stableSystem(prompt, model, address, changingParts) {
    if (!enabled() || (!isClaude(model) && !isDeepSeek(model) && addressInfo(address)?.hostname !== 'api.deepseek.com')) {
      return { prompt };
    }
    const moved = [];
    for (const part of changingParts) {
      if (!part || !prompt.includes(part)) continue;
      prompt = prompt.split(part).join('');
      moved.push(part);
    }
    if (!moved.length) return { prompt };
    const stablePrefix = prompt.trimEnd();
    return { prompt: [stablePrefix, ...moved].join('\n\n'), stablePrefix };
  }

  const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
  function usage(payload) {
    const reported = payload?.usage || payload?.message?.usage || payload?.response?.usage;
    if (reported) {
      const details = reported.prompt_tokens_details || reported.input_tokens_details;
      const read = count(reported.cache_read_input_tokens ?? reported.prompt_cache_hit_tokens ?? details?.cached_tokens);
      const written = count(reported.cache_creation_input_tokens ?? details?.cache_write_tokens);
      if (read !== null || written !== null) {
        const input = count(reported.input_tokens);
        const native = 'cache_read_input_tokens' in reported || 'cache_creation_input_tokens' in reported;
        const miss = count(reported.prompt_cache_miss_tokens);
        const total = count(reported.prompt_tokens)
          ?? (native && input !== null ? input + (read ?? 0) + (written ?? 0) : input)
          ?? (miss !== null && read !== null ? miss + read : null);
        return { read, written, total };
      }
    }
    const gemini = payload?.usageMetadata;
    const read = count(gemini?.cachedContentTokenCount);
    return read === null ? null : { read, written: null, total: count(gemini.promptTokenCount) };
  }

  function modelsRequest(address, key, useCache = enabled()) {
    const native = claudeEndpoint(address);
    if (!native || (!useCache && !/\/v1\/messages\/?(?:[?#]|$)/.test(address))) return null;
    native.pathname = native.pathname.replace(/\/messages$/, '/models');
    return { url: native.href, headers: claudeHeaders(native, key) };
  }

  window.ModelPromptCache = { request, modelsRequest, stableSystem, usage };
})();
