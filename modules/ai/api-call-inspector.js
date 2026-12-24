/* API 调用记录在发送边界采集，保留原有接口和响应流。 */
(() => {
  'use strict';

  const send = window.fetch.bind(window);
  const DEFAULT_RECORD_LIMIT = 100;
  const MAX_RECORD_LIMIT = 500;
  const BODY_LIMIT = 96 * 1024;
  const EDIT_LIMIT = 24000;
  const REPLAY_LIMIT = 16;
  const storage = new Dexie('EPhoneApiInspector');
  storage.version(1).stores({ calls: '&id, timestamp', rules: '&scope' });
  storage.version(2).stores({ settings: '&id' });

  const events = new EventTarget();
  const rules = new Map();
  const replays = new Map();
  const pending = new Map();
  const recent = new Map();
  const latestChatCalls = new Map();
  const chatResponses = new WeakMap();
  const traces = new WeakMap();
  const historySetting = 'history';
  const setting = 'ephone-api-inspector-disabled';
  let recording = true;
  try { recording = localStorage.getItem(setting) !== '1'; } catch (_) { /* 存储可能被禁用 */ }
  let epoch = 0;
  let recordLimit = DEFAULT_RECORD_LIMIT;
  let storageError = false;
  const ready = Promise.all([storage.rules.toArray(), storage.settings.get(historySetting)]).then(([rows, history]) => {
    rows.forEach(row => rules.set(row.scope, row.edits));
    recordLimit = history?.limit ?? DEFAULT_RECORD_LIMIT;
  }).catch(() => { storageError = true; });

  const sensitiveKey = /^(?:authorization|proxy-authorization|cookie|set-cookie|api[-_ ]?key|x[-_](?:api|goog)[-_]key|xi-api-key|x-auth-token|access[-_ ]?token|refresh[-_ ]?token|token|key|password|secret|client[-_ ]?secret|signature|sig|x-amz-signature|x-goog-signature)$/i;
  const notify = () => events.dispatchEvent(new Event('change'));
  const clip = (value, limit = BODY_LIMIT) => {
    const text = String(value ?? '');
    return text.length > limit ? text.slice(0, limit) + '\n…（显示内容已截断）' : text;
  };

  const newId = () => crypto.randomUUID?.() || `${Date.now()}-${Math.random()}`;

  function describeObject(item) {
    if (!item) return undefined;
    const description = {
      id: item.id ?? undefined,
      name: item.name || undefined,
      type: item.type || undefined, timestamp: item.timestamp
    };
    return Object.values(description).some(value => value != null) ? description : undefined;
  }

  function describeMessage(message) {
    if (!message) return undefined;
    return {
      id: message.id ?? message.messageId, timestamp: message.timestamp,
      sender: message.senderName, senderId: message.senderId,
      role: message.role || ({ outgoing: 'user', incoming: 'assistant' }[message.direction]), type: message.type
    };
  }

  function messageRange(messages) {
    if (!messages?.length) return [];
    return [
      { name: `${messages.length} 条`, type: '本批消息数量' },
      { id: messages[0].id, timestamp: messages[0].timestamp, type: '本批第一条消息' },
      { id: messages.at(-1).id, timestamp: messages.at(-1).timestamp, type: '本批最后一条消息' }
    ];
  }

  function step(base, action, details = {}) {
    const previous = traces.get(base);
    const { path, trigger, chat, message, target, objects, taskId, relatedTo, reason, metadataOnly, endpointPath } = details;
    const trace = {};
    traces.set(trace, {
      operation: previous?.operation || { id: newId(), startedAt: Date.now(), requests: 0, attempts: new Map() },
      path: path || previous?.path,
      action: action || previous?.action,
      trigger: trigger || previous?.trigger,
      chat: chat ? { id: chat.id, name: chat.name, originalName: chat.originalName, group: !!chat.isGroup } : previous?.chat,
      message: message === undefined ? previous?.message : describeMessage(message),
      target: target === undefined ? previous?.target : describeObject(target),
      objects: objects ? objects.map(describeObject).filter(Boolean).slice(0, 30) : previous?.objects,
      taskId: taskId ?? previous?.taskId,
      relatedTo: relatedTo ?? previous?.relatedTo,
      cause: reason,
      metadataOnly: metadataOnly ?? previous?.metadataOnly,
      endpointPath: endpointPath ?? previous?.endpointPath
    });
    return trace;
  }

  function recordTrace(trace, chat, callers, requestId, secrets, replay) {
    const data = traces.get(trace) || traces.get(step(null, null, { chat }));
    const { operation, metadataOnly, endpointPath, ...description } = data;
    const clean = (key, value) => typeof value === 'string' ? clip(redact(value, secrets), 360) : value;
    const requestNumber = ++operation.requests;
    const key = JSON.stringify([description.path, description.action, description.message?.timestamp, description.target?.id]);
    const previous = operation.attempts.get(key);
    const attempt = replay ? (replay.trace?.attempt || 1) + 1 : description.cause && previous ? previous.attempt + 1 : 1;
    operation.attempts.set(key, { id: requestId, attempt });
    return JSON.parse(JSON.stringify({
      ...description,
      ...(replay?.trace ? {
        path: replay.trace.path, action: replay.trace.action, chat: replay.trace.chat, message: replay.trace.message,
        target: replay.trace.target, objects: replay.trace.objects, taskId: replay.trace.taskId
      } : {}),
      ...(replay ? { trigger: '在调用记录里点重试', cause: replay.reason, originalOperationId: replay.trace?.operationId } : {}),
      operationId: operation.id, operationStartedAt: operation.startedAt, requestNumber, attempt,
      retryOf: replay?.id || (attempt > 1 ? previous?.id : undefined),
      callers: (callers.length ? callers : replay?.trace?.callers || []).slice(0, 12)
    }, clean));
  }

  function frames(stack) {
    return String(stack).split('\n').flatMap(line => {
      const match = line.match(/\/((?:modules|js)\/[^?\s():]+\.js)(?:\?[^\s():]*)?:(\d+):(\d+)/);
      if (!match || /(?:api-call-inspector|mobile-console)\.js$/.test(match[1])) return [];
      const functionName = line.match(/^\s*at\s+(?:async\s+)?([^\s(]+)\s+\(/)?.[1]
        || line.match(/^([^@\s]+)@/)?.[1] || '';
      return [{ path: match[1], name: functionName, line: Number(match[2]), column: Number(match[3]) }];
    });
  }

  function feature(callers, path) {
    const source = callers.map(frame => frame.path + '/' + frame.name).join(' ');
    if (/\/phone\//.test(source)) {
      const phoneApps = [
        [/Memos/, '备忘录'], [/Album/, '相册'], [/Browser/, '浏览记录'], [/Taobao/, '购物'],
        [/Diaries|Diary|\/diary\.js/, '日记'], [/Amap/, '地图'], [/AppUsage/, '使用记录'],
        [/Bilibili/, 'B站'], [/Music/, '音乐'], [/QQ|\/qq\.js/, 'QQ'], [/reddit/i, 'Reddit']
      ];
      const phoneApp = phoneApps.find(([pattern]) => pattern.test(source));
      return phoneApp ? '查手机 · ' + phoneApp[1] : '查手机';
    }
    if (/generation-adjustments|model-communication/.test(source)) return '和模型沟通';
    if (/\/memory\//.test(source) || /\/embeddings\/?$/i.test(path)) return '记忆';
    if (/\/media\/image\/|\/images\/|generate-image/.test(source + ' ' + path)) return '生图与识图';
    if (/\/calls?\/|video-voice-call/.test(source)) return '音视频通话';
    if (/voice-recording|tts-|\/audio\//.test(source + ' ' + path)) return '语音';
    if (/video-messages/.test(source)) return '视频理解';
    if (/\/trigger-response\.js|\/group-actions|\/response-actions|\/spectator-group/.test(source)) return '聊天';
    if (/\/couple-space\//.test(source)) return '情侣空间';
    if (/\/sms\//.test(source)) return '信息';
    if (/\/mail\//.test(source)) return '邮件';
    if (/\/character\//.test(source)) return '角色';
    if (/\/games\//.test(source)) return '游戏';
    if (/\/social\//.test(source)) return '社交';
    if (/\/reading/.test(source)) return '阅读';
    if (/\/settings\//.test(source) || /\/models\/?$/i.test(path)) return 'API 设置';
    return '模型接口';
  }

  function isModelCall(method, url, body, callers, raw) {
    const pathname = url.pathname;
    if (method === 'GET') {
      return /\/(?:v\d+(?:beta\d*)?\/)?models\/?$/i.test(pathname)
        && (callers.length > 0 || /(?:^|\.)googleapis\.com$/i.test(url.hostname));
    }
    if (method !== 'POST') return false;
    if (/(?:\/(?:chat\/completions|completions|responses|(?:v\d+(?:beta\d*)?)\/messages|embeddings|rerank|moderations|audio\/(?:speech|transcriptions|translations)|images\/(?:generations|edits|variations)|generate-image(?:-stream)?|tts(?:\/stream)?)(?:\/|$)|:((?:stream)?generateContent|predict|(?:batch)?embedContents?)\b|\/text-to-speech(?:\/|$))/i.test(pathname)) return true;
    if (!callers.length) return false;
    if (raw instanceof FormData && raw.has('file') && raw.has('model')) return true;
    if (!body) return false;
    return Array.isArray(body.messages) || Array.isArray(body.contents)
      || (typeof body.model === 'string' && ('input' in body || 'prompt' in body))
      || (typeof body.text === 'string' && callers.some(frame => /tts-|voice-recording/.test(frame.path)));
  }

  function parse(text) {
    if (typeof text !== 'string' || !/^\s*\{/.test(text)) return null;
    try { return JSON.parse(text); } catch (_) { return null; }
  }

  function credentials(url, headers, body) {
    const values = new Set();
    function add(value) {
      if (typeof value !== 'string') return;
      const token = value.replace(/^(?:bearer|basic)\s+/i, '').trim();
      if (token.length >= 4) values.add(token);
    }
    add(url.username);
    add(url.password);
    url.searchParams.forEach((value, name) => { if (sensitiveKey.test(name)) add(value); });
    headers.forEach((value, name) => { if (sensitiveKey.test(name)) add(value); });
    const fields = body instanceof FormData ? body.entries() : Object.entries(body || {});
    for (const [name, value] of fields) {
      if (sensitiveKey.test(name)) add(value);
    }
    return [...values].sort((a, b) => b.length - a.length);
  }

  function redact(value, secrets) {
    let text = String(value);
    for (const secret of secrets) {
      text = text.split(secret).join('[已隐藏]');
      const encoded = encodeURIComponent(secret);
      if (encoded !== secret) text = text.split(encoded).join('[已隐藏]');
    }
    return text.replace(/([?&](?:key|api[_-]?key|access[_-]?token|token|signature|sig|x-amz-signature|x-goog-signature)=)[^&#\s"']+/gi, '$1[已隐藏]')
      .replace(/(\bBearer\s+)[\w./+=~-]{8,}/gi, '$1[已隐藏]');
  }

  function preview(value, secrets) {
    if (typeof value === 'string') {
      const text = value.replace(/data:(?:image|audio|video)\/[^,\s"']+;base64,[a-z\d+/=\r\n]+/gi,
        media => `[二进制数据 · ${media.length} 字符]`);
      return clip(redact(text, secrets));
    }
    return clip(JSON.stringify(value, function (key, entry) {
      if (sensitiveKey.test(key)) return '[已隐藏]';
      if (typeof entry !== 'string') return entry;
      const inlineMedia = key === 'data' && /^(?:image|audio|video)\//i.test(this.mimeType || this.mime_type || '');
      if (inlineMedia || /^data:[^,]+;base64,/i.test(entry)
        || (/^(?:data|b64_json|image|audio|video)$/i.test(key) && entry.length > 1200 && /^[a-z\d+/=\r\n]+$/i.test(entry))) {
        return `[二进制数据 · ${entry.length} 字符]`;
      }
      return redact(entry, secrets);
    }, 2));
  }

  async function readLimited(stream, observe) {
    if (!stream) return { text: '', truncated: false };
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    const observerDecoder = observe ? new TextDecoder() : null;
    let remaining = BODY_LIMIT;
    let text = '';
    let truncated = false;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) {
          if (observe) observe(observerDecoder.decode(), true);
          return { text: text + decoder.decode(), truncated };
        }
        if (observe) observe(observerDecoder.decode(value, { stream: true }), false);
        if (truncated) continue;
        if (value.length > remaining) {
          text += decoder.decode(value.subarray(0, remaining));
          truncated = true;
          if (observe) continue;
          return { text, truncated };
        }
        remaining -= value.length;
        text += decoder.decode(value, { stream: true });
      }
    } catch (error) {
      return { text: text + decoder.decode(), truncated, error };
    } finally {
      // Tee 的取消可能等原始分支结束，记录器无需等它。
      void reader.cancel().catch(() => {});
    }
  }

  function streamCacheUsage(record) {
    let pendingLine = '';
    let overLimit = false;
    return (chunk, done) => {
      const lines = chunk.split('\n');
      const tail = done ? '' : lines.pop();
      for (const line of lines) {
        if (!overLimit) {
          const complete = pendingLine + line;
          if (complete.length <= BODY_LIMIT && complete.startsWith('data:')) {
            const usage = window.ModelPromptCache?.usage(parse(complete.slice(5)));
            if (usage) record.cacheUsage = usage;
          }
        }
        pendingLine = '';
        overLimit = false;
      }
      if (tail && !overLimit) {
        if (pendingLine.length + tail.length <= BODY_LIMIT) pendingLine += tail;
        else {
          overLimit = true;
          pendingLine = '';
        }
      }
    };
  }

  function formPreview(form, secrets) {
    return preview([...form.entries()].map(([name, value]) => ({
      name,
      value: sensitiveKey.test(name) ? '[已隐藏]' : typeof value === 'string'
        ? value : `[文件 · ${value.type || '未知类型'} · ${value.size} 字节]`
    })), secrets);
  }

  function textSlot(entry, side) {
    if (!entry || typeof entry !== 'object') return null;
    if (typeof entry.content === 'string') return { parent: entry, key: 'content' };
    const parts = entry.parts || entry.content;
    if (!Array.isArray(parts)) return null;
    const candidates = side === 'tail' ? [...parts].reverse() : parts;
    const part = candidates.find(value => typeof value?.text === 'string'
      && (!value.type || ['text', 'input_text', 'output_text'].includes(value.type)));
    return part ? { parent: part, key: 'text' } : null;
  }

  function boundaries(body, path) {
    if (!body) return null;
    const gemini = Array.isArray(body.contents);
    const anthropic = /\/v\d+(?:beta\d*)?\/messages\/?$/i.test(path);
    const responses = Array.isArray(body.input);
    const messages = gemini ? body.contents : body.messages || (responses ? body.input : null);
    const promptKey = ['prompt', 'input'].find(key => typeof body[key] === 'string' && (key === 'prompt' || /\/responses\/?$/i.test(path)));
    if (!Array.isArray(messages)) return promptKey ? { format: 'text', promptKey } : null;
    const format = gemini ? 'gemini' : anthropic ? 'anthropic' : responses ? 'responses' : 'messages';
    const explicit = gemini ? ['system_instruction', 'systemInstruction'].find(key => body[key] != null)
      : ['instructions', 'system'].find(key => body[key] != null);
    const first = messages[0];
    const legacyGeminiHead = gemini && first?.role === 'user' && messages[1]?.role === 'model'
      && messages[1]?.parts?.[0]?.text === '好的，我明白了。我会严格遵守以上所有规则和设定。';
    const headRole = explicit ? 'system' : first?.role;
    let head = null;
    if (explicit) {
      const instruction = body[explicit];
      head = typeof instruction === 'string' ? { parent: body, key: explicit }
        : textSlot(Array.isArray(instruction) ? { content: instruction } : instruction, 'head');
    } else if (legacyGeminiHead || ['system', 'developer'].includes(headRole)) {
      head = textSlot(first, 'head');
    }
    const last = messages.at(-1);
    const tailRoles = gemini ? ['user', 'model'] : anthropic || responses ? ['user', 'assistant'] : ['user', 'assistant', 'system', 'developer'];
    let tail = tailRoles.includes(last?.role) && !last.tool_calls?.length && (!legacyGeminiHead || messages.length > 2)
      ? textSlot(last, 'tail') : null;
    if (tail && head && tail.parent === head.parent && tail.key === head.key) tail = null;
    return { format, messages, head, headRole, tail, tailRole: last?.role, tailRoles };
  }

  function describePrompt(body, path, secrets) {
    const slots = boundaries(body, path);
    if (!slots) return null;
    function describe(slot, role) {
      if (!slot) return null;
      const value = slot.parent[slot.key];
      const text = redact(value, secrets);
      return { role, text: clip(text, EDIT_LIMIT), replaceable: value === text && text.length <= EDIT_LIMIT };
    }
    return {
      format: slots.format,
      head: describe(slots.head, slots.headRole),
      tail: describe(slots.tail, slots.tailRole),
      tailRoles: slots.tailRoles || []
    };
  }

  function applyEdits(body, path, edits) {
    const slots = boundaries(body, path);
    const applied = [];
    if (!slots || slots.format !== edits.format) return applied;
    const { head, tail } = edits;
    if (slots.format === 'text') {
      const original = body[slots.promptKey];
      body[slots.promptKey] = [head?.text, original, tail?.text].filter(Boolean).join('\n\n');
      return ['head', 'tail'].filter(side => edits[side]);
    }
    function replace(side, edit) {
      const slot = slots[side];
      if (!slot || slots[side + 'Role'] !== edit.role) return;
      slot.parent[slot.key] = edit.text;
      applied.push(side);
    }
    if (head?.mode === 'replace') replace('head', head);
    if (tail?.mode === 'replace') replace('tail', tail);
    if (head?.mode === 'add') {
      if (slots.head) {
        const { parent, key } = slots.head;
        parent[key] = [head.text, parent[key]].filter(Boolean).join('\n\n');
      } else if (slots.format === 'gemini') {
        const field = 'system_instruction' in body ? 'system_instruction' : 'systemInstruction';
        const instruction = body[field];
        if (instruction && Array.isArray(instruction.parts)) instruction.parts.unshift({ text: head.text });
        else body[field] = { parts: [{ text: [head.text, typeof instruction === 'string' ? instruction : ''].filter(Boolean).join('\n\n') }] };
      } else if (slots.format === 'anthropic') {
        if (Array.isArray(body.system)) body.system.unshift({ type: 'text', text: head.text });
        else body.system = [head.text, body.system].filter(Boolean).join('\n\n');
      } else if (slots.format === 'responses') {
        body.instructions = [head.text, body.instructions].filter(Boolean).join('\n\n');
      } else {
        slots.messages.unshift({ role: 'system', content: head.text });
      }
      applied.push('head');
    }
    if (tail?.mode === 'add' && slots.tailRoles.includes(tail.role)) {
      slots.messages.push(slots.format === 'gemini'
        ? { role: tail.role, parts: [{ text: tail.text }] }
        : { role: tail.role, content: tail.text });
      applied.push('tail');
    }
    return applied;
  }

  function validateEdits(prompt, edits) {
    if (!prompt || !edits || edits.format !== prompt.format) throw new Error('这条请求没有可编辑的提示词结构。');
    const checked = { format: prompt.format };
    for (const side of ['head', 'tail']) {
      const edit = edits[side];
      if (!edit || edit.mode === 'keep') continue;
      if (typeof edit.text !== 'string' || !edit.text.trim() || edit.text.length > EDIT_LIMIT) throw new Error('请填写提示词，每段最多 24,000 字符。');
      if (edit.mode === 'replace' && prompt[side]?.replaceable && edit.role === prompt[side].role) {
        checked[side] = { mode: 'replace', text: edit.text, role: edit.role };
      } else if (edit.mode === 'add' && (side === 'head' || prompt.format === 'text' || prompt.tailRoles.includes(edit.role))) {
        checked[side] = { mode: 'add', text: edit.text, role: edit.role };
      } else {
        throw new Error('该位置当前无法使用所选编辑方式。');
      }
    }
    return checked;
  }

  function modelName(body, url, secrets) {
    const name = (body instanceof FormData ? body.get('model') : body?.model || body?.model_id)
      || url.pathname.match(/\/models\/([^/:]+)/i)?.[1] || '';
    return clip(redact(name, secrets), 200);
  }

  function newestFirst(a, b) {
    return b.timestamp - a.timestamp || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
  }

  function trimRecent() {
    if (recent.size <= recordLimit) return;
    for (const { id } of [...recent.values()].sort(newestFirst).slice(recordLimit)) recent.delete(id);
  }

  async function trimStored(limit) {
    const expired = await storage.calls.orderBy('timestamp').reverse().offset(limit).primaryKeys();
    await storage.calls.bulkDelete(expired);
    return expired;
  }

  async function setRecordLimit(limit, { trim = false } = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_RECORD_LIMIT) {
      throw new Error(`请输入 1 至 ${MAX_RECORD_LIMIT} 之间的整数。`);
    }
    const expired = await storage.transaction('rw', storage.calls, storage.settings, async () => {
      const current = await storage.settings.get(historySetting);
      if (!trim && limit < (current?.limit ?? DEFAULT_RECORD_LIMIT) && await storage.calls.count() > limit) return null;
      await storage.settings.put({ ...current, id: historySetting, limit });
      return trimStored(limit);
    });
    if (expired === null) return false;
    recordLimit = limit;
    expired.forEach(id => replays.delete(id));
    trimRecent();
    notify();
    return true;
  }

  async function saveRecord(record, generation) {
    if (generation !== epoch) return;
    try {
      const expired = await storage.transaction('rw', storage.calls, storage.settings, async () => {
        const history = await storage.settings.get(historySetting);
        if (generation !== epoch) return;
        recordLimit = history?.limit ?? DEFAULT_RECORD_LIMIT;
        await storage.calls.put(record);
        return trimStored(recordLimit);
      });
      expired?.forEach(id => replays.delete(id));
    } catch (_) {
      storageError = true;
      if (generation === epoch) {
        recent.set(record.id, record);
        trimRecent();
      }
    } finally {
      pending.delete(record.id);
      notify();
    }
  }

  function collect(record, response, secrets, finish) {
    record.status = response.status;
    record.ok = response.ok;
    record.responseAt = Date.now();
    record.type = response.headers.get('content-type') || '';
    const binary = /^(?:audio\/|video\/|image\/|application\/(?:zip|octet-stream))/i.test(record.type);
    void (async () => {
      if (binary) {
        const size = response.headers.get('content-length');
        record.output = `[媒体响应 · ${record.type.split(';')[0]}${size ? ` · ${size} 字节` : ''}]`;
        record.completion = 'headers';
      } else {
        try {
          const streamed = record.type.includes('text/event-stream') && record.tracksCache;
          const { text, truncated, error } = await readLimited(response.clone().body, streamed ? streamCacheUsage(record) : undefined);
          const data = parse(text);
          const usage = window.ModelPromptCache?.usage(data);
          if (usage) record.cacheUsage = usage;
          if (!record.metadataOnly) {
            record.output = preview(data || text, secrets) + (truncated ? '\n…（响应超过记录上限）' : '');
          }
          if (truncated && !streamed) record.completion = 'preview';
          if (error) throw error;
        } catch (error) {
          record.error = error?.name === 'AbortError' ? '请求已取消'
            : record.metadataOnly ? '无法读取响应' : `无法读取响应：${clip(redact(error.message || error, secrets), 500)}`;
          record.ok = false;
        }
      }
      record.finishedAt = Date.now();
      record.duration = record.finishedAt - record.timestamp;
      finish();
    })();
  }

  async function track(input, init, context, replay, chat) {
    const { url, method, callers, trace } = context;
    const generation = epoch;
    let outgoing = input;
    let options = init;
    let record;
    let saveInHistory = false;
    let chatId;
    let requestInfo;
    let secrets = [];
    try {
      const headers = new Headers(init?.headers ?? input?.headers);
      let raw = init?.body ?? null;
      let inputTruncated = false;
      const multipart = /^multipart\/form-data/i.test(headers.get('content-type') || '');
      if (raw === null && input instanceof Request && input.body) {
        if (!multipart) {
          const captured = await readLimited(input.clone().body);
          if (captured.error) throw captured.error;
          raw = captured.text;
          inputTruncated = captured.truncated;
        }
      }
      const body = !inputTruncated && (context.body || parse(raw));
      if (!replay && !trace && !isModelCall(method, url, body, callers, raw)) return send(input, init);
      const fields = body || (raw instanceof FormData ? raw : null);
      secrets = credentials(url, headers, fields);
      const endpoint = redact(url.origin + (traces.get(trace)?.endpointPath || url.pathname), secrets);
      const model = modelName(fields, url, secrets);
      const source = callers[0];
      requestInfo = {
        method, endpoint, model, stream: body?.stream,
        feature: replay?.feature || feature(callers, url.pathname),
        source: replay?.source || (source ? `${source.name || source.path.split('/').at(-1)} · ${source.path}:${source.line}` : '')
      };
      // 共享传输工具要包含上层功能，避免将一次保存的提示词套到其他调用。
      const shared = source && /^(?:Object\.)?(?:requestData|jsonRequest|consume|fetchWithTimeout|postJson)$/.test(source.name);
      const owners = callers.slice(0, shared ? 2 : 1).map(frame => frame.path + ':' + frame.line + ':' + frame.name);
      const metadataOnly = traces.get(trace)?.metadataOnly === true;
      const scope = metadataOnly ? '' : replay?.scope || (owners.length && (!shared || owners.length > 1) ? JSON.stringify([endpoint, model, ...owners]) : '');
      await ready;
      let applied = [];
      const rule = !replay && rules.get(scope);
      if (rule && body) {
        applied = applyEdits(body, url.pathname, rule);
        if (applied.length) {
          raw = JSON.stringify(body);
          if (input instanceof Request) outgoing = new Request(input, { ...init, body: raw });
          else options = { ...init, body: raw };
        }
      }
      saveInHistory = (recording || !!replay) && generation === epoch;
      if (chat?.recordLatestApiCall === true) chatId = chat.id;
      if (saveInHistory || chatId != null) {
        const id = newId();
        record = {
          id, timestamp: 0, metadataOnly,
          method, endpoint, model, scope, feature: requestInfo.feature, source: requestInfo.source,
          tracksCache: /(?:\/(?:chat\/completions|messages|responses)\/?$|:(?:stream)?generateContent$)/i.test(url.pathname),
          replayOf: replay?.id || '', applied, status: null, ok: null, output: '', duration: null,
          trace: recordTrace(trace, chat, callers, id, secrets, replay),
          input: metadataOnly ? '' : body ? preview(body, secrets) : inputTruncated ? preview(raw, secrets) + '\n…（请求超过记录上限）'
            : raw instanceof FormData ? formPreview(raw, secrets)
            : typeof raw === 'string' ? preview(raw, secrets) : raw || multipart ? '[二进制请求]' : '',
          ...(saveInHistory && !metadataOnly ? { prompt: describePrompt(body, url.pathname, secrets) } : {})
        };
        if (record.prompt && typeof raw === 'string' && raw.length <= BODY_LIMIT) {
          const original = input instanceof Request ? input : null;
          replays.set(record.id, {
            url: url.href, body: raw, options: {
              method, headers, credentials: init?.credentials ?? original?.credentials,
              mode: init?.mode ?? original?.mode, cache: init?.cache ?? original?.cache,
              redirect: init?.redirect ?? original?.redirect, referrerPolicy: init?.referrerPolicy ?? original?.referrerPolicy
            }
          });
          if (replays.size > REPLAY_LIMIT) replays.delete(replays.keys().next().value);
        }
        if (replay) replay.newId = record.id;
      }
    } catch (_) {
      // 诊断失败时仍发送原应用的请求。
    }
    const started = Date.now();
    if (record) {
      record.timestamp = started;
      if (chatId != null) latestChatCalls.set(chatId, { record });
      if (saveInHistory) pending.set(record.id, record);
      if (pending.size > MAX_RECORD_LIMIT) pending.delete(pending.keys().next().value);
    }
    function finish() {
      if (saveInHistory && record) void saveRecord(record, generation);
      if (latestChatCalls.get(chatId)?.record === record) notify();
    }
    function reportFailure(details, result) {
      if (!requestInfo) return;
      try {
        window.EPhoneConsole?.recordApiError?.({ ...requestInfo, ...details, durationMs: Date.now() - started }, result, secrets);
      } catch (_) { /* 控制台采集不影响原请求 */ }
    }
    try {
      const request = send(outgoing, options);
      if (record) notify();
      const response = await request;
      if (!response.ok) {
        reportFailure({ stage: response.status ? 'http' : 'network', status: response.status,
          contentType: response.headers?.get?.('content-type'), detail: response.statusText }, response);
      }
      if (record) {
        chatResponses.set(response, { chatId, record, secrets, saveInHistory, generation });
        try { collect(record, response, secrets, finish); } catch (_) { pending.delete(record.id); }
      }
      return response;
    } catch (error) {
      if (error?.name !== 'AbortError') reportFailure({ stage: 'network', detail: error?.message || String(error) }, error);
      if (record) {
        record.error = error?.name === 'AbortError' ? '请求已取消' : record.metadataOnly ? '请求失败' : clip(redact(error?.message || error, secrets), 1500);
        record.ok = false;
        record.finishedAt = Date.now();
        record.duration = record.finishedAt - record.timestamp;
        finish();
      }
      throw error;
    }
  }

  // 第三个参数将聊天主请求关联到当前会话的临时记录。
  window.fetch = function apiInspectorFetch(input, init, chat) {
    let trace;
    if (init?.apiTrace !== undefined || init?.skipApiHistory !== undefined) {
      const { apiTrace, skipApiHistory, ...options } = init;
      init = options;
      if (skipApiHistory === true) return send(input, init);
      if (traces.has(apiTrace)) trace = apiTrace;
    }
    try {
      const method = String(init?.method ?? input?.method ?? 'GET').toUpperCase();
      if (!trace && method !== 'POST' && method !== 'GET') return send(input, init);
      const url = new URL(input instanceof Request ? input.url : input, location.href);
      if (!/^https?:$/.test(url.protocol)) return send(input, init);
      if (!trace && method === 'GET' && !/\/models\/?$/i.test(url.pathname)) return send(input, init);
      const callers = frames(new Error().stack);
      const body = parse(init?.body);
      if (!trace && !(input instanceof Request && method === 'POST') && !isModelCall(method, url, body, callers, init?.body)) return send(input, init);
      return track(input, init, { url, method, callers, body, trace }, undefined, chat);
    } catch (_) {
      return send(input, init);
    }
  };

  async function list() {
    await ready;
    let saved = [];
    try {
      saved = await storage.transaction('r', storage.calls, storage.settings, async () => {
        const history = await storage.settings.get(historySetting);
        recordLimit = history?.limit ?? DEFAULT_RECORD_LIMIT;
        return storage.calls.orderBy('timestamp').reverse().limit(recordLimit).toArray();
      });
    }
    catch (_) { storageError = true; }
    trimRecent();
    const rows = new Map(saved.map(record => [record.id, record]));
    recent.forEach((record, id) => rows.set(id, record));
    pending.forEach((record, id) => rows.set(id, record));
    return [...rows.values()].sort(newestFirst).slice(0, recordLimit);
  }

  async function clearHistory() {
    epoch++;
    replays.clear();
    pending.clear();
    recent.clear();
    await storage.calls.clear();
    notify();
  }

  window.ApiCallInspector = {
    backupTables(includeHistory) {
      const tables = { apiInspectorRules: storage.rules, apiInspectorSettings: storage.settings };
      if (includeHistory) tables.apiInspectorCalls = storage.calls;
      return tables;
    },
    events, list, step, messageRange,
    get recording() { return recording; },
    get recordLimit() { return recordLimit; },
    maxRecordLimit: MAX_RECORD_LIMIT,
    get storageError() { return storageError; },
    setRecording(enabled) {
      recording = enabled;
      try { localStorage.setItem(setting, enabled ? '0' : '1'); } catch (_) { /* 本次会话仍可用 */ }
      notify();
    },
    setRecordLimit,
    clearHistory,
    getLatestChatCall: chatId => latestChatCalls.get(chatId),
    stopChatCapture(chatId) {
      if (latestChatCalls.get(chatId)?.record.duration == null) latestChatCalls.delete(chatId);
    },
    reportChatReadError(response, error) {
      const capture = chatResponses.get(response);
      if (!capture) return;
      const { record, chatId, secrets, saveInHistory, generation } = capture;
      const detail = clip(redact(error?.message || error, secrets), 1500);
      if (!record.metadataOnly) record.applicationError = detail;
      const latest = latestChatCalls.get(chatId);
      if (latest?.record === record) latest.readError = detail;
      if (saveInHistory && record.duration != null) void saveRecord(record, generation);
      notify();
    },
    async clearLocalData() {
      await ready;
      recording = false;
      rules.clear();
      latestChatCalls.clear();
      await clearHistory();
      await storage.rules.clear();
      await storage.settings.clear();
    },
    hasReplay: id => replays.has(id),
    hasRule: scope => rules.has(scope),
    async saveRule(record, edits) {
      if (!record.scope) throw new Error('这条请求无法定位到具体功能。');
      const checked = validateEdits(record.prompt, edits);
      if (!checked.head && !checked.tail) throw new Error('请选择要修改的头部或底部。');
      await ready;
      await storage.rules.put({ scope: record.scope, edits: checked });
      rules.set(record.scope, checked);
      notify();
    },
    async clearRule(scope) {
      await ready;
      await storage.rules.delete(scope);
      rules.delete(scope);
      notify();
    },
    async retry(record, edits) {
      const saved = replays.get(record.id);
      if (!saved) throw new Error('本条调用的重试信息已失效，请先在原功能重新调用。');
      const checked = validateEdits(record.prompt, edits);
      const url = new URL(saved.url);
      const body = parse(saved.body);
      if (checked.head || checked.tail) applyEdits(body, url.pathname, checked);
      const replay = { id: record.id, scope: record.scope, feature: record.feature, source: record.source,
        trace: record.trace,
        reason: record.error || record.applicationError || (record.ok === false && record.status ? `HTTP ${record.status}` : undefined) };
      try {
        const response = await track(saved.url, { ...saved.options, body: JSON.stringify(body) },
          { url, method: saved.options.method, callers: [], body }, replay);
        void response.body?.cancel().catch(() => {});
      } catch (error) {
        if (!replay.newId) throw error;
      }
      return replay.newId;
    }
  };
})();
