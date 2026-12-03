import * as THREE from 'three';
import type { VRM, VRMHumanBoneName } from '@pixiv/three-vrm';
import {
  computeBoundsTree,
  disposeBoundsTree,
  acceleratedRaycast,
} from 'three-mesh-bvh';
import { PARTS, PART_INDEX, type Part } from './types';

// three-mesh-bvh 加速求交：monkey patch（官方推荐用法）。
// - computeBoundsTree / disposeBoundsTree 挂到 BufferGeometry.prototype
// - acceleratedRaycast 替换 Mesh.prototype.raycast。注意：three 的 SkinnedMesh
//   自带独立的蒙皮感知 raycast（原型链优先于 Mesh），蒙皮网格实际仍走 three
//   原生路径，按当前姿态的蒙皮顶点求交，位置准确；BVH 加速只对非蒙皮网格
//   生效。另外 MeshBVH 构建会原地重排 index buffer，故必须先建 BVH 再做
//   三角形 part 预计算（见 buildInteractionTargets）
// 求交从 O(全部三角形) 降到对数级的 BVH 树遍历，pointerdown / hover
// 均不再阻塞主线程。
THREE.BufferGeometry.prototype.computeBoundsTree = computeBoundsTree;
THREE.BufferGeometry.prototype.disposeBoundsTree = disposeBoundsTree;
THREE.Mesh.prototype.raycast = acceleratedRaycast;

/**
 * 部位判定：蒙皮数据 + 骨骼归属。
 *
 * 不做代理几何（胶囊 / 球体），直接对模型自身的 SkinnedMesh 求交，部位由
 * 蒙皮权重（顶点绑定哪根骨骼）决定。精度与模型网格一致，天然适应各种体型。
 *
 * 加载时（一次）：
 * 1. 遍历 vrm.scene 收集所有 SkinnedMesh（非蒙皮网格不参与求交）
 * 2. 骨骼归属分类：每根骨上溯到最近一级表内标准骨 → part；弹簧骨链按
 *    head 挂靠判 hair；上溯到根未命中 → body 兜底
 * 3. 三角形 part 预计算：每顶点取 skinWeight 最大分量的主骨 part，
 *    三角形按三个顶点的 part 聚合权重取最高；结果存 mesh.userData.triangleParts
 *    （Uint8Array，长度 = 三角形数），随 deepDispose 释放几何时一并丢弃
 * 4. 为交互网格的 geometry 构建一次 BVH（computeBoundsTree），命中查询
 *    走加速路径
 *
 * 命中（pointerdown 一次）：raycaster.intersectObjects(meshes, false) 的
 * hit.faceIndex 直接查表得 part，无需读取命中点坐标做任何几何推导。
 */

/** 标准骨 → part 映射（集中一份常量表；左右侧由标准骨名前缀决定） */
const STANDARD_BONE_PARTS: Partial<Record<VRMHumanBoneName, Part>> = {
  hips: 'hips',
  spine: 'belly',
  chest: 'chest',
  neck: 'neck',
  head: 'face', // 头发例外：弹簧骨链判 hair，见 collectHairBones
  leftUpperArm: 'arm_l', leftLowerArm: 'arm_l', leftHand: 'hand_l',
  rightUpperArm: 'arm_r', rightLowerArm: 'arm_r', rightHand: 'hand_r',
  leftUpperLeg: 'leg_l', leftLowerLeg: 'leg_l', leftFoot: 'foot_l',
  rightUpperLeg: 'leg_r', rightLowerLeg: 'leg_r', rightFoot: 'foot_r',
  // 脚趾骨（leftToes/rightToes）是 foot 的子骨，沿父链归到 foot_*，无需单列
};

/** userData 上三角形 part 数组的键名（Uint8Array，值为 PARTS 索引） */
export const TRIANGLE_PARTS_KEY = 'triangleParts';

/** 骨骼 → part 的归属缓存（partForBone 的 memo） */
type BonePartMap = Map<THREE.Object3D, Part>;

