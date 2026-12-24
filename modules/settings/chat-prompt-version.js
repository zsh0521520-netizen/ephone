// 页面单独保存底层聊天提示词版本，沿用现有全局设置记录。
(function () {
  const names = { '330': '330原版', yuan: 'yuan版', custom: '自定义聊天提示词' };
  const boundTriggers = new WeakSet();

  function render() {
    const trigger = document.getElementById('open-chat-prompt-version');
    if (!trigger) return;
    const current = document.getElementById('current-chat-prompt-version');
    current.textContent = names[window.getChatPromptVersion()];
    if (boundTriggers.has(trigger)) return;
    boundTriggers.add(trigger);

    const dialog = document.getElementById('chat-prompt-version-dialog');
    const form = document.getElementById('chat-prompt-version-form');
    const fieldset = form.querySelector('fieldset');
    const options = form.elements.namedItem('chat-prompt-version');
    const customOption = document.getElementById('chat-prompt-version-custom');
    const cancel = document.getElementById('cancel-chat-prompt-version');
    const apply = document.getElementById('save-chat-prompt-version');
    const errorMessage = document.getElementById('chat-prompt-version-error');

    trigger.addEventListener('click', () => {
      if (document.getElementById('save-api-settings-btn').dataset.saving === 'true') return;
      const customEnabled = Boolean(state.globalSettings.customChatPromptEnabled);
      customOption.hidden = !customEnabled;
      customOption.querySelector('input').disabled = !customEnabled;
      options.value = window.getChatPromptVersion();
      errorMessage.hidden = true;
      dialog.showModal();
    });
    cancel.addEventListener('click', () => dialog.close());
    dialog.addEventListener('cancel', event => {
      if (apply.disabled) event.preventDefault();
    });
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (apply.disabled) return;
      const version = options.value;
      if (version === window.getChatPromptVersion()) {
        dialog.close();
        return;
      }

      apply.disabled = true;
      cancel.disabled = true;
      fieldset.disabled = true;
      errorMessage.hidden = true;
      try {
        const changes = { chatPromptVersion: version };
        await db.transaction('rw', db.globalSettings, async () => {
          if (!await db.globalSettings.update('main', changes)) {
            await db.globalSettings.add({ ...state.globalSettings, ...changes });
          }
        });
        Object.assign(state.globalSettings, changes);
        current.textContent = names[version];
        dialog.close();
      } catch (error) {
        console.error('保存底层聊天提示词版本失败', error);
        errorMessage.textContent = '保存失败，请重试。';
        errorMessage.hidden = false;
      } finally {
        fieldset.disabled = false;
        cancel.disabled = false;
        apply.disabled = false;
      }
    });
  }

  window.ChatPromptVersionSettings = { render };
})();
