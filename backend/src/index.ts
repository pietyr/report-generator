import Fastify from 'fastify'
import cors from '@fastify/cors'
import multipart from '@fastify/multipart'
import fastifyStatic from '@fastify/static'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { db, DATA_DIR, projectDir, UPLOADS_DIR, withTransaction } from './db.js'
import {
  defaultStats,
  PHOTO_CATEGORIES,
  type PhotoRow,
  type StatsContent,
} from './types.js'
import { extractTemplateBackground } from './template.js'
import { generateReportsZip, isGenerating } from './generate.js'
import { getJob, startGenerateJob } from './jobs.js'
import { isReportCompression } from './reportCompression.js'
import { heicToJpeg, isHeic } from './heic.js'
import { parseEdits, readEdits, rotateEdits, type PhotoEdits } from './edits.js'
import {
  preparePhotoDerivatives,
  resolveEditVariant,
  resolvePhotoVariant,
  removePhotoFiles,
  removeStaleEditedFiles,
  withImageQueue,
  type PhotoVariant,
} from './images.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PORT = Number(process.env.PORT || 3000)
const isProd = process.env.NODE_ENV === 'production'

const app = Fastify({
  logger: true,
  bodyLimit: 512 * 1024 * 1024,
  requestTimeout: 0,
  connectionTimeout: 0,
})

await app.register(cors, { origin: true })
await app.register(multipart, {
  limits: { fileSize: 100 * 1024 * 1024, files: 500 },
})

app.get('/api/health', async () => ({ ok: true }))

app.get('/api/categories', async () => PHOTO_CATEGORIES)

// ——— Projects ———

app.get('/api/projects', async () => {
  const rows = db
    .prepare(
      `SELECT p.*,
        (SELECT COUNT(*) FROM photos ph WHERE ph.project_id = p.id) AS photo_count,
        (SELECT COUNT(*) FROM photos ph WHERE ph.project_id = p.id AND (ph.category IS NOT NULL OR ph.excluded = 1)) AS tagged_count,
        (SELECT COUNT(*) FROM partners pr WHERE pr.project_id = p.id) AS partner_count
       FROM projects p ORDER BY p.updated_at DESC`,
    )
    .all()
  return (rows as Record<string, unknown>[]).map((r) => ({
    ...r,
    stats: JSON.parse(String(r.stats_json)),
  }))
})

app.post<{ Body: { name?: string } }>('/api/projects', async (req, reply) => {
  const name = (req.body?.name || '').trim() || 'Nowa konferencja'
  const id = randomUUID()
  const now = new Date().toISOString()
  const stats = defaultStats()
  db.prepare(
    `INSERT INTO projects (id, name, event_url, template_path, background_path, stats_json, created_at, updated_at)
     VALUES (?, ?, '', NULL, NULL, ?, ?, ?)`,
  ).run(id, name, JSON.stringify(stats), now, now)
  projectDir(id)
  reply.code(201)
  return getProject(id)
})

function getProject(id: string) {
  const row = db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined
  if (!row) return null
  const tiers = db
    .prepare(
      'SELECT * FROM tiers WHERE project_id = ? ORDER BY sort_order ASC, name ASC',
    )
    .all(id)
  const partners = db
    .prepare('SELECT * FROM partners WHERE project_id = ? ORDER BY name ASC')
    .all(id)
  const photoStats = db
    .prepare(
      `SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN category IS NOT NULL OR excluded = 1 THEN 1 ELSE 0 END) AS tagged
       FROM photos WHERE project_id = ?`,
    )
    .get(id) as { total: number; tagged: number }
  return {
    ...row,
    stats: JSON.parse(String(row.stats_json)),
    tiers,
    partners,
    photo_total: photoStats.total,
    photo_tagged: photoStats.tagged,
  }
}

app.get<{ Params: { id: string } }>('/api/projects/:id', async (req, reply) => {
  const project = getProject(req.params.id)
  if (!project) return reply.code(404).send({ error: 'Nie znaleziono' })
  return project
})

app.patch<{
  Params: { id: string }
  Body: { name?: string; event_url?: string; stats?: StatsContent }
}>('/api/projects/:id', async (req, reply) => {
  const existing = db
    .prepare('SELECT * FROM projects WHERE id = ?')
    .get(req.params.id)
  if (!existing) return reply.code(404).send({ error: 'Nie znaleziono' })

  const name = req.body.name
  const event_url = req.body.event_url
  const stats = req.body.stats
  const now = new Date().toISOString()

  if (name !== undefined) {
    db.prepare('UPDATE projects SET name = ?, updated_at = ? WHERE id = ?').run(
      name.trim(),
      now,
      req.params.id,
    )
  }
  if (event_url !== undefined) {
    db.prepare(
      'UPDATE projects SET event_url = ?, updated_at = ? WHERE id = ?',
    ).run(event_url.trim(), now, req.params.id)
  }
  if (stats !== undefined) {
    db.prepare(
      'UPDATE projects SET stats_json = ?, updated_at = ? WHERE id = ?',
    ).run(JSON.stringify(stats), now, req.params.id)
  }
  return getProject(req.params.id)
})

