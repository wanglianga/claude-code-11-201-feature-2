# 乐团排练谱台（Rehearsal Score Workbench）

本应用包含两个相互独立的静态入口（同一份 Vite 构建）：

| 入口 | 地址 | 内容 |
| --- | --- | --- |
| 排练时钟谱台（0-1 交付，保留） | `/index.html` | 基于浏览器单调时钟的跟拍/暂停/改速/核对单谱台 |
| **带排练口令的连续阅谱入口（本题新增）** | `/reader.html` | A 谱完整 96 小节整块连续阅谱、行固定、宽窄切换、口令更正单 |

在随题的 **React 19 + TypeScript + Vite 6** 谱台（`fixture` 的 0-1 交付）上完成的排练入口。
核心不是“每触发一次定时器就推进一拍”的旧台，而是一个**以浏览器单调时钟（`performance.now()`）
为唯一真相源的排练时钟**：暂停冻结拍内位置、改速保留当前拍已走过的比例、主线程被投影电脑
卡顿阻塞几百毫秒后按排练时间一次性追平并直接指向当前演奏拍；最近 24 拍核对单完整保留实际
经过顺序、拍首相对本次开始的时间与主动定位标记。

- 两份合成谱 `public/scores/A-frozen.json`、`B-frozen.json`：各 96 小节、每小节 4 拍、每组 16 小节；
  音高 0–11，音符几何沿用附件约定 `left = 7 + 8×index`、`top = 44 − 3×pitch`。
- **B 谱只更正第 1、70 小节的第一音**（A：第 1 小节首音 `7`、第 70 小节首音 `10`；
  B：分别为 `9`、`0`，其余 382 小节逐音相同，已由验收脚本逐音比对）。
- 纯前端静态应用：**无后端、无登录、无测试账号**（不需要任何账号即可使用与验收）。

---

## 1. 本地启动

运行时使用任务容器预装的 Node 22（`/opt/node-22/bin/node`、`/opt/node-22/bin/npm`）；
在任意装有 Node ≥ 20 的机器上同样适用。npm 源已配置为 `https://registry.npmmirror.com`。

```bash
# 安装依赖（生成的 package-lock.json 已随包提供，推荐 npm ci）
npm ci

# 本地开发（http://127.0.0.1:5173 ，热更新）
npm run dev

# 构建发布版到 dist/（相对 base ./，可托管在任意静态站点根或子路径）
npm run build

# 本地预览发布版（http://127.0.0.1:4173 ，严格端口）
npm run preview
```

浏览器打开 `http://127.0.0.1:4173/`（或 dev 的 `http://127.0.0.1:5173/`）即可使用
排练时钟谱台；打开 `http://127.0.0.1:4173/reader.html` 即本题新增的带排练口令连续阅谱
入口（详见第 2 节）。两个入口均为纯前端静态页，无测试账号。

1. “起始/定位小节”选 `16`（默认），点 **定位** 可先把画面放到第 16 小节第一拍（待开始）；
2. 点 **开始** 从第 16 小节第 1 拍以 **240 ms/拍** 起拍；
3. 演奏中可随时切换每拍时长 **240 / 400 / 160 ms**（保留当前拍内比例）、**暂停/继续**
   （冻结拍内位置，继续时走剩余部分）、切换 **A/B 谱**（只换谱面，不动时钟与记录）、
   选择小节后点 **定位**（从所选小节第一拍重新起拍，核对单打 `主动定位` 标记）；
4. 点 **核对单（n）** 打开最近 24 拍清单：按本次实际经过顺序列出
   `#序号 第 X 小节 · 第 Y 拍 +相对本次开始的毫秒数`，起点/主动定位/漏画拍各有标签；
   不足 24 拍时显示实际条数。

### 一键 Docker / Compose（静态站点发布）

```bash
docker compose up --build -d
# 打开 http://127.0.0.1:8080/   （容器内 nginx 监听 80，映射宿主机 8080）
docker compose down
```

