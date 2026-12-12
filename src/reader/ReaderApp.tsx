import {
  memo,
  useEffect,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
} from 'react';
import {
  breakLines,
  computeCardWidths,
  CueWidthMeasurer,
  LINE_H,
  NARROW_WIDTH,
  WIDE_WIDTH,
  WINDOW_LINES,
  type LineLayout,
  type ScoreBar,
} from './layout';
import { readerStore, type CueGeneration, type PrepareEntry } from './store';

/** store 每次通知都触发一次 React 重渲染（通知可能发生在 layout effect 内，需同步出画）。 */
function useStoreVersion(): void {
  const [, force] = useReducer((x: number) => x + 1, 0);
  useEffect(() => readerStore.subscribe(() => force()), []);
}

interface CueCardProps {
  bar: ScoreBar;
  width: number;
  cueText: string;
  generation: CueGeneration;
  locked: boolean;
  onLock: (bar: number) => void;
}

/** 单个小节整块谱卡：原音符几何 + 16px 不换行口令；宽度由排版模块实测决定。 */
const CueCard = memo(function CueCard({
  bar,
  width,
  cueText,
  generation,
  locked,
  onLock,
}: CueCardProps) {
  const [barNo, , pitches] = bar;
  return (
    <article
      className="cue-card"
      data-bar={barNo}
      data-locked={locked ? 'true' : 'false'}
      data-generation={generation}
      style={{ width: `${width}px` }}
      onClick={() => onLock(barNo)}
    >
      <header className="cue-card-head">
        <b className="bar-no" aria-label={`第 ${barNo} 小节`}>
          {barNo}
        </b>
        <span className={`gen-tag gen-${generation}`}>
          {generation === 'amended' ? '新口令' : '旧口令'}
        </span>
      </header>
      <div className="staff" aria-label={`第 ${barNo} 小节音符`}>
        {pitches.map((pitch, index) => (
          <i
            className="note"
            data-pitch={pitch}
            data-note-index={index}
            key={index}
            style={{ left: 7 + 8 * index, top: 44 - 3 * pitch }}
          />
        ))}
      </div>
      <div className="cue-line" data-bar={barNo} title={cueText}>
        {cueText}
      </div>
    </article>
  );
});

type ActionReason = PrepareEntry['reason'];

