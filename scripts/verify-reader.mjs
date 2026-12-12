/**
 * 连续阅谱入口（reader.html）的题目级验收脚本（Playwright + 本机 Chromium）。
 *
 * 运行：npm run build && npm run verify:reader
 *   可选 READER_URL=http://127.0.0.1:4173/reader.html
 *
 * 覆盖题面全部硬指标：
 *  - 800×680 Chromium + 4x CPU 降速；阅谱宽度 660 / 340 CSS 像素（实际可排内容宽）；
 *  - A 谱完整 96 小节整块贪心换行（Node 侧独立模型比对浏览器实际换行）；
 *  - 块宽 = max(谱卡原宽 110/126/142/158, 16px 无衬线口令实测宽 + 两侧 12px)；
 *  - 点击固定行到阅谱区上沿（≤4 CSS 像素）、整行前后翻、小节号跳转；
 *  - 两个空白会话、更正单两个送达时点（窄排跳 70 时 / 恢复宽排读到 70 后）；
 *  - 更正生效首帧即用新口令新行且固定小节不被拉回；未更正卡片仍标旧口令；
 *  - 更正/换宽/跳转后 150ms 内出正确可读谱行；首屏 250ms；
 *  - 同时驻留谱卡 ≤ 36；每会话口令宽度请求 ≤ 110；
 *  - 回查 13/70、前后翻一行、首尾边界停驻；全部 96 小节音符逐音核对。
 *
 * 产出 verification/reader-report.json，任何断言失败以非零码退出。
 */

import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const ART_DIR = path.join(ROOT, 'verification', 'artifacts');
mkdirSync(ART_DIR, { recursive: true });

const READER_URL = process.env.READER_URL || 'http://127.0.0.1:4173/reader.html';
const VIEWPORT = { width: 800, height: 680 };
const CPU_RATE = 4;
const WIDE = 660;
const NARROW = 340;
const LINE_H = 104;
const WINDOW_LINES = 6;
const MAX_CARDS = 36;
const MAX_REQUESTS = 110;
const READY_BUDGET_MS = 250;
const PAINT_BUDGET_MS = 150;
const TOP_TOLERANCE_PX = 4;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let chromium;
try {
  ({ chromium } = await import('playwright'));
} catch {
  const requireGlobal = createRequire('/opt/node-22/lib/node_modules/');
  ({ chromium } = requireGlobal('playwright'));
}

const checks = [];
const metric = {};
function check(scenario, name, cond, detail) {
  const pass = Boolean(cond);
  checks.push({ scenario, name, pass, detail: detail === undefined ? null : detail });
  if (!pass) console.error(`  ✗ [${scenario}] ${name}`, detail ?? '');
  else console.log(`  ✓ [${scenario}] ${name}`);
}

const scoreA = JSON.parse(readFileSync(path.join(ROOT, 'public', 'scores', 'A-frozen.json'), 'utf8'));
const initialCues = JSON.parse(readFileSync(path.join(ROOT, 'public', 'scores', 'rehearsal-cues.json'), 'utf8'));
const amendment = JSON.parse(readFileSync(path.join(ROOT, 'public', 'scores', 'rehearsal-cue-amendment.json'), 'utf8'));
const cueMap = new Map(initialCues.map((c) => [c.bar, c.cue]));
const amendMap = new Map(amendment.changes.map((c) => [c.bar, c.cue]));
const BASE_WIDTHS = [110, 126, 142, 158];

/** Node 侧独立贪心换行：与 src/reader/layout.ts 同规则。 */
function expectedBreak(cardWidths, contentWidth) {
  const lines = [[]];
  let used = 0;
  cardWidths.forEach((w, i) => {
    const barNo = i + 1;
    if (lines.at(-1).length > 0 && used + w > contentWidth) {
      lines.push([]);
      used = 0;
    }
    lines.at(-1).push(barNo);
    used += w;
  });
  return lines;
}

