// 身体部位互动：枚举与部位词
// 与后端插件 wire_types.py 的 InteractionPart 对齐（part 表里的全部值）

export const GESTURES = ['tap', 'stroke', 'pull'] as const;
export type Gesture = (typeof GESTURES)[number];

export const PARTS = [
  'hair', 'face', 'neck', 'chest', 'belly', 'hips',
  'arm_l', 'arm_r', 'hand_l', 'hand_r', 'leg_l', 'leg_r',
  'foot_l', 'foot_r', 'body',
] as const;
export type Part = (typeof PARTS)[number];

/** part → 枚举索引（三角形 part 预计算的 Uint8Array 存该索引） */
export const PART_INDEX: Record<Part, number> = Object.fromEntries(
  PARTS.map((p, i) => [p, i]),
) as Record<Part, number>;

