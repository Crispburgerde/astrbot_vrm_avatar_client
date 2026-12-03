import type { Gesture, Part } from './types';

/**
 * 互动本地反馈特效：手势成功发出（WS 发送成功）后在指针位置播放
 * 轻量 DOM 动效，填补 2~5 秒的角色反应等待窗口。
 *
 * 实现选型：DOM 元素 + Web Animations API，不进 three.js 渲染循环、
 * 不新增场景对象——特效层与场景层彻底解耦，模型切换/重载零影响。
 * 节流命中（锁定期间）或未命中角色（相机路由）时 useInteraction 不会调用
 * spawnInteractionFeedback（醒目特效只随手势正式触发）；持续涟漪层
 * （startTouchRipple）则只要求按下命中角色，与手势能否发出无关。
 *
 * 两层反馈：
 * 1. 按下命中角色（无论能否发出手势，含回复锁定期间）→ startTouchRipple：
 *    指针处持续脉动的白色涟漪（跟随滑动），pointerup / 作废时 stop
 * 2. 手势正式触发（WS 发送成功）→ spawnInteractionFeedback：
 *    手势专属光圈爆发，由 useInteraction 在发送成功后调用；
 *    节流命中（锁定期间）不会走到这里
 *
 * 手势专属色彩（同一手势的光圈统一色系，accent 为点缀色）：
 * - tap   轻触：浅绿色光圈爆发（清新瞬时感）
 * - stroke 抚摸：粉色光圈爆发（温柔持续感）
 * - pull  拉扯：蓝色光圈爆发（干净方向感）
 */

/** 特效层 z-index：盖过舞台（StageCanvas 为 absolute 层叠），不挡 UI 面板 */
const FEEDBACK_Z = 25;
/** 同屏并发特效上限（回复锁本身限制了频率，这里只是防御性兜底） */
const MAX_LIVE_EFFECTS = 12;

/** 配色：过程中白色涟漪；三种手势各自的光圈爆发主色 */
const COLORS = {
  white: '255, 255, 255',
  lightgreen: '144, 238, 144',
  pink: '255, 158, 198',
  blue: '120, 180, 255',
} as const;

/** 手势爆发主色：光圈爆发的主环/外环/闪光统一色系，一眼区分手势类型 */
const GESTURE_MAIN: Record<Gesture, string> = {
  tap: COLORS.lightgreen,
  stroke: COLORS.pink,
  pull: COLORS.blue,
};

/** 手势点缀色：与主色错开一档，丰富层次 */
const GESTURE_ACCENT: Record<Gesture, string> = {
  tap: COLORS.white,
  stroke: COLORS.white,
  pull: COLORS.white,
};

/** 当前存活的特效根元素（用于并发上限） */
const live: HTMLDivElement[] = [];

/**
 * 播放一次手势触发的光圈爆发反馈特效（手势专属色彩）。
 *
 * @param gesture    手势（决定爆发色彩）
 * @param _part      部位（当前形态不区分部位，保留参数以备部位专属特效）
 * @param x          指针终点 clientX
 * @param y          指针终点 clientY
 * @param _startX    手势起点 clientX（当前爆发不区分方向，保留参数以备后续使用）
 * @param _startY    手势起点 clientY
 */
export function spawnInteractionFeedback(
  gesture: Gesture,
  _part: Part,
  x: number,
  y: number,
  _startX = x,
  _startY = y,
): void {
  if (live.length >= MAX_LIVE_EFFECTS) return;

  const root = document.createElement('div');
  root.style.cssText = [
    'position: fixed',
    'left: 0',
    'top: 0',
    'pointer-events: none',
    `z-index: ${FEEDBACK_Z}`,
  ].join(';');
  document.body.appendChild(root);
  live.push(root);

  // 所有子元素以 (x, y) 为中心绝对定位，居中锚点放在各元素自身 transform 前
  const anchor = document.createElement('div');
  anchor.style.cssText = `position: absolute; left: ${x}px; top: ${y}px;`;
  root.appendChild(anchor);

  const finish = (): void => {
    root.remove();
    const i = live.indexOf(root);
    if (i !== -1) live.splice(i, 1);
  };

  // 光圈爆发：主环 + 外环 + 中心闪光，手势专属色彩
  ringBurst(anchor, GESTURE_MAIN[gesture], GESTURE_ACCENT[gesture]);

  // 兜底移除（动画全部结束时也会主动触发 finish）
  window.setTimeout(finish, 2400);
}

/** 创建一个子元素（以锚点为中心，translate(-50%,-50%) 居中） */
function child(
  parent: HTMLElement,
  css: Record<string, string>,
): HTMLDivElement {
  const el = document.createElement('div');
  const base = 'position: absolute; transform: translate(-50%, -50%);';
  el.style.cssText =
    base +
    Object.entries(css)
      .map(([k, v]) => `${k}: ${v}`)
      .join(';');
  parent.appendChild(el);
  return el;
}

/** 动画完成后自动移除元素 */
function autoRemove(el: HTMLElement, anim: Animation): void {
  anim.onfinish = () => el.remove();
  anim.oncancel = () => el.remove();
}

/** 按住角色期间的持续触摸反馈句柄（由 startTouchRipple 创建） */
export interface TouchFeedback {
  /** 指针滑动时同步涟漪中心 */
  update(x: number, y: number): void;
  /** 指针抬起 / 手势作废时停止涟漪并清理元素 */
  stop(): void;
}

