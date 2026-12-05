/**
 * 回复等待锁（本地节流）：一条互动发出后立即**全局**锁定（不限 part），
 * 直到收到后端的回复消息（`performance` 下行消息）、互动拒绝广播
 * （`interaction_rejected`）才解锁；锁定期间不再触发任何互动：不求交、
 * 不判手势、不发送。
 *
 * 兜底解锁：锁定持续超过 1 分钟（回复超时）或 WS 重连成功时立即释放。
 * 后端另有按 part 的 1s 服务端限流兜底。
 */

/** 兜底解锁：锁定的最长持续时间（ms，回复超时） */
export const INTERACTION_LOCK_TIMEOUT_MS = 60_000;

/**
 * 互动全局锁。时间源可注入以便测试，默认 performance.now()。
 * 超时解锁在 isLocked() 查询时惰性判定，无需定时器。
 */
export class InteractionLock {
  private lockedAt: number | null = null;

  /** 一条互动成功发出后锁定（记录锁定时刻） */
  lock(now: number = performance.now()): void {
    this.lockedAt = now;
  }

  /** 解锁：收到 performance 回复 / WS 重连成功 / 模型切换 */
  unlock(): void {
    this.lockedAt = null;
  }

  /** 当前是否处于锁定中；锁定超过超时时惰性解锁并返回 false */
  isLocked(now: number = performance.now()): boolean {
    if (this.lockedAt === null) return false;
    if (now - this.lockedAt >= INTERACTION_LOCK_TIMEOUT_MS) {
      this.lockedAt = null; // 兜底：回复超时，恢复可互动
      return false;
    }
    return true;
  }
}
