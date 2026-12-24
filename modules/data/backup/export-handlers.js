;(function () {
  if (window.EPhoneMobileBackupFiles || window.EPhoneMobileFiles) return;
  function saveBlobWeb(blob, filename) {
    return new Promise(function (resolve, reject) {
      if (window.AndroidBlobBridge && typeof window.AndroidBlobBridge.saveBase64 === 'function') {
        var fr = new FileReader();
        fr.onloadend = function () {
          try {
            var s = String(fr.result || '');
            var i = s.indexOf(',');
            window.AndroidBlobBridge.saveBase64(i >= 0 ? s.substring(i + 1) : s, filename || ('ephone-backup-' + Date.now() + '.zip'), blob.type || 'application/octet-stream');
            resolve();
          } catch (e) { reject(e); }
        };
        fr.onerror = function () { reject(fr.error || new Error('FileReader error')); };
        fr.readAsDataURL(blob);
        return;
      }
      var url = URL.createObjectURL(blob);
      var link = Object.assign(document.createElement('a'), { href: url, download: filename || 'ephone-backup.zip' });
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 5000);
      resolve();
    });
  }
  window.EPhoneMobileFiles = window.streamSaver = {
    saveBlob: saveBlobWeb,
    createWriteStream: function (filename) {
      var chunks = [];
      return new WritableStream({
        write: function (chunk) { chunks.push(chunk); },
        close: function () { return saveBlobWeb(new Blob(chunks), filename); }
      });
    }
  };
})();
  // ============================================================
  // 以下来自 script.js 第二段（原始行范围：54517~55595）
  // ============================================================

  let localBackupExporting = false;

  async function runLocalBackupExport(exportFile) {
    if (localBackupExporting) {
      showToast('已有备份正在导出');
      return false;
    }

    localBackupExporting = true;
    const loading = showToast('正在打包备份…', 'loading');
    try {
      await exportFile();
      if (window.EPhoneMobileBackupFiles) showToast('备份已保存', 'success');
      return true;
    } catch (error) {
      loading?.remove();
      if (window.EPhoneMobileBackupFiles && error?.name === 'AbortError') return false;
      console.error('导出备份失败:', error);
      const message = document.createElement('span');
      message.textContent = error?.message || String(error);
      await showCustomAlert('导出失败', message.innerHTML);
      return false;
    } finally {
      loading?.remove();
      localBackupExporting = false;
    }
  }

  function createLocalBackupStream(filename) {
    const files = window.EPhoneMobileBackupFiles || window.streamSaver;
    if (!files) throw new Error('导出组件未加载，请重新打开应用后重试。');
    return files.createWriteStream(filename);
  }

  async function saveLocalBackupBlob(blob, filename) {
    const files = window.EPhoneMobileBackupFiles || window.EPhoneMobileFiles;
    if (files) {
      await files.saveBlob(blob, filename);
      return;
    }
    const url = URL.createObjectURL(blob);
    const link = Object.assign(document.createElement('a'), { href: url, download: filename });
    link.click();
    URL.revokeObjectURL(url);
  }

  function exportDataAsSlicedZip() {
    return runLocalBackupExport(writeSlicedBackup);
  }

  async function writeSlicedBackup() {
    if (typeof JSZip === 'undefined') throw new Error('ZIP 组件未加载，请重新打开应用后重试。');
    const filename = '330-EPhone-Sliced-Backup-' + new Date().toISOString().split('T')[0] + '.zip';
    const file = createLocalBackupStream(filename);
    try {
      const archive = await createSlicedBackupArchive();
      await archive.pipeTo(file);
    } catch (error) {
      await file.abort(error).catch(() => {});
      throw error;
    }
    if (!window.EPhoneMobileBackupFiles) {
      await showCustomAlert('导出完成', '解压后，在「导入备份文件」中逐个导入包里的文件。情侣空间和部分设置保存在「localStorage.json」里，也请导入。');
    }
  }

  async function createSlicedBackupArchive() {
    const zip = new JSZip();
    const MAX_SLICE_SIZE = 95 * 1024 * 1024;
    let sliceIndex = 1;
    let currentSliceData = {};
    let currentSliceSizeBytes = 0;
    const encoder = new TextEncoder();

    for (const [tableName, table] of Object.entries(getBackupTables())) {
      console.log(`正在打包表: ${tableName}...`);
      const records = await table.toArray();
      const tableData = await Promise.all(records.map(row => encodeBackupRow(tableName, row)));

      if (tableData.length === 0) continue;

      const tableDataString = JSON.stringify(tableData);
      const tableDataSize = encoder.encode(tableDataString).length;


      if (tableDataSize > MAX_SLICE_SIZE) {
        console.warn(`警告：表 "${tableName}" (大小: ${(tableDataSize / 1024 / 1024).toFixed(2)}MB) 单独超过了切片限制。`);


        if (currentSliceSizeBytes > 0) {
          zip.file(`slice_${sliceIndex++}.json`, JSON.stringify({
            version: 4,
            type: 'slice',
            data: currentSliceData
          }));
          currentSliceData = {};
          currentSliceSizeBytes = 0;
        }


        currentSliceData[tableName] = tableData;
        zip.file(`slice_${sliceIndex++}.json`, JSON.stringify({
          version: 4,
          type: 'slice',
          data: currentSliceData
        }));
        currentSliceData = {};
        currentSliceSizeBytes = 0;

        continue;
      }


      if (currentSliceSizeBytes > 0 && (currentSliceSizeBytes + tableDataSize > MAX_SLICE_SIZE)) {
        console.log(`切片 ${sliceIndex} 已满 (大小: ${(currentSliceSizeBytes / 1024 / 1024).toFixed(2)}MB)，正在归档...`);


        zip.file(`slice_${sliceIndex++}.json`, JSON.stringify({
          version: 4,
          type: 'slice',
          data: currentSliceData
        }));


        currentSliceData = {};
        currentSliceSizeBytes = 0;
      }


      currentSliceData[tableName] = tableData;
      currentSliceSizeBytes += tableDataSize;
    }


    if (currentSliceSizeBytes > 0) {
      console.log(`正在归档最后一个切片 ${sliceIndex} (大小: ${(currentSliceSizeBytes / 1024 / 1024).toFixed(2)}MB)...`);
      zip.file(`slice_${sliceIndex}.json`, JSON.stringify({
        version: 4,
        type: 'slice',
        data: currentSliceData
      }));
    }

    const settings = exportBackupStorage();
    if (Object.values(settings).some(values => Object.keys(values).length)) {
      zip.file('localStorage.json', JSON.stringify({
        version: 4,
        type: 'slice',
        data: settings
      }));
    }

    console.log("所有切片已打包，开始流式下载ZIP...");


    const zipStream = zip.generateInternalStream({
      type: "uint8array",
      streamFiles: true
    });


    return new ReadableStream({
      start(controller) {
        zipStream.on('data', (chunk) => {

          if (controller.desiredSize <= 1) zipStream.pause();
          controller.enqueue(chunk);
        }).on('end', () => {

          console.log("ZIP 流生成完毕。");
          controller.close();
        }).on('error', (err) => {

          console.error("JSZip 流错误:", err);
          controller.error(err);
        });
      },
      pull() {
        zipStream.resume();
      },
      cancel() {
        zipStream.pause();
      }
    });


  }

  function exportDataAsStream() {
    return runLocalBackupExport(writeStreamedBackup);
  }

  async function writeStreamedBackup() {
    const filename = '330-EPhone-Full-Backup-Streamed-' + new Date().toISOString().split('T')[0] + '.json';
    const writer = createLocalBackupStream(filename).getWriter();
    const encoder = new TextEncoder();
    const write = text => writer.write(encoder.encode(text));

    try {
      await writeBackupJson(write);
      await writer.close();
    } catch (error) {
      await writer.abort(error).catch(() => {});
      throw error;
    }
  }

  async function writeBackupJson(write, { cloud = false, includeHistory = true } = {}) {
    await write('{\n"version": 3,\n"timestamp": ' + Date.now() + ',\n"data": {\n');
    for (const [tableName, table] of Object.entries(getBackupTables(includeHistory))) {
      await write(JSON.stringify(tableName) + ': [\n');
      let firstRecord = true;
      let lastKey;
      for (;;) {
        const batch = [];
        const records = lastKey === undefined ? table.orderBy(':id') : table.where(':id').above(lastKey);
        await records.limit(32).each((record, cursor) => {
          batch.push(record);
          lastKey = cursor.primaryKey;
        });
        if (batch.length === 0) break;
        for (const record of batch) {
          if (!firstRecord) await write(',\n');
          await write(JSON.stringify(await encodeBackupRow(tableName, record, includeHistory)));
          firstRecord = false;
        }
      }
      await write('\n],\n');
    }
    const { localStorage: couple, browserSettings } = exportBackupStorage(cloud);
    await write('"localStorage": ' + JSON.stringify(couple) + ',\n');
    await write('"browserSettings": ' + JSON.stringify(browserSettings) + '\n}\n}');
  }

  function exportDataAsBlob() {
    return runLocalBackupExport(writeLegacyBackup);
  }

  async function writeLegacyBackup() {
    const backupData = { version: 3, timestamp: Date.now(), data: {} };
    for (const [tableName, table] of Object.entries(getBackupTables())) {
      const records = await table.toArray();
      backupData.data[tableName] = await Promise.all(records.map(row => encodeBackupRow(tableName, row)));
    }
    Object.assign(backupData.data, exportBackupStorage());

    const blob = new Blob([JSON.stringify(backupData, null, 2)], { type: 'application/json' });
    const filename = '330-EPhone-Full-Backup-Legacy-' + new Date().toISOString().split('T')[0] + '.json';
    await saveLocalBackupBlob(blob, filename);
    if (!window.EPhoneMobileBackupFiles && !window.EPhoneMobileFiles) {
      await showCustomAlert('导出成功', '已成功导出所有数据！');
    }
  }

  // 供更新弹窗/崩溃恢复弹窗使用：先选备份方式再导出，避免卡在「正在准备」
  window.ephoneExportBackupFromPopup = async function () {
    if (typeof showChoiceModal !== 'function' || typeof exportDataAsBlob !== 'function') {
      if (typeof showCustomAlert === 'function') {
        await showCustomAlert('无法备份', '导出功能尚未加载完成，请稍候几秒再试。');
      } else {
        alert('导出功能尚未加载完成，请稍候几秒再试。');
      }
      return false;
    }
    // 若从更新弹窗内调用，其 z-index 很高，选择/导出过程弹窗会被挡住，故临时降低直到流程结束
    const updateOverlay = document.getElementById('update-notification-overlay');
    const prevZ = updateOverlay ? updateOverlay.style.zIndex : '';
    if (updateOverlay) updateOverlay.style.zIndex = '10000';
    try {
      const choice = await showChoiceModal('选择备份方式', [
        { text: '分片导出 (推荐，ZIP 包，大数据也稳定)', value: 'slice' },
        { text: '智能导出 (单个大文件，数据大时可能较慢)', value: 'stream' },
        { text: '传统导出 (兼容旧设备，单文件)', value: 'blob' }
      ]);
      if (!choice) return false;
      if (choice === 'slice') return await exportDataAsSlicedZip();
      if (choice === 'stream') return await exportDataAsStream();
      return await exportDataAsBlob();
    } catch (e) {
      console.error('[备份]', e);
      if (typeof showCustomAlert === 'function') {
        await showCustomAlert('备份失败', '导出时出错：' + (e && e.message ? e.message : String(e)));
      } else {
        alert('备份失败：' + (e && e.message ? e.message : String(e)));
      }
      return false;
    } finally {
      if (updateOverlay) updateOverlay.style.zIndex = prevZ || '999999';
    }
  };