app.delete<{ Params: { id: string } }>('/api/projects/:id', async (req, reply) => {
  const existing = db
    .prepare('SELECT * FROM projects WHERE id = ?')
    .get(req.params.id)
  if (!existing) return reply.code(404).send({ error: 'Nie znaleziono' })
  db.prepare('DELETE FROM projects WHERE id = ?').run(req.params.id)
  const dir = path.join(UPLOADS_DIR, req.params.id)
  fs.rmSync(dir, { recursive: true, force: true })
  return { ok: true }
})

app.post<{ Params: { id: string } }>(
  '/api/projects/:id/template',
  async (req, reply) => {
    const existing = db
      .prepare('SELECT * FROM projects WHERE id = ?')
      .get(req.params.id)
    if (!existing) return reply.code(404).send({ error: 'Nie znaleziono' })

    const file = await req.file()
    if (!file) return reply.code(400).send({ error: 'Brak pliku' })

    const dir = projectDir(req.params.id)
    const templatePath = path.join(dir, 'template.pptx')
    const buf = await file.toBuffer()
    fs.writeFileSync(templatePath, buf)

    let backgroundPath: string | null = null
    let templateWarning: string | undefined
    try {
      const bgBase = path.join(dir, 'background')
      backgroundPath = extractTemplateBackground(templatePath, bgBase).backgroundPath
    } catch (err) {
      // Empty / plain PPTX without media is allowed — event/stats slides use white bg
      templateWarning =
        err instanceof Error
          ? err.message
          : 'Nie udało się wyodrębnić tła z szablonu'
      req.log.warn({ err }, 'template without extractable background')
      // Clear any previous background file for this project
      for (const f of fs.readdirSync(dir)) {
        if (f.startsWith('background')) {
          fs.rmSync(path.join(dir, f), { force: true })
        }
      }
    }

    const now = new Date().toISOString()
    db.prepare(
      `UPDATE projects SET template_path = ?, background_path = ?, updated_at = ? WHERE id = ?`,
    ).run(templatePath, backgroundPath, now, req.params.id)

    const result = getProject(req.params.id)
    return templateWarning ? { ...result, template_warning: templateWarning } : result
  },
)

// ——— Tiers & Partners ———

function normalizeImportedName(value: unknown) {
  return typeof value === 'string' ? value.normalize('NFC').trim().replace(/\s+/g, ' ') : ''
}

app.post<{
  Params: { id: string }
  Body: { tiers?: unknown } | null
}>('/api/projects/:id/partners/import', async (req, reply) => {
  const projectId = req.params.id
  if (!db.prepare('SELECT id FROM projects WHERE id = ?').get(projectId)) {
    return reply.code(404).send({ error: 'Nie znaleziono' })
  }

  const input = req.body?.tiers
  if (!Array.isArray(input) || input.length === 0) {
    return reply.code(400).send({ error: 'Podaj co najmniej jeden stopień partnerstwa.' })
  }

  const importedTiers: { name: string; partners: string[] }[] = []
  for (const tier of input) {
    const { name: rawName, partners: rawPartners } = (tier ?? {}) as {
      name?: unknown
      partners?: unknown
    }
    const name = normalizeImportedName(rawName)
    if (!name || !Array.isArray(rawPartners)) {
      return reply.code(400).send({ error: 'Każdy stopień wymaga nazwy i listy firm.' })
    }
    const partners = rawPartners.map(normalizeImportedName)
    if (partners.some((partner) => !partner)) {
      return reply.code(400).send({ error: 'Każda firma wymaga nazwy.' })
    }
    importedTiers.push({ name, partners })
  }

  let addedTiers = 0
  let addedPartners = 0
  withTransaction(() => {
    const tiers = db
      .prepare('SELECT id, name, sort_order FROM tiers WHERE project_id = ? ORDER BY sort_order, name, id')
      .all(projectId) as { id: string; name: string; sort_order: number }[]
    let nextSortOrder = (tiers.at(-1)?.sort_order ?? -1) + 1
    const tiersByName = new Map<string, string>()
    for (const tier of tiers) {
      const key = normalizeImportedName(tier.name).toLowerCase()
      if (!tiersByName.has(key)) tiersByName.set(key, tier.id)
    }

    const partnerNamesByTier = new Map<string, Set<string>>()
    const partners = db
      .prepare('SELECT tier_id, name FROM partners WHERE project_id = ?')
      .all(projectId) as { tier_id: string; name: string }[]
    for (const partner of partners) {
      const names = partnerNamesByTier.get(partner.tier_id) ?? new Set<string>()
      names.add(normalizeImportedName(partner.name).toLowerCase())
      partnerNamesByTier.set(partner.tier_id, names)
    }

    const insertTier = db.prepare(
      'INSERT INTO tiers (id, project_id, name, sort_order) VALUES (?, ?, ?, ?)',
    )
    const insertPartner = db.prepare(
      'INSERT INTO partners (id, project_id, tier_id, name) VALUES (?, ?, ?, ?)',
    )
    for (const tier of importedTiers) {
      const key = tier.name.toLowerCase()
      let tierId = tiersByName.get(key)
      if (tierId === undefined) {
        tierId = randomUUID()
        insertTier.run(tierId, projectId, tier.name, nextSortOrder++)
        tiersByName.set(key, tierId)
        addedTiers++
      }

      const names = partnerNamesByTier.get(tierId) ?? new Set<string>()
      partnerNamesByTier.set(tierId, names)
      for (const name of tier.partners) {
        const partnerKey = name.toLowerCase()
        if (names.has(partnerKey)) continue
        insertPartner.run(randomUUID(), projectId, tierId, name)
        names.add(partnerKey)
        addedPartners++
      }
    }

    if (addedTiers || addedPartners) touch(projectId)
  })

  return { project: getProject(projectId), addedTiers, addedPartners }
})

