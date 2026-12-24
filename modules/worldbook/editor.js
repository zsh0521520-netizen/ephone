// ========== 世界书渲染与编辑（从 script.js 补充拆分） ==========

  // 世界书顶栏“更多”菜单初始化
  function initWorldBookHeaderMenu() {
    const moreBtn = document.getElementById('world-book-more-btn');
    const menu = document.getElementById('world-book-dropdown-menu');
    if (!moreBtn || !menu) return;

    if (moreBtn.dataset.menuBound === 'true') return;
    moreBtn.dataset.menuBound = 'true';

    moreBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const isVisible = menu.classList.contains('show');
      // 关闭其他可能存在的菜单
      document.querySelectorAll('.myphone-dropdown-menu.show, .worldbook-dropdown-menu.show').forEach(m => {
        m.classList.remove('show');
      });
      if (!isVisible) {
        menu.classList.add('show');
      }
    });

    // 点击菜单项内部按钮时自动关闭菜单
    menu.querySelectorAll('.worldbook-dropdown-item').forEach(item => {
      item.addEventListener('click', () => {
        menu.classList.remove('show');
      });
    });

    // 点击页面任意外部空白处关闭
    document.addEventListener('click', (e) => {
      if (!menu.contains(e.target) && !moreBtn.contains(e.target)) {
        menu.classList.remove('show');
      }
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initWorldBookHeaderMenu);
  } else {
    initWorldBookHeaderMenu();
  }

  const worldBookLibrary = (() => {
    const sortLabels = {
      edited: '最近编辑',
      opened: '最近打开',
      added: '最近添加',
      name: '书名 A–Z',
      manual: '手动排序'
    };
    const sortPreferenceKey = 'ephone:world-book-sort';
    const collator = new Intl.Collator('zh-CN-u-co-pinyin', { numeric: true, sensitivity: 'base' });
    let sortMode = 'edited';
    let categoryId = 'all';
    let books = [];
    let categories = [];
    let categoriesById = new Map();
    let readVersion = 0;
    let reordering = false;
    let list;
    let tabs;
    let search;
    let sortButton;
    let dialog;

    const compareNames = (a, b) => collator.compare(a.name, b.name) || collator.compare(a.id, b.id);
    const manualRank = book => Number.isFinite(book.manualOrder) ? book.manualOrder : Infinity;
    const compareManual = (a, b) => (manualRank(a) - manualRank(b)) || compareNames(a, b);
    const time = value => Number.isFinite(value) ? value : 0;
    const sortTimes = {
      edited: book => time(book.updatedAt) || time(book.createdAt),
      opened: book => time(book.lastOpenedAt),
      added: book => time(book.createdAt)
    };

    function belongsToCategory(book, selected = categoryId) {
      if (selected === 'all') return true;
      const id = String(book.categoryId);
      return selected === 'uncategorized' ? !categoriesById.has(id) : id === selected;
    }

    function matchText(value, query) {
      const text = String(value ?? '').replace(/\s+/g, ' ').trim();
      const index = text.normalize('NFKC').toLowerCase().indexOf(query);
      if (index === -1) return null;
      const start = Math.max(0, index - 16);
      const end = Math.max(start + 64, index + query.length + 16);
      return (start ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : '');
    }

    function findMatch(book, query) {
      const entries = Array.isArray(book.content) ? book.content : [];
      const preview = entries[0]?.comment || entries[0]?.content ||
        (typeof book.content === 'string' ? book.content : '');
      if (!query) return { book, titleMatch: false, preview };
      if (matchText(book.name, query) !== null) return { book, titleMatch: true, preview };
      if (typeof book.content === 'string') {
        const match = matchText(book.content, query);
        return match === null ? null : { book, titleMatch: false, preview: match };
      }
      for (const entry of entries) {
        const keys = Array.isArray(entry?.keys) ? entry.keys.join('、') : entry?.keys;
        const match = matchText(entry?.comment, query) ?? matchText(keys, query) ?? matchText(entry?.content, query);
        if (match !== null) return { book, titleMatch: false, preview: match };
      }
      return null;
    }

    function compareResults(a, b) {
      const pinned = time(b.book.pinnedAt) - time(a.book.pinnedAt);
      if (pinned) return pinned;
      if (a.titleMatch !== b.titleMatch) return a.titleMatch ? -1 : 1;
      if (sortMode === 'manual') return compareManual(a.book, b.book);
      const getTime = sortTimes[sortMode];
      return (getTime ? getTime(b.book) - getTime(a.book) : 0) || compareNames(a.book, b.book);
    }

    function element(tag, className, text) {
      const node = document.createElement(tag);
      if (className) node.className = className;
      if (text) node.textContent = text;
      return node;
    }

    function button(className, text, action, label) {
      const node = element('button', className, text);
      node.type = 'button';
      if (label) node.setAttribute('aria-label', label);
      node.addEventListener('click', action);
      return node;
    }

    function initialize() {
      list = document.getElementById('world-book-content-container');
      tabs = document.getElementById('world-book-tabs');
      search = document.getElementById('world-book-search');
      sortButton = document.getElementById('world-book-sort');
      dialog = document.getElementById('world-book-library-dialog');

      const saved = localStorage.getItem(sortPreferenceKey);
      if (Object.hasOwn(sortLabels, saved)) sortMode = saved;
      sortButton.textContent = sortLabels[sortMode];
      sortButton.addEventListener('click', showSortOptions);
      search.addEventListener('input', () => {
        list.scrollTop = 0;
        renderResults();
      });
      search.addEventListener('keydown', event => {
        if (event.key === 'Enter' && !event.isComposing) search.blur();
      });
      dialog.addEventListener('click', event => {
        if (event.target !== dialog) return;
        const bounds = dialog.getBoundingClientRect();
        if (event.clientX < bounds.left || event.clientX > bounds.right ||
            event.clientY < bounds.top || event.clientY > bounds.bottom) dialog.close();
      });
    }

    async function render() {
      if (!list) initialize();
      const version = ++readVersion;
      const [nextBooks, nextCategories] = await Promise.all([
        db.worldBooks.toArray(),
        db.worldBookCategories.orderBy('name').toArray()
      ]);
      if (version !== readVersion) return;
      books = nextBooks;
      categories = nextCategories;
      categoriesById = new Map(categories.map(category => [String(category.id), category]));
      state.worldBooks = books;

      const groups = [['all', '全部'], ...categories.map(category => [String(category.id), category.name]), ['uncategorized', '未分类']];
      if (!groups.some(([id]) => id === categoryId)) categoryId = 'all';
      tabs.replaceChildren(...groups.map(([id, name]) => {
        const tab = button('world-book-tab', name, () => {
          categoryId = id;
          updateTabs();
          list.scrollTop = 0;
          renderResults();
        });
        tab.dataset.categoryId = id;
        return tab;
      }));
      updateTabs();
      renderResults();
    }

    function updateTabs() {
      for (const tab of tabs.children) {
        const selected = tab.dataset.categoryId === categoryId;
        tab.classList.toggle('active', selected);
        tab.setAttribute('aria-pressed', selected);
      }
    }

    function renderResults() {
      const query = search.value.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
      const matches = books.filter(book => belongsToCategory(book))
        .map(book => findMatch(book, query)).filter(Boolean).sort(compareResults);
      if (!matches.length) {
        const message = query ? '没有匹配的世界书' :
          books.length ? '这个分类还没有世界书' : '点右上角「＋」添加世界书';
        const empty = element('p', 'world-book-list-message', message);
        empty.setAttribute('role', 'status');
        list.replaceChildren(empty);
        return;
      }

      const grid = element('ul', 'world-book-library-grid');
      grid.setAttribute('role', 'list');
      const manual = sortMode === 'manual' && !query;
      const firstUnpinned = matches.findIndex(({ book }) => !book.pinnedAt);
      matches.forEach(({ book, preview }, index) => {
        const card = element('li', 'world-book-card world-book-library-card');
        card.dataset.bookId = book.id;

        const open = button('world-book-library-open', '', () => openWorldBookEditor(book.id));
        open.appendChild(element('span', 'card-title', book.name));
        open.appendChild(element('span', 'card-content-preview', preview || '暂无内容'));
        const details = element('span', 'world-book-card-details');
        if (book.pinnedAt) details.appendChild(element('span', 'world-book-pin', '已置顶'));
        if (categoryId === 'all') {
          const category = categoriesById.get(String(book.categoryId));
          details.appendChild(element('span', 'world-book-library-category', category?.name || '未分类'));
        }
        if (details.childElementCount) open.appendChild(details);
        addLongPressListener(open, event => {
          // The dialog can open under the finger. Suppress the tap generated on release.
          if (event.type === 'touchstart') {
            const controller = new AbortController();
            const endTouch = () => controller.abort();
            open.addEventListener('touchend', release => {
              release.preventDefault();
              endTouch();
            }, { passive: false, signal: controller.signal });
            open.addEventListener('touchcancel', endTouch, { signal: controller.signal });
          }
          showBookOptions(book);
        });
        card.appendChild(open);

        const more = button('world-book-card-more', '⋯', () => showBookOptions(book), '管理「' + book.name + '」');
        more.setAttribute('aria-haspopup', 'dialog');
        card.appendChild(more);
        if (manual && !book.pinnedAt) {
          const up = button('world-book-reorder', '↑', () => moveBook(book.id, -1), '上移「' + book.name + '」');
          const down = button('world-book-reorder', '↓', () => moveBook(book.id, 1), '下移「' + book.name + '」');
          up.disabled = index === firstUnpinned;
          down.disabled = index === matches.length - 1;
          const controls = element('div', 'world-book-card-reorder');
          controls.append(up, down);
          card.appendChild(controls);
        }
        grid.appendChild(card);
      });
      list.replaceChildren(grid);
      if (sortMode === 'manual') {
        const hint = query ? '清空搜索后可调整顺序' : '用上下箭头调整顺序，置顶书始终在最前面';
        list.prepend(element('p', 'world-book-manual-hint', hint));
      }
    }

    function showDialog(title, actions, detail) {
      dialog.querySelector('h2').textContent = title;
      const options = dialog.querySelector('.world-book-library-dialog-options');
      options.replaceChildren();
      if (detail) options.appendChild(element('p', 'world-book-dialog-detail', detail));
      for (const { label, action, selected, danger } of actions) {
        const option = button('world-book-dialog-option', label, action);
        if (selected !== undefined) option.setAttribute('aria-pressed', selected);
        if (danger) option.classList.add('is-danger');
        options.appendChild(option);
      }
      if (!dialog.open) dialog.showModal();
      const focus = detail ? dialog.querySelector('form button') :
        options.querySelector('[aria-pressed="true"]') || options.querySelector('button');
      focus.focus();
    }

    function showSortOptions() {
      showDialog('排序方式', Object.entries(sortLabels).map(([mode, label]) => ({
        label,
        selected: mode === sortMode,
        action: () => {
          dialog.close();
          sortMode = mode;
          localStorage.setItem(sortPreferenceKey, mode);
          sortButton.textContent = label;
          list.scrollTop = 0;
          renderResults();
        }
      })));
    }

    function showBookOptions(book) {
      showDialog(book.name, [
        {
          label: book.pinnedAt ? '取消置顶' : '置顶',
          action: () => commit(() => db.worldBooks.update(book.id, { pinnedAt: book.pinnedAt ? null : Date.now() }))
        },
        { label: '移动到分类', action: () => showCategoryOptions(book) },
        {
          label: '删除',
          danger: true,
          action: () => showDialog('删除世界书', [
            { label: '确认删除', danger: true, action: () => commit(() => db.worldBooks.delete(book.id)) }
          ], '确定删除《' + book.name + '》吗？')
        }
      ]);
    }

    function showCategoryOptions(book) {
      const options = [{ id: null, name: '未分类' }, ...categories];
      const current = categoriesById.get(String(book.categoryId))?.id ?? null;
      showDialog('移动到分类', options.map(({ id, name }) => ({
        label: name,
        selected: id === current,
        action: () => {
          if (id === current) dialog.close();
          else commit(() => db.worldBooks.update(book.id, { categoryId: id }));
        }
      })));
    }

    async function commit(write) {
      if (dialog.open) dialog.close();
      try {
        await write();
        await render();
      } catch (error) {
        console.error('世界书整理操作失败', error);
        await showCustomAlert('操作失败', '世界书列表未能更新，请重试。');
      }
    }

    async function moveBook(id, direction) {
      if (reordering) return;
      reordering = true;
      const selectedCategory = categoryId;
      try {
        await commit(() => db.transaction('rw', db.worldBooks, async () => {
          const ordered = (await db.worldBooks.toArray()).sort(compareManual);
          const visible = ordered.filter(book => !book.pinnedAt && belongsToCategory(book, selectedCategory));
          const index = visible.findIndex(book => book.id === id);
          const neighbor = visible[index + direction];
          if (index === -1 || !neighbor) return;
          const currentPosition = ordered.indexOf(visible[index]);
          const neighborPosition = ordered.indexOf(neighbor);
          ordered[currentPosition] = neighbor;
          ordered[neighborPosition] = visible[index];
          await db.worldBooks.bulkUpdate(ordered.flatMap((book, position) => (
            book.manualOrder === position ? [] : [{ key: book.id, changes: { manualOrder: position } }]
          )));
        }));
      } finally {
        reordering = false;
        const card = Array.from(list.querySelectorAll('.world-book-library-card')).find(node => node.dataset.bookId === String(id));
        const control = card?.querySelectorAll('.world-book-reorder')[direction === -1 ? 0 : 1];
        if (control && !control.disabled) control.focus({ preventScroll: true });
        else card?.querySelector('.world-book-library-open')?.focus({ preventScroll: true });
      }
    }

    return { render };
  })();

  function renderWorldBookScreen() {
    initWorldBookHeaderMenu();
    return worldBookLibrary.render();
  }

  let worldBookEditorRequest = 0;
  async function openWorldBookEditor(bookId) {
    const request = ++worldBookEditorRequest;
    window.editingWorldBookId = null;
    showScreen('world-book-editor-screen');
    const [book, categories] = await Promise.all([
      db.worldBooks.get(bookId),
      db.worldBookCategories.toArray()
    ]);
    if (request !== worldBookEditorRequest ||
        !document.getElementById('world-book-editor-screen').classList.contains('active')) return;

    if (!book) {
      console.error("尝试打开一个不存在的世界书，ID:", bookId);
      showScreen('world-book-screen');
      return;
    }


    document.getElementById('world-book-editor-title').textContent = book.name;
    document.getElementById('world-book-name-input').value = book.name;


    const selectEl = document.getElementById('world-book-category-select');
    selectEl.innerHTML = '<option value="">-- 未分类 --</option>';
    categories.forEach(cat => {
      const option = document.createElement('option');
      option.value = cat.id;
      option.textContent = cat.name;
      if (book.categoryId === cat.id) option.selected = true;
      selectEl.appendChild(option);
    });

    // 设置全局开关状态（默认为关闭）
    const globalSwitch = document.getElementById('world-book-global-switch');
    if (globalSwitch) {
      globalSwitch.checked = book.isGlobal === true;
    }

    // 设置注入位置的值（默认为'before'）
    const injectPositionSelect = document.getElementById('world-book-inject-position-select');
    if (injectPositionSelect) {
      injectPositionSelect.value = book.injectPosition || 'before';
    }


    const entriesContainer = document.getElementById('world-book-entries-container');
    entriesContainer.innerHTML = '';
    const entries = Array.isArray(book.content) ? book.content :
      typeof book.content === 'string' && book.content.trim() ? [{ content: book.content }] : [];

    if (entries.length > 0) {
      entries.forEach((entry, index) => {
        const block = createWorldBookEntryBlock(entry);
        if (window.CharacterNetwork) block.dataset.relationshipEntryId = window.CharacterNetwork.entryId(entry, index);
        entriesContainer.appendChild(block);
      });
    } else {
      entriesContainer.innerHTML = '<p style="text-align:center; color: var(--text-secondary); margin-top: 20px;">还没有内容，点击下方按钮添加第一条吧！</p>';
    }

    window.editingWorldBookId = bookId;
    try {
      await db.worldBooks.update(book.id, { lastOpenedAt: Date.now() });
    } catch (error) {
      console.warn('保存世界书打开时间失败', error);
    }
  }


  function createWorldBookEntryBlock(entry = {
    keys: [],
    comment: '',
    content: '',
    enabled: true
  }) {
    const block = document.createElement('div');
    block.className = 'message-editor-block';

    const isChecked = entry.enabled !== false ? 'checked' : '';

    block.innerHTML = `
                <div class="entry-header-actions" style="display: flex; justify-content: space-between; align-items: center; padding-bottom: 4px;">
                    <div class="entry-badge-title" style="font-size: 13px; font-weight: 600; color: var(--text-secondary); letter-spacing: -0.1px;">
                        词条配置
                    </div>
                    <div style="display: flex; align-items: center; gap: 10px;">
                        <label class="ios-toggle-container" style="transform: scale(0.85);" title="启用/禁用此条目">
                            <input type="checkbox" class="entry-enabled-switch" ${isChecked}>
                            <span class="ios-toggle-track"></span>
                        </label>
                        <button class="delete-block-btn" title="删除此条目">
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
                                <polyline points="3 6 5 6 21 6"></polyline>
                                <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
                            </svg>
                        </button>
                    </div>
                </div>
                <div class="form-subgroup">
                    <label style="font-size: 11px; font-weight: 600; color: var(--text-secondary); display: block; margin-bottom: 4px;">备注 (可选)</label>
                    <input type="text" class="entry-comment-input" placeholder="例如：关于角色的童年">
                </div>
                <div class="form-subgroup">
                    <label style="font-size: 11px; font-weight: 600; color: var(--text-secondary); display: block; margin-bottom: 4px;">关键词 (用英文逗号,分隔)</label>
                    <input type="text" class="entry-keys-input" placeholder="例如: key1, key2, key3">
                </div>
                <div class="form-subgroup">
                    <label style="font-size: 11px; font-weight: 600; color: var(--text-secondary); display: block; margin-bottom: 4px;">内容</label>
                    <textarea class="entry-content-textarea" rows="4" placeholder="填写触发词注入内容..."></textarea>
                </div>
            `;

    block.querySelector('.entry-comment-input').value = entry.comment || '';
    block.querySelector('.entry-keys-input').value = Array.isArray(entry.keys) ? entry.keys.join(', ') : entry.keys || '';
    block.querySelector('.entry-content-textarea').value = entry.content || '';
    block.querySelector('.delete-block-btn').addEventListener('click', () => {
      block.remove();
    });

    return block;
  }
