import type { Photo } from './api'

/**
 * Non-destructive photo edits (mirrors backend/src/edits.ts). All rectangles
 * are normalised to 0..1 and relative to the photo after the user's rotation,
 * before cropping.
 */
export type EditRect = { x: number; y: number; w: number; h: number }

export type PhotoEdits = {
  crop?: EditRect
}

export const FULL_RECT: EditRect = { x: 0, y: 0, w: 1, h: 1 }
/** Smallest crop side, as a fraction of the image side (same as the backend). */
export const MIN_CROP = 0.02

export function isWholeImage(r: EditRect) {
  const eps = 1e-4
  return r.x < eps && r.y < eps && r.w > 1 - eps && r.h > 1 - eps
}

/** Drops edits that would not change the photo; null = photo used as is. */
export function normalizeEdits(edits: PhotoEdits | null | undefined): PhotoEdits | null {
  if (!edits) return null
  const out: PhotoEdits = {}
  if (edits.crop && !isWholeImage(edits.crop)) out.crop = { ...edits.crop }
  return Object.keys(out).length ? out : null
}

export function photoEdits(photo: Pick<Photo, 'edits_json'> | null | undefined): PhotoEdits | null {
  if (!photo?.edits_json) return null
  try {
    return normalizeEdits(JSON.parse(photo.edits_json) as PhotoEdits)
  } catch {
    return null
  }
}

export function editsEqual(a: PhotoEdits | null, b: PhotoEdits | null) {
  return JSON.stringify(normalizeEdits(a)) === JSON.stringify(normalizeEdits(b))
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

/** Keeps edits on the same part of the photo when the photo is rotated. */
export function rotateEdits(edits: PhotoEdits | null, degrees: number): PhotoEdits | null {
  if (!edits) return null
  const out: PhotoEdits = {}
  if (edits.crop) out.crop = rotateRect(edits.crop, degrees)
  return out
}

/** Changes whenever the rendered photo changes; used to bust image caches. */
export function photoVersion(photo: Pick<Photo, 'rotation' | 'edits_json'>) {
  let hash = 0
  for (const ch of photo.edits_json || '') hash = (hash * 31 + ch.charCodeAt(0)) | 0
  return `${photo.rotation}-${(hash >>> 0).toString(36)}`
}