`Dockerfile` 为多阶段构建：`node:22-alpine` 中 `npm ci --omit=dev && npm run build`
（Vite/React 在 `dependencies` 中，构建不需要 Playwright/TypeScript 开发依赖），
再把 `dist/` 拷入 `nginx:1.27-alpine`，配置见 `docker/nginx.conf`
（带 gzip、长缓存与 SPA 回退）。`dist` 使用相对路径 base，也可以直接把 `dist/`
整体上传到任意静态托管（Nginx/对象存储/GitHub Pages 子目录等）；
已用本地静态服务器把 `dist` 挂在 `/stand/` 子路径下用 Chromium 实测可正常启动并拉取谱源。

> 说明：当前任务执行容器内没有 Docker 守护进程（无 `docker`/`podman`/socket），
> 因此镜像构建本身未在本容器内执行；镜像内构建的等价产物 `dist/` 已通过
> `vite preview`、子路径静态服务器与 Chromium 全量验收（见下）。

---

## 2. 连续阅谱入口（reader.html）：带排练口令的整块阅谱

浏览器打开 `http://127.0.0.1:4173/reader.html`（dev：`http://127.0.0.1:5173/reader.html`）。
纯前端静态页，**无后端、无登录、无测试账号**；数据全部来自 `public/scores/`：
`A-frozen.json`（96 小节）、`rehearsal-cues.json`（开场 96 条口令）、
`rehearsal-cue-amendment.json`（助理的一份更正单，列明第 4、69 小节的新口令）。

### 2.1 排版规则（与题面逐条对应，代码见 `src/reader/layout.ts`）

- A 谱完整 **96 小节**，每小节是一个不可拆的整块谱卡，从第 1 小节起按顺序贪心放置：
  当前行还放得下就放，只有加入下一整块会超出阅谱区宽度时才换行。
- 块宽 = `max(谱卡原宽, 口令不换行完整可读所需宽度)`。谱卡原宽沿用附件四类：
  表情标记 0–3 对应 **110 / 126 / 142 / 158 CSS 像素**；口令用 **16 CSS 像素系统
  无衬线字形**（与 DOM 同一字体栈的离屏 canvas `measureText` 实测），两侧各留
  **12 CSS 像素**，即 `max(原宽, measureText(口令) + 24)`。
- 两档阅谱宽度 **660 / 340 CSS 像素**，都指实际可排内容宽度（`#reader-clip` 无内边距、
  边框用不占宽的 outline）。同一条口令的块宽与宽度档位无关，两档下只有换行不同；
  题面口令在两档下都能完整放进一行（验收逐卡核对 `scrollWidth ≤ clientWidth`、不换行）。
- 谱卡保留原来的音符（几何 `left=7+8×index`、`top=44−3×pitch`）并附带口令，
  每张卡标注 `旧口令 / 新口令` 代际。

### 2.2 操作语义

- **点击任一小节**：把它所在的整条谱行固定到阅谱区上沿（实测偏移 0px，题面容差 ≤4px），
  同一行的其他小节一同显示。
- **上一行 / 下一行**：按整行前后翻，直接读到相邻的真实谱行；到首行/末行停在边界
  （按钮禁用，内容不移动）。
- **小节号跳转**：下拉选 1–96 任意小节后“跳转并固定”，跳到远处并固定新小节。
- **宽窄切换**：660 ↔ 340，切换后固定小节不变（例如宽排固定 13，切窄后仍固定 13，
  只是换成窄排的换行），不会把先前选中的小节拉回。
- **接收口令更正单**：点击后 fetch 更正单；未送达时已排出的旧口令版本继续可读，
  页面明确标注“当前使用旧口令”。更正到达后的**第一幅画面**就使用新口令对应的新行，
  且保持当时固定的小节（在窄排跳 70 的同时送达、或恢复宽排读到 70 后送达，固定的都是 70）。
  更正单只改列明的两条口令，其余 94 张谱卡照常显示旧口令。