/** 持续涟漪的生成间隔（ms） */
const RIPPLE_INTERVAL_MS = 560;

/**
 * 按下命中角色即开始的持续涟漪：中心柔光脉动 + 周期性扩散的涟漪环，
 * 跟随指针滑动；与能否发出手势无关（锁定期间按下也只播这一层，
 * 不播手势触发的醒目特效）。通用触摸层：固定白色配色，不区分手势。
 */
export function startTouchRipple(x: number, y: number): TouchFeedback {
  const root = document.createElement('div');
  root.style.cssText = [
    'position: fixed',
    'left: 0',
    'top: 0',
    'pointer-events: none',
    `z-index: ${FEEDBACK_Z}`,
  ].join(';');
  document.body.appendChild(root);

  const anchor = document.createElement('div');
  anchor.style.cssText = `position: absolute; left: ${x}px; top: ${y}px;`;
  root.appendChild(anchor);

  // 中心柔光：持续脉动，指示触摸点
  const core = child(anchor, {
    width: '26px',
    height: '26px',
    'border-radius': '50%',
    background: `radial-gradient(circle, rgba(${COLORS.white}, 0.7) 0%, rgba(${COLORS.white}, 0.35) 55%, rgba(${COLORS.white}, 0) 75%)`,
    filter: 'blur(1px)',
  });
  const pulse = core.animate(
    [
      { transform: 'translate(-50%, -50%) scale(0.85)', opacity: 0.5 },
      { transform: 'translate(-50%, -50%) scale(1.2)', opacity: 0.9 },
      { transform: 'translate(-50%, -50%) scale(0.85)', opacity: 0.5 },
    ],
    { duration: 1100, easing: 'ease-in-out', iterations: Infinity },
  );

  const spawnRing = (): void => {
    const ring = child(anchor, {
      width: '16px',
      height: '16px',
      'border-radius': '50%',
      border: `1.5px solid rgba(${COLORS.white}, 0.7)`,
      'box-shadow': `0 0 6px rgba(${COLORS.white}, 0.4)`,
    });
    autoRemove(
      ring,
      ring.animate(
        [
          { transform: 'translate(-50%, -50%) scale(0.5)', opacity: 0.8 },
          { transform: 'translate(-50%, -50%) scale(3.2)', opacity: 0 },
        ],
        { duration: 1100, easing: 'ease-out', fill: 'forwards' },
      ),
    );
  };
  spawnRing();
  const timer = window.setInterval(spawnRing, RIPPLE_INTERVAL_MS);

  let stopped = false;
  return {
    update(nx: number, ny: number): void {
      anchor.style.left = `${nx}px`;
      anchor.style.top = `${ny}px`;
    },
    stop(): void {
      if (stopped) return;
      stopped = true;
      window.clearInterval(timer);
      pulse.cancel();
      core.remove();
      // 等最后一圈涟漪播完再移除根元素
      window.setTimeout(() => root.remove(), 1200);
    },
  };
}

/**
 * 手势光圈爆发：主环冲击波 + 稍后追上的白色外环 + 中心闪光。
 * 三种手势共用同一形态，仅凭主色区分手势类型。
 */
function ringBurst(anchor: HTMLElement, color: string, accent: string): void {
  // 主冲击波：手势主色大环
  const shock = child(anchor, {
    width: '34px',
    height: '34px',
    'border-radius': '50%',
    border: `3px solid rgba(${color}, 0.95)`,
    'box-shadow': `0 0 14px rgba(${color}, 0.8)`,
  });
  autoRemove(
    shock,
    shock.animate(
      [
        { transform: 'translate(-50%, -50%) scale(0.35)', opacity: 1 },
        { transform: 'translate(-50%, -50%) scale(3)', opacity: 0 },
      ],
      { duration: 900, easing: 'cubic-bezier(0.15, 0.65, 0.35, 1)', fill: 'forwards' },
    ),
  );

  // 外环：白色，稍晚追上，拉开层次
  const echo = child(anchor, {
    width: '44px',
    height: '44px',
    'border-radius': '50%',
    border: `2px solid rgba(${accent}, 0.85)`,
    'box-shadow': `0 0 10px rgba(${accent}, 0.6)`,
  });
  autoRemove(
    echo,
    echo.animate(
      [
        { transform: 'translate(-50%, -50%) scale(0.6)', opacity: 0.9 },
        { transform: 'translate(-50%, -50%) scale(2.4)', opacity: 0 },
      ],
      { duration: 800, delay: 120, easing: 'ease-out', fill: 'forwards' },
    ),
  );

  // 中心闪光：短促的高亮
  const flash = child(anchor, {
    width: '18px',
    height: '18px',
    background: `radial-gradient(circle, rgba(${COLORS.white}, 1) 0%, rgba(${COLORS.white}, 0.6) 40%, rgba(${COLORS.white}, 0) 70%)`,
  });
  autoRemove(
    flash,
    flash.animate(
      [
        { transform: 'translate(-50%, -50%) scale(0.6)', opacity: 1 },
        { transform: 'translate(-50%, -50%) scale(1.8)', opacity: 0 },
      ],
      { duration: 500, easing: 'ease-out', fill: 'forwards' },
    ),
  );
}
