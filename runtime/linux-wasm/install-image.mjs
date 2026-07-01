#!/usr/bin/env node
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { get as httpGet } from 'node:http'
import { get as httpsGet } from 'node:https'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const runtimeDir = path.join(root, 'runtime', 'linux-wasm')
const output = path.join(runtimeDir, 'wasi-pi-runtime.wasm')
const manifestPath = path.join(runtimeDir, 'runtime.json')

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const source = args.image || args.url || process.env.WASI_PI_IMAGE
  if (!source) {
    throw new Error('Usage: node runtime/linux-wasm/install-image.mjs (--image <path> | --url <https-url>) [--sha256 <sha256>]')
  }
  if (args.url && !args.sha256) {
    throw new Error('Installing a runtime image from URL requires --sha256 <sha256>.')
  }

  const tempPath = path.join(runtimeDir, `.wasi-pi-runtime-${process.pid}.wasm`)
  try {
    if (/^https?:\/\//.test(source)) await download(source, tempPath)
    else await fsp.copyFile(path.resolve(source), tempPath)

    if (!await isWasmModule(tempPath)) throw new Error(`Runtime image is not a valid WebAssembly module: ${source}`)
    const stat = await fsp.stat(tempPath)
    const sha256 = await sha256File(tempPath)
    if (args.sha256 && args.sha256 !== sha256) {
      throw new Error(`Runtime image SHA-256 mismatch. expected=${args.sha256} actual=${sha256}`)
    }

    await fsp.rename(tempPath, output)
    await writeManifest({
      size: stat.size,
      sha256,
      source,
      installedAt: new Date().toISOString()
    })
    console.log(JSON.stringify({
      ok: true,
      image: output,
      size: stat.size,
      sha256
    }, null, 2))
  } finally {
    await fsp.rm(tempPath, { force: true }).catch(() => {})
  }
}

function parseArgs(args) {
  const parsed = {}
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--image') {
      parsed.image = args[++i]
    } else if (args[i] === '--url') {
      parsed.url = args[++i]
    } else if (args[i] === '--sha256') {
      parsed.sha256 = args[++i]
    } else {
      throw new Error(`Unknown argument: ${args[i]}`)
    }
  }
  return parsed
}

async function writeManifest({ size, sha256, source, installedAt }) {
  const manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8'))
  manifest.status = 'ready'
  manifest.size = size
  manifest.sha256 = sha256
  manifest.source = source
  manifest.installedAt = installedAt
  await fsp.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
}

function download(url, target) {
  return new Promise((resolve, reject) => {
    const getter = url.startsWith('https:') ? httpsGet : httpGet
    const request = getter(url, (response) => {
      if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
        download(new URL(response.headers.location, url).toString(), target).then(resolve, reject)
        return
      }
      if (response.statusCode !== 200) {
        reject(new Error(`Download failed with HTTP ${response.statusCode}: ${url}`))
        response.resume()
        return
      }
      const stream = fs.createWriteStream(target, { mode: 0o644 })
      response.pipe(stream)
      stream.on('finish', () => stream.close(resolve))
      stream.on('error', reject)
    })
    request.on('error', reject)
  })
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
