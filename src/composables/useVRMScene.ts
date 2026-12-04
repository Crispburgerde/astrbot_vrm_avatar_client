import { onBeforeUnmount, ref, watch, type Ref } from 'vue';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { VRMUtils, type VRM } from '@pixiv/three-vrm';
import type { VRMAnimation } from '@pixiv/three-vrm-animation';
import type { LipSyncWeights, VowelPreset } from '@/types/lipsync';
import { useFaceDriver, type FaceEmotionState } from '@/emotion/faceDriver';
import { useBreath } from './useBreath';
import { useBodySway } from './useBodySway';
import { loadVRM } from './loadVRM';
import { loadVRMA } from './loadVRMA';
import { usePersistentRef } from './usePersistentRef';
import { AnimationController } from '@/animation/AnimationController';
import type { AnimationLayer } from '@/types/messages';
import type { Part } from '@/interaction/types';
import {
  buildInteractionTargets,
  disposeInteractionTargets,
  partFromHit,
} from '@/interaction/skinning';
import {
  createPartPicker,
  type PartPicker,
} from '@/interaction/gpuPick';

/** loadAnimations 的输入条目：命名动画 + 类别 + 已取得的 VRMA 字节 */
export interface AnimationFileInput {
  name: string;
  layer?: AnimationLayer;
  buffer: ArrayBuffer;
}

/** 灯光强度持久化存储键 */
const LIGHT_AMBIENT_KEY = 'vrm.light.ambient';
const LIGHT_KEY_KEY = 'vrm.light.key';
const LIGHT_RIM_KEY = 'vrm.light.rim';
/** 灯光颜色持久化存储键（#rrggbb 字符串） */
const LIGHT_AMBIENT_SKY_COLOR_KEY = 'vrm.light.ambient.skyColor';
const LIGHT_AMBIENT_GROUND_COLOR_KEY = 'vrm.light.ambient.groundColor';
const LIGHT_KEY_COLOR_KEY = 'vrm.light.key.color';
const LIGHT_RIM_COLOR_KEY = 'vrm.light.rim.color';
/** 灯光位置持久化存储键（角度，单位：度） */
const LIGHT_KEY_AZIMUTH_KEY = 'vrm.light.key.azimuth';
const LIGHT_KEY_ELEVATION_KEY = 'vrm.light.key.elevation';
const LIGHT_RIM_AZIMUTH_KEY = 'vrm.light.rim.azimuth';
const LIGHT_RIM_ELEVATION_KEY = 'vrm.light.rim.elevation';

/**
 * 主光/边缘光的默认位置参数（球坐标）：
 * 灯绕角色旋转，方位角 0° = 正前方、正值向右；仰角为灯离水平面的高度。
 * 半径统一取 3.0（平行光的方向与距离无关，距离只影响标记球的视觉位置，
 * 统一后两盏灯的标记球与角色等距、角度可直接对比）。默认方位/仰角与
 * 旧版写死的直角坐标 (0.6, 2.2, 2.0) / (-1.2, 1.4, -1.0) 方向一致。
 */
const LIGHT_DIRECTION_RADIUS = 3.0;
const KEY_LIGHT_DEFAULT_AZIMUTH = (Math.atan2(0.6, 2.0) * 180) / Math.PI;
const KEY_LIGHT_DEFAULT_ELEVATION =
  (Math.asin(2.2 / Math.sqrt(0.6 ** 2 + 2.2 ** 2 + 2.0 ** 2)) * 180) / Math.PI;
// 边缘光默认方位角用背面区间（100~260）表示：正后偏左约 230°
// （等价于旧 -180~180 体系里的 -130°）
const RIM_LIGHT_DEFAULT_AZIMUTH = 230;
const RIM_LIGHT_DEFAULT_ELEVATION =
  (Math.asin(1.4 / Math.sqrt(1.2 ** 2 + 1.4 ** 2 + 1.0 ** 2)) * 180) / Math.PI;

/** 面板推荐范围（度）：主光限制在前方、边缘光限制在背面、仰角避开脚光/顶光 */
export const LIGHT_ANGLE_LIMITS = {
  keyAzimuth: { min: -80, max: 80 },
  rimAzimuth: { min: 100, max: 260 },
  elevation: { min: 10, max: 70 },
} as const;

/** 方位角/仰角（度）→ 三维坐标（绕原点、固定半径） */
function lightPositionFromAngles(
  azimuthDeg: number,
  elevationDeg: number,
  radius: number,
): THREE.Vector3 {
  const az = (azimuthDeg * Math.PI) / 180;
  const el = (elevationDeg * Math.PI) / 180;
  return new THREE.Vector3(
    radius * Math.cos(el) * Math.sin(az),
    radius * Math.sin(el),
    radius * Math.cos(el) * Math.cos(az),
  );
}

/** 呼吸幅度持久化存储键（弧度） */
const BREATH_CHEST_KEY = 'vrm.breath.chest';
const BREATH_SHOULDER_KEY = 'vrm.breath.shoulder';

/** 说话摆动幅度持久化存储键（弧度） */
const BODYSWAY_BODY_KEY = 'vrm.bodysway.body';
const BODYSWAY_HEAD_KEY = 'vrm.bodysway.head';

/** 头部朝向镜头开关持久化存储键 */
const HEAD_TRACKING_KEY = 'vrm.head.tracking';