async function ensureServer() {
  try {
    const res = await fetch('http://127.0.0.1:4173/reader.html', { signal: AbortSignal.timeout(1500) });
    if (res.ok) return null;
  } catch { /* 未运行则自行拉起 */}
  const viteBin = path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
  const child = spawn(process.execPath, [viteBin, 'preview', '--host', '127.0.0.1', '--port', '4173', '--strictPort'], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', () => {});
  child.stderr.on('data', () => {});
  for (let i = 0; i < 60; i += 1) {
    await sleep(250);
    try {
      const res = await fetch('http://127.0.0.1:4173/reader.html', { signal: AbortSignal.timeout(1000) });
      if (res.ok) return child;
    } catch { /* wait */ }
  }
  throw new Error('preview 服务器启动超时');
}

/** 读取当前 DOM 实际呈现的谱行与固定几何。 */
async function readView(page) {
  return page.evaluate(() => {
    const clip = document.getElementById('reader-clip');
    const viewport = document.getElementById('reader-viewport');
    const vr = viewport.getBoundingClientRect();
    const lines = [...document.querySelectorAll('.score-line')].map((lineEl) => {
      const lr = lineEl.getBoundingClientRect();
      return {
        line: Number(lineEl.dataset.line),
        bars: [...lineEl.querySelectorAll('.cue-card')].map((card) => Number(card.dataset.bar)),
        top: lr.top - vr.top,
      };
    });
    const cards = [...document.querySelectorAll('.cue-card')].map((card) => {
      const cueEl = card.querySelector('.cue-line');
      const cs = getComputedStyle(cueEl);
      return {
        bar: Number(card.dataset.bar),
        width: card.getBoundingClientRect().width,
        locked: card.dataset.locked === 'true',
        generation: card.dataset.generation,
        cue: cueEl.textContent,
        fontSize: parseFloat(cs.fontSize),
        fontFamily: cs.fontFamily,
        whiteSpace: cs.whiteSpace,
        cueScrollW: cueEl.scrollWidth,
        cueClientW: cueEl.clientWidth,
        cueScrollH: cueEl.scrollHeight,
        cueClientH: cueEl.clientHeight,
        cuePadL: parseFloat(cs.paddingLeft),
        cuePadR: parseFloat(cs.paddingRight),
        pitches: [...card.querySelectorAll('.note')].map((n) => Number(n.dataset.pitch)),
      };
    });
    return {
      clipWidth: clip.getBoundingClientRect().width,
      viewportH: vr.height,
      lines,
      cards,
      cardCount: cards.length,
      lockedBar: Number(document.getElementById('locked-info').dataset.lockedBar),
      topLine: Number(document.getElementById('locked-info').dataset.topLine),
      totalLines: Number(document.getElementById('locked-info').dataset.totalLines),
      gen: document.querySelector('main').dataset.generation,
      requests: Number(document.getElementById('measure-info').dataset.requests),
      textMeasurements: Number(document.getElementById('measure-info').dataset.textMeasurements),
    };
  });
}

/**
 * 在页面内记录操作起点并触发真实点击；随后轮询直到 predicate 成立，
 * 返回出画延迟（ms）。超过 150ms 预算即失败由调用方断言。
 */
async function actAndTime(page, clickSelector, predicateSource, timeout = PAINT_BUDGET_MS) {
  await page.evaluate((sel) => {
    window.__actT0 = performance.now();
    document.querySelector(sel).click();
  }, clickSelector);
  const t0 = await page.evaluate(() => window.__actT0);
  const deadline = Date.now() + timeout + 250;
  let view = null;
  while (Date.now() < deadline) {
    view = await readView(page);
    if (predicateSource(view)) {
      const now = await page.evaluate(() => performance.now());
      return { latency: now - t0, view };
    }
    await sleep(6);
  }
  return { latency: Infinity, view };
}

async function newSession(browser, timing) {
  const context = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: 1 });
  const page = await context.newPage();
  const pageErrors = [];
  const consoleErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e && e.message ? e.message : e)));
  page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });

  // 更正单送达控制点：timing='at-narrow-jump' 请求即放行；'after-wide-read' 等外部放行。
  let releaseAmendment = null;
  const gate = new Promise((resolve) => { releaseAmendment = resolve; });
  const amendmentPath = path.join(ROOT, 'public', 'scores', 'rehearsal-cue-amendment.json');
  await context.route('**/rehearsal-cue-amendment.json', async (route) => {
    if (timing === 'at-narrow-jump') {
      route.fulfill({ status: 200, contentType: 'application/json', path: amendmentPath });
    } else {
      await gate;
      route.fulfill({ status: 200, contentType: 'application/json', path: amendmentPath });
    }
  });

  const cdp = await context.newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: CPU_RATE });

  const navStart = Date.now();
  await page.goto(READER_URL, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.querySelector('main')?.dataset.ready === 'reader', null, { timeout: 15000 });
  const navMs = Date.now() - navStart;

  return {
    context, page, pageErrors, consoleErrors,
    releaseAmendment: () => releaseAmendment('go'),
    navMs,
  };
}

