<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'

/**
 * Shows a photo's editor working copy on a canvas, rotated client-side so that
 * rotating is instant. The image is fitted ("contain") into the viewport.
 */
const props = defineProps<{
  src: string
  /** Clockwise rotation in degrees: 0, 90, 180 or 270. */
  rotation: number
}>()

const emit = defineEmits<{
  loaded: []
  error: [message: string]
}>()

const viewport = ref<HTMLDivElement | null>(null)
const canvas = ref<HTMLCanvasElement | null>(null)
const image = ref<HTMLImageElement | null>(null)
const loading = ref(true)
const loadError = ref('')
const viewportSize = ref({ w: 0, h: 0 })

/** Size of the rotated image in its own pixels. */
const imageSize = computed(() => {
  const img = image.value
  if (!img) return { w: 0, h: 0 }
  const swap = props.rotation % 180 !== 0
  return swap
    ? { w: img.naturalHeight, h: img.naturalWidth }
    : { w: img.naturalWidth, h: img.naturalHeight }
})

/** On-screen box of the whole image, fitted into the viewport. */
const box = computed(() => {
  const { w: vw, h: vh } = viewportSize.value
  const { w: iw, h: ih } = imageSize.value
  if (!vw || !vh || !iw || !ih) return { x: 0, y: 0, w: 0, h: 0 }
  const scale = Math.min(vw / iw, vh / ih)
  const w = iw * scale
  const h = ih * scale
  return { x: (vw - w) / 2, y: (vh - h) / 2, w, h }
})

function draw() {
  const img = image.value
  const el = canvas.value
  if (!img || !el) return
  const { w, h } = imageSize.value
  el.width = w
  el.height = h
  const ctx = el.getContext('2d')
  if (!ctx) return
  ctx.save()
  ctx.translate(w / 2, h / 2)
  ctx.rotate((props.rotation * Math.PI) / 180)
  ctx.drawImage(img, -img.naturalWidth / 2, -img.naturalHeight / 2)
  ctx.restore()
}

let loadToken = 0
function load(src: string) {
  const token = ++loadToken
  loading.value = true
  loadError.value = ''
  image.value = null
  const img = new Image()
  img.decoding = 'async'
  img.onload = () => {
    if (token !== loadToken) return
    image.value = img
    loading.value = false
    requestAnimationFrame(draw)
    emit('loaded')
  }
  img.onerror = () => {
    if (token !== loadToken) return
    loading.value = false
    loadError.value =
      'Nie udało się wczytać podglądu tego zdjęcia (możliwy uszkodzony plik).'
    emit('error', loadError.value)
  }
  img.src = src
}

let observer: ResizeObserver | null = null
onMounted(() => {
  observer = new ResizeObserver(([entry]) => {
    viewportSize.value = {
      w: entry.contentRect.width,
      h: entry.contentRect.height,
    }
  })
  if (viewport.value) observer.observe(viewport.value)
  load(props.src)
})
onBeforeUnmount(() => observer?.disconnect())

watch(() => props.src, load)
watch(() => props.rotation, () => requestAnimationFrame(draw))

defineExpose({ imageSize })
</script>

<template>
  <div ref="viewport" class="viewport">
    <p v-if="loading" class="muted stage-msg">Ładowanie podglądu…</p>
    <p v-if="loadError" class="error stage-msg">{{ loadError }}</p>
    <div
      v-show="image"
      class="content"
      :style="{
        left: `${box.x}px`,
        top: `${box.y}px`,
        width: `${box.w}px`,
        height: `${box.h}px`,
      }"
    >
      <canvas ref="canvas" class="canvas" />
      <slot name="overlay" />
    </div>
  </div>
</template>

<style scoped>
.viewport {
  position: relative;
  /* Fill the window below the page header and the photo toolbar. */
  height: max(420px, calc(100vh - 15rem));
  background: #111;
  border-radius: 10px;
  overflow: hidden;
  user-select: none;
}
.stage-msg {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  margin: 0;
  padding: 1rem;
  text-align: center;
}
.content {
  position: absolute;
}
.canvas {
  display: block;
  width: 100%;
  height: 100%;
}
@media (max-width: 960px) {
  .viewport {
    height: 60vh;
  }
}
</style>
