const ForceUpdater = {
  async checkUpdate() {
    if (window.Capacitor?.getPlatform() === 'ios') {
      return showCustomAlert('EPhone 应用更新', '请在 TestFlight 的 EPhone 页面检查更新。');
    }
    const updater = window.EPhoneUpdater;
    if (!updater) return showCustomAlert('EPhone 应用更新', '暂时无法打开更新功能，请重新打开应用。');

    const dialog = document.getElementById('android-update-dialog');
    if (dialog.open) return;
    const version = document.getElementById('android-update-version');
    const status = document.getElementById('android-update-status');
    const close = document.getElementById('android-update-close');
    const apply = document.getElementById('android-update-apply');
    let busy = false;
    close.onclick = () => dialog.close();
    dialog.oncancel = event => { if (busy) event.preventDefault(); };
    apply.hidden = true;
    apply.disabled = false;
    apply.onclick = null;
    version.textContent = window.EPhoneAndroidVersion?.versionName
      ? '当前 APK 版本 ' + window.EPhoneAndroidVersion.versionName : '';
    status.textContent = '正在检查更新…';
    dialog.showModal();

    try {
      const result = await updater.check();
      if (!dialog.open) return;
      version.textContent = '当前 APK 版本 ' + result.versionName;
      if (!result.kind) {
        status.textContent = result.webRolledBack ? '上一次网页更新没能打开，已恢复可用版本。' : '当前已是最新版本。';
        return;
      }

      const apk = result.kind === 'apk';
      status.textContent = apk
        ? '发现新版安装包 ' + result.targetVersion + '。下载后，请在安卓弹窗里确认安装。'
        : '有新的网页内容。下载完成后，应用会重新打开。';
      apply.textContent = apk ? '下载并安装' : '更新网页内容';
      apply.hidden = false;
      apply.onclick = async () => {
        busy = true;
        apply.disabled = close.disabled = true;
        status.textContent = '正在准备更新…';
        try {
          const outcome = await updater.apply();
          if (outcome.permissionRequired) {
            status.textContent = '请在安卓设置里允许 EPhone 安装应用，然后返回这里再点「下载并安装」。';
          } else if (apk) {
            status.textContent = '请在安卓弹窗里确认安装。';
          } else {
            status.textContent = '正在重新打开应用…';
          }
        } catch (error) {
          status.textContent = error.message || '更新下载失败，请稍后重试。';
        } finally {
          busy = false;
          apply.disabled = close.disabled = false;
        }
      };
    } catch (error) {
      if (dialog.open) status.textContent = error.message || '检查更新失败，请检查网络后重试。';
    }
  },
};
