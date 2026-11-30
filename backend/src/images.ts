import sharp from 'sharp'
import fs from 'node:fs'
import path from 'node:path'
import { ensureJpegPath, isHeic } from './heic.js'
import {
  editsKey,
  pixelBlockSize,
  type EditRect,
  type PhotoEdits,
} from './edits.js'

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

type RawInfo = { width: number; height: number; channels: 1 | 2 | 3 | 4 }

/**
 * Replaces each area with large single-colour blocks (block grid starts at the
 * area's corner). Every block is the average colour of the pixels it covers,
 * so the original content cannot be recovered from the report.
 */
async function pixelate(data: Buffer, raw: RawInfo, areas: EditRect[]) {
  const layers = await Promise.all(
    areas.map(async (area) => {
      const px = rectToPixels(area, raw.width, raw.height)
      const block = pixelBlockSize(raw.width, raw.height, px.width, px.height)
      const cols = Math.ceil(px.width / block)
      const rows = Math.ceil(px.height / block)
      const small = await sharp(data, { raw })
        .extract(px)
        .resize(cols, rows, { fit: 'fill', kernel: 'cubic' })
        .raw()
        .toBuffer()
      const blocks = await sharp(small, {
        raw: { width: cols, height: rows, channels: raw.channels },
      })
        .resize(cols * block, rows * block, { fit: 'fill', kernel: 'nearest' })
        .extract({ left: 0, top: 0, width: px.width, height: px.height })
        .raw()
        .toBuffer()
      return {
        input: blocks,
        raw: { width: px.width, height: px.height, channels: raw.channels },
        left: px.left,
        top: px.top,
      }
    }),
  )
  // sharp composites after any other operation, so materialise the result
  // before cropping. Compositing may add an alpha channel, hence the info.
  const out = await sharp(data, { raw })
    .composite(layers)
    .raw()
    .toBuffer({ resolveWithObject: true })
  return {
    data: out.data,
    raw: {
      width: out.info.width,
      height: out.info.height,
      channels: out.info.channels,
    } as RawInfo,
  }
}

let tmpCounter = 0

/**
 * Writes via a temporary file renamed into place, so a half-written image is
 * never served or put into a report (e.g. when the server stops mid-write or
 * two requests prepare the same photo).
 */
async function writeAtomic(out: string, write: (tmp: string) => Promise<unknown>) {
  const ext = path.extname(out)
  const tmp = path.join(
    path.dirname(out),
    `${path.basename(out, ext)}.tmp-${process.pid}-${++tmpCounter}${ext}`,
  )
  try {
    await write(tmp)
    fs.renameSync(tmp, out)
  } finally {
    fs.rmSync(tmp, { force: true })
  }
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
  let pipeline = sharp(source).autoOrient().rotate(rotation)
  // Semi-transparent blocks would let the original show through when blended
  // over it, so photos with anonymised areas are put on white (as on the
  // slide); the blocks are then fully opaque and simply cover the area.
  if (edits.redactions?.length) pipeline = pipeline.flatten({ background: '#ffffff' })
  const { data, info } = await pipeline.raw().toBuffer({ resolveWithObject: true })
  let pixels = { data, raw: { width: info.width, height: info.height, channels: info.channels } }
  if (edits.redactions?.length) {
    pixels = await pixelate(pixels.data, pixels.raw, edits.redactions)
  }
  // Crop last: redaction rectangles are relative to the uncropped photo.
  let img = sharp(pixels.data, { raw: pixels.raw })
  if (edits.crop) {
    img = img.extract(rectToPixels(edits.crop, pixels.raw.width, pixels.raw.height))
  }
  await writeAtomic(out, (tmp) =>
    path.extname(out) === '.png'
      ? img.png().toFile(tmp)
      : img.removeAlpha().jpeg({ quality: 92 }).toFile(tmp),
  )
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
  await writeAtomic(outPath, (tmp) =>
    sharp(fullPath)
      .rotate()
      .resize({
        width: maxWidth,
        height: maxWidth,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .jpeg({ quality, mozjpeg: true })
      .toFile(tmp),
  )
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
      await writeAtomic(full, (tmp) =>
        sharp(source).autoOrient().rotate(rotation).png().toFile(tmp),
      )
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
      await writeAtomic(out, (tmp) =>
        sharp(source)
          .autoOrient()
          .resize({
            width: EDIT_MAX_SIZE,
            height: EDIT_MAX_SIZE,
            fit: 'inside',
            withoutEnlargement: true,
          })
          .jpeg({ quality: 88 })
          .toFile(tmp),
      )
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
  const heic = needsHeicConvert(absPath, originalName)
  if (!heic) {
    // Everything already rendered: serve it without waiting in the image queue
    // (which may be busy with a report generation).
    const key = editsKey(edits)
    const ready = key && edits ? editedPath(absPath, rotation, key) : rotatedPath(absPath, rotation)
    const target =
      size === 'full'
        ? ready
        : derivativePath(ready, size === 'thumb' ? 'thumb' : 'preview')
    if (
      (ready === absPath || isFresh(absPath, ready)) &&
      (size === 'full' || isFresh(ready, target))
    ) {
      return { path: target, fullPath: absPath }
    }
  }

  let full = absPath
  if (rotation !== 0 || edits || heic) {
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
