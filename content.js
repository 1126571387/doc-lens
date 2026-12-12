/* DocLens content script
 * 划词 → 抓上下文 → 流式解析卡片。同一份代码既能作为扩展内容脚本运行，
 * 也能在 demo.html 里以「纯网页模式」运行（直接连 Ollama，方便本地调试）。
 */
(function () {
  'use strict';
  if (window.__DOCLENS_ACTIVE__) return;
  window.__DOCLENS_ACTIVE__ = true;
  try {
    document.documentElement.setAttribute('data-doclens-ready', '1');
  } catch (e) {}

  var IS_EXT = typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.id;

  var DEFAULT_CFG = {
    host: 'http://127.0.0.1:11434',
    model: 'qwen3.5:4b',
    think: false,
    temperature: 0.3
  };

  var cfg = JSON.parse(JSON.stringify(DEFAULT_CFG));
  var MAX_SELECT = 2500;

  var ui = { trigger: null, card: null, cardShadow: null, body: null, quote: null, statusEl: null, modelEl: null };
  var state = {
    open: false,
    busy: false,
    text: '',
    ctx: null,
    messages: [],
    answer: '',
    lastAnswer: '',
    abort: null,
    key: '',
    raf: 0
  };

  /* ---------------- 基础工具 ---------------- */

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>]/g, function (c) {
      return c === '&' ? '&amp;' : c === '<' ? '&lt;' : '&gt;';
    });
  }

  function hash(str) {
    var h = 2166136261;
    for (var i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(16);
  }

  function inlineMd(s) {
    var out = esc(s);
    out = out.replace(/`([^`]+)`/g, '<code>$1</code>');
    out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    return out;
  }

  function textToHtml(text) {
    var lines = String(text).split(/\r?\n/);
    var html = '';
    var list = null;
    function closeList() {
      if (list) {
        html += '</' + list + '>';
        list = null;
      }
    }
    for (var i = 0; i < lines.length; i++) {
      var t = lines[i].trim();
      if (!t) {
        closeList();
        continue;
      }
      var h = t.match(/^(#{1,4})\s+(.*)$/);
      if (h) {
        closeList();
        html += '<div class="md-h">' + inlineMd(h[2]) + '</div>';
        continue;
      }
      var ul = t.match(/^[-*+]\s+(.*)$/);
      if (ul) {
        if (list !== 'ul') {
          closeList();
          html += '<ul>';
          list = 'ul';
        }
        html += '<li>' + inlineMd(ul[1]) + '</li>';
        continue;
      }
      var ol = t.match(/^\d+[.)]\s+(.*)$/);
      if (ol) {
        if (list !== 'ol') {
          closeList();
          html += '<ol>';
          list = 'ol';
        }
        html += '<li>' + inlineMd(ol[1]) + '</li>';
        continue;
      }
      closeList();
      html += '<p>' + inlineMd(t) + '</p>';
    }
    closeList();
    return html;
  }

  function mdToHtml(src) {
    var raw = String(src || '');
    if (((raw.match(/```/g) || []).length % 2) === 1) raw += '\n```';
    var out = '';
    var re = /```([a-zA-Z0-9+#._-]*)\r?\n([\s\S]*?)```/g;
    var last = 0;
    var m;
    while ((m = re.exec(raw))) {
      out += textToHtml(raw.slice(last, m.index));
      out += '<pre class="code"><code>' + esc(m[2].replace(/\s+$/, '')) + '</code></pre>';
      last = re.lastIndex;
    }
    out += textToHtml(raw.slice(last));
    return out;
  }

  /* ---------------- 上下文抓取 ---------------- */

  function getCrumbTrail(node) {
    if (!node) return [];
    var hs = document.querySelectorAll('h1,h2,h3,h4');
    var trail = [];
    for (var i = 0; i < hs.length; i++) {
      var h = hs[i];
      if (!(h.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
      var lvl = parseInt(h.tagName.charAt(1), 10);
      var txt = (h.innerText || h.textContent || '').trim().replace(/\s+/g, ' ');
      if (!txt || txt.length > 80) continue;
      while (trail.length && trail[trail.length - 1].lvl >= lvl) trail.pop();
      trail.push({ lvl: lvl, txt: txt });
    }
    return trail.slice(-4).map(function (x) {
      return x.txt;
    });
  }

  function pickSection(node) {
    var el = node && (node.nodeType === 1 ? node : node.parentElement);
    var pick = null;
    var depth = 0;
    while (el && el !== document.body && el !== document.documentElement && depth < 14) {
      var len = (el.textContent || '').length;
      if (len <= 4000) {
        pick = el;
      } else if (len <= 12000) {
        pick = el;
        break;
      } else {
        break;
      }
      el = el.parentElement;
      depth++;
    }
    return pick;
  }

  function clampAround(s, max, anchor) {
    if (!s) return '';
    if (s.length <= max) return s;
    var i = anchor ? s.indexOf(anchor.slice(0, 40)) : -1;
    if (i < 0) return s.slice(0, max) + '\n…（后文省略）';
    var start = Math.max(0, i - Math.floor(max / 2));
    var end = Math.min(s.length, start + max);
    start = Math.max(0, end - max);
    return (start > 0 ? '…' : '') + s.slice(start, end) + (end < s.length ? '\n…（后文省略）' : '');
  }

  function nearestCode(pick, node) {
    if (!pick) return '';
    var pres = pick.querySelectorAll('pre');
    var best = null;
    for (var i = 0; i < pres.length; i++) {
      var p = pres[i];
      if (p.contains(node) || p.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING) best = p;
    }
    if (!best) return '';
    var t = (best.innerText || best.textContent || '').trim();
    return t.length > 1200 ? t.slice(0, 1200) + '\n…' : t;
  }

  function versionHint(url, crumbs) {
    var m;
    if ((m = url.match(/(?:jdk|javase?)[\/_-]?(\d{1,2})/i))) return 'Java ' + m[1] + '（从 URL 推断）';
    if ((m = url.match(/go1\.(\d{1,2})/i))) return 'Go 1.' + m[1] + '（从 URL 推断）';
    if ((m = url.match(/\/(?:docs|doc)\/(\d{1,2})\.(\d{1,2})\//i))) return m[1] + '.' + m[2] + '（从 URL 推断）';
    if ((m = url.match(/\/(?:v|version)(\d{1,3})(?:\.\d+)?\//i))) return 'v' + m[1] + '（从 URL 推断）';
    var joined = (crumbs || []).join(' ') + ' ' + document.title;
    if ((m = joined.match(/\bv(\d{1,2})(?:\.\d+)?\b/i))) return 'v' + m[1] + '（从页内标题推断）';
    return '未识别到版本，回答时若涉及版本差异请明确标注';
  }

  function buildSectionText(container, selectedText) {
    var full = (container.innerText || container.textContent || '').replace(/\n{3,}/g, '\n\n').trim();
    if (!full) return '';
    var probe = selectedText.slice(0, 40);
    var selIdx = full.indexOf(probe);
    if (selIdx < 0) return clampAround(full, 2400, selectedText);

    var heads = [];
    var hs = container.querySelectorAll('h2,h3,h4');
    for (var i = 0; i < hs.length; i++) {
      var t = (hs[i].innerText || '').trim();
      if (t && t.length < 90) heads.push(t);
    }

    var start = 0;
    for (var a = 0; a < heads.length; a++) {
      var before = full.lastIndexOf(heads[a], selIdx);
      if (before > start) start = before;
    }

    var end = full.length;
    for (var b = 0; b < heads.length; b++) {
      var after = full.indexOf(heads[b], selIdx + probe.length);
      if (after > selIdx && after < end) end = after;
    }

    var seg = full.slice(start, end).trim();
    if (!seg) return clampAround(full, 2400, selectedText);
    return seg.length > 2400 ? clampAround(seg, 2400, selectedText) : seg;
  }

  function extractContext(text, node) {
    var crumbs = getCrumbTrail(node);
    var pick = pickSection(node);
    return {
      url: location.href,
      title: (document.title || '').slice(0, 160),
      crumbs: crumbs,
      text: text,
      section: pick ? buildSectionText(pick, text) : '',
      code: nearestCode(pick, node),
      version: versionHint(location.href, crumbs)
    };
  }

  /* ---------------- Prompt ---------------- */

  var SYSTEM_PROMPT = [
    '你是一名帮中文工程师读懂技术文档的助手。严格遵守：',
    '1. 只解释用户选中的内容，结合给出的章节上下文；不要复述整篇文档，不要写“本文档介绍了”。',
    '2. 开头一句话给结论：它是什么、解决什么问题。之后再展开，最多 3 个要点。',
    '3. 术语保留英文原文（closure、hook、goroutine、channel 等），不要生造中文译名。',
    '4. API 名、包路径、方法签名必须与文档版本一致；不确定就直说“文档未说明/我不确定”，绝不编造。',
    '5. 需要举例时给最小可运行代码（不超过 12 行），代码后补一句为什么这样写。',
    '6. 用中文回答。',
    '7. 默认 220 字以内；用户明确要求展开时再放开长度。'
  ].join('\n');

  function buildPayload(ctx, question) {
    var parts = ['【页面】' + ctx.url];
    if (ctx.title) parts.push('【文档标题】' + ctx.title);
    if (ctx.crumbs.length) parts.push('【章节路径】' + ctx.crumbs.join(' › '));
    parts.push('【版本文档线索】' + ctx.version);
    parts.push('');
    parts.push('【用户选中的内容】');
    parts.push(ctx.text);
    if (ctx.section) {
      parts.push('');
      parts.push('【选中内容所在章节的原文（仅用于判断语境）】');
      parts.push(ctx.section);
    }
    if (ctx.code) {
      parts.push('');
      parts.push('【该章节附近的代码示例】');
      parts.push(ctx.code);
    }
    parts.push('');
    parts.push(question || '请解释上面的选中内容。');
    return parts.join('\n');
  }

  /* ---------------- 传输层 ---------------- */

  function askExtension(messages, onChunk, onDone, onErr) {
    var port = chrome.runtime.connect({ name: 'doclens' });
    var finished = false;
    port.onMessage.addListener(function (m) {
      if (!m) return;
      if (m.type === 'chunk') onChunk(m.text);
      else if (m.type === 'done') {
        finished = true;
        onDone(m.answer || '');
        try {
          port.disconnect();
        } catch (e) {}
      } else if (m.type === 'error') {
        finished = true;
        onErr(new Error(m.message));
        try {
          port.disconnect();
        } catch (e) {}
      }
    });
    port.onDisconnect.addListener(function () {
      if (!finished) onErr(new Error('与扩展后台的连接中断，请刷新页面后重试'));
    });
    port.postMessage({ type: 'ask', messages: messages, cfg: cfg });
    return function () {
      try {
        port.postMessage({ type: 'abort' });
      } catch (e) {}
      try {
        port.disconnect();
      } catch (e) {}
    };
  }

  function askDirect(messages, onChunk, onDone, onErr) {
    var ctrl = new AbortController();
    fetch(String(cfg.host).replace(/\/+$/, '') + '/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: ctrl.signal,
      body: JSON.stringify({
        model: cfg.model,
        messages: messages,
        stream: true,
        think: !!cfg.think,
        options: { temperature: Number(cfg.temperature) || 0.3, num_ctx: 8192, num_predict: 900 }
      })
    })
      .then(function (res) {
        if (!res.ok) throw new Error('Ollama 返回 HTTP ' + res.status);
        var reader = res.body.getReader();
        var decoder = new TextDecoder();
        var buf = '';
        var answer = '';
        function pump() {
          return reader.read().then(function (r) {
            if (r.done) {
              onDone(answer);
              return;
            }
            buf += decoder.decode(r.value, { stream: true });
            var idx;
            while ((idx = buf.indexOf('\n')) >= 0) {
              var line = buf.slice(0, idx).trim();
              buf = buf.slice(idx + 1);
              if (!line) continue;
              var j;
              try {
                j = JSON.parse(line);
              } catch (e) {
                continue;
              }
              if (j.error) {
                onErr(new Error(j.error));
                return;
              }
              if (j.message && j.message.content) {
                answer += j.message.content;
                onChunk(j.message.content);
              }
            }
            return pump();
          });
        }
        return pump();
      })
      .catch(function (e) {
        if (e && e.name === 'AbortError') return;
        var raw = (e && e.message) || String(e);
        if (/Failed to fetch|NetworkError|Load failed/i.test(raw)) {
          raw = '无法连接 Ollama（' + cfg.host + '）。请确认 ollama 正在运行，且 OLLAMA_ORIGINS 允许当前来源。';
        }
        onErr(new Error(raw));
      });
    return function () {
      ctrl.abort();
    };
  }

  function ask(messages, onChunk, onDone, onErr) {
    return IS_EXT ? askExtension(messages, onChunk, onDone, onErr) : askDirect(messages, onChunk, onDone, onErr);
  }

  /* ---------------- 缓存 ---------------- */

  function cacheGet(key) {
    if (IS_EXT) {
      return new Promise(function (res) {
        chrome.runtime.sendMessage({ type: 'cache-get', key: key }, function (r) {
          res((r && r.value) || null);
        });
      });
    }
    try {
      var s = localStorage.getItem('doclens:cache:' + key);
      return Promise.resolve(s ? JSON.parse(s) : null);
    } catch (e) {
      return Promise.resolve(null);
    }
  }

  function cachePut(key, value) {
    if (IS_EXT) {
      chrome.runtime.sendMessage({ type: 'cache-put', key: key, value: value });
      return;
    }
    try {
      localStorage.setItem('doclens:cache:' + key, JSON.stringify(value));
    } catch (e) {}
  }

  /* ---------------- 划词按钮 ---------------- */

  function ensureTrigger() {
    if (ui.trigger) return ui.trigger;
    var host = document.createElement('div');
    host.setAttribute('data-doclens', 'trigger');
    host.style.cssText =
      'all:initial;position:fixed;z-index:2147483646;display:none;left:0;top:0;';
    var sh = host.attachShadow({ mode: 'open' });
    sh.innerHTML =
      '<style>' +
      ':host{all:initial}' +
      '.btn{all:initial;display:inline-flex;align-items:center;gap:5px;box-sizing:border-box;' +
      'font:500 13px/1 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif;color:#fff;' +
      'background:#185FA5;border-radius:999px;padding:7px 12px 7px 10px;cursor:pointer;' +
      'white-space:nowrap;box-shadow:0 2px 10px rgba(0,0,0,.28);-webkit-user-select:none;user-select:none}' +
      '.btn:hover{background:#2f74bd}' +
      '.btn svg{width:13px;height:13px;display:block;flex:0 0 auto}' +
      '</style>' +
      '<div class="btn" role="button">' +
      '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">' +
      '<path d="M8 1.8 9.3 5.7 13.2 7 9.3 8.3 8 12.2 6.7 8.3 2.8 7 6.7 5.7Z"/>' +
      '<path d="M12.6 11.4 13.1 12.9 14.6 13.4 13.1 13.9 12.6 15.4 12.1 13.9 10.6 13.4 12.1 12.9Z"/>' +
      '</svg><span>解析</span></div>';
    document.documentElement.appendChild(host);
    var btn = sh.querySelector('.btn');
    btn.addEventListener('mousedown', function (e) {
      e.preventDefault();
      e.stopPropagation();
    });
    btn.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      var sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.rangeCount) return;
      var text = sel.toString().trim();
      if (!text) return;
      var rect = sel.getRangeAt(0).getBoundingClientRect();
      var node = sel.anchorNode;
      hideTrigger();
      openCard(text, rect, node);
    });
    ui.trigger = host;
    return host;
  }

  function showTrigger(rect) {
    var host = ensureTrigger();
    var left = rect.left + Math.min(rect.width, 48) / 2 - 24;
    left = Math.max(8, Math.min(left, window.innerWidth - 92));
    var top = rect.bottom + 8;
    if (top > window.innerHeight - 46) top = Math.max(8, rect.top - 40);
    host.style.left = Math.round(left) + 'px';
    host.style.top = Math.round(top) + 'px';
    host.style.display = 'block';
  }

  function hideTrigger() {
    if (ui.trigger) ui.trigger.style.display = 'none';
  }

  /* ---------------- 卡片 ---------------- */

  var CARD_CSS =
    ':host{all:initial}' +
    '.card{--bg:#17181a;--fg:#e9e9e6;--muted:#9b9ea4;--bd:#2f3237;--code:#0f1012;--accent:#378ADD;' +
    'box-sizing:border-box;width:100%;background:var(--bg);color:var(--fg);border:1px solid var(--bd);' +
    'border-radius:12px;overflow:hidden;box-shadow:0 12px 36px rgba(0,0,0,.30);text-align:left;' +
    'font:400 13px/1.68 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif}' +
    '.hd{display:flex;align-items:center;gap:7px;padding:9px 8px 8px 12px;border-bottom:1px solid var(--bd)}' +
    '.dot{width:6px;height:6px;border-radius:50%;background:#5DCAA5;flex:0 0 auto}' +
    '.brand{font-weight:500;font-size:12px;letter-spacing:.2px}' +
    '.model{font-size:11px;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:150px}' +
    '.grow{flex:1 1 auto}' +
    '.ic{font:inherit;font-size:11px;color:var(--muted);background:transparent;border:0;padding:3px 6px;' +
    'border-radius:6px;cursor:pointer;white-space:nowrap}' +
    '.ic:hover{background:rgba(127,127,127,.16);color:var(--fg)}' +
    '.q{padding:8px 12px;font-size:12px;color:var(--muted);border-bottom:1px solid var(--bd);' +
    'background:rgba(127,127,127,.07);max-height:74px;overflow:auto}' +
    '.q b{color:var(--fg);font-weight:400}' +
    '.bd{padding:11px 12px 13px;max-height:52vh;overflow:auto;overscroll-behavior:contain}' +
    '.bd p{margin:0 0 8px}.bd p:last-child{margin-bottom:0}' +
    '.md-h{font-weight:500;margin:10px 0 6px}' +
    '.bd ul,.bd ol{margin:6px 0 8px;padding-left:18px}' +
    '.bd li{margin:2px 0}' +
    '.bd code{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12px;' +
    'background:var(--code);padding:1px 4px;border-radius:4px}' +
    '.bd pre{background:var(--code);border:1px solid var(--bd);border-radius:8px;padding:9px 10px;' +
    'margin:8px 0;overflow:auto}' +
    '.bd pre code{background:none;padding:0;font-size:12px;line-height:1.6}' +
    '.status{color:var(--muted);font-size:12px;display:flex;align-items:center;gap:7px;padding:2px 0}' +
    '.spin{width:10px;height:10px;border-radius:50%;border:1.5px solid var(--muted);' +
    'border-top-color:transparent;animation:ds .8s linear infinite;flex:0 0 auto}' +
    '@keyframes ds{to{transform:rotate(360deg)}}' +
    '.err{color:#E24B4A;font-size:12px;line-height:1.65;word-break:break-word}' +
    '.ft{display:flex;gap:6px;padding:8px 10px;border-top:1px solid var(--bd);background:rgba(127,127,127,.05)}' +
    '.ask{flex:1 1 auto;min-width:0;font:inherit;font-size:12px;color:var(--fg);background:transparent;' +
    'border:1px solid var(--bd);border-radius:7px;padding:6px 8px;outline:none}' +
    '.ask::placeholder{color:var(--muted)}' +
    '.ask:focus{border-color:var(--accent)}' +
    '.send{font:inherit;font-size:12px;color:#fff;background:var(--accent);border:0;border-radius:7px;' +
    'padding:6px 12px;cursor:pointer;flex:0 0 auto}' +
    '.send:hover{filter:brightness(1.08)}' +
    '.cached{font-size:10px;color:#5DCAA5;border:1px solid rgba(93,202,165,.45);border-radius:999px;' +
    'padding:0 6px;line-height:15px;flex:0 0 auto}' +
    '@media (prefers-color-scheme: light){' +
    '.card{--bg:#fff;--fg:#1b1c1e;--muted:#6b7079;--bd:#d6dade;--code:#f4f5f7;--accent:#185FA5;' +
    'box-shadow:0 10px 30px rgba(15,20,30,.18),0 0 0 0.5px rgba(15,20,30,.06)}}';

  function ensureCard() {
    if (ui.card) return ui.card;

    var host = document.createElement('div');
    host.setAttribute('data-doclens', 'card');
    host.style.cssText =
      'all:initial;position:absolute;z-index:2147483647;display:none;left:0;top:0;';

    var sh = host.attachShadow({ mode: 'open' });
    sh.innerHTML =
      '<style>' + CARD_CSS + '</style>' +
      '<div class="card">' +
      '<div class="hd">' +
      '<span class="dot"></span><span class="brand">DocLens</span>' +
      '<span class="model"></span><span class="grow"></span>' +
      '<button class="ic" data-act="copy">复制</button>' +
      '<button class="ic" data-act="close">关闭</button>' +
      '</div>' +
      '<div class="q"></div>' +
      '<div class="bd"></div>' +
      '<div class="ft">' +
      '<input class="ask" type="text" placeholder="追问，例如：给个反例 / 和 Vue 的区别">' +
      '<button class="send" data-act="send">发送</button>' +
      '</div>' +
      '</div>';

    document.documentElement.appendChild(host);

    ui.card = host;
    ui.cardShadow = sh;
    ui.body = sh.querySelector('.bd');
    ui.quote = sh.querySelector('.q');
    ui.modelEl = sh.querySelector('.model');

    sh.addEventListener('click', function (e) {
      var t = e.target;
      var btn = t && t.closest ? t.closest('[data-act]') : null;
      if (!btn) return;
      var act = btn.getAttribute('data-act');
      if (act === 'close') closeCard();
      else if (act === 'copy') copyAnswer();
      else if (act === 'send') sendFollowup();
    });

    sh.querySelector('.ask').addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        sendFollowup();
      }
      if (e.key === 'Escape') closeCard();
      e.stopPropagation();
    });

    return host;
  }

  function positionCard(rect) {
    var host = ensureCard();
    var vw = window.innerWidth;
    var vh = window.innerHeight;
    var w = Math.min(400, Math.max(280, vw - 24));
    host.style.width = w + 'px';

    var left = rect.right + 14;
    if (left + w > vw - 10) left = Math.max(8, vw - w - 10);

    var top = rect.top;
    if (top + 420 > vh) top = Math.max(8, vh - 460);
    if (top < 8) top = 8;

    host.style.left = Math.round(left + window.scrollX) + 'px';
    host.style.top = Math.round(top + window.scrollY) + 'px';

    /* 卡片总高度受视口约束，正文区域自己滚动 */
    var bodyH = Math.max(120, vh - top - 215);
    ui.body.style.maxHeight = Math.min(bodyH, Math.round(vh * 0.6)) + 'px';
  }

  function showCard() {
    var host = ensureCard();
    host.style.display = 'block';
    host.dataset.streaming = '0';
    state.open = true;
  }

  function closeCard() {
    if (state.abort) {
      state.abort();
      state.abort = null;
    }
    state.open = false;
    state.busy = false;
    if (ui.card) ui.card.style.display = 'none';
  }

  /* ---------------- 渲染 ---------------- */

  function setStatus(text, spinning) {
    ui.body.innerHTML =
      '<div class="status">' + (spinning ? '<span class="spin"></span>' : '') + '<span>' + esc(text) + '</span></div>';
  }

  function setModelLabel(text) {
    if (ui.modelEl) ui.modelEl.textContent = text;
  }

  function setQuote(text) {
    var t = String(text).replace(/\s+/g, ' ').trim();
    if (t.length > 160) t = t.slice(0, 160) + '…';
    ui.quote.innerHTML = '选中：<b>' + esc(t) + '</b>';
  }

  function renderAnswer(text, cached) {
    var nearBottom = ui.body.scrollHeight - ui.body.scrollTop - ui.body.clientHeight < 60;
    ui.body.innerHTML =
      (cached ? '<div style="margin-bottom:6px"><span class="cached">本地缓存</span></div>' : '') + mdToHtml(text);
    if (cached) {
      ui.body.scrollTop = 0;
      return;
    }
    if (nearBottom) ui.body.scrollTop = ui.body.scrollHeight;
  }

  function scheduleRender() {
    if (state.raf) return;
    state.raf = requestAnimationFrame(function () {
      state.raf = 0;
      renderAnswer(state.answer, false);
    });
  }

  function showError(message) {
    ui.body.innerHTML =
      '<div class="err">' + esc(message) + '</div>' +
      '<div style="margin-top:8px"><button class="ic" data-act="retry" ' +
      'style="border:1px solid var(--bd);border-radius:6px;padding:4px 9px">重试</button></div>';
    ui.cardShadow.addEventListener('click', function retryOnce(e) {
      var b = e.target && e.target.closest ? e.target.closest('[data-act="retry"]') : null;
      if (!b) return;
      ui.cardShadow.removeEventListener('click', retryOnce);
      state.answer = '';
      setStatus('正在解析…', true);
      streamAnswer();
    });
  }

  function copyAnswer() {
    var text = state.answer || '';
    if (!text) return;
    var done = function () {
      var b = ui.cardShadow.querySelector('[data-act="copy"]');
      if (b) {
        var old = b.textContent;
        b.textContent = '已复制';
        setTimeout(function () {
          b.textContent = old;
        }, 1200);
      }
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, done);
    } else {
      var ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand('copy');
      } catch (e) {}
      ta.remove();
      done();
    }
  }

  /* ---------------- 主流程 ---------------- */

  function openCard(text, rect, node) {
    ensureCard();
    positionCard(rect);
    showCard();

    if (text.length > MAX_SELECT) text = text.slice(0, MAX_SELECT) + '…（已截断）';

    var ctx = extractContext(text, node);
    state.text = text;
    state.ctx = ctx;
    state.answer = '';
    state.lastAnswer = '';
    state.busy = true;

    setQuote(text);
    setModelLabel(cfg.model + ' · 本地');
    setStatus('正在解析…', true);

    var key = hash([location.href, ctx.crumbs.join('>'), text, cfg.model].join('|'));
    state.key = key;
    state.messages = [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: buildPayload(ctx, '请解释上面的选中内容。') }
    ];

    /* 调试用：把最终发给模型的上下文挂到 window 上，方便核对抓取质量 */
    try {
      window.__DOCLENS_LAST__ = { ctx: ctx, payload: state.messages[1].content, key: key };
    } catch (e) {}

    cacheGet(key).then(function (hit) {
      if (hit && hit.a) {
        state.answer = hit.a;
        state.lastAnswer = hit.a;
        state.busy = false;
        renderAnswer(hit.a, true);
        return;
      }
      streamAnswer();
    });
  }

  function streamAnswer() {
    if (state.abort) state.abort();
    if (ui.card) ui.card.dataset.streaming = '1';

    var slowTimer = setTimeout(function () {
      if (state.busy && state.answer === '') setStatus('模型首次加载需要几秒，请稍候…', true);
    }, 3000);

    state.abort = ask(
      state.messages,
      function (chunk) {
        state.answer += chunk;
        scheduleRender();
      },
      function (finalText) {
        clearTimeout(slowTimer);
        state.busy = false;
        state.abort = null;
        if (ui.card) ui.card.dataset.streaming = '0';
        if (!state.answer && finalText) state.answer = finalText;
        if (!state.answer) {
          setStatus('模型没有返回内容，试试换个模型或重试。', false);
          return;
        }
        state.lastAnswer = state.answer;
        renderAnswer(state.answer, false);
        cachePut(state.key, { answer: state.answer, model: cfg.model });
        /* 生成结束后回到开头，用户从头读 */
        if (ui.body.scrollHeight > ui.body.clientHeight + 8) {
          try {
            ui.body.scrollTo({ top: 0, behavior: 'smooth' });
          } catch (e) {
            ui.body.scrollTop = 0;
          }
        }
      },
      function (err) {
        clearTimeout(slowTimer);
        state.busy = false;
        state.abort = null;
        if (ui.card) ui.card.dataset.streaming = '0';
        showError((err && err.message) || String(err));
      }
    );
  }

  function sendFollowup() {
    if (state.busy) return;
    var input = ui.cardShadow.querySelector('.ask');
    var q = input ? input.value.trim() : '';
    if (!q) return;
    input.value = '';
    state.busy = true;
    state.answer = '';

    state.messages.push({ role: 'assistant', content: state.lastAnswer || '' });
    state.messages.push({ role: 'user', content: q });

    setStatus('正在解析…', true);
    streamAnswer();
  }

  /* ---------------- 事件绑定 ---------------- */

  function isInsideOurs(e) {
    var path = e.composedPath ? e.composedPath() : [];
    if (ui.trigger && path.indexOf(ui.trigger) >= 0) return true;
    if (ui.card && path.indexOf(ui.card) >= 0) return true;
    return false;
  }

  function onMouseDown(e) {
    if (isInsideOurs(e)) return;
    hideTrigger();
  }

  function onMouseUp(e) {
    if (isInsideOurs(e)) return;
    if (state.open) return;

    setTimeout(function () {
      var sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.rangeCount) {
        hideTrigger();
        return;
      }
      var anchor = sel.anchorNode;
      if (anchor) {
        var el = anchor.nodeType === 1 ? anchor : anchor.parentElement;
        if (el && el.closest && el.closest('input,textarea,[contenteditable="true"],[data-doclens]')) {
          hideTrigger();
          return;
        }
      }
      var text = sel.toString().trim();
      if (text.length < 2 || !/[a-zA-Z\u4e00-\u9fa5]/.test(text)) {
        hideTrigger();
        return;
      }
      var range = sel.getRangeAt(0);
      var rect = range.getBoundingClientRect();
      if (!rect || (!rect.width && !rect.height)) {
        hideTrigger();
        return;
      }
      var rects = range.getClientRects();
      if (rects && rects.length > 1) rect = rects[rects.length - 1];
      showTrigger(rect);
    }, 10);
  }

  function onKeyDown(e) {
    if (e.key === 'Escape') {
      hideTrigger();
      closeCard();
    }
  }

  function loadCfg() {
    if (IS_EXT) {
      return chrome.storage.local.get('cfg').then(function (r) {
        if (r && r.cfg) cfg = Object.assign(cfg, r.cfg);
        if (chrome.storage.onChanged) {
          chrome.storage.onChanged.addListener(function (changes, area) {
            if (area === 'local' && changes.cfg && changes.cfg.newValue) {
              cfg = Object.assign(cfg, changes.cfg.newValue);
            }
          });
        }
      }, function () {});
    }
    if (window.DOCLENS_CONFIG) cfg = Object.assign(cfg, window.DOCLENS_CONFIG);
    try {
      var s = localStorage.getItem('doclens:cfg');
      if (s) cfg = Object.assign(cfg, JSON.parse(s));
    } catch (e) {}
    return Promise.resolve();
  }

  loadCfg().then(function () {
    document.addEventListener('mousedown', onMouseDown, true);
    document.addEventListener('mouseup', onMouseUp, true);
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('scroll', hideTrigger, { passive: true });
  });
})();
