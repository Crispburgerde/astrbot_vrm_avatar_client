<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import StageCanvas from '@/components/StageCanvas.vue';
import SubtitleBar from '@/components/SubtitleBar.vue';
import StatusBar from '@/components/StatusBar.vue';
import ControlPanel from '@/components/ControlPanel.vue';
import { useWebSocket } from '@/composables/useWebSocket';
import { useVRMScene } from '@/composables/useVRMScene';
import { usePerformance } from '@/composables/usePerformance';
import { useInteraction } from '@/composables/useInteraction';
import { spawnInteractionFeedback, startTouchRipple } from '@/interaction/feedback';
import {
  bootstrapClientSettings,
  usePersistentRef,
} from '@/composables/usePersistentRef';
import { fetchBinaryWithCache, clearFileCache } from '@/composables/fileCache';
import { formatToMime } from '@/lib/utils';
import {
  isInteractionRejected,
  isPerformance,
  isSetIdle,
  isUpdateAnimations,
  isUpdateBackground,
  isUpdateCharacter,
  type FilePayload,
  type ServerMessage,
} from '@/types/messages';

const VOLUME_KEY = 'vrm.avatar.volume';
const MUTED_KEY = 'vrm.avatar.muted';
const INTERACTION_ENABLED_KEY = 'vrm.avatar.interactionEnabled';

const canvasRef = ref<HTMLCanvasElement | null>(null);
const stageRef = ref<InstanceType<typeof StageCanvas> | null>(null);

// 控制面板开关
const panelOpen = ref(false);

// 音量（持久化）
const volume = usePersistentRef<number>(VOLUME_KEY, 0.8);
const muted = usePersistentRef<boolean>(MUTED_KEY, false);

// 身体互动开关（持久化，走 HTTP 设置写回通道）：关闭时根本不上行
// interaction 消息（与后端 interaction.enabled 总开关相互独立）
const interactionEnabled = usePersistentRef<boolean>(INTERACTION_ENABLED_KEY, true);

// 短时提示（如互动被服务端拒绝）：显示数秒后自动消失
const toast = ref('');
let toastTimer: number | null = null;
const TOAST_DURATION_MS = 2500;
function showToast(text: string): void {
  toast.value = text;
  if (toastTimer !== null) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toast.value = '';
    toastTimer = null;
  }, TOAST_DURATION_MS);
}

// 口型隔离开关（调试用，不持久化——避免忘记关闭导致嘴部情绪长期缺失）
const lipIsolation = ref(false);

const effectiveVolume = computed(() => (muted.value ? 0 : volume.value));

// VRM 场景层
const scene = useVRMScene(canvasRef);

// 表演层
const performance = usePerformance({
  scene,
  getVolume: () => effectiveVolume.value,
});

// WebSocket 通信层：分发后端消息
const ws = useWebSocket({
  onMessage: (msg: ServerMessage) => {
    if (isUpdateCharacter(msg)) {
      // 大文件走 HTTP 文件下载服务（浏览器原生缓存，刷新页面不重推 WS）
      resolveFileBuffer(msg.vrm)
        .then((buffer) => scene.loadVrm(buffer, msg.vrm.filename))
        .catch((e) => {
          console.error('[VRM] 模型加载失败:', e);
        });
    } else if (isUpdateBackground(msg)) {
      // 背景直接把 URL 交给 TextureLoader（走浏览器 HTTP 缓存）
      try {
        scene.loadBackground(payloadToUrl(msg.background), msg.background.filename);
      } catch (e) {
        console.error('[背景] 加载失败:', e);
      }
    } else if (isUpdateAnimations(msg)) {
      Promise.all(
        msg.animations.map(async (entry) => ({
          name: entry.name,
          layer: entry.layer,
          buffer: await resolveFileBuffer(entry.file),
        })),
      )
        .then((items) => scene.loadAnimations(items))
        .catch((e) => {
          console.error('[VRMA] 动画加载失败:', e);
        });
    } else if (isSetIdle(msg)) {
      // 带外待机切换：即时生效（Base 层交叉淡化），不进表演层队列
      scene.setIdle(msg.name);
    } else if (isPerformance(msg)) {
      performance.enqueue(msg);
      // 互动回复到达：解锁恢复可互动（角色的反应就是这次互动的回执）
      interaction.unlock();
    } else if (isInteractionRejected(msg)) {
      // 互动被服务端拒绝（广播）：解锁是幂等操作，直接执行。
      // 不区分拒绝是否由本端互动引起（所有客户端等价对待），一律提示
      showToast(msg.reason === 'disabled' ? '互动已关闭' : '互动事件无效');
      interaction.unlock();
    }
  },
});

