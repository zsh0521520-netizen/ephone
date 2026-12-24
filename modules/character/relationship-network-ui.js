(() => {
  'use strict';

  const N = window.CharacterNetwork;
  const quickRelations = ['朋友', '家人', '同事', '同学', '前任', '宿敌', '只听说过', '互不认识'];
  let chatDraft;
  let memberDraft;
  let page;
  let groupEditor;
  let categories = [];
  let fieldId = 0;

  const byId = id => document.getElementById(id);
  const dialog = () => byId('character-network-dialog');
  const body = () => byId('character-network-body');
  const footer = () => byId('character-network-footer');
  const draft = () => page?.member ? memberDraft : chatDraft;
  const observer = () => draft()?.member || draft()?.chat;
  const observerName = () => observer()?.groupNickname || N.name(observer());

  function element(tag, value, className) {
    const node = document.createElement(tag);
    if (value) node.textContent = value;
    if (className) node.className = className;
    return node;
  }

  function button(title, action, style = '') {
    const node = element('button', title, ['cn-button', style].filter(Boolean).join(' '));
    node.type = 'button';
    node.addEventListener('click', action);
    return node;
  }

  function note(text) {
    return element('p', text, 'cn-note');
  }

  function toolbar(...actions) {
    const node = element('div', '', 'cn-toolbar');
    node.append(...actions);
    return node;
  }

  function bottomBar(...actions) {
    const node = toolbar(...actions);
    node.classList.add('cn-bottom-actions');
    return node;
  }

  function check(title, checked, action, style = '') {
    const node = element('label', '', ['cn-check', style].filter(Boolean).join(' '));
    const box = element('input');
    box.type = 'checkbox';
    box.checked = checked;
    if (style === 'cn-switch') box.setAttribute('role', 'switch');
    box.addEventListener('change', () => action(box.checked));
    node.append(box, element('span', title));
    return node;
  }

  function input(label, value, limit, update, { multiline = false, placeholder = '', required = false } = {}) {
    const node = element('div', '', 'cn-field');
    const header = element('div', '', 'cn-field-header');
    const caption = element('label', label, 'cn-field-label');
    const control = element(multiline ? 'textarea' : 'input', '', 'cn-control');
    control.id = `character-network-field-${++fieldId}`;
    caption.htmlFor = control.id;
    if (required) caption.append(' ', element('small', '必填', 'cn-field-hint'));
    control.required = required;
    if (multiline) control.rows = 2;
    control.maxLength = limit;
    control.value = value || '';
    control.placeholder = placeholder;
    control.addEventListener('input', () => update(control.value));
    const expand = button('放大编辑', () => editField(label, control), 'cn-expand');
    expand.setAttribute('aria-label', `放大编辑：${label}`);
    expand.setAttribute('aria-haspopup', 'dialog');
    expand.setAttribute('aria-controls', 'character-network-editor');
    header.append(caption, expand);
    node.append(header, control);
    return node;
  }

  function editField(label, control) {
    const editor = byId('character-network-editor');
    const singleLine = control.tagName === 'INPUT';
    const large = element('textarea', '', 'cn-control');
    const count = element('span', '', 'cn-editor-count');
    large.rows = singleLine ? 4 : 9;
    large.maxLength = control.maxLength;
    large.placeholder = control.placeholder;
    large.value = control.value;
    large.autofocus = true;
    large.setAttribute('aria-labelledby', 'character-network-editor-title');
    const updateCount = () => { count.textContent = `${large.value.length} / ${large.maxLength}`; };
    large.addEventListener('input', updateCount);
    updateCount();

    byId('character-network-editor-title').textContent = label;
    byId('character-network-editor-body').replaceChildren(large, count);
    byId('character-network-editor-footer').replaceChildren(bottomBar(
      button('取消', () => editor.close()),
      button('完成', () => {
        const value = singleLine ? large.value.replace(/\n/g, ' ') : large.value;
        if (control.value !== value) {
          control.value = value;
          control.dispatchEvent(new Event('input', { bubbles: true }));
        }
        editor.close();
      }, 'cn-primary')
    ));
    editor.showModal();
    large.setSelectionRange(large.value.length, large.value.length);
  }

  function show(title, ...content) {
    const heading = byId('character-network-title');
    const actions = content.at(-1)?.classList.contains('cn-bottom-actions') ? content.pop() : null;
    heading.textContent = title;
    body().replaceChildren(...content);
    footer().replaceChildren(...(actions ? [actions] : []));
    footer().hidden = !actions;
    body().scrollTop = 0;
    if (!dialog().open) dialog().showModal();
    heading.focus({ preventScroll: true });
  }

  function refreshSummary() {
    const main = byId('chat-character-network-summary');
    if (main && chatDraft) {
      if (chatDraft.chat.isGroup) main.textContent = '按群成员配置，也可为本群单独设置。';
      else {
        const labels = chatDraft.rows.map(row => `${N.profile(row.targetId) ? N.label(N.profile(row.targetId)) : row.targetName || '待绑定'} · ${row.relation}${row.enabled === false ? '（暂停）' : ''}`);
        main.textContent = labels.length ? `${labels.length} 位 · ${labels.slice(0, 2).join('、')}` : '添加角色，设置对方眼中的关系';
      }
    }
    const member = byId('member-character-network-summary');
    if (member && memberDraft) {
      const items = N.replaceMemberRows(memberDraft.member, undefined, memberDraft.rows);
      member.textContent = items.length ? `${items.length} 条人脉 · ${memberDraft.rows.length} 条本群设定` : '添加关系，或沿用该角色单聊里的设定。';
    }
  }

  function loadChat(chat, openMember) {
    chatDraft = { chat, rows: N.rows(chat.settings).map(N.normalize), reverse: new Map() };
    groupEditor = openMember;
    refreshSummary();
  }

  function loadMember(chat, member) {
    memberDraft = { chat, member, rows: N.overrides(member).map(N.normalize) };
    refreshSummary();
  }

  function applyMember(chat, member) {
    if (memberDraft?.chat.id !== chat.id || memberDraft.member.id !== member.id) return;
    if (memberDraft.rows.length) member.characterNetwork = memberDraft.rows.map(N.normalize);
    else delete member.characterNetwork;
  }

  async function saveChat(chat) {
    const current = chatDraft;
    if (current?.chat.id !== chat.id || chat.isGroup) return db.chats.put(chat);
    const latest = chat.settings.characterNetwork;
    const edits = current.rows.map(N.normalize);
    const reverse = [...current.reverse.values()].filter(item => edits.some(row => row.id === item.source && row.targetId === item.targetId));
    if (latest === undefined && !edits.length) return db.chats.put(chat);
    if (edits.length) chat.settings.characterNetwork = edits;
    else delete chat.settings.characterNetwork;
    const updates = [];
    try {
      await db.transaction('rw', db.chats, async () => {
        await db.chats.put(chat);
        for (const pending of reverse) {
          const target = await db.chats.get(pending.targetId);
          if (!N.eligible(target)) continue;
          const current = N.rows(target.settings);
          const previous = current.find(row => N.key(row.targetId) === N.key(chat.id));
          if ((previous?.id || '') !== pending.originalId || (previous?.relation || '') !== pending.originalRelation) {
            throw new Error(`${N.label(target)}的反向设定已改变，请重新打开设置确认。`);
          }
          const row = N.normalize({ ...(previous || N.create(chat)), relation: pending.relation });
          const rows = previous ? current.map(item => item === previous ? row : item) : [...current, row];
          await db.chats.update(target.id, { 'settings.characterNetwork': rows });
          updates.push({ id: target.id, rows });
        }
      });
    } catch (error) {
      if (latest !== undefined) chat.settings.characterNetwork = latest;
      else delete chat.settings.characterNetwork;
      throw error;
    }
    for (const update of updates) {
      const target = N.profile(update.id);
      if (target) (target.settings ||= {}).characterNetwork = update.rows;
    }
    current.reverse.clear();
  }

  function openMain() {
    if (!chatDraft) return;
    page = { member: false };
    if (chatDraft.chat.isGroup) {
      const items = (chatDraft.chat.members || []).map(member => {
        const card = button('', () => {
          dialog().close();
          groupEditor?.(member.id);
        }, 'cn-card');
        const title = member.groupNickname || N.name(member);
        card.append(personLine(member, {
          title,
          detail: title !== N.name(member) ? N.name(member) : '',
          profile: N.profile(member.id)
        }), element('span', '', 'cn-chevron'));
        return card;
      });
      const list = element('div', '', 'cn-list cn-people-list');
      list.append(...items);
      show('群聊角色人脉', note('选择要设置的群成员。'), items.length ? list : empty('当前群聊没有成员'),
        bottomBar(button('发送预览', preview)));
    } else showList();
  }

  function openMember() {
    if (!memberDraft) return;
    page = { member: true };
    showList();
  }

  function personLine(person, { title, detail, profile = person, compact = false } = {}) {
    const node = element('span', '', 'cn-person');
    if (compact) node.classList.add('cn-compact');
    const displayName = title || (person ? N.label(person) : '待绑定角色');
    const picture = element('span', '', 'cn-avatar');
    picture.setAttribute('aria-hidden', 'true');
    picture.append(element('span', person ? Array.from(displayName)[0] : '？'));
    const avatar = person?.avatar || profile?.settings?.aiAvatar;
    if (avatar) {
      const image = element('img');
      image.alt = '';
      image.addEventListener('error', () => image.remove(), { once: true });
      image.src = avatar;
      picture.append(image);
    }
    const text = element('span', '', 'cn-person-copy');
    text.append(element('strong', displayName));
    if (detail) text.append(element('small', detail));
    node.append(picture, text);
    return node;
  }

  function empty(title, detail) {
    const node = element('div', '', 'cn-empty');
    node.append(element('strong', title));
    if (detail) node.append(note(detail));
    return node;
  }

  function showList() {
    const current = draft();
    const items = page.member ? N.replaceMemberRows(current.member, undefined, current.rows) : current.rows.map(row => ({ row }));
    const list = element('div', '', 'cn-list cn-people-list');
    for (const { row, inherited } of items) {
      const target = N.profile(row.targetId);
      const count = N.selection(row, target).all.filter(id => N.catalog().some(book => N.key(book.id) === id)).length;
      const status = [`${count} 本世界书`, inherited && '沿用单聊',
        target && N.sharedPersona(row, target).missing > 0 && '角色描述需重选',
        page.member && (row.visibility === 'public' ? '群内公开' : '成员独知'),
        row.enabled === false && '暂停', !target && (row.targetName || '角色缺失')].filter(Boolean).join(' · ');
      const card = button('', () => edit(row, inherited), 'cn-card');
      card.append(personLine(target, { detail: status }), element('span', row.relation, 'cn-relation-chip'), element('span', '', 'cn-chevron'));
      list.append(card);
    }
    show(`${observerName()}的人脉`, items.length ? list : empty('还没有挂载角色', '从聊天列表选择角色并设置关系。'),
      bottomBar(button('发送预览', preview, 'cn-quiet'), button('添加角色', () => picker(), 'cn-primary cn-add')));
  }

  function searchable(container, render, placeholder) {
    const field = element('div', '', 'cn-search');
    const search = element('input', '', 'cn-control');
    search.type = 'search';
    search.placeholder = placeholder;
    search.setAttribute('aria-label', placeholder);
    const clear = button('', () => {
      search.value = '';
      search.dispatchEvent(new Event('input'));
      search.focus();
    }, 'cn-clear');
    clear.setAttribute('aria-label', '清空搜索');
    clear.hidden = true;
    search.addEventListener('input', () => {
      clear.hidden = !search.value;
      render(search.value.trim().toLocaleLowerCase());
    });
    field.append(search, clear);
    container.append(field);
  }

  function picker({ replace, candidates, suggested = '' } = {}) {
    const current = draft();
    const existing = new Set((page.member ? N.replaceMemberRows(current.member, undefined, current.rows).map(item => item.row) : current.rows)
      .filter(row => row.id !== replace?.id).map(row => N.key(row.targetId)));
    const available = (candidates || N.people()).filter(person => N.key(person.id) !== N.key(observer().id) && !existing.has(N.key(person.id)))
      .sort((a, b) => Number(!!b.isPinned) - Number(!!a.isPinned) ||
        (b.history?.at(-1)?.timestamp || 0) - (a.history?.at(-1)?.timestamp || 0));
    const picked = new Set();
    let relation = suggested;
    const batch = input('为选中的角色设置同一关系', relation, 160, value => { relation = value; }, { placeholder: '例如：同事' });
    const feedback = note('');
    feedback.setAttribute('role', 'status');
    batch.hidden = true;
    const wrapper = element('div', '', 'cn-stack');
    const list = element('div', '', 'cn-list cn-people-list');
    function render(query) {
      list.replaceChildren();
      for (const person of available) {
        const tags = [N.label(person), N.name(person), ...(person.nameHistory || [])];
        if (!tags.some(tag => String(tag).toLocaleLowerCase().includes(query))) continue;
        const line = check('', picked.has(person), checked => {
          if (replace && checked) {
            edit({ ...replace, targetId: N.key(person.id), targetName: N.label(person),
              personaSharing: undefined, selected: N.inherited(person), ignored: [] });
            return;
          }
          if (checked) picked.add(person);
          else picked.delete(person);
          batch.hidden = picked.size < 2;
          feedback.textContent = picked.size ? `已选 ${picked.size} 位角色` : '';
        }, 'cn-chooser');
        line.lastElementChild.replaceWith(personLine(person, { detail: N.label(person) === N.name(person) ? '' : N.name(person) }));
        list.append(line);
      }
      if (!list.childElementCount) list.append(empty(query ? '没有匹配的角色' : '没有可选的角色'));
    }
    searchable(wrapper, render, '搜索角色姓名、备注或标签');
    wrapper.append(list);
    render('');
    const actions = bottomBar(button('返回', () => replace ? edit(replace) : showList()));
    if (!replace) actions.append(button('确认选择', () => {
      const selected = [...picked];
      if (!selected.length) {
        feedback.textContent = '请先选择角色。';
        return;
      }
      if (selected.length === 1) return edit(N.create(selected[0], relation));
      if (!relation.trim()) {
        feedback.textContent = '请填写批量关系，再分别调整。';
        return;
      }
      current.rows.push(...selected.map(person => N.create(person, relation)));
      refreshSummary();
      showList();
    }, 'cn-primary'));
    show(replace ? '重新绑定角色' : '添加角色', wrapper, ...(!replace ? [batch, feedback] : []), actions);
  }

  function personaEditor(row, target) {
    const panel = element('section', '', 'cn-stack cn-persona-sharing');
    const label = element('label', '', 'cn-field');
    const selectBox = element('span', '', 'cn-select');
    const modes = element('select', '', 'cn-control');
    for (const [title, value] of [['不带', 'none'], ['带整份', 'all'], ['选原文里的几段', 'selected']]) {
      modes.add(new Option(title, value));
    }
    modes.value = row.personaSharing.mode;
    selectBox.append(modes);
    label.append(element('span', '发送角色描述', 'cn-field-label'), selectBox);
    const paragraphs = N.personaParagraphs(target);
    const picked = new Set(row.personaSharing.paragraphIds);
    const choices = element('div');
    const warning = note('');
    warning.setAttribute('role', 'status');

    function render() {
      warning.textContent = N.sharedPersona(row, target).missing ? '之前勾选的段落有删减，请重新选择。' : '';
      if (row.personaSharing.mode === 'selected') {
        const list = element('div', '', 'cn-list cn-persona-paragraphs');
        list.append(...paragraphs.map(({ id, text }) => check(text, picked.has(id), checked => {
          if (checked) picked.add(id);
          else picked.delete(id);
          row.personaSharing.paragraphIds = paragraphs.filter(paragraph => picked.has(paragraph.id)).map(paragraph => paragraph.id);
          warning.textContent = '';
        })));
        choices.replaceChildren(...(paragraphs.length ? [note('按原文换行勾选，聊天时使用最新内容。'), list] : [note('该角色目前没有可选的描述。')]));
      } else {
        choices.replaceChildren(...(row.personaSharing.mode === 'all' && !paragraphs.length ? [note('该角色目前没有填写描述。')] : []));
      }
      choices.hidden = !choices.childElementCount;
    }

    modes.addEventListener('change', () => {
      row.personaSharing.mode = modes.value;
      render();
    });
    panel.append(label, warning, choices);
    render();
    return panel;
  }

  function edit(original, inherited = false) {
    const current = draft();
    const row = N.normalize(original);
    const target = N.profile(row.targetId);
    const relationPanel = element('section', '', 'cn-stack');
    const direction = element('div', '', 'cn-direction');
    direction.append(personLine(observer(), { title: observerName(), profile: N.profile(observer().id), compact: true }),
      element('span', '→', 'cn-direction-arrow'), personLine(target, { title: target ? N.label(target) : row.targetName, compact: true }));
    const relationship = input('关系', row.relation, 160, value => {
      row.relation = value;
      relationship.lastElementChild.setCustomValidity('');
      updateSuggestions();
    }, { placeholder: '例如：朋友、搭档', required: true });
    const suggestions = toolbar(...quickRelations.map(value => button(value, () => {
      relationship.lastElementChild.value = value;
      relationship.lastElementChild.dispatchEvent(new Event('input'));
    }, 'cn-chip')));
    suggestions.classList.add('cn-quick-relations');
    function updateSuggestions() {
      for (const item of suggestions.children) item.setAttribute('aria-pressed', String(row.relation.trim() === item.textContent));
    }
    updateSuggestions();
    relationPanel.append(direction, relationship, suggestions);
    const details = element('details', '', 'cn-details cn-advanced');
    details.append(element('summary', '更多设置'));
    const background = element('section', '', 'cn-stack cn-background-fields');
    const backgroundTitle = element('h3', '角色认知');
    backgroundTitle.append(' ', element('small', '全部选填', 'cn-field-hint'));
    background.append(backgroundTitle);
    for (const [key, title, limit] of [['address', '称呼', 160], ['history', '共同经历', 1200], ['behavior', '相处方式', 1200],
      ['knowledge', '当前知道的范围', 1200], ['introduction', '可分享给观察者的简介', 1200], ['truth', '真实情况（个人备注）', 1200]]) {
      background.append(input(title, row[key], limit, value => { row[key] = value; }, { multiline: limit > 160 }));
    }
    if (target?.settings?.aiPersona) background.append(button('查看源角色人设', () => {
      const source = element('pre', target.settings.aiPersona, 'cn-preview');
      show('源角色人设', source, bottomBar(button('返回编辑', () => edit(row, inherited))));
    }, 'cn-quiet'));
    if (target && N.relationshipEvidence(current.chat, target).length) {
      background.append(button('从近期剧情建议关系', () => suggestRelationship(row, inherited, target), 'cn-quiet'));
    }
    const { panel: books, follow } = bookEditor(row, target);
    let reverse = '';
    const pending = current.reverse?.get(row.id);
    const previous = target && N.rows(target.settings).find(item => N.key(item.targetId) === N.key(observer().id));
    const actions = bottomBar(button('返回', showList), button('保存关系', () => {
      if (!row.relation.trim()) {
        relationship.lastElementChild.setCustomValidity('请填写这段关系。');
        relationship.lastElementChild.reportValidity();
        return;
      }
      const normalized = N.normalize(row);
      const index = current.rows.findIndex(item => item.id === normalized.id);
      if (index === -1) current.rows.push(inherited ? { ...normalized, id: N.newId() } : normalized);
      else current.rows[index] = normalized;
      if (target && current.reverse) {
        if (reverse.trim()) {
          current.reverse.set(row.id, { source: row.id, targetId: row.targetId, originalId: previous?.id || '',
            originalRelation: previous?.relation || '', relation: reverse.trim() });
        } else current.reverse.delete(row.id);
      }
      refreshSummary();
      showList();
    }, 'cn-primary'));
    const permissions = element('div');
    permissions.append(
      check('启用这条关系', row.enabled, checked => { row.enabled = checked; }, 'cn-switch'),
      check('可在多人群聊中使用（含所选资料）', row.visibility === 'public',
        checked => { row.visibility = checked ? 'public' : 'private'; }, 'cn-switch'),
      follow
    );
    details.append(permissions, background);
    const options = [];
    if (!page.member && target) {
      const more = element('details', '', 'cn-details');
      more.append(element('summary', '同时设置反向关系'));
      if (previous) more.append(note(`对方当前的设定：${previous.relation}`));
      reverse = pending?.relation || '';
      const reverseInput = input(`${N.label(target)}眼中的${observerName()}（选填）`, reverse, 160, value => { reverse = value; });
      more.open = !!pending;
      more.append(reverseInput, button('填入相同关系', () => {
        reverse = row.relation;
        reverseInput.lastElementChild.value = reverse;
      }));
      if (pending) details.open = true;
      details.append(more);
    }
    if (!target) options.push(button('重新绑定', () => picker({ replace: row })));
    if (target) {
      const contacts = N.rows(target.settings).filter(item => item.enabled !== false && item.visibility === 'public')
        .map(item => N.profile(item.targetId)).filter(person => N.eligible(person) && N.key(person.id) !== N.key(observer().id));
      if (contacts.length) options.push(button(`查看${N.label(target)}的公开人脉`, () => {
        const list = element('div', '', 'cn-list cn-people-list');
        for (const person of contacts) {
          const card = button('', () => {
            const existing = (page.member ? N.replaceMemberRows(current.member, undefined, current.rows).map(item => item.row) : current.rows)
              .find(item => item.targetId === N.key(person.id));
            if (existing) return edit(existing, page.member && !current.rows.includes(existing));
            edit(N.create(person, `只听${N.name(target)}提过`));
          }, 'cn-card');
          card.append(personLine(person), element('span', '', 'cn-chevron'));
          list.append(card);
        }
        show(`${observerName()} → ${N.label(target)}`, note('选择要单独加入的人，让当前角色知道这段人脉。'),
          list, bottomBar(button('返回编辑', () => edit(row, inherited))));
      }));
    }
    if (current.rows.some(item => item.id === row.id)) options.push(button(page.member && N.rows(N.profile(observer().id)?.settings).some(item => item.targetId === row.targetId)
      ? '恢复沿用单聊' : '解除挂载', () => {
      current.rows = current.rows.filter(item => item.id !== row.id);
      current.reverse?.delete(row.id);
      refreshSummary();
      showList();
    }, 'cn-quiet cn-danger'));
    show('编辑关系', ...(inherited ? [note('此处的设置仅用于当前群聊。')] : []),
      relationPanel, ...(target ? [personaEditor(row, target)] : []), books, details, ...options, actions);
  }

  function suggestRelationship(row, inherited, target) {
    const current = draft();
    const evidence = N.relationshipEvidence(current.chat, target);
    const lines = evidence.map(item => `${item.speaker}：${item.text}`).join('\n');
    const status = note('');
    status.setAttribute('role', 'status');
    let controller;
    const abort = () => controller?.abort();
    const actions = bottomBar(button('返回编辑', () => {
      abort();
      dialog().removeEventListener('close', abort);
      edit(row, inherited);
    }));
    const generate = button('发送这些片段并生成建议', async () => {
      controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 45000);
      generate.disabled = true;
      status.textContent = '正在读取剧情…';
      actions.querySelector('.cn-adopt')?.remove();
      try {
        const result = await N.suggest(current.chat, observer(), target, row, evidence, controller.signal);
        status.textContent = [result.relation, result.reason].filter(Boolean).join(' · ') || '没有发现明确的关系变化。';
        if (result.relation && result.relation !== row.relation) actions.append(button('填入建议', () => {
          dialog().removeEventListener('close', abort);
          edit({ ...row, relation: result.relation }, inherited);
        }, 'cn-primary cn-adopt'));
      } catch (error) {
        status.textContent = controller.signal.aborted ? '已停止，可以重试。' : error.message || '无法生成建议，请重试。';
      } finally {
        clearTimeout(timer);
        generate.disabled = false;
      }
    }, 'cn-primary');
    actions.append(generate);
    dialog().addEventListener('close', abort, { once: true });
    show('从近期剧情建议关系', note('模型只会看到下方片段和这条关系的当前描述。你可以查看并决定是否填入建议。'),
      element('pre', lines, 'cn-preview'), status, actions);
  }

  function bookEditor(row, target) {
    const panel = element('section', '', 'cn-books');
    const list = element('div', '', 'cn-list');
    const extras = element('details', '', 'cn-details cn-library');
    const library = element('div', '', 'cn-list cn-picker');
    extras.append(element('summary', '从世界书库添加'));
    const catalog = N.catalog();
    function toggle(id, selected, inherited) {
      const field = inherited ? 'selected' : 'extra';
      row[field] = row[field].filter(value => value !== id);
      if (selected) row[field].push(id);
      if (inherited) {
        row.ignored = row.ignored.filter(value => value !== id);
        if (!selected) row.ignored.push(id);
      }
    }
    function renderLibrary(query) {
      library.replaceChildren();
      const inherited = N.inherited(target);
      for (const book of catalog) {
        const id = N.key(book.id);
        if (inherited.includes(id)) continue;
        const category = categories.find(item => N.key(item.id) === N.key(book.categoryId))?.name;
        const title = [book.name, category, book.isGlobal && '全局'].filter(Boolean).join(' · ');
        if (!title.toLocaleLowerCase().includes(query)) continue;
        library.append(check(title, row.extra.includes(id), checked => {
          toggle(id, checked, false);
          renderBooks();
        }, 'cn-chooser'));
      }
      if (!library.childElementCount) library.append(note('没有可添加的世界书。'));
    }
    searchable(extras, renderLibrary, '搜索书名或分类');
    extras.append(library);
    renderLibrary('');
    function renderBooks() {
      const expanded = new Set([...list.querySelectorAll('details[open]')].map(details => details.parentElement.dataset.bookId));
      list.replaceChildren();
      const selection = N.selection(row, target);
      const dropped = row.selected.filter(id => !selection.inheritedIds.includes(id) && !row.extra.includes(id));
      const ids = [...new Set([...selection.inheritedIds, ...row.extra, ...dropped])];
      if (!ids.length) list.append(note('当前未关联世界书。'));
      for (const id of ids) {
        const book = catalog.find(item => N.key(item.id) === id);
        const inherited = selection.inheritedIds.includes(id);
        const active = selection.all.includes(id);
        const sources = [inherited && '来自角色', row.extra.includes(id) && '手动添加', dropped.includes(id) && '原角色已取消关联，可手动加入',
          book?.isGlobal && '全局仍生效', inherited && !active && !row.ignored.includes(id) && '待选择'].filter(Boolean).join(' · ');
        const item = element('div', '', 'cn-book');
        item.dataset.bookId = id;
        const line = check('', active, checked => {
          toggle(id, checked, inherited);
          if (!checked && inherited && row.extra.includes(id)) toggle(id, false, false);
          if (!inherited) renderLibrary(extras.querySelector('input[type="search"]').value.trim().toLocaleLowerCase());
          renderBooks();
          [...list.children].find(card => card.dataset.bookId === id)?.querySelector('input')?.focus({ preventScroll: true });
        }, 'cn-book-choice');
        const copy = line.lastElementChild;
        copy.className = 'cn-book-copy';
        copy.append(element('strong', book?.name || '世界书已失效'), element('small', sources));
        line.firstElementChild.disabled = !book && !active;
        item.append(line);
        if (book && active) {
          const entries = element('details', '', 'cn-details cn-book-entries');
          entries.open = expanded.has(id);
          entries.append(element('summary', '选择条目'));
          for (const entry of N.entries(book)) {
            const enabled = entry.enabled !== false;
            const line = check(`${entry.comment || entry.content.slice(0, 42)}${enabled ? '' : '（原书已关闭）'}`, enabled && !row.excludedEntries[id]?.includes(entry.id), checked => {
              const values = (row.excludedEntries[id] || []).filter(value => value !== entry.id);
              if (!checked) values.push(entry.id);
              row.excludedEntries[id] = values;
            });
            line.firstElementChild.disabled = !enabled;
            entries.append(line);
          }
          item.append(entries);
        }
        list.append(item);
      }
    }
    function setInherited(value) {
      for (const id of N.inherited(target)) {
        toggle(id, value, true);
        if (!value && row.extra.includes(id)) toggle(id, false, false);
      }
      renderBooks();
    }
    renderBooks();
    const header = element('div', '', 'cn-section-header');
    header.append(element('h3', '世界书'),
      toolbar(button('全选角色关联', () => setInherited(true), 'cn-quiet'), button('全部取消', () => {
        row.extra = [];
        row.ignored = [...new Set([...row.ignored, ...row.selected])];
        row.selected = [];
        setInherited(false);
        renderLibrary(extras.querySelector('input[type="search"]').value.trim().toLocaleLowerCase());
      }, 'cn-quiet')));
    const follow = check('自动勾选角色新增的世界书', row.followNew, checked => {
      if (!checked) row.selected = N.selection(row, target).active;
      else {
        const previouslySeen = N.inherited(target).filter(id => !row.selected.includes(id) && !row.ignored.includes(id));
        row.ignored.push(...previouslySeen);
      }
      row.followNew = checked;
      renderBooks();
    }, 'cn-switch');
    panel.append(header, list, extras);
    return { panel, follow };
  }

  function preview() {
    const current = draft();
    const selector = element('label', '', 'cn-field');
    const selectBox = element('span', '', 'cn-select');
    const options = element('select', '', 'cn-control');
    options.setAttribute('aria-label', '预览场景');
    selectBox.append(options);
    selector.append(element('span', '预览场景', 'cn-field-label'), selectBox);
    const chat = { ...current.chat, settings: { ...current.chat.settings } };
    if (!chat.isGroup) {
      chat.settings.characterNetwork = current.rows;
      options.add(new Option('普通聊天', 'single'));
      options.add(new Option('线下聊天', 'offline'));
      options.add(new Option('通话', 'call'));
    } else {
      chat.members = (chat.members || []).map(member => page.member && member.id === current.member.id
        ? { ...member, characterNetwork: current.rows } : member);
      options.add(new Option('多人群聊', ''));
      for (const member of chat.members) options.add(new Option(`仅 ${member.groupNickname || N.name(member)}`, N.key(member.id)));
      if (page.member) options.value = N.key(current.member.id);
    }
    const information = element('div', '', 'cn-stack');
    const worldBooks = () => [...document.querySelectorAll('#world-book-checkboxes-container input[type="checkbox"]')]
      .filter(box => box.checked && box.value.startsWith('book_')).map(box => box.value.slice(5));
    const inputsExist = !!document.querySelector('#world-book-checkboxes-container input[type="checkbox"]');
    let renderNumber = 0;
    async function render() {
      const number = ++renderNumber;
      const config = { memberId: chat.isGroup ? options.value : undefined, ...(inputsExist ? { ownBooks: worldBooks() } : {}) };
      const result = N.plan(chat, config);
      const texts = await N.renderBooks([...result.effectiveBooks.values()]);
      if (number !== renderNumber) return;
      const relation = N.describe(result, chat);
      const text = [relation, texts && `# 实际生效的世界书\n${texts}`].filter(Boolean).join('\n\n');
      const sources = [...result.effectiveBooks.values()].map(item => {
        const line = element('div', '', 'cn-source');
        line.append(element('strong', item.book.name), element('small', item.sources.join('、')));
        return line;
      });
      const data = element('section', '', 'cn-stack cn-preview-section');
      const header = element('div', '', 'cn-section-header');
      header.append(element('h3', '生效的世界书'), element('span', `${sources.length} 本`, 'cn-muted'));
      data.append(header, ...(sources.length ? sources : [note('当前场景没有生效的世界书。')]));
      const skipped = [...result.skipped.map(item => `${item.title} · ${item.reason}`), ...N.possibleConflicts(result)];
      const omitted = element('details', '', 'cn-details');
      omitted.append(element('summary', '未发送的内容与提示'), ...skipped.map(note));
      const excerpt = element('section', '', 'cn-stack cn-preview-section');
      excerpt.append(element('h3', '提示词预览'), note(`约 ${text.length} 字，模板和随机宏在发送时展开。`),
        text ? element('pre', text, 'cn-preview') : note('当前场景没有可发送的人脉或世界书。'));
      information.replaceChildren(data, ...(skipped.length ? [omitted] : []), excerpt);
    }
    options.addEventListener('change', render);
    show('发送预览', selector, ...(chat.isGroup ? [note('成员独知资料仅用于大讨论中指定该成员生成候选。')] : []),
      information, bottomBar(button('返回', page.member || !chat.isGroup ? showList : openMain)));
    render();
  }

  function chooseExportTargets(chat) {
    return new Promise(resolve => {
      const chosen = new Set();
      const ids = new Set(N.rows(chat.settings).map(row => N.key(row.targetId)));
      const rows = N.people().filter(person => ids.has(N.key(person.id)));
      const list = element('div', '', 'cn-list cn-people-list');
      for (const person of rows) {
        const id = N.key(person.id);
        const line = check('', false, checked => {
          if (checked) chosen.add(id);
          else chosen.delete(id);
        }, 'cn-chooser');
        line.lastElementChild.replaceWith(personLine(person));
        list.append(line);
      }
      const modal = dialog();
      modal.addEventListener('close', () => resolve(null), { once: true });
      show('选择随角色打包的人脉', note('勾选后会附带这些角色的人设、头像和关系中启用的世界书。'),
        rows.length ? list : empty('没有可一起导出的角色'), bottomBar(button('确认选择', () => {
        resolve([...chosen]);
        modal.close();
      }, 'cn-primary')));
    });
  }

  document.addEventListener('click', event => {
    const action = event.target.closest?.('[data-character-network]');
    if (action?.dataset.characterNetwork === 'chat') openMain();
    if (action?.dataset.characterNetwork === 'member') openMember();
    if (action?.dataset.characterNetwork === 'close') dialog().close();
  });
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.isComposing) return;
    const editor = event.target.closest?.('#character-network-editor[open]');
    if (!editor) return;
    event.preventDefault();
    editor.close();
  });
  window.CharacterNetworkSettings = { loadChat, loadMember, applyMember, saveChat, chooseExportTargets,
    setCategories: values => { categories = values; } };
})();
