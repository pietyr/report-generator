<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { pixelBlockSize, type EditRect } from '../photoEdits'

/**
 * Shows a photo's editor working copy on a canvas, rotated client-side so that
 * rotating is instant. The image is fitted ("contain") into the viewport and
 * can be zoomed (wheel, buttons, double click) and panned (drag) for reading
 * small details. Zoom only affects this preview, never the report.
 */
const props = defineProps<{
  src: string
  /** Clockwise rotation in degrees: 0, 90, 180 or 270. */
  rotation: number
  /** Areas shown pixelated, exactly like in the report. */
  redactions?: EditRect[]
}>()

const emit = defineEmits<{
  loaded: []
  error: [message: string]
}>()

const MAX_ZOOM = 10

const viewport = ref<HTMLDivElement | null>(null)
const canvas = ref<HTMLCanvasElement | null>(null)
const image = ref<HTMLImageElement | null>(null)
const loading = ref(true)
const loadError = ref('')
const viewportSize = ref({ w: 0, h: 0 })

/** 1 = whole image fitted into the viewport. */
const zoom = ref(1)
/** Top-left corner of the image inside the viewport, in screen pixels. */
const offset = ref({ x: 0, y: 0 })
const panning = ref(false)

/** Size of the rotated image in its own pixels. */
const imageSize = computed(() => {
  const img = image.value
  if (!img) return { w: 0, h: 0 }
  const swap = props.rotation % 180 !== 0
  return swap
    ? { w: img.naturalHeight, h: img.naturalWidth }
    : { w: img.naturalWidth, h: img.naturalHeight }
})

/** On-screen box of the whole image at zoom 1. */
const fit = computed(() => {
  const { w: vw, h: vh } = viewportSize.value
  const { w: iw, h: ih } = imageSize.value
  if (!vw || !vh || !iw || !ih) return { x: 0, y: 0, w: 0, h: 0 }
  const scale = Math.min(vw / iw, vh / ih)
  const w = iw * scale
  const h = ih * scale
  return { x: (vw - w) / 2, y: (vh - h) / 2, w, h }
})

const box = computed(() => ({
  x: offset.value.x,
  y: offset.value.y,
  w: fit.value.w * zoom.value,
  h: fit.value.h * zoom.value,
}))

/** Keeps the image covering the viewport (or centred when it is smaller). */
function clampOffset(x: number, y: number, w: number, h: number) {
  const { w: vw, h: vh } = viewportSize.value
  return {
    x: w <= vw ? (vw - w) / 2 : Math.min(0, Math.max(vw - w, x)),
    y: h <= vh ? (vh - h) / 2 : Math.min(0, Math.max(vh - h, y)),
  }
}

function resetView() {
  zoom.value = 1
  offset.value = { x: fit.value.x, y: fit.value.y }
}

/** Zooms so that the point (mx, my) of the viewport stays under the cursor. */
function zoomAt(target: number, mx: number, my: number) {
  const next = Math.min(MAX_ZOOM, Math.max(1, target))
  const ratio = next / zoom.value
  const x = mx - (mx - offset.value.x) * ratio
  const y = my - (my - offset.value.y) * ratio
  zoom.value = next
  offset.value = clampOffset(x, y, fit.value.w * next, fit.value.h * next)
}

function zoomCenter(factor: number) {
  const { w, h } = viewportSize.value
  zoomAt(zoom.value * factor, w / 2, h / 2)
}

function localPoint(e: MouseEvent) {
  const rect = viewport.value!.getBoundingClientRect()
  return { x: e.clientX - rect.left, y: e.clientY - rect.top }
}

function onWheel(e: WheelEvent) {
  if (!image.value) return
  // Trackpad pinch arrives as ctrl+wheel with small deltas.
  const speed = e.ctrlKey ? 0.01 : 0.0015
  const { x, y } = localPoint(e)
  zoomAt(zoom.value * Math.exp(-e.deltaY * speed), x, y)
}

function onDoubleClick(e: MouseEvent) {
  if (!image.value) return
  if (zoom.value > 1) resetView()
  else {
    const { x, y } = localPoint(e)
    zoomAt(3, x, y)
  }
}

let panStart: { px: number; py: number; ox: number; oy: number } | null = null

function onPointerDown(e: PointerEvent) {
  // Left or middle button drag pans the zoomed image.
  if (!image.value || zoom.value === 1 || (e.button !== 0 && e.button !== 1)) return
  e.preventDefault()
  viewport.value?.setPointerCapture(e.pointerId)
  panStart = { px: e.clientX, py: e.clientY, ox: offset.value.x, oy: offset.value.y }
  panning.value = true
}

function onPointerMove(e: PointerEvent) {
  if (!panStart) return
  offset.value = clampOffset(
    panStart.ox + e.clientX - panStart.px,
    panStart.oy + e.clientY - panStart.py,
    box.value.w,
    box.value.h,
  )
}

function onPointerUp(e: PointerEvent) {
  if (!panStart) return
  viewport.value?.releasePointerCapture(e.pointerId)
  panStart = null
  panning.value = false
}

/** Rotated, unedited photo; pixelation always samples from this copy. */
let base: HTMLCanvasElement | null = null
let baseKey = ''

function rotatedBase(img: HTMLImageElement, w: number, h: number) {
  const key = `${img.src}|${props.rotation}`
  if (base && baseKey === key) return base
  base = document.createElement('canvas')
  base.width = w
  base.height = h
  const ctx = base.getContext('2d')!
  ctx.translate(w / 2, h / 2)
  ctx.rotate((props.rotation * Math.PI) / 180)
  ctx.drawImage(img, -img.naturalWidth / 2, -img.naturalHeight / 2)
  baseKey = key
  return base
}