app.put<{
  Params: { id: string }
  Body: {
    tiers: { id?: string; name: string; sort_order: number }[]
    partners: { id?: string; tier_id: string; name: string; tier_temp_id?: string }[]
  }
}>('/api/projects/:id/partners', async (req, reply) => {
  const project = db
    .prepare('SELECT id FROM projects WHERE id = ?')
    .get(req.params.id)
  if (!project) return reply.code(404).send({ error: 'Nie znaleziono' })

  const tiersInput = req.body.tiers || []
  const partnersInput = req.body.partners || []

  const replace = () => {
    // Clear photo links that would dangle — delete partners/tiers cascade via FK
    // but photo_partners/photo_tiers reference them. Safer: delete all partners & tiers
    // after clearing junction tables for this project's photos.
    const photoIds = (
      db
        .prepare('SELECT id FROM photos WHERE project_id = ?')
        .all(req.params.id) as { id: string }[]
    ).map((p) => p.id)

    if (photoIds.length) {
      const placeholders = photoIds.map(() => '?').join(',')
      db.prepare(
        `DELETE FROM photo_partners WHERE photo_id IN (${placeholders})`,
      ).run(...photoIds)
      db.prepare(
        `DELETE FROM photo_tiers WHERE photo_id IN (${placeholders})`,
      ).run(...photoIds)
    }

    db.prepare('DELETE FROM partners WHERE project_id = ?').run(req.params.id)
    db.prepare('DELETE FROM tiers WHERE project_id = ?').run(req.params.id)

    const tierIdMap = new Map<string, string>()

    for (const [i, t] of tiersInput.entries()) {
      const id = t.id && !t.id.startsWith('temp-') ? t.id : randomUUID()
      const tempKey = t.id || `idx-${i}`
      tierIdMap.set(tempKey, id)
      db.prepare(
        `INSERT INTO tiers (id, project_id, name, sort_order) VALUES (?, ?, ?, ?)`,
      ).run(id, req.params.id, t.name.trim(), t.sort_order ?? i)
    }

    for (const p of partnersInput) {
      let tierId = p.tier_id
      if (tierId.startsWith('temp-') || tierIdMap.has(tierId)) {
        tierId = tierIdMap.get(tierId) || tierIdMap.get(p.tier_temp_id || '') || tierId
      }
      // Also resolve via temp map if client sent temp tier ids
      if (!db.prepare('SELECT id FROM tiers WHERE id = ?').get(tierId)) {
        const mapped = tierIdMap.get(p.tier_id)
        if (mapped) tierId = mapped
      }
      const id = p.id && !p.id.startsWith('temp-') ? p.id : randomUUID()
      db.prepare(
        `INSERT INTO partners (id, project_id, tier_id, name) VALUES (?, ?, ?, ?)`,
      ).run(id, req.params.id, tierId, p.name.trim())
    }

    db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(
      new Date().toISOString(),
      req.params.id,
    )
  }

  try {
    withTransaction(replace)
  } catch (err) {
    return reply
      .code(400)
      .send({ error: err instanceof Error ? err.message : String(err) })
  }

  return getProject(req.params.id)
})

// Simpler tier/partner endpoints for incremental UI

app.post<{
  Params: { id: string }
  Body: { name: string }
}>('/api/projects/:id/tiers', async (req, reply) => {
  if (!db.prepare('SELECT id FROM projects WHERE id = ?').get(req.params.id)) {
    return reply.code(404).send({ error: 'Nie znaleziono' })
  }
  const max = db
    .prepare(
      'SELECT COALESCE(MAX(sort_order), -1) AS m FROM tiers WHERE project_id = ?',
    )
    .get(req.params.id) as { m: number }
  const id = randomUUID()
  db.prepare(
    `INSERT INTO tiers (id, project_id, name, sort_order) VALUES (?, ?, ?, ?)`,
  ).run(id, req.params.id, req.body.name.trim(), max.m + 1)
  touch(req.params.id)
  return getProject(req.params.id)
})