/** 标准骨节点 → part 常量映射（raw 骨，随动画走） */
function buildStandardMap(vrm: VRM): Map<THREE.Object3D, Part> {
  const map = new Map<THREE.Object3D, Part>();
  for (const [name, part] of Object.entries(STANDARD_BONE_PARTS) as Array<
    [VRMHumanBoneName, Part]
  >) {
    const node = vrm.humanoid.getRawBoneNode(name);
    if (node) map.set(node, part);
  }
  return map;
}

/**
 * 头发启发式（按可靠性叠加，弹簧骨优先）：
 *
 * 1. 弹簧骨链：VRM 规范保证，最可靠；
 * 2. 骨骼名匹配：很多模型头发不配弹簧骨（静置头发），但发骨名字可识别
 *    （hair / bangs / ponytail / 髪 / 前髪 …，任意大小写与分隔符）。裸
 *    includes 不行——"chair" 含 "hair"、"hairband" 是发饰——所以用分词
 *    边界正则（词首前面不能是字母），且该骨的祖先链必须先撞到 head
 *    标准骨才升级（挂在身上的同名飘带不受影响）；
 * 3. 网格名匹配：mesh 名字本身叫 hair / 髪（头发整块蒙皮到 head 的模型
 *    没有发骨可查，只能靠 mesh 名兜底），该网格内 part 为 face 的三角形
 *    整体升为 hair。
 *
 * 只做 face → hair 的升级：不引入新的误判面，漏判时兜底文案仍是“脸”。
 */

/** 发骨 / 发网格的名字特征（分词边界匹配，防 chair / hairband 误伤） */
const HAIR_NAME_RE =
  /(?:^|[^a-z])(?:hairs?|bangs?|fringe|ponytails?|twintails?|pigtails?|braids?|ahoge|sidelocks?|forelocks?)(?:$|[^a-z])/i;
const HAIR_NAME_CJK_RE = /[髪发]|前髪|後髪|后发|刘海|头帘/;

function isHairNamed(name: string | undefined): boolean {
  if (!name) return false;
  return HAIR_NAME_RE.test(name) || HAIR_NAME_CJK_RE.test(name);
}

/** 骨骼祖先链是否先撞到 head 标准骨（其他标准骨之前） */
function isUnderHead(
  bone: THREE.Object3D,
  headNode: THREE.Object3D | null,
  standardMap: Map<THREE.Object3D, Part>,
): boolean {
  if (!headNode) return false;
  let cur: THREE.Object3D | null = bone;
  while (cur) {
    if (cur === headNode) return true;
    if (standardMap.has(cur) && cur !== headNode) return false;
    cur = cur.parent;
  }
  return false;
}

/**
 * 头发骨骼集合：检查 VRM 弹簧骨骼关节，对每根 joint.bone 做「最近标准骨」
 * 上溯——归属到 head → 该关节及其整条子骨链分类为 hair（头发骨链常有多级
 * 子骨，沿 children 递归标记）；归属到其他标准骨 → 大概率是弹性衣物
 * （裙摆、飘带等），按常规归属分类，不特殊处理。
 */
function collectHairBones(
  vrm: VRM,
  standardMap: Map<THREE.Object3D, Part>,
): Set<THREE.Object3D> {
  const hair = new Set<THREE.Object3D>();
  const manager = vrm.springBoneManager;
  if (!manager) return hair;
  for (const joint of manager.joints) {
    const bone = joint.bone;
    if (hair.has(bone)) continue; // 已被更上游的发链标记
    // 上溯找第一根标准骨
    let cur: THREE.Object3D | null = bone;
    let isHair = false;
    while (cur) {
      if (standardMap.has(cur)) {
        isHair = cur === vrm.humanoid.getRawBoneNode('head');
        break;
      }
      cur = cur.parent;
    }
    if (!isHair) continue;
    // 该关节及其整条子骨链 → hair
    const stack: THREE.Object3D[] = [bone];
    while (stack.length > 0) {
      const node = stack.pop()!;
      if (hair.has(node)) continue;
      hair.add(node);
      node.children.forEach((c) => stack.push(c));
    }
  }
  return hair;
}

/**
 * 骨骼名启发式：名字像头发（hair/bangs/髪/前髪 …）且祖先链先撞到 head
 * 标准骨 → 该骨及其整条子骨链升级为 hair（静态头发没弹簧骨，这是唯一
 * 线索）。挂在其他部位的同名骨（hairband 飘带等）不升级。
 */
