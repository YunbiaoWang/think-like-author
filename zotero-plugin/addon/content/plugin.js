/* global Zotero, Services, Components, ChromeUtils, IOUtils, PathUtils, fetch, TextDecoder,
   setTimeout, clearTimeout, setInterval, clearInterval, pluginID, pluginVersion */

(function () {
  "use strict";

  const XHTML = "http://www.w3.org/1999/xhtml";
  const PREF_PREFIX = "extensions.zotero.think-like-author.";
  const PANE_ID = "think-like-author-section";
  const MENU_ID = "think-like-author-item-menu";
  const STYLE_ID = "tla-zotero-styles";
  const FTL_FILE = "think-like-author.ftl";
  const DEFAULT_BRIDGE_URL = "http://127.0.0.1:17420";
  const BRIDGE_PROTOCOL = 2;
  const HEALTH_TIMEOUT_MS = 2500;
  const HEALTH_CACHE_MS = 4000;
  const BRIDGE_START_TIMEOUT_MS = 15000;

  const BACKENDS = [
    ["claude", "Claude Code"],
    ["agy", "Antigravity (agy)"],
    ["codex", "Codex"],
  ];

  const MODE_LABELS = {
    mode1: "开始分步复盘（Mode 1）",
    mode1_full: "一次讲完这篇论文（Mode 1 全文）",
    mode2: "开始决策闯关（Mode 2）",
  };

  // ---------- Small helpers ----------

  function getPref(name, fallback = "") {
    try {
      return Services.prefs.getStringPref(PREF_PREFIX + name, fallback);
    } catch {
      return fallback;
    }
  }

  function setPref(name, value) {
    try {
      Services.prefs.setStringPref(PREF_PREFIX + name, String(value));
    } catch (e) {
      Zotero.logError(e);
    }
  }

  function debug(msg) {
    Zotero.debug(`[ThinkLikeAuthor] ${msg}`);
  }

  /** Compare dotted version strings: negative when a is older than b. */
  function compareVersions(a, b) {
    const pa = String(a).split(".").map((n) => parseInt(n, 10) || 0);
    const pb = String(b).split(".").map((n) => parseInt(n, 10) || 0);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      const diff = (pa[i] || 0) - (pb[i] || 0);
      if (diff) return diff;
    }
    return 0;
  }

  function el(doc, tag, className, text) {
    const node = doc.createElementNS(XHTML, tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  // ---------- Markdown: one parser, two emitters (sidebar DOM / Zotero note HTML) ----------

  const INLINE_RE =
    /(`[^`\n]+`)|(\*\*\*[^*\n]+?\*\*\*)|(\*\*[^\n]+?\*\*)|(\*[^*\s][^*\n]*?\*)|(\[[^\]\n]{1,400}\]\(https?:\/\/[^\s)]{1,2000}\))/g;

  function parseInline(text) {
    const tokens = [];
    let last = 0;
    let match;
    INLINE_RE.lastIndex = 0;
    while ((match = INLINE_RE.exec(text)) !== null) {
      if (match.index > last) tokens.push({ t: "text", v: text.slice(last, match.index) });
      const tok = match[0];
      if (match[1]) {
        tokens.push({ t: "code", v: tok.slice(1, -1) });
      } else if (match[2]) {
        tokens.push({ t: "strong", children: [{ t: "em", children: [{ t: "text", v: tok.slice(3, -3) }] }] });
      } else if (match[3]) {
        tokens.push({ t: "strong", children: parseInlineNested(tok.slice(2, -2)) });
      } else if (match[4]) {
        tokens.push({ t: "em", children: parseInlineNested(tok.slice(1, -1)) });
      } else if (match[5]) {
        const m = tok.match(/^\[([^\]]+)\]\((.+)\)$/);
        tokens.push({ t: "link", v: m[1], href: m[2] });
      }
      last = match.index + tok.length;
    }
    if (last < text.length) tokens.push({ t: "text", v: text.slice(last) });
    return tokens;
  }

  function parseInlineNested(text) {
    const saved = INLINE_RE.lastIndex;
    const tokens = parseInline(text);
    INLINE_RE.lastIndex = saved;
    return tokens;
  }

  const RE_FENCE = /^\s*```/;
  const RE_HR = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;
  const RE_HEADING = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/;
  const RE_QUOTE = /^\s*>/;
  const RE_UL = /^\s*[-*+]\s+/;
  const RE_OL = /^\s*\d{1,9}[.)]\s+/;
  const RE_LIST_ITEM = /^\s*(?:[-*+]|(\d{1,9})[.)])\s+(.*)$/;
  const RE_TABLE_SEP = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

  function splitTableRow(line) {
    let s = line.trim();
    if (s.startsWith("|")) s = s.slice(1);
    if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
    // "\|" is a literal pipe inside a cell
    return s.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));
  }

  /** A header row followed by a delimiter row with the same number of cells. */
  function isTableStart(lines, i) {
    return (
      lines[i].includes("|") &&
      i + 1 < lines.length &&
      RE_TABLE_SEP.test(lines[i + 1]) &&
      splitTableRow(lines[i]).length === splitTableRow(lines[i + 1]).length
    );
  }

  function indentWidth(line) {
    let n = 0;
    for (const ch of line) {
      if (ch === " ") n++;
      else if (ch === "\t") n += 4;
      else break;
    }
    return n;
  }

  /**
   * Parse the list that starts at lines[start]. Items may be separated by blank lines, text
   * indented under an item continues it, and items indented under an item form a nested list.
   * Returns the list block and the index of the first line after it.
   */
  function parseList(lines, start) {
    const base = indentWidth(lines[start]);
    const firstNumber = lines[start].match(RE_LIST_ITEM)[1];
    const ordered = firstNumber !== undefined;
    const block = { type: ordered ? "ol" : "ul", start: ordered ? Number(firstNumber) : 1, items: [] };
    let i = start;
    while (i < lines.length) {
      let j = i;
      while (j < lines.length && !lines[j].trim()) j++;
      if (j >= lines.length) break;
      const line = lines[j];
      const indent = indentWidth(line);
      const m = line.match(RE_LIST_ITEM);
      const deeper = indent >= base + 2;
      // After a blank line, only another item or indented text still belongs to this list
      if (j > i && !(m ? indent >= base : deeper)) break;
      if (m && !deeper) {
        if (indent < base || (m[1] !== undefined) !== ordered) break;
        block.items.push({ text: m[2], children: [] });
        i = j + 1;
      } else if (deeper && block.items.length) {
        const item = block.items[block.items.length - 1];
        if (m) {
          const nested = parseList(lines, j);
          item.children.push(nested.block);
          i = nested.next;
        } else {
          item.text += "\n" + line.trim();
          i = j + 1;
        }
      } else {
        break;
      }
    }
    return { block, next: i };
  }

  function isBlockStart(lines, i) {
    const line = lines[i];
    return (
      RE_FENCE.test(line) ||
      RE_HR.test(line) ||
      RE_HEADING.test(line) ||
      RE_QUOTE.test(line) ||
      RE_UL.test(line) ||
      RE_OL.test(line) ||
      isTableStart(lines, i)
    );
  }

  function parseBlocks(mdText) {
    const lines = String(mdText || "").replace(/\r\n?/g, "\n").split("\n");
    const blocks = [];
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];

      if (RE_FENCE.test(line)) {
        const code = [];
        i++;
        while (i < lines.length && !RE_FENCE.test(lines[i])) {
          code.push(lines[i]);
          i++;
        }
        i++;
        blocks.push({ type: "code", text: code.join("\n") });
        continue;
      }

      if (!line.trim()) {
        i++;
        continue;
      }

      if (RE_HR.test(line)) {
        blocks.push({ type: "hr" });
        i++;
        continue;
      }

      const heading = line.match(RE_HEADING);
      if (heading) {
        blocks.push({ type: "h", level: heading[1].length, text: heading[2] });
        i++;
        continue;
      }

      if (isTableStart(lines, i)) {
        const header = splitTableRow(line);
        const rows = [];
        i += 2;
        while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
          rows.push(splitTableRow(lines[i]));
          i++;
        }
        blocks.push({ type: "table", header, rows });
        continue;
      }

      if (RE_QUOTE.test(line)) {
        const quote = [];
        while (i < lines.length && RE_QUOTE.test(lines[i])) {
          quote.push(lines[i].replace(/^\s*>\s?/, ""));
          i++;
        }
        blocks.push({ type: "quote", lines: quote });
        continue;
      }

      if (RE_UL.test(line) || RE_OL.test(line)) {
        const list = parseList(lines, i);
        blocks.push(list.block);
        i = list.next;
        continue;
      }

      const para = [];
      while (i < lines.length && lines[i].trim() && !isBlockStart(lines, i)) {
        para.push(lines[i]);
        i++;
      }
      if (para.length) {
        blocks.push({ type: "p", lines: para });
      } else {
        // Defensive: never loop forever on an unclassified line
        blocks.push({ type: "p", lines: [line] });
        i++;
      }
    }
    return blocks;
  }

  // --- DOM emitter

  function appendInline(doc, parent, tokens) {
    for (const tok of tokens) {
      if (tok.t === "text") {
        parent.appendChild(doc.createTextNode(tok.v));
      } else if (tok.t === "code") {
        parent.appendChild(el(doc, "code", "tla-inline-code", tok.v));
      } else if (tok.t === "strong" || tok.t === "em") {
        const node = el(doc, tok.t);
        appendInline(doc, node, tok.children);
        parent.appendChild(node);
      } else if (tok.t === "link") {
        const a = el(doc, "span", "tla-link", tok.v);
        a.setAttribute("role", "link");
        a.setAttribute("title", tok.href);
        a.dataset.href = tok.href;
        parent.appendChild(a);
      }
    }
  }

  function appendInlineLines(doc, parent, lines) {
    lines.forEach((line, idx) => {
      if (idx > 0) parent.appendChild(el(doc, "br"));
      appendInline(doc, parent, parseInline(line));
    });
  }

  function appendList(doc, parent, block) {
    const list = el(doc, block.type, "tla-list");
    if (block.type === "ol" && block.start !== 1) list.setAttribute("start", String(block.start));
    for (const item of block.items) {
      const li = el(doc, "li");
      appendInlineLines(doc, li, item.text.split("\n"));
      for (const child of item.children) appendList(doc, li, child);
      list.appendChild(li);
    }
    parent.appendChild(list);
  }

  function renderMarkdownToNode(doc, container, mdText) {
    const frag = doc.createDocumentFragment();
    for (const block of parseBlocks(mdText)) {
      if (block.type === "code") {
        const pre = el(doc, "pre", "tla-code-block");
        pre.appendChild(el(doc, "code", null, block.text));
        frag.appendChild(pre);
      } else if (block.type === "hr") {
        frag.appendChild(el(doc, "hr", "tla-hr"));
      } else if (block.type === "h") {
        const h = el(doc, "div", `tla-h tla-h${Math.min(block.level, 4)}`);
        h.setAttribute("role", "heading");
        appendInline(doc, h, parseInline(block.text));
        frag.appendChild(h);
      } else if (block.type === "quote") {
        const bq = el(doc, "blockquote", "tla-quote");
        appendInlineLines(doc, bq, block.lines);
        frag.appendChild(bq);
      } else if (block.type === "ul" || block.type === "ol") {
        appendList(doc, frag, block);
      } else if (block.type === "table") {
        const wrap = el(doc, "div", "tla-table-wrap");
        const table = el(doc, "table", "tla-table");
        const thead = el(doc, "thead");
        const htr = el(doc, "tr");
        for (const cell of block.header) {
          const th = el(doc, "th");
          appendInline(doc, th, parseInline(cell));
          htr.appendChild(th);
        }
        thead.appendChild(htr);
        table.appendChild(thead);
        const tbody = el(doc, "tbody");
        for (const row of block.rows) {
          const tr = el(doc, "tr");
          for (const cell of row) {
            const td = el(doc, "td");
            appendInline(doc, td, parseInline(cell));
            tr.appendChild(td);
          }
          tbody.appendChild(tr);
        }
        table.appendChild(tbody);
        wrap.appendChild(table);
        frag.appendChild(wrap);
      } else {
        const p = el(doc, "p", "tla-p");
        appendInlineLines(doc, p, block.lines);
        frag.appendChild(p);
      }
    }
    container.replaceChildren(frag);
  }

  // --- Zotero note HTML emitter

  function inlineToHtml(tokens) {
    return tokens
      .map((tok) => {
        if (tok.t === "text") return escapeHtml(tok.v);
        if (tok.t === "code") return `<code>${escapeHtml(tok.v)}</code>`;
        if (tok.t === "strong") return `<strong>${inlineToHtml(tok.children)}</strong>`;
        if (tok.t === "em") return `<em>${inlineToHtml(tok.children)}</em>`;
        if (tok.t === "link") return `<a href="${escapeHtml(tok.href)}">${escapeHtml(tok.v)}</a>`;
        return "";
      })
      .join("");
  }

  function linesToHtml(lines) {
    return lines.map((line) => inlineToHtml(parseInline(line))).join("<br/>");
  }

  function listToHtml(block) {
    const items = block.items
      .map((item) => `<li>${linesToHtml(item.text.split("\n"))}${item.children.map(listToHtml).join("")}</li>`)
      .join("");
    const start = block.type === "ol" && block.start !== 1 ? ` start="${block.start}"` : "";
    return `<${block.type}${start}>${items}</${block.type}>`;
  }

  function markdownToNoteHtml(mdText, noteTitle) {
    const parts = [];
    if (noteTitle) parts.push(`<h1>${escapeHtml(noteTitle)}</h1>`);
    for (const block of parseBlocks(mdText)) {
      if (block.type === "code") {
        parts.push(`<pre>${escapeHtml(block.text)}</pre>`);
      } else if (block.type === "hr") {
        parts.push("<hr/>");
      } else if (block.type === "h") {
        const lvl = Math.min(block.level + 1, 6);
        parts.push(`<h${lvl}>${inlineToHtml(parseInline(block.text))}</h${lvl}>`);
      } else if (block.type === "quote") {
        parts.push(`<blockquote><p>${linesToHtml(block.lines)}</p></blockquote>`);
      } else if (block.type === "ul" || block.type === "ol") {
        parts.push(listToHtml(block));
      } else if (block.type === "table") {
        const head = block.header.map((c) => `<th>${inlineToHtml(parseInline(c))}</th>`).join("");
        const rows = block.rows
          .map((r) => `<tr>${r.map((c) => `<td>${inlineToHtml(parseInline(c))}</td>`).join("")}</tr>`)
          .join("");
        parts.push(`<table><tbody><tr>${head}</tr>${rows}</tbody></table>`);
      } else {
        parts.push(`<p>${linesToHtml(block.lines)}</p>`);
      }
    }
    return `<div data-schema-version="9">${parts.join("\n")}</div>`;
  }

  // ---------- Where Node.js may be installed ----------

  function compareVersionNames(a, b) {
    const pa = a.replace(/^v/, "").split(".").map((n) => parseInt(n, 10) || 0);
    const pb = b.replace(/^v/, "").split(".").map((n) => parseInt(n, 10) || 0);
    for (let i = 0; i < 3; i++) {
      if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
    }
    return 0;
  }

  /**
   * Folders to look for node in, in order: PATH, then the usual install locations. Zotero
   * started from the Dock, Finder or a desktop launcher does not see the PATH that ~/.zshrc or
   * ~/.bashrc sets up, so Homebrew, nvm, fnm, volta and friends are listed explicitly.
   * `listDir(dir)` resolves to the names inside a folder ([] when it does not exist).
   */
  async function nodeCandidateDirs({ isWin, getEnv, home, join, listDir }) {
    const dirs = (getEnv("PATH") || "").split(isWin ? ";" : ":").map((d) => d.trim().replace(/^"|"$/g, ""));
    if (isWin) {
      const localAppData = getEnv("LOCALAPPDATA");
      for (const base of [getEnv("ProgramFiles"), getEnv("ProgramFiles(x86)"), localAppData && join(localAppData, "Programs")]) {
        if (base) dirs.push(join(base, "nodejs"));
      }
      for (const v of ["NVM_SYMLINK", "NVM_HOME", "VOLTA_HOME", "FNM_MULTISHELL_PATH"]) {
        if (getEnv(v)) dirs.push(getEnv(v));
      }
      return dirs.filter(Boolean);
    }

    dirs.push("/opt/homebrew/bin", "/usr/local/bin", "/home/linuxbrew/.linuxbrew/bin", "/opt/local/bin", "/snap/bin", "/usr/bin");
    if (home) {
      dirs.push(join(getEnv("VOLTA_HOME") || join(home, ".volta"), "bin"));
      const fnmRoots = [getEnv("FNM_DIR"), join(home, ".local", "share", "fnm"), join(home, "Library", "Application Support", "fnm")].filter(Boolean);
      for (const root of fnmRoots) dirs.push(join(root, "aliases", "default", "bin"));
      const versioned = [[join(getEnv("NVM_DIR") || join(home, ".nvm"), "versions", "node"), ["bin"]]];
      for (const root of fnmRoots) versioned.push([join(root, "node-versions"), ["installation", "bin"]]);
      for (const [root, tail] of versioned) {
        let names = [];
        try {
          names = (await listDir(root)).filter((n) => /^v?\d+\./.test(n));
        } catch {}
        // Newest installed version first
        for (const name of names.sort(compareVersionNames).reverse()) dirs.push(join(root, name, ...tail));
      }
      dirs.push(join(home, ".local", "bin"), join(home, "n", "bin"));
      dirs.push(join(home, ".asdf", "shims"), join(home, ".local", "share", "mise", "shims"), join(home, ".nodenv", "shims"));
    }
    return dirs.filter(Boolean);
  }

  // ---------- Stylesheet (Zotero design tokens, light & dark) ----------

  const CSS_TEXT = `
.tla-root {
  --tla-border: var(--fill-quarternary, rgba(128,128,128,0.25));
  --tla-soft: var(--fill-quinary, rgba(128,128,128,0.1));
  --tla-surface: var(--material-background, Field);
  --tla-muted: var(--fill-secondary, GrayText);
  --tla-accent: var(--accent-blue, #4072e5);
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 4px 0 8px 0;
  min-width: 0;
  line-height: 1.5;
  color: var(--fill-primary, inherit);
}
.tla-root * { box-sizing: border-box; }
.tla-topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  flex-wrap: wrap;
}
.tla-status {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1 1 120px;
  font-size: 0.9em;
  color: var(--tla-muted);
}
.tla-status-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tla-dot {
  flex: 0 0 auto;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--fill-tertiary, #999);
}
.tla-dot.ok { background: var(--accent-green, #39bf68); }
.tla-dot.busy { background: var(--accent-yellow, #faa700); animation: tla-pulse 1.2s ease-in-out infinite; }
.tla-dot.err { background: var(--accent-red, #db2c3a); }
@keyframes tla-pulse { 50% { opacity: 0.35; } }
.tla-controls {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.tla-select, .tla-btn, .tla-textarea {
  appearance: none;
  -moz-appearance: none;
  font: inherit;
  margin: 0;
  color: var(--fill-primary, inherit);
}
.tla-select-wrap { position: relative; display: inline-flex; }
.tla-select-wrap::after {
  content: "";
  position: absolute;
  inset-inline-end: 8px;
  top: 50%;
  width: 5px;
  height: 5px;
  margin-top: -5px;
  border-inline-end: 1.5px solid var(--tla-muted);
  border-bottom: 1.5px solid var(--tla-muted);
  transform: rotate(45deg);
  pointer-events: none;
}
.tla-select {
  font-size: 0.9em;
  min-height: 24px;
  padding: 2px 22px 2px 8px;
  border-radius: 5px;
  border: 1px solid var(--tla-border);
  background-color: var(--tla-surface);
}
.tla-btn {
  font-size: 0.92em;
  min-height: 24px;
  min-width: 0;
  padding: 3px 10px;
  border-radius: 5px;
  border: 1px solid var(--tla-border);
  background: var(--tla-surface);
  cursor: default;
  white-space: nowrap;
}
.tla-btn:hover:not(:disabled) { background: var(--tla-soft); }
.tla-btn:active:not(:disabled) { background: var(--fill-quarternary, rgba(128,128,128,0.2)); }
.tla-btn:disabled { opacity: 0.5; }
.tla-btn:focus-visible, .tla-select:focus-visible, .tla-textarea:focus-visible {
  outline: 2px solid var(--color-focus-search, var(--tla-accent));
  outline-offset: 0;
}
.tla-btn-primary, .tla-btn-primary:hover:not(:disabled), .tla-btn-primary:active:not(:disabled) {
  background: var(--tla-accent);
  border-color: transparent;
  color: var(--accent-white, #fff);
  font-weight: 600;
}
.tla-btn-primary:hover:not(:disabled) { filter: brightness(1.08); }
.tla-btn-sm { font-size: 0.85em; min-height: 20px; padding: 1px 7px; }
.tla-paper {
  font-size: 0.9em;
  padding: 6px 8px;
  border-radius: 6px;
  background: var(--tla-soft);
  color: var(--tla-muted);
  overflow-wrap: anywhere;
}
.tla-paper-title { color: var(--fill-primary, inherit); font-weight: 600; }
.tla-paper.warn .tla-paper-meta { color: var(--accent-orange, #c77700); }
.tla-starters, .tla-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.tla-chat {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-height: 96px;
  max-height: min(40vh, 420px);
  overflow-y: auto;
  padding: 2px;
  scrollbar-width: thin;
}
.tla-empty {
  padding: 10px;
  border-radius: 6px;
  border: 1px dashed var(--tla-border);
  font-size: 0.92em;
  color: var(--tla-muted);
}
.tla-msg {
  padding: 7px 10px;
  border-radius: 8px;
  overflow-wrap: anywhere;
  -moz-user-select: text;
  user-select: text;
}
.tla-msg-user {
  align-self: flex-end;
  max-width: 92%;
  white-space: pre-wrap;
  background: color-mix(in srgb, var(--tla-accent) 16%, transparent);
  border: 1px solid color-mix(in srgb, var(--tla-accent) 30%, transparent);
}
.tla-msg-assistant {
  background: var(--tla-surface);
  border: 1px solid var(--tla-border);
}
.tla-msg-assistant.err { border-color: color-mix(in srgb, var(--accent-red, #db2c3a) 55%, transparent); }
.tla-typing { color: var(--tla-muted); font-size: 0.92em; }
.tla-msg-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  margin-top: 6px;
  padding-top: 5px;
  border-top: 1px solid var(--tla-soft);
  -moz-user-select: none;
  user-select: none;
}
.tla-msg-tag { font-size: 0.85em; color: var(--tla-muted); }
.tla-msg-actions { display: flex; gap: 5px; }
.tla-h { margin: 8px 0 4px 0; font-weight: 700; line-height: 1.35; }
.tla-h1 { font-size: 1.15em; }
.tla-h2 { font-size: 1.08em; }
.tla-h3, .tla-h4 { font-size: 1em; }
.tla-content > :first-child { margin-top: 0; }
.tla-content > :last-child { margin-bottom: 0; }
.tla-p { margin: 5px 0; }
.tla-list { margin: 4px 0 6px 0; padding-inline-start: 20px; }
.tla-list li { margin: 2px 0; }
.tla-quote {
  margin: 6px 0;
  padding: 4px 8px;
  border-inline-start: 3px solid var(--tla-accent);
  background: color-mix(in srgb, var(--tla-accent) 7%, transparent);
  border-radius: 0 4px 4px 0;
}
.tla-inline-code, .tla-code-block {
  font-family: ui-monospace, "Cascadia Mono", Consolas, Menlo, monospace;
  font-size: 0.9em;
  background: var(--tla-soft);
}
.tla-inline-code { padding: 1px 4px; border-radius: 4px; }
.tla-code-block {
  padding: 6px 8px;
  border-radius: 6px;
  overflow-x: auto;
  margin: 6px 0;
  white-space: pre;
}
.tla-hr { border: none; border-top: 1px solid var(--tla-border); margin: 8px 0; }
.tla-link { color: var(--tla-accent); text-decoration: underline; cursor: pointer; }
.tla-table-wrap { overflow-x: auto; margin: 6px 0; }
.tla-table { border-collapse: collapse; font-size: 0.92em; }
.tla-table th, .tla-table td { border: 1px solid var(--tla-border); padding: 3px 6px; text-align: start; vertical-align: top; }
.tla-table th { background: var(--tla-soft); font-weight: 600; }
.tla-composer { display: flex; flex-direction: column; gap: 6px; }
.tla-textarea {
  width: 100%;
  min-height: 56px;
  max-height: 180px;
  resize: vertical;
  padding: 6px 8px;
  border-radius: 6px;
  border: 1px solid var(--tla-border);
  background: var(--tla-surface);
  line-height: 1.45;
}
.tla-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  flex-wrap: wrap;
}
.tla-toast { font-size: 0.9em; min-height: 1.4em; color: var(--accent-green, #2ea8e5); overflow-wrap: anywhere; }
.tla-toast.err { color: var(--accent-red, #db2c3a); }
[hidden].tla-btn, .tla-root [hidden] { display: none !important; }
`;

  const STYLE_VERSION = String(pluginVersion || "dev");

  function ensureStyles(doc) {
    let style = doc.getElementById(STYLE_ID);
    if (style) {
      // A stylesheet left behind by an earlier plugin version must not win
      if (style.dataset.version !== STYLE_VERSION) {
        style.textContent = CSS_TEXT;
        style.dataset.version = STYLE_VERSION;
      }
      return;
    }
    style = el(doc, "style");
    style.id = STYLE_ID;
    style.dataset.version = STYLE_VERSION;
    style.textContent = CSS_TEXT;
    doc.documentElement.appendChild(style);
  }

  // ---------- Conversation store (one per paper + backend, shared by every pane showing it) ----------

  class Conversation {
    constructor(paperKey, backend) {
      this.paperKey = paperKey;
      this.backend = backend;
      this.messages = [];
      this.running = false;
      this.status = "";
      this.startedAt = 0;
      this.loaded = false;
      this.abortCtrl = null;
      this.listeners = new Set();
    }

    emit(type) {
      for (const listener of [...this.listeners]) {
        try {
          listener(type);
        } catch (e) {
          Zotero.logError(e);
        }
      }
    }
  }

  // ---------- Main Controller ----------

  const ThinkLikeAuthor = {
    pluginID: pluginID || "think-like-author@yunbiaowang.github.io",
    version: pluginVersion || "",
    sectionID: null,
    menuID: null,
    bridgeProc: null,
    bridgeLogTail: "",
    bridgeStarting: null,
    bridgeToken: null,
    notifierID: null,
    notifyTimer: null,
    bridge: { kind: "unknown", text: "检测本地桥接...", health: null, checkedAt: 0 },
    healthInFlight: null,
    views: new Map(), // section body element -> view
    conversations: new Map(), // `${paperKey}::${backend}` -> Conversation
    shuttingDown: false,

    get bridgeUrl() {
      return (getPref("bridgeUrl", DEFAULT_BRIDGE_URL) || DEFAULT_BRIDGE_URL).replace(/\/+$/, "");
    },

    /** Port named in the bridgeUrl setting, so an auto-started bridge listens where requests go. */
    get bridgePort() {
      const m = /^https?:\/\/[^/:]+:(\d{1,5})(?:\/|$)/i.exec(this.bridgeUrl);
      return m ? m[1] : "";
    },

    get backend() {
      const val = getPref("backend", "claude");
      return BACKENDS.some(([id]) => id === val) ? val : "claude";
    },

    set backend(val) {
      setPref("backend", val);
    },

    // ---------- Lifecycle ----------

    async startup({ id }) {
      if (id) this.pluginID = id;
      this.shuttingDown = false;
      for (const win of Zotero.getMainWindows()) {
        this.injectFTL(win);
      }
      this.registerSection();
      this.registerMenus();
      this.registerNotifier();
      debug(`Plugin ${this.version} started`);
    },

    async onMainWindowLoad(win) {
      this.injectFTL(win);
    },

    async onMainWindowUnload(win) {
      for (const [body, view] of [...this.views]) {
        if (body.ownerDocument === win.document) {
          view.destroy();
          this.views.delete(body);
        }
      }
    },

    async shutdown() {
      this.shuttingDown = true;
      if (this.sectionID) {
        try {
          Zotero.ItemPaneManager.unregisterSection(this.sectionID);
        } catch {}
        this.sectionID = null;
      }
      if (this.menuID) {
        try {
          Zotero.MenuManager.unregisterMenu(this.menuID);
        } catch {}
        this.menuID = null;
      }
      if (this.notifierID) {
        try {
          Zotero.Notifier.unregisterObserver(this.notifierID);
        } catch {}
        this.notifierID = null;
      }
      if (this.notifyTimer) clearTimeout(this.notifyTimer);
      this.notifyTimer = null;
      for (const conv of this.conversations.values()) {
        this.stopRun(conv);
      }
      for (const view of this.views.values()) {
        view.destroy();
      }
      this.views.clear();
      this.conversations.clear();

      for (const win of Zotero.getMainWindows()) {
        try {
          const doc = win.document;
          doc.getElementById(STYLE_ID)?.remove();
          // Zotero drops an unregistered menu from the item context menu only the next time it
          // builds that menu, and the build fails on an entry whose strings are gone. Take the
          // entries out before the .ftl link, or right-clicking an item stops working.
          for (const node of doc.querySelectorAll('[data-l10n-id^="tla-"]')) node.remove();
          doc.querySelector(`link[rel="localization"][href="${FTL_FILE}"]`)?.remove();
        } catch {}
      }

      // Only stop a bridge this plugin started itself
      const proc = this.bridgeProc;
      if (proc) {
        this.bridgeProc = null;
        try {
          await Promise.race([this.api("/shutdown", { method: "POST", body: {} }), delay(800)]);
        } catch {}
        try {
          await proc.kill(500);
        } catch {}
      }
    },

    /**
     * The item pane re-renders a section only when the selected item changes. Attachments
     * added, downloaded or removed for the item on screen would otherwise leave stale PDF info.
     */
    registerNotifier() {
      this.notifierID = Zotero.Notifier.registerObserver(
        {
          notify: (event, type) => {
            if (type !== "item" || this.shuttingDown) return;
            if (this.notifyTimer) clearTimeout(this.notifyTimer);
            this.notifyTimer = setTimeout(() => {
              this.notifyTimer = null;
              for (const view of this.views.values()) view.refreshPaper();
            }, 400);
          },
        },
        ["item"],
        "think-like-author"
      );
    },

    injectFTL(win) {
      try {
        win?.MozXULElement?.insertFTLIfNeeded(FTL_FILE);
      } catch (e) {
        Zotero.logError(e);
      }
    },

    // ---------- Bridge: HTTP ----------

    _fetchEnv() {
      const win = Zotero.getMainWindow();
      return {
        fetchFn: win ? win.fetch.bind(win) : fetch,
        AbortCtl: win ? win.AbortController : null,
      };
    },

    async _fetchHealth() {
      const { fetchFn, AbortCtl } = this._fetchEnv();
      const ctrl = AbortCtl ? new AbortCtl() : null;
      const timer = ctrl ? setTimeout(() => ctrl.abort(), HEALTH_TIMEOUT_MS) : null;
      try {
        const res = await fetchFn(`${this.bridgeUrl}/health`, { signal: ctrl?.signal, cache: "no-store" });
        if (!res.ok) return null;
        const data = await res.json();
        return data?.ok ? data : null;
      } catch {
        return null;
      } finally {
        if (timer) clearTimeout(timer);
      }
    },

    /** Check bridge health (deduplicated, briefly cached) and publish the result to every pane. */
    async refreshBridge(force = false) {
      if (!force && this.bridge.kind !== "unknown" && Date.now() - this.bridge.checkedAt < HEALTH_CACHE_MS) {
        return this.bridge.health;
      }
      if (this.healthInFlight) return this.healthInFlight;
      this.healthInFlight = (async () => {
        const health = await this._fetchHealth();
        if (!health) {
          this.bridgeToken = null;
          this.setBridgeState("down", "本地桥接未启动（首次提问时会自动启动）", null);
        } else if ((health.protocol || 1) !== BRIDGE_PROTOCOL) {
          this.setBridgeState("stale", `检测到旧版桥接 v${health.version || "?"}，提问时会自动更新`, health);
        } else {
          this.setBridgeState("ok", "桥接就绪", health);
        }
        return health;
      })();
      try {
        return await this.healthInFlight;
      } finally {
        this.healthInFlight = null;
      }
    },

    setBridgeState(kind, text, health) {
      this.bridge = { kind, text, health, checkedAt: Date.now() };
      for (const view of this.views.values()) {
        view.onBridgeChange();
      }
    },

    async _loadToken(health) {
      const file = health?.tokenFile;
      if (!file) throw new Error("桥接没有提供访问令牌文件，请更新 bridge/server.mjs。");
      // Whatever answers on the port names this file; only ever read a bridge token file
      if (PathUtils.filename(file) !== ".bridge-token") {
        throw new Error(`端口上的服务给出的令牌文件不是 .bridge-token：${file}`);
      }
      this.bridgeToken = (await IOUtils.readUTF8(file)).trim();
      return this.bridgeToken;
    },

    /** Authenticated request to the bridge. Re-reads the token once if the bridge restarted. */
    async api(path, { method = "GET", body, signal } = {}) {
      const { fetchFn } = this._fetchEnv();
      const send = async () => {
        if (!this.bridgeToken) {
          const health = this.bridge.health || (await this.refreshBridge(true));
          if (!health) throw new Error("本地桥接未启动");
          await this._loadToken(health);
        }
        const headers = { "X-TLA-Token": this.bridgeToken };
        if (body !== undefined) headers["Content-Type"] = "application/json";
        return fetchFn(`${this.bridgeUrl}${path}`, {
          method,
          headers,
          signal,
          cache: "no-store",
          body: body !== undefined ? JSON.stringify(body) : undefined,
        });
      };
      let res = await send();
      if (res.status === 401) {
        this.bridgeToken = null;
        await this.refreshBridge(true);
        res = await send();
      }
      return res;
    },

    // ---------- Bridge: auto-start ----------

    async findBridgeScript() {
      const configured = getPref("bridgeScript", "").trim();
      const homeDir = Services.dirsvc.get("Home", Components.interfaces.nsIFile).path;
      const rel = ["skills", "think-like-author", "zotero-plugin", "bridge", "server.mjs"];
      const candidates = [
        configured,
        PathUtils.join(homeDir, ".agents", ...rel),
        PathUtils.join(homeDir, ".claude", ...rel),
        PathUtils.join(homeDir, ".codex", ...rel),
      ].filter(Boolean);

      for (const p of candidates) {
        try {
          if (await IOUtils.exists(p)) return p;
        } catch {}
      }
      return null;
    },

    async findNode(Subprocess) {
      const exists = async (p) => {
        try {
          return Boolean(p) && PathUtils.isAbsolute(p) && (await IOUtils.exists(p));
        } catch {
          return false;
        }
      };

      const configured = getPref("nodePath", "").trim();
      if (configured) {
        if (await exists(configured)) return configured;
        throw new Error(`配置项 nodePath 指向的文件不存在：${configured}`);
      }

      try {
        const hit = await Subprocess.pathSearch(Zotero.isWin ? "node.exe" : "node");
        if (hit) return hit;
      } catch {}

      // pathSearch gives up on the first malformed PATH entry, so scan PATH defensively too
      const exe = Zotero.isWin ? "node.exe" : "node";
      let home = "";
      try {
        home = Services.dirsvc.get("Home", Components.interfaces.nsIFile).path;
      } catch {}
      const dirs = await nodeCandidateDirs({
        isWin: Zotero.isWin,
        getEnv: (name) => Services.env.get(name),
        home,
        join: (...parts) => PathUtils.join(...parts),
        listDir: async (dir) => ((await IOUtils.exists(dir)) ? (await IOUtils.getChildren(dir)).map((p) => PathUtils.filename(p)) : []),
      });
      for (const dir of dirs) {
        if (!dir) continue;
        try {
          if (!PathUtils.isAbsolute(dir)) continue;
          const candidate = PathUtils.join(dir, exe);
          if (await exists(candidate)) return candidate;
        } catch {}
      }
      throw new Error(
        "没有找到 Node.js。请安装 Node.js 18+，或在「设置 → 高级 → 配置编辑器」里把 extensions.zotero.think-like-author.nodePath 设为 node 可执行文件的完整路径。"
      );
    },

    async _waitForPortFree(ms) {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        if (!(await this._fetchHealth())) return true;
        await delay(250);
      }
      return false;
    },

    /** Make sure a bridge with the expected protocol is listening; start or replace it when needed. */
    async ensureBridgeRunning() {
      let health = await this.refreshBridge(true);
      if (health && (health.protocol || 1) === BRIDGE_PROTOCOL) return health;
      if (this.bridgeStarting) return this.bridgeStarting;

      this.bridgeStarting = (async () => {
        if (health) {
          // An outdated bridge owns the port: ask it to stop, or stop the one we started
          debug(`Replacing outdated bridge v${health.version}`);
          try {
            await this.api("/shutdown", { method: "POST", body: {} });
          } catch {}
          if (this.bridgeProc) {
            try {
              await this.bridgeProc.kill(500);
            } catch {}
            this.bridgeProc = null;
          }
          if (!(await this._waitForPortFree(3000))) {
            throw new Error(
              `端口上还运行着旧版桥接（v${health.version || "0.1.x"}，进程 ${health.pid || "?"}）。请关闭旧的 start-bridge 窗口或结束该 node 进程后重试。`
            );
          }
          this.bridgeToken = null;
        }

        const scriptPath = await this.findBridgeScript();
        if (!scriptPath) {
          throw new Error(
            "没有找到桥接脚本 bridge/server.mjs。请确认 think-like-author skill 位于 ~/.agents/skills/ 下，或在配置编辑器里设置 extensions.zotero.think-like-author.bridgeScript。"
          );
        }

        const { Subprocess } = ChromeUtils.importESModule("resource://gre/modules/Subprocess.sys.mjs");
        const nodeBin = await this.findNode(Subprocess);

        this.setBridgeState("starting", "正在启动本地桥接...", null);
        debug(`Starting bridge: ${nodeBin} ${scriptPath}`);
        this.bridgeLogTail = "";
        const port = this.bridgePort;
        const proc = await Subprocess.call({
          command: nodeBin,
          arguments: [scriptPath],
          workdir: PathUtils.parent(scriptPath),
          stderr: "stdout",
          environment: port ? { TLA_BRIDGE_PORT: port } : {},
          environmentAppend: true,
        });
        if (this.shuttingDown) {
          // The plugin was disabled while the bridge was starting: do not leave it behind
          try {
            await proc.kill(500);
          } catch {}
          throw new Error("插件已停用");
        }
        this.bridgeProc = proc;

        // Keep draining the pipe so the bridge can never block on a full buffer
        (async () => {
          try {
            let chunk;
            while ((chunk = await proc.stdout.readString())) {
              this.bridgeLogTail = (this.bridgeLogTail + chunk).slice(-3000);
              debug(`bridge: ${chunk.trimEnd()}`);
            }
          } catch {}
        })();

        let exitCode = null;
        proc.wait().then((result) => {
          exitCode = result?.exitCode ?? -1;
          if (this.bridgeProc === proc) {
            this.bridgeProc = null;
            if (!this.shuttingDown) this.refreshBridge(true);
          }
        });

        const deadline = Date.now() + BRIDGE_START_TIMEOUT_MS;
        while (Date.now() < deadline) {
          await delay(250);
          const h = await this._fetchHealth();
          if (h && (h.protocol || 1) === BRIDGE_PROTOCOL) {
            await this._loadToken(h);
            this.setBridgeState("ok", "桥接就绪", h);
            return h;
          }
          if (exitCode !== null) {
            const tail = this.bridgeLogTail.trim().split("\n").slice(-3).join(" ");
            throw new Error(`桥接进程启动后退出（退出码 ${exitCode}）${tail ? "：" + tail : ""}`);
          }
        }
        throw new Error("本地桥接启动超时。可以双击 zotero-plugin/start-bridge.bat 手动启动并查看日志。");
      })();

      try {
        return await this.bridgeStarting;
      } catch (e) {
        await this.refreshBridge(true);
        throw e;
      } finally {
        this.bridgeStarting = null;
      }
    },

    // ---------- Paper context & notes ----------

    isPdf(att) {
      return Boolean(
        att?.isAttachment?.() &&
          (att.attachmentContentType === "application/pdf" || /\.pdf$/i.test(String(att.attachmentFilename || att.attachmentPath || "")))
      );
    },

    isSupportedItem(item) {
      if (!item) return false;
      if (item.isRegularItem?.()) return true;
      return this.isPdf(item);
    },

    async resolvePaperContext(item) {
      if (!this.isSupportedItem(item)) return null;
      const parentItem = item.isRegularItem() ? item : item.parentItem || item;

      const candidates = [];
      if (this.isPdf(item)) candidates.push(item);
      if (parentItem.isRegularItem?.()) {
        try {
          const best = await parentItem.getBestAttachment();
          if (best && this.isPdf(best)) candidates.push(best);
        } catch {}
        for (const attID of parentItem.getAttachments()) {
          const att = Zotero.Items.get(attID);
          if (att && this.isPdf(att)) candidates.push(att);
        }
      }

      let pdfPath = "";
      for (const att of candidates) {
        try {
          const p = await att.getFilePathAsync();
          if (p) {
            pdfPath = p;
            break;
          }
        } catch {}
      }

      const field = (name) => {
        try {
          return parentItem.getField(name) || "";
        } catch {
          return "";
        }
      };
      const creators = parentItem.isRegularItem?.() ? parentItem.getCreators() : [];
      const authors = creators
        .slice(0, 6)
        .map((c) => [c.firstName, c.lastName].filter(Boolean).join(" ") || c.name || "")
        .filter(Boolean)
        .join(", ");

      return {
        parentItem,
        paperKey: `${parentItem.libraryID}-${parentItem.key}`,
        title: field("title") || (pdfPath ? PathUtils.filename(pdfPath) : ""),
        year: field("year") || field("date"),
        authors,
        abstract: field("abstractNote"),
        pdfPath,
        pdfName: pdfPath ? PathUtils.filename(pdfPath) : "",
        hasPdfAttachment: candidates.length > 0,
      };
    },

    async saveChildNote(parentItem, markdown, titleSuffix = "") {
      if (!parentItem) throw new Error("没有选中文献");
      const library = Zotero.Libraries.get(parentItem.libraryID);
      if (library && !library.editable) throw new Error("这个文库是只读的，无法写入笔记");

      const paperTitle = parentItem.getField("title") || "Paper";
      const header = titleSuffix ? `Think Like Author · ${titleSuffix} — ${paperTitle}` : `Think Like Author — ${paperTitle}`;

      const note = new Zotero.Item("note");
      note.libraryID = parentItem.libraryID;
      if (parentItem.isRegularItem()) {
        note.parentItemID = parentItem.id;
      } else if (parentItem.parentItemID) {
        note.parentItemID = parentItem.parentItemID;
      }
      note.setNote(markdownToNoteHtml(markdown, header));
      note.addTag("think-like-author");
      if (!note.parentItemID) {
        // Standalone PDF: notes cannot hang under an attachment, so link the two instead
        note.addRelatedItem(parentItem);
      }
      await note.saveTx();
      if (!note.parentItemID) {
        parentItem.addRelatedItem(note);
        await parentItem.saveTx({ skipDateModifiedUpdate: true });
      }
      return note;
    },

    // ---------- Conversations ----------

    getConversation(paperKey, backend) {
      const key = `${paperKey}::${backend}`;
      let conv = this.conversations.get(key);
      if (!conv) {
        conv = new Conversation(paperKey, backend);
        this.conversations.set(key, conv);
      }
      return conv;
    },

    /**
     * Saved transcript of a conversation: asked from the bridge when it is running, otherwise
     * read straight from the bridge's sessions.json so history shows before the bridge starts.
     * Returns null when neither source is available.
     */
    async _fetchSavedMessages(conv) {
      const clean = (list) => (Array.isArray(list) ? list.map((m) => ({ role: m.role, content: String(m.content ?? "") })) : []);
      if (this.bridge.kind === "ok") {
        const q = `itemKey=${encodeURIComponent(conv.paperKey)}&backend=${encodeURIComponent(conv.backend)}`;
        const res = await this.api(`/session?${q}`);
        if (!res.ok) return null;
        return clean((await res.json()).messages);
      }
      const script = await this.findBridgeScript();
      if (!script) return null;
      const file = PathUtils.join(PathUtils.parent(script), "sessions.json");
      if (!(await IOUtils.exists(file))) return [];
      const store = JSON.parse(await IOUtils.readUTF8(file));
      return clean(store?.[`${conv.paperKey}::${conv.backend}`]?.messages);
    },

    /** Load the saved transcript into a conversation once per plugin session. */
    async loadSession(conv) {
      if (conv.loaded || conv.loading) return;
      conv.loading = true;
      try {
        const saved = await this._fetchSavedMessages(conv);
        if (saved && !conv.loaded) {
          // Saved turns come first; anything already on screen is newer
          conv.messages = [...saved, ...conv.messages];
          conv.loaded = true;
          conv.emit("messages");
        }
      } catch (e) {
        debug(`loadSession failed: ${e}`);
      } finally {
        conv.loading = false;
      }
    },

    stopRun(conv) {
      if (conv.abortCtrl) {
        try {
          conv.abortCtrl.abort();
        } catch {}
      }
    },

    async resetConversation(conv) {
      this.stopRun(conv);
      conv.messages = [];
      conv.loaded = true;
      conv.emit("messages");
      // With no bridge running, the saved session is cleared by the next request instead
      conv.pendingReset = true;
      try {
        if (this.bridge.kind === "ok") {
          const res = await this.api("/session/reset", { method: "POST", body: { itemKey: conv.paperKey, backend: conv.backend } });
          if (res.ok) conv.pendingReset = false;
        }
      } catch (e) {
        debug(`reset failed: ${e}`);
      }
    },

    /**
     * Run one turn. The stream belongs to the conversation, so it keeps going when the user
     * selects another item, switches tabs, or collapses the section.
     */
    async startRun(conv, paper, { mode = "ask", message = "", reset = false } = {}) {
      if (conv.running || !paper) return;
      message = String(message || "").trim();

      conv.running = true;
      conv.startedAt = Date.now();
      conv.status = "连接本地桥接...";
      if (conv.pendingReset) reset = true;
      if (reset) {
        conv.messages = [];
      } else if (!conv.loaded) {
        await this.loadSession(conv);
      }
      // A failed turn never reached the saved session, so it leaves the transcript here too
      conv.messages = conv.messages.filter((m) => !m.failed);
      const userMsg = { role: "user", content: message || MODE_LABELS[mode] || "请介绍这篇论文" };
      const assistantMsg = { role: "assistant", content: "", live: true };
      conv.messages.push(userMsg, assistantMsg);
      conv.loaded = true;
      conv.emit("messages");

      const { AbortCtl } = this._fetchEnv();
      conv.abortCtrl = AbortCtl ? new AbortCtl() : null;
      const signal = conv.abortCtrl?.signal;
      let failure = null;

      try {
        await this.ensureBridgeRunning();
        if (signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });

        conv.status = `正在调用 ${conv.backend}...`;
        conv.emit("status");

        const res = await this.api("/chat", {
          method: "POST",
          signal,
          body: {
            itemKey: conv.paperKey,
            title: paper.title,
            authors: paper.authors,
            year: paper.year,
            pdfPath: paper.pdfPath,
            abstract: paper.abstract,
            backend: conv.backend,
            mode,
            message,
            reset,
          },
        });

        if (!res.ok) {
          let detail = await res.text();
          try {
            detail = JSON.parse(detail).error || detail;
          } catch {}
          throw new Error(detail || `桥接返回错误 (${res.status})`);
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder("utf-8");
        let buf = "";
        let finished = false;

        const processBlock = (block) => {
          let evName = "message";
          const dataLines = [];
          for (const line of block.split(/\r?\n/)) {
            if (line.startsWith("event:")) evName = line.slice(6).trim();
            else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
          }
          if (!dataLines.length) return; // heartbeat comment
          let payload;
          try {
            payload = JSON.parse(dataLines.join("\n"));
          } catch {
            return;
          }
          if (evName === "status" && payload.text) {
            conv.status = payload.text;
            conv.emit("status");
          } else if (evName === "delta" && payload.text) {
            assistantMsg.content += payload.text;
            conv.emit("delta");
          } else if (evName === "done") {
            if (payload.fullText && !assistantMsg.content.trim()) assistantMsg.content = payload.fullText;
            finished = true;
          } else if (evName === "error") {
            throw new Error(payload.message || "CLI 返回错误");
          }
        };

        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const blocks = buf.split(/\r?\n\r?\n/);
          buf = blocks.pop() ?? "";
          for (const b of blocks) {
            if (b.trim()) processBlock(b);
          }
        }
        if (buf.trim()) processBlock(buf);
        if (!finished) throw new Error("与桥接的连接中断，回复不完整");
        conv.pendingReset = false;
      } catch (err) {
        failure = err;
      }

      delete assistantMsg.live;
      conv.abortCtrl = null;
      conv.running = false;
      conv.status = "";

      if (failure) {
        const aborted = failure.name === "AbortError" || signal?.aborted;
        if (aborted) {
          if (assistantMsg.content.trim()) {
            assistantMsg.partial = true;
          } else {
            conv.messages.splice(conv.messages.indexOf(assistantMsg) - 1, 2);
          }
          conv.lastError = null;
        } else {
          let msg = String(failure.message || failure);
          const bridgeVersion = this.bridge.health?.version;
          if (bridgeVersion && this.version && compareVersions(bridgeVersion, this.version) < 0) {
            msg += `\n本地桥接脚本是 v${bridgeVersion}，插件是 v${this.version}。请把 think-like-author skill 目录更新到最新版，然后重启 Zotero。`;
          }
          debug(`Run failed: ${msg}`);
          conv.lastError = msg;
          if (assistantMsg.content.trim()) {
            assistantMsg.partial = true;
          } else {
            assistantMsg.content = `调用失败：${msg}`;
            assistantMsg.error = true;
            // Nothing was saved for this turn: mark the pair so it can be retried and is
            // dropped from the transcript, the follow-up chips and saved notes
            assistantMsg.failed = userMsg.failed = true;
            assistantMsg.retry = { mode, message, reset };
          }
        }
      } else {
        conv.lastError = null;
      }
      conv.emit("finished");
      if (failure && this.bridge.kind !== "ok") this.refreshBridge(true);
    },

    // ---------- Reveal the section in the active item pane ----------

    async revealSection(win, { focusInput = false } = {}) {
      try {
        let container = null;
        if (win.Zotero_Tabs?.selectedType === "library") {
          const itemPane = win.ZoteroPane?.itemPane;
          if (!itemPane) return false;
          if (itemPane.collapsed) itemPane.collapsed = false;
          container = itemPane.querySelector("item-details");
        } else {
          const contextPane = win.ZoteroContextPane;
          if (contextPane?.collapsed) contextPane.collapsed = false;
          container = contextPane?.sidenav?.container;
        }
        const pane = container?.getPane?.(this.sectionID);
        if (!pane || pane.hidden) return false;
        pane.open = true;
        try {
          await container.scrollToPane(this.sectionID, "smooth");
        } catch {
          pane.scrollIntoView({ block: "start" });
        }
        if (focusInput) {
          for (const [body, view] of this.views) {
            if (pane.contains(body)) view.focusInput();
          }
        }
        return true;
      } catch (e) {
        Zotero.logError(e);
        return false;
      }
    },

    confirmDiscard(win, conv) {
      if (!conv.messages.some((m) => !m.failed)) return true;
      return Services.prompt.confirm(
        win,
        "Think Like Author",
        "这会清空这篇论文当前的对话并重新开始。需要保留的话，请先点「整段对话存入笔记」。\n\n确定重新开始吗？"
      );
    },

    // ---------- Section & context menu registration ----------

    registerSection() {
      const self = this;
      const icon16 = "chrome://think-like-author/content/icon.svg";
      this.sectionID = Zotero.ItemPaneManager.registerSection({
        paneID: PANE_ID,
        pluginID: this.pluginID,
        header: {
          l10nID: "tla-section-header",
          icon: icon16,
        },
        sidenav: {
          l10nID: "tla-section-sidenav",
          icon: "chrome://think-like-author/content/sidenav.svg",
          darkIcon: "chrome://think-like-author/content/sidenav-dark.svg",
        },
        onInit({ doc, body }) {
          self.injectFTL(doc.defaultView);
          ensureStyles(doc);
          self.views.set(body, self.createSidebarView(doc, body));
        },
        onDestroy({ body }) {
          const view = self.views.get(body);
          if (view) {
            view.destroy();
            self.views.delete(body);
          }
        },
        onItemChange({ item, setEnabled }) {
          setEnabled(self.isSupportedItem(item));
        },
        onRender({ doc, body, item }) {
          ensureStyles(doc);
          let view = self.views.get(body);
          if (!view) {
            view = self.createSidebarView(doc, body);
            self.views.set(body, view);
          }
          view.bind(item);
        },
      });
      if (!this.sectionID) {
        Zotero.logError(new Error("[ThinkLikeAuthor] Zotero.ItemPaneManager.registerSection() rejected the section options"));
      }
    },

    registerMenus() {
      const self = this;
      // Zotero 7 has no custom menu API; the item pane section works without it
      if (!Zotero.MenuManager?.registerMenu) return;

      const trigger = async (mode, context) => {
        const win = Zotero.getMainWindow();
        const items = context?.items?.length ? context.items : win?.ZoteroPane?.getSelectedItems?.() || [];
        const item = items.find((it) => self.isSupportedItem(it));
        if (!win || !item) return;

        const paper = await self.resolvePaperContext(item);
        if (!paper) return;
        const conv = self.getConversation(paper.paperKey, self.backend);

        if (mode === "ask") {
          await self.revealSection(win, { focusInput: true });
          return;
        }
        if (conv.running) {
          await self.revealSection(win);
          return;
        }
        if (!self.confirmDiscard(win, conv)) return;
        self.revealSection(win);
        self.startRun(conv, paper, { mode, reset: true });
      };

      const item = (l10nID, mode) => ({
        menuType: "menuitem",
        l10nID,
        onCommand: (_event, context) => {
          trigger(mode, context).catch((e) => Zotero.logError(e));
        },
      });

      this.menuID = Zotero.MenuManager.registerMenu({
        menuID: MENU_ID,
        pluginID: this.pluginID,
        target: "main/library/item",
        menus: [
          {
            menuType: "submenu",
            l10nID: "tla-menu-root",
            icon: "chrome://think-like-author/content/icon.svg",
            onShowing: (_event, context) => {
              const items = context?.items || [];
              context.setVisible(items.length === 1 && self.isSupportedItem(items[0]));
            },
            menus: [
              item("tla-menu-mode1", "mode1"),
              item("tla-menu-mode1-full", "mode1_full"),
              item("tla-menu-mode2", "mode2"),
              item("tla-menu-ask", "ask"),
            ],
          },
        ],
      });
    },

    // ---------- Sidebar view (one per item pane instance; renders a shared Conversation) ----------

    createSidebarView(doc, body) {
      const self = this;
      const win = doc.defaultView;

      const root = el(doc, "div", "tla-root");
      body.replaceChildren(root);

      // Status row + backend selector
      const topbar = el(doc, "div", "tla-topbar");
      const statusWrap = el(doc, "div", "tla-status");
      const statusDot = el(doc, "span", "tla-dot");
      const statusText = el(doc, "span", "tla-status-text");
      statusWrap.append(statusDot, statusText);

      const controls = el(doc, "div", "tla-controls");
      const startBridgeBtn = el(doc, "button", "tla-btn tla-btn-sm", "启动桥接");
      startBridgeBtn.hidden = true;
      const backendSelect = el(doc, "select", "tla-select");
      backendSelect.title = "选择本地 AI CLI";
      for (const [val, label] of BACKENDS) {
        const opt = el(doc, "option", null, label);
        opt.value = val;
        backendSelect.appendChild(opt);
      }
      backendSelect.value = self.backend;
      const selectWrap = el(doc, "span", "tla-select-wrap");
      selectWrap.appendChild(backendSelect);
      const resetBtn = el(doc, "button", "tla-btn tla-btn-sm", "新对话");
      controls.append(startBridgeBtn, selectWrap, resetBtn);
      topbar.append(statusWrap, controls);

      // Paper info
      const paperBox = el(doc, "div", "tla-paper");
      const paperTitle = el(doc, "div", "tla-paper-title");
      const paperMeta = el(doc, "div", "tla-paper-meta");
      paperBox.append(paperTitle, paperMeta);

      // Starter buttons
      const starters = el(doc, "div", "tla-starters");
      const btnMode1 = el(doc, "button", "tla-btn tla-btn-primary", "分步复盘 (Mode 1)");
      btnMode1.title = "代入作者，分 4 步讲清这篇论文是怎么想出来的";
      const btnMode1Full = el(doc, "button", "tla-btn", "一次讲完");
      btnMode1Full.title = "一次输出完整的 4 阶段复盘";
      const btnMode2 = el(doc, "button", "tla-btn", "决策闯关 (Mode 2)");
      btnMode2.title = "在每个研究决策点先让你选，再揭晓作者的做法";
      starters.append(btnMode1, btnMode1Full, btnMode2);

      const chatBox = el(doc, "div", "tla-chat");

      const chipsRow = el(doc, "div", "tla-chips");
      const chipContinue = el(doc, "button", "tla-btn tla-btn-sm", "继续下一步");
      const chipPlain = el(doc, "button", "tla-btn tla-btn-sm", "用大白话再讲一遍");
      const chipCracks = el(doc, "button", "tla-btn tla-btn-sm", "这篇有什么硬伤？");
      chipsRow.append(chipContinue, chipPlain, chipCracks);

      const composer = el(doc, "div", "tla-composer");
      const textarea = el(doc, "textarea", "tla-textarea");
      textarea.placeholder = "直接提问这篇论文，或回复「继续」推进下一步（Enter 发送，Shift+Enter 换行）";
      textarea.rows = 3;
      const footer = el(doc, "div", "tla-footer");
      const saveAllBtn = el(doc, "button", "tla-btn", "整段对话存入笔记");
      const sendWrap = el(doc, "div", "tla-controls");
      const stopBtn = el(doc, "button", "tla-btn", "停止");
      const sendBtn = el(doc, "button", "tla-btn tla-btn-primary", "发送");
      sendWrap.append(stopBtn, sendBtn);
      footer.append(saveAllBtn, sendWrap);
      const toast = el(doc, "div", "tla-toast");
      composer.append(textarea, footer, toast);

      root.append(topbar, paperBox, starters, chatBox, chipsRow, composer);

      const runButtons = [btnMode1, btnMode1Full, btnMode2, chipContinue, chipPlain, chipCracks, sendBtn];

      const view = {
        destroyed: false,
        item: null,
        paper: null,
        conv: null,
        bindToken: 0,
        liveNode: null,
        liveTimer: null,
        tickTimer: null,
        toastTimer: null,
        convListener: null,

        // --- status & toast

        showToast(text, isError = false) {
          toast.className = isError ? "tla-toast err" : "tla-toast";
          toast.textContent = text || "";
          if (this.toastTimer) clearTimeout(this.toastTimer);
          this.toastTimer = text && !isError ? setTimeout(() => (toast.textContent = ""), 5000) : null;
        },

        renderStatus() {
          if (this.destroyed) return;
          const conv = this.conv;
          const bridge = self.bridge;
          let kind;
          let text;
          if (conv?.running) {
            const secs = Math.max(0, Math.round((Date.now() - conv.startedAt) / 1000));
            kind = "busy";
            text = `${conv.status || "处理中..."} · ${secs}s`;
          } else if (bridge.kind === "ok") {
            kind = "ok";
            text = bridge.text;
          } else if (bridge.kind === "starting") {
            kind = "busy";
            text = bridge.text;
          } else if (bridge.kind === "unknown") {
            kind = "";
            text = bridge.text;
          } else {
            kind = bridge.kind === "down" ? "" : "err";
            text = bridge.text;
          }
          statusDot.className = `tla-dot ${kind}`;
          statusText.textContent = text;
          statusText.title = text;
          startBridgeBtn.hidden = !(bridge.kind === "down" || bridge.kind === "stale") || Boolean(conv?.running);

          const health = bridge.health;
          for (const opt of backendSelect.options) {
            const label = BACKENDS.find(([id]) => id === opt.value)[1];
            const missing = health?.backends && health.backends[opt.value] === false;
            opt.textContent = missing ? `${label}（未安装）` : label;
          }
        },

        renderControls() {
          const running = Boolean(this.conv?.running);
          const hasPaper = Boolean(this.paper);
          const hasMessages = Boolean(this.conv?.messages.length);
          // Follow-up chips and note saving refer to an earlier reply, so they need one
          const hasReply = Boolean(this.conv?.messages.some((m) => m.role === "assistant" && !m.failed && !m.live && m.content));
          for (const btn of runButtons) btn.disabled = running || !hasPaper;
          stopBtn.hidden = !running;
          resetBtn.disabled = !hasPaper || (!hasMessages && !running);
          saveAllBtn.disabled = !hasReply || running;
          chipsRow.hidden = !hasReply;
          backendSelect.disabled = false;

          if (running && !this.tickTimer) {
            this.tickTimer = setInterval(() => this.renderStatus(), 1000);
          } else if (!running && this.tickTimer) {
            clearInterval(this.tickTimer);
            this.tickTimer = null;
          }
          this.renderStatus();
        },

        // --- messages

        isNearBottom() {
          return chatBox.scrollHeight - chatBox.scrollTop - chatBox.clientHeight < 60;
        },

        renderLiveNode(msg) {
          if (!this.liveNode) return;
          if (msg.content) {
            renderMarkdownToNode(doc, this.liveNode, msg.content);
          } else {
            this.liveNode.replaceChildren(el(doc, "div", "tla-typing", "正在读论文和思考，长论文可能需要一两分钟..."));
          }
        },

        renderMessages({ stick = true } = {}) {
          if (this.destroyed) return;
          const conv = this.conv;
          this.liveNode = null;
          const frag = doc.createDocumentFragment();

          if (!conv || !conv.messages.length) {
            frag.appendChild(
              el(
                doc,
                "div",
                "tla-empty",
                this.paper
                  ? "点上方「分步复盘」或「决策闯关」，用作者视角拆解这篇论文；也可以在下方直接提问。任意一条回复或整段对话都可以存为这篇论文的 Zotero 子笔记。"
                  : "选中一篇文献或它的 PDF 后即可开始。"
              )
            );
          } else {
            let replyNo = 0;
            for (const m of conv.messages) {
              const card = el(doc, "div", `tla-msg tla-msg-${m.role}${m.error ? " err" : ""}`);
              if (m.role !== "assistant") {
                card.textContent = m.content;
                frag.appendChild(card);
                continue;
              }
              replyNo++;
              const content = el(doc, "div", "tla-content");
              card.appendChild(content);
              if (m.live) {
                this.liveNode = content;
                this.renderLiveNode(m);
              } else if (m.error) {
                // Error text is shown verbatim: it can hold Windows paths and several lines
                content.style.whiteSpace = "pre-wrap";
                content.textContent = m.content;
              } else {
                renderMarkdownToNode(doc, content, m.content);
              }

              if (m.failed && m.retry && !conv.running) {
                const meta = el(doc, "div", "tla-msg-meta");
                const actions = el(doc, "div", "tla-msg-actions");
                const retryBtn = el(doc, "button", "tla-btn tla-btn-sm", "重试");
                retryBtn.addEventListener("click", () => this.run({ ...m.retry, skipConfirm: true }));
                actions.append(retryBtn);
                meta.append(el(doc, "span", "tla-msg-tag", "这一轮没有保存"), actions);
                card.appendChild(meta);
              }

              if (!m.live && !m.error && m.content) {
                const no = replyNo;
                const meta = el(doc, "div", "tla-msg-meta");
                const tag = el(doc, "span", "tla-msg-tag", m.partial ? `回复 #${no}（未完成）` : `回复 #${no}`);
                const actions = el(doc, "div", "tla-msg-actions");
                const copyBtn = el(doc, "button", "tla-btn tla-btn-sm", "复制");
                copyBtn.addEventListener("click", () => {
                  try {
                    Zotero.Utilities.Internal.copyTextToClipboard(m.content);
                    this.showToast("已复制到剪贴板");
                  } catch (err) {
                    this.showToast(`复制失败：${err.message}`, true);
                  }
                });
                const noteBtn = el(doc, "button", "tla-btn tla-btn-sm", "存入笔记");
                noteBtn.addEventListener("click", async () => {
                  noteBtn.disabled = true;
                  try {
                    await self.saveChildNote(this.paper?.parentItem, m.content, `片段 #${no}`);
                    this.showToast("已保存为这篇论文的 Zotero 子笔记");
                  } catch (err) {
                    this.showToast(`写入笔记失败：${err.message}`, true);
                  } finally {
                    noteBtn.disabled = false;
                  }
                });
                actions.append(copyBtn, noteBtn);
                meta.append(tag, actions);
                card.appendChild(meta);
              }
              frag.appendChild(card);
            }
          }

          chatBox.replaceChildren(frag);
          if (stick) chatBox.scrollTop = chatBox.scrollHeight;
        },

        scheduleLiveRender() {
          if (this.liveTimer || this.destroyed) return;
          this.liveTimer = setTimeout(() => {
            this.liveTimer = null;
            if (this.destroyed || !this.conv) return;
            const msg = this.conv.messages[this.conv.messages.length - 1];
            if (!msg?.live || !this.liveNode) return;
            const stick = this.isNearBottom();
            this.renderLiveNode(msg);
            if (stick) chatBox.scrollTop = chatBox.scrollHeight;
          }, 90);
        },

        onConvEvent(type) {
          if (this.destroyed) return;
          if (!body.isConnected) return; // re-rendered on the next bind
          if (type === "delta") {
            this.scheduleLiveRender();
          } else if (type === "status") {
            this.renderStatus();
          } else {
            const stick = type !== "finished" || this.isNearBottom();
            this.renderMessages({ stick });
            this.renderControls();
            if (type === "finished") {
              this.showToast(this.conv?.lastError || "", Boolean(this.conv?.lastError));
            }
          }
        },

        onBridgeChange() {
          if (this.destroyed) return;
          this.renderStatus();
          if (this.conv && !this.conv.loaded) self.loadSession(this.conv);
        },

        // --- binding

        attach(conv) {
          if (this.conv === conv) return;
          this.detach();
          this.conv = conv;
          if (conv) {
            this.convListener = (type) => this.onConvEvent(type);
            conv.listeners.add(this.convListener);
          }
        },

        detach() {
          if (this.conv && this.convListener) {
            this.conv.listeners.delete(this.convListener);
          }
          this.conv = null;
          this.convListener = null;
          this.liveNode = null;
        },

        renderPaper() {
          const paper = this.paper;
          if (!paper) {
            paperTitle.textContent = "未选中文献";
            paperMeta.textContent = "";
            paperBox.classList.remove("warn");
            return;
          }
          paperTitle.textContent = paper.title || "未命名文献";
          const who = [paper.authors, paper.year].filter(Boolean).join(" · ");
          let pdfInfo;
          if (paper.pdfName) {
            pdfInfo = `PDF：${paper.pdfName}`;
          } else if (paper.hasPdfAttachment) {
            pdfInfo = "PDF 尚未下载到本机，将只基于标题和摘要对话";
          } else {
            pdfInfo = "没有 PDF 附件，将只基于标题和摘要对话";
          }
          paperMeta.textContent = [who, pdfInfo].filter(Boolean).join("  |  ");
          paperBox.classList.toggle("warn", !paper.pdfName);
        },

        /** Point this pane at an item. Never interrupts a running conversation. */
        async bind(item) {
          const token = ++this.bindToken;
          let paper = null;
          try {
            paper = await self.resolvePaperContext(item);
          } catch (e) {
            Zotero.logError(e);
          }
          if (token !== this.bindToken || this.destroyed) return;

          this.item = item;
          this.paper = paper;
          backendSelect.value = self.backend;
          this.attach(paper ? self.getConversation(paper.paperKey, backendSelect.value) : null);
          this.renderPaper();
          this.renderMessages();
          this.renderControls();
          this.showToast(this.conv?.lastError && !this.conv.running ? this.conv.lastError : "", true);

          await self.refreshBridge();
          if (token !== this.bindToken || this.destroyed) return;
          if (this.conv) self.loadSession(this.conv);
        },

        /** Re-read title / PDF info for the bound item without touching the conversation. */
        async refreshPaper() {
          if (this.destroyed || !this.item || !body.isConnected) return;
          const token = this.bindToken;
          let paper = null;
          try {
            if (this.item.deleted === undefined || Zotero.Items.exists(this.item.id)) {
              paper = await self.resolvePaperContext(this.item);
            }
          } catch {}
          if (token !== this.bindToken || this.destroyed || !paper) return;
          if (paper.paperKey !== this.paper?.paperKey) return;
          this.paper = paper;
          this.renderPaper();
        },

        // --- actions

        focusInput() {
          win.setTimeout(() => textarea.focus(), 50);
        },

        async run(opts) {
          if (!this.paper || !this.conv || this.conv.running) return;
          if (opts.reset && !opts.skipConfirm && !self.confirmDiscard(win, this.conv)) return;
          this.showToast("");
          const conv = this.conv;
          await this.refreshPaper(); // pick up a PDF attached since the pane was rendered
          if (this.conv !== conv || !this.paper) return;
          self.startRun(conv, this.paper, opts);
        },

        submitInput() {
          const txt = textarea.value.trim();
          if (!txt || !this.conv || this.conv.running) return;
          textarea.value = "";
          this.run({ mode: "ask", message: txt });
        },

        destroy() {
          this.destroyed = true;
          this.bindToken++;
          this.detach();
          for (const t of [this.liveTimer, this.toastTimer]) {
            if (t) clearTimeout(t);
          }
          if (this.tickTimer) clearInterval(this.tickTimer);
          this.liveTimer = this.toastTimer = this.tickTimer = null;
          try {
            root.remove();
          } catch {}
        },
      };

      // --- event wiring

      // Keep keystrokes inside the composer from triggering Zotero's item pane shortcuts
      textarea.addEventListener("keydown", (e) => {
        e.stopPropagation();
        if (e.key === "Enter" && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && !e.isComposing && e.keyCode !== 229) {
          e.preventDefault();
          view.submitInput();
        }
      });
      textarea.addEventListener("keypress", (e) => e.stopPropagation());

      chatBox.addEventListener("click", (e) => {
        const link = e.target.closest?.(".tla-link");
        if (link?.dataset.href) {
          e.preventDefault();
          Zotero.launchURL(link.dataset.href);
        }
      });

      backendSelect.addEventListener("change", () => {
        self.backend = backendSelect.value;
        for (const other of self.views.values()) {
          other.onBackendChange();
        }
      });

      view.onBackendChange = function () {
        if (this.destroyed) return;
        backendSelect.value = self.backend;
        if (!this.paper) return;
        this.attach(self.getConversation(this.paper.paperKey, self.backend));
        this.renderMessages();
        this.renderControls();
        this.showToast("");
        if (this.conv) self.loadSession(this.conv);
      };

      startBridgeBtn.addEventListener("click", async () => {
        startBridgeBtn.disabled = true;
        view.showToast("");
        try {
          await self.ensureBridgeRunning();
          view.showToast("本地桥接已启动");
        } catch (err) {
          view.showToast(err.message, true);
        } finally {
          startBridgeBtn.disabled = false;
        }
      });

      resetBtn.addEventListener("click", async () => {
        if (!view.conv) return;
        if (!self.confirmDiscard(win, view.conv)) return;
        await self.resetConversation(view.conv);
        view.showToast("已开启新对话");
      });

      btnMode1.addEventListener("click", () => view.run({ mode: "mode1", reset: true }));
      btnMode1Full.addEventListener("click", () => view.run({ mode: "mode1_full", reset: true }));
      btnMode2.addEventListener("click", () => view.run({ mode: "mode2", reset: true }));
      chipContinue.addEventListener("click", () => view.run({ mode: "ask", message: "继续" }));
      chipPlain.addEventListener("click", () =>
        view.run({ mode: "ask", message: "把刚才这段再用更直白的大白话举个例子讲一遍" })
      );
      chipCracks.addEventListener("click", () =>
        view.run({ mode: "ask", message: "跳出作者视角，这篇论文设计或数据里有没有藏着的硬伤？" })
      );
      sendBtn.addEventListener("click", () => view.submitInput());
      stopBtn.addEventListener("click", () => {
        if (view.conv) self.stopRun(view.conv);
      });

      saveAllBtn.addEventListener("click", async () => {
        if (!view.conv?.messages.length || !view.paper) return;
        const combined = view.conv.messages
          .filter((m) => !m.error && !m.failed)
          .map((m) => (m.role === "user" ? `> **问：** ${m.content.replace(/\n+/g, " ")}` : m.content))
          .join("\n\n---\n\n");
        saveAllBtn.disabled = true;
        try {
          await self.saveChildNote(view.paper.parentItem, combined, "完整复盘");
          view.showToast("整段对话已保存为这篇论文的 Zotero 子笔记");
        } catch (err) {
          view.showToast(`写入笔记失败：${err.message}`, true);
        } finally {
          view.renderControls();
        }
      });

      view.renderPaper();
      view.renderMessages();
      view.renderControls();
      return view;
    },

    // Exposed for tests
    _markdownToNoteHtml: markdownToNoteHtml,
    _renderMarkdownToNode: renderMarkdownToNode,
    _parseBlocks: parseBlocks,
    _nodeCandidateDirs: nodeCandidateDirs,
  };

  Zotero.ThinkLikeAuthor = ThinkLikeAuthor;
})();
