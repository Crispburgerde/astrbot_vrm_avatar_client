// GPU 拾取（ID 缓冲）：body-part 命中判定的快速精确路径。
//
// 原理：pointerdown 时把主场景渲染进一张离屏缓冲，交互网格用「部位 ID
// 顶点色」（r 字节 = (partIndex+1) * ID_SCALE）渲染，其余物体经 layers
// 过滤不参与；读回鼠标位置 1×1 像素解码即得 part。蒙皮变形在 GPU 上
// 完成，命中结果与用户看到的姿势逐像素一致——衣物、发型、任意体型都
// 精确，无任何拟合。
//
// 为什么渲染主场景而不是克隆网格进独立场景：蒙皮顶点的最终位置由
// mesh.matrixWorld（含模型根缩放/旋转）与骨骼世界矩阵共同决定，克隆放进
// 空场景会丢失祖先链变换，拾取画面与实际渲染错位。直接渲染主场景则
// 变换/蒙皮/morph 全部自动一致。
//
// 为什么不用射线：three r171 的 SkinnedMesh 自带蒙皮感知 raycast，逐
// 三角形 CPU 暴力求交（BVH 对蒙皮网格不生效），数万面单次数十毫秒；
// GPU 路径一次额外绘制约 1~3ms，且只在 pointerdown 发生。
//
// 现场保护：拾取会临时改动 renderer（渲染目标/清屏色/色调映射）、scene
// （background/overrideMaterial）、camera（layers）和交互网格几何的
// color 属性（共享几何，绝不能残留），全部在 try/finally 中恢复。ID 色
// 属性预计算后缓存，每次拾取挂上/摘下，GPU 缓冲只上传一次。

import * as THREE from 'three';
import { PARTS, type Part } from './types';
import { TRIANGLE_PARTS_KEY } from './skinning';

/** 部位编号 → 颜色字节的放大系数（partIndex+1 ∈ [1,15]，×8 ≤ 120，
 * 与 0（背景哨兵）及相邻编号解码余量充足） */
const ID_SCALE = 8;

/** 拾取专用 layer（避开 0=主渲染与常用调试层 1~7） */
const PICK_LAYER = 8;

export type PartPicker = {
  /** 渲染主场景到离屏缓冲并读指针像素，返回命中 part（未命中 null） */
  pick(
    renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    camera: THREE.Camera,
    ndc: THREE.Vector2,
  ): Part | null;
  /** 画布尺寸变化时同步离屏缓冲（传 drawing buffer 尺寸，含像素比） */
  setSize(width: number, height: number): void;
  dispose(): void;
};

/**
 * 加载时（一次）构建拾取器：
 * 1. 按三角形 part 表预计算每网格的「部位 ID 顶点色」属性（缓存，
 *    不挂到几何上——几何是共享的，只在拾取的一帧临时挂/摘）
 * 2. 交互网格启用 PICK_LAYER（enable 不影响主渲染：网格仍在 layer 0）
 * 3. 离屏缓冲尺寸 = drawing buffer（NDC→像素映射与主渲染逐像素一致）
 */
