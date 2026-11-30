import sharp from 'sharp'
import fs from 'node:fs'
import path from 'node:path'
import { ensureJpegPath, isHeic } from './heic.js'
import { editsKey, type EditRect, type PhotoEdits } from './edits.js'

export type PhotoVariant = 'thumb' | 'preview' | 'full' | 'edit'

/** Longest side of the working copy shown in the in-browser photo editor. */
const EDIT_MAX_SIZE = 3000

export type PreparedPaths = {
  source: string
  full: string
  preview: string
  thumb: string
}

function rotatedPath(source: string, rotation: number) {
  if (rotation === 0) return source
  const base = path.basename(source, path.extname(source))
  return path.join(path.dirname(source), `${base}_rotated_${rotation}.png`)
}

/** Rotated + edited full image; the key changes whenever the edits change. */
function editedPath(source: string, rotation: number, key: string) {
  const base = path.basename(source, path.extname(source))
  const ext = path.extname(source).toLowerCase() === '.png' ? '.png' : '.jpg'
  return path.join(path.dirname(source), `${base}_r${rotation}_e${key}${ext}`)
}

function rectToPixels(r: EditRect, width: number, height: number) {
  const left = Math.min(width - 1, Math.max(0, Math.round(r.x * width)))
  const top = Math.min(height - 1, Math.max(0, Math.round(r.y * height)))
  const right = Math.min(width, Math.max(left + 1, Math.round((r.x + r.w) * width)))
  const bottom = Math.min(height, Math.max(top + 1, Math.round((r.y + r.h) * height)))
  return { left, top, width: right - left, height: bottom - top }
}

/**
 * Applies rotation and edits to the original. Always starts from the original
 * file, so repeated edits never degrade quality, and never modifies it.
 */
async function renderEdited(
  source: string,
  out: string,
  rotation: number,
  edits: PhotoEdits,
) {
  const { data, info } = await sharp(source)
    .autoOrient()
    .rotate(rotation)
    .raw()
    .toBuffer({ resolveWithObject: true })
  const raw = { width: info.width, height: info.height, channels: info.channels }
  let img = sharp(data, { raw })
  if (edits.crop) {
    img = img.extract(rectToPixels(edits.crop, info.width, info.height))
  }
  if (path.extname(out) === '.png') await img.png().toFile(out)
  else await img.jpeg({ quality: 92 }).toFile(out)
}

function derivativePath(fullPath: string, kind: 'preview' | 'thumb' | 'edit') {
  const dir = path.dirname(fullPath)
  const base = path.basename(fullPath, path.extname(fullPath))
  return path.join(dir, `${base}_${kind}.jpg`)
}

function isFresh(source: string, derivative: string) {
  if (!fs.existsSync(derivative)) return false
  try {
    return fs.statSync(derivative).mtimeMs >= fs.statSync(source).mtimeMs
  } catch {
    return false
  }
}

function readHeader(filePath: string): Buffer {
  const fd = fs.openSync(filePath, 'r')
  try {
    const head = Buffer.alloc(16)
    fs.readSync(fd, head, 0, 16, 0)
    return head
  } finally {
    fs.closeSync(fd)
  }
}

function needsHeicConvert(absPath: string, originalName?: string) {
  const head = readHeader(absPath)
  return isHeic(absPath, head) || (!!originalName && isHeic(originalName, head))
}

async function writeDerivative(
  fullPath: string,
  outPath: string,
  maxWidth: number,
  quality: number,
) {
  if (isFresh(fullPath, outPath)) return
  await sharp(fullPath)
    .rotate()
    .resize({
      width: maxWidth,
      height: maxWidth,
      fit: 'inside',
      withoutEnlargement: true,
    })
    .jpeg({ quality, mozjpeg: true })
    .toFile(outPath)
}

/** Convert HEIC if needed, then ensure preview + thumb JPEGs exist. */
export async function preparePhotoDerivatives(
  absPath: string,
  originalName?: string,
  rotation = 0,
  edits: PhotoEdits | null = null,
): Promise<PreparedPaths> {
  const source = await ensureJpegPath(absPath, originalName)
  const key = editsKey(edits)
  let full: string
  if (key && edits) {
    full = editedPath(source, rotation, key)
    if (!isFresh(source, full)) await renderEdited(source, full, rotation, edits)
  } else {
    // Unedited photos keep exactly the same files as before edits existed.
    full = rotatedPath(source, rotation)
    if (rotation !== 0 && !isFresh(source, full)) {
      // Always rotate the source, so repeated edits do not degrade image quality.
      await sharp(source).autoOrient().rotate(rotation).png().toFile(full)
    }
  }
  const preview = derivativePath(full, 'preview')
  const thumb = derivativePath(full, 'thumb')
  await writeDerivative(full, preview, 1600, 82)
  await writeDerivative(full, thumb, 400, 72)
  return { source, full, preview, thumb }
}