app.patch<{
  Params: { id: string; tierId: string }
  Body: { name?: string; sort_order?: number }
}>('/api/projects/:id/tiers/:tierId', async (req, reply) => {
  const tier = db
    .prepare('SELECT * FROM tiers WHERE id = ? AND project_id = ?')
    .get(req.params.tierId, req.params.id)
  if (!tier) return reply.code(404).send({ error: 'Nie znaleziono' })
  if (req.body.name !== undefined) {
    db.prepare('UPDATE tiers SET name = ? WHERE id = ?').run(
      req.body.name.trim(),
      req.params.tierId,
    )
  }
  if (req.body.sort_order !== undefined) {
    db.prepare('UPDATE tiers SET sort_order = ? WHERE id = ?').run(
      req.body.sort_order,
      req.params.tierId,
    )
  }
  touch(req.params.id)
  return getProject(req.params.id)
})

app.delete<{ Params: { id: string; tierId: string } }>(
  '/api/projects/:id/tiers/:tierId',
  async (req, reply) => {
    const tier = db
      .prepare('SELECT * FROM tiers WHERE id = ? AND project_id = ?')
      .get(req.params.tierId, req.params.id)
    if (!tier) return reply.code(404).send({ error: 'Nie znaleziono' })
    db.prepare('DELETE FROM partners WHERE tier_id = ?').run(req.params.tierId)
    db.prepare('DELETE FROM photo_tiers WHERE tier_id = ?').run(req.params.tierId)
    db.prepare('DELETE FROM tiers WHERE id = ?').run(req.params.tierId)
    touch(req.params.id)
    return getProject(req.params.id)
  },
)

app.post<{
  Params: { id: string }
  Body: { name: string; tier_id: string }
}>('/api/projects/:id/partners-item', async (req, reply) => {
  if (!db.prepare('SELECT id FROM projects WHERE id = ?').get(req.params.id)) {
    return reply.code(404).send({ error: 'Nie znaleziono' })
  }
  const tier = db
    .prepare('SELECT * FROM tiers WHERE id = ? AND project_id = ?')
    .get(req.body.tier_id, req.params.id)
  if (!tier) return reply.code(400).send({ error: 'Nieprawidłowy stopień' })
  const id = randomUUID()
  db.prepare(
    `INSERT INTO partners (id, project_id, tier_id, name) VALUES (?, ?, ?, ?)`,
  ).run(id, req.params.id, req.body.tier_id, req.body.name.trim())
  touch(req.params.id)
  return getProject(req.params.id)
})

app.patch<{
  Params: { id: string; partnerId: string }
  Body: { name?: string; tier_id?: string }
}>('/api/projects/:id/partners-item/:partnerId', async (req, reply) => {
  const partner = db
    .prepare('SELECT * FROM partners WHERE id = ? AND project_id = ?')
    .get(req.params.partnerId, req.params.id)
  if (!partner) return reply.code(404).send({ error: 'Nie znaleziono' })
  if (req.body.name !== undefined) {
    db.prepare('UPDATE partners SET name = ? WHERE id = ?').run(
      req.body.name.trim(),
      req.params.partnerId,
    )
  }
  if (req.body.tier_id !== undefined) {
    db.prepare('UPDATE partners SET tier_id = ? WHERE id = ?').run(
      req.body.tier_id,
      req.params.partnerId,
    )
  }
  touch(req.params.id)
  return getProject(req.params.id)
})

app.delete<{ Params: { id: string; partnerId: string } }>(
  '/api/projects/:id/partners-item/:partnerId',
  async (req, reply) => {
    const partner = db
      .prepare('SELECT * FROM partners WHERE id = ? AND project_id = ?')
      .get(req.params.partnerId, req.params.id)
    if (!partner) return reply.code(404).send({ error: 'Nie znaleziono' })
    db.prepare('DELETE FROM photo_partners WHERE partner_id = ?').run(
      req.params.partnerId,
    )
    db.prepare('DELETE FROM partners WHERE id = ?').run(req.params.partnerId)
    touch(req.params.id)
    return getProject(req.params.id)
  },
)

app.put<{
  Params: { id: string }
  Body: { order: string[] }
}>('/api/projects/:id/tiers/reorder', async (req, reply) => {
  const order = req.body.order || []
  withTransaction(() => {
    order.forEach((tierId, i) => {
      db.prepare(
        'UPDATE tiers SET sort_order = ? WHERE id = ? AND project_id = ?',
      ).run(i, tierId, req.params.id)
    })
  })
  touch(req.params.id)
  return getProject(req.params.id)
})