/**
 * Same pixelation as the server (backend/src/images.ts): blocks start at the
 * area's corner and each block is the average colour of what it covers.
 */
function pixelate(
  ctx: CanvasRenderingContext2D,
  source: HTMLCanvasElement,
  areas: EditRect[],
) {
  const { width: w, height: h } = source
  const small = document.createElement('canvas')
  const sctx = small.getContext('2d')!
  for (const a of areas) {
    const left = Math.min(w - 1, Math.max(0, Math.round(a.x * w)))
    const top = Math.min(h - 1, Math.max(0, Math.round(a.y * h)))
    const pw = Math.min(w, Math.max(left + 1, Math.round((a.x + a.w) * w))) - left
    const ph = Math.min(h, Math.max(top + 1, Math.round((a.y + a.h) * h))) - top
    const block = pixelBlockSize(w, h, pw, ph)
    const cols = Math.ceil(pw / block)
    const rows = Math.ceil(ph / block)
    small.width = cols
    small.height = rows
    sctx.imageSmoothingEnabled = true
    sctx.imageSmoothingQuality = 'high'
    sctx.drawImage(source, left, top, pw, ph, 0, 0, cols, rows)
    ctx.save()
    ctx.beginPath()
    ctx.rect(left, top, pw, ph)
    ctx.clip()
    ctx.imageSmoothingEnabled = false
    ctx.drawImage(small, 0, 0, cols, rows, left, top, cols * block, rows * block)
    ctx.restore()
  }
}

let frame = 0
function scheduleDraw() {
  cancelAnimationFrame(frame)
  frame = requestAnimationFrame(draw)
}

function draw() {
  const img = image.value
  const el = canvas.value
  if (!img || !el) return
  const { w, h } = imageSize.value
  const source = rotatedBase(img, w, h)
  if (el.width !== w || el.height !== h) {
    el.width = w
    el.height = h
  }
  const ctx = el.getContext('2d')
  if (!ctx) return
  ctx.drawImage(source, 0, 0)
  if (props.redactions?.length) pixelate(ctx, source, props.redactions)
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
    scheduleDraw()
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
onBeforeUnmount(() => {
  observer?.disconnect()
  cancelAnimationFrame(frame)
  base = null
})

watch(() => props.src, load)
watch(() => props.rotation, scheduleDraw)
watch(() => props.redactions, scheduleDraw, { deep: true })
// New photo or rotation: start again from the fitted view.
watch([image, () => props.rotation], resetView)
// Window resized: keep the zoom, just keep the image within the viewport.
watch(viewportSize, () => {
  if (zoom.value === 1) resetView()
  else offset.value = clampOffset(offset.value.x, offset.value.y, box.value.w, box.value.h)
})

defineExpose({ imageSize })
</script>

<template>
  <div
    ref="viewport"
    class="viewport"
    :class="{ zoomed: zoom > 1, panning }"
    @wheel.prevent="onWheel"
    @dblclick="onDoubleClick"
    @pointerdown="onPointerDown"
    @pointermove="onPointerMove"
    @pointerup="onPointerUp"
    @pointercancel="onPointerUp"
  >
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

    <!-- Hints pinned to the viewport (not zoomed); clicks pass through them. -->
    <div v-if="$slots.hud" class="hud">
      <slot name="hud" />
    </div>

    <div
      v-if="image"
      class="zoom-bar"
      @pointerdown.stop
      @dblclick.stop
      @wheel.stop
    >
      <button type="button" title="Oddal" :disabled="zoom <= 1" @click="zoomCenter(1 / 1.5)">−</button>
      <span class="zoom-value" title="Powiększenie względem dopasowania do okna">{{ Math.round(zoom * 100) }}%</span>
      <button type="button" title="Przybliż (lub kółko myszy)" :disabled="zoom >= MAX_ZOOM" @click="zoomCenter(1.5)">+</button>
      <button type="button" title="Dopasuj do okna (lub podwójne kliknięcie)" :disabled="zoom === 1" @click="resetView">Dopasuj</button>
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
  touch-action: none;
}
.viewport.zoomed {
  cursor: grab;
}
.viewport.panning {
  cursor: grabbing;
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
.hud {
  position: absolute;
  bottom: 0.6rem;
  left: 0.6rem;
  /* Leave room for the zoom toolbar in the bottom-right corner. */
  right: 16rem;
  display: flex;
  justify-content: flex-start;
  pointer-events: none;
}
.zoom-bar {
  position: absolute;
  right: 0.6rem;
  bottom: 0.6rem;
  display: flex;
  align-items: center;
  gap: 0.25rem;
  padding: 0.25rem;
  border-radius: 999px;
  background: rgb(0 0 0 / 65%);
  color: #fff;
  cursor: default;
}
.zoom-bar button {
  min-width: 2rem;
  height: 2rem;
  padding: 0 0.6rem;
  border: 0;
  border-radius: 999px;
  background: rgb(255 255 255 / 12%);
  color: inherit;
  font-size: 0.9rem;
  cursor: pointer;
}
.zoom-bar button:hover:not(:disabled) {
  background: rgb(255 255 255 / 25%);
}
.zoom-bar button:disabled {
  opacity: 0.4;
  cursor: default;
}
.zoom-value {
  min-width: 3.2rem;
  text-align: center;
  font-size: 0.85rem;
  font-variant-numeric: tabular-nums;
}
@media (max-width: 960px) {
  .viewport {
    height: 60vh;
  }
}
</style>