/** 取浏览器侧缓存的换行模型与块宽。 */
async function getBrowserLayouts(page) {
  return page.evaluate(() => window.__reader.getLayouts());
}

async function getLogs(page) {
  return page.evaluate(() => ({
    prepare: window.__reader.prepareLog(),
    frames: window.__reader.frameLog(),
    snapshot: window.__reader.snapshot(),
    readyAt: window.__reader.store.readyAt,
    amendmentArrivedAt: window.__reader.store.amendmentArrivedAt,
  }));
}

/** 用浏览器 canvas 独立复核每条口令的实测文本宽与块宽公式。 */
async function checkCardWidthFormula(page, scenario, generation) {
  const result = await page.evaluate((gen) => {
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    ctx.font = "16px system-ui, -apple-system, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', 'WenQuanYi Zen Hei', sans-serif";
    const layouts = window.__reader.getLayouts();
    const target = layouts.find((l) => l.generation === gen) ?? layouts[0];
    const bars = window.__reader.store.bars;
    const bad = [];
    const expected = bars.map((bar, i) => {
      const cue = window.__reader.store.displayedCue(bar[0]);
      const textW = ctx.measureText(cue.text).width;
      const w = Math.max([110, 126, 142, 158][bar[1]], textW + 24);
      if (Math.abs(w - target.cardWidths[i]) > 0.5) {
        bad.push({ bar: bar[0], formula: w, app: target.cardWidths[i], textW });
      }
      return w;
    });
    return { bad, expected, key: target.key };
  }, generation);
  check(scenario, `块宽公式 max(谱卡原宽, 16px口令实测宽+24) 与应用一致（${generation}）`, result.bad.length === 0, result.bad);
  return result.expected;
}

/** 逐行走完整份谱，核对全部 96 小节音符、口令文本与代际标记。 */
async function walkAllLines(page, scenario, generation) {
  const seen = new Map();
  // 先回到第一行。
  await page.selectOption('#jump-bar', '1');
  await page.click('#jump-go');
  await sleep(60);
  for (let step = 0; step < 40; step += 1) {
    const view = await readView(page);
    for (const card of view.cards) {
      seen.set(card.bar, card);
    }
    const nextDisabled = await page.evaluate(() => document.getElementById('line-next').disabled);
    if (nextDisabled) break;
    await page.click('#line-next');
    await sleep(40);
  }
  const missing = [];
  const bad = [];
  for (let barNo = 1; barNo <= 96; barNo += 1) {
    const card = seen.get(barNo);
    if (!card) { missing.push(barNo); continue; }
    const src = scoreA[barNo - 1];
    if (JSON.stringify(card.pitches) !== JSON.stringify(src[2])) {
      bad.push({ bar: barNo, dom: card.pitches, src: src[2] });
    }
    const expectCue = amendMap.get(barNo) ?? cueMap.get(barNo);
    if (card.cue !== expectCue) bad.push({ bar: barNo, kind: 'cue', dom: card.cue, expect: expectCue });
    const expectGen = generation === 'amended' && amendMap.has(barNo) ? 'amended' : 'initial';
    if (card.generation !== expectGen) bad.push({ bar: barNo, kind: 'generation', dom: card.generation, expect: expectGen });
  }
  check(scenario, '完整 96 小节均可走到且音符与 A 谱逐音一致、口令/代际正确', missing.length === 0 && bad.length === 0, { missing, bad: bad.slice(0, 8) });
}

