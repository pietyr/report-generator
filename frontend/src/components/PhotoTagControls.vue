<script setup lang="ts">
import type { Category, Project } from '../api'

defineProps<{
  project: Project
  categories: Category[]
  disabled?: boolean
}>()

const category = defineModel<number | null>('category', { required: true })
const partnerIds = defineModel<string[]>('partnerIds', { required: true })
const tierIds = defineModel<string[]>('tierIds', { required: true })

function toggle(list: string[], value: string) {
  return list.includes(value) ? list.filter((v) => v !== value) : [...list, value]
}
</script>

<template>
  <fieldset class="tag-controls stack" :disabled="disabled">
    <div class="card stack">
      <strong>Typ zdjęcia</strong>
      <div class="cats">
        <label v-for="c in categories" :key="c.id" class="cat">
          <input v-model="category" type="radio" :value="c.id" />
          <span>{{ c.id }}. {{ c.label }}</span>
        </label>
      </div>
    </div>

    <div class="card stack">
      <strong>Stopnie partnerstwa (zbiorcze)</strong>
      <div class="chips">
        <button
          v-for="t in project.tiers"
          :key="t.id"
          type="button"
          class="chip"
          :class="{ on: tierIds.includes(t.id) }"
          :aria-pressed="tierIds.includes(t.id)"
          @click="tierIds = toggle(tierIds, t.id)"
        >
          {{ t.name }}
        </button>
      </div>
      <strong>Firmy</strong>
      <div class="chips">
        <button
          v-for="p in project.partners"
          :key="p.id"
          type="button"
          class="chip"
          :class="{ on: partnerIds.includes(p.id) }"
          :aria-pressed="partnerIds.includes(p.id)"
          @click="partnerIds = toggle(partnerIds, p.id)"
        >
          {{ p.name }}
        </button>
      </div>
      <p class="muted hint">
        Bez wyboru = zdjęcie globalne (we wszystkich raportach). Wybranie
        samego stopnia, bez firmy, utworzy też osobny raport tego stopnia.
      </p>
    </div>
  </fieldset>
</template>

<style scoped>
.tag-controls {
  min-width: 0;
  margin: 0;
  padding: 0;
  border: 0;
}
.tag-controls:disabled {
  opacity: 0.6;
}
.tag-controls .card + .card {
  margin-top: 0;
}
.cats {
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
}
.cat {
  display: flex;
  gap: 0.5rem;
  align-items: flex-start;
  font-size: 0.92rem;
  cursor: pointer;
}
.chips {
  display: flex;
  flex-wrap: wrap;
  gap: 0.4rem;
}
.chip {
  border: 1px solid var(--line);
  background: #fff;
  border-radius: 999px;
  padding: 0.35rem 0.75rem;
  cursor: pointer;
  font-size: 0.85rem;
}
.chip.on {
  background: var(--accent-soft);
  border-color: var(--accent);
  color: var(--accent);
  font-weight: 600;
}
.hint {
  margin: 0;
  font-size: 0.85rem;
}
</style>