export function createPartPicker(
  meshes: THREE.SkinnedMesh[],
  width: number,
  height: number,
): PartPicker {
  const material = new THREE.MeshBasicMaterial({ vertexColors: true });
  const renderTarget = new THREE.WebGLRenderTarget(width, height, {
    depthBuffer: true,
    stencilBuffer: false,
  });

  // 交互网格几何上「原有」的 color 属性（顶点色烘阴影的模型），拾取时
  // 临时替换、结束后原样还原；undefined = 几何本来没有 color 属性
  const savedColors: Array<THREE.BufferAttribute | THREE.InterleavedBufferAttribute | undefined> =
    new Array(meshes.length);

  // ID 顶点色预计算（与 meshes 索引对齐；无 part 表的网格为 null，
  // 拾取时跳过——正常不会出现，interactionMeshes 全部带表）
  const colorAttrs: Array<THREE.BufferAttribute | null> = meshes.map((mesh) =>
    buildPartIdAttribute(mesh),
  );
  for (const mesh of meshes) mesh.layers.enable(PICK_LAYER);

  const px = new Uint8Array(4); // 读回缓冲复用（拾取在事件回调，无并发）

  return {
    pick(renderer, scene, camera, ndc) {
      const rt = renderTarget;
      const { width: w, height: h } = rt;

      // ---- 保存现场 ----
      const prevTarget = renderer.getRenderTarget();
      const prevClearColor = new THREE.Color();
      renderer.getClearColor(prevClearColor);
      const prevClearAlpha = renderer.getClearAlpha();
      const prevToneMapping = renderer.toneMapping;
      const prevBackground = scene.background;
      const prevOverride = scene.overrideMaterial;
      const prevLayers = camera.layers.mask;
      savedColors.fill(undefined);

      try {
        for (let i = 0; i < meshes.length; i++) {
          const attr = colorAttrs[i];
          if (!attr) continue;
          savedColors[i] = meshes[i].geometry.getAttribute('color') ?? undefined;
          meshes[i].geometry.setAttribute('color', attr);
        }

        // ---- 切换到拾取渲染 ----
        // 只渲染交互网格：其余物体（背景平面/刚性饰品/调试 gizmo）不在
        // PICK_LAYER，既不产生待解码像素，也不会挡在角色前面吞掉点击
        camera.layers.set(PICK_LAYER);
        scene.background = null; // 背景纹理是任意颜色，必须摘掉（清屏纯黑）
        scene.overrideMaterial = material;
        renderer.setRenderTarget(rt);
        renderer.setClearColor(0x000000, 1); // r=0 即背景哨兵
        renderer.toneMapping = THREE.NoToneMapping; // 色调映射会污染编码字节
        renderer.render(scene, camera);

        // ---- 读指针像素（RT 原点左下，与 NDC 的 y 方向一致） ----
        const x = Math.min(w - 1, Math.max(0, Math.floor((ndc.x * 0.5 + 0.5) * w)));
        const y = Math.min(h - 1, Math.max(0, Math.floor((ndc.y * 0.5 + 0.5) * h)));
        renderer.readRenderTargetPixels(rt, x, y, 1, 1, px);
      } finally {
        // ---- 还原现场（异常也必须还原，否则主渲染被永久污染） ----
        // 逆序还原：两块网格共享同一几何时，挂/摘是栈式的 LIFO——
        // 正序会把前一块刚挂上的拾取色误当成「原有属性」还原回去
        for (let i = meshes.length - 1; i >= 0; i--) {
          if (!colorAttrs[i]) continue;
          const saved = savedColors[i];
          if (saved) meshes[i].geometry.setAttribute('color', saved);
          else meshes[i].geometry.deleteAttribute('color');
        }
        camera.layers.mask = prevLayers;
        scene.background = prevBackground;
        scene.overrideMaterial = prevOverride;
        renderer.toneMapping = prevToneMapping;
        renderer.setClearColor(prevClearColor, prevClearAlpha);
        renderer.setRenderTarget(prevTarget);
      }

      const byte = px[0];
      if (byte === 0) return null; // 背景/未启用拾取的物体
      const idx = Math.round(byte / ID_SCALE) - 1;
      if (idx < 0 || idx >= PARTS.length) return null;
      return PARTS[idx];
    },

    setSize(width, height) {
      renderTarget.setSize(width, height);
    },

    dispose() {
      // layers 是唯一常驻改动（几何 color 属性每次 pick 后已还原）
      for (const mesh of meshes) mesh.layers.disable(PICK_LAYER);
      renderTarget.dispose();
      material.dispose();
    },
  };
}

/**
 * 三角形 part 表 → ID 顶点色属性（返回新属性，不挂几何）。
 * 顶点色取引用该顶点的三角形中 part 得票最高者（顶点共享于多个
 * part 不同的三角形时取多数，边界处归类稳定）。
 */
function buildPartIdAttribute(mesh: THREE.SkinnedMesh): THREE.BufferAttribute | null {
  const geom = mesh.geometry;
  const index = geom.index;
  const posAttr = geom.attributes.position;
  const triParts = mesh.userData[TRIANGLE_PARTS_KEY] as Uint8Array | undefined;
  if (!index || !posAttr || !triParts) return null;

  const vCount = posAttr.count;
  // 每顶点的 part 得票表（15 个部位足够小，直接平铺）
  const votes = new Uint8Array(vCount * PARTS.length);
  for (let t = 0; t < triParts.length; t++) {
    const p = triParts[t];
    for (let k = 0; k < 3; k++) {
      const v = index.getX(t * 3 + k);
      votes[v * PARTS.length + p]++;
    }
  }

  const colors = new THREE.Float32BufferAttribute(vCount * 3, 3);
  const colorArr = colors.array as Float32Array;
  for (let v = 0; v < vCount; v++) {
    let best = 0;
    let bestN = -1;
    for (let p = 0; p < PARTS.length; p++) {
      const n = votes[v * PARTS.length + p];
      if (n > bestN) {
        bestN = n;
        best = p;
      }
    }
    // partIndex+1（0 保留给背景），×ID_SCALE 留解码余量；仅写 r 通道
    const byte = (best + 1) * ID_SCALE;
    colorArr[v * 3 + 0] = byte / 255;
  }
  return colors;
}
