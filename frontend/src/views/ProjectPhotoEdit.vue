<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { onBeforeRouteLeave, useRoute, useRouter } from 'vue-router'
import { api, type Category, type Photo, type Project } from '../api'
import PhotoEditor from '../components/PhotoEditor.vue'
import PhotoTagControls from '../components/PhotoTagControls.vue'
import { editsEqual, photoEdits, type PhotoEdits } from '../photoEdits'

/**
 * Full-page editor for a single photo (same layout as tagging). The arrows walk
 * through the project's photos in the same order as the photo list, saving
 * pending changes on the way.
 */
const route = useRoute()
const router = useRouter()
const id = computed(() => route.params.id as string)
const photoId = computed(() => route.params.photoId as string)
const from = computed(() => (route.query.from === 'photos' ? 'photos' : 'generate'))

const project = ref<Project | null>(null)
const categories = ref<Category[]>([])
const photos = ref<Photo[]>([])
const error = ref('')
const loadError = ref('')
const saving = ref(false)
/** Whether anything was saved during this visit (the generate page then asks to regenerate). */
const savedAny = ref(false)

const category = ref<number | null>(null)
const excluded = ref(false)
const partnerIds = ref<string[]>([])
const tierIds = ref<string[]>([])
const rotation = ref(0)
const edits = ref<PhotoEdits | null>(null)

const index = computed(() => photos.value.findIndex((p) => p.id === photoId.value))
const photo = computed(() => photos.value[index.value] ?? null)
const prevPhoto = computed(() => photos.value[index.value - 1] ?? null)
const nextPhoto = computed(() => photos.value[index.value + 1] ?? null)
const editSrc = computed(() =>
  photo.value ? api.photoUrl(id.value, photo.value.id, 'edit') : '',
)

function sameSet(a: string[], b: string[]) {
  return a.length === b.length && a.every((v) => b.includes(v))
}

const dirty = computed(() => {
  const p = photo.value
  if (!p) return false
  return (
    category.value !== p.category ||
    excluded.value !== (p.excluded === 1) ||
    rotation.value !== p.rotation ||
    !editsEqual(edits.value, photoEdits(p)) ||
    !sameSet(partnerIds.value, p.partnerIds) ||
    !sameSet(tierIds.value, p.tierIds)
  )
})

function resetForm() {
  const p = photo.value
  error.value = ''
  if (!p) return
  category.value = p.category
  excluded.value = p.excluded === 1
  partnerIds.value = [...p.partnerIds]
  tierIds.value = [...p.tierIds]
  rotation.value = p.rotation
  edits.value = photoEdits(p)
}

async function load() {
  loadError.value = ''
  try {
    ;[project.value, categories.value, photos.value] = await Promise.all([
      api.getProject(id.value),
      api.categories(),
      api.listPhotos(id.value),
    ])
    if (!photo.value) loadError.value = 'Nie znaleziono zdjęcia w tym projekcie.'
    resetForm()
  } catch (e) {
    loadError.value = e instanceof Error ? e.message : String(e)
  }
}

/** Saves pending changes. Returns false if nothing could be saved. */
async function save(): Promise<boolean> {
  const p = photo.value
  if (!p) return false
  if (!dirty.value) return true
  if (!excluded.value && category.value === null && p.category !== null) {
    error.value = 'Wybierz typ zdjęcia lub zaznacz pominięcie w raporcie.'
    return false
  }
  saving.value = true
  error.value = ''
  try {
    const updated = await api.tagPhoto(id.value, p.id, {
      category: category.value,
      excluded: excluded.value,
      partnerIds: partnerIds.value,
      tierIds: tierIds.value,
      rotation: rotation.value,
      edits: edits.value,
    })
    photos.value = photos.value.map((x) => (x.id === updated.id ? updated : x))
    savedAny.value = true
    return true
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
    return false
  } finally {
    saving.value = false
  }
}

function backLocation() {
  return {
    path: `/projects/${id.value}/${from.value}`,
    query: {
      photo: photoId.value,
      ...(savedAny.value ? { changed: '1' } : {}),
    },
  }
}

async function go(target: Photo | null) {
  if (!target || saving.value) return
  if (!(await save())) return
  await router.replace({
    path: `/projects/${id.value}/photos/${target.id}/edit`,
    query: { from: from.value },
  })
}

async function saveAndBack() {
  if (saving.value) return
  if (!(await save())) return
  await router.push(backLocation())
}

const DISCARD_PROMPT = 'Porzucić niezapisane zmiany tego zdjęcia?'
/** Set once the user has agreed to drop unsaved changes. */
let discarding = false

function cancel() {
  if (dirty.value && !confirm(DISCARD_PROMPT)) return
  discarding = true
  router.push(backLocation())
}

