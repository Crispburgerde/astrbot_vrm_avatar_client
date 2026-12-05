import { onScopeDispose, watch, type Ref } from 'vue';
import type { InteractionMessage } from '@/types/messages';
import type { Gesture, Part } from '@/interaction/types';
import type { TouchFeedback } from '@/interaction/feedback';
import { classifyGesture } from '@/interaction/gesture';
import { InteractionLock } from '@/interaction/throttle';

export interface UseInteractionOptions {
  /** 舞台 canvas（pointer 事件监听目标） */
  canvas: Ref<HTMLCanvasElement | null>;
  /** 射线求交：返回命中 part；未命中返回 null（每手势仅调用一次） */
  pick: (clientX: number, clientY: number) => Part | null;
  /** 是否可以发送（模型已加载且 WS 已连接） */
  canSend: () => boolean;
  /** 发送上行消息；返回 false 表示未发出（断开 / 重连中） */
  send: (message: InteractionMessage) => boolean;
  /**
   * 可选：有效互动时的本地反馈（如反馈特效），节流命中 / 未命中角色不触发。
   * 坐标为手势终点，起点一并传出供方向性特效（拉拽拖尾）使用。
   */
  onInteract?: (
    part: Part,
    gesture: Gesture,
    clientX: number,
    clientY: number,
    startX: number,
    startY: number,
  ) => void;
  /**
   * 可选：按下命中角色即开始的持续触摸反馈（涟漪）。与能否发出手势
   * 无关（回复锁定 / WS 断开时按下同样触发）；返回的句柄在滑动中
   * 被 update 跟随，pointerup / pointercancel / 手势作废时 stop。
   */
  onHitStart?: (clientX: number, clientY: number) => TouchFeedback;
}

/** 进行中的手势（pointerdown → pointerup） */
interface ActiveGesture {
  pointerId: number;
  /** pointerdown 时的命中结果（part 锁定为起点位置，滑动中不漂移） */
  part: Part;
  startX: number;
  startY: number;
  startTime: number;
  /** 累计滑动路径长度（px） */
  pathLength: number;
  lastX: number;
  lastY: number;
}

/**
 * 身体部位互动层：pointer 事件 → 每手势一次求交 → 手势分类 → 节流 → WS 发送。
 *
 * 左键/单指行为由按下位置路由，没有全局模式开关：
 * - pointerdown（左键/单指）先求交：命中角色 → 互动手势（本次拖拽不旋转相机）；
 *   未命中（背景/场景物件）→ 不拦截，交给 OrbitControls 旋转
 * - 右键/中键拖拽永远走 OrbitControls（右键旋转、中键平移），是转相机的兜底
 * - 求交只发生在 pointerdown，结果缓存；pointerup 时结合时长/位移完成手势分类
 * - 抚摸、拉拽的滑动过程中不重复求交：part 锁定为起点位置
 * - 节流锁定期间 / WS 未连接（模型在）按下且命中角色：静默吞掉
 *   （不发送也不转相机，避免「想摸却转视角」的突兀）但持续涟漪照播
 *   （触摸反馈只取决于点中角色）；命中背景仍正常转相机
 * - 模型未加载：无可命中网格，求交返回 null，一切交给相机
 * - 触屏第二指落到进行中的互动手势上：作废手势（不发送，涟漪随之结束）
 *   并不拦截该事件，交给 OrbitControls 进入双指操作
 * - 鼠标悬停不做任何判定或特效：不触发求交、不改变光标；
 *   所有判定一律在用户按下指针之后才进行
 * - 本地节流为「回复等待锁」：互动发出后全局锁定（不限 part），锁定期间
 *   不判手势、不发送；收到 performance 回复、收到 interaction_rejected
 *   拒绝广播、锁定超 1 分钟（兜底）或 WS 重连成功后由调用方解锁
 */
