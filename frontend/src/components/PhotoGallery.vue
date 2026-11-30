<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { api, type Category, type Photo, type Project } from '../api'
import { photoVersion } from '../photoEdits'

const props = defineProps<{
  project: Project
  photos: Photo[]
  disabled?: boolean
  cacheKey?: number
  /** Page the photo editor returns to. */
  returnTo: 'photos' | 'generate'
  /** Photo to scroll to on mount (e.g. the one just edited). */
  focusId?: string
}>()
const emit = defineEmits<{
  'update:photos': [photos: Photo[]]
  busy: [busy: boolean]
  changed: []
}>()

const router = useRouter()
const categories = ref<Category[]>([])
const saving = ref(false)
const error = ref('')
const notice = ref('')
const blocked = computed(() => props.disabled || saving.value)

onMounted(async () => {
  try {
    categories.value = await api.categories()
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  }
  if (props.focusId) {
    await nextTick()
    document
      .getElementById(`photo-${props.focusId}`)
      ?.scrollIntoView({ block: 'center' })
  }
})

function typeLabel(photo: Photo) {
  if (photo.category === null) return 'Bez tagu'
  return categories.value.find((c) => c.id === photo.category)?.label || `Kategoria ${photo.category}`
}

function categoryLabel(photo: Photo) {
  if (photo.excluded === 1) {
    return photo.category === null
      ? 'Pominięte w raporcie'
      : `Pominięte w raporcie (${typeLabel(photo)})`
  }
  return typeLabel(photo)
}

function assignments(photo: Photo) {
  return [
    ...props.project.tiers.filter((t) => photo.tierIds.includes(t.id)).map((t) => t.name),
    ...props.project.partners.filter((p) => photo.partnerIds.includes(p.id)).map((p) => p.name),
  ].join(', ') || 'Wszystkie raporty'
}

function edit(photo: Photo) {
  if (blocked.value) return
  router.push({
    path: `/projects/${props.project.id}/photos/${photo.id}/edit`,
    query: { from: props.returnTo },
  })
}

/** Hide the photo from reports (or bring it back) without losing its tags. */
async function toggleExcluded(photo: Photo) {
  if (blocked.value) return
  const exclude = photo.excluded !== 1
  saving.value = true
  emit('busy', true)
  error.value = ''
  notice.value = ''
  try {
    const updated = await api.tagPhoto(props.project.id, photo.id, { excluded: exclude })
    emit('update:photos', props.photos.map((p) => p.id === updated.id ? updated : p))
    emit('changed')
    notice.value = exclude
      ? `Zdjęcie „${photo.original_name}” zostanie pominięte w raportach. Tagi zostały zachowane.`
      : updated.category === null
        ? `Przywrócono zdjęcie „${photo.original_name}”. Nie ma jeszcze typu — pojawi się ponownie w tagowaniu.`
        : `Przywrócono zdjęcie „${photo.original_name}” do raportów.`
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    saving.value = false
    emit('busy', false)
  }
}

async function remove(photo: Photo) {
  if (blocked.value) return
  if (!confirm(`Usunąć zdjęcie „${photo.original_name}” z projektu? Nie będzie uwzględnione w kolejnych raportach. Tej operacji nie można cofnąć.`)) return
  saving.value = true
  emit('busy', true)
  error.value = ''
  notice.value = ''
  try {
    await api.deletePhoto(props.project.id, photo.id)
    emit('update:photos', props.photos.filter((p) => p.id !== photo.id))
    emit('changed')
    notice.value = `Usunięto zdjęcie „${photo.original_name}”.`
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    saving.value = false
    emit('busy', false)
  }
}
</script>

<template>
  <section class="card stack" aria-label="Przegląd zdjęć">
    <h2>Przegląd zdjęć</h2>
    <p class="muted intro">Przed wygenerowaniem raportu możesz edytować zdjęcia (tagi, obrót), pominąć je w raportach (bez utraty tagów) lub usunąć z projektu.</p>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <p v-if="notice" class="ok" role="status">{{ notice }}</p>
    <div v-if="photos.length" class="thumbs">
      <article v-for="photo in photos" :id="`photo-${photo.id}`" :key="photo.id" class="thumb"
        :class="{ done: photo.category !== null, skipped: photo.excluded === 1, focused: photo.id === focusId }">
        <button type="button" class="thumb-open" :disabled="blocked" :aria-label="`Edytuj: ${photo.original_name}`" @click="edit(photo)">
          <img :src="`${api.photoUrl(project.id, photo.id, 'thumb', photoVersion(photo))}&t=${cacheKey || 0}`"
            :alt="photo.original_name" loading="lazy" decoding="async" />
        </button>
        <div class="meta stack">
          <strong class="filename" :title="photo.original_name">{{ photo.original_name }}</strong>
          <span class="photo-tag">{{ categoryLabel(photo) }}</span>
          <span v-if="photo.category !== null" class="muted">{{ assignments(photo) }}</span>
          <div class="row actions">
            <button class="btn secondary" :disabled="blocked" :aria-label="`Edytuj: ${photo.original_name}`" @click="edit(photo)">Edytuj</button>
            <button class="btn secondary" :disabled="blocked"
              :aria-label="`${photo.excluded === 1 ? 'Przywróć' : 'Pomiń w raporcie'}: ${photo.original_name}`"
              :title="photo.excluded === 1 ? 'Przywróć zdjęcie do raportów' : 'Nie używaj tego zdjęcia w raportach (plik i tagi zostają)'"
              @click="toggleExcluded(photo)">{{ photo.excluded === 1 ? 'Przywróć' : 'Pomiń' }}</button>
            <button class="btn danger" :disabled="blocked" :aria-label="`Usuń: ${photo.original_name}`"
              title="Usuń plik zdjęcia z projektu" @click="remove(photo)">Usuń</button>
          </div>
        </div>
      </article>
    </div>
    <p v-else class="muted">Brak zdjęć.</p>
  </section>
</template>

<style scoped>
h2, .intro, .filename { margin: 0; }
h2 { font-size: 1.2rem; }
.thumbs { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 220px), 1fr)); gap: 0.75rem; }
.thumb { border: 2px solid var(--line); border-radius: 10px; overflow: hidden; background: #faf8f5; display: flex; flex-direction: column; }
.thumb.done { border-color: var(--ok); }
.thumb.skipped { border-color: var(--muted); }
.thumb.focused { box-shadow: 0 0 0 3px var(--accent-soft); border-color: var(--accent); }
.thumb.skipped .thumb-open img { opacity: 0.55; }
.thumb-open { display: block; padding: 0; border: 0; background: none; cursor: pointer; }
.thumb-open:disabled { cursor: default; }
.thumb-open img { display: block; width: 100%; aspect-ratio: 16 / 10; object-fit: cover; background: #e8e4de; }
.meta { padding: 0.7rem; font-size: 0.85rem; flex: 1; gap: 0.5rem; overflow-wrap: anywhere; }
.filename { overflow-wrap: anywhere; }
.photo-tag { font-weight: 600; }
.actions { margin-top: auto; gap: 0.4rem; padding-top: 0.3rem; }
.actions .btn { padding: 0.4rem 0.65rem; font-size: 0.85rem; }
</style>
