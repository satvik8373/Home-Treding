import { statfsSync } from 'node:fs'

export interface DiskHealth {
  totalBytes: number
  usedBytes: number
  freeBytes: number
  usedPercent: number
  warning: boolean
}

export function readDiskHealth(targetPath: string): DiskHealth | null {
  try {
    const stat = statfsSync(targetPath)
    const blockSize = Number(stat.bsize)
    const totalBytes = Number(stat.blocks) * blockSize
    const freeBytes = Number(stat.bavail) * blockSize
    if (!Number.isFinite(totalBytes) || totalBytes <= 0) return null
    const usedBytes = Math.max(0, totalBytes - freeBytes)
    const usedPercent = Math.round((usedBytes / totalBytes) * 1000) / 10
    return { totalBytes, usedBytes, freeBytes, usedPercent, warning: usedPercent >= 80 }
  } catch {
    return null
  }
}