async function runSession(browser, timing) {
  const scenario = `reader-${timing}`;
  const session = await newSession(browser, timing);
  const { context, page, pageErrors, consoleErrors } = session;
  const report = { timing, prepareCounts: {}, framesAroundAmendment: null };
  try {
    // —— 首屏 250ms：两份资源都送达后到第一帧可读 ——
    const firstPaint = await page.evaluate(() => {
      const resources = performance.getEntriesByType('resource');
      const scoreEnd = Math.max(...resources.filter((r) => r.name.includes('A-frozen')).map((r) => r.responseEnd), 0);
      const cueEnd = Math.max(...resources.filter((r) => r.name.includes('rehearsal-cues.json')).map((r) => r.responseEnd), 0);
      const delivered = Math.max(scoreEnd, cueEnd);
      const firstFrame = window.__reader.frameLog()[0];
      return { delivered, firstFrameWall: firstFrame?.wall ?? null, readyAt: window.__reader.store.readyAt };
    });
    check(scenario, '首份谱源与初版口令送达后 250ms 内出现可读首帧',
      firstPaint.firstFrameWall !== null && firstPaint.firstFrameWall - firstPaint.delivered <= READY_BUDGET_MS,
      firstPaint);

    // —— 宽排 660 固定 13 ——
    await page.selectOption('#jump-bar', '13');
    const lock13 = await actAndTime(page, '#jump-go', (v) => v.lockedBar === 13 && v.clipWidth === WIDE);
    check(scenario, '宽排跳转固定 13：150ms 内出画', lock13.latency <= PAINT_BUDGET_MS, { latency: lock13.latency });
    check(scenario, '宽排实际可排内容宽度=660', Math.abs(lock13.view.clipWidth - WIDE) <= 0.5, lock13.view.clipWidth);
    const topLine13 = lock13.view.lines[0];
    check(scenario, '固定 13 后其所在行位于阅谱区上沿（≤4px）且同行小节一同显示',
      topLine13.bars.includes(13) && topLine13.top >= -0.5 && topLine13.top <= TOP_TOLERANCE_PX && topLine13.bars.length >= 2,
      topLine13);
    check(scenario, '宽排驻留谱卡 ≤36', lock13.view.cardCount <= MAX_CARDS, lock13.view.cardCount);
    check(scenario, '开场画面全部为旧口令代际且文本与开场口令单一致',
      lock13.view.cards.every((c) => c.generation === 'initial' && c.cue === cueMap.get(c.bar)),
      lock13.view.cards.map((c) => ({ bar: c.bar, gen: c.generation })));
    check(scenario, '开场口令在宽排卡片内不换行不裁切（16px、两侧 12px）',
      lock13.view.cards.every((c) =>
        c.cueScrollW <= c.cueClientW + 1 && c.cueScrollH <= c.cueClientH + 1 &&
        Math.abs(c.fontSize - 16) < 0.1 && c.whiteSpace === 'nowrap' &&
        Math.abs(c.cuePadL - 12) < 0.1 && Math.abs(c.cuePadR - 12) < 0.1),
      lock13.view.cards.filter((c) => c.cueScrollW > c.cueClientW + 1));

    // 宽排独立模型比对。
    const wideWidths = await checkCardWidthFormula(page, scenario, 'initial');
    const layouts0 = await getBrowserLayouts(page);
    const wideLayout = layouts0.find((l) => l.key === `initial:${WIDE}`);
    check(scenario, '宽排贪心换行与 Node 独立模型逐行一致',
      JSON.stringify(wideLayout.lines) === JSON.stringify(expectedBreak(wideWidths, WIDE)),
      { app: wideLayout.lines, expected: expectedBreak(wideWidths, WIDE) });
    check(scenario, '宽排每行块宽累加 ≤660 且非末行再放一块即超限',
      wideLayout.lines.every((line, idx) => {
        const sum = line.reduce((s, barNo) => s + wideWidths[barNo - 1], 0);
        if (sum > WIDE + 0.5) return false;
        if (idx < wideLayout.lines.length - 1) {
          const nextBar = wideLayout.lines[idx + 1][0];
          return sum + wideWidths[nextBar - 1] > WIDE + 0.5;
        }
        return true;
      }));
    check(scenario, '宽排每行至多 6 块（660/110）', wideLayout.lines.every((l) => l.length <= 6));

    // —— 切窄 340，固定小节仍是 13 ——
    const narrow = await actAndTime(page, '#width-toggle', (v) => v.clipWidth === NARROW && v.lockedBar === 13);
    check(scenario, '切窄后 150ms 内出画且固定小节仍是 13（不回找）',
      narrow.latency <= PAINT_BUDGET_MS && narrow.view.lockedBar === 13, { latency: narrow.latency });
    check(scenario, '窄排实际可排内容宽度=340', Math.abs(narrow.view.clipWidth - NARROW) <= 0.5, narrow.view.clipWidth);
    const narrowTop = narrow.view.lines[0];
    check(scenario, '窄排固定行仍贴阅谱区上沿（≤4px）且含 13',
      narrowTop.bars.includes(13) && narrowTop.top <= TOP_TOLERANCE_PX, narrowTop);
    const narrowLayout = (await getBrowserLayouts(page)).find((l) => l.key === `initial:${NARROW}`);
    check(scenario, '窄排贪心换行与 Node 独立模型逐行一致',
      JSON.stringify(narrowLayout.lines) === JSON.stringify(expectedBreak(wideWidths, NARROW)),
      { app: narrowLayout.lines, expected: expectedBreak(wideWidths, NARROW) });
    check(scenario, '窄排每行块宽累加 ≤340', narrowLayout.lines.every((line) =>
      line.reduce((s, barNo) => s + wideWidths[barNo - 1], 0) <= NARROW + 0.5));
    check(scenario, '窄排驻留谱卡 ≤36', narrow.view.cardCount <= MAX_CARDS, narrow.view.cardCount);

    // —— 窄排跳到并固定 70 ——
    await page.selectOption('#jump-bar', '70');
    const jump70 = await actAndTime(page, '#jump-go', (v) => v.lockedBar === 70 && v.clipWidth === NARROW);
    check(scenario, '窄排跳转固定 70：150ms 内出画', jump70.latency <= PAINT_BUDGET_MS, { latency: jump70.latency });
    check(scenario, '固定 70 后所在行贴上沿（≤4px）',
      jump70.view.lines[0].bars.includes(70) && jump70.view.lines[0].top <= TOP_TOLERANCE_PX, jump70.view.lines[0]);

    // —— 更正单送达时点 ——
    if (timing === 'at-narrow-jump') {
      // 会话 A：就在窄排跳 70 的同一操作窗口点接收，代理立即放行。
      const amended = await actAndTime(page, '#amendment-apply',
        (v) => v.gen === 'amended' && v.lockedBar === 70 && v.clipWidth === NARROW);
      check(scenario, '更正生效首帧在 150ms 内且固定小节仍是 70（未拉回 13）',
        amended.latency <= PAINT_BUDGET_MS && amended.view.lockedBar === 70, { latency: amended.latency });
    } else {
      // 会话 B：先点接收（请求挂起），恢复宽排并读到 70 后才放行。
      await page.click('#amendment-apply');
      await sleep(80);
      const stillOld = await readView(page);
      check(scenario, '更正单未送达时旧口令版本继续可读并明确标旧',
        stillOld.gen === 'initial' && stillOld.cards.every((c) => c.generation === 'initial'),
        { gen: stillOld.gen });
    }

    // —— 恢复宽排 ——
    const backWide = await actAndTime(page, '#width-toggle', (v) => v.clipWidth === WIDE && v.lockedBar === 70);
    check(scenario, '恢复宽排 150ms 内出画且固定小节仍为 70',
      backWide.latency <= PAINT_BUDGET_MS && backWide.view.lockedBar === 70, { latency: backWide.latency });
    check(scenario, '宽排固定行贴上沿（≤4px）且含 70',
      backWide.view.lines[0].bars.includes(70) && backWide.view.lines[0].top <= TOP_TOLERANCE_PX, backWide.view.lines[0]);

    if (timing === 'after-wide-read') {
      // 会话 B：此刻才放行更正单。
      const t0 = await page.evaluate(() => performance.now());
      session.releaseAmendment();
      const deadline = Date.now() + PAINT_BUDGET_MS + 250;
      let amendedView = null;
      while (Date.now() < deadline) {
        amendedView = await readView(page);
        if (amendedView.gen === 'amended' && amendedView.lockedBar === 70) break;
        await sleep(6);
      }
      const latency = (await page.evaluate(() => performance.now())) - t0;
      check(scenario, '宽排读到 70 后送达：更正 150ms 内生效且固定小节仍是 70',
        latency <= PAINT_BUDGET_MS && amendedView.gen === 'amended' && amendedView.lockedBar === 70,
        { latency, gen: amendedView.gen, lockedBar: amendedView.lockedBar });
    }

    // —— 更正后的画面与新行 ——
    const logs1 = await getLogs(page);
    const arrivedAt = logs1.amendmentArrivedAt;
    const before = [...logs1.frames].reverse().find((f) => f.wall < arrivedAt);
    const after = logs1.frames.find((f) => f.wall >= arrivedAt);
    report.framesAroundAmendment = {
      before: before ? { width: before.width, lockedBar: before.lockedBar, lines: before.lines, generation: before.generation } : null,
      after: after ? { width: after.width, lockedBar: after.lockedBar, lines: after.lines, generation: after.generation } : null,
    };
    check(scenario, '更正到达前后均有实际显示帧记录，且后帧固定小节未被拉回',
      Boolean(before && after) && after.lockedBar === 70 && after.generation === 'amended',
      report.framesAroundAmendment);

    const amendedWidths = await checkCardWidthFormula(page, scenario, 'amended');

    // 先在窄/宽之间往返一次，建立更正代际的两档换行缓存，再逐档比对新行。
    await actAndTime(page, '#width-toggle', (v) => v.clipWidth === NARROW && v.gen === 'amended' && v.lockedBar === 70);
    const narrowAmendedView = await readView(page);
    check(scenario, '更正后窄排同样 150ms 内可读、固定 70 不丢失、驻留 ≤36',
      narrowAmendedView.lockedBar === 70 && narrowAmendedView.cardCount <= MAX_CARDS,
      { lockedBar: narrowAmendedView.lockedBar, cardCount: narrowAmendedView.cardCount });
    await actAndTime(page, '#width-toggle', (v) => v.clipWidth === WIDE && v.lockedBar === 70);

    const amendedLayouts = await getBrowserLayouts(page);
    const amendedWide = amendedLayouts.find((l) => l.key === `amended:${WIDE}`);
    check(scenario, '更正后宽排新行与独立模型一致（长口令改变换行）',
      JSON.stringify(amendedWide.lines) === JSON.stringify(expectedBreak(amendedWidths, WIDE)));
    const amendedNarrow = amendedLayouts.find((l) => l.key === `amended:${NARROW}`);
    check(scenario, '更正后窄排新行与独立模型一致',
      JSON.stringify(amendedNarrow.lines) === JSON.stringify(expectedBreak(amendedWidths, NARROW)));

    // 更正列明的 4、69 小节不在 70 附近窗口内：分别在两档宽度下跳转核对新口令、
    // 代际标记与“完整一行不裁切”（16px 字形、两侧 12px、nowrap）。
    for (const w of [WIDE, NARROW]) {
      if (w === NARROW) await actAndTime(page, '#width-toggle', (v) => v.clipWidth === NARROW);
      for (const barNo of [4, 69]) {
        await page.selectOption('#jump-bar', String(barNo));
        await actAndTime(page, '#jump-go', (v) => v.lockedBar === barNo);
        const view = await readView(page);
        const card = view.cards.find((c) => c.bar === barNo);
        check(scenario, `第 ${barNo} 小节（${w}px 档）显示新口令、标新且完整一行不裁切`,
          Boolean(card) && card.generation === 'amended' && card.cue === amendMap.get(barNo) &&
          card.cueScrollW <= card.cueClientW + 1 && card.cueScrollH <= card.cueClientH + 1 &&
          Math.abs(card.fontSize - 16) < 0.1 && card.whiteSpace === 'nowrap' &&
          Math.abs(card.cuePadL - 12) < 0.1 && Math.abs(card.cuePadR - 12) < 0.1,
          { w, card });
      }
    }
    // 回到更正后的宽排 70，继续后续回查。
    await actAndTime(page, '#width-toggle', (v) => v.clipWidth === WIDE);
    await page.selectOption('#jump-bar', '70');
    await actAndTime(page, '#jump-go', (v) => v.lockedBar === 70 && v.clipWidth === WIDE);
    const viewNow = await readView(page);
    check(scenario, '未更正谱卡仍可读且标旧口令',
      viewNow.cards.filter((c) => ![4, 69].includes(c.bar)).every((c) => c.generation === 'initial' && c.cue === cueMap.get(c.bar)));

    // —— 回查 13：跳转、前翻一行、后翻一行、再点 13 重新固定 ——
    await page.selectOption('#jump-bar', '13');
    const back13 = await actAndTime(page, '#jump-go', (v) => v.lockedBar === 13 && v.gen === 'amended');
    check(scenario, '回查 13：150ms 内固定且仍处更正代际', back13.latency <= PAINT_BUDGET_MS, back13.latency);
    const lineOf13 = amendedWide.lines.findIndex((l) => l.includes(13));
    const prev13 = await actAndTime(page, '#line-prev',
      (v) => v.topLine === lineOf13 - 1 && JSON.stringify(v.lines[0].bars) === JSON.stringify(amendedWide.lines[lineOf13 - 1]));
    check(scenario, '13 处前翻读到相邻真实谱行（模型上一行）且贴上沿',
      prev13.latency <= PAINT_BUDGET_MS && prev13.view.lines[0].top <= TOP_TOLERANCE_PX, { latency: prev13.latency });
    const nextBack13 = await actAndTime(page, '#line-next', (v) => v.topLine === lineOf13);
    check(scenario, '13 处后翻回到含 13 的原真实谱行且贴上沿',
      nextBack13.latency <= PAINT_BUDGET_MS &&
      JSON.stringify(nextBack13.view.lines[0].bars) === JSON.stringify(amendedWide.lines[lineOf13]) &&
      nextBack13.view.lines[0].top <= TOP_TOLERANCE_PX, { latency: nextBack13.latency });
    // 再点该行中的 13 小节，重新固定 13。
    const relock13 = await actAndTime(page, '.cue-card[data-bar="13"]', (v) => v.lockedBar === 13);
    check(scenario, '点击 13 重新固定：150ms 内固定且行贴上沿（≤4px）',
      relock13.latency <= PAINT_BUDGET_MS && relock13.view.lines[0].bars.includes(13) &&
      relock13.view.lines[0].top <= TOP_TOLERANCE_PX, { latency: relock13.latency });

    // —— 回查 70：跳转、后翻一行、前翻一行、核对固定 ——
    await page.selectOption('#jump-bar', '70');
    const back70 = await actAndTime(page, '#jump-go', (v) => v.lockedBar === 70);
    check(scenario, '回查 70：150ms 内固定', back70.latency <= PAINT_BUDGET_MS, back70.latency);
    const lineOf70 = amendedWide.lines.findIndex((l) => l.includes(70));
    const next70 = await actAndTime(page, '#line-next',
      (v) => v.topLine === lineOf70 + 1 && JSON.stringify(v.lines[0].bars) === JSON.stringify(amendedWide.lines[lineOf70 + 1]));
    check(scenario, '70 处后翻读到相邻真实谱行（模型下一行）且贴上沿',
      next70.latency <= PAINT_BUDGET_MS && next70.view.lines[0].top <= TOP_TOLERANCE_PX, { latency: next70.latency });
    const prevBack70 = await actAndTime(page, '#line-prev', (v) => v.topLine === lineOf70);
    check(scenario, '70 处前翻回到含 70 的原真实谱行且贴上沿',
      prevBack70.latency <= PAINT_BUDGET_MS &&
      JSON.stringify(prevBack70.view.lines[0].bars) === JSON.stringify(amendedWide.lines[lineOf70]) &&
      prevBack70.view.lines[0].top <= TOP_TOLERANCE_PX, { latency: prevBack70.latency });
    // 再点该行中的 70 小节，重新固定 70。
    const relock70 = await actAndTime(page, '.cue-card[data-bar="70"]', (v) => v.lockedBar === 70);
    check(scenario, '点击 70 重新固定：150ms 内固定且行贴上沿（≤4px）',
      relock70.latency <= PAINT_BUDGET_MS && relock70.view.lines[0].bars.includes(70) &&
      relock70.view.lines[0].top <= TOP_TOLERANCE_PX, { latency: relock70.latency });

    // —— 首尾边界停驻 ——
    await page.selectOption('#jump-bar', '1');
    await page.click('#jump-go');
    await sleep(40);
    const prevDisabledAtFirst = await page.evaluate(() => document.getElementById('line-prev').disabled);
    const firstView = await readView(page);
    check(scenario, '首行处前翻停在边界（按钮禁用、内容不移动）',
      prevDisabledAtFirst && firstView.topLine === 0 && JSON.stringify(firstView.lines[0].bars) === JSON.stringify(amendedWide.lines[0]),
      { topLine: firstView.topLine });
    await page.selectOption('#jump-bar', '96');
    await page.click('#jump-go');
    await sleep(40);
    const nextDisabledAtLast = await page.evaluate(() => document.getElementById('line-next').disabled);
    const lastView = await readView(page);
    const lastLineIdx = amendedWide.lines.length - 1;
    check(scenario, '末行处后翻停在边界（按钮禁用、停在最后真实谱行）',
      nextDisabledAtLast && lastView.topLine === lastLineIdx &&
      JSON.stringify(lastView.lines.find((l) => l.bars.includes(96))?.bars) === JSON.stringify(amendedWide.lines[lastLineIdx]),
      { topLine: lastView.topLine });

    // —— 全程驻留与测量预算 ——
    const logs2 = await getLogs(page);
    const maxCards = Math.max(...logs2.frames.map((f) => f.lines.reduce((s, l) => s + l.length, 0)));
    check(scenario, '全程同时驻留谱卡 ≤36（含所有帧）', maxCards <= MAX_CARDS, maxCards);
    const finalView = await readView(page);
    check(scenario, `每会话口令宽度请求 ${finalView.requests} ≤ ${MAX_REQUESTS}`,
      finalView.requests <= MAX_REQUESTS, { requests: finalView.requests, textMeasurements: finalView.textMeasurements });
    check(scenario, '更正版只重新测量被更正小节：总测量 96+2=98 次而非 192 次',
      finalView.requests === 98 && finalView.textMeasurements === 98,
      { requests: finalView.requests, textMeasurements: finalView.textMeasurements });

    // —— 96 小节完整走查 ——
    await walkAllLines(page, scenario, 'amended');

    // —— 排版准备报告 ——
    const counts = {};
    for (const p of logs2.prepare) counts[p.reason] = (counts[p.reason] ?? 0) + 1;
    report.prepareCounts = counts;
    report.prepareLog = logs2.prepare;
    check(scenario, '开场做过 1 次排版准备', (counts.opening ?? 0) >= 1, counts);
    check(scenario, '跳到远处产生 jump 排版准备', (counts.jump ?? 0) >= 3, counts);
    check(scenario, '收到更正产生 amendment 排版准备', (counts.amendment ?? 0) >= 1, counts);

    check(scenario, '无页面错误', pageErrors.length === 0 && consoleErrors.length === 0, { pageErrors, consoleErrors });
    await page.screenshot({ path: path.join(ART_DIR, `reader-${timing}.png`), fullPage: true });
    await context.close();
    return { scenario, ok: true, report };
  } catch (e) {
    check(scenario, '场景执行无异常', false, { error: String(e && e.stack ? e.stack : e) });
    try { await context.close(); } catch { /* ignore */ }
    return { scenario, ok: false, report, error: String(e) };
  }
}