/** 模型当前信息 */
export interface VRMSceneState {
  /** 是否已加载模型 */
  loaded: boolean;
  /** 当前 VRM 文件名 */
  filename: string;
  /** 是否已设置背景 */
  hasBackground: boolean;
  /** 背景文件名 */
  backgroundFilename: string;
  /** 模型内嵌的表情名列表（已过滤口型/眨眼/视线等功能性表情） */
  expressions: string[];
}

/**
 * three.js 场景层：负责场景/相机/灯光/渲染循环，以及 VRM 模型加载、
 * 背景切换、表情与口型驱动。
 */
export function useVRMScene(canvasRef: Ref<HTMLCanvasElement | null>) {
  const state = ref<VRMSceneState>({
    loaded: false,
                   filename: '',
    hasBackground: false,
    backgroundFilename: '',
    expressions: [],
  });

  // 灯光强度（响应式 + 持久化）：watch 在 init 之后建立
  const ambientIntensity = usePersistentRef<number>(LIGHT_AMBIENT_KEY, 1.6);
  const keyLightIntensity = usePersistentRef<number>(LIGHT_KEY_KEY, 2.2);
  const rimLightIntensity = usePersistentRef<number>(LIGHT_RIM_KEY, 1.0);

  // 灯光颜色（响应式 + 持久化，#rrggbb）：环境光分天空/地面两色
  const ambientSkyColor = usePersistentRef<string>(
    LIGHT_AMBIENT_SKY_COLOR_KEY,
    '#ffd6ec',
  );
  const ambientGroundColor = usePersistentRef<string>(
    LIGHT_AMBIENT_GROUND_COLOR_KEY,
    '#e0d6ff',
  );
  const keyLightColor = usePersistentRef<string>(LIGHT_KEY_COLOR_KEY, '#fff8f2');
  const rimLightColor = usePersistentRef<string>(LIGHT_RIM_COLOR_KEY, '#d4a5ff');

  // 灯光位置（响应式 + 持久化）：方位角 + 仰角，单位度
  const keyLightAzimuth = usePersistentRef<number>(
    LIGHT_KEY_AZIMUTH_KEY,
    KEY_LIGHT_DEFAULT_AZIMUTH,
  );
  const keyLightElevation = usePersistentRef<number>(
    LIGHT_KEY_ELEVATION_KEY,
    KEY_LIGHT_DEFAULT_ELEVATION,
  );
  const rimLightAzimuth = usePersistentRef<number>(
    LIGHT_RIM_AZIMUTH_KEY,
    RIM_LIGHT_DEFAULT_AZIMUTH,
  );
  // 旧值迁移：边缘光方位角旧版用 -180~180 体系（默认 -130°），现改为背面
  // 区间 100~260；把小于 90° 的旧存量值 +360° 平移到等价表示，滑块才能落在新范围内
  if (rimLightAzimuth.value < 90) rimLightAzimuth.value += 360;
  const rimLightElevation = usePersistentRef<number>(
    LIGHT_RIM_ELEVATION_KEY,
    RIM_LIGHT_DEFAULT_ELEVATION,
  );

  // 呼吸幅度（响应式 + 持久化）：胸腔俯仰（弧度）+ 肩部上下平移（≈ 米）
  const chestBreathAmplitude = usePersistentRef<number>(BREATH_CHEST_KEY, 0.02);
  const shoulderBreathAmplitude = usePersistentRef<number>(
    BREATH_SHOULDER_KEY,
    0.01,
  );

  // 说话摆动幅度（响应式 + 持久化）：身体偏航/俯仰 + 头部点头/摇头（弧度）
  const bodySwayBodyAmplitude = usePersistentRef<number>(BODYSWAY_BODY_KEY, 0.03);
  const bodySwayHeadAmplitude = usePersistentRef<number>(BODYSWAY_HEAD_KEY, 0.05);

  // 头部朝向镜头（响应式 + 持久化）：开启后头部自动转向注视目标（摄像机）
  const headTracking = usePersistentRef<boolean>(HEAD_TRACKING_KEY, false);

  // ---- three.js 核心对象 ----
  let renderer: THREE.WebGLRenderer | null = null;
  let scene: THREE.Scene;
  let camera: THREE.PerspectiveCamera;
  let ambient: THREE.HemisphereLight;
  let keyLight: THREE.DirectionalLight;
  let rimLight: THREE.DirectionalLight;

  // 光源位置辅助球体（调试用）
  const lightHelpers: THREE.Mesh[] = [];
  let helperGeom: THREE.SphereGeometry | null = null;

  // 灯光调节可视化：从光源标记球指向角色中心的虚线（调节面板控件时临时显示）
  const lightGizmoLines: THREE.Line[] = [];
  const lightGizmoTimers: Array<number | null> = [];
  // 方向线终点：角色胸口附近（平行光方向 = 位置 → 目标）
  const LIGHT_GIZMO_TARGET = new THREE.Vector3(0, 1.1, 0);
  // 停止调节后多久自动隐藏（毫秒）
  const LIGHT_GIZMO_TIMEOUT_MS = 2000;

  // 视线跟随测试球（调试用，当前已停用）：在人物眼前左右往返飞行的微小球体，
  // 代替摄像机作为 lookAt 注视目标，用于检验视线跟随效果。
  // 置 true 可重新启用（创建球体并接管视线目标）
  const GAZE_TEST_ENABLED = false;
  let gazeTestTarget: THREE.Mesh | null = null;
  let gazeTestTime = 0;
  // 球体运动参数：脸部正前方（模型朝 +Z），眼部高度附近
  const GAZE_TEST_Y = 1.28;
  const GAZE_TEST_Z = 0.3;
  const GAZE_TEST_AMP = 0.6; // 左右振幅（米）
  const GAZE_TEST_SPEED = 2.2; // 角频率（rad/s），周期约 2.9 秒

  let currentVrm: VRM | null = null;
  let currentVrmRoot: THREE.Object3D | null = null;
  let bgTexture: THREE.Texture | null = null;

  // ---- 分层动画系统 ----
  // 四层：Base（可切换的基础层）/ Additive（程序化叠加）/ Gesture（上半身遮罩）/
  //       Action（全身覆盖）。VRMA 动画集由后端推送，name 为键（模型无关）。
  const animator = new AnimationController();

  // 轨道摄像机控制器
  let controls: OrbitControls | null = null;
  let resizeObserver: ResizeObserver | null = null;
  let rafId = 0;
  let lastTime = performance.now();

  // ---- 身体部位互动：GPU ID 拾取（主路径）+ 蒙皮网格回退 ----
  // 加载时预计算三角形 part 表（skinning.ts），并构建 GPU 拾取器：
  // pointerdown 时把主场景渲染进离屏缓冲（交互网格经 layers 过滤、
  // 按部位编号顶点色着色），读指针像素得 part——蒙皮变形在 GPU 完成，
  // 命中与所见姿势逐像素一致，任意模型（衣物/发型）都精确，单次 1~3ms。
  // 拾取器构建失败才回退 SkinnedMesh 直接求交（r171 原生蒙皮 raycast
  // 逐三角形暴力遍历，会卡几帧）。
  let interactionMeshes: THREE.SkinnedMesh[] = [];
  let partPicker: PartPicker | null = null;
  const raycaster = new THREE.Raycaster();
  // firstHitOnly 是 three-mesh-bvh 的私有约定，对回退路径的蒙皮原生
  // raycast 不生效（蒙皮网格不走 acceleratedRaycast），仅静态 Mesh 受益
  raycaster.firstHitOnly = true;
  const pointerNdc = new THREE.Vector2();

  // 表情驱动层（Soullink FaceEngine：情绪/眨眼/头部姿态/视线 + 口型闸门）
  const face = useFaceDriver();

  // 情绪状态（VAD 快照，供 UI 展示；渲染循环内 ~10Hz 节流更新）
  const emotionState = ref<FaceEmotionState | null>(null);
  let lastEmotionSync = 0;

  // 程序化呼吸（Additive 层组件：在 chest 父级插入 Offset 节点叠加正弦波）
  const breath = useBreath();

  // 说话摆动（Additive 层组件：音量驱动身体/头部摆动，仅在说话时生效）
  const bodySway = useBodySway();

  // Additive 层注册：呼吸与说话摆动经控制器统一编排——每帧最先应用、
  // 数学叠加（Offset 节点父子相乘），不覆盖任何关键帧层，Action 期间也保持
  animator.registerAdditive((dt) => breath.update(dt));
  animator.registerAdditive((dt) => bodySway.update(dt));

  // 唇形：由 usePerformance 每帧更新，faceDriver 统一写入面部 morph
  const lipWeights: LipSyncWeights = { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 };

  function init(): void {
    const canvas = canvasRef.value;
    if (!canvas) return;

    renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      alpha: false,
    });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.05;

    scene = new THREE.Scene();
    scene.background = new THREE.Color(0x0a0a0f);

    camera = new THREE.PerspectiveCamera(30, 1, 0.1, 100);
    camera.position.set(0, 1.35, 2.2);

    // 灯光：樱花粉/淡紫半球补光 + 清透柔白主光 + 梦幻紫边缘光（二次元直播间风格）
    ambient = new THREE.HemisphereLight(
      ambientSkyColor.value,
      ambientGroundColor.value,
      ambientIntensity.value,
    );
    scene.add(ambient);

    keyLight = new THREE.DirectionalLight(
      keyLightColor.value,
      keyLightIntensity.value,
    );
    keyLight.position.copy(
      lightPositionFromAngles(
        keyLightAzimuth.value,
        keyLightElevation.value,
        LIGHT_DIRECTION_RADIUS,
      ),
    );
    scene.add(keyLight);

    rimLight = new THREE.DirectionalLight(
      rimLightColor.value,
      rimLightIntensity.value,
    );
    rimLight.position.copy(
      lightPositionFromAngles(
        rimLightAzimuth.value,
        rimLightElevation.value,
        LIGHT_DIRECTION_RADIUS,
      ),
    );
    scene.add(rimLight);

    // 光源位置辅助球体（调试用，颜色对应色温，与各光源一致）
    helperGeom = new THREE.SphereGeometry(0.08, 16, 16);

    const ambientHelper = new THREE.Mesh(
      helperGeom,
      new THREE.MeshBasicMaterial({ color: ambientSkyColor.value }),
    );
    // HemisphereLight 无方向性位置，放在角色头顶上方作视觉占位
    ambientHelper.position.set(0, 2.6, 0);
    scene.add(ambientHelper);
    lightHelpers.push(ambientHelper);

    const keyHelper = new THREE.Mesh(
      helperGeom,
      new THREE.MeshBasicMaterial({ color: keyLightColor.value }),
    );
    keyHelper.position.copy(keyLight.position);
    scene.add(keyHelper);
    lightHelpers.push(keyHelper);

    const rimHelper = new THREE.Mesh(
      helperGeom,
      new THREE.MeshBasicMaterial({ color: rimLightColor.value }),
    );
    rimHelper.position.copy(rimLight.position);
    scene.add(rimHelper);
    lightHelpers.push(rimHelper);

    // 默认隐藏光源辅助球体（仅调试时手动置 visible=true）
    lightHelpers.forEach((m) => (m.visible = false));

    // 灯光方向指示虚线：从标记球指向角色中心，颜色跟随各光源色
    lightHelpers.forEach((helper, i) => {
      const geom = new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(),
        new THREE.Vector3(),
      ]);
      const mat = new THREE.LineDashedMaterial({
        color: (helper.material as THREE.MeshBasicMaterial).color.getHex(),
        dashSize: 0.06,
        gapSize: 0.045,
        transparent: true,
        opacity: 0.85,
      });
      const line = new THREE.Line(geom, mat);
      line.visible = false;
      line.frustumCulled = false;
      scene.add(line);
      lightGizmoLines.push(line);
      lightGizmoTimers.push(null);
    });

    // 视线跟随测试球：自发光微小球体（不受灯光影响，始终清晰可见）。
    // GAZE_TEST_ENABLED = false 时不创建，视线目标自动回退为摄像机
    if (GAZE_TEST_ENABLED) {
      gazeTestTarget = new THREE.Mesh(
        new THREE.SphereGeometry(0.02, 16, 16),
        new THREE.MeshBasicMaterial({ color: 0x40ffff }),
      );
      gazeTestTarget.position.set(0, GAZE_TEST_Y, GAZE_TEST_Z);
      scene.add(gazeTestTarget);
    }

    // 响应式 → three.js 灯光对象同步
    watch(ambientIntensity, (v) => {
      if (ambient) ambient.intensity = v;
    });
    watch(keyLightIntensity, (v) => {
      if (keyLight) keyLight.intensity = v;
      flashLightGizmo(1);
    });
    watch(rimLightIntensity, (v) => {
      if (rimLight) rimLight.intensity = v;
      flashLightGizmo(2);
    });

    // 灯光调节可视化：更新方向虚线端点并临时显示，超时自动隐藏
    function updateLightGizmoLine(index: number): void {
      const helper = lightHelpers[index];
      const line = lightGizmoLines[index];
      if (!helper || !line) return;
      const posAttr = line.geometry.getAttribute(
        'position',
      ) as THREE.BufferAttribute;
      posAttr.setXYZ(0, helper.position.x, helper.position.y, helper.position.z);
      posAttr.setXYZ(1, LIGHT_GIZMO_TARGET.x, LIGHT_GIZMO_TARGET.y, LIGHT_GIZMO_TARGET.z);
      posAttr.needsUpdate = true;
      line.computeLineDistances();
    }
    function flashLightGizmo(index: number): void {
      if (!lightHelpers[index] || !lightGizmoLines[index]) return;
      updateLightGizmoLine(index);
      lightHelpers[index].visible = true;
      lightGizmoLines[index].visible = true;
      const prev = lightGizmoTimers[index];
      if (prev !== null) window.clearTimeout(prev);
      lightGizmoTimers[index] = window.setTimeout(() => {
        if (lightHelpers[index]) lightHelpers[index].visible = false;
        if (lightGizmoLines[index]) lightGizmoLines[index].visible = false;
        lightGizmoTimers[index] = null;
      }, LIGHT_GIZMO_TIMEOUT_MS);
    }

    // 颜色 → 灯光 + 标记球 + 方向虚线实时同步
    watch(ambientSkyColor, (v) => {
      if (ambient) ambient.color.set(v);
      (lightHelpers[0]?.material as THREE.MeshBasicMaterial | undefined)?.color.set(
        v,
      );
      (lightGizmoLines[0]?.material as THREE.LineDashedMaterial | undefined)?.color.set(
        v,
      );
    });
    watch(ambientGroundColor, (v) => {
      if (ambient) ambient.groundColor.set(v);
    });
    watch(keyLightColor, (v) => {
      if (keyLight) keyLight.color.set(v);
      (lightHelpers[1]?.material as THREE.MeshBasicMaterial | undefined)?.color.set(
        v,
      );
      (lightGizmoLines[1]?.material as THREE.LineDashedMaterial | undefined)?.color.set(
        v,
      );
      flashLightGizmo(1);
    });
    watch(rimLightColor, (v) => {
      if (rimLight) rimLight.color.set(v);
      (lightHelpers[2]?.material as THREE.MeshBasicMaterial | undefined)?.color.set(
        v,
      );
      (lightGizmoLines[2]?.material as THREE.LineDashedMaterial | undefined)?.color.set(
        v,
      );
      flashLightGizmo(2);
    });

    // 位置（方位角/仰角）→ 灯光 + 标记球实时同步，并闪现方向虚线
    function syncKeyLightPosition(): void {
      const p = lightPositionFromAngles(
        keyLightAzimuth.value,
        keyLightElevation.value,
        LIGHT_DIRECTION_RADIUS,
      );
      keyLight?.position.copy(p);
      lightHelpers[1]?.position.copy(p);
      flashLightGizmo(1);
    }
    function syncRimLightPosition(): void {
      const p = lightPositionFromAngles(
        rimLightAzimuth.value,
        rimLightElevation.value,
        LIGHT_DIRECTION_RADIUS,
      );
      rimLight?.position.copy(p);
      lightHelpers[2]?.position.copy(p);
      flashLightGizmo(2);
    }
    watch([keyLightAzimuth, keyLightElevation], syncKeyLightPosition);
    watch([rimLightAzimuth, rimLightElevation], syncRimLightPosition);

    // 响应式 → 呼吸幅度实时同步（滑块调节即时生效，无需重新绑定模型）
    watch(chestBreathAmplitude, (v) => {
      breath.setOptions({ amplitudeX: v });
    });
    watch(shoulderBreathAmplitude, (v) => {
      breath.setOptions({ shoulderAmplitude: v });
    });

    // 响应式 → 说话摆动幅度实时同步
    watch(bodySwayBodyAmplitude, (v) => {
      bodySway.setOptions({ bodyAmplitude: v });
    });
    watch(bodySwayHeadAmplitude, (v) => {
      bodySway.setOptions({ headAmplitude: v });
    });

    // 头部朝向镜头开关 → faceDriver 实时同步（含初始值；模型重载不清偏好）
    face.setHeadTracking(headTracking.value);
    watch(headTracking, (v) => {
      face.setHeadTracking(v);
    });

    resizeObserver = new ResizeObserver(() => handleResize());
    resizeObserver.observe(canvas);
    handleResize();

    // 轨道摄像机：滚轮改变距离、中键拖拽平移。
    // 左键/单指是否旋转由互动层按「按下位置是否命中角色」路由：
    // 命中角色的左键按下被 useInteraction 拦截（互动手势），未命中才走到这里旋转；
    // 右键旋转是兜底——想仔细转视角看身体某部位时右键永远转相机（OrbitControls
    // 已监听 contextmenu 并 preventDefault，右键拖拽不会弹菜单）
    controls = new OrbitControls(camera, canvas);
    controls.target.set(0, 1.35, 0);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    // 默认中键为 DOLLY（缩放），改为 PAN（平移），缩放交给滚轮
    controls.mouseButtons = {
      LEFT: THREE.MOUSE.ROTATE,
      MIDDLE: THREE.MOUSE.PAN,
      RIGHT: THREE.MOUSE.ROTATE,
    };

    controls.update();

    lastTime = performance.now();
    rafId = requestAnimationFrame(loop);
  }

  /**
   * pointerdown 时求命中 part（每手势一次）。
   * 主路径：GPU ID 拾取（主场景渲染进离屏缓冲读指针像素，精确且快）；
   * 拾取器缺失（构建异常/无交互网格）时回退蒙皮网格射线求交。
   */
  function pickPart(clientX: number, clientY: number): Part | null {
    const canvas = canvasRef.value;
    if (!canvas || interactionMeshes.length === 0) return null;
    const rect = canvas.getBoundingClientRect();
    pointerNdc.set(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1,
    );
    if (partPicker && renderer && scene) {
      return partPicker.pick(renderer, scene, camera, pointerNdc);
    }
    // 回退：蒙皮网格直接求交（原生蒙皮 raycast，慢但正确）
    raycaster.setFromCamera(pointerNdc, camera);
    const hit = raycaster.intersectObjects(interactionMeshes, false)[0];
    if (!hit) return null;
    return partFromHit(hit);
  }
  function handleResize(): void {
    if (!renderer || !canvasRef.value) return;
    const w = canvasRef.value.clientWidth || window.innerWidth;
    const h = canvasRef.value.clientHeight || window.innerHeight;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    // GPU 拾取缓冲同步为 drawing buffer 尺寸（含像素比，
    // NDC→像素映射与主渲染逐像素一致）
    partPicker?.setSize(renderer.domElement.width, renderer.domElement.height);
  }

  function loop(): void {
    rafId = requestAnimationFrame(loop);
    const now = performance.now();
    const dt = Math.min((now - lastTime) / 1000, 0.1);
    lastTime = now;

    // 轨道摄像机阻尼更新
    controls?.update();

    // 视线跟随测试球：在人物眼前左右往返飞行
    if (gazeTestTarget) {
      gazeTestTime += dt;
      gazeTestTarget.position.x = Math.sin(gazeTestTime * GAZE_TEST_SPEED) * GAZE_TEST_AMP;
    }

    // 表情引擎推进（情绪 AU / 眨眼 / 头部姿态 / 视线偏移，内部 120Hz 定步长）
    face.update(dt);
    // VAD 快照节流同步到 UI（避免 60Hz 触发响应式更新）
    if (now - lastEmotionSync > 100) {
      lastEmotionSync = now;
      emotionState.value = face.readState();
    }

    // 还原上一帧的头部姿态偏移（保证无 VRMA 头部轨道时偏移不累积）
    face.prepareHead();

    // 分层动画控制器：Additive（呼吸/摆动）→ Base → Gesture → Action
    // （先于 vrm.update，使骨骼变换先就位）
    animator.update(dt);

    // VRMA 关键帧就位后叠加情绪头部姿态偏移 + 写入视线角度
    face.applyHead();

    if (currentVrm) {
      currentVrm.update(dt);
    }

    // 面部写入放在 vrm.update 之后：直写 morph 覆盖 expressionManager 输出
    face.applyFace();

    renderer?.render(scene, camera);
  }

  /** 加载 VRM 模型（GLB 字节，来源为 HTTP 下载或 base64 解码） */
  async function loadVrm(buffer: ArrayBuffer, filename: string): Promise<void> {
    // 解析 + 优化（无状态，已抽离到 loadVRM.ts）
    const { vrm, root: vrmRoot } = await loadVRM(buffer);

    // 清理旧模型
    disposeCurrentVrm();

    scene.add(vrmRoot);
    currentVrm = vrm;
    currentVrmRoot = vrmRoot;

    // 视线由 faceDriver 接管（注视摄像机或视线测试球 + 情绪视线偏移）：
    // lookAt.autoUpdate 关闭，每帧手算方向角写入 yaw/pitch
    if (vrm.lookAt) {
      vrm.lookAt.autoUpdate = false;
    }

    // 修复：Koikatu 等模型的眼部由多层近平面网格叠成（眼白 sirome + 瞳孔 hitomi），
    // 全是 BLEND + transparentWithZWrite=false，three.js 透明排序只按质心距离，
    // 这些近平面网格距离相近 → 排序不稳定 → 摄像机侧转时白色眼白错误画到瞳孔前，
    // 视觉上瞳孔被眼白覆盖（"变白"）。Unity 无此问题因其渲染器对透明队列处理不同。
    // 修复策略：按材质名识别瞳孔(hitomi/iris)层，提高其 renderOrder，强制后于眼白绘制，
    // 使其稳定地画在眼白之上。对不含此类分层的模型无副作用。
    // 同时为 hitomi 启用 depthWrite，从根本上消除与眼白的排序竞争。
    fixEyeRenderOrder(vrmRoot);

    // 关闭蒙皮网格的视锥剔除：CPU 侧包围球按静止绑定姿势计算，蒙皮在 GPU 上
    // 移动顶点后包围球不更新。VRMA 动画把骨骼移到偏离姿势（如坐下）后包围球
    // 过期，镜头靠近时脸部网格会被整体误剔除（身体网格包围球大仍可见）。
    // VRM 模型网格数少，关闭剔除对性能无影响。
    vrmRoot.traverse((obj) => {
      if (obj instanceof THREE.SkinnedMesh) obj.frustumCulled = false;
    });

    // 提取模型内嵌表情名（过滤口型/眨眼/视线等功能性表情；仅作 UI 展示，
    // 情绪驱动已由 faceDriver 按 morph 绑定接管，不再依赖模型表情名）
    const exprMap = vrm.expressionManager?.expressionMap ?? {};
    const exprNames = Object.keys(exprMap).filter((n) => !UTIL_EXPRESSIONS.has(n));

    // 身体部位互动：提取蒙皮数据并预计算三角形 part（一次）
    // （骨架归属只依赖骨骼层级与 skinIndex 属性，与姿态无关）
    buildInteractionTargetsFor(vrm);

    // 绑定表情驱动层：morph 收集 / AU 绑定解析 / lookAt 接管（含测试球目标）
    face.configure(vrm, gazeTestTarget ?? camera);

    // 配置呼吸：在 chest 父级插入 Offset 节点（模型无 chest 骨骼时自动跳过）。
    // 传入当前持久化的胸腔/肩部幅度。
    breath.configure(vrm.humanoid, {
      amplitudeX: chestBreathAmplitude.value,
      shoulderAmplitude: shoulderBreathAmplitude.value,
    });
    // 配置说话摆动：在 spine（或 chest 回退）/ head 父级插入 Offset 节点。
    // 传入当前持久化的身体/头部幅度。
    bodySway.configure(vrm.humanoid, {
      bodyAmplitude: bodySwayBodyAmplitude.value,
      headAmplitude: bodySwayHeadAmplitude.value,
    });

    frameUpperBody(vrmRoot);

    state.value = {
      ...state.value,
      loaded: true,
      filename,
      expressions: exprNames,
    };

    // 模型切换后重新绑定已保存的 VRMA 动画（恢复 idle 默认循环）
    setupAnimations();
  }

  /**
   * 身体部位互动：收集角色 SkinnedMesh，按蒙皮权重（顶点主骨归属）为每个
   * 三角形预计算 part（挂在 mesh.userData 上，随 deepDispose 释放几何时
   * 一并丢弃），并构建 GPU 拾取场景，每次加载新模型重建。
   * GPU 场景构建失败（WebGL 上下文异常等）时 partPicker 为 null，
   * pickPart 自动走蒙皮网格回退路径。
   */
  function buildInteractionTargetsFor(vrm: VRM): void {
    interactionMeshes = buildInteractionTargets(vrm);
    partPicker = null;
    if (renderer && interactionMeshes.length > 0) {
      try {
        // 离屏缓冲用 drawing buffer 尺寸（含像素比）
        partPicker = createPartPicker(
          interactionMeshes,
          renderer.domElement.width,
          renderer.domElement.height,
        );
      } catch (e) {
        console.warn('[Interaction] GPU 拾取器构建失败，回退射线求交:', e);
      }
    }
    // eslint-disable-next-line no-console
    console.log(
      `[Interaction] 求交目标已就绪: 蒙皮网格 ${interactionMeshes.length} 个, ` +
      `GPU 拾取: ${partPicker ? 'ON' : 'OFF (射线回退)'}`,
    );
  }

  /**
   * 修复 Koikatu 等模型瞳孔被眼白覆盖的透明排序问题。
   *
   * 这些模型的眼部由近平面网格叠成：眼白(sirome) + 瞳孔/虹膜(hitomi)，
   * 材质全为 BLEND + transparentWithZWrite=false，three.js 透明排序只按质心距离，
   * 近平面网格间距离相近 → 排序不稳定 → 摄像机侧转时眼白错误画到瞳孔前。
   *
   * 做法：按材质名识别瞳孔层（hitomi/iris/pupil），为其所在 Mesh 提高 renderOrder，
   * 强制后于眼白绘制；并开启 depthWrite，用深度缓冲稳定遮挡关系。
   * 仅作用于瞳孔相关材质，对其他模型/网格无副作用。
   */
  function fixEyeRenderOrder(root: THREE.Object3D): void {
    // 瞳孔/虹膜材质名特征（Koikatu 用 hitomi，通用模型常用 iris/pupil/eye）
    const PUPIL_RE = /hitomi|iris|pupil/i;
    root.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh)) return;
      const mat = obj.material;
      const match = (Array.isArray(mat) ? mat : [mat]).some((m) =>
        PUPIL_RE.test(m.name),
      );
      if (!match) return;
      // 提高瞳孔层渲染顺序（透明队列内数值越大越后绘制 → 画在更上层）
      obj.renderOrder = (obj.renderOrder || 0) + 1;
      // 启用深度写入，使瞳孔能被正确遮挡测试，消除与眼白的排序竞争
      const materials = Array.isArray(mat) ? mat : [mat];
      materials.forEach((m) => {
        m.depthWrite = true;
        m.needsUpdate = true;
      });
    });
  }

  /** 基于模型包围盒自动取景为半身像 */
  function frameUpperBody(root: THREE.Object3D): void {
    const box = new THREE.Box3().setFromObject(root);
    const size = new THREE.Vector3();
    const center = new THREE.Vector3();
    box.getSize(size);
    box.getCenter(center);

    if (!isFinite(size.y) || size.y === 0) return;

    // 用模型最长轴作为取景基准，兼容非标准坐标系（如横躺/非原点居中模型）。
    // 旧实现假设模型站立且 y 轴为主轴，对异常坐标系会算出错误相机位置，
    // 导致整个模型落在视野之外。
    const maxDim = Math.max(size.x, size.y, size.z);
    const halfExtent = maxDim * 0.6; // 留出适量边距

    const vFov = (camera.fov * Math.PI) / 180;
    // 镜头到焦点的距离，使模型最长轴刚好填满竖直视场
    const dist = halfExtent / Math.tan(vFov / 2);
    camera.position.set(center.x, center.y, center.z + dist);
    camera.lookAt(center.x, center.y, center.z);
    // 近平面取固定小值（5cm）：贴近脸部才裁剪，避免镜头稍微推进就穿模
    camera.near = 0.05;
    camera.far = dist * 10;
    camera.updateProjectionMatrix();

    // 同步轨道摄像机目标到取景焦点
    if (controls) {
      controls.target.set(center.x, center.y, center.z);
      controls.update();
    }
  }

  /** 加载背景图（sourceUrl 为文件下载服务 URL 或 base64 data URL） */
  function loadBackground(sourceUrl: string, filename: string): void {
    const loader = new THREE.TextureLoader();
    loader.load(sourceUrl, (tex) => {
      tex.colorSpace = THREE.SRGBColorSpace;
      if (bgTexture) {
        bgTexture.dispose();
      }
      bgTexture = tex;
      scene.background = tex;
      state.value = {
        ...state.value,
        hasBackground: true,
        backgroundFilename: filename,
      };
    });
  }

  /**
   * 将分层动画控制器绑定到当前 VRM 模型（Base 层自动进入待机循环）。
   * 模型缺失时只清理旧层，等模型加载后再绑定。
   */
  function setupAnimations(): void {
    if (currentVrm && currentVrmRoot) {
      animator.bind(currentVrm, currentVrmRoot);
      // eslint-disable-next-line no-console
      console.log('[Animator] 已绑定分层动画（Base/Gesture/Additive/Action）');
    } else {
      animator.unbind();
    }
  }

  /** 解析后端推送的多个命名 VRMA 动画并注入动画控制器，随后绑定待机动画。
   *  每个动画的类别（layer）一并保存，[action:x] 即时播放时据此区分路由：
   *  gesture → Gesture 层上半身遮罩，action → Action 层全身覆盖。 */
  async function loadAnimations(items: AnimationFileInput[]): Promise<void> {
    const animationsMap = new Map<string, VRMAnimation>();
    const layersMap = new Map<string, AnimationLayer>();
    // layer=idle 的动画即默认待机（服务端声明，客户端不靠命名猜）；没有则用命名约定
    let idleName: string | undefined;
    for (const item of items) {
      try {
        const vrmas = await loadVRMA(item.buffer);
        if (vrmas[0]) {
          const layer = item.layer ?? 'action';
          animationsMap.set(item.name, vrmas[0]);
          layersMap.set(item.name, layer);
          if (layer === 'idle' && idleName === undefined) idleName = item.name;
          // eslint-disable-next-line no-console
          console.log(`[VRMA] 已加载动画: ${item.name} (layer=${layer})`);
        }
      } catch (e) {
        console.error(`[VRMA] 动画 "${item.name}" 加载失败:`, e);
      }
    }
    if (idleName === undefined && animationsMap.has('idle')) idleName = 'idle';
    animator.setAnimations(animationsMap, layersMap, idleName);
    setupAnimations();
  }

  /**
   * 按名播放一个一次性动画（[action:x] 事件触发），按该动画注册的 layer 路由：
   * - gesture → Gesture 层：上半身遮罩（躯干上部/颈/头/肩/臂/手/指 + 表情），
   *   下半身继续走 Base 层，播完自动交还
   * - action → Action 层：全身覆盖，触发瞬间静音 Base/Gesture，播完自动释放
   */
  function playAction(name: string): void {
    animator.playOneShot(name);
  }

  /**
   * 等待一次性覆盖层（Gesture/Action）完全空闲：动画播完并结束释放淡出。
   * 表演层用于段落时序同步——带 action 的段要等动画与台词都结束才进下一段。
   * 兜底：覆盖层异常忙碌超过 60s 时强制 resolve，避免表演队列卡死
   * （正常路径有 onFinished / watchdog 保证必然释放）。
   */
  function waitActionDone(): Promise<void> {
    return new Promise((resolve) => {
      const start = performance.now();
      const check = (): void => {
        if (!animator.isOverlayBusy || performance.now() - start > 60_000) {
          resolve();
          return;
        }
        requestAnimationFrame(check);
      };
      requestAnimationFrame(check);
    });
  }

  /**
   * 切换 Base 层动画（[idle:x] 事件触发，sticky）。
   * 立即交叉淡化到目标动画；null 恢复默认待机。
   */
  function setIdle(name: string | null): void {
    animator.setIdle(name);
  }

  /**
   * 释放覆盖层回归待机：让进行中的 Action/Gesture 停下来，
   * 显形为常驻的 Base 待机动画。
   */
  function returnToIdle(): void {
    animator.returnToIdle();
  }

  /** 触发情绪表情（24 词表 + 强度 0~1，词表外由 faceDriver 回退 neutral） */
  function setEmotion(name: string, intensity?: number): void {
    face.setEmotion(name, intensity);
  }

  /** 设置五元音口型权重（0~1），由 wLipSync 驱动 */
  function setLipWeights(weights: Partial<LipSyncWeights>): void {
    (Object.keys(lipWeights) as VowelPreset[]).forEach((key) => {
      const v = weights[key];
      if (v !== undefined) lipWeights[key] = Math.max(0, Math.min(1, v));
    });
    face.setLipWeights(weights);
  }

  /** 复位所有口型权重为 0 */
  function resetLipWeights(): void {
    (Object.keys(lipWeights) as VowelPreset[]).forEach((key) => {
      lipWeights[key] = 0;
    });
    face.resetLipWeights();
  }

  function getLipWeights(): LipSyncWeights {
    return lipWeights;
  }

  /**
   * 设置当前说话音量（0~1），由表演层每帧从 wLipSync 归一化音量传入，
   * 驱动身体/头部摆动幅度。值越大效果越明显，安静时自动归零。
   */
  function setAudioLevel(level: number): void {
    bodySway.setAudioLevel(level);
  }

  function disposeCurrentVrm(): void {
    // 先解绑动画层，避免释放模型骨骼后 mixer 仍引用失效对象
    animator.unbind();
    // 显式释放 BVH 索引并清掉三角形 part 引用；几何本体随 deepDispose 释放
    disposeInteractionTargets(interactionMeshes);
    interactionMeshes = [];
    // GPU 拾取器：释放离屏缓冲/材质并关掉交互网格的拾取 layer
    // （几何 color 属性每次 pick 后已还原，无残留）
    partPicker?.dispose();
    partPicker = null;
    if (currentVrmRoot) {
      scene.remove(currentVrmRoot);
      VRMUtils.deepDispose(currentVrmRoot);
      currentVrmRoot = null;
    }
    currentVrm = null;
    // 重置表情驱动、呼吸、说话摆动状态
    face.reset();
    breath.reset();
    bodySway.reset();
    if (state.value.loaded) {
      state.value = { ...state.value, loaded: false, filename: '', expressions: [] };
    }
  }

  function dispose(): void {
    cancelAnimationFrame(rafId);
    controls?.dispose();
    controls = null;
    resizeObserver?.disconnect();
    resizeObserver = null;
    disposeCurrentVrm();
    animator.dispose();
    // 清理光源辅助球体
    lightHelpers.forEach((m) => {
      scene.remove(m);
      (m.material as THREE.Material).dispose();
    });
    lightHelpers.length = 0;
    helperGeom?.dispose();
    helperGeom = null;
    // 清理灯光方向虚线与自动隐藏定时器
    lightGizmoTimers.forEach((t) => {
      if (t !== null) window.clearTimeout(t);
    });
    lightGizmoTimers.length = 0;
    lightGizmoLines.forEach((l) => {
      scene.remove(l);
      l.geometry.dispose();
      (l.material as THREE.Material).dispose();
    });
    lightGizmoLines.length = 0;
    // 清理视线跟随测试球
    if (gazeTestTarget) {
      scene.remove(gazeTestTarget);
      gazeTestTarget.geometry.dispose();
      (gazeTestTarget.material as THREE.Material).dispose();
      gazeTestTarget = null;
    }
    if (bgTexture) {
      bgTexture.dispose();
      bgTexture = null;
    }
    renderer?.dispose();
    renderer = null;
  }

  onBeforeUnmount(dispose);

  return {
    state,
    emotionState,
    ambientIntensity,
    keyLightIntensity,
    rimLightIntensity,
    ambientSkyColor,
    ambientGroundColor,
    keyLightColor,
    rimLightColor,
    keyLightAzimuth,
    keyLightElevation,
    rimLightAzimuth,
    rimLightElevation,
    chestBreathAmplitude,
    shoulderBreathAmplitude,
    bodySwayBodyAmplitude,
    bodySwayHeadAmplitude,
    headTracking,
    init,
    loadVrm,
    loadBackground,
    loadAnimations,
    playAction,
    waitActionDone,
    setIdle,
    returnToIdle,
    setEmotion,
    setLipWeights,
    resetLipWeights,
    getLipWeights,
    setLipIsolation: face.setLipIsolation,
    setAudioLevel,
    animator,
    pickPart,
  };
}

/** VRM 内嵌的功能性表情（口型/眨眼/视线），展示时过滤掉 */
export const UTIL_EXPRESSIONS = new Set([
  // 口型元音
  'aa', 'ih', 'ou', 'ee', 'oh',
  // 眨眼
  'blink', 'blinkLeft', 'blinkRight',
  // 视线
  'lookUp', 'lookDown', 'lookLeft', 'lookRight',
]);