export default function ReaderApp() {
  useStoreVersion();
  const [jumpValue, setJumpValue] = useState(13);

  const measurerRef = useRef<CueWidthMeasurer | null>(null);
  if (measurerRef.current === null) measurerRef.current = new CueWidthMeasurer();
  const measurer = measurerRef.current;

  /** 每个口令代际一套 96 个块宽。 */
  const widthsRef = useRef<Record<CueGeneration, number[] | null>>({
    initial: null,
    amended: null,
  });
  const layoutCacheRef = useRef<Map<string, LineLayout>>(new Map());
  /** 下一次固定位置变化（点击/跳转/翻行）的记账原因。 */
  const actionReasonRef = useRef<ActionReason>('jump');
  /** 上一次排版 effect 看到的结构性状态，用于在 effect 内识别真实变化原因。 */
  const prevStructuralRef = useRef<{ ready: boolean; generation: CueGeneration; width: number }>({
    ready: false,
    generation: 'initial',
    width: WIDE_WIDTH,
  });
  const lastFrameSignatureRef = useRef('');

  // 开场加载谱源与初版口令。
  useEffect(() => {
    void readerStore.load();
  }, []);

  // 验收钩子：暴露当前已缓存的换行结果、块宽与测量器计数（只读）。
  useEffect(() => {
    const api = (window as unknown as { __reader?: import('./store').ReaderApi }).__reader;
    if (!api) return;
    api.getLayouts = () =>
      Array.from(layoutCacheRef.current.entries()).map(([key, layout]) => {
        const gen = key.split(':')[0] as CueGeneration;
        return {
          key,
          generation: gen,
          width: layout.width,
          lines: layout.lines.map((line) => [...line]),
          cardWidths: (widthsRef.current[gen] ?? []).slice(),
        };
      });
  });

  const { ready, width, lockedBar, topLine, generation, amendmentStatus } = readerStore.state;

  /** 取（必要时实测）某代际的 96 个块宽；更正版只重新请求被更正的小节。 */
  function ensureWidths(gen: CueGeneration): number[] {
    const held = widthsRef.current[gen];
    if (held) return held;
    let next: number[];
    if (gen === 'initial' || widthsRef.current.initial === null) {
      next = computeCardWidths(readerStore.bars, (b) => readerStore.cueOf(b), measurer);
    } else {
      next = widthsRef.current.initial.slice();
      for (const bar of readerStore.amendedBars) {
        const idx = bar - 1;
        next[idx] = measurer.cardWidth(readerStore.bars[idx][1], readerStore.cueOf(bar));
      }
    }
    widthsRef.current[gen] = next;
    return next;
  }

  /**
   * 唯一的结构性排版 effect：就绪 / 换宽 / 换口令代际 / 固定小节变化都在这里收敛。
   * 每次操作至多记一次排版准备：新算换行按真实结构变化记原因（更正优先于换宽），
   * 仅固定行变化记动作原因。原因在 effect 内按前后状态判定，避免跨操作的粘滞标记。
   */
  useLayoutEffect(() => {
    if (!ready) return;
    const prev = prevStructuralRef.current;
    let reason: ActionReason | null = null;
    if (!prev.ready) reason = 'opening';
    else if (prev.generation !== generation) reason = 'amendment';
    else if (prev.width !== width) reason = 'width';
    prevStructuralRef.current = { ready, generation, width };

    ensureWidths(generation);
    const key = `${generation}:${width}`;
    let layout = layoutCacheRef.current.get(key);
    let structural = false;
    if (!layout) {
      const widths = widthsRef.current[generation]!;
      layout = breakLines(readerStore.bars, widths, width);
      layoutCacheRef.current.set(key, layout);
      structural = true;
      readerStore.recordPrepare(reason ?? actionReasonRef.current, width, readerStore.topLine, readerStore.lockedBar);
    }
    const targetLine = layout.barToLine.get(readerStore.lockedBar) ?? 0;
    if (readerStore.topLine !== targetLine) {
      if (!structural) {
        readerStore.recordPrepare(actionReasonRef.current, width, targetLine, readerStore.lockedBar);
      }
      readerStore.setPosition(targetLine, readerStore.lockedBar);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, generation, width, lockedBar]);

  /**
   * 每次提交按 store 最新值记录“实际显示帧”（直接读 store，避免同一提交内
   *  effect 顺序产生的旧值帧）；连续相同的帧去重。
   */
  useLayoutEffect(() => {
    if (!ready) return;
    const layout = layoutCacheRef.current.get(`${readerStore.state.generation}:${readerStore.state.width}`);
    if (!layout) return;
    const clampedTop = Math.max(0, Math.min(layout.lines.length - 1, readerStore.state.topLine));
    const lines = layout.lines.slice(clampedTop, clampedTop + WINDOW_LINES);
    if (lines.length === 0) return;
    const cardCount = lines.reduce((sum, line) => sum + line.length, 0);
    const signature = JSON.stringify({
      w: readerStore.state.width,
      g: readerStore.state.generation,
      top: clampedTop,
      lock: readerStore.state.lockedBar,
      lines,
    });
    if (signature === lastFrameSignatureRef.current) return;
    lastFrameSignatureRef.current = signature;
    readerStore.recordFrame(lines, cardCount);
  });

  /**
   * 点击 / 跳转：当前换行结果已缓存，可在事件处理中同步算出目标行，一次提交
   * 同时给出新行与固定小节（省掉“先改固定小节、effect 再改行号”的第二次提交）。
   */
  function goToBar(bar: number, reason: ActionReason): void {
    actionReasonRef.current = reason;
    const layout = layoutCacheRef.current.get(`${generation}:${width}`);
    const line = layout?.barToLine.get(bar) ?? readerStore.topLine;
    if (line === readerStore.topLine && bar === readerStore.lockedBar) return;
    readerStore.recordPrepare(reason, width, line, bar);
    readerStore.setPosition(line, bar);
  }

  function pageLine(delta: -1 | 1): void {
    const layout = layoutCacheRef.current.get(`${generation}:${width}`);
    if (!layout) return;
    const next = Math.max(0, Math.min(layout.lines.length - 1, topLine + delta));
    if (next === topLine) return; // 到首尾时停在边界
    actionReasonRef.current = 'paging';
    const firstBar = layout.lines[next][0];
    // 直接定位到相邻真实谱行并固定其首块：单次提交出画。
    readerStore.recordPrepare('paging', width, next, firstBar);
    readerStore.setPosition(next, firstBar);
  }

  function toggleWidth(): void {
    readerStore.setWidth(width === WIDE_WIDTH ? NARROW_WIDTH : WIDE_WIDTH);
  }

  async function applyAmendment(): Promise<void> {
    try {
      await readerStore.fetchAmendment();
    } catch {
      readerStore.markAmendmentError();
    }
  }

  const currentLayout = ready ? layoutCacheRef.current.get(`${generation}:${width}`) ?? null : null;
  const windowLines = currentLayout
    ? currentLayout.lines.slice(topLine, topLine + WINDOW_LINES)
    : [];
  const atFirst = topLine <= 0;
  const atLast = currentLayout ? topLine >= currentLayout.lines.length - 1 : false;
  const totalLines = currentLayout?.lines.length ?? 0;
  const currentWidths = widthsRef.current[generation];
  // 排版准备统计（开场 / 跳转 / 换宽 / 更正 / 翻行各多少次），随每次提交实时刷新。
  const prepareCounts = readerStore.prepareLog.reduce<Record<string, number>>((acc, p) => {
    acc[p.reason] = (acc[p.reason] ?? 0) + 1;
    return acc;
  }, {});
  const prepareSummary = `开场 ${prepareCounts.opening ?? 0} · 跳转 ${prepareCounts.jump ?? 0} · 换宽 ${prepareCounts.width ?? 0} · 更正 ${prepareCounts.amendment ?? 0} · 翻行 ${prepareCounts.paging ?? 0}`;
  const bannerText =
    generation === 'amended'
      ? `更正单已应用（${readerStore.amendmentRevision}）：列明小节使用新口令，其余沿用开场口令`
      : '当前使用的旧口令（开场版 96 条）：更正单送达前已排出的版本继续可读';

  return (
    <main data-ready={ready ? 'reader' : ''} data-width={width} data-generation={generation}>
      <h1>连续阅谱 · 带排练口令的 A 谱（96 小节）</h1>

      <nav aria-label="阅谱控制" className="reader-nav">
        <button id="width-toggle" type="button" data-width={width} onClick={toggleWidth} disabled={!ready}>
          {width === WIDE_WIDTH ? '切窄阅谱区（340）' : '恢复宽排（660）'}
        </button>
        <button id="line-prev" type="button" disabled={!ready || atFirst} onClick={() => pageLine(-1)}>
          上一行
        </button>
        <button id="line-next" type="button" disabled={!ready || atLast} onClick={() => pageLine(1)}>
          下一行
        </button>
        <label className="ctl">
          跳到小节
          <select
            id="jump-bar"
            value={jumpValue}
            onChange={(e) => setJumpValue(Number(e.target.value))}
            disabled={!ready}
            aria-label="选择要跳转并固定的小节号"
          >
            {Array.from({ length: 96 }, (_, i) => i + 1).map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
        </label>
        <button id="jump-go" type="button" disabled={!ready} onClick={() => goToBar(jumpValue, 'jump')}>
          跳转并固定
        </button>
        <button
          id="amendment-apply"
          type="button"
          disabled={!ready || amendmentStatus === 'applied'}
          onClick={applyAmendment}
        >
          接收口令更正单
        </button>
      </nav>

      <div className="reader-status">
        <output id="locked-info" data-locked-bar={lockedBar} data-top-line={topLine} data-total-lines={totalLines}>
          固定第 {lockedBar} 小节 · 第 {topLine + 1}/{totalLines || '?'} 行
        </output>
        <output id="amendment-status" data-status={amendmentStatus} data-generation={generation}>
          {amendmentStatus === 'applied'
            ? `更正已生效：${readerStore.amendedBars.join('、')} 小节使用新口令`
            : amendmentStatus === 'loading'
              ? '更正单送达中…'
              : amendmentStatus === 'error'
                ? '更正单获取失败，当前仍为旧口令'
                : '更正单未送达：当前使用旧口令'}
        </output>
        <output id="measure-info" data-requests={measurer.requests} data-text-measurements={measurer.textMeasurements}>
          口令宽度请求 {measurer.requests} 次 / 底层字形测量 {measurer.textMeasurements} 次
        </output>
        <output id="prepare-info" data-prepare-total={readerStore.prepareLog.length}>
          排版准备：{prepareSummary}
        </output>
      </div>

      <p id="cue-banner" data-generation={generation} aria-live="polite">
        {bannerText}
      </p>

      {readerStore.loadError && <p className="error">加载失败：{readerStore.loadError}</p>}

      <div id="reader-stage">
        <div id="reader-clip" style={{ width: `${width}px` }}>
          <div
            id="reader-viewport"
            style={{ height: `${WINDOW_LINES * LINE_H}px` }}
            aria-label="连续阅谱区：固定小节所在行始终位于上沿"
          >
            {windowLines.map((line, i) => (
              <div className="score-line" data-line={topLine + i} key={topLine + i} style={{ height: `${LINE_H}px` }}>
                {line.map((barNo) => {
                  const bar = readerStore.bars[barNo - 1];
                  const cue = readerStore.displayedCue(barNo);
                  return (
                    <CueCard
                      key={barNo}
                      bar={bar}
                      width={currentWidths ? currentWidths[barNo - 1] : 110}
                      cueText={cue.text}
                      generation={cue.generation}
                      locked={barNo === lockedBar}
                      onLock={(n) => goToBar(n, 'jump')}
                    />
                  );
                })}
              </div>
            ))}
          </div>
        </div>
        <aside id="hint-sheet" aria-label="演出提示单留位">
          <h2>演出提示单</h2>
          <p>阅谱区缩窄后为旁边的提示单留出位置；固定小节不会因开合侧栏丢失。</p>
          <ul>
            <li>点击任一小节：把该行固定到阅谱区上沿</li>
            <li>上一行 / 下一行：整行前后翻，首尾停在边界</li>
            <li>小节号跳转：可跳到远处并固定新的小节</li>
            <li>更正单到达后，列明小节立即换新口令与新行</li>
          </ul>
        </aside>
      </div>
    </main>
  );
}