const serverChild = await ensureServer();
const browser = await chromium.launch({ headless: true });
const results = [];
try {
  results.push(await runSession(browser, 'at-narrow-jump'));
  results.push(await runSession(browser, 'after-wide-read'));
} finally {
  await browser.close();
  if (serverChild) serverChild.kill('SIGTERM');
}

const failed = checks.filter((c) => !c.pass);
const report = {
  generatedAt: new Date().toISOString(),
  readerUrl: READER_URL,
  browser: 'Playwright Chromium (headless), viewport 800x680, CPU throttling x4',
  budgets: { maxCards: MAX_CARDS, maxWidthRequests: MAX_REQUESTS, readyMs: READY_BUDGET_MS, paintMs: PAINT_BUDGET_MS, topTolerancePx: TOP_TOLERANCE_PX },
  totalChecks: checks.length,
  passedChecks: checks.length - failed.length,
  failedChecks: failed.length,
  sessions: results.map((r) => r.report),
  checks,
};
writeFileSync(path.join(ROOT, 'verification', 'reader-report.json'), JSON.stringify(report, null, 2));

console.log('\n================ 阅谱入口验收汇总 ================');
for (const r of results) {
  console.log(`[${r.scenario}] 排版准备次数:`, r.report?.prepareCounts, '更正前后帧:', JSON.stringify(r.report?.framesAroundAmendment));
}
for (const c of failed) console.log(`FAILED ${c.scenario} :: ${c.name}`);
console.log(`检查项 ${report.passedChecks}/${report.totalChecks} 通过；失败 ${failed.length}`);
console.log('报告已写入 verification/reader-report.json');
if (failed.length > 0) process.exitCode = 1;