/** FilePayload → 可加载 URL：url（文件下载服务相对路径）或 base64 data URL（兜底） */
function payloadToUrl(payload: FilePayload): string {
  if (payload.url) return ws.resolveFileUrl(payload.url);
  if (payload.data) {
    const ext = payload.filename.split('.').pop() || '';
    return `data:${formatToMime(ext)};base64,${payload.data}`;
  }
  throw new Error(`文件负载缺少 url/data: ${payload.filename}`);
}

/** FilePayload → ArrayBuffer：url 经 Cache Storage 缓存 + 条件请求（304 免重传），data 兜底 */
async function resolveFileBuffer(payload: FilePayload): Promise<ArrayBuffer> {
  if (payload.url) return fetchBinaryWithCache(ws.resolveFileUrl(payload.url));
  if (payload.data) {
    const resp = await fetch(`data:application/octet-stream;base64,${payload.data}`);
    return resp.arrayBuffer();
  }
  throw new Error(`文件负载缺少 url/data: ${payload.filename}`);
}

// 身体部位互动层：左键/单指按下时按「是否命中角色」路由（命中→互动手势，
// 未命中→放行给 OrbitControls 旋转；右键/中键永远走相机），模型未加载或
// WS 未连接时命中角色则静默吞掉
const interaction = useInteraction({
  canvas: canvasRef,
  pick: scene.pickPart,
  canSend: () =>
    scene.state.value.loaded &&
    ws.status.value === 'connected' &&
    interactionEnabled.value,
  send: ws.send,
  // 按下命中角色即开始持续涟漪（与手势能否发出无关，锁定期间照播）；
  // 滑动跟随、抬起结束由 useInteraction 内部驱动
  onHitStart: (x, y) => startTouchRipple(x, y),
  // 手势正式触发（WS 发送成功）即播醒目反馈特效（手势形态 + 通用冲击波），
  // 填补角色反应的等待窗口；节流命中 / 未命中角色在 useInteraction 内部已被拦下
  onInteract: (part, gesture, x, y, startX, startY) => {
    spawnInteractionFeedback(gesture, part, x, y, startX, startY);
  },
});
// 解锁恢复可互动的触发点（performance 回复 / interaction_rejected 拒绝广播的
// 接线见上方 onMessage）：
// 1. WS 重连成功：旧会话的回复不会再到达，直接放行
watch(ws.status, (s) => {
  if (s === 'connected') interaction.unlock();
});
// 2. 模型切换：旧模型的锁随旧会话作废
watch(
  () => scene.state.value.filename,
  () => interaction.unlock(),
);

// 音量变化同步到表演层（持久化由 usePersistentRef 自动处理）
watch(effectiveVolume, (v) => {
  performance.setVolume(v);
});

// 口型隔离开关实时同步到表情驱动层
watch(lipIsolation, (v) => {
  scene.setLipIsolation(v);
});

// 待机提示文案
const hint = computed(() => {
  if (ws.status.value === 'disconnected') return '正在连接后端…';
  if (!scene.state.value.loaded) return '等待 VRM 模型推送…';
  return '';
});

onMounted(() => {
  // 从子组件拿到真实 canvas 元素后初始化场景
  canvasRef.value = stageRef.value?.canvas ?? null;
  scene.init();
  // 先完成连接引导（嵌入态经插件桥取端口 / 独立态读 localStorage）与舞台
  // 设置拉取，再连接，避免用默认值连错后端
  void bootstrapClientSettings().then(() => ws.connect());
});