export function useInteraction(options: UseInteractionOptions) {
  const { canvas, pick, canSend, send, onInteract, onHitStart } = options;

  const lock = new InteractionLock();
  let active: ActiveGesture | null = null;
  /** 按下命中角色后的持续触摸反馈（涟漪）句柄 */
  let touch: TouchFeedback | null = null;

  /** 停止持续涟漪（pointerup / 作废 / 解绑共用） */
  function stopTouchFeedback(): void {
    touch?.stop();
    touch = null;
  }

  // ---- pointer 事件 ----

  function onPointerDown(ev: PointerEvent): void {
    // 仅左键 / 单指 / 触摸 / 笔；右键与中键交给 OrbitControls（旋转 / 平移）
    if (ev.button !== 0) return;

    // 互动手势进行中又落下一指（多指）：作废手势（不发送）并不拦截，
    // 该事件放行给 OrbitControls，进入双指缩放/旋转
    if (active) {
      cancelGesture();
      return;
    }

    // 路由判定：命中角色 → 互动；命中背景 → 放行给 OrbitControls 旋转
    const part = pick(ev.clientX, ev.clientY);
    if (!part) return;

    // 命中角色即开始持续涟漪（含发不出手势的情况：触摸反馈与
    // 手势触发的醒目特效是两层，前者只依赖「点中了角色」）
    touch = onHitStart?.(ev.clientX, ev.clientY) ?? null;

    // 命中角色但发不出（回复等待锁 / WS 断开）：静默吞掉——
    // 不发送、不进入手势、也不放行给相机（用户意图是触摸，突然转视角很突兀）
    if (!canSend()) {
      // 仍捕获指针：保证 pointerup 回到本层以结束涟漪
      canvas.value?.setPointerCapture?.(ev.pointerId);
      ev.stopImmediatePropagation();
      return;
    }
    if (lock.isLocked()) {
      canvas.value?.setPointerCapture?.(ev.pointerId);
      ev.stopImmediatePropagation();
      return;
    }

    active = {
      pointerId: ev.pointerId,
      part,
      startX: ev.clientX,
      startY: ev.clientY,
      startTime: performance.now(),
      pathLength: 0,
      lastX: ev.clientX,
      lastY: ev.clientY,
    };
    // 拦截本次按下：阻止 OrbitControls 的旋转接管（监听细节见 bind 注释）
    ev.stopImmediatePropagation();
    // 捕获指针：滑出身体轮廓 / 画布也能收到 move 与 up
    canvas.value?.setPointerCapture?.(ev.pointerId);
  }

  function onPointerMove(ev: PointerEvent): void {
    // 悬停（未按下）不判定：无求交、无光标反馈
    if (!active || ev.pointerId !== active.pointerId) return;
    const dx = ev.clientX - active.lastX;
    const dy = ev.clientY - active.lastY;
    active.pathLength += Math.hypot(dx, dy);
    active.lastX = ev.clientX;
    active.lastY = ev.clientY;
    touch?.update(ev.clientX, ev.clientY);
  }

  function onPointerUp(ev: PointerEvent): void {
    // 持续涟漪一律在抬起时结束（含被吞掉未进入手势的按下）
    stopTouchFeedback();
    if (!active || ev.pointerId !== active.pointerId) return;
    const g = active;
    active = null;
    canvas.value?.releasePointerCapture?.(ev.pointerId);
    ev.stopImmediatePropagation(); // 手势结束同样不交给 OrbitControls

    const durationMs = performance.now() - g.startTime;
    const displacementPx = Math.hypot(ev.clientX - g.startX, ev.clientY - g.startY);
    const gesture = classifyGesture({ durationMs, pathLengthPx: g.pathLength, displacementPx });

    // 判定结果控制台日志：部位 + 手势 + 观测数据（未归类/未发出也可见，便于调试阈值）
    // eslint-disable-next-line no-console
    console.log(
      `[Interaction] part=${g.part} gesture=${gesture ?? '(未归类)'} ` +
        `duration=${Math.round(durationMs)}ms ` +
        `displacement=${Math.round(displacementPx)}px ` +
        `path=${Math.round(g.pathLength)}px`,
    );

    if (!gesture) return; // 无法归类（如按住很久但没动）：作废

    const message: InteractionMessage = { type: 'interaction', gesture, part: g.part };
    if (send(message)) {
      // 发出即全局锁定，直到 performance 回复 / 超时 / 重连解锁
      lock.lock();
      // eslint-disable-next-line no-console
      console.log(`[Interaction] 发送: part=${g.part} gesture=${gesture}`);
      onInteract?.(g.part, gesture, g.lastX, g.lastY, g.startX, g.startY);
    } else {
      // eslint-disable-next-line no-console
      console.warn(`[Interaction] 发送失败（WS 未连接）: part=${g.part} gesture=${gesture}`);
    }
  }

  function onPointerCancel(ev: PointerEvent): void {
    if (active && ev.pointerId === active.pointerId) {
      cancelGesture();
    } else {
      stopTouchFeedback();
    }
  }

  /** 作废进行中的手势（多指落入 / pointercancel）：不发送、释放捕获、结束涟漪 */
  function cancelGesture(): void {
    stopTouchFeedback();
    if (!active) return;
    const id = active.pointerId;
    active = null;
    canvas.value?.releasePointerCapture?.(id);
  }

  // ---- 绑定 / 解绑 ----

  let bound: HTMLCanvasElement | null = null;

  function unbind(): void {
    if (!bound) return;
    bound.removeEventListener('pointerdown', onPointerDown, true);
    bound.removeEventListener('pointermove', onPointerMove);
    bound.removeEventListener('pointerup', onPointerUp);
    bound.removeEventListener('pointercancel', onPointerCancel);
    bound = null;
    active = null;
    stopTouchFeedback();
  }

  function bind(): void {
    const el = canvas.value;
    if (!el || bound === el) return;
    unbind();
    bound = el;
    // pointerdown 用捕获阶段：保证先于 OrbitControls（bubble 阶段监听）执行，
    // stopImmediatePropagation 才能可靠地把「命中角色」的按下拦截在相机之外
    el.addEventListener('pointerdown', onPointerDown, true);
    el.addEventListener('pointermove', onPointerMove);
    el.addEventListener('pointerup', onPointerUp);
    el.addEventListener('pointercancel', onPointerCancel);
  }

  // canvas 挂载后绑定（HomePage 在 onMounted 中把 canvasRef 指向真实元素）
  watch(canvas, bind, { immediate: true });

  onScopeDispose(unbind);

  return {
    /**
     * 解锁恢复可互动。四个触发点由调用方接线：
     * - 收到后端回复消息（performance 下行消息）
     * - 收到互动拒绝广播（interaction_rejected 下行消息，幂等）
     * - WS 重连成功（status 变为 'connected'）
     * - 模型切换（旧锁随旧会话作废）
     * 锁定超时（1 分钟）在 isLocked 查询时惰性解锁，无需调用方处理。
     */
    unlock: () => lock.unlock(),
  };
}