### 2.3 性能预算与实现方式

- **驻留量**：阅谱区只渲染 6 条谱行的窗口（宽排每行至多 6 块），任意时刻同时驻留的
  谱卡 ≤ 6×6 = **36 张**；窗口外的谱卡不进 DOM（没有隐藏的测量卡——测量走离屏 canvas）。
- **测量次数**：开场 96 次逐小节口令宽度请求 + 更正时 2 次（只重新测量被更正小节）
  = **98 次 ≤ 110 次/会话**；相同口令文本走缓存，不重复请求浏览器排印。
- **出画时限**：跳转/翻行在事件处理中同步算好目标行并单次提交；换宽/更正在
  `useLayoutEffect` 内同步完成测量与换行。4× CPU 降速实测所有操作出画延迟
  **10–58ms（< 150ms）**；首份谱源与初版口令都送达后约 **50ms 出现可读首帧（< 250ms）**。
- 页面在 `window.__reader` 暴露只读验收钩子：`prepareLog()`（每次排版准备的原因、
  宽度、行号、固定小节、时刻）、`frameLog()`（每幅实际显示帧的行序列、代际、固定位置）、
  `snapshot()`、`getLayouts()`（缓存的换行与块宽），测量计数显示在 `#measure-info`。

### 2.4 自动化验证（本题验收方式）

`scripts/verify-reader.mjs` 是阅谱入口的 Playwright 验收（800×680 + CDP 4× CPU 降速），
用路由拦截在两个**独立空白会话**里精确控制更正单送达时点：

```bash
npm run build
npm run verify:reader     # 默认 http://127.0.0.1:4173/reader.html，不可达时自动拉起 preview
```

两个会话执行同一套操作：宽排固定 13 → 切窄（仍固定 13）→ 窄排跳并固定 70 →
（会话 A 此时送达更正单 / 会话 B 先挂起请求）→ 恢复宽排（会话 B 读到 70 后才放行更正）
→ 更正生效后分别回查 13、70，各向前/向后翻一行再重新固定 → 首尾边界 → 逐行走完 96 小节。
共 **101 项断言**，另在 Node 侧用同一套贪心规则和独立 canvas 测量复核浏览器的每一条换行
与每一个块宽。报告写入 `verification/reader-report.json`，截图在
`verification/artifacts/reader-*.png`。

最近一次实测（本容器，连续多轮）**101/101 通过**，代表性结果：

| 指标 | 实测 | 判据 |
| --- | --- | --- |
| 首屏（两份资源送达 → 可读首帧） | 约 44–52 ms | ≤ 250 ms |
| 跳转/换宽/更正/翻行出画延迟 | 10–58 ms（最大 58ms） | ≤ 150 ms |
| 固定行距阅谱区上沿 | 0 px | ≤ 4 CSS 像素 |
| 同时驻留谱卡（峰值） | 宽排 24 / 窄排 12 | ≤ 36 |
| 每会话口令宽度请求 | 98（96 开场 + 2 更正） | ≤ 110 |
| 排版准备（两会话一致） | opening 1、width 2、amendment 1、jump 15、paging 4 | 报告三类时点 |
| 更正前后帧 | A：窄排 70 行由 `[69,70]…` 变 `[70,71]…`；B：宽排由 `[69,70,71,72]…` 变 `[70,71,72,73]…`，固定小节始终 70 | 首帧即新行且不拉回 |

---

## 3. 时序与记录语义（实现要点）

代码位于 `src/engine.ts`（框架无关的 `RehearsalEngine` 单例）与 `src/App.tsx`。

- **时间线段模型**：每条运行线段记 `{ wall0, pos0, period }`，连续拍位置
  `pos = pos0 + (performance.now() − wall0) / period`；整数部分即当前拍。
  每个拍首的排定时刻由线段公式解析得到，而不是回调触发时的时间戳，因此回调迟到、
  主线程阻塞都不会污染拍首时间。