function touch(projectId: string) {
  db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(
    new Date().toISOString(),
    projectId,
  )
}

// ——— Photos ———

app.get<{ Params: { id: string } }>(
  '/api/projects/:id/photos',
  async (req, reply) => {
    if (!db.prepare('SELECT id FROM projects WHERE id = ?').get(req.params.id)) {
      return reply.code(404).send({ error: 'Nie znaleziono' })
    }
    const photos = db
      .prepare(
        `SELECT * FROM photos WHERE project_id = ? ORDER BY original_name COLLATE NOCASE`,
      )
      .all(req.params.id) as {
      id: string
      original_name: string
      path: string
      category: number | null
      excluded: number
    }[]

    const withLinks = photos.map((p) => {
      const partnerIds = (
        db
          .prepare('SELECT partner_id FROM photo_partners WHERE photo_id = ?')
          .all(p.id) as { partner_id: string }[]
      ).map((r) => r.partner_id)
      const tierIds = (
        db
          .prepare('SELECT tier_id FROM photo_tiers WHERE photo_id = ?')
          .all(p.id) as { tier_id: string }[]
      ).map((r) => r.tier_id)
      return { ...p, partnerIds, tierIds }
    })

    withLinks.sort((a, b) =>
      a.original_name.localeCompare(b.original_name, undefined, {
        numeric: true,
        sensitivity: 'base',
      }),
    )
    return withLinks
  },
)

