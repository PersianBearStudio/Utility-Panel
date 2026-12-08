/**
 * ZIP helpers built on the `archiver` package (v8 ESM API, streaming, low memory).
 */
import { ZipArchive } from 'archiver'
import { createWriteStream } from 'node:fs'
import { stat } from 'node:fs/promises'

export type ZipBuilder = {
  addBuffer(content: Buffer | string, zipPath: string): void
  addFile(diskPath: string, zipPath: string): void
  addDirectory(diskPath: string, zipPath: string): void
  finalize(targetZipPath: string, onProgress?: (bytes: number) => void): Promise<void>
}

export function createZipBuilder(level = 6): ZipBuilder {
  const archive = new ZipArchive({ zlib: { level } })
  return {
    addBuffer(content, zipPath) {
      archive.append(content, { name: zipPath })
    },
    addFile(diskPath, zipPath) {
      archive.file(diskPath, { name: zipPath })
    },
    addDirectory(diskPath, zipPath) {
      archive.directory(diskPath, zipPath)
    },
    finalize(targetZipPath, onProgress) {
      return new Promise((resolve, reject) => {
        const out = createWriteStream(targetZipPath)
        archive.on('progress', (data) => {
          onProgress?.(data.fs.processedBytes)
        })
        archive.on('warning', (err: any) => {
          if (err?.code !== 'ENOENT') reject(err)
        })
        archive.on('error', reject)
        out.on('close', () => resolve())
        out.on('error', reject)
        archive.pipe(out)
        archive.finalize().catch(reject)
      })
    },
  }
}

export async function fileSize(path: string): Promise<number> {
  try {
    return (await stat(path)).size
  } catch {
    return 0
  }
}