/**
 * Working copy for the in-browser editor: EXIF orientation applied, but without
 * the user's rotation (the editor rotates it itself, so rotating is instant).
 */
export async function resolveEditVariant(
  absPath: string,
  originalName?: string,
): Promise<{ path: string; fullPath: string }> {
  const cached = derivativePath(absPath, 'edit')
  if (!needsHeicConvert(absPath, originalName) && isFresh(absPath, cached)) {
    return { path: cached, fullPath: absPath }
  }
  return withImageQueue(async () => {
    const source = await ensureJpegPath(absPath, originalName)
    const out = derivativePath(source, 'edit')
    if (!isFresh(source, out)) {
      await sharp(source)
        .autoOrient()
        .resize({
          width: EDIT_MAX_SIZE,
          height: EDIT_MAX_SIZE,
          fit: 'inside',
          withoutEnlargement: true,
        })
        .jpeg({ quality: 88 })
        .toFile(out)
    }
    return { path: out, fullPath: source }
  })
}

/** Fast path: if derivatives exist, return without queue; otherwise prepare. */
export async function resolvePhotoVariant(
  absPath: string,
  originalName: string | undefined,
  size: PhotoVariant,
  rotation = 0,
  edits: PhotoEdits | null = null,
): Promise<{ path: string; fullPath: string }> {
  let full = absPath
  if (rotation !== 0 || edits || needsHeicConvert(absPath, originalName)) {
    const prepared = await withImageQueue(() =>
      preparePhotoDerivatives(absPath, originalName, rotation, edits),
    )
    full = prepared.full
    const chosen =
      size === 'thumb'
        ? prepared.thumb
        : size === 'full'
          ? prepared.full
          : prepared.preview
    return { path: chosen, fullPath: prepared.source }
  }

  // Already JPEG/PNG — derivatives may still be missing
  const preview = derivativePath(full, 'preview')
  const thumb = derivativePath(full, 'thumb')
  const target =
    size === 'thumb' ? thumb : size === 'full' ? full : preview

  if (size === 'full' || isFresh(full, target)) {
    return { path: size === 'full' ? full : target, fullPath: full }
  }

  const prepared = await withImageQueue(() =>
    preparePhotoDerivatives(full, originalName),
  )
  return {
    path: size === 'thumb' ? prepared.thumb : prepared.preview,
    fullPath: prepared.full,
  }
}

function listFilesWithPrefix(dir: string, prefix: string) {
  try {
    return fs.readdirSync(dir).filter((name) => name.startsWith(prefix))
  } catch {
    return []
  }
}

/** Remove the source and all cached variants (orientations, edits, previews). */
export function removePhotoFiles(source: string) {
  const dir = path.dirname(source)
  const base = path.basename(source, path.extname(source))
  fs.rmSync(source, { force: true })
  for (const name of listFilesWithPrefix(dir, `${base}_`)) {
    fs.rmSync(path.join(dir, name), { force: true })
  }
}

/**
 * Drop files rendered for edits that are no longer current. Only generated
 * files are touched, never the original.
 */
export function removeStaleEditedFiles(
  source: string,
  rotation: number,
  edits: PhotoEdits | null,
) {
  const dir = path.dirname(source)
  const base = path.basename(source, path.extname(source))
  const key = editsKey(edits)
  const keep = key ? `${base}_r${rotation}_e${key}` : null
  const pattern = new RegExp(`^${base}_r\\d+_e[0-9a-f]+`)
  for (const name of listFilesWithPrefix(dir, `${base}_r`)) {
    if (!pattern.test(name)) continue
    if (keep && name.startsWith(keep)) continue
    fs.rmSync(path.join(dir, name), { force: true })
  }
}

/** Simple mutex so HEIC conversions don't stampede the CPU. */
let chain: Promise<unknown> = Promise.resolve()

export function withImageQueue<T>(fn: () => Promise<T>): Promise<T> {
  const run = chain.then(fn, fn)
  chain = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}