app.post<{ Params: { id: string } }>(
  '/api/projects/:id/photos',
  async (req, reply) => {
    if (!db.prepare('SELECT id FROM projects WHERE id = ?').get(req.params.id)) {
      return reply.code(404).send({ error: 'Nie znaleziono' })
    }
    const dir = path.join(projectDir(req.params.id), 'photos')
    fs.mkdirSync(dir, { recursive: true })

    const parts = req.files()
    const created: string[] = []
    const errors: string[] = []
    for await (const part of parts) {
      if (!part.file) continue
      const id = randomUUID()
      const originalName = part.filename || `${id}.jpg`
      let buf = await part.toBuffer()
      let ext = path.extname(originalName) || '.jpg'

      try {
        await withImageQueue(async () => {
          if (isHeic(originalName, buf)) {
            buf = await heicToJpeg(buf)
            ext = '.jpg'
          }
          const filename = `${id}${ext.toLowerCase()}`
          const dest = path.join(dir, filename)
          fs.writeFileSync(dest, buf)
          // Pass stored filename (not original HEIC name) so derivatives don't re-decode
          const prepared = await preparePhotoDerivatives(dest, filename)
          const relative = path.relative(projectDir(req.params.id), prepared.source)
          db.prepare(
            `INSERT INTO photos (id, project_id, path, original_name, category, excluded, tagged_at, created_at)
             VALUES (?, ?, ?, ?, NULL, 0, NULL, ?)`,
          ).run(
            id,
            req.params.id,
            relative,
            originalName,
            new Date().toISOString(),
          )
          created.push(id)
        })
      } catch (err) {
        req.log.error({ err, originalName }, 'photo upload failed')
        errors.push(
          `${originalName}: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }
    touch(req.params.id)
    reply.code(201)
    return {
      uploaded: created.length,
      ids: created,
      errors: errors.length ? errors : undefined,
    }
  },
)

/** Sequentially convert HEIC + build thumbs/previews for all photos (avoids browser stampede). */
app.post<{ Params: { id: string } }>(
  '/api/projects/:id/photos/prepare',
  async (req, reply) => {
    if (!db.prepare('SELECT id FROM projects WHERE id = ?').get(req.params.id)) {
      return reply.code(404).send({ error: 'Nie znaleziono' })
    }
    const photos = db
      .prepare('SELECT id, path, original_name, rotation, edits_json FROM photos WHERE project_id = ?')
      .all(req.params.id) as {
      id: string
      path: string
      original_name: string
      rotation: number
      edits_json: string | null
    }[]

    let done = 0
    const errors: string[] = []
    for (const photo of photos) {
      try {
        await withImageQueue(async () => {
          const abs = path.join(projectDir(req.params.id), photo.path)
          if (!fs.existsSync(abs)) {
            throw new Error('Brak pliku na dysku')
          }
          const prepared = await preparePhotoDerivatives(
            abs,
            photo.original_name,
            photo.rotation,
            readEdits(photo.edits_json),
          )
          const relative = path.relative(projectDir(req.params.id), prepared.source)
          if (relative !== photo.path) {
            db.prepare('UPDATE photos SET path = ? WHERE id = ?').run(
              relative,
              photo.id,
            )
          }
        })
      } catch (err) {
        errors.push(
          `${photo.original_name}: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
      done += 1
    }
    touch(req.params.id)
    return { total: photos.length, done, errors }
  },
)

app.get<{
  Params: { id: string; photoId: string }
  Querystring: { size?: string }
}>('/api/projects/:id/photos/:photoId/file', async (req, reply) => {
  const photo = db
    .prepare('SELECT * FROM photos WHERE id = ? AND project_id = ?')
    .get(req.params.photoId, req.params.id) as
    | {
        id: string
        path: string
        original_name: string
        rotation: number
        edits_json: string | null
      }
    | undefined
  if (!photo) return reply.code(404).send({ error: 'Nie znaleziono' })
  const abs = path.join(projectDir(req.params.id), photo.path)
  if (!fs.existsSync(abs)) return reply.code(404).send({ error: 'Brak pliku' })

  const raw = (req.query.size || 'preview').toLowerCase()
  const size: PhotoVariant =
    raw === 'thumb' || raw === 'full' || raw === 'edit' ? raw : 'preview'

  try {
    const resolved =
      size === 'edit'
        ? await resolveEditVariant(abs, photo.original_name)
        : await resolvePhotoVariant(
            abs,
            photo.original_name,
            size,
            photo.rotation,
            readEdits(photo.edits_json),
          )
    if (resolved.fullPath !== abs) {
      const jpegRel = path.relative(
        projectDir(req.params.id),
        resolved.fullPath,
      )
      db.prepare('UPDATE photos SET path = ? WHERE id = ?').run(
        jpegRel,
        photo.id,
      )
    }
    reply.header('Cache-Control', 'public, max-age=86400')
    reply.type(path.extname(resolved.path).toLowerCase() === '.png' ? 'image/png' : 'image/jpeg')
    return reply.send(fs.createReadStream(resolved.path))
  } catch (err) {
    req.log.error(err)
    return reply.code(415).send({
      error: `Nie udało się przygotować podglądu: ${err instanceof Error ? err.message : String(err)}`,
    })
  }
})

app.get<{ Params: { id: string } }>(
  '/api/projects/:id/background',
  async (req, reply) => {
    const project = db
      .prepare('SELECT background_path FROM projects WHERE id = ?')
      .get(req.params.id) as { background_path: string | null } | undefined
    if (!project?.background_path || !fs.existsSync(project.background_path)) {
      return reply.code(404).send({ error: 'Brak tła' })
    }
    const ext = path.extname(project.background_path).toLowerCase()
    reply.type(ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : 'image/png')
    return reply.send(fs.createReadStream(project.background_path))
  },
)

app.patch<{
  Params: { id: string; photoId: string }
  Body: {
    category?: number | null
    excluded?: boolean
    partnerIds?: string[]
    tierIds?: string[]
    rotation?: number
    /** Edits relative to the (new) rotation; null removes all edits. */
    edits?: unknown
  }
}>('/api/projects/:id/photos/:photoId', async (req, reply) => {
  const photo = db
    .prepare('SELECT * FROM photos WHERE id = ? AND project_id = ?')
    .get(req.params.photoId, req.params.id) as PhotoRow | undefined
  if (!photo) return reply.code(404).send({ error: 'Nie znaleziono' })

  const { category, excluded, partnerIds, tierIds, rotation } = req.body
  if (rotation !== undefined && ![0, 90, 180, 270].includes(rotation)) {
    return reply.code(400).send({ error: 'Obrót musi wynosić 0°, 90°, 180° lub 270°.' })
  }
  let edits: PhotoEdits | null | undefined
  try {
    if (req.body.edits !== undefined) edits = parseEdits(req.body.edits)
    if (edits === undefined && rotation !== undefined && rotation !== photo.rotation) {
      // Rotation changed without new edits: keep them on the same part of the photo.
      const current = readEdits(photo.edits_json)
      if (current) edits = rotateEdits(current, rotation - photo.rotation)
    }
  } catch (err) {
    return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) })
  }
  const now = new Date().toISOString()
  const id = req.params.photoId

  withTransaction(() => {
    if (category !== undefined) {
      db.prepare(`UPDATE photos SET category = ?, tagged_at = ? WHERE id = ?`).run(category, now, id)
    }
    // Excluding a photo only hides it from reports: its type and assignments
    // are kept, so it can be restored later without tagging it again.
    if (typeof excluded === 'boolean') {
      db.prepare(`UPDATE photos SET excluded = ?, tagged_at = ? WHERE id = ?`).run(
        excluded ? 1 : 0,
        now,
        id,
      )
    } else if (category !== undefined) {
      // Setting a type without an explicit flag means the photo is used again.
      db.prepare(`UPDATE photos SET excluded = 0 WHERE id = ?`).run(id)
    }
    if (partnerIds !== undefined) {
      db.prepare('DELETE FROM photo_partners WHERE photo_id = ?').run(id)
      const ins = db.prepare('INSERT INTO photo_partners (photo_id, partner_id) VALUES (?, ?)')
      for (const pid of partnerIds) ins.run(id, pid)
    }
    if (tierIds !== undefined) {
      db.prepare('DELETE FROM photo_tiers WHERE photo_id = ?').run(id)
      const ins = db.prepare('INSERT INTO photo_tiers (photo_id, tier_id) VALUES (?, ?)')
      for (const tid of tierIds) ins.run(id, tid)
    }
    if (category !== undefined || partnerIds !== undefined || tierIds !== undefined) {
      db.prepare(`UPDATE photos SET tagged_at = ? WHERE id = ?`).run(now, id)
    }
    if (rotation !== undefined) {
      db.prepare('UPDATE photos SET rotation = ? WHERE id = ?').run(rotation, id)
    }
    if (edits !== undefined) {
      db.prepare('UPDATE photos SET edits_json = ? WHERE id = ?').run(
        edits ? JSON.stringify(edits) : null,
        id,
      )
    }
  })

  // Drop rendered files of previous edits. Skipped while reports are being
  // generated, because the running job may still read them; leftovers are
  // removed by the next edit of this photo.
  if ((edits !== undefined || rotation !== undefined) && !isGenerating(req.params.id)) {
    try {
      removeStaleEditedFiles(
        path.join(projectDir(req.params.id), photo.path),
        rotation ?? photo.rotation,
        edits === undefined ? readEdits(photo.edits_json) : edits,
      )
    } catch (err) {
      req.log.warn({ err }, 'could not remove stale edited files')
    }
  }

  touch(req.params.id)
  const updated = db
    .prepare('SELECT * FROM photos WHERE id = ?')
    .get(req.params.photoId) as { id: string }
  const pIds = (
    db
      .prepare('SELECT partner_id FROM photo_partners WHERE photo_id = ?')
      .all(req.params.photoId) as { partner_id: string }[]
  ).map((r) => r.partner_id)
  const tIds = (
    db
      .prepare('SELECT tier_id FROM photo_tiers WHERE photo_id = ?')
      .all(req.params.photoId) as { tier_id: string }[]
  ).map((r) => r.tier_id)
  return { ...updated, partnerIds: pIds, tierIds: tIds }
})

