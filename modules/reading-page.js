// Text offsets are relative to the current page and exclude reading controls and comments.
(function () {
  function create(units, separator) {
    let text = '';
    const sources = units.map((unit, index) => {
      if (index) text += separator;
      const start = text.length;
      text += unit.text;
      return { ...unit, start, end: text.length };
    });
    let hash = 2166136261;
    for (const char of JSON.stringify(sources.map(({ text, paragraphId, chapterId }) => [text, paragraphId, chapterId]))) {
      hash = Math.imul(hash ^ char.codePointAt(0), 16777619);
    }
    return { text, sources, key: `${text.length}:${hash >>> 0}` };
  }

  function mergeRanges(text, ranges) {
    const merged = [];
    for (const range of [...ranges].sort((a, b) => a.start - b.start)) {
      const last = merged.at(-1);
      if (last && (range.start <= last.end || !text.slice(last.end, range.start).trim())) {
        last.end = Math.max(last.end, range.end);
      } else {
        merged.push({ ...range });
      }
    }
    return merged;
  }

  function excerpt(text, ranges, cutoff = text.length) {
    const result = [];
    let remaining = 2000;
    for (const range of [...ranges].reverse()) {
      let end = Math.min(cutoff, range.end);
      while (end > range.start && /\s/.test(text[end - 1])) end--;
      if (end <= range.start) continue;
      let start = Math.max(range.start, end - remaining);
      if (/^[\uDC00-\uDFFF]$/.test(text[start])) start++;
      if (start === end) continue;
      result.unshift({ start, end });
      remaining -= end - start + 3;
      if (remaining <= 0) break;
    }
    return result;
  }

  function offsetAtBoundary(container, node, offset) {
    const source = (node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement)?.closest('.reading-source');
    if (!source || !container.contains(source)) return null;
    const range = document.createRange();
    range.selectNodeContents(source);
    range.setEnd(node, offset);
    return Number(source.dataset.start) + range.toString().length;
  }

  function selection(container) {
    const selected = window.getSelection();
    if (!selected?.rangeCount || selected.isCollapsed) return null;
    const range = selected.getRangeAt(0);
    const start = offsetAtBoundary(container, range.startContainer, range.startOffset);
    const end = offsetAtBoundary(container, range.endContainer, range.endOffset);
    return start !== null && end !== null && start < end ? { start, end } : null;
  }

  function positionAtPoint(container, x, y) {
    const caret = document.caretPositionFromPoint?.(x, y);
    if (caret) return offsetAtBoundary(container, caret.offsetNode, caret.offset);
    const range = document.caretRangeFromPoint?.(x, y);
    return range ? offsetAtBoundary(container, range.startContainer, range.startOffset) : null;
  }

  function anchorAt(page, end) {
    const source = page.sources.find(unit => unit.start < end && end <= unit.end);
    let start = Math.max(source?.start ?? 0, end - 120);
    if (/^[\uDC00-\uDFFF]$/.test(page.text[start])) start++;
    return { start, end };
  }

  function visibleRanges(container) {
    if (!container?.getClientRects().length || getComputedStyle(container).visibility !== 'visible') return [];
    const bounds = container.getBoundingClientRect();
    const top = Math.max(0, bounds.top + container.clientTop, container.previousElementSibling?.getBoundingClientRect().bottom ?? 0);
    const bottom = Math.min(document.documentElement.clientHeight, bounds.top + container.clientTop + container.clientHeight);
    if (top >= bottom) return [];
    const range = document.createRange();
    const visible = [];

    for (const source of container.querySelectorAll('.reading-source')) {
      const outer = source.getBoundingClientRect();
      if (outer.bottom <= top || outer.top >= bottom) continue;
      let offset = Number(source.dataset.start);
      const walker = document.createTreeWalker(source, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const length = node.length;
        const first = firstIndex(length, index => rectAt(node, index).top >= top - 0.5);
        const end = firstIndex(length, index => rectAt(node, index).bottom > bottom + 0.5);
        if (first < end && node.data.slice(first, end).trim()) visible.push({ start: offset + first, end: offset + end });
        offset += length;
      }
    }
    return visible;

    function rectAt(node, index) {
      range.setStart(node, index);
      range.setEnd(node, index + 1);
      return range.getBoundingClientRect();
    }
  }

  function firstIndex(length, matches) {
    let low = 0;
    let high = length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (matches(middle)) high = middle;
      else low = middle + 1;
    }
    return low;
  }

  function paint(container, page, sent, notes, limit) {
    const sentEnd = sent.at(-1)?.end;
    const sentLastCharacter = lastCharacterStart(page.text, sentEnd);
    const marks = [
      ...sent.map(range => ({ ...range, className: 'reading-char-highlight' })),
      ...notes.map(note => ({ ...note.range, noteId: note.id, className: 'reading-note-highlight' })),
      ...(limit > 0 ? [{ start: lastCharacterStart(page.text, limit), end: limit, className: 'reading-cutoff-highlight' }] : [])
    ];
    const spans = container.querySelectorAll('.reading-source');
    page.sources.forEach(({ start, end, text }, index) => {
      const source = spans[index];
      const overlaps = marks.filter(mark => mark.start < end && mark.end > start);
      if (!overlaps.length) {
        if (source.firstChild?.nodeType !== Node.TEXT_NODE || source.childNodes.length !== 1) source.textContent = text;
        return;
      }
      const points = [start, end, ...overlaps.flatMap(mark => [Math.max(start, mark.start), Math.min(end, mark.end)])];
      if (sentLastCharacter > start && sentLastCharacter < end) points.push(sentLastCharacter);
      const boundaries = [...new Set(points)].sort((a, b) => a - b);
      const children = boundaries.slice(1).map((to, i) => {
        const from = boundaries[i];
        const value = text.slice(from - start, to - start);
        const active = overlaps.filter(mark => mark.start < to && mark.end > from);
        if (!active.length) return document.createTextNode(value);
        const element = document.createElement('mark');
        element.classList.add(...active.map(mark => mark.className));
        element.textContent = value;
        const note = active.findLast(mark => mark.noteId);
        if (note) element.dataset.readingNoteId = note.noteId;
        if (to === sentEnd) element.dataset.readingSentEnd = '';
        return element;
      });
      source.replaceChildren(...children);
    });
  }

  function lastCharacterStart(text, end) {
    return end - (/^[\uDC00-\uDFFF]$/.test(text[end - 1]) ? 2 : 1);
  }

  window.ReadingPage = { create, mergeRanges, excerpt, selection, positionAtPoint, anchorAt, visibleRanges, paint };
})();
