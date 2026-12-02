import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { imageSize } from 'image-size'
import PptxGenJSImport from 'pptxgenjs'
import AdmZip from 'adm-zip'
import { db, projectDir } from './db.js'
import { preparePhotoDerivatives, withImageQueue } from './images.js'
import { readEdits } from './edits.js'
import { compressReportImage, pdfExportFilter, type ReportCompression } from './reportCompression.js'
import type {
  PartnerRow,
  PhotoRow,
  ProjectRow,
  StatsContent,
  TierRow,
} from './types.js'

const SLIDE_W = 13.333
const SLIDE_H = 7.5
const SLIDE_SIZE = { width: SLIDE_W, height: SLIDE_H }
const generatingProjects = new Set<string>()

type PptxPres = {
  defineLayout: (l: { name: string; width: number; height: number }) => void
  layout: string
  author: string
  title: string
  addSlide: () => PptxSlide
  stream: (opts: { compression: boolean }) => Promise<Buffer>
}
type PptxSlide = {
  background?: { color: string }
  addImage: (opts: Record<string, unknown>) => void
  addText: (text: unknown, opts?: Record<string, unknown>) => void
}
const PptxGenJS = PptxGenJSImport as unknown as { new (): PptxPres }

type PhotoWithAssignments = PhotoRow & {
  partnerIds: string[]
  tierIds: string[]
}

type ReportRecipient = PartnerRow & {
  selectionId: string
}

export type GenerateProgress = {
  done: number
  total: number
  phase: string
  message: string
}

function naturalCompare(a: string, b: string) {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })
}

function loadPhotos(projectId: string): PhotoWithAssignments[] {
  const photos = db
    .prepare(
      `SELECT * FROM photos WHERE project_id = ? AND excluded = 0 AND category IS NOT NULL`,
    )
    .all(projectId) as PhotoRow[]

  const partnerLinks = db
    .prepare(
      `SELECT pp.photo_id, pp.partner_id FROM photo_partners pp
       JOIN photos p ON p.id = pp.photo_id WHERE p.project_id = ?`,
    )
    .all(projectId) as { photo_id: string; partner_id: string }[]

  const tierLinks = db
    .prepare(
      `SELECT pt.photo_id, pt.tier_id FROM photo_tiers pt
       JOIN photos p ON p.id = pt.photo_id WHERE p.project_id = ?`,
    )
    .all(projectId) as { photo_id: string; tier_id: string }[]

  const partnersByPhoto = new Map<string, string[]>()
  for (const l of partnerLinks) {
    const arr = partnersByPhoto.get(l.photo_id) ?? []
    arr.push(l.partner_id)
    partnersByPhoto.set(l.photo_id, arr)
  }
  const tiersByPhoto = new Map<string, string[]>()
  for (const l of tierLinks) {
    const arr = tiersByPhoto.get(l.photo_id) ?? []
    arr.push(l.tier_id)
    tiersByPhoto.set(l.photo_id, arr)
  }

  return photos.map((p) => ({
    ...p,
    partnerIds: partnersByPhoto.get(p.id) ?? [],
    tierIds: tiersByPhoto.get(p.id) ?? [],
  }))
}

function belongsToPartner(photo: PhotoWithAssignments, partner: PartnerRow) {
  if (photo.partnerIds.length === 0 && photo.tierIds.length === 0) return true
  if (photo.partnerIds.includes(partner.id)) return true
  if (photo.tierIds.includes(partner.tier_id)) return true
  return false
}

function buildReportRecipients(
  partners: PartnerRow[],
  tiers: TierRow[],
  photos: PhotoWithAssignments[],
): ReportRecipient[] {
  const independentlyTaggedTierIds = new Set(
    photos
      .filter((photo) => photo.partnerIds.length === 0)
      .flatMap((photo) => photo.tierIds),
  )

  const standaloneTiers: ReportRecipient[] = tiers
    .filter((tier) => independentlyTaggedTierIds.has(tier.id))
    .map((tier) => ({
      id: `standalone-tier:${tier.id}`,
      project_id: tier.project_id,
      tier_id: tier.id,
      name: tier.name,
      selectionId: `tier:${tier.id}`,
    }))

  return [
    ...partners.map((partner) => ({
      ...partner,
      selectionId: `partner:${partner.id}`,
    })),
    ...standaloneTiers,
  ].sort((a, b) => naturalCompare(a.name, b.name))
}

