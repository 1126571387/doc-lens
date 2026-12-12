const DEFAULT_CFG = {
  host: 'http://127.0.0.1:11434',
  model: 'qwen3.5:4b',
  think: false,
  temperature: 0.3
};

const $ = (id) => document.getElementById(id);

function base(host) {
  return String(host || DEFAULT_CFG.host).replace(/\/+$/, '');
}

function setMsg(text, kind) {
  const el = $('msg');
  el.textContent = text || '';
  el.className = kind || '';
}

async function loadModels(autoPick) {
  const host = base($('host').value);
  const select = $('model');
  const current = select.value || autoPick || DEFAULT_CFG.model;
  try {
    const res = await fetch(host + '/api/tags');
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    const models = (data.models || []).map((m) => m.name).sort();
    select.innerHTML = '';
    if (!models.length) {
      const opt = document.createElement('option');
      opt.textContent = '（没有已安装的模型，先 ollama pull 一个）';
      opt.value = '';
      select.appendChild(opt);
      return models;
    }
    models.forEach((name) => {
      const opt = document.createElement('option');
      opt.value = name;
      opt.textContent = name;
      select.appendChild(opt);
    });
    select.value = models.includes(current) ? current : models[0];
    return models;
  } catch (err) {
    select.innerHTML = '';
    const opt = document.createElement('option');
    opt.value = current;
    opt.textContent = current + '（无法读取模型列表）';
    select.appendChild(opt);
    setMsg('读取模型列表失败：' + err.message + '。确认 Ollama 在运行。', 'bad');
    return [];
  }
}

function gather() {
  return {
    host: base($('host').value),
    model: $('model').value || DEFAULT_CFG.model,
    think: $('think').checked,
    temperature: Number($('temp').value) || DEFAULT_CFG.temperature
  };
}

async function init() {
  const { cfg } = await chrome.storage.local.get('cfg');
  const merged = Object.assign({}, DEFAULT_CFG, cfg || {});
  $('host').value = merged.host;
  $('think').checked = !!merged.think;
  $('temp').value = merged.temperature;
  await loadModels(merged.model);
  if ($('model').querySelector('option[value="' + merged.model + '"]')) {
    $('model').value = merged.model;
  }
}

$('refresh').addEventListener('click', async () => {
  setMsg('正在读取模型列表…');
  const models = await loadModels();
  if (models.length) setMsg('找到 ' + models.length + ' 个模型。', 'ok');
});

$('save').addEventListener('click', async () => {
  const cfg = gather();
  await chrome.storage.local.set({ cfg });
  setMsg('已保存：' + cfg.model + '。已打开的页面立即生效。', 'ok');
});

$('test').addEventListener('click', async () => {
  const cfg = gather();
  setMsg('正在测试 ' + cfg.model + '…');
  const t0 = performance.now();
  try {
    const res = await fetch(cfg.host + '/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: cfg.model,
        messages: [{ role: 'user', content: '只回复两个字：正常' }],
        stream: false,
        think: false,
        options: { num_predict: 16, temperature: 0 }
      })
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    const took = Math.round(performance.now() - t0);
    const text = (data.message && data.message.content) || '';
    setMsg('连接正常（' + took + 'ms）：' + text.slice(0, 40), 'ok');
  } catch (err) {
    setMsg(
      '测试失败：' + err.message + '。若是 Failed to fetch，请设置 OLLAMA_ORIGINS=* 后重启 ollama serve。',
      'bad'
    );
  }
});

init();
