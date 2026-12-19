/* global Zotero, Services, Components, ChromeUtils, IOUtils, PathUtils, fetch, TextDecoder,
   TextEncoder, setTimeout, clearTimeout, setInterval, clearInterval, pluginID, pluginVersion */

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
  const NOTE_TAG = "think-like-author";
  const DEFAULT_CHAT_HEIGHT = 380;
  const MIN_CHAT_HEIGHT = 160;
  const MAX_CHAT_HEIGHT = 900;

  const BACKENDS = [
    ["claude", "Claude Code"],
    ["agy", "Antigravity (agy)"],
    ["codex", "Codex"],
  ];

  const DEFAULT_MODELS = {
    claude: [
      { id: "opus", label: "Opus（深度推理）" },
      { id: "sonnet", label: "Sonnet（均衡常用）" },
      { id: "haiku", label: "Haiku（快速轻量）" },
    ],
    agy: [],
    codex: [],
  };

  const MODEL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,119}$/;
  const CUSTOM_MODEL_VALUE = "__custom__";

  function sanitizeModelInput(value) {
    const trimmed = String(value ?? "").trim();
    if (!trimmed) return "";
    return MODEL_NAME_RE.test(trimmed) ? trimmed : null;
  }

  function mergeModelOptions(fetched, current) {
    const out = [{ value: "", label: "默认（跟随 CLI）" }];
    const seen = new Set([""]);
    for (const m of fetched || []) {
      const id = sanitizeModelInput(m?.id);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push({ value: id, label: String(m?.label || id).trim() || id });
    }
    const cur = sanitizeModelInput(current);
    if (cur && !seen.has(cur)) {
      seen.add(cur);
      out.push({ value: cur, label: `${cur}（自定义）` });
    }
    out.push({ value: CUSTOM_MODEL_VALUE, label: "自定义模型..." });
    return out;
  }

  function backendDisplayName(id) {
    return BACKENDS.find(([b]) => b === id)?.[1] || id;
  }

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

  function getIntPref(name, fallback) {
    try {
      return Services.prefs.getIntPref(PREF_PREFIX + name, fallback);
    } catch {
      return fallback;
    }
  }

  function setIntPref(name, value) {
    try {
      Services.prefs.setIntPref(PREF_PREFIX + name, value);
    } catch (e) {
      Zotero.logError(e);
    }
  }

  function clearPref(name) {
    try {
      Services.prefs.clearUserPref(PREF_PREFIX + name);
    } catch (e) {
      Zotero.logError(e);
    }
  }

  // ---------- Chat area height ----------

  /** Height the chat area may take: 160 px up to 78% of the window, never above 900 px. */
  function clampChatHeight(value, winHeight) {
    const n = Number(value);
    const height = value === null || value === "" || !Number.isFinite(n) ? DEFAULT_CHAT_HEIGHT : Math.round(n);
    const wh = Number(winHeight);
    let max = MAX_CHAT_HEIGHT;
    if (Number.isFinite(wh) && wh > 0) max = Math.min(MAX_CHAT_HEIGHT, Math.round(wh * 0.78));
    max = Math.max(MIN_CHAT_HEIGHT, max);
    return Math.min(max, Math.max(MIN_CHAT_HEIGHT, height));
  }

  /** Height of the tall reading mode for a window of the given height. */
  function tallChatHeight(winHeight) {
    const wh = Number(winHeight);
    const tall = Number.isFinite(wh) && wh > 0 ? Math.min(760, Math.round(wh * 0.65)) : 760;
    return Math.max(MIN_CHAT_HEIGHT, tall);
  }

  /** Height shown while the tall mode is on. A saved height that already reaches it goes to the limit. */
  function expandedChatHeight(savedHeight, winHeight) {
    const tall = tallChatHeight(winHeight);
    return savedHeight < tall ? tall : clampChatHeight(MAX_CHAT_HEIGHT, winHeight);
  }

  // ---------- Messages that can go into a note ----------

  function isSavableMessage(m) {
    return Boolean(m && !m.error && !m.failed && !m.live && String(m.content ?? "").trim());
  }

  /** Markdown for a set of messages: questions become one-line quotes, replies stay as written. */
  function messagesToMarkdown(messages) {
    return (messages || [])
      .filter(isSavableMessage)
      .map((m) => {
        const text = String(m.content).trim();
        return m.role === "user" ? `> **问：** ${text.replace(/\s*\n+\s*/g, " ")}` : text;
      })
      .join("\n\n---\n\n");
  }

  /** Markdown for chosen recommendation cards: each card becomes a clean sub-section. */
  function recommendedCardsToMarkdown(cards) {
    return (cards || [])
      .map((card) => {
        const body = String(card?.markdown ?? "").trim();
        if (!body) return "";
        const cat = String(card?.category ?? "").trim();
        const title = String(card?.title ?? "").trim();
        const head = title ? (cat ? `## 【${cat}】${title}` : `## ${title}`) : cat ? `## 【${cat}】` : "";
        return head ? `${head}\n\n${body}` : body;
      })
      .filter(Boolean)
      .join("\n\n");
  }

  /** Short label shown in the save drawer for one or more chosen recommendation cards. */
  function recommendedCardsLabel(cards) {
    const list = (cards || []).filter((c) => String(c?.markdown ?? "").trim());
    if (list.length === 1) {
      const title = String(list[0].title || "").trim();
      if (title) return `推荐笔记：${title.length > 22 ? `${title.slice(0, 21)}…` : title}`;
      return "推荐笔记";
    }
    return list.length > 1 ? `推荐笔记 (${list.length} 条)` : "推荐笔记";
  }

  /** Notes offered as append targets: this plugin's notes first, most recently modified first. */
  function sortNoteTargets(list) {
    return [...list].sort(
      (a, b) =>
        Number(Boolean(b.tagged)) - Number(Boolean(a.tagged)) ||
        String(b.dateModified || "").localeCompare(String(a.dateModified || "")) ||
        // Zotero stores times to the second: of two notes saved in the same second, the newer item wins
        (Number(b.id) || 0) - (Number(a.id) || 0)
    );
  }

  /** True when a failed reply looks like an account / OAuth / subscription auth problem. */
  function isAuthErrorText(text) {
    const s = String(text ?? "");
    return /\b(?:401|403|oauth|unauthenticated|unauthorized|not\s+logged\s+in|login\s+required|plan\s+has\s+ended|subscription|billing|invalid\s+api\s+key|expired)\b|未登录|登录已失效|重新登录|订阅|账号权限|认证失败/i.test(
      s
    );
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

  // ---------- Bundled runtime: the bridge and the skill shipped inside the .xpi ----------

  const RUNTIME_MANIFEST = "runtime-manifest.json";
  const RUNTIME_REQUIRED = ["bridge/server.mjs", "skill/SKILL.md"];
  // Path segments start with a letter, digit, "_" or "-": no ".", "..", dotfiles or absolute paths
  const RUNTIME_SEGMENT_RE = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/;

  /** Parse runtime-manifest.json. Throws unless it lists safe bridge/ and skill/ paths with SHA-256 hashes. */
  function parseRuntimeManifest(text) {
    const m = JSON.parse(String(text ?? "").replace(/^﻿/, ""));
    if (!m || typeof m !== "object" || typeof m.version !== "string" || !m.version || !Array.isArray(m.files)) {
      throw new Error("运行时清单格式不对");
    }
    const seen = new Set();
    for (const f of m.files) {
      const parts = typeof f?.path === "string" ? f.path.split("/") : [];
      if (parts.length < 2 || !["bridge", "skill"].includes(parts[0]) || !parts.every((p) => RUNTIME_SEGMENT_RE.test(p))) {
        throw new Error(`运行时清单里有不允许的路径：${String(f?.path).slice(0, 80)}`);
      }
      if (typeof f.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(f.sha256)) throw new Error(`运行时清单缺少 ${f.path} 的 SHA-256`);
      if (seen.has(f.path)) throw new Error(`运行时清单重复列出 ${f.path}`);
      seen.add(f.path);
    }
    for (const required of RUNTIME_REQUIRED) {
      if (!seen.has(required)) throw new Error(`运行时清单缺少 ${required}`);
    }
    return m;
  }

  /** Same version and the same file list with the same hashes. */
  function sameRuntime(a, b) {
    if (!a || !b || a.version !== b.version || a.files.length !== b.files.length) return false;
    const hashes = new Map(a.files.map((f) => [f.path, f.sha256]));
    return b.files.every((f) => hashes.get(f.path) === f.sha256);
  }

  const pathKey = (p) => String(p ?? "").replace(/[\\/]+/g, "/").replace(/\/$/, "").toLowerCase();

  /**
   * Bring the extracted runtime in line with the bundled manifest. An installed copy is kept only
   * when its manifest matches and every file on disk still has the listed hash. Otherwise each
   * file is checked against the manifest and written (atomically), files an earlier version
   * shipped are removed, and the manifest is written last, so an interrupted extraction is
   * detected and redone the next time.
   *
   * io: { readText(path) -> string | null, writeText(path, text), remove(path), listFiles(dir) -> paths, join(...parts) }
   * Returns { extracted, manifest }.
   */
  async function syncRuntime({ manifestText, readBundled, runtimeDir, io, sha256Hex }) {
    const manifest = parseRuntimeManifest(manifestText);
    const target = (rel) => io.join(runtimeDir, ...rel.split("/"));
    const manifestFile = io.join(runtimeDir, RUNTIME_MANIFEST);

    let installed = null;
    try {
      const text = await io.readText(manifestFile);
      if (text) installed = parseRuntimeManifest(text);
    } catch {}
    if (installed && sameRuntime(manifest, installed)) {
      let intact = true;
      for (const f of manifest.files) {
        let text = null;
        try {
          text = await io.readText(target(f.path));
        } catch {}
        if (text === null || sha256Hex(text) !== f.sha256) {
          intact = false;
          break;
        }
      }
      if (intact) return { extracted: false, manifest };
    }

    await io.remove(manifestFile);
    for (const f of manifest.files) {
      const text = await readBundled(f.path);
      if (typeof text !== "string" || sha256Hex(text) !== f.sha256) {
        throw new Error(`插件包里的 ${f.path} 与运行时清单的 SHA-256 不符`);
      }
      await io.writeText(target(f.path), text);
    }
    const keep = new Set(manifest.files.map((f) => pathKey(target(f.path))));
    for (const top of ["bridge", "skill"]) {
      for (const file of await io.listFiles(io.join(runtimeDir, top))) {
        if (!keep.has(pathKey(file))) await io.remove(file);
      }
    }
    await io.writeText(manifestFile, manifestText);
    return { extracted: true, manifest };
  }

  /** True for the text of a sessions.json that holds at least one conversation. */
  function hasSavedSessions(text) {
    try {
      const v = JSON.parse(String(text ?? "").replace(/^﻿/, ""));
      return Boolean(v) && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length > 0;
    } catch {
      return false;
    }
  }

  /**
   * Copy conversations saved by a bridge in a cloned skill folder into the plugin's data folder,
   * once: only while the data folder has no sessions.json. The original file is only read.
   * Returns the file copied from, or null.
   */
  async function migrateLegacySessions({ dataFile, legacyFiles, io }) {
    if ((await io.readText(dataFile)) !== null) return null;
    for (const file of legacyFiles) {
      let text = null;
      try {
        text = await io.readText(file);
      } catch {}
      if (text !== null && hasSavedSessions(text)) {
        await io.writeText(dataFile, text);
        return file;
      }
    }
    return null;
  }

  /**
   * Token files to try, in order. Only files the plugin knows are read; the path a bridge reports
   * merely moves a known file to the front, so whatever holds the port cannot make the plugin
   * read (and send) an arbitrary file.
   */
  function orderTokenFiles(known, reported) {
    const hit = reported ? known.find((k) => pathKey(k) === pathKey(reported)) : null;
    return hit ? [hit, ...known.filter((k) => k !== hit)] : [...known];
  }

  /** A bridge speaks the plugin's protocol and, for the bundled runtime, is the plugin's version. */
  function bridgeIsCurrent(health, { version, strictVersion }) {
    if (!health || (health.protocol || 1) !== BRIDGE_PROTOCOL) return false;
    return !strictVersion || !version || health.version === version;
  }

  function utf8Bytes(text) {
    if (typeof TextEncoder === "function") return new TextEncoder().encode(text);
    const bin = unescape(encodeURIComponent(text));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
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

  // --- Collapsible Sources & Notes / footnote sections (sidebar view only; note HTML stays expanded)

  const RE_FOOTNOTE_TITLE =
    /^(?:(?:本步|本轮|本节|全文|参考|主要)?(?:出处(?:与精确数据|核对|及精确数据|及数据|与数据|说明)?|脚注(?:与出处|说明)?|精确数据与出处)(?:\s*[（(][^）)]{1,30}[）)])?|sources?\s*(?:&|and)\s*notes?(?:\s*[（(][^）)]{1,30}[）)])?|footnotes?(?:\s*(?:&|and)\s*sources?)?)$/i;
  const RE_FOOTNOTE_INLINE =
    /^((?:本步|本轮|本节|全文|参考|主要)?(?:出处(?:与精确数据|核对|及精确数据|及数据|与数据|说明)?|脚注(?:与出处|说明)?|精确数据与出处)(?:\s*[（(][^）)]{1,30}[）)])?|sources?\s*(?:&|and)\s*notes?(?:\s*[（(][^）)]{1,30}[）)])?|footnotes?)\s*[:：]\s*(.+)$/i;
  const RE_FOOTNOTE_ITEM_START =
    /^(?:[¹²³⁴⁵⁶⁷⁸⁹⁰]+|\[\^?\d+\]:?|\(\d+\)|（\d+）|\d+[.、)）]|[-*•]\s*[¹²³⁴⁵⁶⁷⁸⁹⁰\[]|(?:注|说明|Note|Source)\s*[:：])/i;

  function stripInlineWrappers(text) {
    let s = String(text ?? "").trim();
    // Repeatedly peel matched outer ** / * / __ / _ / ` pairs
    for (let k = 0; k < 4; k++) {
      const next = s
        .replace(/^(\*{1,3})(.+?)\1$/, "$2")
        .replace(/^(_{1,2})(.+?)\1$/, "$2")
        .replace(/^`(.+?)`$/, "$1")
        .trim();
      if (next === s) break;
      s = next;
    }
    return s;
  }

  function matchFootnoteHeader(block) {
    if (!block) return null;
    if (block.type === "h") {
      const clean = stripInlineWrappers(block.text).replace(/[:：]\s*$/, "").trim();
      return RE_FOOTNOTE_TITLE.test(clean) ? { label: clean, inlineLines: [] } : null;
    }
    if (block.type === "p" && block.lines.length) {
      const firstClean = stripInlineWrappers(block.lines[0]);
      const titleClean = firstClean.replace(/[:：]\s*$/, "").trim();
      if (RE_FOOTNOTE_TITLE.test(titleClean)) {
        return { label: titleClean, inlineLines: block.lines.slice(1) };
      }
      // Also handle "**出处**：¹ ..." or "**本步出处与精确数据：** ¹ ..." where only the label is wrapped
      const prefixClean = firstClean
        .replace(/^(\*{1,3}|_{1,2})([^*\n_]+?)\1\s*([:：])/, "$2$3")
        .replace(/^(\*{1,3}|_{1,2})([^*\n_]+?[:：])\s*\1/, "$2");
      const inline = RE_FOOTNOTE_INLINE.exec(prefixClean);
      if (inline) {
        return { label: inline[1].trim(), inlineLines: [inline[2].trim(), ...block.lines.slice(1)] };
      }
    }
    return null;
  }

  function isFootnoteBodyStart(block) {
    if (!block) return false;
    if (block.type === "ul" || block.type === "ol") return true;
    if (block.type === "p" && block.lines.length) {
      return RE_FOOTNOTE_ITEM_START.test(stripInlineWrappers(block.lines[0]));
    }
    return false;
  }

  function countFootnoteItems(blocks) {
    let count = 0;
    for (const b of blocks) {
      if (b.type === "ul" || b.type === "ol") {
        count += b.items.length;
      } else if (b.type === "p") {
        let lineHits = 0;
        for (const line of b.lines) {
          const clean = stripInlineWrappers(line);
          if (RE_FOOTNOTE_ITEM_START.test(clean)) {
            // Single-line compact footnotes separated by " · " with superscripts (e.g. `¹ Sec. 1 · ² Table 2`)
            const supHits = clean.match(/(?:^|[·•|]\s*`?)[¹²³⁴⁵⁶⁷⁸⁹⁰]+/g);
            lineHits += supHits && supHits.length > 1 ? supHits.length : 1;
          }
        }
        count += lineHits;
      }
    }
    return count;
  }

  /**
   * Fold "本步出处与精确数据" / "Sources & Notes" footnote blocks into collapsible sections for
   * the sidebar view while leaving pause cues ("回复「继续」...") and later steps visible outside.
   */
  function groupCollapsibleBlocks(blocks) {
    const out = [];
    for (let i = 0; i < blocks.length; i++) {
      const header = matchFootnoteHeader(blocks[i]);
      if (!header) {
        out.push(blocks[i]);
        continue;
      }

      const children = [];
      let sawFootnoteItem = false;
      if (header.inlineLines.length) {
        const inlineBlock = { type: "p", lines: header.inlineLines };
        children.push(inlineBlock);
        sawFootnoteItem = isFootnoteBodyStart(inlineBlock);
      }

      let j = i + 1;
      let consumedClosingHr = false;
      while (j < blocks.length) {
        const b = blocks[j];
        if (b.type === "hr") {
          consumedClosingHr = true;
          j++;
          break;
        }
        if (b.type === "h") break;
        if (sawFootnoteItem && b.type === "p" && !isFootnoteBodyStart(b)) break;
        if (children.length && (children[children.length - 1].type === "ul" || children[children.length - 1].type === "ol") && b.type === "p" && !isFootnoteBodyStart(b)) {
          break;
        }
        if (isFootnoteBodyStart(b)) sawFootnoteItem = true;
        children.push(b);
        j++;
      }

      if (!children.length) {
        out.push(blocks[i]);
        continue;
      }

      // A divider right before the fold is redundant once the footnotes sit inside a bordered box
      if (out.length && out[out.length - 1].type === "hr") out.pop();

      const count = countFootnoteItems(children);
      const isEn = /^[A-Za-z]/.test(header.label) && !/[\u4e00-\u9fff]/.test(header.label);
      const summary = count > 0 ? (isEn ? `${header.label} (${count})` : `${header.label}（${count} 条）`) : header.label;
      out.push({ type: "fold", label: header.label, summary, count, isEn, children });
      i = j - 1;
    }
    return out;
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

  function appendBlocksToDom(doc, parent, blocks) {
    for (const block of blocks) {
      if (block.type === "fold") {
        const details = el(doc, "details", "tla-fold");
        const summary = el(doc, "summary", "tla-fold-summary");
        summary.appendChild(el(doc, "span", "tla-fold-label", block.summary));
        summary.appendChild(el(doc, "span", "tla-fold-hint", block.isEn ? "Click to expand" : "点击展开核对"));
        const body = el(doc, "div", "tla-fold-body");
        appendBlocksToDom(doc, body, block.children);
        details.appendChild(summary);
        details.appendChild(body);
        parent.appendChild(details);
      } else if (block.type === "code") {
        const pre = el(doc, "pre", "tla-code-block");
        pre.appendChild(el(doc, "code", null, block.text));
        parent.appendChild(pre);
      } else if (block.type === "hr") {
        parent.appendChild(el(doc, "hr", "tla-hr"));
      } else if (block.type === "h") {
        const h = el(doc, "div", `tla-h tla-h${Math.min(block.level, 4)}`);
        h.setAttribute("role", "heading");
        appendInline(doc, h, parseInline(block.text));
        parent.appendChild(h);
      } else if (block.type === "quote") {
        const bq = el(doc, "blockquote", "tla-quote");
        appendInlineLines(doc, bq, block.lines);
        parent.appendChild(bq);
      } else if (block.type === "ul" || block.type === "ol") {
        appendList(doc, parent, block);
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
        parent.appendChild(wrap);
      } else {
        const p = el(doc, "p", "tla-p");
        appendInlineLines(doc, p, block.lines);
        parent.appendChild(p);
      }
    }
  }

  function renderMarkdownToNode(doc, container, mdText) {
    const frag = doc.createDocumentFragment();
    appendBlocksToDom(doc, frag, groupCollapsibleBlocks(parseBlocks(mdText)));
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

  function markdownToHtmlParts(mdText) {
    const parts = [];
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
    return parts;
  }

  function markdownToNoteHtml(mdText, noteTitle) {
    const parts = markdownToHtmlParts(mdText);
    if (noteTitle) parts.unshift(`<h1>${escapeHtml(noteTitle)}</h1>`);
    return `<div data-schema-version="9">${parts.join("\n")}</div>`;
  }

  const RE_NOTE_ROOT_OPEN = /^\s*<div\b[^>]*\bdata-schema-version\s*=\s*["'][^"']*["'][^>]*>/i;

  /**
   * Where the root <div data-schema-version> of a note opens and closes, or null when the note
   * is not exactly one such element (older notes are bare HTML).
   */
  function findNoteRoot(html) {
    const open = RE_NOTE_ROOT_OPEN.exec(html);
    if (!open) return null;
    const tagRe = /<div\b[^>]*>|<\/div\s*>/gi;
    tagRe.lastIndex = open[0].length;
    let depth = 1;
    let m;
    while ((m = tagRe.exec(html)) !== null) {
      if (m[0][1] !== "/") {
        if (!m[0].endsWith("/>")) depth++;
        continue;
      }
      if (--depth > 0) continue;
      // The root has to close at the very end of the note
      if (html.slice(m.index + m[0].length).trim()) return null;
      return { innerStart: open[0].length, innerEnd: m.index };
    }
    return null;
  }

  function hasVisibleContent(html) {
    return /<(?:img|hr|table|iframe|object)\b/i.test(html) || Boolean(html.replace(/<[^>]*>/g, "").replace(/&nbsp;|&#160;/gi, " ").trim());
  }

  /**
   * Note HTML with a Markdown block added at the end: a rule, an optional <h2>, then the
   * converted text. The block goes inside the note's existing root element, whose markup and
   * schema version stay as they are. A note with nothing in it receives the block alone.
   */
  function appendMarkdownToNoteHtml(existingHtml, markdown, sectionHeading) {
    const existing = String(existingHtml ?? "");
    const heading = String(sectionHeading ?? "").trim();
    const parts = markdownToHtmlParts(markdown);
    if (heading) parts.unshift(`<h2>${escapeHtml(heading)}</h2>`);
    const block = parts.join("\n");

    const root = findNoteRoot(existing);
    if (root) {
      const inner = existing.slice(root.innerStart, root.innerEnd);
      if (!hasVisibleContent(inner)) {
        return existing.slice(0, root.innerStart) + block + existing.slice(root.innerEnd);
      }
      return `${existing.slice(0, root.innerEnd).replace(/\s+$/, "")}\n<hr/>\n${block}${existing.slice(root.innerEnd)}`;
    }
    if (!hasVisibleContent(existing)) return `<div data-schema-version="9">${block}</div>`;
    return `${existing.replace(/\s+$/, "")}\n<hr/>\n${block}`;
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
.tla-select, .tla-btn, .tla-textarea, .tla-input {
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
.tla-btn:focus-visible, .tla-select:focus-visible, .tla-textarea:focus-visible, .tla-input:focus-visible {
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
.tla-btn-on, .tla-btn-on:hover:not(:disabled) {
  border-color: var(--tla-accent);
  background: color-mix(in srgb, var(--tla-accent) 14%, transparent);
}
.tla-btn-accent:not(:disabled) {
  border-color: var(--tla-accent);
  color: var(--tla-accent);
}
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
  height: 380px;
  min-height: 96px;
  max-height: 78vh;
  overflow-y: auto;
  padding: 2px;
  scrollbar-width: thin;
}
.tla-chat > * { flex: 0 0 auto; }
.tla-chat.tla-chat-empty { height: auto !important; }
.tla-resizer {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: center;
  height: 12px;
  margin: -6px 0 -5px 0;
  border-radius: 6px;
  cursor: ns-resize;
  touch-action: none;
  -moz-user-select: none;
  user-select: none;
}
.tla-resizer::before {
  content: "";
  width: 34px;
  height: 4px;
  border-radius: 2px;
  background: var(--fill-tertiary, rgba(128,128,128,0.4));
  transition: background-color 0.12s, width 0.12s;
}
.tla-resizer:hover, .tla-resizer.dragging { background: var(--tla-soft); }
.tla-resizer:hover::before, .tla-resizer.dragging::before, .tla-resizer:focus-visible::before {
  width: 48px;
  background: var(--tla-accent);
}
.tla-resizer:focus-visible { outline: none; }
.tla-root.tla-resizing, .tla-root.tla-resizing * {
  cursor: ns-resize !important;
  -moz-user-select: none !important;
  user-select: none !important;
}
.tla-msg.tla-pickable { display: flex; align-items: flex-start; gap: 8px; }
.tla-msg-main { flex: 1 1 auto; min-width: 0; }
.tla-pick {
  flex: 0 0 auto;
  width: 14px;
  height: 14px;
  margin: 3px 0 0 0;
  accent-color: var(--tla-accent);
}
.tla-msg.picked { border-color: var(--tla-accent); }
.tla-pickbar {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
  padding: 5px 6px;
  border-radius: 6px;
  background: var(--tla-soft);
}
.tla-spacer { flex: 1 1 auto; }
.tla-drawer {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px;
  border-radius: 8px;
  border: 1px solid var(--tla-border);
  background: var(--tla-soft);
}
.tla-drawer-head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
.tla-drawer-title { font-weight: 600; font-size: 0.95em; white-space: nowrap; }
.tla-drawer-src, .tla-drawer-paper {
  min-width: 0;
  font-size: 0.85em;
  color: var(--tla-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tla-drawer .tla-select-wrap { display: flex; min-width: 0; }
.tla-drawer .tla-select { width: 100%; min-width: 0; text-overflow: ellipsis; }
.tla-input {
  width: 100%;
  min-height: 26px;
  padding: 3px 8px;
  border-radius: 6px;
  border: 1px solid var(--tla-border);
  background: var(--tla-surface);
}
.tla-drawer-text { min-height: 110px; max-height: 320px; font-size: 0.92em; }
.tla-drawer-err { font-size: 0.9em; color: var(--accent-red, #db2c3a); overflow-wrap: anywhere; }
.tla-drawer-actions { display: flex; justify-content: flex-end; gap: 6px; }
.tla-rec {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px;
  border-radius: 8px;
  border: 1px solid var(--tla-border);
  background: var(--tla-soft);
}
.tla-rec-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  flex-wrap: wrap;
}
.tla-rec-head-left {
  display: flex;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
  flex: 1 1 120px;
}
.tla-rec-heading { font-weight: 600; font-size: 0.95em; white-space: nowrap; }
.tla-rec-meta {
  font-size: 0.84em;
  color: var(--tla-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tla-rec-tools { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; }
.tla-rec-stale { font-size: 0.83em; color: var(--accent-orange, #c77700); }
.tla-rec-loading {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 2px;
  font-size: 0.9em;
  color: var(--tla-muted);
}
.tla-rec-err-box {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.tla-rec-err { font-size: 0.9em; color: var(--accent-red, #db2c3a); overflow-wrap: anywhere; flex: 1 1 140px; }
.tla-rec-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 290px;
  overflow-y: auto;
  padding-inline-end: 2px;
  scrollbar-width: thin;
}
.tla-rec-card {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 7px 8px;
  border-radius: 7px;
  border: 1px solid var(--tla-border);
  background: var(--tla-surface);
}
.tla-rec-card.checked { border-color: color-mix(in srgb, var(--tla-accent) 65%, transparent); }
.tla-rec-card.saved { opacity: 0.8; }
.tla-rec-body { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 4px; }
.tla-rec-card-head {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  cursor: pointer;
}
.tla-rec-cat {
  display: inline-block;
  font-size: 0.78em;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--tla-accent) 14%, transparent);
  color: var(--tla-accent);
  white-space: nowrap;
}
.tla-rec-saved-badge {
  display: inline-block;
  font-size: 0.78em;
  padding: 1px 6px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--accent-green, #39bf68) 16%, transparent);
  color: var(--accent-green, #2e9e56);
  white-space: nowrap;
}
.tla-rec-card-title { font-weight: 600; font-size: 0.92em; overflow-wrap: anywhere; }
.tla-rec-reason { font-size: 0.84em; color: var(--tla-muted); overflow-wrap: anywhere; }
.tla-rec-md {
  font-size: 0.88em;
  padding-top: 4px;
  border-top: 1px solid var(--tla-soft);
  overflow-wrap: anywhere;
  -moz-user-select: text;
  user-select: text;
}
.tla-rec-md > :first-child { margin-top: 0; }
.tla-rec-md > :last-child { margin-bottom: 0; }
.tla-rec-card-foot { display: flex; justify-content: flex-end; gap: 5px; margin-top: 2px; }
.tla-rec-foot {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
  flex-wrap: wrap;
}
.tla-auth {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px;
  border-radius: 8px;
  border: 1px solid var(--tla-border);
  background: var(--tla-soft);
  font-size: 0.9em;
}
.tla-auth-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  flex-wrap: wrap;
}
.tla-auth-title { font-weight: 600; font-size: 0.98em; }
.tla-auth-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  color: var(--fill-primary, inherit);
}
.tla-auth-detail { overflow-wrap: anywhere; flex: 1 1 auto; min-width: 0; }
.tla-auth-notice { color: var(--accent-green, #2e9e56); overflow-wrap: anywhere; }
.tla-auth-err { color: var(--accent-red, #db2c3a); overflow-wrap: anywhere; }
.tla-auth-actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.tla-model-row {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 0.9em;
}
.tla-model-label {
  flex: 0 0 auto;
  color: var(--tla-muted);
  white-space: nowrap;
}
.tla-model-row .tla-select-wrap { flex: 1 1 120px; display: flex; min-width: 0; }
.tla-model-select { width: 100%; min-width: 0; text-overflow: ellipsis; }
.tla-model-custom {
  display: flex;
  align-items: center;
  gap: 5px;
}
.tla-model-custom .tla-input { flex: 1 1 100px; min-width: 0; font-size: 0.9em; }
.tla-other-hist {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 10px;
  border-radius: 6px;
  border: 1px solid color-mix(in srgb, var(--tla-accent) 45%, transparent);
  background: color-mix(in srgb, var(--tla-accent) 8%, transparent);
  font-size: 0.9em;
}
.tla-other-hist-actions { display: flex; gap: 6px; flex-wrap: wrap; }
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
.tla-fold {
  margin: 8px 0;
  border: 1px solid var(--tla-border);
  border-radius: 6px;
  background: var(--tla-soft);
}
.tla-fold-summary {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 5px 8px;
  font-size: 0.88em;
  color: var(--tla-muted);
  cursor: pointer;
  list-style: none;
  -moz-user-select: none;
  user-select: none;
}
.tla-fold-summary::-webkit-details-marker { display: none; }
.tla-fold-summary::marker { content: ""; }
.tla-fold-summary::before {
  content: "▸";
  flex: 0 0 auto;
  font-size: 0.9em;
  color: var(--tla-accent);
  transition: transform 0.12s;
}
.tla-fold[open] > .tla-fold-summary::before { transform: rotate(90deg); }
.tla-fold-summary:hover { color: var(--fill-primary, inherit); }
.tla-fold-label { font-weight: 600; flex: 1 1 auto; min-width: 0; }
.tla-fold-hint { font-size: 0.88em; opacity: 0.78; white-space: nowrap; }
.tla-fold[open] > .tla-fold-summary .tla-fold-hint { display: none; }
.tla-fold-body {
  padding: 6px 9px 7px 9px;
  border-top: 1px solid var(--tla-border);
  font-size: 0.9em;
  color: var(--tla-muted);
  -moz-user-select: text;
  user-select: text;
}
.tla-fold-body > :first-child { margin-top: 0; }
.tla-fold-body > :last-child { margin-bottom: 0; }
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
.tla-save-group { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
.tla-footer > .tla-controls { margin-inline-start: auto; }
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
      this.otherBackends = [];
      this.abortCtrl = null;
      this.rec = {
        open: false,
        running: false,
        status: "",
        startedAt: 0,
        items: [],
        selected: new Set(),
        savedIds: new Set(),
        messageCount: 0,
        error: "",
        fallback: false,
        abortCtrl: null,
      };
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
    rootURI: "",
    runtimeReady: null, // promise of the bundled runtime's manifest (null when the package has none)
    bundledRuntime: undefined, // that manifest once known; null for a package without a runtime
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
    chatExpanded: false, // tall reading mode, shared by every pane until Zotero restarts
    modelsByBackend: {
      claude: [...DEFAULT_MODELS.claude],
      agy: [...DEFAULT_MODELS.agy],
      codex: [...DEFAULT_MODELS.codex],
    },
    modelsLoaded: new Set(),
    modelsLoading: new Set(),
    auth: {
      open: false,
      backend: "",
      loading: false,
      running: false,
      startedAt: 0,
      statusText: "",
      loginUrl: "",
      info: null,
      error: "",
      notice: "",
      abortCtrl: null,
    },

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

    getModel(backend = this.backend) {
      return sanitizeModelInput(getPref(`model.${backend}`, "")) || "";
    },

    setModel(backend, model) {
      const clean = sanitizeModelInput(model);
      if (clean === null) return false;
      if (clean) setPref(`model.${backend}`, clean);
      else clearPref(`model.${backend}`);
      this.syncModelSelectors();
      return true;
    },

    syncModelSelectors() {
      for (const view of this.views.values()) view.renderModels();
    },

    async loadModels(backend = this.backend, { force = false } = {}) {
      if (!BACKENDS.some(([id]) => id === backend)) return;
      if (!force && (this.modelsLoaded.has(backend) || this.modelsLoading.has(backend))) return;
      if (this.bridge.kind !== "ok") {
        if (!force) return;
        try {
          await this.ensureBridgeRunning();
        } catch {
          return;
        }
      }
      this.modelsLoading.add(backend);
      this.syncModelSelectors();
      try {
        const res = await this.api(`/models?backend=${encodeURIComponent(backend)}${force ? "&refresh=1" : ""}`);
        if (!res.ok) return;
        const data = await res.json();
        if (Array.isArray(data?.models)) {
          this.modelsByBackend[backend] = data.models;
          this.modelsLoaded.add(backend);
        }
      } catch (e) {
        debug(`loadModels(${backend}) failed: ${e?.message || e}`);
      } finally {
        this.modelsLoading.delete(backend);
        this.syncModelSelectors();
      }
    },

    /** The height the user chose for the chat area. */
    get chatHeight() {
      return getIntPref("chatHeight", DEFAULT_CHAT_HEIGHT);
    },

    /** Store a chat height chosen by the user, leave the tall mode, and resize every pane. */
    setChatHeight(height) {
      const value = Math.round(Number(height)) || DEFAULT_CHAT_HEIGHT;
      if (value === DEFAULT_CHAT_HEIGHT) clearPref("chatHeight");
      else setIntPref("chatHeight", value);
      this.chatExpanded = false;
      this.syncChatHeight();
    },

    /** Switch the tall reading mode on or off. The stored height is left alone. */
    toggleChatExpanded() {
      this.chatExpanded = !this.chatExpanded;
      this.syncChatHeight();
    },

    syncChatHeight() {
      for (const view of this.views.values()) view.applyChatHeight();
    },

    // ---------- Lifecycle ----------

    async startup({ id, rootURI } = {}) {
      if (id) this.pluginID = id;
      if (rootURI) this.rootURI = rootURI;
      this.shuttingDown = false;
      for (const win of Zotero.getMainWindows()) {
        this.injectFTL(win);
      }
      this.registerSection();
      this.registerMenus();
      this.registerNotifier();
      debug(`Plugin ${this.version} started`);
      // Extract the bundled bridge and skill, and replace a bridge left over from another version
      this.ensureBundledRuntime()
        .then(() => this._replaceStaleBridge())
        .catch((e) => debug(`Bundled runtime not ready: ${e?.message || e}`));
    },

    /** A bridge from another version already holds the port (e.g. after an update): swap it now. */
    async _replaceStaleBridge() {
      if (this.shuttingDown) return;
      const health = await this.refreshBridge(true);
      if (!health || this.isBridgeCurrent(health) || this.shuttingDown) return;
      try {
        await this.ensureBridgeRunning();
      } catch (e) {
        debug(`Could not replace bridge v${health.version}: ${e?.message || e}`);
      }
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
        this.stopRecommend(conv);
      }
      this.stopAuthRelogin();
      this.auth.open = false;
      for (const view of this.views.values()) {
        view.destroy();
      }
      this.views.clear();
      this.conversations.clear();
      this.chatExpanded = false;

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
          // The plugin is going away and its own streams were just stopped: no need to wait
          await Promise.race([this.api("/shutdown", { method: "POST", body: { force: true } }), delay(800)]);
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
        } else if (!this.isBridgeCurrent(health)) {
          this.setBridgeState("stale", `检测到其他版本的桥接 v${health.version || "?"}，提问时会自动更新`, health);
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

    /**
     * Find the token of the bridge on the port. Only the token files the plugin knows are read
     * (see knownTokenFiles); each candidate is checked with an authenticated request.
     */
    async _loadToken(health) {
      const { fetchFn, AbortCtl } = this._fetchEnv();
      for (const file of orderTokenFiles(this.knownTokenFiles(), health?.tokenFile)) {
        let token = "";
        try {
          if (await IOUtils.exists(file)) token = (await IOUtils.readUTF8(file)).trim();
        } catch {}
        if (!token) continue;
        const ctrl = AbortCtl ? new AbortCtl() : null;
        const timer = ctrl ? setTimeout(() => ctrl.abort(), HEALTH_TIMEOUT_MS) : null;
        try {
          const res = await fetchFn(`${this.bridgeUrl}/session?itemKey=__tla_token_check__`, {
            headers: { "X-TLA-Token": token },
            signal: ctrl?.signal,
            cache: "no-store",
          });
          if (res.ok) {
            this.bridgeToken = token;
            return token;
          }
        } catch {}
        finally {
          if (timer) clearTimeout(timer);
        }
      }
      throw Object.assign(
        new Error("找不到端口上这个桥接的访问令牌。插件只读取自己数据目录和 think-like-author skill 目录里的 .bridge-token。"),
        { code: "no-token" }
      );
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

    // ---------- Bridge: bundled runtime and data folders ----------

    /**
     * <profile>/think-like-author: the local Zotero profile, not the Zotero data directory, which
     * users often sync between machines.
     */
    get profileBaseDir() {
      return PathUtils.join(Services.dirsvc.get("ProfD", Components.interfaces.nsIFile).path, "think-like-author");
    },

    /** Extracted bridge/ and skill/ (replaced on every plugin update). */
    get runtimeDir() {
      return PathUtils.join(this.profileBaseDir, "runtime");
    },

    /** sessions.json and .bridge-token of the bundled bridge (kept across updates). */
    get dataDir() {
      return PathUtils.join(this.profileBaseDir, "data");
    },

    configuredScript() {
      return getPref("bridgeScript", "").trim();
    },

    /** bridge/ folders of think-like-author skills cloned under ~/.agents, ~/.claude or ~/.codex. */
    legacyBridgeDirs() {
      let home = "";
      try {
        home = Services.dirsvc.get("Home", Components.interfaces.nsIFile).path;
      } catch {}
      if (!home) return [];
      return [".agents", ".claude", ".codex"].map((d) =>
        PathUtils.join(home, d, "skills", "think-like-author", "zotero-plugin", "bridge")
      );
    },

    /** The only .bridge-token files the plugin ever reads. */
    knownTokenFiles() {
      const files = [];
      const configured = this.configuredScript();
      if (configured) files.push(PathUtils.join(PathUtils.parent(configured), ".bridge-token"));
      files.push(PathUtils.join(this.dataDir, ".bridge-token"));
      for (const dir of this.legacyBridgeDirs()) files.push(PathUtils.join(dir, ".bridge-token"));
      return files;
    },

    /** Version check applies to the bundled runtime only; a bridgeScript of the user's choice is trusted. */
    isBridgeCurrent(health) {
      return bridgeIsCurrent(health, {
        version: this.version,
        strictVersion: !this.configuredScript() && Boolean(this.bundledRuntime),
      });
    },

    _io() {
      const listFiles = async (dir) => {
        if (!(await IOUtils.exists(dir))) return [];
        const out = [];
        for (const child of await IOUtils.getChildren(dir)) {
          const info = await IOUtils.stat(child);
          if (info.type === "directory") out.push(...(await listFiles(child)));
          else out.push(child);
        }
        return out;
      };
      return {
        readText: async (p) => ((await IOUtils.exists(p)) ? IOUtils.readUTF8(p) : null),
        writeText: async (p, text) => {
          await IOUtils.makeDirectory(PathUtils.parent(p), { createAncestors: true, ignoreExisting: true });
          await IOUtils.writeUTF8(p, text, { tmpPath: `${p}.tmp` });
        },
        remove: (p) => IOUtils.remove(p, { ignoreAbsent: true, recursive: true }),
        listFiles,
        join: (...parts) => PathUtils.join(...parts),
      };
    },

    _sha256Hex(text) {
      const bytes = Array.from(utf8Bytes(text));
      const hash = Components.classes["@mozilla.org/security/hash;1"].createInstance(Components.interfaces.nsICryptoHash);
      hash.init(hash.SHA256);
      hash.update(bytes, bytes.length);
      const bin = hash.finish(false);
      let hex = "";
      for (let i = 0; i < bin.length; i++) hex += bin.charCodeAt(i).toString(16).padStart(2, "0");
      return hex;
    },

    /** Extract the runtime once per plugin session. Resolves to its manifest, or null without one. */
    ensureBundledRuntime() {
      if (!this.runtimeReady) {
        this.runtimeReady = this._syncBundledRuntime().catch((e) => {
          this.runtimeReady = null;
          throw e;
        });
      }
      return this.runtimeReady;
    },

    async _syncBundledRuntime() {
      let manifestText = null;
      if (this.rootURI) {
        try {
          manifestText = await Zotero.File.getResourceAsync(this.rootURI + RUNTIME_MANIFEST);
        } catch {}
      }
      if (!manifestText) {
        // Loaded from the source folder (addon/), which has no runtime: fall back to a cloned skill
        debug("No bundled runtime in the plugin package");
        this.bundledRuntime = null;
        return null;
      }
      const { extracted, manifest } = await syncRuntime({
        manifestText,
        readBundled: (rel) => Zotero.File.getResourceAsync(this.rootURI + rel),
        runtimeDir: this.runtimeDir,
        io: this._io(),
        sha256Hex: (text) => this._sha256Hex(text),
      });
      this.bundledRuntime = manifest;
      debug(
        extracted
          ? `Extracted bridge and skill ${manifest.version} to ${this.runtimeDir}`
          : `Bridge and skill ${manifest.version} already in ${this.runtimeDir}`
      );
      return manifest;
    },

    /**
     * Which bridge to start. In order: the bridgeScript setting (its own folder holds the data,
     * as before); the runtime bundled in the plugin, with data under the profile; and, for a
     * plugin package without a runtime, a skill cloned under ~/.agents, ~/.claude or ~/.codex.
     */
    async resolveBridgeLaunch() {
      const configured = this.configuredScript();
      if (configured) {
        if (!(await IOUtils.exists(configured))) throw new Error(`配置项 bridgeScript 指向的文件不存在：${configured}`);
        const dir = PathUtils.parent(configured);
        return { kind: "configured", script: configured, workdir: dir, dataDir: dir, environment: {} };
      }

      const manifest = await this.ensureBundledRuntime();
      if (manifest) {
        const dataDir = this.dataDir;
        await IOUtils.makeDirectory(dataDir, { createAncestors: true, ignoreExisting: true });
        const from = await migrateLegacySessions({
          dataFile: PathUtils.join(dataDir, "sessions.json"),
          legacyFiles: this.legacyBridgeDirs().map((d) => PathUtils.join(d, "sessions.json")),
          io: this._io(),
        });
        if (from) debug(`Copied saved conversations from ${from}`);
        return {
          kind: "bundled",
          script: PathUtils.join(this.runtimeDir, "bridge", "server.mjs"),
          // Not the runtime folder: Windows cannot replace or delete a process's working directory
          workdir: dataDir,
          dataDir,
          environment: { TLA_BRIDGE_DATA_DIR: dataDir, TLA_SKILL_DIR: PathUtils.join(this.runtimeDir, "skill") },
        };
      }

      for (const dir of this.legacyBridgeDirs()) {
        const script = PathUtils.join(dir, "server.mjs");
        if (await IOUtils.exists(script)) return { kind: "legacy", script, workdir: dir, dataDir: dir, environment: {} };
      }
      return null;
    },

    /** sessions.json to show history from while no bridge runs (before the first start: the one it will copy). */
    async savedSessionsFile() {
      const configured = this.configuredScript();
      if (configured) return PathUtils.join(PathUtils.parent(configured), "sessions.json");
      if (this.bundledRuntime === undefined) {
        try {
          await this.ensureBundledRuntime();
        } catch {}
      }
      if (this.bundledRuntime !== null) {
        const file = PathUtils.join(this.dataDir, "sessions.json");
        if (await IOUtils.exists(file)) return file;
        for (const dir of this.legacyBridgeDirs()) {
          const legacy = PathUtils.join(dir, "sessions.json");
          try {
            if ((await IOUtils.exists(legacy)) && hasSavedSessions(await IOUtils.readUTF8(legacy))) return legacy;
          } catch {}
        }
        return file;
      }
      for (const dir of this.legacyBridgeDirs()) {
        if (await IOUtils.exists(PathUtils.join(dir, "server.mjs"))) return PathUtils.join(dir, "sessions.json");
      }
      return null;
    },

    // ---------- Bridge: auto-start ----------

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

    /**
     * Ask the bridge on the port to exit (and stop the one this plugin started), then wait for
     * the port to come free. Returns "stopped", "busy" (a reply is being written), "unsupported"
     * (no /shutdown), "no-token", or "failed".
     */
    async _stopBridgeOnPort(health) {
      let outcome = "failed";
      try {
        const token = await this._loadToken(health);
        const { fetchFn, AbortCtl } = this._fetchEnv();
        const ctrl = AbortCtl ? new AbortCtl() : null;
        const timer = ctrl ? setTimeout(() => ctrl.abort(), HEALTH_TIMEOUT_MS) : null;
        try {
          const res = await fetchFn(`${this.bridgeUrl}/shutdown`, {
            method: "POST",
            headers: { "X-TLA-Token": token, "Content-Type": "application/json" },
            body: "{}",
            signal: ctrl?.signal,
            cache: "no-store",
          });
          outcome = res.ok ? "stopped" : res.status === 409 ? "busy" : res.status === 404 ? "unsupported" : "failed";
        } finally {
          if (timer) clearTimeout(timer);
        }
      } catch (e) {
        outcome = e?.code === "no-token" ? "no-token" : "failed";
      }
      if (this.bridgeProc) {
        try {
          await this.bridgeProc.kill(500);
        } catch {}
        this.bridgeProc = null;
        if (outcome !== "busy") outcome = "stopped";
      }
      if (outcome === "stopped" && !(await this._waitForPortFree(5000))) outcome = "failed";
      return outcome;
    },

    _staleBridgeMessage(health, outcome) {
      const who = `端口 ${this.bridgePort || "17420"} 上运行着另一个版本的桥接 v${health.version || "?"}（进程 ${health.pid || "?"}）`;
      if (outcome === "busy") return `${who}，它正在生成一轮回复，暂时不能替换。等那一轮结束后再提问即可。`;
      return `${who}，插件无法自动关闭它。请关闭旧的 start-bridge 窗口，或重启 Zotero 后再提问。从 0.3.0 及更早的版本升级时只需这样做一次，之后插件更新会自动切换桥接。`;
    },

    /**
     * Make sure a current bridge is listening: start one, or replace a bridge of another version
     * (an update installed while Zotero runs) through its authenticated /shutdown.
     */
    async ensureBridgeRunning() {
      try {
        await this.ensureBundledRuntime();
      } catch (e) {
        debug(`Bundled runtime not ready: ${e?.message || e}`);
      }
      let health = await this.refreshBridge(true);
      if (this.isBridgeCurrent(health)) return health;
      if (this.bridgeStarting) return this.bridgeStarting;

      this.bridgeStarting = (async () => {
        if (health) {
          debug(`Replacing bridge v${health.version} (pid ${health.pid})`);
          const outcome = await this._stopBridgeOnPort(health);
          if (outcome !== "stopped") {
            const message = this._staleBridgeMessage(health, outcome);
            // It keeps the port. If it speaks this protocol and accepted a token, it answers this turn.
            if ((health.protocol || 1) === BRIDGE_PROTOCOL && this.bridgeToken && outcome !== "no-token") {
              debug(message);
              this.setBridgeState("stale", message, health);
              return health;
            }
            throw new Error(message);
          }
          this.bridgeToken = null;
        }

        const launch = await this.resolveBridgeLaunch();
        if (!launch) {
          throw new Error(
            "没有找到桥接脚本：插件包里没有内置桥接，~/.agents/skills/ 等目录下也没有 think-like-author。请重新安装插件，或在配置编辑器里设置 extensions.zotero.think-like-author.bridgeScript。"
          );
        }

        const { Subprocess } = ChromeUtils.importESModule("resource://gre/modules/Subprocess.sys.mjs");
        const nodeBin = await this.findNode(Subprocess);

        this.setBridgeState("starting", "正在启动本地桥接...", null);
        debug(`Starting ${launch.kind} bridge: ${nodeBin} ${launch.script} (data: ${launch.dataDir})`);
        this.bridgeLogTail = "";
        const port = this.bridgePort;
        const environment = { ...launch.environment };
        if (port) environment.TLA_BRIDGE_PORT = port;
        await IOUtils.makeDirectory(launch.workdir, { createAncestors: true, ignoreExisting: true });
        const proc = await Subprocess.call({
          command: nodeBin,
          arguments: [launch.script],
          workdir: launch.workdir,
          stderr: "stdout",
          environment,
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
          if (this.isBridgeCurrent(h)) {
            await this._loadToken(h);
            this.setBridgeState("ok", "桥接就绪", h);
            return h;
          }
          if (exitCode !== null) {
            const tail = this.bridgeLogTail.trim().split("\n").slice(-3).join(" ");
            throw new Error(`桥接进程启动后退出（退出码 ${exitCode}）${tail ? "：" + tail : ""}`);
          }
        }
        throw new Error("本地桥接启动超时。桥接的日志在「帮助 → 调试输出记录」里，以 [ThinkLikeAuthor] bridge: 开头。");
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

    assertWritable(libraryID) {
      const library = Zotero.Libraries.get(libraryID);
      if (library && !library.editable) throw new Error("这个文库是只读的，无法写入笔记");
    },

    /** Title used for a new note about this paper, e.g. "Think Like Author · 片段 #2 — <paper>". */
    defaultNoteTitle(parentItem, label = "") {
      let paperTitle = "";
      try {
        paperTitle = parentItem?.getField("title") || "";
      } catch {}
      paperTitle = paperTitle || "Paper";
      return label ? `Think Like Author · ${label} — ${paperTitle}` : `Think Like Author — ${paperTitle}`;
    },

    /**
     * Existing notes new text can be appended to: the child notes of a regular item, or, for a
     * standalone PDF, the notes this plugin linked to it. Notes in the trash are left out.
     */
    listTargetNotes(parentItem) {
      if (!parentItem) return [];
      let notes = [];
      try {
        if (parentItem.isRegularItem?.()) {
          notes = parentItem.getNotes(false).map((id) => Zotero.Items.get(id));
        } else {
          notes = (parentItem.relatedItems || [])
            .map((key) => Zotero.Items.getByLibraryAndKey(parentItem.libraryID, key))
            .filter((note) => note?.isNote?.() && note.hasTag(NOTE_TAG));
        }
      } catch (e) {
        Zotero.logError(e);
      }
      const targets = [];
      for (const note of notes) {
        if (!note?.isNote?.() || note.deleted) continue;
        let title = "";
        try {
          title = note.getNoteTitle() || "";
        } catch {}
        targets.push({ id: note.id, title: title.trim() || "（无标题笔记）", tagged: note.hasTag(NOTE_TAG), dateModified: note.dateModified || "" });
      }
      return sortNoteTargets(targets);
    },

    /**
     * Create a note from Markdown under the paper. A PDF without a parent item cannot hold child
     * notes, so there the note is standalone and linked to the PDF as a related item.
     */
    async saveNewNote(parentItem, markdown, heading = "") {
      if (!parentItem) throw new Error("没有选中文献");
      this.assertWritable(parentItem.libraryID);

      const note = new Zotero.Item("note");
      note.libraryID = parentItem.libraryID;
      if (parentItem.isRegularItem()) {
        note.parentItemID = parentItem.id;
      } else if (parentItem.parentItemID) {
        note.parentItemID = parentItem.parentItemID;
      }
      note.setNote(markdownToNoteHtml(markdown, String(heading || "").trim()));
      note.addTag(NOTE_TAG);
      if (!note.parentItemID) {
        note.addRelatedItem(parentItem);
      }
      // The paper stays selected, so its pane and the conversation remain on screen
      await note.saveTx({ skipSelect: true });
      if (!note.parentItemID) {
        parentItem.addRelatedItem(note);
        await parentItem.saveTx({ skipDateModifiedUpdate: true });
      }
      return note;
    },

    /** Add Markdown to the end of an existing note, under an optional section heading. */
    async appendToNote(noteID, markdown, sectionHeading = "") {
      const note = Zotero.Items.get(noteID);
      if (!note || !note.isNote?.() || note.deleted || !Zotero.Items.exists(note.id)) {
        throw new Error("目标笔记已被删除或移入回收站，请换一个保存位置");
      }
      this.assertWritable(note.libraryID);
      note.setNote(appendMarkdownToNoteHtml(note.getNote(), markdown, sectionHeading));
      if (!note.hasTag(NOTE_TAG)) note.addTag(NOTE_TAG);
      await note.saveTx();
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
     * Returns { messages, otherBackends } or null when neither source is available.
     */
    async _fetchSavedMessages(conv) {
      const clean = (list) => (Array.isArray(list) ? list.map((m) => ({ role: m.role, content: String(m.content ?? "") })) : []);
      if (this.bridge.kind === "ok") {
        const q = `itemKey=${encodeURIComponent(conv.paperKey)}&backend=${encodeURIComponent(conv.backend)}`;
        const res = await this.api(`/session?${q}`);
        if (!res.ok) return null;
        const data = await res.json();
        return {
          messages: clean(data.messages),
          otherBackends: Array.isArray(data.otherBackends) ? data.otherBackends : [],
        };
      }
      const file = await this.savedSessionsFile();
      if (!file) return null;
      if (!(await IOUtils.exists(file))) return { messages: [], otherBackends: [] };
      const store = JSON.parse(await IOUtils.readUTF8(file));
      const otherBackends = [];
      for (const [b] of BACKENDS) {
        if (b === conv.backend) continue;
        const other = store?.[`${conv.paperKey}::${b}`];
        if (Array.isArray(other?.messages) && other.messages.length > 0) {
          otherBackends.push({ backend: b, messageCount: other.messages.length, updatedAt: Number(other.updatedAt) || 0 });
        }
      }
      otherBackends.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      return {
        messages: clean(store?.[`${conv.paperKey}::${conv.backend}`]?.messages),
        otherBackends,
      };
    },

    /** Merge persisted and in-memory conversations of this paper under other backends. */
    findOtherBackends(conv) {
      if (!conv) return [];
      const map = new Map();
      for (const o of conv.otherBackends || []) {
        if (o && o.backend !== conv.backend && o.messageCount > 0) map.set(o.backend, { ...o });
      }
      for (const [b] of BACKENDS) {
        if (b === conv.backend) continue;
        const live = this.conversations.get(`${conv.paperKey}::${b}`);
        if (!live) continue;
        const count = live.messages.filter(isSavableMessage).length;
        if (count > 0) {
          map.set(b, { backend: b, messageCount: count, updatedAt: Date.now() });
        } else if (live.loaded) {
          map.delete(b);
        }
      }
      return [...map.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    },

    /** Copy a paper's saved transcript from another backend into `conv` so the user can continue here. */
    async importConversationFromBackend(conv, fromBackend) {
      if (!conv || !fromBackend || fromBackend === conv.backend || conv.running) return false;
      await this.ensureBridgeRunning();
      const res = await this.api("/session/copy", {
        method: "POST",
        body: { itemKey: conv.paperKey, fromBackend, toBackend: conv.backend },
      });
      if (res.status === 404) {
        throw new Error("当前桥接版本不支持跨后端接续对话，请重启 Zotero 后重试。");
      }
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || `导入对话失败 (${res.status})`);
      conv.messages = (Array.isArray(data.messages) ? data.messages : []).map((m) => ({
        role: m.role,
        content: String(m.content ?? ""),
      }));
      conv.loaded = true;
      conv.pendingReset = false;
      conv.emit("messages");
      return true;
    },

    /** Load the saved transcript into a conversation once per plugin session. */
    async loadSession(conv) {
      if (conv.loaded || conv.loading) return;
      conv.loading = true;
      try {
        const saved = await this._fetchSavedMessages(conv);
        if (saved && !conv.loaded) {
          // Saved turns come first; anything already on screen is newer
          conv.messages = [...saved.messages, ...conv.messages];
          conv.otherBackends = saved.otherBackends || [];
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

    stopRecommend(conv) {
      if (conv?.rec?.abortCtrl) {
        try {
          conv.rec.abortCtrl.abort();
        } catch {}
      }
    },

    syncAuthPanels() {
      for (const view of this.views.values()) {
        view.renderAuth();
        view.renderControls();
      }
    },

    stopAuthRelogin() {
      if (this.auth.abortCtrl) {
        try {
          this.auth.abortCtrl.abort();
        } catch {}
      }
    },

    /** Query the active backend CLI's logged-in account via the bridge (non-secret fields only). */
    async refreshAuthStatus(backend = this.backend, { preserveError = false } = {}) {
      if (this.auth.running) return;
      this.auth.backend = backend;
      this.auth.loading = true;
      if (!preserveError) this.auth.error = "";
      this.syncAuthPanels();
      try {
        await this.ensureBridgeRunning();
        if (this.auth.backend !== backend || this.auth.running) return;
        const res = await this.api(`/auth/status?backend=${encodeURIComponent(backend)}`);
        if (res.status === 404) {
          throw new Error("当前桥接版本不支持在插件内查看或切换账号，请重启 Zotero 或更新桥接脚本。");
        }
        const data = await res.json();
        if (!res.ok) throw new Error(data?.error || `查询登录状态失败 (${res.status})`);
        if (this.auth.backend !== backend) return;
        this.auth.info = data;
      } catch (err) {
        if (this.auth.backend !== backend) return;
        if (!preserveError || !this.auth.error) this.auth.error = String(err?.message || err);
      } finally {
        if (this.auth.backend === backend) this.auth.loading = false;
        this.syncAuthPanels();
      }
    },

    /**
     * Log out the stale account and launch browser OAuth login for `backend` right from Zotero.
     * On success, old CLI sessionIds for that backend are cleared while preserving chat history.
     */
    async startAuthRelogin(backend = this.backend) {
      if (this.auth.running) return;
      const a = this.auth;
      a.open = true;
      a.backend = backend;
      a.loading = false;
      a.running = true;
      a.startedAt = Date.now();
      a.statusText = "连接本地桥接...";
      a.loginUrl = "";
      a.error = "";
      a.notice = "";
      this.syncAuthPanels();

      const { AbortCtl } = this._fetchEnv();
      a.abortCtrl = AbortCtl ? new AbortCtl() : null;
      const signal = a.abortCtrl?.signal;
      let failure = null;
      let donePayload = null;

      try {
        await this.ensureBridgeRunning();
        if (signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });

        a.statusText = `正在退出旧账号并打开 ${backend} 登录页...`;
        this.syncAuthPanels();

        const res = await this.api("/auth/relogin", {
          method: "POST",
          signal,
          body: { backend, logoutFirst: true },
        });
        if (res.status === 404) {
          throw new Error("当前桥接版本不支持在插件内切换账号，请重启 Zotero 或更新桥接脚本。");
        }
        if (!res.ok) {
          let detail = await res.text();
          try {
            detail = JSON.parse(detail).error || detail;
          } catch {}
          throw new Error(detail || `启动重登失败 (${res.status})`);
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder("utf-8");
        let buf = "";

        const processBlock = (block) => {
          let evName = "message";
          const dataLines = [];
          for (const line of block.split(/\r?\n/)) {
            if (line.startsWith("event:")) evName = line.slice(6).trim();
            else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
          }
          if (!dataLines.length) return;
          let payload;
          try {
            payload = JSON.parse(dataLines.join("\n"));
          } catch {
            return;
          }
          if (evName === "status" && payload.text) {
            a.statusText = payload.text;
            this.syncAuthPanels();
          } else if (evName === "url" && typeof payload.url === "string" && /^https:\/\//i.test(payload.url)) {
            a.loginUrl = payload.url;
            this.syncAuthPanels();
          } else if (evName === "done") {
            donePayload = payload;
          } else if (evName === "error") {
            throw new Error(payload.message || "重新登录失败");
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
        if (!donePayload) throw new Error("登录连接中断，请确认浏览器授权是否完成。");
      } catch (err) {
        failure = err;
      }

      a.abortCtrl = null;
      a.running = false;
      a.statusText = "";
      a.loginUrl = "";

      if (failure) {
        const aborted = failure.name === "AbortError" || signal?.aborted;
        if (aborted) {
          a.error = "";
          a.notice = "已取消登录";
        } else {
          const msg = String(failure.message || failure);
          debug(`Auth relogin failed: ${msg}`);
          a.error = msg;
        }
        this.syncAuthPanels();
        if (!this.shuttingDown && !String(a.error).includes("当前桥接版本不支持")) {
          this.refreshAuthStatus(backend, { preserveError: true });
        }
      } else {
        a.info = donePayload.status || null;
        a.error = "";
        const detail = a.info?.detail || "";
        const cleared = Number(donePayload.clearedSessions) || 0;
        a.notice = `已重新登录${detail ? `：${detail}` : ""}${cleared > 0 ? `（已重置 ${cleared} 篇旧会话，聊天记录已保留）` : ""}`;
        this.modelsLoaded.delete(backend);
        this.syncAuthPanels();
        this.refreshBridge(true);
        this.loadModels(backend, { force: true });
      }
    },

    clearRecommendations(conv) {
      if (!conv?.rec) return;
      this.stopRecommend(conv);
      const rec = conv.rec;
      rec.open = false;
      rec.running = false;
      rec.status = "";
      rec.startedAt = 0;
      rec.items = [];
      rec.selected = new Set();
      rec.savedIds = new Set();
      rec.messageCount = 0;
      rec.error = "";
      rec.fallback = false;
      rec.abortCtrl = null;
      conv.emit("rec");
    },

    async resetConversation(conv) {
      this.stopRun(conv);
      this.clearRecommendations(conv);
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
     * Ask the local CLI to distill the current conversation into checkable note cards.
     * Stateless: never touches the paper's CLI session or sessions.json, and stays alive
     * across item/tab switches just like startRun().
     */
    async startRecommend(conv, paper) {
      if (!conv || !paper || conv.rec.running) return;
      const savable = conv.messages.filter(isSavableMessage);
      const rec = conv.rec;
      if (!savable.some((m) => m.role === "assistant")) {
        rec.open = true;
        rec.error = "当前对话还没有可提炼的 AI 回复，请先拆解论文或提问。";
        conv.emit("rec");
        return;
      }

      rec.open = true;
      rec.running = true;
      rec.startedAt = Date.now();
      rec.status = "连接本地桥接...";
      rec.error = "";
      conv.emit("rec");

      const { AbortCtl } = this._fetchEnv();
      rec.abortCtrl = AbortCtl ? new AbortCtl() : null;
      const signal = rec.abortCtrl?.signal;
      let failure = null;
      let result = null;

      try {
        await this.ensureBridgeRunning();
        if (signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });

        rec.status = `正在用 ${conv.backend} 提炼值得存入笔记的要点...`;
        conv.emit("rec-status");

        const res = await this.api("/recommend-notes", {
          method: "POST",
          signal,
          body: {
            itemKey: conv.paperKey,
            backend: conv.backend,
            model: this.getModel(conv.backend),
            title: paper.title,
            authors: paper.authors,
            year: paper.year,
            messages: savable.map((m) => ({ role: m.role, content: m.content })),
          },
        });

        if (res.status === 404) {
          throw new Error("当前桥接版本不支持「推荐笔记」，请重启 Zotero 或更新桥接脚本。");
        }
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

        const processBlock = (block) => {
          let evName = "message";
          const dataLines = [];
          for (const line of block.split(/\r?\n/)) {
            if (line.startsWith("event:")) evName = line.slice(6).trim();
            else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
          }
          if (!dataLines.length) return;
          let payload;
          try {
            payload = JSON.parse(dataLines.join("\n"));
          } catch {
            return;
          }
          if (evName === "status" && payload.text) {
            rec.status = payload.text;
            conv.emit("rec-status");
          } else if (evName === "done") {
            result = payload;
          } else if (evName === "error") {
            throw new Error(payload.message || "提炼推荐笔记失败");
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
        if (!result || !Array.isArray(result.items) || !result.items.length) {
          throw new Error("与桥接的连接中断或未收到推荐结果");
        }
      } catch (err) {
        failure = err;
      }

      rec.abortCtrl = null;
      rec.running = false;
      rec.status = "";

      if (failure) {
        const aborted = failure.name === "AbortError" || signal?.aborted;
        if (aborted) {
          rec.error = "";
          if (!rec.items.length) rec.open = false;
        } else {
          const msg = String(failure.message || failure);
          debug(`Recommend notes failed: ${msg}`);
          rec.error = msg;
        }
      } else {
        rec.items = result.items;
        rec.selected = new Set(result.items.map((x) => x.id));
        rec.savedIds = new Set();
        rec.messageCount = Number(result.messageCount) || savable.length;
        rec.fallback = Boolean(result.fallback);
        rec.error = "";
      }
      conv.emit("rec");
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
        this.clearRecommendations(conv);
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
            model: this.getModel(conv.backend),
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
            msg += this.configuredScript()
              ? `\n配置项 bridgeScript 指向的桥接是 v${bridgeVersion}，插件是 v${this.version}。请更新那份桥接脚本。`
              : `\n端口上的桥接是 v${bridgeVersion}，插件是 v${this.version}。请关闭旧的 start-bridge 窗口或重启 Zotero。`;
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
      const authBtn = el(doc, "button", "tla-btn tla-btn-sm tla-auth-btn", "账号");
      authBtn.title = "查看当前登录账号，或在 Zotero 内一键切换 / 重新登录";
      const expandBtn = el(doc, "button", "tla-btn tla-btn-sm tla-expand", "加高");
      const resetBtn = el(doc, "button", "tla-btn tla-btn-sm", "新对话");
      controls.append(startBridgeBtn, selectWrap, authBtn, expandBtn, resetBtn);
      topbar.append(statusWrap, controls);

      // Model selector row (per-backend remembered, with live CLI discovery & custom ID input)
      const modelRow = el(doc, "div", "tla-model-row");
      const modelLabel = el(doc, "span", "tla-model-label", "模型");
      const modelSelect = el(doc, "select", "tla-select tla-model-select");
      modelSelect.title = "为当前后端选择模型（各后端分别记住）";
      const modelSelectWrap = el(doc, "span", "tla-select-wrap");
      modelSelectWrap.appendChild(modelSelect);
      const modelRefreshBtn = el(doc, "button", "tla-btn tla-btn-sm", "刷新模型");
      modelRefreshBtn.title = "重新从本地 CLI 读取可用模型列表";
      modelRow.append(modelLabel, modelSelectWrap, modelRefreshBtn);

      const modelCustomRow = el(doc, "div", "tla-model-custom");
      modelCustomRow.hidden = true;
      const modelCustomInput = el(doc, "input", "tla-input");
      modelCustomInput.type = "text";
      modelCustomInput.placeholder = "输入模型 ID（如 opus / sonnet / gpt-5.4）";
      const modelCustomApply = el(doc, "button", "tla-btn tla-btn-sm tla-btn-primary", "应用");
      const modelCustomCancel = el(doc, "button", "tla-btn tla-btn-sm", "取消");
      modelCustomRow.append(modelCustomInput, modelCustomApply, modelCustomCancel);

      // Account status & one-click relogin panel
      const authPanel = el(doc, "div", "tla-auth");
      authPanel.hidden = true;
      const authHead = el(doc, "div", "tla-auth-head");
      const authTitle = el(doc, "span", "tla-auth-title", "账号与登录");
      const authHeadBtns = el(doc, "div", "tla-rec-tools");
      const authRefreshBtn = el(doc, "button", "tla-btn tla-btn-sm", "刷新");
      const authCloseBtn = el(doc, "button", "tla-btn tla-btn-sm", "收起");
      authHeadBtns.append(authRefreshBtn, authCloseBtn);
      authHead.append(authTitle, authHeadBtns);
      const authRow = el(doc, "div", "tla-auth-row");
      const authDot = el(doc, "span", "tla-dot");
      const authDetail = el(doc, "span", "tla-auth-detail");
      authRow.append(authDot, authDetail);
      const authNotice = el(doc, "div", "tla-auth-notice");
      authNotice.hidden = true;
      const authErr = el(doc, "div", "tla-auth-err");
      authErr.hidden = true;
      const authActions = el(doc, "div", "tla-auth-actions");
      const authReloginBtn = el(doc, "button", "tla-btn tla-btn-sm tla-btn-primary", "切换 / 重登账号");
      const authOpenUrlBtn = el(doc, "button", "tla-btn tla-btn-sm tla-btn-accent", "在浏览器打开登录页");
      authOpenUrlBtn.hidden = true;
      const authCancelBtn = el(doc, "button", "tla-btn tla-btn-sm", "取消登录");
      authCancelBtn.hidden = true;
      authActions.append(authReloginBtn, authOpenUrlBtn, authCancelBtn);
      authPanel.append(authHead, authRow, authNotice, authErr, authActions);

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

      const chatBox = el(doc, "div", "tla-chat tla-chat-empty");

      // Drag handle under the chat area
      const resizer = el(doc, "div", "tla-resizer");
      resizer.setAttribute("role", "separator");
      resizer.setAttribute("aria-orientation", "horizontal");
      resizer.setAttribute("aria-label", "调整对话区高度");
      resizer.setAttribute("tabindex", "0");
      resizer.title = "拖动调整对话区高度，双击恢复默认高度";
      resizer.hidden = true;

      // Selection bar of the pick-messages mode
      const pickBar = el(doc, "div", "tla-pickbar");
      pickBar.hidden = true;
      const pickAllBtn = el(doc, "button", "tla-btn tla-btn-sm", "全选");
      const pickRepliesBtn = el(doc, "button", "tla-btn tla-btn-sm", "仅AI回复");
      const pickNoneBtn = el(doc, "button", "tla-btn tla-btn-sm", "清空");
      const pickSaveBtn = el(doc, "button", "tla-btn tla-btn-sm tla-btn-primary", "保存所选 (0)");
      const pickCancelBtn = el(doc, "button", "tla-btn tla-btn-sm", "取消");
      pickBar.append(pickAllBtn, pickRepliesBtn, pickNoneBtn, el(doc, "span", "tla-spacer"), pickSaveBtn, pickCancelBtn);

      // AI-recommended note cards panel
      const recPanel = el(doc, "div", "tla-rec");
      recPanel.hidden = true;
      const recHead = el(doc, "div", "tla-rec-head");
      const recHeadLeft = el(doc, "div", "tla-rec-head-left");
      const recMeta = el(doc, "span", "tla-rec-meta");
      recHeadLeft.append(el(doc, "span", "tla-rec-heading", "推荐存入笔记"), recMeta);
      const recTools = el(doc, "div", "tla-rec-tools");
      const recAllBtn = el(doc, "button", "tla-btn tla-btn-sm", "全选");
      const recNoneBtn = el(doc, "button", "tla-btn tla-btn-sm", "清空");
      const recRefreshBtn = el(doc, "button", "tla-btn tla-btn-sm", "重新提炼");
      const recCancelBtn = el(doc, "button", "tla-btn tla-btn-sm", "取消提炼");
      const recCloseBtn = el(doc, "button", "tla-btn tla-btn-sm", "收起");
      recTools.append(recAllBtn, recNoneBtn, recRefreshBtn, recCancelBtn, recCloseBtn);
      recHead.append(recHeadLeft, recTools);
      const recStale = el(doc, "div", "tla-rec-stale", "对话有新增回复，可点「重新提炼」更新推荐");
      recStale.hidden = true;
      const recLoading = el(doc, "div", "tla-rec-loading");
      recLoading.hidden = true;
      const recLoadDot = el(doc, "span", "tla-dot busy");
      const recLoadText = el(doc, "span");
      recLoading.append(recLoadDot, recLoadText);
      const recErrBox = el(doc, "div", "tla-rec-err-box");
      recErrBox.hidden = true;
      const recErrText = el(doc, "div", "tla-rec-err");
      const recRetryBtn = el(doc, "button", "tla-btn tla-btn-sm", "重试");
      recErrBox.append(recErrText, recRetryBtn);
      const recList = el(doc, "div", "tla-rec-list");
      recList.hidden = true;
      const recFoot = el(doc, "div", "tla-rec-foot");
      recFoot.hidden = true;
      const recSaveBtn = el(doc, "button", "tla-btn tla-btn-sm tla-btn-primary", "存入所选 (0)");
      recFoot.append(recSaveBtn);
      recPanel.append(recHead, recStale, recLoading, recErrBox, recList, recFoot);

      // Save-note drawer
      const drawer = el(doc, "div", "tla-drawer");
      drawer.hidden = true;
      const drawerHead = el(doc, "div", "tla-drawer-head");
      const drawerSrc = el(doc, "span", "tla-drawer-src");
      drawerHead.append(el(doc, "span", "tla-drawer-title", "存入 Zotero 笔记"), drawerSrc);
      const drawerPaper = el(doc, "div", "tla-drawer-paper");
      drawerPaper.hidden = true;
      const targetSelect = el(doc, "select", "tla-select tla-drawer-target");
      targetSelect.title = "保存位置：新建一条笔记，或追加到这篇论文已有的笔记末尾";
      const targetWrap = el(doc, "span", "tla-select-wrap");
      targetWrap.appendChild(targetSelect);
      const headingInput = el(doc, "input", "tla-input tla-drawer-heading");
      headingInput.type = "text";
      const draftText = el(doc, "textarea", "tla-textarea tla-drawer-text");
      draftText.rows = 7;
      draftText.title = "存入前可以删改，支持 Markdown";
      const drawerErr = el(doc, "div", "tla-drawer-err");
      drawerErr.hidden = true;
      const drawerActions = el(doc, "div", "tla-drawer-actions");
      const drawerCancelBtn = el(doc, "button", "tla-btn", "取消");
      const drawerConfirmBtn = el(doc, "button", "tla-btn tla-btn-primary", "确认存入");
      drawerActions.append(drawerCancelBtn, drawerConfirmBtn);
      drawer.append(drawerHead, drawerPaper, targetWrap, headingInput, draftText, drawerErr, drawerActions);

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
      const saveGroup = el(doc, "div", "tla-save-group");
      const recBtn = el(doc, "button", "tla-btn tla-btn-sm tla-recommend-btn", "推荐笔记");
      recBtn.title = "让 AI 从当前对话提炼最值得存入笔记的要点卡片，自由勾选后保存";
      const selBtn = el(doc, "button", "tla-btn tla-btn-sm tla-save-selection", "划选存笔记");
      const pickBtn = el(doc, "button", "tla-btn tla-btn-sm tla-pick-toggle", "选条存笔记");
      pickBtn.title = "勾选几条消息，一起存入笔记";
      const saveAllBtn = el(doc, "button", "tla-btn tla-btn-sm tla-save-all", "整段对话存入笔记");
      saveGroup.append(recBtn, selBtn, pickBtn, saveAllBtn);
      const sendWrap = el(doc, "div", "tla-controls");
      const stopBtn = el(doc, "button", "tla-btn", "停止");
      const sendBtn = el(doc, "button", "tla-btn tla-btn-primary", "发送");
      sendWrap.append(stopBtn, sendBtn);
      footer.append(saveGroup, sendWrap);
      const toast = el(doc, "div", "tla-toast");
      composer.append(textarea, footer, toast);

      root.append(topbar, modelRow, modelCustomRow, authPanel, paperBox, starters, chatBox, resizer, pickBar, recPanel, drawer, chipsRow, composer);

      const runButtons = [btnMode1, btnMode1Full, btnMode2, chipContinue, chipPlain, chipCracks, sendBtn];

      // Listeners on the window and the document outlive this pane unless removed in destroy()
      const outerListeners = [];
      const listenOuter = (target, type, handler, options) => {
        target.addEventListener(type, handler, options);
        const entry = { target, type, handler, options };
        outerListeners.push(entry);
        return () => {
          target.removeEventListener(type, handler, options);
          const idx = outerListeners.indexOf(entry);
          if (idx !== -1) outerListeners.splice(idx, 1);
        };
      };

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
        drag: null,
        selectionText: "",
        heldSelection: "",
        ctxMenu: null,
        pickMode: false,
        picked: new Set(), // message objects ticked in pick mode
        pickBoxes: new Map(), // message object -> { box, card }
        draft: null, // what the save drawer is holding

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
          const rec = this.conv?.rec;
          const recRunning = Boolean(rec?.running);
          const recOpen = Boolean(rec?.open);
          const authRunning = Boolean(self.auth.running);
          const hasPaper = Boolean(this.paper);
          const hasMessages = Boolean(this.conv?.messages.length);
          // Follow-up chips and note saving refer to an earlier reply, so they need one
          const hasReply = Boolean(this.conv?.messages.some((m) => m.role === "assistant" && isSavableMessage(m)));
          for (const btn of runButtons) btn.disabled = running || !hasPaper;
          stopBtn.hidden = !running;
          resetBtn.disabled = !hasPaper || (!hasMessages && !running);
          expandBtn.disabled = !hasMessages;
          authBtn.classList.toggle("tla-btn-on", self.auth.open);
          authBtn.setAttribute("aria-pressed", String(self.auth.open));
          authBtn.textContent = authRunning ? "登录中..." : "账号";
          recBtn.disabled = (!hasReply && !recOpen && !recRunning) || (running && !recOpen);
          recBtn.classList.toggle("tla-btn-on", recOpen);
          recBtn.setAttribute("aria-pressed", String(recOpen));
          recBtn.textContent = recRunning ? "提炼中..." : "推荐笔记";
          saveAllBtn.disabled = !hasReply || running;
          pickBtn.disabled = !hasReply && !this.pickMode;
          chipsRow.hidden = !hasReply;
          backendSelect.disabled = authRunning;

          if ((running || recRunning || authRunning) && !this.tickTimer) {
            this.tickTimer = setInterval(() => {
              this.renderStatus();
              this.renderRecommendStatus();
              this.renderAuthStatus();
            }, 1000);
          } else if (!running && !recRunning && !authRunning && this.tickTimer) {
            clearInterval(this.tickTimer);
            this.tickTimer = null;
          }
          this.renderSelectionButton();
          this.renderPickBar();
          this.renderStatus();
          this.renderRecommendStatus();
          this.renderAuthStatus();
          modelSelect.disabled = running;
        },

        renderModels() {
          if (this.destroyed) return;
          const backend = self.backend;
          const current = self.getModel(backend);
          const loading = self.modelsLoading.has(backend);
          const options = mergeModelOptions(self.modelsByBackend[backend], current);

          modelSelect.replaceChildren();
          for (const optInfo of options) {
            const opt = el(doc, "option", null, optInfo.label);
            opt.value = optInfo.value;
            modelSelect.appendChild(opt);
          }
          modelSelect.value = current || "";
          modelRefreshBtn.disabled = loading;
          modelRefreshBtn.textContent = loading ? "读取中..." : "刷新模型";
        },

        // --- Backend account status & in-Zotero relogin

        renderAuthStatus() {
          if (this.destroyed || !self.auth.open) return;
          const a = self.auth;
          if (a.running) {
            const secs = Math.max(0, Math.round((Date.now() - a.startedAt) / 1000));
            authDot.className = "tla-dot busy";
            authDetail.textContent = `${a.statusText || "正在等待浏览器授权..."} · ${secs}s`;
          }
        },

        renderAuth() {
          if (this.destroyed) return;
          const a = self.auth;
          authPanel.hidden = !a.open;
          if (!a.open) return;

          const activeBackend = a.backend || self.backend;
          const label = BACKENDS.find(([id]) => id === activeBackend)?.[1] || activeBackend;
          authTitle.textContent = `账号与登录 · ${label}`;

          if (a.running) {
            this.renderAuthStatus();
          } else if (a.loading) {
            authDot.className = "tla-dot busy";
            authDetail.textContent = "正在查询当前登录账号...";
          } else if (a.info && a.info.backend === activeBackend) {
            authDot.className = `tla-dot ${a.info.loggedIn === true ? "ok" : a.info.loggedIn === false ? "err" : ""}`;
            authDetail.textContent = a.info.detail || (a.info.loggedIn ? "已登录" : "未登录");
          } else {
            authDot.className = "tla-dot";
            authDetail.textContent = "点击「刷新」查看登录状态，或直接点「切换 / 重登账号」";
          }

          authNotice.hidden = !a.notice;
          authNotice.textContent = a.notice || "";
          authErr.hidden = !a.error;
          authErr.textContent = a.error || "";

          authRefreshBtn.disabled = a.running || a.loading;
          authReloginBtn.hidden = a.running;
          authReloginBtn.disabled = a.loading || (a.info?.backend === activeBackend && a.info?.installed === false);
          authCancelBtn.hidden = !a.running;
          authOpenUrlBtn.hidden = !(a.running && a.loginUrl);
        },

        // --- AI-recommended note cards

        renderRecommendStatus() {
          if (this.destroyed) return;
          const rec = this.conv?.rec;
          if (!rec || !rec.open) return;
          if (rec.running) {
            const secs = Math.max(0, Math.round((Date.now() - rec.startedAt) / 1000));
            const label = `${rec.status || "正在提炼推荐笔记..."} · ${secs}s`;
            recLoadText.textContent = label;
            recMeta.textContent = `提炼中 · ${secs}s`;
          } else if (rec.items.length) {
            const count = rec.items.filter((item) => rec.selected.has(item.id)).length;
            recMeta.textContent = `共 ${rec.items.length} 条 · 已选 ${count} 条`;
          } else {
            recMeta.textContent = "";
          }
        },

        renderRecommend() {
          if (this.destroyed) return;
          const conv = this.conv;
          const rec = conv?.rec;
          const show = Boolean(rec && rec.open && this.paper);
          recPanel.hidden = !show;
          if (!show) return;

          const running = rec.running;
          const hasItems = rec.items.length > 0;
          const savableCount = this.savableMessages().length;
          const isStale = !running && hasItems && rec.messageCount > 0 && savableCount > rec.messageCount;

          recAllBtn.hidden = running || !hasItems;
          recNoneBtn.hidden = running || !hasItems;
          recRefreshBtn.hidden = running;
          recRefreshBtn.disabled = Boolean(conv.running) || !this.savableMessages().some((m) => m.role === "assistant");
          recCancelBtn.hidden = !running;
          recStale.hidden = !isStale;
          recLoading.hidden = !running;
          recErrBox.hidden = running || !rec.error;
          recErrText.textContent = rec.error || "";
          recList.hidden = running || !hasItems;
          recFoot.hidden = running || !hasItems;

          if (!running && hasItems) {
            const frag = doc.createDocumentFragment();
            for (const item of rec.items) {
              const checked = rec.selected.has(item.id);
              const saved = rec.savedIds.has(item.id);
              const card = el(doc, "div", `tla-rec-card${checked ? " checked" : ""}${saved ? " saved" : ""}`);

              const box = el(doc, "input", "tla-pick");
              box.type = "checkbox";
              box.checked = checked;
              box.title = "勾选后一起存入笔记";
              const syncCheck = () => {
                if (box.checked) rec.selected.add(item.id);
                else rec.selected.delete(item.id);
                card.classList.toggle("checked", box.checked);
                this.syncRecommendSelection();
              };
              box.addEventListener("change", syncCheck);

              const cardBody = el(doc, "div", "tla-rec-body");
              const cardHead = el(doc, "div", "tla-rec-card-head");
              cardHead.append(el(doc, "span", "tla-rec-cat", item.category || "核心要点"));
              if (saved) cardHead.append(el(doc, "span", "tla-rec-saved-badge", "已存入"));
              cardHead.append(el(doc, "span", "tla-rec-card-title", item.title || "推荐要点"));
              cardHead.addEventListener("click", () => {
                box.checked = !box.checked;
                syncCheck();
              });
              cardBody.appendChild(cardHead);

              if (item.reason) {
                cardBody.appendChild(el(doc, "div", "tla-rec-reason", `推荐理由：${item.reason}`));
              }

              const mdNode = el(doc, "div", "tla-rec-md");
              renderMarkdownToNode(doc, mdNode, item.markdown);
              cardBody.appendChild(mdNode);

              const cardFoot = el(doc, "div", "tla-rec-card-foot");
              const saveOneBtn = el(doc, "button", "tla-btn tla-btn-sm", "仅存这条");
              saveOneBtn.addEventListener("click", () => {
                const targetConv = conv;
                this.openDrawer({
                  markdown: recommendedCardsToMarkdown([item]),
                  label: recommendedCardsLabel([item]),
                  afterSave: () => {
                    targetConv.rec.savedIds.add(item.id);
                    targetConv.rec.selected.delete(item.id);
                    targetConv.emit("rec");
                  },
                });
              });
              cardFoot.appendChild(saveOneBtn);
              cardBody.appendChild(cardFoot);

              card.append(box, cardBody);
              frag.appendChild(card);
            }
            recList.replaceChildren(frag);
          } else {
            recList.replaceChildren();
          }
          this.syncRecommendSelection();
          this.renderRecommendStatus();
        },

        syncRecommendSelection() {
          const rec = this.conv?.rec;
          if (!rec) return;
          const chosen = rec.items.filter((item) => rec.selected.has(item.id));
          recSaveBtn.textContent = `存入所选 (${chosen.length})`;
          recSaveBtn.disabled = !chosen.length;
          this.renderRecommendStatus();
        },

        // --- chat height

        applyChatHeight() {
          if (this.destroyed || this.drag) return;
          const saved = clampChatHeight(self.chatHeight, win.innerHeight);
          const height = self.chatExpanded ? expandedChatHeight(saved, win.innerHeight) : saved;
          chatBox.style.height = `${height}px`;
          expandBtn.textContent = self.chatExpanded ? "还原" : "加高";
          expandBtn.title = self.chatExpanded ? "回到你设定的对话区高度" : "临时加高对话区，方便通读长回复";
          expandBtn.setAttribute("aria-pressed", String(self.chatExpanded));
          expandBtn.classList.toggle("tla-btn-on", self.chatExpanded);
        },

        startDrag(e) {
          if (e.button !== 0 || this.drag || this.destroyed) return;
          e.preventDefault();
          const pointerId = e.pointerId;
          const startY = e.clientY;
          const startHeight = chatBox.getBoundingClientRect().height;
          let height = startHeight;
          let moved = false;
          const removers = [];

          const finish = (commit) => {
            if (!this.drag) return;
            for (const remove of removers) remove();
            try {
              resizer.releasePointerCapture(pointerId);
            } catch {}
            resizer.classList.remove("dragging");
            root.classList.remove("tla-resizing");
            this.drag = null;
            if (this.destroyed) return;
            if (commit && moved) self.setChatHeight(height);
            else this.applyChatHeight();
          };
          const onMove = (ev) => {
            if (ev.pointerId !== pointerId) return;
            if (!moved && Math.abs(ev.clientY - startY) < 2) return;
            moved = true;
            height = clampChatHeight(startHeight + ev.clientY - startY, win.innerHeight);
            chatBox.style.height = `${height}px`;
          };
          const onEnd = (ev) => {
            if (ev.pointerId !== pointerId) return;
            finish(ev.type === "pointerup");
          };

          this.drag = { cancel: () => finish(false) };
          removers.push(
            listenOuter(win, "pointermove", onMove, true),
            listenOuter(win, "pointerup", onEnd, true),
            listenOuter(win, "pointercancel", onEnd, true),
            listenOuter(win, "blur", () => finish(false), false)
          );
          try {
            resizer.setPointerCapture(pointerId);
          } catch {}
          resizer.classList.add("dragging");
          root.classList.add("tla-resizing");
        },

        // --- text selected in the chat

        readChatSelection() {
          const sel = win.getSelection?.();
          if (!sel || sel.isCollapsed || !sel.rangeCount) return "";
          if (!chatBox.contains(sel.anchorNode) || !chatBox.contains(sel.focusNode)) return "";
          return sel.toString().trim();
        },

        updateSelection() {
          if (this.destroyed) return;
          const text = this.readChatSelection();
          if (text === this.selectionText) return;
          this.selectionText = text;
          this.renderSelectionButton();
        },

        renderSelectionButton() {
          const active = Boolean(this.selectionText && this.paper);
          selBtn.disabled = !active;
          selBtn.classList.toggle("tla-btn-accent", active);
          selBtn.title = active ? `把划选的 ${this.selectionText.length} 个字存入笔记` : "先在对话里划选一段文字";
        },

        async quickSaveSelection(markdown) {
          if (this.destroyed || !this.paper) return;
          const text = String(markdown || "").trim();
          if (!text) return;
          const parentItem = this.paper.parentItem;
          try {
            const targets = self.listTargetNotes(parentItem);
            const own = targets.find((t) => t.tagged);
            let done;
            if (own) {
              await self.appendToNote(own.id, text, "划选摘录");
              const t = own.title || "";
              done = `已快速追加到笔记「${t.length > 30 ? `${t.slice(0, 29)}…` : t}」`;
            } else {
              const title = self.defaultNoteTitle(parentItem, "划选摘录");
              const note = await self.saveNewNote(parentItem, text, title);
              done = note.parentItemID ? "已快速新建这篇论文的 Zotero 子笔记" : "已快速新建独立笔记，并关联到这个 PDF";
            }
            if (!this.destroyed) this.showToast(done);
          } catch (err) {
            Zotero.logError(err);
            if (this.destroyed) return;
            this.openDrawer({ markdown: text, label: "划选摘录" });
            this.showDrawerError(`快速写入笔记失败：${err?.message || err}`);
          }
        },

        openSelectionContextMenu(e) {
          if (this.destroyed || !this.paper) return;
          const text = this.readChatSelection();
          if (!text) return;
          e.preventDefault();
          e.stopPropagation();

          if (!this.ctxMenu && typeof doc.createXULElement === "function") {
            const host = doc.getElementById("mainPopupSet") || doc.documentElement;
            const popup = doc.createXULElement("menupopup");
            popup.className = "tla-selection-menu";
            host.appendChild(popup);
            this.ctxMenu = popup;
          }
          if (!this.ctxMenu) {
            this.openDrawer({ markdown: text, label: "划选摘录" });
            return;
          }

          const popup = this.ctxMenu;
          popup.replaceChildren();

          const addItem = (label, onCommand) => {
            const mi = doc.createXULElement("menuitem");
            mi.setAttribute("label", label);
            mi.addEventListener("command", onCommand);
            popup.appendChild(mi);
          };

          addItem("划选存入笔记（编辑 / 追加）", () => {
            this.openDrawer({ markdown: text, label: "划选摘录" });
          });
          addItem("直接快速存入笔记", () => {
            this.quickSaveSelection(text);
          });
          popup.appendChild(doc.createXULElement("menuseparator"));
          addItem("复制选中文字", () => {
            try {
              Zotero.Utilities.Internal.copyTextToClipboard(text);
              this.showToast("已复制到剪贴板");
            } catch (err) {
              this.showToast(`复制失败：${err?.message || err}`, true);
            }
          });

          try {
            popup.openPopupAtScreen(e.screenX, e.screenY, true);
          } catch {
            this.openDrawer({ markdown: text, label: "划选摘录" });
          }
        },

        // --- pick-messages mode

        savableMessages() {
          return this.conv ? this.conv.messages.filter(isSavableMessage) : [];
        },

        renderPickBar() {
          pickBar.hidden = !this.pickMode;
          pickBtn.classList.toggle("tla-btn-on", this.pickMode);
          pickBtn.setAttribute("aria-pressed", String(this.pickMode));
          if (!this.pickMode) return;
          const valid = new Set(this.savableMessages());
          for (const m of [...this.picked]) {
            if (!valid.has(m)) this.picked.delete(m);
          }
          for (const [m, { box, card }] of this.pickBoxes) {
            box.checked = this.picked.has(m);
            card.classList.toggle("picked", box.checked);
          }
          pickSaveBtn.textContent = `保存所选 (${this.picked.size})`;
          pickSaveBtn.disabled = !this.picked.size;
        },

        setPickMode(on) {
          on = Boolean(on);
          if (this.pickMode === on) return;
          this.pickMode = on;
          // Start from the replies: the usual wish is to keep what the AI said
          this.picked = new Set(on ? this.savableMessages().filter((m) => m.role === "assistant") : []);
          this.renderMessages({ stick: false });
          this.renderControls();
        },

        pickWhere(test) {
          this.picked = new Set(this.savableMessages().filter(test));
          this.renderPickBar();
        },

        // --- save-note drawer

        showDrawerError(text) {
          drawerErr.textContent = text || "";
          drawerErr.hidden = !text;
        },

        fillTargets(keepValue) {
          const draft = this.draft;
          if (!draft) return;
          const regular = Boolean(draft.parentItem.isRegularItem?.());
          const targets = self.listTargetNotes(draft.parentItem);
          draft.targets = targets;
          targetSelect.replaceChildren();
          const fresh = el(doc, "option", null, regular ? "新建子笔记" : "新建独立笔记（关联这个 PDF）");
          fresh.value = "new";
          targetSelect.appendChild(fresh);
          for (const t of targets) {
            const title = t.title.length > 42 ? `${t.title.slice(0, 41)}…` : t.title;
            const opt = el(doc, "option", null, `追加到: ${title}`);
            opt.value = String(t.id);
            targetSelect.appendChild(opt);
          }
          const values = new Set(["new", ...targets.map((t) => String(t.id))]);
          if (keepValue && values.has(keepValue)) {
            targetSelect.value = keepValue;
          } else {
            // Keep one paper's walkthrough in one note: reuse the note this plugin wrote last
            const own = targets.find((t) => t.tagged);
            targetSelect.value = own ? String(own.id) : "new";
          }
        },

        syncDrawerHeading() {
          const draft = this.draft;
          if (!draft) return;
          const isNew = targetSelect.value === "new";
          headingInput.placeholder = isNew ? "笔记标题" : "小节标题（可留空）";
          headingInput.title = isNew ? "新笔记的标题" : "追加内容上方的小节标题，留空则只加分隔线";
          if (!draft.headingTouched) {
            headingInput.value = isNew ? self.defaultNoteTitle(draft.parentItem, draft.label) : draft.label;
          }
        },

        renderDrawerPaper() {
          const draft = this.draft;
          const elsewhere = Boolean(draft && draft.paperKey !== this.paper?.paperKey);
          drawerPaper.hidden = !elsewhere;
          drawerPaper.textContent = elsewhere ? `目标文献：${draft.paperTitle}` : "";
          drawerPaper.title = drawerPaper.textContent;
        },

        /** Open the drawer with text to save. Text the user already edited there is kept and added to. */
        openDrawer({ markdown, label, afterSave = null }) {
          if (this.destroyed || !this.paper) return;
          const text = String(markdown || "").trim();
          if (!text) {
            this.showToast("没有可存入笔记的内容", true);
            return;
          }
          const current = this.draft;
          if (current && draftText.value.trim() && draftText.value !== current.initialText) {
            draftText.value = `${draftText.value.replace(/\s+$/, "")}\n\n---\n\n${text}`;
            current.initialText = null;
            if (afterSave) {
              const prev = current.afterSave;
              current.afterSave = prev ? () => { prev(); afterSave(); } : afterSave;
            }
            this.showDrawerError("");
            this.showToast("已加到待存内容的末尾");
          } else {
            this.draft = {
              parentItem: this.paper.parentItem,
              paperKey: this.paper.paperKey,
              paperTitle: this.paper.title || "未命名文献",
              label,
              initialText: text,
              headingTouched: false,
              afterSave,
              busy: false,
              targets: [],
            };
            draftText.value = text;
            drawerSrc.textContent = label;
            drawerSrc.title = label;
            this.showDrawerError("");
            this.fillTargets(null);
            this.syncDrawerHeading();
            this.renderDrawerPaper();
            drawer.hidden = false;
            this.showToast("");
          }
          try {
            drawer.scrollIntoView({ block: "nearest" });
            draftText.focus({ preventScroll: true });
          } catch {}
        },

        closeDrawer() {
          this.draft = null;
          drawer.hidden = true;
          draftText.value = "";
          headingInput.value = "";
          targetSelect.replaceChildren();
          this.showDrawerError("");
        },

        async confirmDrawer() {
          const draft = this.draft;
          if (!draft || draft.busy) return;
          const markdown = draftText.value.trim();
          if (!markdown) {
            this.showDrawerError("内容是空的，没有可存入的文字");
            return;
          }
          const heading = headingInput.value.trim();
          const target = targetSelect.value;
          draft.busy = true;
          drawerConfirmBtn.disabled = true;
          this.showDrawerError("");
          try {
            let done;
            if (target === "new") {
              const note = await self.saveNewNote(draft.parentItem, markdown, heading);
              done = note.parentItemID ? "已新建这篇论文的 Zotero 子笔记" : "已新建独立笔记，并关联到这个 PDF";
            } else {
              await self.appendToNote(Number(target), markdown, heading);
              const title = draft.targets.find((t) => String(t.id) === target)?.title || "";
              done = `已追加到笔记「${title.length > 30 ? `${title.slice(0, 29)}…` : title}」`;
            }
            if (this.destroyed || this.draft !== draft) return;
            const afterSave = draft.afterSave;
            this.closeDrawer();
            if (afterSave) afterSave();
            this.showToast(done);
          } catch (err) {
            Zotero.logError(err);
            if (this.destroyed || this.draft !== draft) return;
            // The drawer stays open with the edited text; only the list of notes is re-read
            this.showDrawerError(`写入笔记失败：${err?.message || err}`);
            try {
              this.fillTargets(target);
              this.syncDrawerHeading();
            } catch {}
          } finally {
            draft.busy = false;
            drawerConfirmBtn.disabled = false;
          }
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
          this.pickBoxes = new Map();
          const frag = doc.createDocumentFragment();
          const empty = !conv || !conv.messages.length;

          if (empty) {
            frag.appendChild(
              el(
                doc,
                "div",
                "tla-empty",
                this.paper
                  ? "点上方「分步复盘」或「决策闯关」，用作者视角拆解这篇论文；也可以在下方直接提问。单条回复、划选文字、勾选消息、AI 推荐要点或整段对话，都可以存入这篇论文的 Zotero 笔记。"
                  : "选中一篇文献或它的 PDF 后即可开始。"
              )
            );
            const others = this.paper && conv ? self.findOtherBackends(conv) : [];
            for (const other of others) {
              const name = backendDisplayName(other.backend);
              const box = el(doc, "div", "tla-other-hist");
              box.appendChild(
                el(doc, "div", null, `这篇论文在 ${name} 下已有 ${other.messageCount} 条历史对话，切换后端不会丢失记录。`)
              );
              const actions = el(doc, "div", "tla-other-hist-actions");
              const switchBtn = el(doc, "button", "tla-btn tla-btn-sm", `切换到 ${name} 查看`);
              switchBtn.addEventListener("click", () => {
                self.backend = other.backend;
                for (const v of self.views.values()) v.onBackendChange();
              });
              const importBtn = el(doc, "button", "tla-btn tla-btn-sm tla-btn-primary", `带入 ${backendDisplayName(conv.backend)} 继续聊`);
              importBtn.addEventListener("click", async () => {
                importBtn.disabled = true;
                try {
                  await self.importConversationFromBackend(conv, other.backend);
                  if (!this.destroyed) {
                    this.showToast(`已将 ${name} 的 ${other.messageCount} 条对话带入 ${backendDisplayName(conv.backend)}，可直接继续追问`);
                  }
                } catch (err) {
                  if (!this.destroyed) this.showToast(err?.message || String(err), true);
                } finally {
                  importBtn.disabled = false;
                }
              });
              actions.append(switchBtn, importBtn);
              box.appendChild(actions);
              frag.appendChild(box);
            }
          } else {
            let replyNo = 0;
            for (const m of conv.messages) {
              const card = el(doc, "div", `tla-msg tla-msg-${m.role}${m.error ? " err" : ""}`);
              let main = card;
              if (this.pickMode && isSavableMessage(m)) {
                const box = el(doc, "input", "tla-pick");
                box.type = "checkbox";
                box.checked = this.picked.has(m);
                box.title = "勾选后存入笔记";
                box.addEventListener("change", () => {
                  if (box.checked) this.picked.add(m);
                  else this.picked.delete(m);
                  this.renderPickBar();
                });
                main = el(doc, "div", "tla-msg-main");
                card.classList.add("tla-pickable");
                card.classList.toggle("picked", box.checked);
                card.append(box, main);
                this.pickBoxes.set(m, { box, card });
              }
              if (m.role !== "assistant") {
                main.textContent = m.content;
                frag.appendChild(card);
                continue;
              }
              replyNo++;
              const content = el(doc, "div", "tla-content");
              main.appendChild(content);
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
                if (isAuthErrorText(m.content)) {
                  const reloginBtn = el(doc, "button", "tla-btn tla-btn-sm tla-btn-accent", "切换 / 重登账号");
                  reloginBtn.addEventListener("click", () => {
                    self.startAuthRelogin(conv.backend);
                    try {
                      authPanel.scrollIntoView({ block: "nearest" });
                    } catch {}
                  });
                  actions.append(reloginBtn);
                }
                const retryBtn = el(doc, "button", "tla-btn tla-btn-sm", "重试");
                retryBtn.addEventListener("click", () => this.run({ ...m.retry, skipConfirm: true }));
                actions.append(retryBtn);
                meta.append(el(doc, "span", "tla-msg-tag", "这一轮没有保存"), actions);
                main.appendChild(meta);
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
                const noteBtn = el(doc, "button", "tla-btn tla-btn-sm tla-save-one", "存入笔记");
                noteBtn.addEventListener("click", () => this.openDrawer({ markdown: m.content, label: `片段 #${no}` }));
                actions.append(copyBtn, noteBtn);
                meta.append(tag, actions);
                main.appendChild(meta);
              }
              frag.appendChild(card);
            }
          }

          const top = chatBox.scrollTop;
          chatBox.replaceChildren(frag);
          // An empty conversation shows only the hint, at its natural height
          chatBox.classList.toggle("tla-chat-empty", empty);
          resizer.hidden = empty;
          chatBox.scrollTop = stick ? chatBox.scrollHeight : top;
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
          } else if (type === "rec-status") {
            this.renderRecommendStatus();
          } else if (type === "rec") {
            this.renderRecommend();
            this.renderControls();
          } else {
            const stick = type !== "finished" || this.isNearBottom();
            this.renderMessages({ stick });
            this.renderRecommend();
            this.renderControls();
            if (type === "finished") {
              this.showToast(this.conv?.lastError || "", Boolean(this.conv?.lastError));
            }
          }
        },

        onBridgeChange() {
          if (this.destroyed) return;
          this.renderStatus();
          if (self.bridge.kind === "ok") self.loadModels(self.backend);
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
          // Ticks and selected text belong to the conversation that was on screen
          this.pickMode = false;
          this.picked = new Set();
          this.selectionText = this.heldSelection = "";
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
          // A drawer the user has not typed in follows the selection; edited text is kept,
          // still addressed to the paper it was opened for
          if (this.draft && this.draft.paperKey !== paper?.paperKey && draftText.value === this.draft.initialText) {
            this.closeDrawer();
          }
          this.renderDrawerPaper();
          this.renderPaper();
          this.applyChatHeight();
          this.renderMessages();
          this.renderRecommend();
          this.renderModels();
          this.renderAuth();
          this.renderControls();
          this.showToast(this.conv?.lastError && !this.conv.running ? this.conv.lastError : "", true);

          await self.refreshBridge();
          if (token !== this.bindToken || this.destroyed) return;
          if (self.bridge.kind === "ok") self.loadModels(self.backend);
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
          if (this.drag) this.drag.cancel();
          this.destroyed = true;
          this.bindToken++;
          this.detach();
          this.draft = null;
          this.pickBoxes = new Map();
          for (const { target, type, handler, options } of outerListeners.splice(0)) {
            try {
              target.removeEventListener(type, handler, options);
            } catch {}
          }
          for (const t of [this.liveTimer, this.toastTimer]) {
            if (t) clearTimeout(t);
          }
          if (this.tickTimer) clearInterval(this.tickTimer);
          this.liveTimer = this.toastTimer = this.tickTimer = null;
          try {
            if (this.ctxMenu) {
              try {
                this.ctxMenu.hidePopup?.();
              } catch {}
              this.ctxMenu.remove();
              this.ctxMenu = null;
            }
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
      for (const field of [draftText, headingInput, modelCustomInput]) {
        field.addEventListener("keydown", (e) => e.stopPropagation());
        field.addEventListener("keypress", (e) => e.stopPropagation());
      }
      modelCustomInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          modelCustomApply.click();
        } else if (e.key === "Escape") {
          e.preventDefault();
          modelCustomCancel.click();
        }
      });

      chatBox.addEventListener("click", (e) => {
        const link = e.target.closest?.(".tla-link");
        if (link?.dataset.href) {
          e.preventDefault();
          Zotero.launchURL(link.dataset.href);
        }
      });
      chatBox.addEventListener("contextmenu", (e) => view.openSelectionContextMenu(e));

      // Chat height: drag, arrow keys, double-click for the default, and the tall-mode toggle
      resizer.addEventListener("pointerdown", (e) => view.startDrag(e));
      resizer.addEventListener("dblclick", (e) => {
        e.preventDefault();
        if (view.drag) view.drag.cancel();
        self.setChatHeight(DEFAULT_CHAT_HEIGHT);
      });
      resizer.addEventListener("keydown", (e) => {
        if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
        e.preventDefault();
        e.stopPropagation();
        const step = e.key === "ArrowDown" ? 24 : -24;
        self.setChatHeight(clampChatHeight(chatBox.getBoundingClientRect().height + step, win.innerHeight));
      });
      expandBtn.addEventListener("click", () => self.toggleChatExpanded());

      // Selected text is remembered as it changes, so it survives the click on the save button
      listenOuter(doc, "selectionchange", () => view.updateSelection(), false);
      chatBox.addEventListener("mouseup", () => view.updateSelection());
      chatBox.addEventListener("keyup", () => view.updateSelection());
      selBtn.addEventListener("mousedown", (e) => {
        view.heldSelection = view.selectionText || view.readChatSelection();
        e.preventDefault(); // focus stays put, and with it the selection
      });
      selBtn.addEventListener("click", () => {
        const text = view.heldSelection || view.selectionText || view.readChatSelection();
        view.heldSelection = "";
        if (!text) {
          view.showToast("先在对话里划选一段文字", true);
          return;
        }
        view.openDrawer({ markdown: text, label: "划选摘录" });
      });

      recList.addEventListener("click", (e) => {
        const link = e.target.closest?.(".tla-link");
        if (link?.dataset.href) {
          e.preventDefault();
          Zotero.launchURL(link.dataset.href);
        }
      });

      recBtn.addEventListener("click", () => {
        if (!view.conv || !view.paper) return;
        const rec = view.conv.rec;
        if (rec.open) {
          rec.open = false;
          view.conv.emit("rec");
          return;
        }
        const savableCount = view.savableMessages().length;
        if (rec.running || (rec.items.length > 0 && rec.messageCount === savableCount)) {
          rec.open = true;
          view.conv.emit("rec");
          try {
            recPanel.scrollIntoView({ block: "nearest" });
          } catch {}
          return;
        }
        self.startRecommend(view.conv, view.paper);
        try {
          recPanel.scrollIntoView({ block: "nearest" });
        } catch {}
      });
      recAllBtn.addEventListener("click", () => {
        if (!view.conv) return;
        view.conv.rec.selected = new Set(view.conv.rec.items.map((x) => x.id));
        view.conv.emit("rec");
      });
      recNoneBtn.addEventListener("click", () => {
        if (!view.conv) return;
        view.conv.rec.selected = new Set();
        view.conv.emit("rec");
      });
      recRefreshBtn.addEventListener("click", () => {
        if (view.conv && view.paper) self.startRecommend(view.conv, view.paper);
      });
      recRetryBtn.addEventListener("click", () => {
        if (view.conv && view.paper) self.startRecommend(view.conv, view.paper);
      });
      recCancelBtn.addEventListener("click", () => {
        if (view.conv) self.stopRecommend(view.conv);
      });
      recCloseBtn.addEventListener("click", () => {
        if (!view.conv) return;
        view.conv.rec.open = false;
        view.conv.emit("rec");
      });
      recSaveBtn.addEventListener("click", () => {
        if (!view.conv || !view.paper) return;
        const targetConv = view.conv;
        const chosen = targetConv.rec.items.filter((x) => targetConv.rec.selected.has(x.id));
        if (!chosen.length) return;
        view.openDrawer({
          markdown: recommendedCardsToMarkdown(chosen),
          label: recommendedCardsLabel(chosen),
          afterSave: () => {
            for (const c of chosen) {
              targetConv.rec.savedIds.add(c.id);
              targetConv.rec.selected.delete(c.id);
            }
            targetConv.emit("rec");
          },
        });
      });

      pickBtn.addEventListener("click", () => view.setPickMode(!view.pickMode));
      pickAllBtn.addEventListener("click", () => view.pickWhere(() => true));
      pickRepliesBtn.addEventListener("click", () => view.pickWhere((m) => m.role === "assistant"));
      pickNoneBtn.addEventListener("click", () => view.pickWhere(() => false));
      pickCancelBtn.addEventListener("click", () => view.setPickMode(false));
      pickSaveBtn.addEventListener("click", () => {
        // Conversation order, whatever order the boxes were ticked in
        const chosen = view.savableMessages().filter((m) => view.picked.has(m));
        if (!chosen.length) return;
        view.openDrawer({
          markdown: messagesToMarkdown(chosen),
          label: `所选 ${chosen.length} 条消息`,
          afterSave: () => view.setPickMode(false),
        });
      });

      targetSelect.addEventListener("change", () => view.syncDrawerHeading());
      headingInput.addEventListener("input", () => {
        if (view.draft) view.draft.headingTouched = true;
      });
      drawerCancelBtn.addEventListener("click", () => view.closeDrawer());
      drawerConfirmBtn.addEventListener("click", () => view.confirmDrawer());

      modelSelect.addEventListener("change", () => {
        const val = modelSelect.value;
        if (val === CUSTOM_MODEL_VALUE) {
          modelCustomInput.value = self.getModel(self.backend);
          modelCustomRow.hidden = false;
          try {
            modelCustomInput.focus();
            modelCustomInput.select();
          } catch {}
          return;
        }
        modelCustomRow.hidden = true;
        self.setModel(self.backend, val);
      });
      modelCustomApply.addEventListener("click", () => {
        const clean = sanitizeModelInput(modelCustomInput.value);
        if (clean === null) {
          view.showToast("模型名称只能包含字母、数字及 . _ - : / @，且不能以 - 开头", true);
          return;
        }
        modelCustomRow.hidden = true;
        self.setModel(self.backend, clean);
        view.showToast(clean ? `已切换模型：${clean}` : "已恢复默认模型（跟随 CLI）");
      });
      modelCustomCancel.addEventListener("click", () => {
        modelCustomRow.hidden = true;
        view.renderModels();
      });
      modelRefreshBtn.addEventListener("click", () => {
        self.loadModels(self.backend, { force: true });
      });

      authBtn.addEventListener("click", () => {
        if (self.auth.open) {
          self.auth.open = false;
          self.syncAuthPanels();
          return;
        }
        self.auth.open = true;
        self.auth.notice = "";
        self.auth.error = "";
        self.syncAuthPanels();
        if (!self.auth.running) self.refreshAuthStatus(self.backend);
      });
      authCloseBtn.addEventListener("click", () => {
        self.auth.open = false;
        self.syncAuthPanels();
      });
      authRefreshBtn.addEventListener("click", () => {
        self.auth.notice = "";
        self.refreshAuthStatus(self.backend);
      });
      authReloginBtn.addEventListener("click", () => {
        self.startAuthRelogin(self.backend);
      });
      authCancelBtn.addEventListener("click", () => {
        self.stopAuthRelogin();
      });
      authOpenUrlBtn.addEventListener("click", () => {
        if (self.auth.loginUrl) Zotero.launchURL(self.auth.loginUrl);
      });

      backendSelect.addEventListener("change", () => {
        self.backend = backendSelect.value;
        for (const other of self.views.values()) {
          other.onBackendChange();
        }
        if (self.auth.open && !self.auth.running) {
          self.auth.notice = "";
          self.refreshAuthStatus(self.backend);
        }
      });

      view.onBackendChange = function () {
        if (this.destroyed) return;
        backendSelect.value = self.backend;
        modelCustomRow.hidden = true;
        this.renderModels();
        self.loadModels(self.backend);
        if (!this.paper) return;
        this.attach(self.getConversation(this.paper.paperKey, self.backend));
        this.renderMessages();
        this.renderRecommend();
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

      saveAllBtn.addEventListener("click", () => {
        if (!view.conv || !view.paper) return;
        view.openDrawer({ markdown: messagesToMarkdown(view.conv.messages), label: "完整复盘" });
      });

      view.applyChatHeight();
      view.renderPaper();
      view.renderMessages();
      view.renderRecommend();
      view.renderModels();
      view.renderAuth();
      view.renderControls();
      return view;
    },

    // Exposed for tests
    _markdownToNoteHtml: markdownToNoteHtml,
    _appendMarkdownToNoteHtml: appendMarkdownToNoteHtml,
    _clampChatHeight: clampChatHeight,
    _tallChatHeight: tallChatHeight,
    _expandedChatHeight: expandedChatHeight,
    _messagesToMarkdown: messagesToMarkdown,
    _recommendedCardsToMarkdown: recommendedCardsToMarkdown,
    _recommendedCardsLabel: recommendedCardsLabel,
    _isSavableMessage: isSavableMessage,
    _isAuthErrorText: isAuthErrorText,
    _sanitizeModelInput: sanitizeModelInput,
    _mergeModelOptions: mergeModelOptions,
    _sortNoteTargets: sortNoteTargets,
    _renderMarkdownToNode: renderMarkdownToNode,
    _parseBlocks: parseBlocks,
    _groupCollapsibleBlocks: groupCollapsibleBlocks,
    _nodeCandidateDirs: nodeCandidateDirs,
    _parseRuntimeManifest: parseRuntimeManifest,
    _syncRuntime: syncRuntime,
    _hasSavedSessions: hasSavedSessions,
    _migrateLegacySessions: migrateLegacySessions,
    _orderTokenFiles: orderTokenFiles,
    _bridgeIsCurrent: bridgeIsCurrent,
  };

  Zotero.ThinkLikeAuthor = ThinkLikeAuthor;
})();
