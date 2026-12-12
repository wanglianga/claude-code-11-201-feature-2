/**
 * ReaderStore —— 连续阅谱入口的框架无关状态源。
 *
 * 职责：
 * - 拉取 A 谱与开场 96 条口令，两者都到达后进入可读状态（首屏 250ms 判据的起点）；
 * - 维护当前生效口令（开场版 / 更正版）与每个谱卡实际显示的口令代际；
 * - 提供“接收更正”的可操作入口（fetch 可被测试代理在指定操作时点放行）；
 * - 记录排版准备次数（开场 / 跳转 / 更正是三类关注点）、实际显示帧与固定位置，
 *   供验收与报告核对。
 */

import {
  type Amendment,
  type CueEntry,
  type ScoreBar,
} from './layout';

export type CueGeneration = 'initial' | 'amended';

export interface DisplayedCue {
  text: string;
  generation: CueGeneration;
}

export interface PrepareEntry {
  seq: number;
  reason: 'opening' | 'jump' | 'width' | 'amendment' | 'paging';
  width: number;
  line: number;
  lockedBar: number;
  /** 本次重排涉及的口令代际。 */
  generation: CueGeneration;
  wall: number;
}

export interface FrameEntry {
  wall: number;
  width: number;
  lockedBar: number;
  /** 本帧实际显示的谱行（每行小节号序列）。 */
  lines: number[][];
  generation: CueGeneration;
}

export interface ReaderSnapshot {
  ready: boolean;
  width: number;
  lockedBar: number;
  topLine: number;
  amendmentStatus: 'idle' | 'loading' | 'applied' | 'error';
  generation: CueGeneration;
  cardCount: number;
}

const assetBase = import.meta.env.BASE_URL;

export class ReaderStore {
  bars: ScoreBar[] = [];
  /** 开场口令（按小节号 1..96 索引）。 */
  private initialCues = new Map<number, string>();
  /** 更正后的新口令（只含列明小节）。 */
  private amendedCues = new Map<number, string>();
  amendmentRevision = '';

  private generation: CueGeneration = 'initial';
  private amendmentStatus: ReaderSnapshot['amendmentStatus'] = 'idle';

  width = 660;
  lockedBar = 1;
  topLine = 0;
  /** 当前实际渲染的谱行（窗口），由视图在每次提交后回写。 */
  renderedLines: number[][] = [];
  /** 当前 DOM 中同时驻留的谱卡数。 */
  cardCount = 0;

  private listeners = new Set<() => void>();
  private prepareSeq = 0;
  prepareLog: PrepareEntry[] = [];
  /** 显示帧日志只保留最近 500 帧，长会话下内存有界（本验收场景实际不足百帧）。 */
  private static readonly MAX_FRAME_LOG = 500;
  frameLog: FrameEntry[] = [];
  /** 更正到达时刻（response 被应用的 performance.now()），未到达为 null。 */
  amendmentArrivedAt: number | null = null;
  /** 首份谱源与初版口令都送达、可开始阅谱的时刻。 */
  readyAt: number | null = null;
  loadError = '';

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  private notify(): void {
    this.listeners.forEach((fn) => fn());
  }

  /** 开场加载：A 谱与初版口令都到达后就绪。 */
  async load(): Promise<void> {
    try {
      const [scoreRes, cueRes] = await Promise.all([
        fetch(`${assetBase}scores/A-frozen.json`),
        fetch(`${assetBase}scores/rehearsal-cues.json`),
      ]);
      if (!scoreRes.ok) throw new Error(`A 谱源 HTTP ${scoreRes.status}`);
      if (!cueRes.ok) throw new Error(`开场口令 HTTP ${cueRes.status}`);
      const bars = (await scoreRes.json()) as ScoreBar[];
      const cues = (await cueRes.json()) as CueEntry[];
      if (bars.length !== 96) throw new Error(`A 谱应为 96 小节，实际 ${bars.length}`);
      this.bars = bars;
      for (const c of cues) this.initialCues.set(c.bar, c.cue);
      if (this.initialCues.size !== 96) throw new Error('开场口令不足 96 条');
      this.readyAt = performance.now();
      this.notify();
    } catch (err) {
      this.loadError = err instanceof Error ? err.message : '谱源或口令不可用';
      this.notify();
    }
  }

  get ready(): boolean {
    return this.bars.length === 96 && this.initialCues.size === 96;
  }

