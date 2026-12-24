(function bindSelfHostedBackup() {
  const settings = document.getElementById('self-hosted-backup-settings');
  if (!settings) return;

  const field = name => settings.querySelector(`#self-hosted-backup-${name}`);
  const storageKey = 'ephone-self-hosted-backup';
  const enabledKey = storageKey + '-enabled';
  const toggle = field('enabled');
  const details = field('details');
  const partSize = 4 * 1024 * 1024;
  const buttons = ['save', 'upload', 'restore'].map(field);
  let saved = null;
  let preference = null;
  try {
    saved = JSON.parse(localStorage.getItem(storageKey));
    preference = localStorage.getItem(enabledKey);
  } catch (_) {}
  let enabled = false;
  let busy = false;
  let timer;
  let retryWhenOnline = false;

  const showStatus = message => { field('status').textContent = message; };
  const lastSuccess = () => saved?.lastSuccess
    ? '上次备份成功：' + new Date(saved.lastSuccess).toLocaleString()
    : '已保存。可以上传或恢复备份。';

  function refreshButtons() {
    toggle.disabled = busy;
    buttons[0].disabled = busy;
    buttons[1].disabled = buttons[2].disabled = busy || !saved;
  }

  function readSettings() {
    const address = field('url').value.trim();
    const token = field('token').value.trim();
    if (!address && !token) return null;
    let url;
    try { url = new URL(address); } catch (_) { throw new Error('请输入完整的服务器地址。'); }
    const localHttp = url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
    if ((url.protocol !== 'https:' && !localHttp) || url.username || url.password || url.search || url.hash) {
      throw new Error('请填写以 https:// 开头的服务器地址。地址中不要带密码、查询参数或跳转片段。');
    }
    if (!/^[A-Za-z0-9_-]{32,128}$/.test(token)) throw new Error('请填写部署时生成的访问密码。');
    const interval = Number(field('interval').value);
    if (!Number.isInteger(interval) || interval < 0 || interval > 1440) {
      throw new Error('自动备份间隔请输入 0 到 1440 之间的整数。');
    }
    return { url: url.href.replace(/\/+$/, '') + '/', token, interval, includeHistory: field('history').checked };
  }

  async function request(config, path, { method = 'GET', body, contentType } = {}) {
    let response;
    try {
      response = await fetch(new URL('v1/' + path, config.url), {
        method, body, cache: 'no-store', credentials: 'omit', redirect: 'error',
        signal: AbortSignal.timeout(180000),
        headers: { Authorization: 'Bearer ' + config.token, ...(contentType && { 'Content-Type': contentType }) }
      });
    } catch (cause) {
      const error = new Error('连不上备份服务器。请检查网络、服务器地址和网页访问权限。', { cause });
      error.retryable = true;
      throw error;
    }
    if (response.ok) return response;
    const messages = {
      401: '访问密码不正确。', 403: '服务器没有允许此 EPhone 网页访问。',
      404: '没有找到备份或备份服务，请检查服务器地址。', 409: '备份不完整，请重新上传。',
      413: '备份超过了服务器允许的大小。', 507: '服务器的存储空间不足。'
    };
    const error = new Error(messages[response.status] || `服务器处理失败（${response.status}）。`);
    error.retryable = response.status >= 500 && response.status !== 507;
    throw error;
  }

  async function uploadRequest(config, path, options) {
    for (let attempt = 1; ; attempt++) {
      try { return await request(config, path, options); }
      catch (error) {
        if (!error.retryable || attempt === 3 || navigator.onLine === false) throw error;
        await new Promise(resolve => setTimeout(resolve, attempt * 1200));
      }
    }
  }

  async function run(message, action, onError) {
    if (!enabled || busy) return;
    busy = true;
    refreshButtons();
    showStatus(message);
    try { await action(); }
    catch (error) {
      showStatus(error.message);
      onError?.(error);
    } finally {
      busy = false;
      refreshButtons();
    }
  }

  function startTimer() {
    clearInterval(timer);
    retryWhenOnline = false;
    if (enabled && saved?.interval > 0) timer = setInterval(() => upload(true), saved.interval * 60000);
  }

  function applyEnabled(preference) {
    enabled = preference === null ? Boolean(saved) : preference === '1';
    toggle.checked = enabled;
    details.hidden = !enabled;
    startTimer();
  }

  toggle.addEventListener('change', () => {
    const preference = toggle.checked ? '1' : '0';
    try { localStorage.setItem(enabledKey, preference); }
    catch (_) {
      toggle.checked = enabled;
      showToast('无法保存自建云备份开关。', 'error');
      return;
    }
    applyEnabled(preference);
  });

  window.addEventListener('storage', event => {
    if (event.key === enabledKey) applyEnabled(event.newValue);
  });

  buttons[0].addEventListener('click', () => run('正在测试连接…', async () => {
    const config = readSettings();
    if (!config) {
      localStorage.removeItem(storageKey);
      saved = null;
      startTimer();
      showStatus('已清除服务器资料。');
      return;
    }
    const response = await request(config, 'status');
    const info = await response.json().catch(() => null);
    if (info?.service !== 'ephone-backup' || info.version !== 1) throw new Error('这个地址未提供兼容的 EPhone 备份服务。');
    if (config.url === saved?.url) config.lastSuccess = saved.lastSuccess;
    localStorage.setItem(storageKey, JSON.stringify(config));
    saved = config;
    startTimer();
    showStatus('连接成功。' + lastSuccess());
  }));

  function upload(automatic = false) {
    if (!enabled || !saved || busy) return;
    if (automatic && navigator.onLine === false && new URL(saved.url).protocol === 'https:') {
      retryWhenOnline = true;
      showStatus('当前没有网络，将在恢复联网后重试。');
      return;
    }
    return run('正在准备备份…', async () => {
      const config = saved;
      if (!automatic && !await showCustomConfirm('上传备份', '将把 EPhone 的备份资料发送到你已保存的服务器。', { confirmText: '开始上传' })) {
        showStatus(lastSuccess());
        return;
      }
      const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
      const encoder = new TextEncoder();
      const buffer = new Uint8Array(partSize);
      let used = 0;
      let parts = 0;
      let size = 0;
      const flush = async () => {
        if (!used) return;
        showStatus(`正在上传第 ${parts + 1} 段备份…`);
        await uploadRequest(config, `backups/${id}/parts/${parts + 1}`, {
          method: 'PUT', body: buffer.subarray(0, used), contentType: 'application/octet-stream'
        });
        size += used;
        used = 0;
        parts++;
      };
      await writeBackupJson(async text => {
        const bytes = encoder.encode(text);
        for (let offset = 0; offset < bytes.length;) {
          const length = Math.min(partSize - used, bytes.length - offset);
          buffer.set(bytes.subarray(offset, offset + length), used);
          used += length;
          offset += length;
          if (used === partSize) await flush();
        }
      }, { cloud: true, includeHistory: config.includeHistory });
      await flush();
      showStatus('正在确认备份完整…');
      await uploadRequest(config, `backups/${id}/complete`, {
        method: 'PUT', contentType: 'application/json', body: JSON.stringify({ parts, size })
      });
      retryWhenOnline = false;
      config.lastSuccess = Date.now();
      try { localStorage.setItem(storageKey, JSON.stringify(config)); } catch (_) {}
      showStatus(lastSuccess());
      if (!automatic) showToast('自建云备份上传成功', 'success');
    }, error => { retryWhenOnline = automatic && error.retryable && navigator.onLine === false; });
  }

  buttons[1].addEventListener('click', () => upload());
  buttons[2].addEventListener('click', () => run('正在读取备份列表…', async () => {
    const config = saved;
    const response = await request(config, 'backups');
    const backups = await response.json();
    if (!backups.length) {
      showStatus('服务器上还没有完整的备份。');
      return;
    }
    const id = await showChoiceModal('请选择要恢复的备份', backups.map(backup => ({
      value: backup.id,
      text: `${new Date(backup.createdAt).toLocaleString()} · ${(backup.size / 1048576).toFixed(1)} MB`
    })));
    if (!id) { showStatus(lastSuccess()); return; }
    showStatus('正在下载备份…');
    const download = await request(config, 'backups/' + encodeURIComponent(id));
    await handleSmartImport(await download.blob());
    showStatus(lastSuccess());
  }));

  window.addEventListener('online', () => { if (retryWhenOnline && saved?.interval) upload(true); });
  if (saved) {
    field('url').value = saved.url;
    field('token').value = saved.token;
    field('interval').value = saved.interval;
    field('history').checked = saved.includeHistory;
    showStatus(lastSuccess());
  }
  refreshButtons();
  applyEnabled(preference);
})();