app.delete<{ Params: { id: string; photoId: string } }>(
  '/api/projects/:id/photos/:photoId',
  async (req, reply) => {
    const photo = db
      .prepare('SELECT * FROM photos WHERE id = ? AND project_id = ?')
      .get(req.params.photoId, req.params.id) as { path: string } | undefined
    if (!photo) return reply.code(404).send({ error: 'Nie znaleziono' })
    db.prepare('DELETE FROM photos WHERE id = ?').run(req.params.photoId)
    const abs = path.join(projectDir(req.params.id), photo.path)
    removePhotoFiles(abs)
    touch(req.params.id)
    return { ok: true }
  },
)

app.get<{ Params: { id: string } }>(
  '/api/projects/:id/tagging/next',
  async (req, reply) => {
    if (!db.prepare('SELECT id FROM projects WHERE id = ?').get(req.params.id)) {
      return reply.code(404).send({ error: 'Nie znaleziono' })
    }
    const all = db
      .prepare(`SELECT * FROM photos WHERE project_id = ?`)
      .all(req.params.id) as {
      id: string
      original_name: string
      category: number | null
      excluded: number
      tagged_at: string | null
    }[]
    all.sort((a, b) =>
      a.original_name.localeCompare(b.original_name, undefined, {
        numeric: true,
        sensitivity: 'base',
      }),
    )
    const untagged = all.filter((p) => p.category === null && p.excluded === 0)
    const tagged = all.length - untagged.length
    return {
      total: all.length,
      tagged,
      remaining: untagged.length,
      next: untagged[0]
        ? {
            ...untagged[0],
            partnerIds: [],
            tierIds: [],
          }
        : null,
      // Lets the client preload the following photo while the current one is tagged.
      upcomingId: untagged[1]?.id ?? null,
    }
  },
)

// ——— Generate ———

app.get<{ Params: { id: string } }>(
  '/api/projects/:id/generate/latest',
  async (req, reply) => {
    if (!db.prepare('SELECT id FROM projects WHERE id = ?').get(req.params.id)) {
      return reply.code(404).send({ error: 'Nie znaleziono' })
    }
    const zipPath = path.join(projectDir(req.params.id), 'output', 'raporty.zip')
    if (!fs.existsSync(zipPath)) {
      return { exists: false }
    }
    const st = fs.statSync(zipPath)
    return {
      exists: true,
      size: st.size,
      updatedAt: st.mtime.toISOString(),
    }
  },
)

app.get<{ Params: { id: string } }>(
  '/api/projects/:id/generate/latest/download',
  async (req, reply) => {
    if (!db.prepare('SELECT id FROM projects WHERE id = ?').get(req.params.id)) {
      return reply.code(404).send({ error: 'Nie znaleziono' })
    }
    const zipPath = path.join(projectDir(req.params.id), 'output', 'raporty.zip')
    if (!fs.existsSync(zipPath)) {
      return reply.code(404).send({ error: 'Brak wygenerowanego ZIP — najpierw wygeneruj raporty' })
    }
    const buf = fs.readFileSync(zipPath)
    reply
      .header('Content-Type', 'application/zip')
      .header('Content-Disposition', 'attachment; filename="raporty.zip"')
    return reply.send(buf)
  },
)