function splitSortKey(photo: PhotoWithAssignments): number {
  const hasTiers = photo.tierIds.length > 0
  const hasPartners = photo.partnerIds.length > 0
  if (hasTiers && !hasPartners) return 0
  if (hasPartners) return 1
  return 2
}

function sortPhotosForPartner(photos: PhotoWithAssignments[]) {
  return [...photos].sort((a, b) => {
    const ca = a.category ?? 99
    const cb = b.category ?? 99
    if (ca !== cb) return ca - cb
    if (ca === 13 || ca === 14) {
      const sa = splitSortKey(a)
      const sb = splitSortKey(b)
      if (sa !== sb) return sa - sb
    }
    return naturalCompare(a.original_name, b.original_name)
  })
}

function absolutePhotoPath(projectId: string, relativePath: string) {
  return path.isAbsolute(relativePath)
    ? relativePath
    : path.join(projectDir(projectId), relativePath)
}

async function resolvePhotoPath(projectId: string, photo: PhotoWithAssignments) {
  const abs = absolutePhotoPath(projectId, photo.path)
  let edits: ReturnType<typeof readEdits>
  try {
    edits = readEdits(photo.edits_json)
  } catch (err) {
    // Never fall back to the unedited (e.g. not anonymised) original.
    throw new Error(
      `Zdjęcie „${photo.original_name}”: ${err instanceof Error ? err.message : String(err)}. Otwórz je w edycji i zapisz ponownie.`,
    )
  }
  const prepared = await withImageQueue(() =>
    preparePhotoDerivatives(abs, photo.original_name, photo.rotation, edits),
  )
  if (prepared.source !== abs) {
    const rel = path.relative(projectDir(projectId), prepared.source)
    db.prepare('UPDATE photos SET path = ? WHERE id = ?').run(rel, photo.id)
  }
  return prepared.full
}

function containBox(
  imgW: number,
  imgH: number,
  boxW: number,
  boxH: number,
): { x: number; y: number; w: number; h: number } {
  const scale = Math.min(boxW / imgW, boxH / imgH)
  const w = imgW * scale
  const h = imgH * scale
  return { x: (boxW - w) / 2, y: (boxH - h) / 2, w, h }
}

/** Photo slides: explicit white background (as in PowerPoint), never template bg. */
function addImageSlide(
  pptx: PptxPres,
  opts: { imagePath: string; cover: boolean },
) {
  const slide = pptx.addSlide()
  slide.background = { color: 'FFFFFF' }

  if (opts.cover) {
    slide.addImage({
      path: opts.imagePath,
      x: 0,
      y: 0,
      w: SLIDE_W,
      h: SLIDE_H,
    })
    return
  }

  let dims: { width?: number; height?: number }
  try {
    dims = imageSize(fs.readFileSync(opts.imagePath))
  } catch {
    dims = { width: 1920, height: 1080 }
  }
  const iw = dims.width || 1920
  const ih = dims.height || 1080
  const box = containBox(iw, ih, SLIDE_W, SLIDE_H)
  slide.addImage({
    path: opts.imagePath,
    x: box.x,
    y: box.y,
    w: box.w,
    h: box.h,
  })
}

