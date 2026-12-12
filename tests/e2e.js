const puppeteer = require('puppeteer-core');
const path = require('path');

const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const URL = process.env.DEMO_URL || 'http://127.0.0.1:8765/demo.html';

(async () => {
  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: 'new',
    args: ['--no-first-run', '--no-default-browser-check', '--hide-scrollbars'],
    defaultViewport: { width: 1280, height: 900 }
  });
  const page = await browser.newPage();
  const light = process.argv.includes('--light');
  if (light) {
    await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]);
  }
  const logs = [];
  page.on('console', (m) => logs.push('[console:' + m.type() + '] ' + m.text()));
  page.on('pageerror', (e) => logs.push('[pageerror] ' + e.message));

  await page.goto(URL, { waitUntil: 'load', timeout: 20000 });

  const sel = await page.evaluate(() => {
    const ps = [...document.querySelectorAll('article p')];
    const target = ps.find((p) => p.textContent.includes('Strict Mode mounts'));
    if (!target) return { ok: false };
    const range = document.createRange();
    range.selectNodeContents(target);
    const s = window.getSelection();
    s.removeAllRanges();
    s.addRange(range);
    document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: 400, clientY: 400 }));
    return { ok: true, sample: target.textContent.slice(0, 50) };
  });
  console.log('选中：', JSON.stringify(sel));

  await page.waitForFunction(
    () => {
      const h = document.querySelector('[data-doclens="trigger"]');
      return h && h.style.display === 'block';
    },
    { timeout: 6000 }
  );
  console.log('触发按钮已出现');

  const trigBox = await page.evaluate(() => {
    const h = document.querySelector('[data-doclens="trigger"]');
    const r = h.getBoundingClientRect();
    return { x: Math.max(0, r.x - 120), y: Math.max(0, r.y - 70), width: 420, height: 180 };
  });
  await page.screenshot({ path: path.join(__dirname, light ? 'shot-trigger-light.png' : 'shot-trigger.png'), clip: trigBox });

  await page.evaluate(() => {
    document.querySelector('[data-doclens="trigger"]').shadowRoot.querySelector('.btn').click();
  });
  console.log('已点击解析，等待模型输出…');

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
    const last = window.__DOCLENS_LAST__ || null;
    return {
      model: sh.querySelector('.model').innerText,
      quote: sh.querySelector('.q').innerText,
      error: sh.querySelector('.err') ? sh.querySelector('.err').innerText : '',
      body: sh.querySelector('.bd').innerText,
      cardBg: getComputedStyle(sh.querySelector('.card')).backgroundColor,
      payload: last ? last.payload : ''
    };
  });

  console.log('\n===== 模型标签 =====\n' + out.model + '   bg=' + out.cardBg);
  console.log('\n===== 错误 =====\n' + (out.error || '无'));
  console.log('\n===== 发给模型的上下文（前 900 字）=====\n' + out.payload.slice(0, 900) + '\n…（共 ' + out.payload.length + ' 字）');
  console.log('\n===== 卡片回答 =====\n' + out.body);
  if (logs.length) console.log('\n===== 页面日志 =====\n' + logs.join('\n'));

  await page.screenshot({ path: path.join(__dirname, light ? 'shot-full-light.png' : 'shot-full.png') });
  const box = await page.evaluate(() => {
    const h = document.querySelector('[data-doclens="card"]');
    const r = h.getBoundingClientRect();
    return { x: Math.max(0, r.x - 260), y: Math.max(0, r.y - 60), width: Math.min(1280, r.width + 420), height: Math.min(860, r.height + 120) };
  });
  await page.screenshot({ path: path.join(__dirname, light ? 'shot-card-light.png' : 'shot-card.png'), clip: box });

  await browser.close();
})().catch(async (e) => {
  console.error('测试失败：', e.message);
  process.exit(1);
});
