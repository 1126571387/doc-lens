# DocLens

> 选中技术文档里的任意一段，原地得到中文解析。不跳页、不开新标签、内容不出本机。

![Manifest V3](https://img.shields.io/badge/Manifest-V3-4285F4?style=flat-square)
![License](https://img.shields.io/badge/License-MIT-2ea44f?style=flat-square)
![Local inference](https://img.shields.io/badge/Inference-Local%20Ollama-5DCAA5?style=flat-square)
![Dependencies](https://img.shields.io/badge/dependencies-zero-lightgrey?style=flat-square)

![DocLens 在 react.dev 上的实际效果](assets/react-dev.png)

<sub>**English** — DocLens is a Chrome/Edge (Manifest V3) extension that explains any paragraph of technical documentation **in place**, without leaving the page. All inference runs on a local [Ollama](https://ollama.com) model; page content never leaves your machine.</sub>

---

## 为什么做这个

读 Go、React、Java 的官方文档，真正卡住的不是不认识单词，而是**一句话放在什么语境里**。
现在的做法是：选中 → 复制 → 切到 ChatGPT → 粘贴 → 还得补一句"这是 React 文档里讲的" → 切回来找位置。一来一回，注意力断了。

市面上的划词翻译解决的是"这个词什么意思"，解决不了"这段代码在 React 18 的 StrictMode 下为什么跑两次"。

DocLens 只做一件事：**让你不离开这一页**。而它真正的工作量不在那个浮层，在于每次提问时自动把语境一起送过去。

## 特性

- **划词即解析** — 选中任意段落，点「解析」，卡片贴着选区浮出，流式出字
- **上下文感知** — 自动拼装五样东西（见下节），不是把 40 个字裸发给模型
- **不污染页面** — 卡片跑在 Shadow DOM 里，站点样式打不歪它，它也打不歪站点；深浅色跟随系统
- **省 token** — 同一段只算一次，本地缓存 7 天；上下文只取所在小节，不传整页
- **可追问** — 卡片底部输入框，回车继续问「给个反例」「和 Vue 有什么区别」
- **全本地** — 请求只发往 `127.0.0.1:11434`，没有中转服务器，没有账号，没有埋点

![卡片效果](assets/card.png)

## 它是怎么工作的

一道请求要经过四步，第四步才是模型：

```
页面 DOM → ① 抓上下文 → ② 拼 prompt → ③ 流式请求 Ollama → ④ 写进缓存并渲染卡片
```

**① 抓上下文** 这一步决定了 80% 的效果。每次只抓这五样，控制在 1200–2400 字：

| 抓什么 | 为什么 |
| --- | --- |
| 页面 URL + 文档标题 | 判断这是哪个站的文档 |
| **章节路径**（h1–h4 面包屑） | `Synchronizing with Effects › Why does StrictMode run Effects twice?` 这一行，比选中段本身信息量还大 |
| **所在小节正文** | 从上一个标题到下一个标题之间，不是"最近的祖先容器"——后者会把上一节的无关代码带进来 |
| **最近的代码块** | 让模型照着文档自己的例子写示例，API 名不会跑偏 |
| **版本线索** | 从 URL 正则提取 `jdk17`、`go1.22`、`/docs/18.2/`、`/v3/`。Java 8 和 21 是两套 API，喂错版本不如不答 |

最终发给模型的东西长这样：

```text
【页面】https://react.dev/learn/synchronizing-with-effects
【文档标题】Synchronizing with Effects – React
【章节路径】Synchronizing with Effects › Why does StrictMode run Effects twice?
【版本文档线索】未识别到版本，回答时若涉及版本差异请明确标注

【用户选中的内容】
In development, React with Strict Mode mounts each component twice to help you find bugs...

【选中内容所在章节的原文（仅用于判断语境）】
Why does StrictMode run Effects twice?
In development, React with Strict Mode mounts each component twice...

【该章节附近的代码示例】
useEffect(() => {
  const connection = createConnection(serverUrl);
  connection.connect();
  return () => connection.disconnect();
}, [serverUrl]);

请解释上面的选中内容。
```

想看自己实际发了什么：卡片打开时在控制台执行 `__DOCLENS_LAST__.payload`。

**② 拼 prompt** — 系统提示里写死了七条约束，核心是：先给结论、最多三个要点、术语保留英文、API 名不确定就说不确定、示例不超过 12 行、默认 220 字以内。

**③ 流式请求** — 放在 background service worker 里发，绕开宿主页面的 CSP；内容脚本只管 DOM。解析 Ollama 的 NDJSON 流，逐块推给卡片。

**④ 缓存** — key 是 `URL + 章节路径 + 选中文本 + 模型名`，任一变化都会重算，换模型不会串味。

## 快速开始

### 1. 装 Ollama 和模型

```bash
# https://ollama.com/download
ollama pull qwen3.5:4b
```

4B 能跑，回答也够用；但解释类任务对中文表达要求高，**推荐 7B 以上**（`qwen2.5:7b`、`qwen2.5:14b` 之类）。模型在设置页里换，不用改代码。

### 2. 放开扩展来源（必做）

扩展发请求时的来源是 `chrome-extension://<id>`，Ollama 默认只放行 localhost，会直接回 **403**。

**Windows**

```powershell
setx OLLAMA_ORIGINS "*"
```

然后退出 Ollama（托盘退出，或结束 `ollama app.exe`）再重新启动。

**macOS / Linux**

```bash
export OLLAMA_ORIGINS="*"
ollama serve
```

要长期生效，把上面那行写进 `~/.zshrc` / `~/.bashrc`，或者加进 systemd 的 `Environment=`。

### 3. 加载扩展

1. 打开 Edge 或 Chrome，地址栏输入 `chrome://extensions`（Edge 是 `edge://extensions`），右上角打开「开发者模式」
2. 点左上角 **「加载未打包的扩展程序」**（英文界面是 Load unpacked，就是通常说的"加载已解压的扩展"）
3. 选到 **本项目根目录**（含 `manifest.json` 那一层），不要进去选文件

### 4. 配一下

点扩展图标进设置页 → 确认地址是 `http://127.0.0.1:11434` → 选模型 → 点「测试连接」→ 看到「连接正常」就点保存。

## 使用

1. 打开任意技术文档页（Go / React / Java / MDN / Kubernetes / Rust Book……）
2. 选中一段文字，选区下方出现「解析」
3. 点它，卡片浮出，边生成边显示
4. 想深挖就在底部输入框追问，回车发送

快捷键：`Esc` 关卡片。

## 配置项

| 配置 | 默认值 | 说明 |
| --- | --- | --- |
| 服务地址 | `http://127.0.0.1:11434` | 改过 `OLLAMA_HOST` 的话填对应地址 |
| 模型 | `qwen3.5:4b` | 从 `/api/tags` 自动拉列表 |
| 思维链 think | 关 | 开了答案更细，但首字延迟明显变长 |
| 温度 | `0.3` | 解释文档建议 0.2–0.4，压低发散 |
| 上下文窗口 | `8192` | 写死在代码里，够装下上面的五样东西 |
| 缓存 | 7 天 / 300 条 | 存在 `chrome.storage.local`，超出按时间淘汰 |

## 常见问题

**`Failed to fetch` / `HTTP 403`**
第 2 步没生效。确认环境变量设到了**启动 Ollama 的那个进程**上——设置完必须重启 Ollama，改完不会自动热加载。

**加载时报 `Filenames starting with "_" are reserved`**
扩展根目录下有下划线开头的文件/文件夹，Chrome 拒绝加载。把它移出根目录即可。

**找不到「加载已解压的扩展程序」按钮**
中文界面里它叫「加载未打包的扩展程序」，就是 Load unpacked 的直译。

**答案不准 / 说反了**
大概率是模型太小。4B 在涉及执行时序的题上会自相矛盾，换 7B 以上。另外看一眼 `__DOCLENS_LAST__.payload`，如果小节正文抓空了，说明这个站点的正文不是普通 DOM（见「已知限制」）。

**卡片位置看着别扭**
单页应用切换章节后页面会重排，卡片不会自己跟着走。关掉重选一次就行。

**首次提问很久才出字**
Ollama 在加载模型，几秒到十几秒。第二次就快了，因为进程里已经有这个模型。

## 本地调试（不装扩展也能跑）

仓库里带了一个仿 react.dev 的测试页，直接连 Ollama，不经过扩展：

```bash
python -m http.server 8765
# 打开 http://127.0.0.1:8765/demo.html
```

选中「In development, React with Strict Mode mounts each component twice」试试。
这条路径的请求来源是 localhost，**不需要改 `OLLAMA_ORIGINS`**，用来验证模型和 prompt 最省事。

`demo2.html` 是同一页面的无脚本版本，留给"已装扩展"的场景——这样只有扩展注入的那份脚本在跑。

## 开发

```text
doc-lens/
├── manifest.json     MV3 清单
├── background.js     service worker：转发 Ollama、解析 NDJSON 流、缓存读写
├── content.js        划词、上下文抓取、prompt 拼装、Shadow DOM 卡片、markdown 渲染
├── options.html/js   设置页
├── demo.html         本地测试页（带内联脚本，纯网页模式）
├── demo2.html        本地测试页（无脚本，给扩展用）
├── assets/           README 用的截图
└── tests/
    ├── e2e.js        demo 模式端到端回归
    └── ext.js        扩展模式端到端回归（Edge 加载扩展，跑 react.dev）
```

回归测试用 `puppeteer-core`，复用本机已装的浏览器，不额外下载 Chromium：

```bash
cd tests && npm install

# demo 模式：先起本地服务，再跑
cd .. && python -m http.server 8765
cd tests && npm test

# 扩展模式：需要一个放行扩展来源的 Ollama 实例（默认指向 11435）
npm run test:ext
```

浏览器路径可以用环境变量指定：`CHROME_PATH` / `EDGE_PATH`。

> 注意：**Chrome 137 之后官方禁用了 `--load-extension` 命令行加载**，所以扩展的自动化在 Edge 上跑。用户手动在 `chrome://extensions` 加载不受影响。

## 已知限制

- **只在普通 DOM 上可靠**。正文放在 web component / shadow DOM 里的站点，`innerText` 抓不到，会退化成只传选中文本，准确率下降
- **版本线索是正则猜的**。URL 里没有版本号时就退化成"未识别到版本"，模型只能靠自身知识回答
- **不做跨章节推理**。问"这章和上一章什么关系"，它只能看到当前小节
- **单页应用切换章节后**，卡片位置不会跟着更新
- **4B 模型不够稳**，涉及执行顺序、生命周期的问题容易说反

## Roadmap

- [ ] 段落旁注：每段右侧一个小标记，点开是批注，持久保存 —— 读长文档时比反复划词省事
- [ ] 站点适配器：给 react.dev / go.dev / docs.oracle.com / MDN 各写一份 DOM 映射，替代通用启发式
- [ ] 版本迁移：接 Java / Go / React 的 release notes，回答"这个写法在新版本里怎么改"
- [ ] 团队批注共享（内网部署场景）

## 贡献

Issue 和 PR 都欢迎，尤其是**站点适配器**——如果你常读的文档站抓上下文抓得不准，附上 URL 和一个失败的例子，比什么都好定位。

## License

[MIT](LICENSE)

## 免责

本项目不做任何数据上报。所有请求只发往你自己配置的本地地址（默认 `127.0.0.1:11434`）。
如果你把服务地址改成远端，页面内容就会离开本机，这个后果由配置者自行承担。