function collectHairBonesByName(
  vrm: VRM,
  standardMap: Map<THREE.Object3D, Part>,
): Set<THREE.Object3D> {
  const hair = new Set<THREE.Object3D>();
  const headNode = vrm.humanoid.getRawBoneNode('head');
  vrm.scene.traverse((obj) => {
    if (hair.has(obj) || !isHairNamed(obj.name)) return;
    if (!isUnderHead(obj, headNode, standardMap)) return;
    const stack: THREE.Object3D[] = [obj];
    while (stack.length > 0) {
      const node = stack.pop()!;
      if (hair.has(node)) continue;
      hair.add(node);
      node.children.forEach((c) => stack.push(c));
    }
  });
  return hair;
}

/**
 * 单根骨 → part：先查缓存；沿 parent 上溯，第一根命中（hair 集 / 标准骨表）
 * 的 part 即为其归属，未命中 → body 兜底。沿途未命中的骨一并写入缓存。
 */
function partForBone(
  bone: THREE.Object3D,
  standardMap: Map<THREE.Object3D, Part>,
  hair: Set<THREE.Object3D>,
  memo: BonePartMap,
): Part {
  const cached = memo.get(bone);
  if (cached !== undefined) return cached;

  const chain: THREE.Object3D[] = [];
  let result: Part | null = null;
  let cur: THREE.Object3D | null = bone;
  while (cur) {
    if (hair.has(cur)) {
      result = 'hair';
      break;
    }
    const p = standardMap.get(cur);
    if (p !== undefined) {
      result = p;
      break;
    }
    const m = memo.get(cur);
    if (m !== undefined) {
      result = m;
      break;
    }
    chain.push(cur);
    cur = cur.parent;
  }
  const part = result ?? 'body';
  chain.forEach((n) => memo.set(n, part));
  return part;
}

/**
 * 三角形 part 预计算（一次）：
 * 1. 每顶点取 skinWeight 最大分量对应的 skinIndex 骨骼（主骨）→ 顶点 part
 * 2. 三角形 part = 三个顶点按 part 聚合权重（同 part 顶点的主骨权重相加）
 *    后得分最高的 part；并列时任取其一
 * 3. 全零权重的退化三角形（不应出现）判 body
 *
 * 结果写入 mesh.userData[TRIANGLE_PARTS_KEY]。蒙皮属性缺失 / 非 4 分量
 * （无法归属）的网格跳过并返回 false（该网格不参与求交）。
 */
function buildTriangleParts(
  mesh: THREE.SkinnedMesh,
  standardMap: Map<THREE.Object3D, Part>,
  hair: Set<THREE.Object3D>,
  bonePart: BonePartMap,
): boolean {
  const geom = mesh.geometry;
  const index = geom.index;
  const posAttr = geom.attributes.position;
  const skinIndex = geom.attributes.skinIndex;
  const skinWeight = geom.attributes.skinWeight;
  if (!index || !posAttr || !skinIndex || !skinWeight) return false;
  if (skinIndex.itemSize !== 4 || skinWeight.itemSize !== 4) return false;

  const vCount = posAttr.count;
  const siArr = skinIndex.array as ArrayLike<number>;
  const swArr = skinWeight.array as ArrayLike<number>;
  const bones = mesh.skeleton.bones;

  // 顶点 → part 索引 + 主骨权重
  const vertPart = new Uint8Array(vCount);
  const vertWeight = new Float32Array(vCount);
  for (let v = 0; v < vCount; v++) {
    let best = 0;
    let bestW = -1;
    for (let k = 0; k < 4; k++) {
      const w = swArr[v * 4 + k];
      if (w > bestW) {
        bestW = w;
        best = k;
      }
    }
    const bone = bones[siArr[v * 4 + best]];
    vertPart[v] = bone
      ? PART_INDEX[partForBone(bone, standardMap, hair, bonePart)]
      : PART_INDEX.body;
    vertWeight[v] = bestW;
  }

  const triCount = Math.floor(index.count / 3);
  const triParts = new Uint8Array(triCount);
  const scores = new Float32Array(PARTS.length);
  for (let t = 0; t < triCount; t++) {
    scores.fill(0);
    let total = 0;
    for (let k = 0; k < 3; k++) {
      const v = index.getX(t * 3 + k);
      scores[vertPart[v]] += vertWeight[v];
      total += vertWeight[v];
    }
    let bestPart = PART_INDEX.body; // 全零权重退化三角形
    if (total > 0) {
      let bestScore = -1;
      for (let p = 0; p < scores.length; p++) {
        if (scores[p] > bestScore) {
          bestScore = scores[p];
          bestPart = p;
        }
      }
    }
    triParts[t] = bestPart;
  }

  // 网格名启发式：mesh 名字本身是 hair / 髪（头发整块蒙皮到 head、没有
  // 发骨的模型），该网格内 face 三角形整体升级为 hair
  if (isHairNamed(mesh.name)) {
    const faceIdx = PART_INDEX.face;
    const hairIdx = PART_INDEX.hair;
    for (let t = 0; t < triCount; t++) {
      if (triParts[t] === faceIdx) triParts[t] = hairIdx;
    }
  }

  mesh.userData[TRIANGLE_PARTS_KEY] = triParts;
  return true;
}

