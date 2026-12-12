/* DocLens service worker
 * 职责：转发 content script 的请求到本地 Ollama，处理流式响应与本地缓存。
 * 放在这里而不是内容脚本里，是为了绕开宿主页面的 CSP 和 CORS 限制。
 */

const DEFAULT_CFG = {
  host: 'http://127.0.0.1:11434',
  model: 'qwen3.5:4b',
  think: false,
  temperature: 0.3
};

const CACHE_PREFIX = 'c:';
const CACHE_TTL = 7 * 24 * 60 * 60 * 1000;
const CACHE_MAX = 300;

function joinUrl(host, path) {
  return String(host || DEFAULT_CFG.host).replace(/\/+$/, '') + path;
}

async function readCfg() {
  const { cfg } = await chrome.storage.local.get('cfg');
  return Object.assign({}, DEFAULT_CFG, cfg || {});
}

/* ---------------- 缓存 ---------------- */

async function cacheGet(key) {
  const k = CACHE_PREFIX + key;
  const obj = await chrome.storage.local.get(k);
  const hit = obj[k];
  if (!hit) return null;
  if (Date.now() - hit.t > CACHE_TTL) {
    chrome.storage.local.remove(k);
    return null;
  }
  return hit;
}

async function cachePut(key, value) {
  const all = await chrome.storage.local.get(null);
  const keys = Object.keys(all).filter((n) => n.startsWith(CACHE_PREFIX));
  if (keys.length > CACHE_MAX) {
    const stale = keys
      .map((n) => ({ n, t: (all[n] && all[n].t) || 0 }))
      .sort((a, b) => a.t - b.t)
      .slice(0, keys.length - CACHE_MAX + 20);
    await chrome.storage.local.remove(stale.map((s) => s.n));
  }
  const patch = {};
  patch[CACHE_PREFIX + key] = { a: value.answer, m: value.model, t: Date.now() };
  await chrome.storage.local.set(patch);
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return;
  if (msg.type === 'cache-get') {
    cacheGet(msg.key).then((v) => sendResponse({ value: v }), () => sendResponse({ value: null }));
    return true;
  }
  if (msg.type === 'cache-put') {
    cachePut(msg.key, msg.value).then(() => sendResponse({ ok: true }), () => sendResponse({ ok: false }));
    return true;
  }
  return;
});

/* ---------------- 流式对话 ---------------- */

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'doclens') return;

  let controller = null;

  const emit = (payload) => {
    try {
      port.postMessage(payload);
    } catch (e) {
      /* 页面已关闭 */
    }
  };

  port.onMessage.addListener(async (msg) => {
    if (!msg) return;

    if (msg.type === 'abort') {
      if (controller) controller.abort();
      return;
    }

    if (msg.type !== 'ask') return;

    if (controller) controller.abort();
    controller = new AbortController();

    const cfg = await readCfg();
    const opts = Object.assign({}, cfg, msg.cfg || {});

    try {
      const res = await fetch(joinUrl(opts.host, '/api/chat'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          model: opts.model,
          messages: msg.messages,
          stream: true,
          think: !!opts.think,
          options: {
            temperature: Number(opts.temperature) || 0.3,
            num_ctx: 8192,
            num_predict: 900
          }
        })
      });

      if (!res.ok) {
        if (res.status === 403) {
          throw new Error(
            'Ollama 拒绝了扩展来源（HTTP 403）。设置环境变量 OLLAMA_ORIGINS=* 后重启 ollama serve，' +
              '再点“重试”。详见 README 第二节。'
          );
        }
        const body = await res.text().catch(() => '');
        throw new Error('Ollama 返回 HTTP ' + res.status + (body ? '：' + body.slice(0, 200) : ''));
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      let done = false;
      let answer = '';

      while (!done) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buf += decoder.decode(chunk.value, { stream: true });

        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          let json;
          try {
            json = JSON.parse(line);
          } catch (e) {
            continue;
          }
          if (json.error) throw new Error(json.error);
          if (json.message && json.message.content) {
            answer += json.message.content;
            emit({ type: 'chunk', text: json.message.content });
          }
          if (json.done) {
            done = true;
            emit({ type: 'done', answer, model: opts.model });
          }
        }
      }

      if (!done) emit({ type: 'done', answer, model: opts.model });
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      const raw = (err && err.message) || String(err);
      let hint = raw;
      if (/Failed to fetch|NetworkError|Load failed/i.test(raw)) {
        hint =
          '无法连接 Ollama（' + joinUrl(opts.host, '') + '）。请确认 ollama 正在运行；' +
          '如果仍在运行，把环境变量 OLLAMA_ORIGINS 设为 * 后重启 ollama（见 README）。';
      }
      emit({ type: 'error', message: hint });
    }
  });

  port.onDisconnect.addListener(() => {
    if (controller) controller.abort();
    controller = null;
  });
});

chrome.action.onClicked.addListener(() => {
  chrome.runtime.openOptionsPage();
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.get('cfg').then(({ cfg }) => {
    if (!cfg) return chrome.storage.local.set({ cfg: DEFAULT_CFG });
  });
});
