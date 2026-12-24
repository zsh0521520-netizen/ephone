(function () {
  'use strict';
  const G = () => window.GenerationAdjustments;
  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const defaultFolder = { id: '', name: '默认讨论' };
  const icons = {
    sidebar: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/>',
    chevron: '<path d="m14 6-6 6 6 6"/>',
    folder: '<path d="M3 6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    next: '<path d="m9 6 6 6-6 6"/>'
  };
  let root, record, session, renderedSession, chatId, controller, saveQueue = Promise.resolve(), previousFocus, editPreferenceId, openRevision = 0, renderRevision = 0;
  let targetPicker, draftTimer, draftDirty = false, draftSavePending = false, switching = false;
  const targetPageSize = 40;
  const transcriptPageSize = 24;
  let transcriptPage = 0;
  const targetTime = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const targetDay = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'long', day: 'numeric' });
  const expandedFolders = new Set();
  const $ = selector => root.querySelector(selector);
  const chat = () => state.chats[chatId];
  const folderOf = discussion => record.folders.find(folder => folder.id === discussion.folderId) || defaultFolder;
  const icon = name => `<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${icons[name]}</svg>`;
  function status(message) { if (root) $('[data-status]').textContent = message; }
  function persist(options) {
    clearTimeout(draftTimer);
    draftTimer = null;
    draftDirty = false;
    const savedRecord = record, savedSession = session;
    saveQueue = saveQueue.catch(() => {}).then(() => G().saveDiscussion(savedRecord, savedSession, options));
    saveQueue.catch(error => {
      if (savedRecord === record && savedSession === session) status(error.message || '保存失败，请重试当前操作。');
    });
    return saveQueue;
  }
  function scheduleDraftSave() {
    draftDirty = true;
    clearTimeout(draftTimer);
    draftTimer = setTimeout(savePendingDraft, 350);
  }
  function savePendingDraft() {
    draftTimer = null;
    if (!draftDirty || draftSavePending) return;
    draftSavePending = true;
    persist().then(() => {
      draftSavePending = false;
      if (!draftTimer) savePendingDraft();
    }, () => { draftSavePending = false; });
  }
  const flushDraft = () => draftDirty ? persist() : saveQueue.catch(() => {});
  function capture() {
    if (!session || session !== renderedSession) return;
    for (const [key, selector] of [['guidance', '[data-guidance]'], ['draft', '[data-draft]'], ['member', '[data-member]'], ['mode', '[data-mode]'], ['scope', '[data-scope]'], ['apiSource', '[data-api-source]'], ['contextLimit', '[data-context-limit]']]) {
      const input = $(selector);
      if (input) session[key] = input.value;
    }
  }
  function btn(action, label, extra = '') { return `<button type="button" data-action="${action}" ${extra}>${label}</button>`; }
  function syncLayout() {
    if (root.hidden) return;
    const sidebar = $('[data-sidebar]');
    const focusWasInSidebar = sidebar.contains(document.activeElement);
    const wide = root.clientWidth >= 660;
    root.toggleAttribute('data-wide', wide);
    root.toggleAttribute('data-compact', root.clientHeight < 380);
    const toggles = root.querySelectorAll('[data-action="toggle-sidebar"]');
    const expanded = !root.hasAttribute('data-sidebar-collapsed');
    const label = expanded ? '收起讨论记录' : '展开讨论记录';
    if (!expanded && focusWasInSidebar) toggles[0].focus();
    for (const toggle of toggles) {
      toggle.setAttribute('aria-expanded', String(expanded));
      toggle.setAttribute('aria-label', label);
      toggle.title = label;
    }
  }
  function create() {
    root = document.createElement('div');
    root.id = 'model-communication-panel';
    root.className = 'mc-overlay';
    root.hidden = true;
    const sidebarToggle = 'aria-controls="mc-discussions" aria-expanded="true" aria-label="收起讨论记录"';
    root.innerHTML = `<section class="mc-panel" role="dialog" aria-modal="true" aria-labelledby="mc-title">
      <header class="mc-header">
        <div class="mc-heading"><h2 id="mc-title">生成调整</h2><span class="mc-badge" data-discussion-number aria-hidden="true"></span></div>
        ${btn('close', '关闭', 'aria-label="关闭生成调整，保留草稿"')}
        ${btn('toggle-sidebar', icon('sidebar'), sidebarToggle)}
        <div class="mc-status" data-status role="status" aria-live="polite"></div>
      </header>
      <aside class="mc-sidebar" id="mc-discussions" data-sidebar aria-label="讨论记录">
        <div class="mc-sidebar-heading"><h3>讨论文件夹</h3>${btn('new-folder', icon('plus'), 'aria-label="新建文件夹" title="新建文件夹"')}</div>
        <div class="mc-folder-list" data-folders></div>
        <div class="mc-sidebar-footer">
          ${btn('restore-discussions', '恢复旧讨论', 'hidden')}
          <div data-folder-control></div>
          ${btn('new', `${icon('plus')}新讨论`, 'class="mc-new-discussion"')}
        </div>
      </aside>
      <div class="mc-main">
        ${btn('toggle-sidebar', icon('chevron'), `class="mc-sidebar-handle" ${sidebarToggle}`)}
        <div class="mc-tabs" role="tablist" aria-label="生成调整">${btn('tab-intent', '生成意向', 'role="tab" aria-controls="mc-tab-content"')}${btn('tab-talk', '和模型聊聊', 'role="tab" aria-controls="mc-tab-content"')}${btn('tab-preferences', '生成偏好', 'role="tab" aria-controls="mc-tab-content"')}</div>
        <div class="mc-content">
          <div class="mc-body" id="mc-tab-content" role="tabpanel" data-body></div>
          <footer class="mc-footer">
            <div class="mc-record-tools">${btn('export', '导出此讨论')}${btn('delete-discussion', '删除此讨论', 'class="mc-danger"')}</div>
            <div class="mc-apply-tools">${btn('undo', '撤销采用', 'hidden')}${btn('clear-guidance', '清空要求')}${btn('apply', '应用要求', 'class="mc-primary"')}</div>
          </footer>
        </div>
      </div>
    </section>
    <section class="mc-target-picker" role="dialog" aria-modal="true" aria-labelledby="mc-target-title" hidden>
      <header class="mc-target-picker-header"><h3 id="mc-target-title" tabindex="-1">选择讨论目标</h3>${btn('target-cancel', '取消')}</header>
      <div class="mc-target-filters" data-target-filters>
        <input type="search" data-target-search aria-label="搜索对话内容" placeholder="搜索你或角色说过的话" autocomplete="off">
        <div class="mc-target-periods" role="group" aria-label="按日期筛选">
          ${[['all', '全部'], ['today', '今天'], ['week', '最近 7 天'], ['custom', '自定义']].map(([id, label]) => btn('target-period', label, `data-period="${id}" aria-pressed="false"`)).join('')}
        </div>
        <div class="mc-target-dates" data-target-dates hidden>
          <label class="mc-label">开始日期<input type="date" data-target-from></label>
          <label class="mc-label">结束日期<input type="date" data-target-to></label>
        </div>
      </div>
      <div class="mc-target-results" data-target-results aria-label="对话轮次"></div>
      <footer class="mc-target-footer">
        ${btn('target-selected', '已选 0 轮', 'aria-pressed="false"')}
        ${btn('target-latest', '只选最新一轮')}
        ${btn('target-confirm', '确认选择', 'class="mc-primary"')}
        <p class="mc-muted" data-target-note role="status" hidden></p>
      </footer>
    </section>`;
    (document.getElementById('phone-screen') || document.body).appendChild(root);
    if (typeof ResizeObserver === 'function') new ResizeObserver(syncLayout).observe(root);
    else window.addEventListener('resize', syncLayout);
    root.addEventListener('input', event => {
      if (event.target.closest('.mc-target-picker')) {
        if (targetPicker && event.target.matches('[data-target-search], [data-target-from], [data-target-to]') && !event.isComposing) renderTargetResults();
        return;
      }
      if (controller || switching || session !== renderedSession || event.target.matches('[data-move-folder]')) return;
      capture();
      if (event.target.matches('[data-guidance]')) session.requirementsRevision = session.messages.length;
      scheduleDraftSave();
    });
    root.addEventListener('compositionend', event => {
      if (targetPicker && event.target.matches('[data-target-search]')) renderTargetResults();
    });
    root.addEventListener('change', event => {
      if (event.target.closest('.mc-target-picker')) {
        if (targetPicker && event.target.matches('[data-target-round]')) toggleTargetRound(event.target);
        return;
      }
      if (controller || switching || session !== renderedSession) return;
      if (event.target.matches('[data-move-folder]')) {
        action('move', { id: event.target.value }).catch(error => status(error.message));
      } else { capture(); scheduleDraftSave(); }
    });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden' && draftDirty) flushDraft().catch(() => {});
    });
    root.addEventListener('toggle', event => {
      const folder = event.target;
      if (!folder.matches('[data-folder]') || !folder.isConnected) return;
      if (folder.open) expandedFolders.add(folder.dataset.folder);
      else expandedFolders.delete(folder.dataset.folder);
    }, true);
    root.addEventListener('click', event => {
      const button = event.target.closest('[data-action]');
      if (!button) return;
      action(button.dataset.action, button.dataset).catch(error => status(error.message));
    });
    root.addEventListener('keydown', event => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        if (targetPicker) closeTargetPicker();
        else close();
      }
      if (event.key === 'Tab') {
        const dialog = $(targetPicker ? '.mc-target-picker' : '.mc-panel');
        const items = [...dialog.querySelectorAll(':is(button, textarea, input, select, summary):not(:disabled)')]
          .filter(el => el.getClientRects().length);
        const first = items[0], last = items.at(-1);
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
      }
    });
  }
  async function open(id = state.activeChatId, tab = 'intent', timestamp) {
    if (!state.chats[id]) return;
    if (!root) create();
    if (controller || switching) { root.hidden = false; syncLayout(); if (id !== chatId) status('当前操作还在进行，请稍候。'); return; }
    const revision = ++openRevision;
    if (record) await flushDraft();
    if (targetPicker) closeTargetPicker(false);
    previousFocus = document.activeElement;
    const loaded = await G().loadDiscussion(id);
    const existing = timestamp == null && await G().loadSession(id, loaded.currentId || loaded.sessions.at(-1)?.id);
    if (revision !== openRevision) return;
    chatId = id;
    record = loaded;
    session = existing || G().newSession(chat(), timestamp);
    session.tab = tab;
    editPreferenceId = null;
    transcriptPage = 0;
    expandedFolders.clear();
    expandedFolders.add(defaultFolder.id);
    expandedFolders.add(folderOf(session).id);
    root.hidden = false;
    status(record.legacyPending ? '旧讨论读取中断。你可以继续新讨论，或手动恢复旧讨论。' : '');
    syncLayout();
    await persist({ select: true, add: !existing }); await render(true);
    $('[data-action="close"]').focus();
  }
  function close() {
    if (targetPicker) closeTargetPicker(false);
    flushDraft().catch(() => {}); root.hidden = true;
    previousFocus?.focus?.();
  }
  async function switchDiscussion(discussion, options = {}) {
    const previous = session;
    session = discussion;
    try { await persist({ ...options, select: true }); }
    catch (error) { session = previous; throw error; }
    editPreferenceId = null;
    transcriptPage = 0;
    expandedFolders.add(folderOf(session).id);
    await render(true);
  }
  function dateKey(date) {
    const part = value => String(value).padStart(2, '0');
    return `${date.getFullYear()}-${part(date.getMonth() + 1)}-${part(date.getDate())}`;
  }
  function asDate(value) {
    if (value == null || value === '') return null;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  function targetMessages(current, history, round) {
    return G().roundMessages(history, round).map(message => ({
      name: message.senderName || (message.role === 'user' ? '我' : current.name),
      text: G().textOf(message)
    }));
  }
  function targetSummary(current, target) {
    const rounds = G().targetRounds(target);
    const round = rounds.at(-1);
    if (!round) return { count: 0, text: '选择要讨论的聊天轮次' };
    const summary = round.messages.slice(0, 2)
      .map(message => message.content.slice(0, 160).replace(/\s+/g, ' ').trim()).filter(Boolean).join(' / ');
    const date = asDate(round.timestamp);
    return { count: rounds.length, text: [summary, date && `${targetDay.format(date)} ${targetTime.format(date)}`].filter(Boolean).join(' · ') || '查看已选对话' };
  }
  function openTargetPicker(current) {
    const rounds = G().roundsFor(current.history).flatMap(round => {
      const messages = targetMessages(current, current.history, round);
      if (!messages.length) return [];
      const date = asDate(round.timestamp);
      return [{ ...round, messages, date, day: date ? dateKey(date) : '',
        lines: messages.map(({ name, text }) => `${name}：${text}`.replace(/\s+/g, ' ').trim()) }];
    });
    const saved = new Set(G().targetRounds(session.target).map(round => round.key));
    const selected = new Set(rounds.filter(round => saved.has(round.key)).map(round => round.key));
    targetPicker = { rounds, selected, expanded: new Set(), missing: saved.size - selected.size, period: 'all', selectedOnly: false, offset: targetPageSize };
    for (const selector of ['[data-target-search]', '[data-target-from]', '[data-target-to]']) $(selector).value = '';
    $('.mc-panel').inert = true;
    $('.mc-target-picker').hidden = false;
    renderTargetResults();
    $('#mc-target-title').focus({ preventScroll: true });
  }
  function closeTargetPicker(restoreFocus = true) {
    targetPicker = null;
    $('.mc-target-picker').hidden = true;
    $('[data-target-results]').replaceChildren();
    $('.mc-panel').inert = false;
    if (restoreFocus) $('[data-action="open-target"]')?.focus({ preventScroll: true });
  }
  function renderTargetFooter() {
    const { selected, selectedOnly, rounds, missing, error } = targetPicker;
    const toggle = $('[data-action="target-selected"]');
    toggle.textContent = `已选 ${selected.size} 轮`;
    toggle.setAttribute('aria-pressed', String(selectedOnly));
    toggle.setAttribute('aria-label', `${selectedOnly ? '返回全部轮次' : '查看已选'}，已选 ${selected.size} 轮`);
    $('[data-action="target-latest"]').disabled = !rounds.length;
    $('[data-action="target-confirm"]').disabled = !selected.size;
    const note = $('[data-target-note]');
    note.textContent = error || (missing ? `有 ${missing} 轮已不在当前聊天中。` : '');
    note.hidden = !note.textContent;
  }
  function highlightedSnippet(line, match) {
    if (!match) return esc(line.slice(0, 105)) + (line.length > 105 ? '…' : '');
    const from = Math.max(0, match.index - 28);
    const end = match.index + match[0].length;
    const to = Math.min(line.length, end + 52);
    return `${from ? '…' : ''}${esc(line.slice(from, match.index))}<mark>${esc(match[0])}</mark>${esc(line.slice(end, to))}${to < line.length ? '…' : ''}`;
  }
  function renderTargetResults(reset = true) {
    const { rounds, selected, selectedOnly, period, expanded } = targetPicker;
    if (reset) {
      targetPicker.offset = targetPageSize;
      expanded.clear();
    }
    $('[data-target-filters]').hidden = selectedOnly;
    $('[data-target-dates]').hidden = period !== 'custom';
    root.querySelectorAll('[data-target-filters] [data-period]').forEach(button => {
      button.setAttribute('aria-pressed', String(button.dataset.period === period));
    });
    const today = new Date();
    const weekStart = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 6);
    const from = { today: dateKey(today), week: dateKey(weekStart), custom: $('[data-target-from]').value }[period] || '';
    const to = { today: dateKey(today), week: dateKey(today), custom: $('[data-target-to]').value }[period] || '';
    const invalidRange = !selectedOnly && from && to && from > to;
    const word = selectedOnly ? '' : $('[data-target-search]').value.trim();
    const pattern = word ? new RegExp(word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu') : null;
    const results = invalidRange ? [] : rounds.flatMap((round, index) => {
      if (selectedOnly ? !selected.has(round.key) : (from && (!round.day || round.day < from)) || (to && (!round.day || round.day > to))) return [];
      if (!pattern) return [{ round, index, snippet: highlightedSnippet(round.lines.slice(0, 2).join(' / ')) }];
      for (const line of round.lines) {
        const match = pattern.exec(line);
        if (match) return [{ round, index, snippet: highlightedSnippet(line, match) }];
      }
      return [];
    }).sort((a, b) => (b.round.date?.getTime() ?? -Infinity) - (a.round.date?.getTime() ?? -Infinity) || b.index - a.index);
    const list = $('[data-target-results]');
    const scroll = reset ? 0 : list.scrollTop;
    let lastDay;
    list.innerHTML = results.slice(0, targetPicker.offset).map(({ round, index, snippet }) => {
      const heading = lastDay !== round.day ? `<h4>${round.date ? targetDay.format(round.date) : '日期未知'}</h4>` : '';
      lastDay = round.day;
      const open = expanded.has(index);
      return `${heading}<article class="mc-target-result">
        <label class="mc-target-choice"><input type="checkbox" data-target-round="${index}" ${selected.has(round.key) ? 'checked' : ''}>
          <span>${round.date ? `<time>${targetTime.format(round.date)}</time>` : ''}<span class="mc-target-snippet">${snippet}</span></span>
        </label>
        ${btn('target-preview', open ? '收起' : '预览', `data-index="${index}" aria-expanded="${open}" aria-controls="mc-target-preview-${index}"`)}
        <div class="mc-target-preview" id="mc-target-preview-${index}" ${open ? '' : 'hidden'}>${open ? targetPreview(index) : ''}</div>
      </article>`;
    }).join('') || `<p class="mc-target-empty">${invalidRange ? '开始日期须早于或等于结束日期。' : selectedOnly ? '还没有勾选对话轮次。' : rounds.length ? '没有匹配的对话轮次。' : '还没有可选的对话。'}</p>`;
    if (results.length > targetPicker.offset) list.insertAdjacentHTML('beforeend', btn('target-more', '显示更多', `data-index="${results[targetPicker.offset].index}"`));
    list.scrollTop = scroll;
    renderTargetFooter();
  }
  function targetPreview(index) {
    const { rounds } = targetPicker;
    const messages = round => round.messages.map(({ name, text }) => `<p class="mc-plain"><strong>${esc(name)}：</strong>${esc(text)}</p>`).join('');
    const nearby = [rounds[index - 1], rounds[index + 1]].map((round, position) => round ?
      `<details class="mc-target-nearby"><summary>${position ? '下一轮' : '上一轮'}</summary>${messages(round)}</details>` : '').join('');
    return messages(rounds[index]) + nearby;
  }
  function toggleTargetRound(input) {
    const { selected, rounds, selectedOnly } = targetPicker;
    const key = rounds[Number(input.dataset.targetRound)].key;
    if (input.checked) selected.add(key);
    else selected.delete(key);
    targetPicker.error = '';
    if (selectedOnly) {
      renderTargetResults(false);
      $('[data-action="target-selected"]').focus();
    } else renderTargetFooter();
  }
  async function targetAction(name, data, current) {
    if (name === 'open-target') { openTargetPicker(current); return; }
    if (!targetPicker) return;
    if (name === 'target-cancel') { closeTargetPicker(); return; }
    if (name === 'target-period') targetPicker.period = data.period;
    if (name === 'target-selected') targetPicker.selectedOnly = !targetPicker.selectedOnly;
    if (name === 'target-latest') {
      const latest = targetPicker.rounds.at(-1);
      if (!latest) return;
      targetPicker.selected = new Set([latest.key]);
      targetPicker.selectedOnly = true;
    }
    if (name === 'target-preview') {
      const index = Number(data.index);
      const open = !targetPicker.expanded.delete(index);
      if (open) targetPicker.expanded.add(index);
      const preview = $(`#mc-target-preview-${index}`);
      preview.innerHTML = open ? targetPreview(index) : '';
      preview.hidden = !open;
      const button = $(`[data-action="target-preview"][data-index="${index}"]`);
      button.setAttribute('aria-expanded', String(open));
      button.textContent = open ? '收起' : '预览';
      return;
    }
    if (name === 'target-more') {
      targetPicker.offset += targetPageSize;
      renderTargetResults(false);
      $(`[data-target-round="${Number(data.index)}"]`)?.focus();
      return;
    }
    if (name === 'target-confirm') {
      if (!targetPicker.selected.size) return;
      let target;
      try { target = G().targetForRounds(current, targetPicker.selected); }
      catch (error) { targetPicker.error = error.message; renderTargetFooter(); return; }
      const previous = G().targetRounds(session.target);
      const same = session.target?.signature === target.signature && previous.length === target.rounds.length &&
        previous.every((round, i) => round.key === target.rounds[i].key);
      closeTargetPicker();
      if (same) return;
      session.target = target;
      session.candidates = [];
      const saved = persist();
      await render();
      $('[data-action="open-target"]')?.focus({ preventScroll: true });
      await saved;
      status(`已选择 ${target.rounds.length} 轮对话。`);
      return;
    }
    renderTargetResults();
  }
  function renderDiscussions() {
    const list = $('[data-folders]');
    const scrollTop = list.scrollTop;
    const folders = [defaultFolder, ...record.folders];
    const discussionsByFolder = new Map(folders.map(folder => [folder.id, []]));
    record.sessions.forEach((discussion, index) => {
      discussionsByFolder.get(folderOf(discussion).id).push({ discussion, number: index + 1 });
    });
    list.innerHTML = folders.map(folder => {
      const discussions = discussionsByFolder.get(folder.id);
      const items = discussions.map(({ discussion, number }) => {
        const date = new Date(discussion.createdAt).toLocaleString('zh-CN');
        return btn('select-discussion', `<span class="mc-record-title">${number} · ${esc(discussion.title)}</span><span class="mc-record-date">${esc(date)}</span>`,
          `class="mc-record" data-id="${esc(discussion.id)}" aria-current="${discussion.id === session.id}"`);
      }).join('');
      return `<details class="mc-folder" data-folder="${esc(folder.id)}" ${expandedFolders.has(folder.id) ? 'open' : ''}>
        <summary>${icon('folder')}<span class="mc-folder-name">${esc(folder.name)}</span><span class="mc-folder-count">${discussions.length}</span></summary>
        <div class="mc-folder-records">${items || btn('new', '在此新建讨论', `class="mc-folder-empty" data-folder-id="${esc(folder.id)}"`)}</div>
      </details>`;
    }).join('');
    list.scrollTop = scrollTop;
    $('[data-folder-control]').innerHTML = record.folders.length ? `<label class="mc-label">移动当前讨论至
      <select data-move-folder>${folders.map(folder => `<option value="${esc(folder.id)}" ${folder.id === folderOf(session).id ? 'selected' : ''}>${esc(folder.name)}</option>`).join('')}</select></label>` : '';
    $('[data-discussion-number]').textContent = record.sessions.findIndex(item => item.id === session.id) + 1;
    $('[data-action="restore-discussions"]').hidden = !record.legacyPending;
  }
  function requirements() {
    const stale = session.requirementsRevision != null && session.requirementsRevision < session.messages.length;
    return `<label class="mc-label">调整要求（可编辑）<textarea data-guidance rows="4" placeholder="例如：更温柔一点、可爱一点，不要替我说话……">${esc(session.guidance)}</textarea></label>
      ${stale ? '<p class="mc-muted">讨论有新内容；现有要求保留，可以重新整理。</p>' : ''}
      <div class="mc-fields"><label class="mc-label">生效范围<select data-scope><option value="once">仅这次重生成</option><option value="next">下一次主动回复</option><option value="chat">此聊天持续生效</option><option value="global">全局持续生效</option></select></label>
      <label class="mc-label">调整方式<select data-mode><option value="expression" ${session.mode === 'expression' ? 'selected' : ''}>保留原意，调整表达</option><option value="rewrite" ${session.mode === 'rewrite' ? 'selected' : ''}>保留情境，重新发挥</option></select></label></div>
      <p class="mc-muted">仅这次会先生成候选，采用前原回复保留。持续偏好需主动保存；请求失败不会消耗下一次要求。</p>`;
  }
  async function render(resetScroll = false) {
    const revision = ++renderRevision;
    const current = chat();
    if (!current || !session) return;
    $('[id="mc-title"]').textContent = `生成调整 · ${current.name}`;
    const target = session.target;
    const { count, text } = targetSummary(current, target);
    let body = `${btn('open-target', `<span class="mc-target-entry-text"><span class="mc-target-heading"><strong>讨论目标</strong>${count ? `<span>已选 ${count} 轮</span>` : ''}</span><span class="mc-target-summary">${esc(text)}</span></span>${icon('next')}`, 'class="mc-target-entry" aria-haspopup="dialog"')}
      ${target && !target.canGenerate ? '<p class="mc-muted">所选轮次可用于讨论。需选中最后一轮已有回复，才能重生成。</p>' : ''}
      ${target?.canGenerate && count > 1 ? '<p class="mc-muted">重生成只调整最后一轮，其余所选轮次提供参考。</p>' : ''}
      ${current.isGroup ? `<label class="mc-label">作用成员<select data-member><option value="">整轮群聊</option>${(current.members || []).map(m => { const name = m.originalName || m.groupNickname; return `<option value="${esc(name)}" ${session.member === name ? 'selected' : ''}>${esc(m.groupNickname || name)}</option>`; }).join('')}</select></label>` : ''}`;
    if (session.tab === 'intent') {
      body += `<p class="mc-muted">原“重新生成”按钮仍可直接使用。这里可以附加本次意向。</p><div class="mc-chips">${['更温柔', '更可爱', '自然一点', '简短一点', '详细一点', '少些动作描写', '不替我说话'].map(t => btn('tag', esc(t), `data-value="${esc(t)}"`)).join('')}</div>${requirements()}`;
    } else if (session.tab === 'talk') {
      let model = '未配置'; try { model = G().resolveApi(current, session.apiSource).model; } catch (_) {}
      const transcriptEnd = Math.max(0, session.messages.length - transcriptPage * transcriptPageSize);
      const transcriptStart = Math.max(0, transcriptEnd - transcriptPageSize);
      body += `<p class="mc-muted">可以直接吐槽模型。此处对话不进入角色聊天、记忆或关系；你决定是否应用调整。</p>
        <details class="mc-reference"><summary>沟通设置 · ${esc(model)}</summary><div class="mc-row"><label class="mc-label">API 配置<select data-api-source><option value="chat" ${session.apiSource === 'chat' ? 'selected' : ''}>沿用此聊天</option><option value="global" ${session.apiSource === 'global' ? 'selected' : ''}>全局配置</option></select></label><label class="mc-label">参考消息数<input type="number" data-context-limit min="1" max="100" value="${esc(session.contextLimit)}"></label></div>
        <p class="mc-muted">参考内容包括所选轮次、截至最后一个目标的近期可见消息、人设、最近 24 条沟通和讨论摘要。参考内容过长时会缩短。发送、整理要求及整理摘要时会调用所配置的模型服务。</p>${session.summary ? `<div class="mc-plain">讨论摘要：${esc(session.summary)}</div>` : ''}</details>
        <div class="mc-transcript" aria-label="与模型的独立讨论">${transcriptStart ? btn('earlier-messages', '显示较早消息') : ''}${session.messages.slice(transcriptStart, transcriptEnd).map((message, i) => renderDiscussionMessage(message, transcriptStart + i)).join('') || '<p class="mc-muted">告诉模型哪里写得让你不舒服，也可以先吐槽。聊完后可以只关闭，不应用任何调整。</p>'}${transcriptPage ? btn('later-messages', '显示较新消息') : ''}</div>
        <label class="mc-label">对模型说<textarea data-draft rows="3" placeholder="比如：你怎么又把他写得这么凶，他明明很温柔……">${esc(session.draft)}</textarea></label>
        <div class="mc-actions">${btn('send', '发送给模型', 'class="mc-primary"')}${btn('retry', '重试上次')}${btn('stop', '停止')}${btn('summarize', '整理调整要求')}${btn('summary', '整理讨论摘要')}</div>${requirements()}`;
    } else {
      const rows = await G().preferences(chatId);
      const labels = { global: '全局', chat: '此聊天', next: '下一次主动回复' };
      body += `<p class="mc-muted">仅这里启用的偏好影响后续生成。原始模型沟通不进入角色记录。</p>${rows.map(p => `<div class="mc-preference"><div class="mc-muted">${labels[p.scope]} · ${p.enabled === false ? '已关闭' : '生效中'}${p.member ? ` · ${esc(p.member)}` : ''}</div><div class="mc-plain">${esc(p.text)}</div><div class="mc-actions">${btn('edit-pref', '编辑', `data-id="${esc(p.id)}"`)}${btn('toggle-pref', p.enabled === false ? '启用' : '关闭', `data-id="${esc(p.id)}"`)}${btn('delete-pref', '删除', `data-id="${esc(p.id)}"`)}</div></div>`).join('') || '<p class="mc-empty-preferences">尚未保存生成偏好</p>'}${requirements()}`;
    }
    if (session.candidates.length) {
      body += `<div class="mc-candidates"><p class="mc-label">候选回复 · 原回复尚未修改</p><p class="mc-muted">已发生的转账、动态等行动会保留，不撤销或重复执行。</p>${session.candidates.map((c, i) => {
        const preview = parseAiResponse(c.content).filter(a => a.type !== 'thought_chain_block').map(a => `${a.name ? a.name + '：' : ''}${G().textOf(a)}`).join('\n\n');
        return `<details class="mc-reference" ${i === session.candidates.length - 1 ? 'open' : ''}><summary>候选 ${i + 1}</summary><div class="mc-plain">${esc(preview)}</div><details><summary>使用的要求</summary><div class="mc-plain">${esc(c.guidance || '沿用当前设定')}</div></details><div class="mc-actions">${btn('adopt', '采用此回复', `class="mc-primary" data-id="${esc(c.id)}"`)}${btn('feedback', '和模型讨论此候选', `data-id="${esc(c.id)}"`)}${btn('discard', '放弃', `data-id="${esc(c.id)}"`)}</div></details>`;
      }).join('')}</div>`;
    }
    if (revision !== renderRevision || current.id !== chatId) return;
    root.querySelectorAll('.mc-tabs button').forEach(button => {
      const selected = button.dataset.action === `tab-${session.tab}`;
      button.id = `mc-${button.dataset.action}`;
      button.setAttribute('aria-selected', String(selected));
      button.classList.toggle('active', selected);
    });
    const content = $('.mc-content');
    const bodyElement = $('[data-body]');
    const scrollTop = bodyElement.scrollTop;
    const compactScrollTop = content.scrollTop;
    bodyElement.setAttribute('aria-labelledby', `mc-tab-${session.tab}`);
    bodyElement.innerHTML = body;
    bodyElement.scrollTop = resetScroll ? 0 : scrollTop;
    content.scrollTop = resetScroll ? 0 : compactScrollTop;
    $('[data-scope]').value = session.scope || 'once';
    $('[data-action="undo"]').hidden = !session.undo;
    renderDiscussions();
    renderedSession = session;
    setBusy(!!controller);
  }
  function renderDiscussionMessage(message, index) {
    const isUser = message.role === 'user', data = `data-index="${index}"`;
    const preview = message.content.length > 16000 ? `${message.content.slice(0, 16000)}…` : message.content;
    return `<div class="mc-message ${isUser ? 'mc-user' : ''}"><span class="mc-speaker">${isUser ? '我 → 模型' : '模型'}</span><div class="mc-plain">${esc(preview)}</div><div class="mc-actions">${btn('copy', preview === message.content ? '复制' : '复制全文', data)}${isUser ? btn('edit-send', '编辑重发', data) : btn('use-answer', '作为调整草稿', data)}</div></div>`;
  }
  function setBusy(value) {
    root.querySelectorAll('button').forEach(b => { b.disabled = value && !['close', 'stop', 'toggle-sidebar'].includes(b.dataset.action); });
    root.querySelectorAll('select, textarea, input').forEach(el => { el.disabled = value; });
    const stop = $('[data-action="stop"]'); if (stop) stop.disabled = !value;
    window.ChoicePicker?.enhance(root);
  }
  async function run(label, operation, canStop = true) {
    if (controller) throw new Error('正在请求中，请等待或停止。');
    controller = new AbortController(); setBusy(true); status(label);
    if (!canStop && $('[data-action="stop"]')) $('[data-action="stop"]').disabled = true;
    try { await operation(controller.signal); await persist(); await render(); status('已完成，角色记录未自动修改。'); return true; }
    catch (error) { await flushDraft(); status(error.name === 'AbortError' ? '已停止，可以重试上次消息。' : error.message); return false; }
    finally { controller = null; setBusy(false); }
  }
  async function action(name, data) {
    if (name === 'close') { close(); return; }
    if (name === 'stop') { controller?.abort(); return; }
    if (name === 'toggle-sidebar') {
      root.toggleAttribute('data-sidebar-collapsed');
      syncLayout();
      return;
    }
    if (controller || switching || session !== renderedSession) return;
    const current = chat();
    if (!current) throw new Error('此聊天已删除。');
    if (targetPicker || name === 'open-target') { await targetAction(name, data, current); return; }
    capture();
    if (name.startsWith('tab-')) { session.tab = name.slice(4); await persist(); await render(true); return; }
    if (name === 'select-discussion') {
      switching = true;
      try {
        await flushDraft();
        const discussion = await G().loadSession(chatId, data.id);
        if (!discussion) return;
        await switchDiscussion(discussion);
      } finally { switching = false; }
      $('[data-action="select-discussion"][aria-current="true"]')?.focus({ preventScroll: true });
      status('');
      return;
    }
    if (name === 'new') {
      switching = true;
      try {
        await flushDraft();
        const discussion = G().newSession(current);
        const folderId = data.folderId ?? folderOf(session).id;
        if (folderId) discussion.folderId = folderId;
        await switchDiscussion(discussion, { add: true });
      } finally { switching = false; }
      status('已新建讨论。');
      return;
    }
    if (name === 'restore-discussions') {
      if (!await showCustomConfirm('恢复旧讨论', '将再次尝试读取上次中断的旧讨论。恢复后可在讨论列表中打开。')) return;
      if (current.id !== chatId || root.hidden || controller || switching) return;
      switching = true;
      try {
        await flushDraft();
        record = await G().loadDiscussion(chatId, true);
        await render();
        status(record.legacyPending ? '仍无法读取旧讨论。你可以继续当前讨论。' : '已恢复旧讨论。');
      } finally { switching = false; }
      return;
    }
    if (name === 'new-folder') {
      const discussionRecord = record;
      const folderName = (await showCustomPrompt('新建讨论文件夹', '请输入文件夹名称。'))?.trim();
      if (record !== discussionRecord || root.hidden) return;
      $('[data-action="new-folder"]').focus();
      if (!folderName) return;
      if ([defaultFolder, ...record.folders].some(folder => folder.name === folderName)) {
        throw new Error('已有同名讨论文件夹。');
      }
      const id = G().uid();
      expandedFolders.add(id);
      await persist({ folder: { id, name: folderName } }); await render();
      const folder = [...root.querySelectorAll('[data-folder]')].find(group => group.dataset.folder === id);
      folder?.scrollIntoView({ block: 'nearest' });
      folder?.querySelector('summary').focus({ preventScroll: true });
      status('已新建文件夹。');
      return;
    }
    if (name === 'move') {
      const folder = data.id ? record.folders.find(item => item.id === data.id) : defaultFolder;
      if (!folder || folder === folderOf(session)) return;
      session.folderId = folder.id;
      expandedFolders.add(folder.id);
      await persist(); await render();
      const control = $('[data-folder-control]');
      (control.querySelector('.choice-picker-trigger') || control.querySelector('select'))?.focus();
      status(`已移至「${folder.name}」。`);
      return;
    }
    if (name === 'tag') {
      if (data.value === '简短一点') session.guidance = session.guidance.replace(/详细一点[、，]?/g, '');
      if (data.value === '详细一点') session.guidance = session.guidance.replace(/简短一点[、，]?/g, '');
      if (!session.guidance.includes(data.value)) session.guidance = [session.guidance, data.value].filter(Boolean).join('，');
    }
    if (name === 'clear-guidance') { session.guidance = ''; editPreferenceId = null; }
    if (name === 'earlier-messages' || name === 'later-messages') {
      transcriptPage += name === 'earlier-messages' ? 1 : -1;
      await render(true);
      return;
    }
    if (name === 'send' || name === 'retry') {
      const message = session.draft.trim();
      if (name === 'retry') { const last = session.messages.at(-1); if (last?.role !== 'user') throw new Error('上一条已有模型回应。可以编辑重发，或发送新的反馈。'); }
      else {
        if (!message) throw new Error('请先输入想对模型说的话。');
        if (message.length > 32000) throw new Error('这条消息太长，请分段发送。');
      }
      await run('正在和模型沟通…', async signal => {
        transcriptPage = 0;
        if (name === 'send') {
          const previousDraft = session.draft;
          session.messages.push({ role: 'user', content: message, timestamp: Date.now() });
          session.draft = '';
          try { await persist(); }
          catch (error) {
            session.messages.pop();
            session.draft = previousDraft;
            throw error;
          }
          await render();
        }
        const answer = await G().talk(current, session, null, signal);
        session.messages.push({ role: 'assistant', content: answer, timestamp: Date.now() });
      });
      return;
    }
    if (name === 'summarize' || name === 'summary') {
      if (!session.messages.length) throw new Error('请先和模型沟通，或直接填写调整要求。');
      if (name === 'summarize' && session.guidance.trim() && !await showCustomConfirm('重新整理', '将替换当前调整草稿，是否继续？')) return;
      await run(name === 'summary' ? '正在整理讨论摘要…' : '正在整理可编辑的调整要求…', async signal => {
        const instruction = name === 'summary' ? '仅整理这次幕后讨论的简短摘要，保留用户偏好、问题和未决事项，不当作剧情事实。' : '根据讨论只输出可直接使用的生成调整要求，明确保留、改变和避免的内容，不包含原始辱骂、道歉或模型对话，不凭空增加要求。';
        const result = await G().talk(current, session, instruction, signal);
        if (name === 'summary') session.summary = result;
        else { session.guidance = result; session.requirementsRevision = session.messages.length; }
      }); return;
    }
    if (name === 'apply') {
      const scope = $('[data-scope]').value;
      if (scope === 'once') {
        if (!session.target) throw new Error('还没有可重生成的角色回复，可以选择用于下一次回复。');
        const generated = await run('正在生成候选，原回复保留…', async signal => {
          const result = await G().candidate(current, session, signal);
          session.candidates.push(result);
        });
        if (generated) $('.mc-candidates > details:last-child')?.scrollIntoView({ block: 'nearest' });
        return;
      }
      if (scope === 'global' && !await showCustomConfirm('全局生成偏好', '此要求会影响所有聊天。是否保存？')) return;
      const row = await G().savePreference(chatId, session.guidance, scope, session.member, editPreferenceId);
      editPreferenceId = null;
      await persist(); await render(); status(row.scope === 'next' ? '已保存：下一次主动回复使用，失败后保留。' : '生成偏好已保存，可以在“生成偏好”中关闭或编辑。'); return;
    }
    if (name === 'adopt') {
      const item = session.candidates.find(c => c.id === data.id);
      if (!item) throw new Error('此候选已不存在。');
      const adopted = await run('正在采用候选…', async () => { await G().adopt(current, session, item); }, false);
      if (adopted) status('已采用。可以撤销；已有行动保持原状。'); return;
    }
    if (name === 'undo') { await G().undo(current, session); await persist(); await render(); status('已恢复采用前的回复。'); return; }
    if (name === 'feedback') {
      const item = session.candidates.find(c => c.id === data.id);
      session.draft = `讨论这个候选回复：\n${parseAiResponse(item.content).filter(m => m.type !== 'thought_chain_block').map(G().textOf).join('\n')}\n\n我的反馈：`;
      session.tab = 'talk';
    }
    if (name === 'discard') session.candidates = session.candidates.filter(c => c.id !== data.id);
    if (name === 'copy') { await copyTextToClipboard(session.messages[Number(data.index)].content); status('已复制。'); return; }
    if (name === 'edit-send') { session.draft = session.messages[Number(data.index)].content; }
    if (name === 'use-answer') { session.guidance = session.messages[Number(data.index)].content; session.requirementsRevision = session.messages.length; }
    if (name === 'edit-pref') {
      const row = await db.generationPreferences.get(data.id);
      session.guidance = row.text; session.member = row.member || ''; session.scope = row.scope; editPreferenceId = row.id;
    }
    if (name === 'toggle-pref') { const row = await db.generationPreferences.get(data.id); row.enabled = row.enabled === false; row.updatedAt = Date.now(); await db.generationPreferences.put(row); }
    if (name === 'delete-pref') { if (!await showCustomConfirm('删除生成偏好', '删除后不再应用这条要求。')) return; await db.generationPreferences.delete(data.id); }
    if (name === 'export') {
      const blob = new Blob([JSON.stringify({ chatName: current.name, discussion: session }, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob), link = document.createElement('a'); link.href = url; link.download = '模型沟通记录.json'; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000); status('已导出此讨论。'); return;
    }
    if (name === 'delete-discussion') {
      const deletedId = session.id;
      const confirmed = await showCustomConfirm('删除此讨论', '此讨论、草稿及候选会删除，角色聊天和已保存偏好保留。');
      if (!confirmed || current.id !== chatId || session.id !== deletedId || switching || controller) return;
      switching = true;
      try {
        const last = record.sessions.filter(item => item.id !== deletedId).at(-1);
        const discussion = await G().loadSession(chatId, last?.id);
        await switchDiscussion(discussion || G().newSession(current), { deletedId, add: !discussion });
      } finally { switching = false; }
      status('已删除讨论。');
      return;
    }
    await persist(); await render(name === 'feedback');
    if (name === 'edit-send' || name === 'feedback') $('[data-draft]').focus();
    if (name === 'edit-pref' || name === 'use-answer') $('[data-guidance]').focus();
    status('已保存。');
  }
  function init() {
    for (const type of ['voice', 'video']) document.getElementById(`${type}-model-communication-btn`)?.addEventListener('click', () => {
      const call = type === 'voice' ? voiceCallState : videoCallState;
      open(call.activeChatId, 'talk').then(() => status('通话中的要求可保存为下一次主动回复或持续偏好；沟通内容不会播报。')).catch(e => showCustomAlert('模型沟通', esc(e.message)));
    });
    document.getElementById('generation-adjustments-btn')?.addEventListener('click', () => open().catch(e => showCustomAlert('生成调整', esc(e.message))));
    document.getElementById('model-communication-btn')?.addEventListener('click', () => open(state.activeChatId, 'talk').catch(e => showCustomAlert('模型沟通', esc(e.message))));
    document.getElementById('generation-preferences-btn')?.addEventListener('click', () => open(state.activeChatId, 'preferences').catch(e => showCustomAlert('生成偏好', esc(e.message))));
    document.getElementById('discuss-message-btn')?.addEventListener('click', () => {
      const timestamp = activeMessageTimestamp;
      document.getElementById('message-actions-modal').classList.remove('visible');
      open(state.activeChatId, 'talk', timestamp).catch(e => showCustomAlert('模型沟通', esc(e.message)));
    });
  }
  window.ModelCommunication = { open };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