  /** 当前生效口令：更正应用后，列明小节用新值，其余沿用开场口令。 */
  cueOf(bar: number): string {
    if (this.generation === 'amended') {
      const amended = this.amendedCues.get(bar);
      if (amended !== undefined) return amended;
    }
    return this.initialCues.get(bar) ?? '';
  }

  /** 谱卡实际显示口令及代际（未更正的卡片在更正后仍标 initial）。 */
  displayedCue(bar: number): DisplayedCue {
    if (this.generation === 'amended' && this.amendedCues.has(bar)) {
      return { text: this.amendedCues.get(bar)!, generation: 'amended' };
    }
    return { text: this.initialCues.get(bar) ?? '', generation: 'initial' };
  }

  get amendedBars(): number[] {
    return [...this.amendedCues.keys()].sort((a, b) => a - b);
  }

  get state(): ReaderSnapshot {
    return {
      ready: this.ready,
      width: this.width,
      lockedBar: this.lockedBar,
      topLine: this.topLine,
      amendmentStatus: this.amendmentStatus,
      generation: this.generation,
      cardCount: this.cardCount,
    };
  }

  // ============ 排版准备日志 ============
  recordPrepare(
    reason: PrepareEntry['reason'],
    width: number,
    line: number,
    lockedBar: number,
  ): void {
    this.prepareLog.push({
      seq: ++this.prepareSeq,
      reason,
      width,
      line,
      lockedBar,
      generation: this.generation,
      wall: performance.now(),
    });
  }

  recordFrame(lines: number[][], cardCount: number): void {
    this.renderedLines = lines;
    this.cardCount = cardCount;
    this.frameLog.push({
      wall: performance.now(),
      width: this.width,
      lockedBar: this.lockedBar,
      lines: lines.map((l) => [...l]),
      generation: this.generation,
    });
    if (this.frameLog.length > ReaderStore.MAX_FRAME_LOG) {
      this.frameLog.splice(0, this.frameLog.length - ReaderStore.MAX_FRAME_LOG);
    }
  }

  // ============ 视图动作（由 React 层在测量/换行完成后调用）============
  setWidth(width: number): void {
    this.width = width;
    this.notify();
  }

  setPosition(topLine: number, lockedBar: number): void {
    this.topLine = topLine;
    this.lockedBar = lockedBar;
    this.notify();
  }

  /**
   * 拉取并应用更正单。返回 Promise 便于测试在“送达”时点精确控制；
   * 应用的第一幅画面由 React 层在本次状态变更后的首次提交给出。
   */
  async fetchAmendment(url?: string): Promise<Amendment> {
    this.amendmentStatus = 'loading';
    this.notify();
    const target = url ?? `${assetBase}scores/rehearsal-cue-amendment.json`;
    const res = await fetch(target);
    if (!res.ok) throw new Error(`更正单 HTTP ${res.status}`);
    const amendment = (await res.json()) as Amendment;
    this.applyAmendment(amendment);
    return amendment;
  }

  /** 直接应用一份更正单（也供测试代理在指定时点放行同一份数据时使用）。 */
  applyAmendment(amendment: Amendment): void {
    for (const change of amendment.changes) {
      this.amendedCues.set(change.bar, change.cue);
    }
    this.amendmentRevision = amendment.revision;
    this.generation = 'amended';
    this.amendmentStatus = 'applied';
    this.amendmentArrivedAt = performance.now();
    this.notify();
  }

  markAmendmentError(): void {
    this.amendmentStatus = 'error';
    this.notify();
  }
}

export const readerStore = new ReaderStore();

export interface ReaderLayoutDebug {
  key: string;
  generation: CueGeneration;
  width: number;
  lines: number[][];
  cardWidths: number[];
}

export interface ReaderApi {
  store: ReaderStore;
  snapshot: () => ReaderSnapshot;
  prepareLog: () => PrepareEntry[];
  frameLog: () => FrameEntry[];
  /** 验收钩子：读取已缓存的换行结果与块宽（由视图层注册）。 */
  getLayouts?: () => ReaderLayoutDebug[];
}

export function installReaderApi(): ReaderApi {
  const api: ReaderApi = {
    store: readerStore,
    snapshot: () => readerStore.state,
    prepareLog: () => readerStore.prepareLog.map((p) => ({ ...p })),
    frameLog: () => readerStore.frameLog.map((f) => ({ ...f, lines: f.lines.map((l) => [...l]) })),
  };
  (globalThis as unknown as { __reader?: ReaderApi }).__reader = api;
  return api;
}
