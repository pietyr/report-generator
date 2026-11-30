<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { FULL_RECT, normalizeEdits, rotateEdits, type EditRect, type PhotoEdits } from '../photoEdits'
import CropOverlay from './CropOverlay.vue'
import PhotoStage from './PhotoStage.vue'
import RedactOverlay from './RedactOverlay.vue'

/**
 * Photo preview with editing tools (rotation, crop, anonymisation), shared by tagging and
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

type Tool = 'none' | 'crop' | 'redact'
const tool = ref<Tool>('none')

// A different photo: leave any tool that was in use.
watch(() => props.src, () => {
  tool.value = 'none'
})

const crop = computed(() => edits.value?.crop ?? null)
const redactions = computed(() => edits.value?.redactions ?? [])

function setRedactions(next: EditRect[]) {
  edits.value = normalizeEdits({ ...edits.value, redactions: next })
}

function setCrop(next: EditRect | null) {
  const { crop: _old, ...rest } = edits.value ?? {}
  edits.value = normalizeEdits(next ? { ...rest, crop: next } : rest)
}

function rotate(degrees: number) {
  rotation.value = (rotation.value + degrees + 360) % 360
  edits.value = rotateEdits(edits.value, degrees)
}

function toggle(next: Tool) {
  tool.value = tool.value === next ? 'none' : next
}

function clearRedactions() {
  if (confirm(`Usunąć wszystkie obszary anonimizacji (${redactions.value.length})?`)) {
    setRedactions([])
  }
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
          @click="toggle('crop')"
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
        <span class="sep" aria-hidden="true" />
        <button
          type="button"
          class="btn secondary"
          :class="{ on: tool === 'redact' }"
          :disabled="disabled"
          :aria-pressed="tool === 'redact'"
          title="Zaznacz myszką obszary do zamazania (np. imiona i nazwiska)"
          @click="toggle('redact')"
        >
          Anonimizuj<template v-if="redactions.length"> ({{ redactions.length }})</template>
        </button>
        <template v-if="redactions.length">
          <button
            type="button"
            class="btn ghost"
            :disabled="disabled"
            title="Usuń ostatnio zaznaczony obszar"
            @click="setRedactions(redactions.slice(0, -1))"
          >
            Cofnij ostatni
          </button>
          <button
            type="button"
            class="btn ghost"
            :disabled="disabled"
            title="Usuń wszystkie obszary anonimizacji"
            @click="clearRedactions"
          >
            Usuń wszystkie
          </button>
        </template>
      </div>
    </div>
    <PhotoStage :src="src" :rotation="rotation" :redactions="redactions">
      <template #hud>
        <p v-if="tool === 'crop'" class="hint">
          Przeciągnij krawędzie lub rogi ramki (środek ramki ją przesuwa). Przyciemniony
          obszar nie trafi do raportu. Kliknij „Przytnij” ponownie, aby zakończyć.
        </p>
        <p v-else-if="tool === 'redact'" class="hint">
          Przeciągnij myszką od rogu do rogu, aby zamazać obszar (może ich być wiele,
          × usuwa obszar). Przesuwanie przybliżonego zdjęcia: środkowy przycisk myszy.
        </p>
      </template>
      <template #overlay>
        <CropOverlay
          v-if="tool === 'crop' || crop"
          :crop="crop ?? FULL_RECT"
          :active="tool === 'crop' && !disabled"
          @update:crop="setCrop"
        />
        <RedactOverlay
          :rects="redactions"
          :active="tool === 'redact' && !disabled"
          @update:rects="setRedactions"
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
