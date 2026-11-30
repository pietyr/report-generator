<script setup lang="ts">
import { computed, ref } from 'vue'
import { MIN_CROP, type EditRect } from '../photoEdits'

/**
 * Crop frame drawn over the photo (inside PhotoStage's overlay slot, so it
 * follows zoom and pan). Edges and corners can be dragged; dragging inside the
 * frame moves it. Outside the frame the photo is darkened. When not active it
 * only shows the result.
 */
const props = defineProps<{
  crop: EditRect
  active: boolean
}>()
const emit = defineEmits<{ 'update:crop': [crop: EditRect] }>()

type Handle = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw' | 'move'
const HANDLES: Handle[] = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw']

const root = ref<HTMLDivElement | null>(null)
const dragging = ref(false)

const style = computed(() => ({
  left: `${props.crop.x * 100}%`,
  top: `${props.crop.y * 100}%`,
  width: `${props.crop.w * 100}%`,
  height: `${props.crop.h * 100}%`,
}))

let drag: {
  handle: Handle
  start: EditRect
  px: number
  py: number
  width: number
  height: number
} | null = null

function onPointerDown(e: PointerEvent, handle: Handle) {
  if (!props.active || e.button !== 0 || !root.value) return
  // Keep the stage from panning while the frame is being dragged.
  e.stopPropagation()
  e.preventDefault()
  const rect = root.value.getBoundingClientRect()
  ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
  drag = {
    handle,
    start: { ...props.crop },
    px: e.clientX,
    py: e.clientY,
    width: rect.width,
    height: rect.height,
  }
  dragging.value = true
}

function clamp(n: number, min: number, max: number) {
  return Math.min(max, Math.max(min, n))
}

function onPointerMove(e: PointerEvent) {
  if (!drag) return
  const du = (e.clientX - drag.px) / drag.width
  const dv = (e.clientY - drag.py) / drag.height
  const s = drag.start
  let left = s.x
  let top = s.y
  let right = s.x + s.w
  let bottom = s.y + s.h

  if (drag.handle === 'move') {
    left = clamp(s.x + du, 0, 1 - s.w)
    top = clamp(s.y + dv, 0, 1 - s.h)
    right = left + s.w
    bottom = top + s.h
  } else {
    if (drag.handle.includes('w')) left = clamp(s.x + du, 0, right - MIN_CROP)
    if (drag.handle.includes('e')) right = clamp(right + du, left + MIN_CROP, 1)
    if (drag.handle.includes('n')) top = clamp(s.y + dv, 0, bottom - MIN_CROP)
    if (drag.handle.includes('s')) bottom = clamp(bottom + dv, top + MIN_CROP, 1)
  }
  emit('update:crop', { x: left, y: top, w: right - left, h: bottom - top })
}

// Move/up events from a captured handle bubble up to the frame, so the frame
// handles them for every handle; the capture is released automatically.
function onPointerUp() {
  if (!drag) return
  drag = null
  dragging.value = false
}
</script>

<template>
  <div ref="root" class="crop-overlay">
    <div
      class="frame"
      :class="{ active, dragging }"
      :style="style"
      @pointerdown="onPointerDown($event, 'move')"
      @pointermove="onPointerMove"
      @pointerup="onPointerUp"
      @pointercancel="onPointerUp"
    >
      <template v-if="active">
        <span
          v-for="h in HANDLES"
          :key="h"
          class="handle"
          :class="h"
          @pointerdown="onPointerDown($event, h)"
        />
      </template>
    </div>
  </div>
</template>

<style scoped>
.crop-overlay {
  position: absolute;
  inset: 0;
  pointer-events: none;
}
.frame {
  position: absolute;
  /* Darken everything outside the frame (clipped by the stage viewport). */
  box-shadow: 0 0 0 100vmax rgb(0 0 0 / 72%);
  outline: 1px solid rgb(255 255 255 / 55%);
}
.frame.active {
  pointer-events: auto;
  cursor: move;
  box-shadow: 0 0 0 100vmax rgb(0 0 0 / 55%);
  outline: 2px dashed #fff;
}
.handle {
  position: absolute;
  width: 14px;
  height: 14px;
  margin: -7px 0 0 -7px;
  background: #fff;
  border: 2px solid var(--accent);
  border-radius: 3px;
  pointer-events: auto;
  touch-action: none;
}
/* Edge handles are long bars, easy to grab when the photo is zoomed out. */
.handle.n, .handle.s { left: 50%; width: 36px; margin-left: -18px; height: 10px; margin-top: -5px; cursor: ns-resize; }
.handle.e, .handle.w { top: 50%; height: 36px; margin-top: -18px; width: 10px; margin-left: -5px; cursor: ew-resize; }
.handle.n { top: 0; }
.handle.s { top: 100%; }
.handle.w { left: 0; }
.handle.e { left: 100%; }
.handle.nw { left: 0; top: 0; cursor: nwse-resize; }
.handle.ne { left: 100%; top: 0; cursor: nesw-resize; }
.handle.sw { left: 0; top: 100%; cursor: nesw-resize; }
.handle.se { left: 100%; top: 100%; cursor: nwse-resize; }
</style>