function addEventPageSlide(
  pptx: PptxPres,
  backgroundPath: string | null,
  eventUrl: string,
) {
  const slide = pptx.addSlide()
  slide.background = { color: 'FFFFFF' }
  if (backgroundPath && fs.existsSync(backgroundPath)) {
    slide.addImage({
      path: backgroundPath,
      x: 0,
      y: 0,
      w: SLIDE_W,
      h: SLIDE_H,
    })
  }
  slide.addText('Strona wydarzenia', {
    x: 0.89,
    y: 1.77,
    w: 11.5,
    h: 1.0,
    fontFace: 'Arial',
    fontSize: 24,
    bold: true,
    color: '333333',
    align: 'left',
    valign: 'middle',
  })
  const url = eventUrl.trim() || 'https://'
  slide.addText(url, {
    x: 0.89,
    y: 3.35,
    w: 11.5,
    h: 0.6,
    fontFace: 'Arial',
    fontSize: 16,
    color: '0563C1',
    hyperlink: { url },
    align: 'left',
  })
}

function addStatsSlide(
  pptx: PptxPres,
  backgroundPath: string | null,
  stats: StatsContent,
) {
  const slide = pptx.addSlide()
  slide.background = { color: 'FFFFFF' }
  if (backgroundPath && fs.existsSync(backgroundPath)) {
    slide.addImage({
      path: backgroundPath,
      x: 0,
      y: 0,
      w: SLIDE_W,
      h: SLIDE_H,
    })
  }
  slide.addText(stats.title || 'Statystyki', {
    x: 0.89,
    y: 1.77,
    w: 11.5,
    h: 0.8,
    fontFace: 'Arial',
    fontSize: 24,
    bold: true,
    color: '333333',
    align: 'left',
    valign: 'middle',
  })

  const lines = stats.lines || []
  const textItems = lines.map((line, i) => ({
    text: line.text,
    options: {
      bullet: line.type === 'bullet',
      breakLine: i < lines.length - 1,
      fontFace: 'Arial',
      fontSize: 16,
      color: '333333',
    },
  }))

  if (textItems.length > 0) {
    slide.addText(textItems, {
      x: 0.89,
      y: 2.7,
      w: 11.5,
      h: 3.5,
      align: 'left',
      valign: 'top',
    })
  }
}

async function buildPartnerPptx(opts: {
  project: ProjectRow
  partner: PartnerRow
  /** Collective (tier) report only: partners of that tier, in report order. */
  tierPartners?: PartnerRow[]
  photos: PhotoWithAssignments[]
  photoPath: (photo: PhotoWithAssignments) => Promise<string>
  backgroundPath: string | null
  stats: StatsContent
  outPath: string
}) {
  const pptx = new PptxGenJS()
  pptx.defineLayout({ name: 'WIDESCREEN_16x9', width: SLIDE_W, height: SLIDE_H })
  pptx.layout = 'WIDESCREEN_16x9'
  pptx.author = 'Raport Generator'
  pptx.title = `Raport — ${opts.partner.name}`

  const sorted = sortPhotosForPartner(
    opts.photos.filter((p) => belongsToPartner(p, opts.partner)),
  )

  // Collective report: after the shared slides, append each tier partner's own
  // slides, partner by partner. A photo tagged with several partners appears once.
  const includedIds = new Set(sorted.map((p) => p.id))
  const partnerBlocks: PhotoWithAssignments[] = []
  for (const tierPartner of opts.tierPartners ?? []) {
    const own = sortPhotosForPartner(
      opts.photos.filter(
        (p) => !includedIds.has(p.id) && p.partnerIds.includes(tierPartner.id),
      ),
    )
    for (const p of own) includedIds.add(p.id)
    partnerBlocks.push(...own)
  }
  const all = [...sorted, ...partnerBlocks]

  for (const photo of all.filter((p) => p.category === 1)) {
    addImageSlide(pptx, {
      imagePath: await opts.photoPath(photo),
      cover: true,
    })
  }

  addEventPageSlide(pptx, opts.backgroundPath, opts.project.event_url)
  addStatsSlide(pptx, opts.backgroundPath, opts.stats)

  for (const photo of all.filter((p) => p.category !== 1 && p.category !== 15)) {
    addImageSlide(pptx, {
      imagePath: await opts.photoPath(photo),
      cover: false,
    })
  }

  for (const photo of all.filter((p) => p.category === 15)) {
    addImageSlide(pptx, {
      imagePath: await opts.photoPath(photo),
      cover: true,
    })
  }

  // PptxGenJS 3.12 applies ZIP compression through its stream export in Node.
  await fs.promises.writeFile(opts.outPath, await pptx.stream({ compression: true }))
}

