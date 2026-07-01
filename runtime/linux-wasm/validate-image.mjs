#!/usr/bin/env node
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { validateLinuxWasmRuntimeManifest } from '../../src/runtime-manifest.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const runtimeDir = path.join(root, 'runtime', 'linux-wasm')
const manifestPath = path.join(runtimeDir, 'runtime.json')

async function main() {
  const manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8'))
  validateManifestContract(manifest)
  const imagePath = path.join(runtimeDir, manifest.image || 'wasi-pi-runtime.wasm')
  const stat = await fsp.stat(imagePath).catch(() => undefined)
  if (!stat?.isFile()) fail(`Missing Linux-wasm runtime image: ${imagePath}`)
  if (!await isWasmModule(imagePath)) fail(`Runtime image is not a valid WebAssembly module: ${imagePath}`)
  if (manifest.status !== 'ready') fail(`runtime.json status must be "ready"; got "${manifest.status}"`)
  if (!manifest.sha256) fail('runtime.json is missing sha256')
  const actualSha256 = await sha256File(imagePath)
  if (manifest.sha256 !== actualSha256) {
    fail(`Runtime image SHA-256 mismatch. manifest=${manifest.sha256} actual=${actualSha256}`)
  }
  if (manifest.size && manifest.size !== stat.size) {
    fail(`Runtime image size mismatch. manifest=${manifest.size} actual=${stat.size}`)
  }
  console.log(JSON.stringify({
    ok: true,
    image: imagePath,
    size: stat.size,
    sha256: actualSha256
  }, null, 2))
}

function validateManifestContract(manifest) {
  const error = validateLinuxWasmRuntimeManifest(manifest)
  if (error) fail(error.message)
}

function fail(message) {
  const error = new Error(message)
  error.code = 'runtime_image_invalid'
  throw error
}

async function isWasmModule(filePath) {
  const handle = await fsp.open(filePath, 'r')
  try {
    const buffer = Buffer.alloc(8)
    const result = await handle.read(buffer, 0, 8, 0)
    return result.bytesRead === 8 &&
      buffer[0] === 0x00 &&
      buffer[1] === 0x61 &&
      buffer[2] === 0x73 &&
      buffer[3] === 0x6d &&
      buffer[4] === 0x01 &&
      buffer[5] === 0x00 &&
      buffer[6] === 0x00 &&
      buffer[7] === 0x00
  } finally {
    await handle.close()
  }
}

async function sha256File(filePath) {
  const hash = createHash('sha256')
  const stream = fs.createReadStream(filePath)
  for await (const chunk of stream) hash.update(chunk)
  return hash.digest('hex')
}

main().catch((err) => {
  console.error(err?.message || String(err))
  process.exitCode = 1
})
