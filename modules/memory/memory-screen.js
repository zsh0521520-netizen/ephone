  // ========== 全局暴露 ==========
  window.loadMoreMemories = loadMoreMemories;
  window.openLongTermMemoryScreen = openLongTermMemoryScreen;

  // ========== 从 script.js 迁移：renderMemoriesScreen 及辅助函数 ==========
  // activeCountdownTimers 已在 utils.js 中声明

  async function renderMemoriesScreen() {
    const listEl = document.getElementById('memories-list');
    const allMemories = await db.memories.orderBy('timestamp').reverse().toArray();
    const useDialogStyle = state.globalSettings.memoryDialogStyle === true;
    const now = Date.now();
    const isUpcoming = item => item.type === 'countdown' && item.targetDate > now;
    listEl.classList.toggle('memories-dialog-list', useDialogStyle);
    listEl.replaceChildren();

    if (allMemories.length === 0) {
      listEl.innerHTML = '<p style="text-align:center; color: var(--text-secondary); padding: 50px 0;">这里还没有共同的回忆和约定呢~</p>';
    }

    allMemories.sort((a, b) => {
      const aIsActiveCountdown = isUpcoming(a);
      const bIsActiveCountdown = isUpcoming(b);
      if (aIsActiveCountdown && !bIsActiveCountdown) return -1;
      if (!aIsActiveCountdown && bIsActiveCountdown) return 1;
      if (aIsActiveCountdown && bIsActiveCountdown) return a.targetDate - b.targetDate;
      return 0;
    });

    allMemories.forEach(item => {
      const upcoming = isUpcoming(item);
      const card = useDialogStyle ? createDialogMemoryCard(item, upcoming)
        : upcoming ? createCountdownCard(item) : createMemoryCard(item);
      listEl.appendChild(card);
    });

    startAllCountdownTimers(listEl);
  }

  function getMemoryAuthor(memory) {
    return state.chats[memory.authorId]?.name || memory.authorName
      || (memory.authorId ? '一位朋友' : '我们的回忆');
  }

  function formatMemoryTarget(timestamp) {
    return new Date(timestamp).toLocaleString('zh-CN', {
      dateStyle: 'full',
      timeStyle: 'short'
    });
  }

  function bindMemoryDeletion(card, memory, label, deleteButton) {
    let confirming = false;
    const confirmDelete = async () => {
      if (confirming) return;
      confirming = true;
      try {
        const confirmed = await showCustomConfirm(`删除${label}`, `确定要删除这${label === '约定' ? '个' : '条'}${label}吗？`, {
          confirmButtonClass: 'btn-danger'
        });
        if (confirmed) {
          await db.memories.delete(memory.id);
          await renderMemoriesScreen();
        }
      } finally {
        confirming = false;
      }
    };
    addLongPressListener(card, event => {
      if (!event.target.closest('button')) void confirmDelete();
    });
    deleteButton?.addEventListener('click', confirmDelete);
  }

  function createMemoryCard(memory) {
    const card = document.createElement('div');
    card.className = 'memory-card';
    const memoryDate = new Date(memory.timestamp);
    const dateString = `${memoryDate.getFullYear()}-${String(memoryDate.getMonth() + 1).padStart(2, '0')}-${String(memoryDate.getDate()).padStart(2, '0')} ${String(memoryDate.getHours()).padStart(2, '0')}:${String(memoryDate.getMinutes()).padStart(2, '0')}`;

    let titleHtml, contentHtml;

    if (memory.type === 'countdown' && memory.targetDate) {
      titleHtml = `[约定达成] ${memory.description}`;
      contentHtml = parseMarkdown(`在 ${new Date(memory.targetDate).toLocaleString()}，我们一起见证了这个约定。`).replace(/\n/g, '<br>');
    } else {
      titleHtml = `${getMemoryAuthor(memory)} 的日记`;
      contentHtml = parseMarkdown(memory.description);
    }

    card.innerHTML = `
                <div class="header">
                    <div class="date">${dateString}</div>
                    <div class="author">${titleHtml}</div>
                </div>
                <div class="content">${contentHtml}</div>
            `;
    bindMemoryDeletion(card, memory, '记录');
    return card;
  }

  function createCountdownCard(countdown) {
    const card = document.createElement('div');
    card.className = 'countdown-card';
    const targetDateString = formatMemoryTarget(countdown.targetDate);

    card.innerHTML = `
                <div class="title">${countdown.description}</div>
                <div class="timer" data-target-date="${countdown.targetDate}">--天--时--分--秒</div>
                <div class="target-date">目标时间: ${targetDateString}</div>
            `;
    bindMemoryDeletion(card, countdown, '约定');
    return card;
  }

  function createDialogMemoryCard(memory, upcoming) {
    const isCountdown = memory.type === 'countdown' && Boolean(memory.targetDate);
    const label = isCountdown ? '约定' : '记录';
    const title = isCountdown ? memory.description : `${getMemoryAuthor(memory)} 的日记`;
    const metadata = isCountdown
      ? `约定时间 · ${formatMemoryTarget(memory.targetDate)}`
      : `记录于 ${new Date(memory.timestamp).toLocaleString('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })}`;
    const card = document.createElement('article');
    card.className = 'memory-dialog-card';
    card.innerHTML = `
      <div class="memory-dialog-heading">
        <span>${isCountdown ? (upcoming ? '约定倒计时' : '约定已达成') : '回忆日记'}</span>
        <button type="button" class="memory-dialog-delete" aria-label="删除${label}" title="删除${label}"><span aria-hidden="true">×</span></button>
      </div>
      <div class="memory-dialog-content">
        <div class="memory-dialog-title"></div>
        <div class="memory-dialog-text"></div>
        <div class="memory-dialog-date"></div>
      </div>
      <div class="memory-dialog-footer">
        <button type="button" class="memory-dialog-details">查看详情</button>
      </div>
    `;
    card.querySelector('.memory-dialog-title').textContent = title;
    card.querySelector('.memory-dialog-date').textContent = metadata;

    const body = card.querySelector('.memory-dialog-text');
    let detailHtml;
    if (isCountdown) {
      body.textContent = upcoming ? '距离约定还有 ' : '我们一起见证了这个约定。';
      if (upcoming) {
        const timer = document.createElement('span');
        timer.className = 'timer';
        timer.dataset.targetDate = memory.targetDate;
        body.append(timer);
      }
      detailHtml = upcoming ? '这个约定还未到期。' : body.textContent;
    } else {
      // Preserve the diary's inline formatting after escaping stored text.
      body.textContent = memory.description ?? '';
      detailHtml = parseMarkdown(body.innerHTML);
      body.innerHTML = detailHtml;
      body.classList.add('memory-dialog-diary-preview');
    }

    bindMemoryDeletion(card, memory, label, card.querySelector('.memory-dialog-delete'));
    card.querySelector('.memory-dialog-details').addEventListener('click', () => {
      showCustomAlert(title, `<span class="memory-dialog-detail-body">${detailHtml}\n\n${metadata}</span>`);
    });
    return card;
  }

  function startAllCountdownTimers(listEl) {
    activeCountdownTimers.forEach(timerId => clearInterval(timerId));
    activeCountdownTimers = [];

    listEl.querySelectorAll('.timer[data-target-date]').forEach(timerEl => {
      const targetTimestamp = parseInt(timerEl.dataset.targetDate);
      let timerId;
      const updateTimer = () => {
        const now = Date.now();
        const distance = targetTimestamp - now;
        if (distance <= 0) {
          timerEl.textContent = '约定达成！';
          clearInterval(timerId);
          const countdownBody = timerEl.closest('.memory-dialog-text');
          if (countdownBody) countdownBody.textContent = timerEl.textContent;
          setTimeout(() => {
            if (listEl.closest('#memories-view.active') && activeCountdownTimers.includes(timerId)) {
              renderMemoriesScreen();
            }
          }, 2000);
          return;
        }
        const days = Math.floor(distance / (1000 * 60 * 60 * 24));
        const hours = Math.floor((distance % (1000 * 60 * 60 * 24)) / (1000 * 60 * 60));
        const minutes = Math.floor((distance % (1000 * 60 * 60)) / (1000 * 60));
        const seconds = Math.floor((distance % (1000 * 60)) / 1000);
        timerEl.textContent = `${days}天 ${hours}时 ${minutes}分 ${seconds}秒`;
      };
      timerId = setInterval(updateTimer, 1000);
      activeCountdownTimers.push(timerId);
      updateTimer();
    });
  }

  window.renderMemoriesScreen = renderMemoriesScreen;
  window.summarizeExistingLongTermMemory = summarizeExistingLongTermMemory;