function findSoffice(): string {
  if (process.env.LIBREOFFICE_PATH) return process.env.LIBREOFFICE_PATH
  for (const p of [
    '/usr/bin/soffice',
    '/usr/bin/libreoffice',
    '/usr/lib/libreoffice/program/soffice',
  ]) {
    if (fs.existsSync(p)) return p
  }
  return 'soffice'
}

function convertPptxToPdf(
  pptxPath: string,
  outDir: string,
  compression: ReportCompression,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const soffice = findSoffice()
    const profile = path.join('/tmp', `lo_profile_${randomUUID()}`)
    const args = [
      '--headless',
      '--nologo',
      '--nofirststartwizard',
      '--norestore',
      `-env:UserInstallation=file://${profile}`,
      '--convert-to',
      pdfExportFilter(compression),
      '--outdir',
      outDir,
      pptxPath,
    ]

    const child = spawn(soffice, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, HOME: '/tmp', LANG: 'C.UTF-8' },
    })
    let stderr = ''
    let stdout = ''
    child.stdout.on('data', (d) => {
      stdout += d.toString()
    })
    child.stderr.on('data', (d) => {
      stderr += d.toString()
    })
    child.on('error', (err) => {
      reject(
        new Error(
          `Nie udało się uruchomić LibreOffice (${soffice}): ${err.message}`,
        ),
      )
    })
    child.on('close', (code) => {
      fs.rmSync(profile, { recursive: true, force: true })
      const base = path.basename(pptxPath, path.extname(pptxPath))
      const pdfPath = path.join(outDir, `${base}.pdf`)
      if (code !== 0 || !fs.existsSync(pdfPath)) {
        reject(
          new Error(
            `Konwersja PDF nie powiodła się (kod ${code}). ${stderr || stdout || 'sprawdź LibreOffice w kontenerze'}`,
          ),
        )
        return
      }
      resolve(pdfPath)
    })
  })
}

function safeFileName(name: string) {
  return name.replace(/[<>:"/\\|?*\x00-\x1F]/g, '_').trim() || 'partner'
}

export function isGenerating(projectId: string) {
  return generatingProjects.has(projectId)
}

export async function generateReportsZip(
  projectId: string,
  onProgress?: (p: GenerateProgress) => void,
  selectedRecipientIds?: string[],
  compression: ReportCompression = 'full',
): Promise<string> {
  if (isGenerating(projectId)) throw new Error('Raporty dla tego projektu są już generowane')
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'report-images-'))
  generatingProjects.add(projectId)
  try {
    return await buildReportsZip(projectId, cacheDir, compression, onProgress, selectedRecipientIds)
  } finally {
    generatingProjects.delete(projectId)
    fs.rmSync(cacheDir, { recursive: true, force: true })
  }
}

