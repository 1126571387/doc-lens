/* 真实站点回归：用 Edge 加载扩展，在 react.dev 上划词解析。
 * 用法：node tests/ext.js            → 连 11435（放行扩展来源的测试实例）
 *      node tests/ext.js --native   → 连本机 11434（未设 OLLAMA_ORIGINS 时会看到 403 提示）
 * 注意：Chrome 137+ 已禁用 --load-extension，所以这里用 Edge 跑自动化；
 *      用户手动在 chrome://extensions 加载不受影响。
 */
const puppeteer = require('puppeteer-core');
const path = require('path');

const EDGE = process.env.EDGE_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const EXT = path.resolve(__dirname, '..');
const TARGET = 'https://react.dev/learn/synchronizing-with-effects';
const HOST = process.argv.includes('--native') ? 'http://127.0.0.1:11434' : 'http://127.0.0.1:11435';

(async () => {
  const browser = await puppeteer.launch({
    executablePath: EDGE,
    headless: 'new',
    ignoreDefaultArgs: ['--disable-extensions', '--disable-component-extensions-with-background-pages'],
    args: ['--no-first-run', '--no-default-browser-check', '--disable-extensions-except=' + EXT, '--load-extension=' + EXT],
    defaultViewport: { width: 1440, height: 900 }
  });

  let id = null;
  for (let i = 0; i < 12 && !id; i++) {
    await new Promise((r) => setTimeout(r, 500));
    for (const t of browser.targets().filter((x) => x.type() === 'service_worker')) {
      try {
        const w = await t.worker();
        const name = await w.evaluate(() => chrome.runtime.getManifest().name);
        if (/DocLens/.test(name)) {
          id = t.url().split('/')[2];
          break;
        }
      } catch (e) {
        /* 组件扩展读不到，跳过 */
      }
    }
  }
  if (!id) throw new Error('扩展未加载');
  console.log('扩展 ID:', id);

  const page = await browser.newPage();
  await page.goto('chrome-extension://' + id + '/options.html', { waitUntil: 'domcontentloaded' });
  await page.evaluate(
    (host) =>
      new Promise((res) =>
        chrome.storage.local.set({ cfg: { host, model: 'qwen3.5:4b', think: false, temperature: 0.3 } }, res)
      ),
    HOST
  );
  console.log('✓ 配置指向', HOST);

  page.on('pageerror', (e) => console.log('[pageerror]', e.message));
  const resp = await page.goto(TARGET, { waitUntil: 'domcontentloaded', timeout: 45000 });
  console.log('HTTP', resp.status());
  await new Promise((r) => setTimeout(r, 1200));

  await page.evaluate(() => {
    const ps = [...document.querySelectorAll('article p')];
    const t = ps.find((p) => /intentionally remounts your components in development/.test(p.textContent));
    t.scrollIntoView({ block: 'center' });
    const range = document.createRange();
    range.selectNodeContents(t);
    const s = window.getSelection();
    s.removeAllRanges();
    s.addRange(range);
    document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: 700, clientY: 420 }));
  });

  await page.waitForFunction(
    () => {
      const h = document.querySelector('[data-doclens="trigger"]');
      return h && h.style.display === 'block';
    },
    { timeout: 8000 }
  );

  await page.evaluate(() => {
    document.querySelector('[data-doclens="trigger"]').shadowRoot.querySelector('.btn').click();
  });
  console.log('已点击解析，等待本地模型…');

  await page.waitForFunction(
    () => {
      const h = document.querySelector('[data-doclens="card"]');
      if (!h || h.style.display !== 'block') return false;
      const sh = h.shadowRoot;
      const err = sh.querySelector('.err');
      if (err && err.textContent.trim()) return true;
      return h.dataset.streaming === '0' && (sh.querySelector('.bd').innerText || '').length > 10;
    },
    { timeout: 180000, polling: 400 }
  );

  const out = await page.evaluate(() => {
    const h = document.querySelector('[data-doclens="card"]');
    const sh = h.shadowRoot;
    const r = h.getBoundingClientRect();
    return {
      error: sh.querySelector('.err') ? sh.querySelector('.err').innerText : '',
      body: sh.querySelector('.bd').innerText,
      rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
      vh: window.innerHeight
    };
  });

  console.log('\n===== 错误 =====\n' + (out.error || '无'));
  console.log('\n===== 回答 =====\n' + out.body);
  console.log('\n卡片', JSON.stringify(out.rect), '视口高', out.vh, '=> 底部余量', out.vh - out.rect.y - out.rect.h);

  await page.screenshot({ path: path.join(__dirname, 'shot-reactdev-full.png') });
  await browser.close();
})().catch((e) => {
  console.error('测试失败：', e.message);
  process.exit(1);
});
