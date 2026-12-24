(function () {
  'use strict';

  function positiveInteger(value, fallback) {
    const number = Number(value);
    return Number.isSafeInteger(number) && number > 0 ? number : fallback;
  }

  function config(chat) {
    const value = chat?.settings?.shortTermMemorySwitch;
    return {
      enabled: value?.enabled === true,
      threshold: positiveInteger(value?.threshold, 1),
      after: positiveInteger(value?.after, 100)
    };
  }

  // Count saved summary records, never the facts/items inside a record or mounted chats.
  function count(chat) {
    if (chat?.isGroup && chat.settings?.groupMemoryMode === 'independent') {
      return Object.values(chat.groupMemory?.members || {}).reduce(
        (total, member) => total + (Array.isArray(member.longTermMemory) ? member.longTermMemory.filter(Boolean).length : 0), 0);
    }
    return Array.isArray(chat?.longTermMemory) ? chat.longTermMemory.filter(Boolean).length : 0;
  }

  function effectiveLimit(chat) {
    const rule = config(chat);
    return rule.enabled && count(chat) >= rule.threshold
      ? rule.after
      : positiveInteger(chat?.settings?.maxMemory, 10);
  }

  function formChat(chat) {
    const element = id => document.getElementById(id);
    return {
      ...chat,
      settings: {
        ...chat.settings,
        maxMemory: positiveInteger(element('max-memory')?.value, 10),
        shortTermMemorySwitch: {
          enabled: element('short-term-memory-switch-toggle')?.checked === true,
          threshold: positiveInteger(element('short-term-memory-switch-threshold')?.value, 1),
          after: positiveInteger(element('short-term-memory-switch-after')?.value, 100)
        }
      }
    };
  }

  function load(chat) {
    const toggle = document.getElementById('short-term-memory-switch-toggle');
    if (!toggle) return;
    const rule = config(chat);
    const threshold = document.getElementById('short-term-memory-switch-threshold');
    const after = document.getElementById('short-term-memory-switch-after');
    toggle.checked = rule.enabled;
    threshold.value = rule.threshold;
    after.value = rule.after;
    const refresh = () => {
      document.getElementById('short-term-memory-switch-options').hidden = !toggle.checked;
      const draft = formChat(chat);
      document.getElementById('short-term-memory-switch-status').textContent =
        `当前有 ${count(chat)} 条长期记忆，短期记忆将使用 ${effectiveLimit(draft)} 条（保存后生效）。`;
    };
    toggle.onchange = refresh;
    threshold.oninput = refresh;
    after.oninput = refresh;
    document.getElementById('max-memory').addEventListener('input', refresh, { signal: replaceFormListener() });
    refresh();
  }

  let formController;
  function replaceFormListener() {
    formController?.abort();
    formController = new AbortController();
    return formController.signal;
  }

  function save(chat) {
    chat.settings.shortTermMemorySwitch = config(formChat(chat));
  }

  window.ShortTermMemory = { config, count, effectiveLimit, formChat, load, save };
})();
