import type { Gesture } from './types';

/** 手势判定阈值（可调；part 一律取 pointerdown 缓存值） */
export const GESTURE_THRESHOLDS = {
  /** 轻触：按下到抬起的最长时长（ms） */
  tapMaxMs: 300,
  /** 轻触允许的最大位移（px，屏幕像素） */
  tapMaxMovePx: 8,
  /** 抚摸：按住最短时长（ms） */
  strokeMinMs: 800,
  /** 抚摸允许的最大滑动速度（px/s）：超过则视为拖动 */
  strokeMaxSpeedPxPerSec: 600,
  /** 拉拽：位移超过该阈值（px）即判为拉拽 */
  pullMinMovePx: 24,
} as const;

/** 一次手势的观测数据（pointerdown → pointerup 期间累计） */
export interface GestureSample {
  /** 按住时长（ms） */
  durationMs: number;
  /** 累计滑动路径长度（px） */
  pathLengthPx: number;
  /** 起点→终点直线位移（px） */
  displacementPx: number;
}

/**
 * 三种基础手势分类：tap / stroke / pull。
 *
 * - tap：时长 < tapMaxMs 且位移小
 * - stroke：按住 ≥ strokeMinMs 且缓慢滑动（平均速度低于上限）
 * - pull：按住并拖动超过位移阈值（其余情况：按住较久且拖得快的也归为 pull）
 *
 * 阈值边界上的归属：先判 tap，再判 stroke，最后兜底 pull——
 * 「按住很久但几乎没动」不满足 stroke 的滑动条件，也不是 tap，按 pull
 * 发出"拉了拉"在措辞上并不贴切，返回 null 让调用方丢弃更稳妥。
 */
export function classifyGesture(sample: GestureSample): Gesture | null {
  const t = GESTURE_THRESHOLDS;

  // 1. 轻触：短且不动
  if (sample.durationMs < t.tapMaxMs && sample.displacementPx < t.tapMaxMovePx) {
    return 'tap';
  }

  const moved = sample.displacementPx >= t.pullMinMovePx;
  const avgSpeed =
    sample.durationMs > 0 ? sample.pathLengthPx / (sample.durationMs / 1000) : Infinity;

  // 2. 抚摸：按住够久 + 滑动中 + 速度慢
  if (sample.durationMs >= t.strokeMinMs && sample.pathLengthPx > 0 && avgSpeed <= t.strokeMaxSpeedPxPerSec) {
    return 'stroke';
  }

  // 3. 拉拽：拖动超过位移阈值
  if (moved) {
    return 'pull';
  }

  // 按住很久但几乎没动、或者短按但有微小抖动：无法归类，作废
  return null;
}
