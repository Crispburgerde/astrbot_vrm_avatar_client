import type { Gesture, Part } from '@/interaction/types';

// 后端 WebSocket 协议消息类型定义
// 与 server_reference/messages.py 的输出结构一一对应

/** 后端推送的顶层消息（客户端接收） */
export type ServerMessage =
  | UpdateCharacterMessage
  | UpdateBackgroundMessage
  | UpdateAnimationsMessage
  | SetIdleMessage
  | PerformanceMessage
  | InteractionRejectedMessage;

/**
 * 身体部位互动（客户端 → 后端，上行）。
 *
 * 用户触摸 VRM 角色 → 客户端只上报（手势, 部位）元组；描述文本由后端按
 * interaction.texts 配置表拼接后进入对话管线，前端不再持有任何文案。
 *
 * - gesture 必填：tap / stroke / pull，与后端 InteractionGesture 枚举对齐，
 *   非法值整条消息被服务端拒绝
 * - part 必填：只能是 Part 枚举之一，缺失或非法值整条消息被服务端拒绝
 */
export interface InteractionMessage {
  type: 'interaction';
  gesture: Gesture;
  part: Part;
}

/**
 * 互动拒绝（服务端 → 客户端，下行，**广播**）。
 *
 * 服务端拒绝一条互动上报时向所有客户端广播（与被拒互动的发起者无关）：
 * - reason='disabled'：服务端 interaction.enabled 总开关关闭
 * - reason='invalid'：互动事件未通过服务端校验（如 gesture/part 非法）
 * - client_id 可选：被拒互动发起者的标识回显；客户端不依赖它——
 *   收到即幂等释放自身的在途互动等待（见 useInteraction 等待锁）
 */
export interface InteractionRejectedMessage {
  type: 'interaction_rejected';
  reason: 'disabled' | 'invalid';
  client_id?: string;
}

/**
 * 通用文件负载：大文件（VRM/背景/VRMA）用 url 引用（由文件下载服务经 HTTP 提供，
 * 浏览器可原生缓存，刷新页面不重推 WS），小负载（TTS 音频）仍内嵌 base64。
 * url / data 恰好设置其一（与 server_reference/wire_types.py 对齐）
 */
export interface FilePayload {
  filename: string;
  /** 文件下载服务上的相对路径（如 /files/xxx.vrm） */
  url?: string;
  /** base64 编码的文件字节 */
  data?: string;
}

/** VRM 模型更新（连接时或配置变更后推送） */
export interface UpdateCharacterMessage {
  type: 'update_character';
  vrm: FilePayload;
}

/** 背景图更新（连接时或配置变更后推送） */
export interface UpdateBackgroundMessage {
  type: 'update_background';
  background: FilePayload;
}

/** 动画类别：决定客户端将其路由到哪个动画层 */
export type AnimationLayer = 'idle' | 'gesture' | 'action';

/** 单个命名动画条目（与 server_reference/messages.py 的 AnimationEntry 对应） */
export interface AnimationEntry {
  /** 动画名（layer=idle 为默认待机，由 set_idle 消息切换） */
  name: string;
  /**
   * 动画类别：加载时保存。
   * - 'idle'：Base 层待机变体（set_idle 消息切换）
   * - 'gesture' / 'action'（缺省）：一次性动画注册；performance 的 action
   *   字段已移除，暂无触发路径，保留供未来使用
   */
  layer?: AnimationLayer;
  file: FilePayload;
}

/** 动画更新（连接时或配置变更后推送，可携带多个命名动画） */
export interface UpdateAnimationsMessage {
  type: 'update_animations';
  animations: AnimationEntry[];
}

/**
 * 待机变体切换（v1.4）：不属于 performance 数组的带外消息，
 * 由服务端 set_idle LLM 工具下发；客户端即时生效，不进表演层队列
 */
export interface SetIdleMessage {
  type: 'set_idle';
  name: string;
}

/**
 * 表演消息（v1.7）：一次 LLM 回复 = 有序表演段数组 + **一条共享 TTS 音频**。
 * 音频是数组的兄弟字段而非逐段内嵌：整段回复合成一个音频文件，客户端只播一次，
 * 依据每段的 start/end 时间窗在段边界处切换情绪与字幕
 */
export interface PerformanceMessage {
  type: 'performance';
  performances: Performance[];
  /** 整次回复的共享 TTS 音频（base64 内嵌）；TTS 未产出时缺省 */
  audio?: FilePayload;
}

/**
 * 单个表演段（与 server_reference/performance.py 的 Performance 对应）：
 * 一段台词 + 说这段台词时的情绪及其强度。
 * - emotion 属固定 24 词情绪词表（与前端表情引擎 emotionCatalog 同步），
 *   词表外的值在服务端已降级为 neutral；仅在本段台词播放期间生效，段末复位
 * - intensity 为情绪强度 0~1，服务端固定下发默认值 0.85
 * - text 恒非空（服务端跳过空台词段）
 * - start / end 为本段在共享音频内的时间窗（秒），由服务端词级对齐步骤回填；
 *   对齐失败时服务端按文本长度比例估算回填，无音频时为 null
 *   （客户端自己的比例估算仅作兜底防线，正常不触发）
 */
export interface Performance {
  /** 台词 */
  text: string;
  /** 本段台词期间的情绪（24 词表内） */
  emotion?: string;
  /** 情绪强度 0~1（服务端固定默认 0.85） */
  intensity?: number;
  /** 本段在共享音频内的开始时间（秒），对齐失败时由服务端按比例估算回填 */
  start?: number | null;
  /** 本段在共享音频内的结束时间（秒），对齐失败时由服务端按比例估算回填 */
  end?: number | null;
}

// ---- 消息类型守卫 ----
export function isUpdateCharacter(m: unknown): m is UpdateCharacterMessage {
  return (m as { type?: string })?.type === 'update_character';
}
export function isUpdateBackground(m: unknown): m is UpdateBackgroundMessage {
  return (m as { type?: string })?.type === 'update_background';
}
export function isUpdateAnimations(m: unknown): m is UpdateAnimationsMessage {
  return (m as { type?: string })?.type === 'update_animations';
}
export function isSetIdle(m: unknown): m is SetIdleMessage {
  return (m as { type?: string })?.type === 'set_idle';
}
export function isPerformance(m: unknown): m is PerformanceMessage {
  return (m as { type?: string })?.type === 'performance';
}
export function isInteractionRejected(m: unknown): m is InteractionRejectedMessage {
  return (m as { type?: string })?.type === 'interaction_rejected';
}