- **唯一跟拍调度链**：任意时刻至多一个自链 `setTimeout`，目标是“下一个未记录拍首 + 6 ms
  唤醒保护”，正常情况下每拍恰好一次回调；回调内 `advance()` 一次性追平所有越过的拍
  （阻塞漏画的拍全部入单、时间为其真实排定拍首），随后只把画面跳到当前拍，**绝不逐拍补放**。
- **改速保比例**：改拍长时先结算到点击时刻，再以同一连续位置、同一墙钟锚点替换线段周期，
  当前拍已走过的无量纲比例不变。
- **暂停冻结**：暂停在操作时刻结算并保存连续位置、清除待发链；恢复时从冻结位置开新线段，
  暂停墙钟时长不计入演奏时间线（核对单时间坐标仍为浏览器墙钟相对本次起点，故包含暂停间隔，
  与“实际操作时刻以浏览器记录为准”的验收方式一致）。
- **主动定位**：跳到 `(bar−1)×4` 全局拍并立即产生 `kind:'seek'` 记录与序号标记；
  历史记录只追加不截断，定位越过的小节不产生任何记录；未开始时的“定位”只设定待起拍位置。
- **打开核对单即结算**：`openChecklist()` 先把时钟同步到打开瞬间再读末行并记 op，
  保证助理打开清单时立即看到“打开时已开始的最新一拍”，不受调度抖动影响。
- **回调预算**：跟拍链只用一个自链定时器，无 `setInterval`、无 `requestAnimationFrame`
  循环、无 Web Worker；引擎暴露 `stats.chainExecuted/chainRegistered`。
  验收脚本另外在页面注入定时器/RAF 包装计数，按“开始演奏→最后暂停”区间统计增量。

### 页面验收钩子（供自动化/交班核验）

- DOM 选择器沿用并增强附件约定：`#transport`、`#period`（240/400/160）、`#target`（1–96）、
  `#seek`、`#edition`（A/B）、`#status`（含 `data-beat/data-bar/data-beat-in-bar/
  data-playing/data-period/data-edition`）、`#score article[data-bar]`、
  `.note[data-pitch]`、`article.active`、`#marker`、`#beat-dots`、`#group-label`、
  `#checklist-panel`、`#checklist .ck-row`（含 `data-beat-index/data-bar/data-beat/
  data-time/data-kind/data-seek/data-missed`）、`#checklist-count`、`#checklist-toggle`。
- 全局 API `window.__rehearsal`：`getState() / getRecords() / getVisible() / getOps() /
  getBlocks() / getFrames() / getStats() / dump()`，以及动作 `toggle() / setPeriod(p) /
  seekBar(bar) / setEdition(e) / openChecklist()` 和阻塞注入
  `armBlock({offsetMs, durationMs})` + `waitBlock()`。
  其中 `armBlock` 以“第 16 小节末拍结束（全局拍 64 拍首）”为基准，按 `offsetMs = −80/+80`
  安排一次 420 ms 的纯忙等主线程阻塞，并在 `ops/blocks` 中记录浏览器实测区间。
- `frames` 是每次 React 提交后 `useLayoutEffect` 记录的“实际呈现帧”：时刻、拍号、版本、
  高亮小节 DOM、`#status` 的 data 属性与该小节真实渲染音高，用于逐帧核对。

---

## 4. 自动化验证（排练时钟谱台，本题验收方式）

`scripts/verify.mjs` 是零业务依赖的 Playwright 验收脚本（优先用项目内 `playwright`，
找不到时回退到任务镜像预装的 `/opt/node-22/lib/node_modules/playwright` 与
`~/.cache/ms-playwright/chromium-1255`）。它以 **800×680 视口 + CDP `CPUThrottlingRate=4`**
启动 Chromium，完整执行题目规定的时序并做独立参考时序器比对：

