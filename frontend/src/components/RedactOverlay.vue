<script setup lang="ts">
import { computed, ref } from 'vue'
import { MIN_REDACTION, type EditRect } from '../photoEdits'

/**
 * Anonymisation tool drawn over the photo (inside PhotoStage's overlay slot,
 * so it follows zoom and pan). While active, dragging draws a rectangle that
 * will be pixelated; each rectangle can be removed with its × button. The
 * pixelation itself is drawn by PhotoStage.
 */
const props = defineProps<{
  rects: EditRect[]
  active: boolean
}>()
const emit = defineEmits<{ 'update:rects': [rects: EditRect[]] }>()

const root = ref<HTMLDivElement | null>(null)
const draft = ref<EditRect | null>(null)
let start: { u: number; v: number } | null = null

function toPercent(r: EditRect) {
  return {
    left: `${r.x * 100}%`,
    top: `${r.y * 100}%`,
    width: `${r.w * 100}%`,
    height: `${r.h * 100}%`,
  }
}

const shown = computed(() => props.rects.map((r) => toPercent(r)))

function pointToImage(e: PointerEvent) {
  const rect = root.value!.getBoundingClientRect()
  return {
    u: Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width)),
    v: Math.min(1, Math.max(0, (e.clientY - rect.top) / rect.height)),
    rect,
  }
}

function onPointerDown(e: PointerEvent) {
  // Middle button still pans the zoomed photo (handled by PhotoStage).
  if (!props.active || e.button !== 0 || !root.value) return
  e.stopPropagation()
  e.preventDefault()
  root.value.setPointerCapture(e.pointerId)
  const { u, v } = pointToImage(e)
  start = { u, v }
  draft.value = { x: u, y: v, w: 0, h: 0 }
}

function onPointerMove(e: PointerEvent) {
  if (!start) return
  const { u, v } = pointToImage(e)
  draft.value = {
    x: Math.min(start.u, u),
    y: Math.min(start.v, v),
    w: Math.abs(u - start.u),
    h: Math.abs(v - start.v),
  }
}

function onPointerUp(e: PointerEvent) {
  if (!start) return
  const done = draft.value
  const { rect } = pointToImage(e)
  start = null
  draft.value = null
  // Ignore clicks and tiny accidental drags (under ~4 screen pixels).
  if (
    done &&
    done.w * rect.width >= 4 &&
    done.h * rect.height >= 4 &&
    done.w >= MIN_REDACTION &&
    done.h >= MIN_REDACTION
  ) {
    emit('update:rects', [...props.rects, done])
  }
}

function remove(index: number) {
  emit('update:rects', props.rects.filter((_, i) => i !== index))
}
</script>

<template>
  <div
    ref="root"
    class="redact-overlay"
    :class="{ active }"
    @pointerdown="onPointerDown"
    @pointermove="onPointerMove"
    @pointerup="onPointerUp"
    @pointercancel="onPointerUp"
    @dblclick="active && $event.stopPropagation()"
  >
    <template v-if="active">
      <div v-for="(style, i) in shown" :key="i" class="area" :style="style">
        <button
          type="button"
          class="remove"
          title="Usuń ten obszar anonimizacji"
          aria-label="Usuń obszar anonimizacji"
          @pointerdown.stop
          @dblclick.stop
          @click="remove(i)"
        >
          ×
        </button>
      </div>
    </template>
    <div v-if="draft" class="area draft" :style="toPercent(draft)" />
  </div>
</template>

<style scoped>
.redact-overlay {
  position: absolute;
  inset: 0;
  pointer-events: none;
}
.redact-overlay.active {
  pointer-events: auto;
  cursor: crosshair;
}
.area {
  position: absolute;
  outline: 2px solid var(--accent);
  outline-offset: -1px;
}
.area.draft {
  outline-style: dashed;
  background: rgb(196 92 38 / 25%);
}
.remove {
  position: absolute;
  top: -11px;
  right: -11px;
  width: 22px;
  height: 22px;
  padding: 0;
  border: 2px solid #fff;
  border-radius: 999px;
  background: var(--accent);
  color: #fff;
  font-size: 14px;
  line-height: 1;
  cursor: pointer;
}
</style>