// 组件实例类型推断占位（确保 stageRef 类型正确）
void stageRef;

// 控制面板事件处理
function onConnect(): void {
  // 用户手势内解锁 AudioContext，避免浏览器自动播放策略卡住音频队列
  performance.unlockAudio();
  ws.connect();
}
function onDisconnect(): void {
  ws.disconnect();
}

/** 清空文件缓存（后端文件更新后使用），随后用干净状态重连拉取 */
function onClearCache(): void {
  clearFileCache()
    .then(() => ws.connect())
    .catch((e) => {
      console.error('[FileCache] 清除失败:', e);
    });
}
</script>

<template>
  <main class="home">
    <StageCanvas ref="stageRef" :hint="hint" />

    <StatusBar
      :status="ws.status.value"
      :error="ws.error.value"
      class="home__status"
    />

    <SubtitleBar
      :text="performance.subtitle.value"
      :visible="performance.isPlaying.value"
      :expression="performance.currentEmotion.value"
    />

    <!-- 短时提示（互动被服务端拒绝等） -->
    <Transition name="fade">
      <div v-if="toast" class="home__toast">{{ toast }}</div>
    </Transition>

    <ControlPanel
      v-model:open="panelOpen"
      :host="ws.host.value"
      :ws-port="ws.wsPort.value"
      :file-port="ws.filePort.value"
      v-model:volume="volume"
      v-model:muted="muted"
      v-model:ambient-intensity="scene.ambientIntensity.value"
      v-model:key-light-intensity="scene.keyLightIntensity.value"
      v-model:rim-light-intensity="scene.rimLightIntensity.value"
      v-model:ambient-sky-color="scene.ambientSkyColor.value"
      v-model:ambient-ground-color="scene.ambientGroundColor.value"
      v-model:key-light-color="scene.keyLightColor.value"
      v-model:rim-light-color="scene.rimLightColor.value"
      v-model:key-light-azimuth="scene.keyLightAzimuth.value"
      v-model:key-light-elevation="scene.keyLightElevation.value"
      v-model:rim-light-azimuth="scene.rimLightAzimuth.value"
      v-model:rim-light-elevation="scene.rimLightElevation.value"
      v-model:chest-breath-amplitude="scene.chestBreathAmplitude.value"
      v-model:shoulder-breath-amplitude="scene.shoulderBreathAmplitude.value"
      v-model:body-sway-body-amplitude="scene.bodySwayBodyAmplitude.value"
      v-model:body-sway-head-amplitude="scene.bodySwayHeadAmplitude.value"
      v-model:lip-isolation="lipIsolation"
      v-model:head-tracking="scene.headTracking.value"
      v-model:interaction-enabled="interactionEnabled"
      :status="ws.status.value"
      :scene-state="scene.state.value"
      :is-playing="performance.isPlaying.value"
      :emotion-state="scene.emotionState.value"
      @update:host="ws.setHost"
      @update:ws-port="ws.setWsPort"
      @update:file-port="ws.setFilePort"
      @connect="onConnect"
      @disconnect="onDisconnect"
      @clear-cache="onClearCache"
      @skip="performance.skip"
    />
  </main>
</template>

<style scoped>
.home {
  position: fixed;
  inset: 0;
  overflow: hidden;
  background: var(--bg);
}

.home__status {
  position: absolute;
  left: 24px;
  top: 24px;
  z-index: 30;
}

/* 短时提示：屏幕下方居中的轻量文字条 */
.home__toast {
  position: absolute;
  left: 50%;
  bottom: 96px;
  transform: translateX(-50%);
  z-index: 30;
  padding: 8px 18px;
  font-size: 13px;
  color: var(--text-strong);
  background: var(--glass);
  border: 1px solid var(--glass-border);
  border-radius: 999px;
  backdrop-filter: blur(14px);
  -webkit-backdrop-filter: blur(14px);
  pointer-events: none;
}
.fade-enter-active,
.fade-leave-active { transition: opacity 0.3s ease; }
.fade-enter-from,
.fade-leave-to { opacity: 0; }
@media (max-width: 640px) {
  .home__status { left: 16px; top: 16px; }
}
</style>