/**
 * 加载时提取蒙皮数据并预计算三角形 part（一次）。
 * 返回参与求交的 SkinnedMesh 数组（三角形 part 已挂在 userData 上，
 * BVH 已挂在 geometry 上；两者随 VRMUtils.deepDispose / disposeBoundsTree
 * 释放，见 disposeInteractionTargets）。
 *
 * 命中时用 raycaster.intersectObjects(meshes, false)（firstHitOnly）取
 * intersects[0]，再查 hit.object.userData[TRIANGLE_PARTS_KEY][hit.faceIndex]
 * 得 part。
 */
export function buildInteractionTargets(vrm: VRM): THREE.SkinnedMesh[] {
  const standardMap = buildStandardMap(vrm);
  const hair = collectHairBones(vrm, standardMap);
  // 骨骼名启发式（静态头发）：与弹簧骨集合并集，hair 仍是最高优先级
  collectHairBonesByName(vrm, standardMap).forEach((b) => hair.add(b));
  const bonePart: BonePartMap = new Map();
  // hair 集直接作为最高优先级写入缓存（partForBone 先查 hair）
  const meshes: THREE.SkinnedMesh[] = [];
  vrm.scene.traverse((obj) => {
    if (!(obj instanceof THREE.SkinnedMesh)) return;
    const mesh = obj;
    // 先确保该网格骨架上每根骨都有归属（供主骨查询）
    mesh.skeleton.bones.forEach((b) => partForBone(b, standardMap, hair, bonePart));
    // BVH 加速：建索引（加载期一次），命中查询走 acceleratedRaycast。
    // 必须先于 buildTriangleParts：MeshBVH 构建时会原地重排 geometry 的
    // index buffer（官方文档明确该行为），三角形 part 表若在重排前生成，
    // faceIndex 与表内容错位，部位判定会张冠李戴（如摸脚命中“胸部”）。
    mesh.geometry.computeBoundsTree();
    if (!buildTriangleParts(mesh, standardMap, hair, bonePart)) return;
    meshes.push(mesh);
  });
  return meshes;
}

/**
 * 模型卸载时释放交互网格的 BVH（模型几何随 VRMUtils.deepDispose 释放，
 * 这里只显式丢弃 boundsTree 持有的 JS 侧内存并清 userData 引用）。
 */
export function disposeInteractionTargets(meshes: THREE.SkinnedMesh[]): void {
  for (const mesh of meshes) {
    if (mesh.geometry.boundsTree) mesh.geometry.disposeBoundsTree();
    delete mesh.userData[TRIANGLE_PARTS_KEY];
  }
}

/** 命中结果 → part：查 mesh.userData 的三角形 part 表 */
export function partFromHit(hit: THREE.Intersection): Part | null {
  const triParts = (hit.object as THREE.SkinnedMesh).userData?.[TRIANGLE_PARTS_KEY] as
    | Uint8Array
    | undefined;
  if (!triParts || hit.faceIndex === undefined || hit.faceIndex === null) return null;
  if (hit.faceIndex < 0 || hit.faceIndex >= triParts.length) return null;
  return PARTS[triParts[hit.faceIndex]];
}
