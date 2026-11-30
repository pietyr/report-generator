<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { FULL_RECT, normalizeEdits, rotateEdits, type EditRect, type PhotoEdits } from '../photoEdits'
import CropOverlay from './CropOverlay.vue'
import PhotoStage from './PhotoStage.vue'

/**
 * Photo preview with editing tools (rotation, crop), shared by tagging and
 * editing a tagged photo. Changes are only applied to the report when the
 * parent saves `rotation` and `edits`.
 */
const props = defineProps<{
  src: string
  filename: string
  disabled?: boolean
}>()

const rotation = defineModel<number>('rotation', { required: true })
const edits = defineModel<PhotoEdits | null>('edits', { required: true })

type Tool = 'none' | 'crop'
const tool = ref<Tool>('none')

// A different photo: leave any tool that was in use.
watch(() => props.src, () => {
  tool.value = 'none'
})

const crop = computed(() => edits.value?.crop ?? null)

function setCrop(next: EditRect | null) {
  const { crop: _old, ...rest } = edits.value ?? {}
  edits.value = normalizeEdits(next ? { ...rest, crop: next } : rest)
}

function rotate(degrees: number) {
  rotation.value = (rotation.value + degrees + 360) % 360
  edits.value = rotateEdits(edits.value, degrees)
}

function toggleCrop() {
  tool.value = tool.value === 'crop' ? 'none' : 'crop'
}

function resetCrop() {
  setCrop(null)
}
</script>

<template>
  <div class="photo-editor stack">
    <div class="editor-head">
      <p class="filename">{{ filename }}</p>
      <div class="row tools">
        <button type="button" class="btn secondary" :disabled="disabled" title="Obróć w lewo" @click="rotate(270)">↶ Obróć</button>
        <button type="button" class="btn secondary" :disabled="disabled" title="Obróć w prawo" @click="rotate(90)">↷</button>
        <span class="sep" aria-hidden="true" />
        <button
          type="button"
          class="btn secondary"
          :class="{ on: tool === 'crop' }"
          :disabled="disabled"
          :aria-pressed="tool === 'crop'"
          title="Przeciągnij krawędzie lub rogi ramki, aby przyciąć zdjęcie"
          @click="toggleCrop"
        >
          Przytnij
        </button>
        <button
          v-if="crop"
          type="button"
          class="btn ghost"
          :disabled="disabled"
          title="Przywróć całe zdjęcie"
          @click="resetCrop"
        >
          Cofnij przycięcie
        </button>
      </div>
    </div>
    <PhotoStage :src="src" :rotation="rotation">
      <template #hud>
        <p v-if="tool === 'crop'" class="hint">
          Przeciągnij krawędzie lub rogi ramki (środek ramki ją przesuwa). Przyciemniony
          obszar nie trafi do raportu. Kliknij „Przytnij” ponownie, aby zakończyć.
        </p>
      </template>
      <template #overlay>
        <CropOverlay
          v-if="tool === 'crop' || crop"
          :crop="crop ?? FULL_RECT"
          :active="tool === 'crop' && !disabled"
          @update:crop="setCrop"
        />
      </template>
    </PhotoStage>
  </div>
</template>

<style scoped>
.photo-editor {
  gap: 0.5rem;
}
.editor-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 0.75rem;
  flex-wrap: wrap;
}
.filename {
  margin: 0;
  color: var(--muted);
  font-size: 0.9rem;
  word-break: break-all;
}
.tools {
  gap: 0.35rem;
  flex-wrap: wrap;
}
.tools .btn {
  padding: 0.35rem 0.7rem;
  font-size: 0.88rem;
}
.tools .btn.on {
  background: var(--accent-soft);
  border-color: var(--accent);
  color: var(--accent);
  font-weight: 600;
}
.sep {
  width: 1px;
  align-self: stretch;
  background: var(--line);
  margin: 0 0.15rem;
}
.hint {
  margin: 0;
  max-width: 34rem;
  padding: 0.45rem 0.75rem;
  border-radius: 8px;
  background: rgb(0 0 0 / 70%);
  color: #fff;
  font-size: 0.82rem;
}
</style>
