import { createHash } from 'node:crypto'

/**
 * Non-destructive photo edits. All rectangles are normalised to 0..1 and are
 * relative to the photo after the user's rotation, before cropping.
 */
export type EditRect = { x: number; y: number; w: number; h: number }

export type PhotoEdits = {
  crop?: EditRect
  /** Areas pixelated in the report (anonymisation), e.g. names in a chat. */
  redactions?: EditRect[]
}

/** Smallest crop side, as a fraction of the image side. */
const MIN_CROP = 0.02
/** Smaller anonymised areas are ignored (accidental clicks). */
const MIN_REDACTION = 0.002
const MAX_REDACTIONS = 500

/**
 * Pixelation block size for one area, in pixels of the (rotated) photo:
 * at least 1/80 of the photo's longer side (24px on a 1920px screenshot) and
 * at least 1/4 of the area's shorter side, so even large text (a banner, a
 * slide title) ends up only ~4 blocks high and unreadable. The editor preview
 * uses the same formula (frontend/src/photoEdits.ts).
 */
export function pixelBlockSize(
  width: number,
  height: number,
  areaWidth: number,
  areaHeight: number,
) {
  return Math.max(
    4,
    Math.round(Math.max(width, height) / 80),
    Math.round(Math.min(areaWidth, areaHeight) / 4),
  )
}

function clamp01(n: number) {
  return Math.min(1, Math.max(0, n))
}

function parseRect(input: unknown): EditRect | null {
  if (!input || typeof input !== 'object') return null
  const { x, y, w, h } = input as Record<string, unknown>
  if (![x, y, w, h].every((n) => typeof n === 'number' && Number.isFinite(n))) {
    return null
  }
  const x0 = clamp01(x as number)
  const y0 = clamp01(y as number)
  const x1 = clamp01((x as number) + (w as number))
  const y1 = clamp01((y as number) + (h as number))
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
}

function isWholeImage(r: EditRect) {
  const eps = 1e-4
  return r.x < eps && r.y < eps && r.w > 1 - eps && r.h > 1 - eps
}

/** Absorbs floating point rounding of rectangles dragged to the minimum size. */
const EPS = 1e-6

/**
 * Validates edits. Returns null when nothing would change the photo, so
 * unedited photos keep using their existing files.
 *
 * `strict` (edits sent by the client) enforces the size limits. Stored edits
 * are read leniently: limits may change in the future, and silently dropping a
 * stored anonymised area would put the original into a report.
 */
export function parseEdits(input: unknown, strict = true): PhotoEdits | null {
  if (input === null || input === undefined) return null
  if (typeof input !== 'object') throw new Error('Nieprawidłowe edycje zdjęcia')
  const edits: PhotoEdits = {}
  const raw = input as Record<string, unknown>
  if (raw.crop !== undefined && raw.crop !== null) {
    const crop = parseRect(raw.crop)
    if (!crop || crop.w <= 0 || crop.h <= 0) throw new Error('Nieprawidłowe przycięcie zdjęcia')
    if (strict && (crop.w < MIN_CROP - EPS || crop.h < MIN_CROP - EPS)) {
      throw new Error('Przycięty obszar jest za mały')
    }
    if (!isWholeImage(crop)) edits.crop = crop
  }
  if (raw.redactions !== undefined && raw.redactions !== null) {
    if (!Array.isArray(raw.redactions) || (strict && raw.redactions.length > MAX_REDACTIONS)) {
      throw new Error('Nieprawidłowe obszary anonimizacji')
    }
    const redactions: EditRect[] = []
    for (const item of raw.redactions) {
      const rect = parseRect(item)
      if (!rect) throw new Error('Nieprawidłowy obszar anonimizacji')
      const tooSmall = rect.w < MIN_REDACTION || rect.h < MIN_REDACTION
      if (!strict ? rect.w > 0 && rect.h > 0 : !tooSmall) redactions.push(rect)
    }
    if (redactions.length) edits.redactions = redactions
  }
  return Object.keys(edits).length ? edits : null
}

/**
 * Reads edits stored in the database. Throws (instead of ignoring them) when
 * they cannot be read, so a report is never made from the unedited original.
 */
export function readEdits(json: string | null | undefined): PhotoEdits | null {
  if (!json) return null
  let data: unknown
  try {
    data = JSON.parse(json)
  } catch {
    throw new Error('Nie udało się odczytać edycji zdjęcia (uszkodzony zapis)')
  }
  return parseEdits(data, false)
}

/** Maps a rectangle onto the image rotated clockwise by `degrees`. */
function rotateRect(r: EditRect, degrees: number): EditRect {
  switch (((degrees % 360) + 360) % 360) {
    case 90:
      return { x: 1 - (r.y + r.h), y: r.x, w: r.h, h: r.w }
    case 180:
      return { x: 1 - (r.x + r.w), y: 1 - (r.y + r.h), w: r.w, h: r.h }
    case 270:
      return { x: r.y, y: 1 - (r.x + r.w), w: r.h, h: r.w }
    default:
      return { ...r }
  }
}

/** Keeps edits on the same part of the photo when only the rotation changes. */
export function rotateEdits(edits: PhotoEdits | null, degrees: number): PhotoEdits | null {
  if (!edits) return null
  const out: PhotoEdits = {}
  if (edits.crop) out.crop = rotateRect(edits.crop, degrees)
  if (edits.redactions) {
    out.redactions = edits.redactions.map((r) => rotateRect(r, degrees))
  }
  return out
}

/** Short stable key of the edits, used in cached file names. */
export function editsKey(edits: PhotoEdits | null): string | null {
  if (!edits) return null
  return createHash('sha1').update(JSON.stringify(edits)).digest('hex').slice(0, 12)
}
