<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { api, type Category, type Photo, type Project } from '../api'
import PhotoStage from '../components/PhotoStage.vue'
import PhotoTagControls from '../components/PhotoTagControls.vue'

const route = useRoute()
const router = useRouter()
const id = computed(() => route.params.id as string)

const project = ref<Project | null>(null)
const categories = ref<Category[]>([])
const current = ref<Photo | null>(null)
const total = ref(0)
const tagged = ref(0)
const remaining = ref(0)
const error = ref('')
const saving = ref(false)

const category = ref<number | null>(null)
const partnerIds = ref<string[]>([])
const tierIds = ref<string[]>([])
const rotation = ref(0)

const editSrc = computed(() =>
  current.value ? api.photoUrl(id.value, current.value.id, 'edit') : '',
)

async function loadMeta() {
  ;[project.value, categories.value] = await Promise.all([
    api.getProject(id.value),
    api.categories(),
  ])
}

/** Warm the server and browser cache, so the next photo shows up immediately. */
function preload(photoId: string | null) {
  if (!photoId) return
  const img = new Image()
  img.src = api.photoUrl(id.value, photoId, 'edit')
}

/**
 * Consecutive photos usually show the same kind of thing, so the photo type
 * stays selected between photos. Companies and tiers are cleared, because
 * un-ticking several of them would take longer than ticking them again.
 */
async function loadNext(opts: { keepCategory?: boolean } = {}) {
  error.value = ''
  const res = await api.nextUntagged(id.value)
  total.value = res.total
  tagged.value = res.tagged
  remaining.value = res.remaining
  current.value = res.next
  if (!opts.keepCategory) category.value = null
  partnerIds.value = []
  tierIds.value = []
  rotation.value = res.next?.rotation ?? 0
  preload(res.upcomingId)
}

async function saveAndNext() {
  if (!current.value || category.value === null) {
    error.value = 'Wybierz typ zdjęcia'
    return
  }
  saving.value = true
  error.value = ''
  try {
    await api.tagPhoto(id.value, current.value.id, {
      category: category.value,
      excluded: false,
      partnerIds: partnerIds.value,
      tierIds: tierIds.value,
      rotation: rotation.value,
    })
    await loadNext({ keepCategory: true })
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    saving.value = false
  }
}

async function skip() {
  if (!current.value) return
  saving.value = true
  error.value = ''
  try {
    await api.tagPhoto(id.value, current.value.id, { excluded: true })
    await loadNext({ keepCategory: true })
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    saving.value = false
  }
}

onMounted(async () => {
  await loadMeta()
  await loadNext()
})
watch(id, async () => {
  await loadMeta()
  await loadNext()
})
</script>

<template>
  <div v-if="project" class="tag-page">
    <div class="tag-head">
      <div>
        <h1>Tagowanie</h1>
        <p class="subtitle">
          Postęp: {{ tagged }} / {{ total }}
          <span v-if="remaining">· pozostało {{ remaining }}</span>
        </p>
      </div>
      <button class="btn secondary" @click="router.push(`/projects/${id}/photos`)">
        ← Zdjęcia
      </button>
    </div>

    <div v-if="current" class="tag-layout">
      <div class="viewer card stack">
        <div class="viewer-head">
          <p class="filename">{{ current.original_name }}</p>
          <div class="row tools" aria-label="Obracanie zdjęcia">
            <button type="button" class="btn secondary" title="Obróć w lewo" @click="rotation = (rotation + 270) % 360">↶</button>
            <button type="button" class="btn secondary" title="Obróć w prawo" @click="rotation = (rotation + 90) % 360">↷</button>
          </div>
        </div>
        <PhotoStage :src="editSrc" :rotation="rotation" />
      </div>

      <aside class="controls stack">
        <PhotoTagControls
          v-model:category="category"
          v-model:partner-ids="partnerIds"
          v-model:tier-ids="tierIds"
          :project="project"
          :categories="categories"
          :disabled="saving"
        />

        <p v-if="error" class="error">{{ error }}</p>
        <div class="row actions">
          <button class="btn secondary" :disabled="saving" @click="skip">
            Pomiń (nie używaj)
          </button>
          <button class="btn accent" :disabled="saving" @click="saveAndNext">
            Zapisz i dalej
          </button>
        </div>
      </aside>
    </div>

    <div v-else class="card stack">
      <p class="ok" style="margin: 0">Wszystkie zdjęcia otagowane.</p>
      <p class="muted" style="margin: 0">Na ekranie generowania możesz jeszcze przejrzeć zdjęcia, zmienić tagi, przyciąć je lub pominąć.</p>
      <button class="btn accent" @click="router.push(`/projects/${id}/generate`)">
        Przejdź do generowania →
      </button>
    </div>
  </div>
  <p v-else class="muted">Ładowanie…</p>
</template>

<style scoped>
.tag-page {
  width: min(1400px, calc(100vw - 1.5rem));
  margin: 0 auto;
}
.tag-head {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 1rem;
  margin-bottom: 0.75rem;
}
.tag-head h1 {
  margin-bottom: 0.2rem;
}
.tag-head .subtitle {
  margin-bottom: 0;
}
.tag-layout {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(280px, 340px);
  gap: 1rem;
  align-items: start;
}
.viewer {
  padding: 0.75rem;
  gap: 0.5rem;
}
.viewer-head {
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
}
.tools .btn {
  padding: 0.35rem 0.65rem;
}
.controls {
  position: sticky;
  top: 4.5rem;
  max-height: calc(100vh - 5.5rem);
  overflow: auto;
}
.actions {
  position: sticky;
  bottom: 0;
  background: var(--bg);
  padding: 0.25rem 0;
}
@media (max-width: 960px) {
  .tag-layout {
    grid-template-columns: 1fr;
  }
  .controls {
    position: static;
    max-height: none;
  }
}
</style>