async function buildReportsZip(
  projectId: string,
  cacheDir: string,
  compression: ReportCompression,
  onProgress?: (p: GenerateProgress) => void,
  selectedRecipientIds?: string[],
): Promise<string> {
  const project = db
    .prepare('SELECT * FROM projects WHERE id = ?')
    .get(projectId) as ProjectRow | undefined
  if (!project) throw new Error('Projekt nie istnieje')

  const partners = db
    .prepare('SELECT * FROM partners WHERE project_id = ? ORDER BY name')
    .all(projectId) as PartnerRow[]
  const photos = loadPhotos(projectId)
  const tiers = db
    .prepare(
      'SELECT * FROM tiers WHERE project_id = ? ORDER BY sort_order ASC, name ASC',
    )
    .all(projectId) as TierRow[]
  const availableRecipients = buildReportRecipients(partners, tiers, photos)
  const selectedIds = selectedRecipientIds
    ? new Set(selectedRecipientIds)
    : null
  const recipients = selectedIds
    ? availableRecipients.filter((recipient) =>
        selectedIds.has(recipient.selectionId),
      )
    : availableRecipients

  if (selectedIds) {
    const availableIds = new Set(
      availableRecipients.map((recipient) => recipient.selectionId),
    )
    const hasUnknownSelection = [...selectedIds].some(
      (selectionId) => !availableIds.has(selectionId),
    )
    if (hasUnknownSelection) {
      throw new Error('Wybrano raport, który nie jest dostępny w tym projekcie')
    }
  }

  if (recipients.length === 0) {
    throw new Error(
      selectedIds
        ? 'Wybierz co najmniej jeden raport do wygenerowania'
        : 'Brak firm oraz samodzielnie otagowanych stopni, dla których można wygenerować raport',
    )
  }

  const stats = JSON.parse(project.stats_json) as StatsContent
  let backgroundPath = project.background_path
  const photoPaths = new Map<string, string>()
  const photoPath = async (photo: PhotoWithAssignments) => {
    const cached = photoPaths.get(photo.id)
    if (cached) return cached
    const prepared = await resolvePhotoPath(projectId, photo)
    const coverGraphic = (photo.category === 1 || photo.category === 15) && /\.png$/i.test(photo.original_name)
    const file = await withImageQueue(() =>
      compressReportImage(prepared, cacheDir, compression, SLIDE_SIZE, coverGraphic),
    )
    photoPaths.set(photo.id, file)
    return file
  }

  const outRoot = path.join(projectDir(projectId), 'output')
  fs.rmSync(outRoot, { recursive: true, force: true })
  fs.mkdirSync(outRoot, { recursive: true })

  const zip = new AdmZip()
  const errors: string[] = []
  // Each report recipient: PPTX + PDF
  const total = recipients.length * 2
  let done = 0

  const report = (phase: string, message: string) => {
    onProgress?.({ done, total, phase, message })
  }

  report('start', `Start generowania ${recipients.length} raportów…`)

  if (backgroundPath && /\.(jpe?g|png)$/i.test(backgroundPath) && fs.existsSync(backgroundPath)) {
    const source = backgroundPath
    backgroundPath = await withImageQueue(() =>
      compressReportImage(source, cacheDir, compression, SLIDE_SIZE, true),
    )
  }

  for (const recipient of recipients) {
    const base = safeFileName(recipient.name)
    const pptxPath = path.join(outRoot, `${base}.pptx`)

    report('pptx', `PPTX: ${recipient.name}`)
    const isCollective = recipient.selectionId.startsWith('tier:')
    await buildPartnerPptx({
      project,
      partner: recipient,
      tierPartners: isCollective
        ? partners
            .filter((partner) => partner.tier_id === recipient.tier_id)
            .sort((a, b) => naturalCompare(a.name, b.name))
        : undefined,
      photos,
      photoPath,
      backgroundPath,
      stats,
      outPath: pptxPath,
    })
    zip.addLocalFile(pptxPath)
    done += 1
    report('pptx', `PPTX gotowe: ${recipient.name}`)

    report('pdf', `PDF: ${recipient.name}`)
    try {
      const pdfPath = await convertPptxToPdf(pptxPath, outRoot, compression)
      zip.addLocalFile(pdfPath)
    } catch (err) {
      errors.push(
        `${recipient.name}: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
    done += 1
    report('pdf', `PDF gotowe: ${recipient.name}`)
  }

  if (errors.length > 0) {
    zip.addFile(
      'PDF_ERRORS.txt',
      Buffer.from(
        'Nie udało się wygenerować PDF dla:\n' + errors.join('\n') + '\n',
        'utf8',
      ),
    )
  }

  report('zip', 'Pakowanie ZIP…')
  const zipPath = path.join(outRoot, 'raporty.zip')
  zip.writeZip(zipPath)
  report('done', 'Gotowe')
  return zipPath
}

export type { TierRow }
