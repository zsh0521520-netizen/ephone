(() => {
  'use strict';

  const WORD = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
  const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
  const OFFICE_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/';
  const CONTENT_TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types';
  const XML = 'http://www.w3.org/XML/1998/namespace';
  const XML_HEADER = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  const MAX_UNPACKED = 32 * 1024 * 1024;
  const MAX_EDITABLE_PARAGRAPHS = 100;
  const all = (element, name) => Array.from(element.getElementsByTagNameNS('*', name));
  const wordNodes = (element, name) => Array.from(element.getElementsByTagNameNS(element.namespaceURI, name));
  const escapeXml = text => text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '').replace(/[&<>]/g,
    char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[char]);

  function parseXml(text) {
    if (/<!DOCTYPE|<!ENTITY/i.test(text)) throw new Error('文件中的 XML 声明不受支持。');
    const document = new DOMParser().parseFromString(text, 'application/xml');
    if (all(document, 'parsererror').length) throw new Error('文件中的 XML 损坏。');
    return document;
  }

  function zipLibrary() {
    if (!window.JSZip) throw new Error('压缩组件尚未加载，请重试。');
    return window.JSZip;
  }

  async function loadZip(blob) {
    const zip = await zipLibrary().loadAsync(await blob.arrayBuffer());
    const entries = Object.values(zip.files);
    if (entries.length > 1200 || entries.reduce((size, entry) => size + (entry._data?.uncompressedSize || 0), 0) > MAX_UNPACKED) {
      throw new Error('文件解压后过大，无法解析。');
    }
    return zip;
  }

  async function readXml(zip, path) {
    const entry = zip.file(path);
    if (!entry) throw new Error('文件缺少 ' + path);
    const text = await new Promise((resolve, reject) => {
      const stream = entry.internalStream('string');
      const parts = [];
      let length = 0;
      stream.on('data', chunk => {
        length += chunk.length;
        if (length > MAX_UNPACKED) {
          stream.pause();
          reject(new Error('文件解压后过大，无法解析。'));
        } else parts.push(chunk);
      });
      stream.on('error', reject);
      stream.on('end', () => resolve(parts.join('')));
      stream.resume();
    });
    return parseXml(text);
  }

  async function wordDocument(blob) {
    const zip = await loadZip(blob);
    const document = await readXml(zip, 'word/document.xml');
    const root = document.documentElement;
    const body = wordNodes(root, 'body')[0];
    if (!body) throw new Error('Word 文件没有正文。');
    const paragraphs = wordNodes(body, 'p');
    return { zip, document, paragraphs };
  }

  function paragraphText(paragraph) {
    return wordNodes(paragraph, 't').filter(node => {
      for (let parent = node.parentElement; parent; parent = parent.parentElement) {
        if (parent.localName === 'p' && parent.namespaceURI === paragraph.namespaceURI) return parent === paragraph;
      }
      return false;
    });
  }

  function editable(paragraph, nodes) {
    return !['fldSimple', 'fldChar', 'instrText', 'drawing', 'pict', 'tab', 'br', 'ins', 'del'].some(tag => wordNodes(paragraph, tag).length)
      && !nodes.some(node => node.parentElement?.localName !== 'r');
  }

  function inTable(paragraph) {
    for (let parent = paragraph.parentElement; parent; parent = parent.parentElement) {
      if (parent.localName === 'tc') return true;
    }
    return false;
  }

  async function readDocx(blob) {
    const { paragraphs } = await wordDocument(blob);
    const lines = [];
    const targets = [];
    let length = 0;
    for (const [index, paragraph] of paragraphs.entries()) {
      const nodes = paragraphText(paragraph);
      const text = nodes.map(node => node.textContent).join('');
      const table = inTable(paragraph);
      if (text.trim() && length < 18000) {
        lines.push(text.slice(0, 18000 - length));
        length += text.length + 1;
      }
      if ((text.trim() || table) && targets.length < MAX_EDITABLE_PARAGRAPHS && editable(paragraph, nodes)) {
        targets.push({ target_id: 'p' + (index + 1), text: text.slice(0, 350), ...(table && { table: true }) });
      }
    }
    if (length > 18000) lines.push('[内容已截断]');
    return { text: lines.join('\n'), targets };
  }

  function setWordText(node, text) {
    node.textContent = text;
    node.setAttributeNS(XML, 'xml:space', 'preserve');
  }

  function replaceWordText(paragraph, nodes, start, end, text) {
    if (!nodes.length) {
      const run = paragraph.ownerDocument.createElementNS(paragraph.namespaceURI, 'w:r');
      const value = paragraph.ownerDocument.createElementNS(paragraph.namespaceURI, 'w:t');
      setWordText(value, text);
      run.append(value);
      paragraph.append(run);
      return;
    }
    let offset = 0;
    let inserted = false;
    for (const node of nodes) {
      const value = node.textContent;
      const next = offset + value.length;
      if (!inserted && (start < next || node === nodes.at(-1))) {
        setWordText(node, value.slice(0, start - offset) + text + value.slice(Math.max(0, end - offset)));
        inserted = true;
      } else if (offset < end && next > start) {
        setWordText(node, value.slice(Math.max(0, end - offset)));
      }
      offset = next;
    }
  }

  async function editDocx(blob, changes) {
    const { zip, document, paragraphs } = await wordDocument(blob);
    for (const change of changes) {
      const paragraph = paragraphs[Number(change.target_id.slice(1)) - 1];
      if (!paragraph) throw new Error('找不到 Word 文件中的位置。');
      const nodes = paragraphText(paragraph);
      if (!editable(paragraph, nodes)) throw new Error('此处包含无法直接修改的 Word 元素。');
      const original = nodes.map(node => node.textContent).join('');
      const start = change.find === undefined ? 0 : original.indexOf(change.find);
      if (start < 0 || (change.find !== undefined && original.indexOf(change.find, start + 1) !== -1)) {
        throw new Error('Word 中待替换的原文没有唯一匹配。');
      }
      const end = change.find === undefined ? original.length : start + change.find.length;
      replaceWordText(paragraph, nodes, start, end, change.text);
    }
    zip.file('word/document.xml', new XMLSerializer().serializeToString(document));
    return zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
  }

  async function createDocx(content) {
    const Zip = zipLibrary();
    const zip = new Zip();
    zip.file('[Content_Types].xml', XML_HEADER + '<Types xmlns="' + CONTENT_TYPES + '">'
      + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
      + '<Default Extension="xml" ContentType="application/xml"/>'
      + '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
      + '</Types>');
    zip.file('_rels/.rels', XML_HEADER + '<Relationships xmlns="' + REL + '">'
      + '<Relationship Id="rId1" Type="' + OFFICE_REL + 'officeDocument" Target="word/document.xml"/></Relationships>');
    const lines = content.split(/\r\n?|\n/).map(line => '<w:p><w:r><w:t xml:space="preserve">'
      + escapeXml(line) + '</w:t></w:r></w:p>');
    zip.file('word/document.xml', XML_HEADER + '<w:document xmlns:w="' + WORD + '"><w:body>'
      + lines.join('') + '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr></w:body></w:document>');
    return zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
  }

  async function readXlsx(blob) {
    const zip = await loadZip(blob);
    const workbook = await readXml(zip, 'xl/workbook.xml');
    const relations = await readXml(zip, 'xl/_rels/workbook.xml.rels');
    const paths = new Map(all(relations, 'Relationship').filter(node => node.getAttribute('TargetMode') !== 'External')
      .map(node => [node.getAttribute('Id'), node.getAttribute('Target')]));
    const shared = zip.file('xl/sharedStrings.xml') ? all(await readXml(zip, 'xl/sharedStrings.xml'), 'si')
      .map(node => all(node, 't').map(value => value.textContent).join('')) : [];
    const output = [];
    let length = 0;
    for (const sheet of all(workbook, 'sheet').slice(0, 12)) {
      const id = Array.from(sheet.attributes).find(attribute => attribute.localName === 'id')?.value;
      const target = paths.get(id);
      if (!target) continue;
      const path = new URL(target, 'https://file.invalid/xl/').pathname.slice(1);
      if (!path.startsWith('xl/worksheets/') || !zip.file(path)) continue;
      output.push('【工作表：' + sheet.getAttribute('name') + '】');
      const cells = all(await readXml(zip, path), 'c');
      for (const cell of cells) {
        const type = cell.getAttribute('t');
        const value = all(cell, 'v')[0]?.textContent;
        const content = type === 's' ? shared[Number(value)] : type === 'inlineStr'
          ? all(cell, 't').map(node => node.textContent).join('') : value;
        const formula = all(cell, 'f')[0]?.textContent;
        if (content == null && !formula) continue;
        const line = cell.getAttribute('r') + ' ' + (formula ? '=' + formula + ' → ' : '') + (content ?? '');
        output.push(line.slice(0, 18000 - length));
        length += line.length + 1;
        if (length >= 18000) return output.join('\n') + '\n[内容已截断]';
      }
    }
    return output.join('\n');
  }

  async function listZip(blob) {
    const zip = await loadZip(blob);
    return Object.values(zip.files).filter(entry => !entry.dir).slice(0, 60).map(entry => entry.name).join('\n');
  }

  async function createWebsiteZip(files) {
    if (!Array.isArray(files) || files.length > 30 || !files.some(file => file?.path === 'index.html')) {
      throw new Error('网页项目需要包含 index.html，最多 30 个文件。');
    }
    const Zip = zipLibrary();
    const zip = new Zip();
    const names = new Set();
    let total = 0;
    for (const file of files) {
      const name = file?.path;
      if (typeof name !== 'string' || !/^(?:[\w-]+\/)*[\w.-]+\.(html|htm|css|js|mjs|json|txt|md|svg)$/i.test(name)
          || names.has(name.toLowerCase()) || typeof file.content !== 'string') {
        throw new Error('网页项目里的文件名或内容无效。');
      }
      total += file.content.length;
      if (total > 180000) throw new Error('网页项目源码超过 18 万字符。');
      names.add(name.toLowerCase());
      zip.file(name, file.content);
    }
    return zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
  }

  window.ChatFileFormats = { readDocx, editDocx, createDocx, readXlsx, listZip, createWebsiteZip };
})();