```bash
npm run build          # 先构建发布版
npm run verify         # 默认 http://127.0.0.1:4173/ ；不可达时脚本自动拉起 vite preview 并在结束后关闭
# 也可指定已运行的站点：APP_URL=http://127.0.0.1:4173/ npm run verify
```

脚本覆盖 4 个场景、共 76 项断言，全部通过时退出码 0，并写出：

- `verification/report.json`：每项断言、浏览器记录的 ops/records/frames/blocks/stats
  指标与独立参考时序比对结果；
- `verification/artifacts/*.png`：两种阻塞恢复瞬间、两段终态（切 B+定位 70+160+暂停）、
  28 拍窗口、B 谱第 70 小节的截图；
- `verification/verify-run-*.log`：历次运行控制台日志。

场景与题目脚本一一对应：

1. **main-before / main-after（各跑一遍完整主时序）**：第 16 小节 @240 起拍 →
   约 650 ms 暂停 → 约 320 ms 恢复 → 约 160 ms 改 400 →
   分别在第 16 小节末拍按排练时间应结束前约 80 ms / 后约 80 ms 注入 420 ms 阻塞
   → 恢复后立即打开核对单并核对谱组（第 2 组 17–32）、拍点、核对单 120 ms 可达性
   → 演奏中切 B → 定位 70 → 约 140 ms 改 160 → 约 610 ms 暂停 → 完整记录核对。
2. **window28**：从第 16 小节首拍持续到第 28 个拍首（第 22 小节第 4 拍）即暂停，
   核对最近 24 拍恰为 `#5 第17小节第1拍 +960 ms` … `#28 第22小节第4拍 +6480 ms`，
   相邻间隔 240 ms、序号连续。
3. **static-scores**：A/B 两版 × 6 个谱组（1–16/17–32/…/81–96）共 192 个小节的
   DOM 音符与 JSON 谱源逐音一致；专项确认 B 第 1 小节首音 `9`、第 70 小节首音 `0`。

### 最近一次实测结果（本容器内真实执行）

连续多次 `npm run verify` 均为 **76/76 通过、退出码 0**
（见 `verification/verify-run-final2.log`、`verify-run-final3.log` 与
`verification/report-canonical.json`、`report.json`）。代表性指标（4× CPU 降速）：

| 指标 | 阻塞在末拍结束前 80ms | 阻塞在末拍结束后 80ms | 判据 |
| --- | --- | --- | --- |
| 阻塞起点相对排定结束的误差 | ≤ 0.3 ms | ≤ 2.2 ms（多次运行 ≤1 ms） | 实际区间以浏览器记录为准 |
| 实测阻塞时长 | 420.1 ms | 420.0 ms | 420 ms |
| 解除后首个正确拍点帧延迟 | 10.2–19.3 ms | 6.0–7.1 ms | ≤ 120 ms |
| 核对单出现解除时最新一拍 | 13.8–22.9 ms | 6.4–7.1 ms | ≤ 120 ms |
| 平稳段高亮相对拍首偏差 | 所有平稳拍均未提前高亮；最小延迟约 +4.9 ms，最大延后 +43.9 ms | 最小延迟约 +5.8 ms，最大延后 +18.2 ms | 提前 ≤20 / 延后 ≤100 ms |
| 拍首时间 vs 独立参考时序器 | 最大误差 **0 ms** | 最大误差 **0 ms** | ≤ 20 ms |
| 回调执行 / 预算 `2N+8`（主场景 N=11） | 跟拍链 9、页面全部定时/RAF 增量 10 / 30 | 9 / 10 / 30 | ≤ 2N+8 |
| 28 拍窗口（N=28） | — | 跟拍链 27、全部增量 27 / 预算 64 | ≤ 2N+8 |