// Leaving by the menu or the browser's back button must not silently drop
// unsaved changes (e.g. freshly drawn anonymised areas).
onBeforeRouteLeave(() => {
  if (discarding || !dirty.value) return true
  return confirm(DISCARD_PROMPT)
})

function onBeforeUnload(e: BeforeUnloadEvent) {
  if (!dirty.value) return
  e.preventDefault()
  e.returnValue = ''
}

function onKey(e: KeyboardEvent) {
  const target = e.target as HTMLElement | null
  if (target && ['INPUT', 'SELECT', 'TEXTAREA'].includes(target.tagName) &&
    (target as HTMLInputElement).type !== 'radio' && (target as HTMLInputElement).type !== 'checkbox') return
  if (e.altKey || e.ctrlKey || e.metaKey) return
  if (e.key === 'PageUp') {
    e.preventDefault()
    go(prevPhoto.value)
  } else if (e.key === 'PageDown') {
    e.preventDefault()
    go(nextPhoto.value)
  }
}

onMounted(() => {
  load()
  window.addEventListener('keydown', onKey)
  window.addEventListener('beforeunload', onBeforeUnload)
})
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKey)
  window.removeEventListener('beforeunload', onBeforeUnload)
})
watch(id, load)
watch(photoId, () => {
  resetForm()
  if (nextPhoto.value) new Image().src = api.photoUrl(id.value, nextPhoto.value.id, 'edit')
})
</script>

<template>
  <div v-if="project && photo" class="edit-page">
    <div class="edit-head">
      <div>
        <h1>Edycja zdjęcia</h1>
        <p class="subtitle">
          {{ index + 1 }} / {{ photos.length }}
          <span v-if="dirty" class="unsaved">· niezapisane zmiany</span>
        </p>
      </div>
      <div class="row">
        <button class="btn secondary" :disabled="!prevPhoto || saving" title="Zapisz i przejdź do poprzedniego (PageUp)" @click="go(prevPhoto)">
          ← Poprzednie
        </button>
        <button class="btn secondary" :disabled="!nextPhoto || saving" title="Zapisz i przejdź do następnego (PageDown)" @click="go(nextPhoto)">
          Następne →
        </button>
      </div>
    </div>

    <div class="edit-layout">
      <div class="viewer card">
        <PhotoEditor
          v-model:rotation="rotation"
          v-model:edits="edits"
          :src="editSrc"
          :filename="photo.original_name"
          :disabled="saving"
        />
      </div>

      <aside class="controls stack">
        <label class="card check exclude">
          <input v-model="excluded" type="checkbox" :disabled="saving" />
          <span>
            <strong>Pomiń w raporcie</strong>
            <span class="muted"> — zdjęcie i tagi zostają, ale nie trafi do raportów</span>
          </span>
        </label>

        <PhotoTagControls
          v-model:category="category"
          v-model:partner-ids="partnerIds"
          v-model:tier-ids="tierIds"
          :project="project"
          :categories="categories"
          :disabled="saving || excluded"
        />

        <p v-if="error" class="error" role="alert">{{ error }}</p>
        <div class="row actions">
          <button class="btn secondary" :disabled="saving" @click="cancel">Anuluj</button>
          <button class="btn accent" :disabled="saving" @click="saveAndBack">
            {{ saving ? 'Zapisywanie…' : 'Zapisz i wróć' }}
          </button>
        </div>
      </aside>
    </div>
  </div>
  <div v-else-if="loadError" class="card stack">
    <p class="error" role="alert">{{ loadError }}</p>
    <button class="btn secondary" @click="router.push(`/projects/${id}/${from}`)">← Wróć</button>
  </div>
  <p v-else class="muted">Ładowanie…</p>
</template>

<style scoped>
.edit-page {
  width: min(1400px, calc(100vw - 1.5rem));
  margin: 0 auto;
}
.edit-head {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 1rem;
  margin-bottom: 0.75rem;
}
.edit-head h1 {
  margin-bottom: 0.2rem;
}
.edit-head .subtitle {
  margin-bottom: 0;
}
.unsaved {
  color: var(--accent);
}
.edit-layout {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(280px, 340px);
  gap: 1rem;
  align-items: start;
}
.viewer {
  padding: 0.75rem;
}
.controls {
  position: sticky;
  top: 4.5rem;
  max-height: calc(100vh - 5.5rem);
  overflow: auto;
}
.controls > .card + .card {
  margin-top: 0;
}
.check {
  display: flex;
  align-items: baseline;
  gap: 0.5rem;
  cursor: pointer;
}
.exclude {
  padding: 0.85rem 1rem;
  font-size: 0.92rem;
}
.actions {
  position: sticky;
  bottom: 0;
  background: var(--bg);
  padding: 0.25rem 0;
}
@media (max-width: 960px) {
  .edit-layout {
    grid-template-columns: 1fr;
  }
  .controls {
    position: static;
    max-height: none;
  }
}
</style>