app.post<{
  Params: { id: string }
  Body: { recipientIds?: string[]; compression?: unknown }
}>(
  '/api/projects/:id/generate/start',
  async (req, reply) => {
    if (!db.prepare('SELECT id FROM projects WHERE id = ?').get(req.params.id)) {
      return reply.code(404).send({ error: 'Nie znaleziono' })
    }
    const recipientIds = req.body?.recipientIds
    if (
      !Array.isArray(recipientIds) ||
      recipientIds.length === 0 ||
      recipientIds.some((recipientId) => typeof recipientId !== 'string')
    ) {
      return reply
        .code(400)
        .send({ error: 'Wybierz co najmniej jeden raport do wygenerowania' })
    }
    const compression = req.body?.compression
    if (compression !== undefined && !isReportCompression(compression)) {
      return reply.code(400).send({ error: 'Nieprawidłowy poziom kompresji raportów' })
    }
    if (isGenerating(req.params.id)) {
      return reply.code(409).send({ error: 'Raporty dla tego projektu są już generowane' })
    }
    const job = startGenerateJob(req.params.id, [...new Set(recipientIds)], compression)
    return {
      jobId: job.id,
      status: job.status,
      done: job.done,
      total: job.total,
      phase: job.phase,
      message: job.message,
    }
  },
)

app.get<{ Params: { id: string; jobId: string } }>(
  '/api/projects/:id/generate/jobs/:jobId',
  async (req, reply) => {
    const job = getJob(req.params.jobId)
    if (!job || job.projectId !== req.params.id) {
      return reply.code(404).send({ error: 'Nie znaleziono zadania' })
    }
    return {
      jobId: job.id,
      status: job.status,
      done: job.done,
      total: job.total,
      phase: job.phase,
      message: job.message,
      error: job.error,
    }
  },
)

app.get<{ Params: { id: string; jobId: string } }>(
  '/api/projects/:id/generate/jobs/:jobId/download',
  async (req, reply) => {
    const job = getJob(req.params.jobId)
    if (!job || job.projectId !== req.params.id) {
      return reply.code(404).send({ error: 'Nie znaleziono zadania' })
    }
    if (job.status !== 'done' || !job.zipPath || !fs.existsSync(job.zipPath)) {
      return reply.code(409).send({ error: 'ZIP jeszcze niegotowy' })
    }
    const buf = fs.readFileSync(job.zipPath)
    reply
      .header('Content-Type', 'application/zip')
      .header('Content-Disposition', 'attachment; filename="raporty.zip"')
    return reply.send(buf)
  },
)

/** Legacy sync endpoint (kept for compatibility). Prefer /generate/start. */
app.post<{ Params: { id: string }; Body: { compression?: unknown } }>(
  '/api/projects/:id/generate',
  async (req, reply) => {
    if (!db.prepare('SELECT id FROM projects WHERE id = ?').get(req.params.id)) {
      return reply.code(404).send({ error: 'Nie znaleziono' })
    }
    const compression = req.body?.compression
    if (compression !== undefined && !isReportCompression(compression)) {
      return reply.code(400).send({ error: 'Nieprawidłowy poziom kompresji raportów' })
    }
    if (isGenerating(req.params.id)) {
      return reply.code(409).send({ error: 'Raporty dla tego projektu są już generowane' })
    }
    try {
      const zipPath = await generateReportsZip(req.params.id, undefined, undefined, compression)
      const buf = fs.readFileSync(zipPath)
      reply
        .header('Content-Type', 'application/zip')
        .header('Content-Disposition', 'attachment; filename="raporty.zip"')
      return reply.send(buf)
    } catch (err) {
      req.log.error(err)
      return reply.code(500).send({
        error: err instanceof Error ? err.message : String(err),
      })
    }
  },
)

// Static frontend in production
const frontendDist = path.resolve(__dirname, '../../frontend/dist')
if (isProd && fs.existsSync(frontendDist)) {
  await app.register(fastifyStatic, {
    root: frontendDist,
    prefix: '/',
    wildcard: false,
  })
  app.setNotFoundHandler((req, reply) => {
    if (req.url.startsWith('/api/')) {
      return reply.code(404).send({ error: 'Not found' })
    }
    return reply.sendFile('index.html')
  })
  console.log(`Serving frontend from ${frontendDist}`)
} else if (isProd) {
  console.warn(`Frontend dist not found at ${frontendDist} — only API available`)
}

fs.mkdirSync(DATA_DIR, { recursive: true })

await app.listen({ port: PORT, host: '0.0.0.0' })
console.log(`Listening on http://localhost:${PORT}`)