两个阻塞变体中，恢复时引擎/画面均直接指向**阻塞解除瞬间实际正在演奏的拍**
（前阻塞变体为第 17 小节第 1 拍，后阻塞变体为第 17 小节第 2 拍，随实际操作时刻变化，
脚本用独立时序器按浏览器记录的 op/block 时间逐次推算），恢复后没有任何帧回补更早的拍；
`漏画` 标签正确落在阻塞区间内开始的拍首行上。主时序终态截图显示：B 谱第 70 小节首音
为更正后的 `0`，定位行 `#7 第70小节·第1拍 +1909ms 主动定位` 保留在完整清单中，
其前 6 条定位前记录（含起点与漏画行）全部保留，定位越过的 17–69 小节无任何补录。

复现实验脚本本身也可作为交班后的回归入口；在没有预装 Playwright 浏览器的机器上：

```bash
npm ci                      # 会安装 devDependencies 中的 playwright@1.65.1
npx playwright install chromium
npm run build && npm run verify
# 若只想用系统 Chromium，可在 scripts/verify.mjs 的 launch 中指定 executablePath，
# 或设置 PLAYWRIGHT_BROWSERS_PATH 指向已有 ms-playwright 缓存。
```

---

## 5. 目录结构

```
.
├── Dockerfile              # 一键镜像（node 构建 + nginx 静态托管）
├── docker-compose.yml      # docker compose up --build → :8080
├── docker/nginx.conf       # 静态站点配置（相对 base / gzip / 缓存 / 回退）
├── index.html               # 排练时钟谱台入口
├── reader.html              # 带排练口令的连续阅谱入口（本题新增）
├── package.json / package-lock.json
├── tsconfig.json / vite.config.ts   # 双入口 rollup input（main + reader）
├── public/scores/A-frozen.json, B-frozen.json
├── public/scores/rehearsal-cues.json            # 开场 96 条排练口令
├── public/scores/rehearsal-cue-amendment.json   # 助理更正单（第 4、69 小节）
├── src/
│   ├── main.tsx            # 时钟谱台挂载 + 安装 window.__rehearsal
│   ├── App.tsx             # 控制台、谱组、拍点、核对单、逐帧记录
│   ├── engine.ts           # 排练时钟/线段时序/记录/调度链/阻塞注入钩子
│   ├── style.css           # 时钟谱台样式
│   ├── reader/
│   │   ├── main.tsx        # 阅谱入口挂载 + 安装 window.__reader
│   │   ├── ReaderApp.tsx   # 整块谱卡、贪心换行窗口、固定/翻行/跳转/更正
│   │   ├── layout.ts       # 16px 口令实测宽度、块宽公式、贪心换行
│   │   ├── store.ts        # 谱源/口令/更正状态、排版准备与显示帧日志
│   │   └── reader.css      # 阅谱区几何（660/340、104px 行高、outline 不占宽）
│   └── vite-env.d.ts
├── scripts/verify.mjs      # 时钟谱台 76 项断言的 Playwright 全时序验收
├── scripts/verify-reader.mjs  # 阅谱入口 101 项断言、双会话两时点更正验收
├── dist/                   # 已构建发布版（npm run build 可重建，含 reader.html）
└── verification/           # report.json、reader-report.json、日志、截图
```

## 6. 交班重建清单

1. 拿到本包后在根目录执行 `npm ci`（Node ≥ 20；本任务镜像为 Node 22.14）。
2. `npm run build` 重建 `dist/`（同时产出 `index.html` 与 `reader.html` 两个入口）；
   可用 `npm run preview` 本地核验，或 `docker compose up --build -d` 一键发布到
   `http://localhost:8080`（阅谱入口 `http://localhost:8080/reader.html`），
   也可把 `dist/` 原样上传任意静态站点（支持子路径）。
3. 回归验收（均需 Chromium；任务镜像已自带 Playwright 与浏览器缓存，脚本自动回退全局安装）：
   - `npm run verify`：排练时钟谱台 76 项，查看 `verification/report.json` 的 `failedChecks === 0`；
   - `npm run verify:reader`：连续阅谱入口 101 项，查看 `verification/reader-report.json`
     的 `failedChecks === 0`。
4. `npm run typecheck` 应零错误。
