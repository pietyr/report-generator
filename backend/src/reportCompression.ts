import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import sharp from 'sharp'

const profiles = {
  full: { pixelsPerInch: 0, jpegQuality: 0, pdfQuality: 90 },
  high: { pixelsPerInch: 220, jpegQuality: 92, pdfQuality: 90 },
  balanced: { pixelsPerInch: 150, jpegQuality: 84, pdfQuality: 84 },
  small: { pixelsPerInch: 96, jpegQuality: 72, pdfQuality: 72 },
}

export type ReportCompression = keyof typeof profiles

export function isReportCompression(value: unknown): value is ReportCompression {
  return typeof value === 'string' && Object.hasOwn(profiles, value)
}

export function pdfExportFilter(level: ReportCompression) {
  // The PPTX already contains resized images. Avoid a second resize in Impress.
  const options = {
    Quality: { type: 'long', value: String(profiles[level].pdfQuality) },
    ReduceImageResolution: { type: 'boolean', value: 'false' },
  }
  // Preserve the existing export defaults at full resolution.
  return level === 'full' ? 'pdf:impress_pdf_Export' : `pdf:impress_pdf_Export:${JSON.stringify(options)}`
}

export async function compressReportImage(
  source: string,
  cacheDir: string,
  level: ReportCompression,
  slide: { width: number; height: number },
  graphic: boolean,
) {
  if (level === 'full') return source

  const input = sharp(source)
  const meta = await input.metadata()
  // Sharp's default pipeline exports only the first frame of an animated file.
  if ((meta.pages ?? 1) > 1) return source

  const { pixelsPerInch, jpegQuality } = profiles[level]
  const width = Math.round(slide.width * pixelsPerInch)
  const height = Math.round(slide.height * pixelsPerInch)
  const { width: imageWidth, height: imageHeight } = meta.autoOrient
  const png = meta.hasAlpha || meta.isPalette || (graphic && meta.format === 'png')
  const image = input.autoOrient().resize(width, height, {
    fit: 'inside',
    withoutEnlargement: true,
  })

  const encoded = png
    ? await image.png({ compressionLevel: 9, adaptiveFiltering: true }).toBuffer()
    : await image.jpeg({ quality: jpegQuality, mozjpeg: true, chromaSubsampling: '4:4:4' }).toBuffer()

  const nativeFormat = /\.(jpe?g|png)$/i.test(source)
  const needsOrientation = meta.orientation !== undefined && meta.orientation !== 1
  if (
    nativeFormat && !needsOrientation && imageWidth <= width && imageHeight <= height &&
    encoded.length >= (await fs.stat(source)).size
  ) {
    return source
  }

  const target = path.join(cacheDir, `${randomUUID()}.${png ? 'png' : 'jpg'}`)
  await fs.writeFile(target, encoded)
  return target
}
