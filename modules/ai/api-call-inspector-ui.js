(() => {
  'use strict';

  const app = window.ApiCallInspector;
  const $ = id => document.getElementById('api-inspector-' + id);
  const screen = () => document.getElementById('api-call-inspector-screen');
  const dateFormat = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3, hourCycle: 'h23' });
  const detailTime = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3, hourCycle: 'h23', timeZoneName: 'shortOffset' });
  const percentFormat = new Intl.NumberFormat('en', { style: 'percent', maximumFractionDigits: 2 });
  const dotClasses = ['dot-200', 'dot-400', 'dot-500', 'dot-muted'];
  let rows = [];
  let filter = 'all';
  let selected = '';
  let requestVersion = 0;
  let detailKey = '';
  let editorOpen = false;
  let busy = false;
  let statusTimer;
  let metricsTimer;

  function el(tag, text, className) {
    const element = document.createElement(tag);
    if (text != null) element.textContent = text;
    if (className) element.className = className;
    return element;
  }

  function button(text, handler, className) {
    const element = el('button', text, className);
    element.type = 'button';
    element.addEventListener('click', handler);
    return element;
  }

  function status(text) {
    clearTimeout(statusTimer);
    $('status').textContent = text;
    $('status').hidden = !text;
    if (text) statusTimer = setTimeout(() => { $('status').hidden = true; }, 5000);
  }

  function state(record) {
    if (record.duration == null) return 'pending';
    return record.ok ? 'success' : 'failed';
  }

  function stateLabel(record) {
    if (state(record) === 'pending') return record.status == null ? '等待响应' : `读取响应 · ${record.status}`;
    if (record.error === '请求已取消') return '已取消';
    if (record.status == null) return '请求失败';
    if (record.error) return `响应中断 · HTTP ${record.status}`;
    return `HTTP ${record.status}`;
  }

  function statusGroup(record) {
    if (state(record) === 'pending') return 'pending';
    if (record.error && record.ok === false) return 'failed';
    const group = Math.floor(record.status / 100);
    if (group === 2 || group === 4 || group === 5) return String(group);
    return record.ok === false && !record.status ? 'failed' : 'other';
  }

  function setDot(dot, record) {
    const group = statusGroup(record);
    const color = { '2': 'dot-200', '4': 'dot-400', '5': 'dot-500', failed: 'dot-500' }[group];
    dot.classList.remove(...dotClasses);
    dot.classList.add(color || 'dot-muted');
  }

  function shortId(record) {
    return record.id.slice(0, 8);
  }

  function endpointPath(record) {
    try { return new URL(record.endpoint).pathname; }
    catch (_) { return record.endpoint; }
  }

  function durationLabel(record) {
    return record.duration == null ? '—' : `${record.duration}ms`;
  }

  function traceTitle(record) {
    const { path, action } = record.trace || {};
    return [path, action].filter(Boolean).join(' → ');
  }

  function objectName(object) {
    return object && [object.type, object.name, object.id != null ? `编号 ${object.id}` : '',
      fullTime(object.timestamp)].filter(Boolean).join(' · ');
  }

  function fullTime(value) {
    if (value == null || value === '') return undefined;
    const timestamp = typeof value === 'number' ? value : /^\d+$/.test(value) ? Number(value) : Date.parse(value);
    return Number.isFinite(timestamp) && Math.abs(timestamp) <= 8640000000000000 ? detailTime.format(timestamp) : undefined;
  }

  function traceDetail(record) {
    const { trace } = record;
    const section = el('section', null, 'api-inspector-section api-inspector-trace');
    section.append(el('h3', '调用来源'));
    const list = el('dl');
    function row(label, value) {
      if (value == null || value === '') return;
      list.append(el('dt', label), el('dd', value));
    }
    const { chat, message, callers } = trace || {};
    row('功能和操作', traceTitle(record));
    row('触发方式', trace?.trigger);
    row(chat?.group ? '群名称' : '发起时的联系人备注', chat?.name);
    row('联系人的本名', chat?.originalName && chat.originalName !== chat.name ? chat.originalName : undefined);
    row('会话编号', chat?.id);
    row('具体对象', objectName(trace?.target));
    row('涉及对象', trace?.objects?.map(objectName).join('\n'));
    row('消息编号', message?.id);
    row('消息时间', fullTime(message?.timestamp));
    row('消息发送者', [message?.sender, message?.senderId].filter(value => value != null && value !== '').join(' · ') ||
      ({ user: '我', assistant: '角色', system: '系统' }[message?.role]));
    row('消息类型', message?.type);
    row('操作编号', trace?.operationId);
    row('同次操作内的请求顺序', trace?.requestNumber);
    row('请求编号', record.id);
    row('回复任务编号', trace?.taskId);
    row('相关任务或操作', trace?.relatedTo || trace?.originalOperationId);
    row('重试次数', trace?.attempt > 1 ? `第 ${trace.attempt} 次尝试` : undefined);
    row('接着哪条请求重试', trace?.retryOf || record.replayOf);
    row('重试原因', trace?.cause);
    row('操作开始', fullTime(trace?.operationStartedAt));
    row(trace ? '请求发出' : '记录时间', fullTime(record.timestamp));
    row('收到响应', fullTime(record.responseAt));
    row(record.completion === 'preview' ? '记录读到预览上限' : record.completion === 'headers' ? '媒体响应记录完成' : '请求结束', fullTime(record.finishedAt));
    section.append(list);
    if (callers?.length || record.source) {
      const code = el('details');
      code.append(el('summary', '代码位置'), el('pre', callers?.length
        ? callers.map(frame => `${frame.name ? frame.name + ' · ' : ''}${frame.path}:${frame.line}:${frame.column}`).join('\n')
        : record.source));
      section.append(code);
    }
    return section;
  }

  function renderMetrics() {
    const now = Date.now();
    const recent = rows.filter(record => record.timestamp >= now - 60000);
    const previous = rows.filter(record => record.timestamp >= now - 120000 && record.timestamp < now - 60000).length;
    const completed = recent.filter(record => record.duration != null);
    const durations = completed.map(record => record.duration).sort((a, b) => a - b);
    const successes = completed.filter(record => record.ok).length;
    const latency = durations.length ? Math.round(durations.reduce((sum, value) => sum + value, 0) / durations.length) : '—';
    const p99 = durations[Math.ceil(durations.length * 0.99) - 1];
    const rate = count => completed.length ? percentFormat.format(count / completed.length) : '—';
    const trend = previous ? (recent.length - previous) / previous : 0;
    $('rpm').textContent = recent.length;
    $('trend').hidden = !previous;
    $('trend').textContent = (trend > 0 ? '+' : '') + percentFormat.format(trend);
    $('trend').classList.toggle('is-negative', trend < 0);
    $('latency').textContent = latency;
    $('p99').textContent = `P99: ${p99 == null ? '—' : p99 + 'ms'}`;
    $('success-rate').textContent = `${rate(successes)} SUCCESS`;
    $('error-rate').textContent = `ERR: ${rate(completed.length - successes)}`;

    const buckets = Array(6).fill(0);
    recent.forEach(record => {
      const index = Math.max(0, 5 - Math.floor((now - record.timestamp) / 10000));
      buckets[Math.min(5, index)]++;
    });
    const peak = Math.max(1, ...buckets);
    const heights = buckets.map(value => 45 - 33 * value / peak);
    const wave = heights.slice(1).reduce((path, y, index) => {
      const x = index * 60;
      return `${path} C${x + 30},${heights[index]} ${x + 30},${y} ${x + 60},${y}`;
    }, `M0,${heights[0]}`);
    $('wave').setAttribute('d', wave);
    $('wave-area').setAttribute('d', wave + ' L300,60 L0,60 Z');
    $('wave-node').setAttribute('cy', heights.at(-1));
  }

  function renderList() {
    const list = $('list');
    const focusedId = list.contains(document.activeElement) ? document.activeElement.dataset.recordId : '';
    const query = $('search').value.trim().toLowerCase();
    const groups = new Set(rows.map(statusGroup));
    $('count').textContent = rows.length;
    for (const control of $('filters').querySelectorAll('button')) {
      const key = control.dataset.filter;
      const active = key === filter;
      control.hidden = !['all', '2', '4', '5'].includes(key) && !active && !groups.has(key);
      control.setAttribute('aria-pressed', String(active));
    }
    const matches = rows.filter(record => (filter === 'all' || statusGroup(record) === filter)
      && (!query || [record.feature, record.model, record.endpoint, record.source, record.id, traceTitle(record),
        JSON.stringify(record.trace || {}), dateFormat.format(record.timestamp)].join(' ').toLowerCase().includes(query)));
    if (!matches.length) {
      list.replaceChildren(el('p', rows.length ? '没有符合条件的调用。'
        : app.recording ? '还没有调用记录。发送一条消息或使用任意模型功能后，记录会出现在这里。'
          : '记录已暂停。可以在设置中恢复。', 'api-inspector-empty'));
      if (focusedId) $('filters').querySelector('[aria-pressed="true"]').focus({ preventScroll: true });
      return;
    }
    list.replaceChildren(...matches.map(record => {
      const card = $('card').content.firstElementChild.cloneNode(true);
      const field = name => card.querySelector(`[data-field="${name}"]`);
      const path = endpointPath(record);
      const model = record.model || record.feature;
      const label = stateLabel(record);
      card.dataset.recordId = record.id;
      const action = traceTitle(record) || (record.trace && record.source ? `来源待确认 · ${record.source}` : '');
      const chat = record.trace?.chat;
      const object = [chat?.name, chat?.id != null ? `会话 ${chat.id}` : '', objectName(record.trace?.target)].filter(Boolean).join(' · ');
      card.setAttribute('aria-label', [action, object, model, path, label].filter(Boolean).join(' · '));
      field('action').textContent = action;
      field('action').hidden = !action;
      field('object').textContent = object;
      field('object').hidden = !object;
      card.addEventListener('click', () => openRecord(record.id));
      setDot(field('dot'), record);
      field('method').textContent = record.method;
      field('path').textContent = path;
      field('duration').textContent = durationLabel(record);
      field('status').textContent = state(record) === 'pending' || !record.status || record.error ? label : record.status;
      field('id').textContent = shortId(record);
      field('model').textContent = model;
      field('time').textContent = dateFormat.format(record.timestamp);
      return card;
    }));
    if (focusedId) focusRecord(focusedId);
  }

  function streamText(output) {
    const pieces = [];
    for (const line of output.split('\n')) {
      if (!line.startsWith('data:')) continue;
      try {
        const chunk = JSON.parse(line.slice(5));
        const openai = chunk.choices?.map(choice => choice.delta?.content || choice.text || '').join('');
        const gemini = chunk.candidates?.flatMap(choice => choice.content?.parts || []).map(part => part.text || '').join('');
        const text = openai || gemini || (chunk.type === 'response.output_text.delta' ? chunk.delta : chunk.delta?.text);
        if (typeof text === 'string') pieces.push(text);
      } catch (_) { /* 跳过流结束标识和截断的帧 */ }
    }
    return pieces.join('');
  }

  function section(title, text, type) {
    const block = el('section', null, 'api-inspector-payload');
    const heading = el('div', null, 'api-inspector-row-line');
    heading.append(el('h3', title));
    const tools = el('div', null, 'api-inspector-payload-tools');
    if (type) tools.append(el('span', type, 'mono'));
    if (text) {
      tools.append(button('复制', async () => {
        try {
          await navigator.clipboard.writeText(text);
          status('已复制。');
        } catch (_) { status('复制失败，可以手动选中文本。'); }
      }, 'api-inspector-small'));
    }
    heading.append(tools);
    block.append(heading, el('pre', text || '（空）', 'liquid-glass mono'));
    return block;
  }

  function editorSide(prompt, side) {
    const group = el('fieldset');
    const position = side === 'head' ? '头部' : '底部';
    const current = prompt[side];
    group.append(el('legend', position));
    if (current) {
      const original = el('details', null, 'api-inspector-current');
      original.append(el('summary', `当前文本 · ${current.role}`), el('pre', current.text));
      group.append(original);
    }
    const mode = el('select');
    mode.setAttribute('aria-label', position + '操作');
    mode.append(new Option('保留原样', 'keep'));
    if (current?.replaceable) mode.append(new Option(side === 'head' ? '替换开头指令' : '替换最后一条文本', 'replace'));
    mode.append(new Option(side === 'head' ? '在开头添加文本' : '在末尾追加文本', 'add'));
    const role = el('select');
    role.setAttribute('aria-label', '追加消息身份');
    const roleNames = { user: '用户', assistant: '助手', system: '系统', developer: '开发者', model: '模型' };
    prompt.tailRoles.forEach(value => role.append(new Option(`${roleNames[value]} · ${value}`, value)));
    const text = el('textarea');
    text.setAttribute('aria-label', position + '提示词');
    text.rows = 5;
    text.maxLength = 24000;
    const note = el('small', '替换会修改最后一条消息中的文本，该消息可能来自用户。');
    let previous = 'keep';
    function update() {
      if (mode.value === 'replace' && previous !== 'replace') text.value = current.text;
      if (mode.value === 'add' && previous === 'replace') text.value = '';
      previous = mode.value;
      text.hidden = mode.value === 'keep';
      role.hidden = side !== 'tail' || mode.value !== 'add' || !prompt.tailRoles.length;
      note.hidden = side !== 'tail' || mode.value !== 'replace';
    }
    mode.addEventListener('change', update);
    update();
    group.append(mode, role, text, note);
    return {
      group,
      read: () => ({ mode: mode.value, text: text.value, role: mode.value === 'replace' ? current?.role : role.value })
    };
  }

  function renderEditor(record, container) {
    const panel = el('section', null, 'liquid-glass api-inspector-section api-inspector-editor');
    const title = el('div', null, 'api-inspector-row-line');
    title.append(el('h3', '编辑头部与底部'), button('收起', () => {
      if (busy) return;
      editorOpen = false;
      renderDetail();
    }, 'api-inspector-small'));
    panel.append(title);
    const head = editorSide(record.prompt, 'head');
    const tail = editorSide(record.prompt, 'tail');
    panel.append(head.group, tail.group);
    const actions = el('div', null, 'api-inspector-actions');
    const readEdits = () => ({ format: record.prompt.format, head: head.read(), tail: tail.read() });
    function run(action) {
      return async () => {
        if (busy) return;
        busy = true;
        actions.querySelectorAll('button').forEach(control => { control.disabled = true; });
        try { await action(); } catch (error) { status(error.message); }
        finally {
          busy = false;
          retry.disabled = !app.hasReplay(record.id);
          save.disabled = !record.scope;
          remove.hidden = !app.hasRule(record.scope);
          remove.disabled = false;
        }
      };
    }
    const retry = button('用修改内容重试', run(async () => {
      if (!await showCustomConfirm('重试 API 调用', '将向原接口发送一次请求，可能消耗 API 额度。结果会出现在调用记录里。', {
        confirmText: '发送请求'
      })) return;
      status('正在重试…');
      const id = await app.retry(record, readEdits());
      if (selected === record.id && id) {
        openRecord(id);
        await refresh();
      }
    }), 'api-inspector-primary');
    const save = button('保存到此功能', run(async () => {
      await app.saveRule(record, readEdits());
      status('已保存。此功能下次使用同一接口和模型时生效。');
    }));
    const remove = button('移除此功能的修改', run(async () => {
      await app.clearRule(record.scope);
      status('已恢复此功能的默认提示词。');
    }));
    retry.disabled = !app.hasReplay(record.id);
    save.disabled = !record.scope;
    remove.hidden = !app.hasRule(record.scope);
    actions.append(retry, save, remove);
    panel.append(actions);
    if (!app.hasReplay(record.id)) panel.append(el('small', '重试可用于本次打开 EPhone 后的最近调用。可以回到原功能重新调用，再在这里重试。'));
    container.append(panel);
    title.scrollIntoView({ block: 'nearest' });
    panel.querySelector('select')?.focus({ preventScroll: true });
  }

  function renderDetail() {
    const container = $('detail');
    const record = rows.find(item => item.id === selected);
    if (!record) {
      $('record-header').hidden = true;
      container.replaceChildren(el('p', '正在读取调用记录…', 'api-inspector-empty'));
      return;
    }
    detailKey = recordKey(record);
    $('record-header').hidden = false;
    setDot($('detail-dot'), record);
    $('detail-method').textContent = record.method;
    $('detail-status').textContent = stateLabel(record);
    $('detail-path').textContent = endpointPath(record);

    const metadata = el('div', null, 'api-inspector-metadata');
    for (const [label, value, fullValue] of [
      ['Latency', durationLabel(record)],
      ['记录 ID', shortId(record), record.id],
      ['模型', record.model || '—']
    ]) {
      const cell = el('div', null, 'liquid-glass');
      const text = el('div', value, 'mono');
      text.title = fullValue || value;
      cell.append(el('div', label), text);
      metadata.append(cell);
    }

    const info = el('div', null, 'liquid-glass api-inspector-section api-inspector-meta');
    info.append(el('h3', '模型和接口'),
      el('p', [dateFormat.format(record.timestamp), record.model].filter(Boolean).join(' · ')),
      el('p', record.endpoint, 'mono'));
    if (record.cacheUsage || (record.tracksCache && record.ok && record.finishedAt)) {
      const usage = record.cacheUsage;
      const number = value => value.toLocaleString('zh-CN');
      const read = usage?.read;
      const total = usage?.total;
      let summary = '这条线路未回报缓存用量。';
      if (read != null) {
        summary = total > 0
          ? '命中 ' + number(read) + ' / ' + number(total) + ' 个输入计费单位（' + (100 * read / total).toFixed(1) + '%）'
          : '命中 ' + number(read) + ' 个输入计费单位';
      }
      if (usage?.written != null) {
        if (read == null) summary = '服务商未回报缓存读取量';
        summary += ' · 写入缓存 ' + number(usage.written) + ' 个输入计费单位';
      }
      info.append(el('h4', '缓存用量'), el('p', summary));
    }
    if (record.applied?.length) info.append(el('p', '已应用保存的提示词修改。'));
    if (record.prompt) info.append(button(editorOpen ? '正在编辑' : '编辑头部与底部', () => {
      if (editorOpen) return;
      editorOpen = true;
      renderDetail();
    }, 'api-inspector-primary'));
    const output = record.output || (state(record) === 'pending' ? '等待接口响应…' : '');
    const streamed = record.type?.includes('text/event-stream') ? streamText(output) : '';
    container.replaceChildren(traceDetail(record), metadata);
    if (record.error || record.applicationError) container.append(section('失败详情', record.error || record.applicationError));
    if (record.metadataOnly) {
      container.append(info, section('记录内容', '此功能只记录来源、时间和结果状态。'));
      return;
    }
    if (streamed) {
      container.append(section('输出 · 流式文本', streamed, 'text/event-stream'));
      const raw = el('details', null, 'liquid-glass api-inspector-section');
      raw.append(el('summary', '原始响应事件'), el('pre', output, 'mono'));
      container.append(raw);
    } else if (output || !record.error) {
      container.append(section(record.ok === false ? '输出 · 失败详情' : '输出 · 接口响应', output, record.type?.split(';')[0]));
    }
    container.append(info);
    if (editorOpen) renderEditor(record, container);
    container.append(section('输入 · 实际发送', record.input));
  }

  function recordKey(record) {
    return record ? [record.id, record.status, record.duration, record.applicationError].join(':') : '';
  }

  function focusRecord(id) {
    const card = $('list').querySelector(`[data-record-id="${CSS.escape(id)}"]`);
    (card || $('filters').querySelector('[aria-pressed="true"]')).focus({ preventScroll: true });
  }

  function optionsStatus(text) {
    $('options-status').textContent = text;
    $('options-status').hidden = !text;
  }

  function openDialog(settings) {
    const dialog = $('dialog');
    $('browser').inert = true;
    $('options-title').hidden = $('options').hidden = !settings;
    $('detail').hidden = settings;
    if (settings) {
      $('record-header').hidden = true;
      $('limit').value = app.recordLimit;
      optionsStatus('');
    }
    dialog.setAttribute('aria-label', settings ? '记录设置' : '调用记录详情');
    dialog.hidden = false;
    $('detail').scrollTop = 0;
    $('close').focus({ preventScroll: true });
  }

  function closeDialog() {
    const previous = selected;
    selected = '';
    detailKey = '';
    editorOpen = false;
    $('dialog').hidden = true;
    $('browser').inert = false;
    if (previous) focusRecord(previous);
    else $('settings').focus({ preventScroll: true });
  }

  function openRecord(id) {
    selected = id;
    detailKey = '';
    editorOpen = false;
    renderDetail();
    openDialog(false);
  }

  function setSearch(visible) {
    $('search-toggle').setAttribute('aria-expanded', String(visible));
    $('search').hidden = !visible;
    if (visible) {
      $('search').focus();
    } else {
      $('search').value = '';
      renderList();
    }
  }

  async function refresh() {
    const version = ++requestVersion;
    const records = await app.list();
    if (version !== requestVersion) return;
    rows = records;
    $('recording').checked = app.recording;
    $('live').textContent = app.recording ? 'LIVE' : 'PAUSED';
    $('live-dot').classList.toggle('dot-200', app.recording);
    $('live-dot').classList.toggle('animate-ping', app.recording);
    $('live-dot').classList.toggle('dot-muted', !app.recording);
    renderList();
    renderMetrics();
    if (selected && !editorOpen && detailKey !== recordKey(rows.find(record => record.id === selected))) renderDetail();
    if (app.storageError) status('本机存储暂不可用。新记录只能在当前页面查看。');
  }

  window.openApiCallInspector = function () {
    if (!app) return;
    showScreen('api-call-inspector-screen');
    void refresh();
    clearInterval(metricsTimer);
    metricsTimer = setInterval(() => {
      if (screen().classList.contains('active')) renderMetrics();
      else clearInterval(metricsTimer);
    }, 5000);
  };

  document.addEventListener('DOMContentLoaded', () => {
    if (!app || !screen()) return;
    $('back').addEventListener('click', () => {
      clearInterval(metricsTimer);
      showScreen('home-screen');
    });
    $('filters').addEventListener('click', event => {
      const control = event.target.closest('button[data-filter]');
      if (!control) return;
      filter = control.dataset.filter;
      renderList();
    });
    $('stream').addEventListener('click', () => {
      filter = 'all';
      setSearch(false);
      $('scroll').scrollTop = 0;
    });
    $('search-toggle').addEventListener('click', () => setSearch($('search').hidden));
    $('search').addEventListener('input', renderList);
    $('settings').addEventListener('click', () => openDialog(true));
    $('close').addEventListener('click', closeDialog);
    $('dialog').addEventListener('click', event => {
      if (event.target === $('dialog')) closeDialog();
    });
    $('dialog').addEventListener('keydown', event => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        closeDialog();
      }
    });
    $('recording').addEventListener('change', event => app.setRecording(event.target.checked));
    $('limit').max = app.maxRecordLimit;
    $('limit-hint').textContent = `可设为 1–${app.maxRecordLimit} 条。超出上限时自动清理最旧的记录。`;
    $('retention').addEventListener('submit', async event => {
      event.preventDefault();
      const limit = $('limit').valueAsNumber;
      $('save-limit').disabled = true;
      try {
        if (!await app.setRecordLimit(limit)) {
          const confirmed = await showCustomConfirm('减少保留条数', `保存后只保留最近 ${limit} 条调用记录，超出的旧记录将被清理。`, {
            confirmText: '保存并清理'
          });
          if (!confirmed) return;
          await app.setRecordLimit(limit, { trim: true });
        }
        optionsStatus(`已保存，最多保留最近 ${app.recordLimit} 条。`);
      } catch (_) {
        optionsStatus('保留条数保存失败，请重试。');
      } finally {
        $('save-limit').disabled = false;
      }
    });
    $('clear').addEventListener('click', async () => {
      if (!await showCustomConfirm('清空 API 调用记录', '会清除本机保存的所有调用记录。已保存的提示词修改会保留。', {
        confirmText: '清空记录'
      })) return;
      try {
        await app.clearHistory();
        optionsStatus('调用记录已清空。');
      } catch (_) { optionsStatus('清空失败，请稍后重试。'); }
    });
    app.events.addEventListener('change', () => {
      if (screen().classList.contains('active')) void refresh();
    });
  });
})();
