/**
 * 连续阅谱入口的纯排版模块。
 *
 * 排版规则（题面）：
 * - A 谱完整 96 小节，每小节整块排进一行（flex 行内不拆块），从第 1 小节起贪心放置，
 *   下一整块放不下才换行；块间不留额外间隙，行宽判定只累加块宽。
 * - 每块宽度 = max(该类谱卡原宽, 当条口令在 16 CSS 像素系统无衬线字形下不换行、
 *   完整可读所需宽度)。口令两侧各留 12 CSS 像素，故文本需求宽 = measureText(cue)+24。
 * - 块宽与阅谱区宽度无关：同一口令在 660 / 340 两档下块宽相同，只有换行结果不同。
 */

/** 谱面小节元组，与 A-frozen.json 一致：[小节号, 表情标记索引, 音高序列]。 */
export type ScoreBar = [number, number, number[]];

export interface CueEntry {
  bar: number;
  cue: string;
}

export interface Amendment {
  revision: string;
  changes: CueEntry[];
}

export const WIDE_WIDTH = 660;
export const NARROW_WIDTH = 340;
export const READER_WIDTHS = [WIDE_WIDTH, NARROW_WIDTH] as const;
export type ReaderWidth = (typeof READER_WIDTHS)[number];

/** 原四类谱卡宽（kind 0..3 对应附件 anchor = 110 + kind*16）。 */
export const BASE_CARD_WIDTHS = [110, 126, 142, 158] as const;

/** 口令字形：16 CSS 像素系统无衬线；DOM 与 canvas 使用同一份字体栈，保证排印一致。 */
export const CUE_FONT_STACK =
  "16px system-ui, -apple-system, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', 'WenQuanYi Zen Hei', sans-serif";
export const CUE_PAD_X = 12;
export const CUE_FONT_PX = 16;

/** 视口内同时驻留的谱行数；每行至多 6 块（660/110=6），故驻留谱卡 ≤ 6*6=36 张。 */
export const WINDOW_LINES = 6;
/** 每张谱卡的固定行高（CSS 像素），保证“整块一行”的几何可确定性。 */
export const LINE_H = 104;

/**
 * 口令宽度测量器：用离屏 canvas 的 2D 排印结果取宽度，与浏览器实际 DOM 排印
 * 走同一套字形引擎。按口令文本缓存，重复文本不重复请求浏览器；requests 统计
 * “为排谱取得小节口令宽度”的逐小节次数，textMeasurements 统计底层 measureText 次数。
 */
export class CueWidthMeasurer {
  private ctx: CanvasRenderingContext2D | null = null;
  private cache = new Map<string, number>();
  /** 逐小节的口令宽度请求次数（重复请求照计）。 */
  requests = 0;
  /** 浏览器底层 measureText 实际调用次数。 */
  textMeasurements = 0;

  private ensureContext(): CanvasRenderingContext2D {
    if (this.ctx) return this.ctx;
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('当前浏览器不支持 Canvas 2D，无法测量口令宽度');
    ctx.font = CUE_FONT_STACK;
    this.ctx = ctx;
    return ctx;
  }

  /** 取一条口令文本的排印宽度（CSS 像素，浮点）。 */
  measureText(text: string): number {
    const hit = this.cache.get(text);
    if (hit !== undefined) return hit;
    const ctx = this.ensureContext();
    ctx.font = CUE_FONT_STACK;
    const width = ctx.measureText(text).width;
    this.cache.set(text, width);
    this.textMeasurements += 1;
    return width;
  }

  /** 取一个小节谱卡的整块宽度：max(谱卡原宽, 口令文本宽 + 两侧各 12px)。 */
  cardWidth(kind: number, cue: string): number {
    this.requests += 1;
    const base = BASE_CARD_WIDTHS[kind] ?? BASE_CARD_WIDTHS[0];
    const needed = this.measureText(cue) + CUE_PAD_X * 2;
    return Math.max(base, needed);
  }
}

/** 一次完整换行的结果：每行的小节号序列，以及小节 -> 行号的反查表。 */
export interface LineLayout {
  width: number;
  lines: number[][];
  barToLine: Map<number, number>;
}

/**
 * 贪心换行：从第一小节起按顺序尽量放满，只有当前行已有块且加入下一块会超出
 * contentWidth 时才换行。单个块永远放得下（题面保证两档宽度下均可完整入一行）。
 */
export function breakLines(
  bars: ScoreBar[],
  widths: number[],
  contentWidth: number,
): LineLayout {
  const lines: number[][] = [[]];
  const barToLine = new Map<number, number>();
  let used = 0;
  for (let i = 0; i < bars.length; i += 1) {
    const barNo = bars[i][0];
    const w = widths[i];
    if (lines[lines.length - 1].length > 0 && used + w > contentWidth) {
      lines.push([]);
      used = 0;
    }
    const lineIndex = lines.length - 1;
    lines[lineIndex].push(barNo);
    barToLine.set(barNo, lineIndex);
    used += w;
  }
  return { width: contentWidth, lines, barToLine };
}

/** 计算全部 96 个小节的块宽（按当前生效口令版本）。 */
export function computeCardWidths(
  bars: ScoreBar[],
  cueOf: (bar: number) => string,
  measurer: CueWidthMeasurer,
): number[] {
  return bars.map((bar) => measurer.cardWidth(bar[1], cueOf(bar[0])));
}
