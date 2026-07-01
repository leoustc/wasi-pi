#!/usr/bin/env node
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const runtimeDir = path.join(root, 'runtime', 'linux-wasm')
const dockerfile = path.join(runtimeDir, 'rootfs', 'Dockerfile')
const output = path.join(runtimeDir, 'wasi-pi-runtime.wasm')
const manifestPath = path.join(runtimeDir, 'runtime.json')
const image = process.env.WASI_PI_BUILD_IMAGE || 'leoustc/wasi-pi-linux-wasm-runtime:local'

async function main() {
  await requireFile(dockerfile)
  await requireFile(path.join(runtimeDir, 'guest-agent.js'))
  await requireFile(path.join(root, 'package.json'))
  await requireFile(path.join(root, 'package-lock.json'))

  const docker = await findExecutable('docker')
  const c2w = await findExecutable('c2w')
  if (!docker || !c2w) {
    printMissing({ docker, c2w })
    process.exitCode = 1
    return
  }

  await run(docker, ['build', '-t', image, '-f', dockerfile, root])
  await run(c2w, [image, '-o', output])
  if (!await isWasmModule(output)) throw new Error(`Built runtime image is not a valid WebAssembly module: ${output}`)
  const stat = await fsp.stat(output)
  const sha256 = await sha256File(output)
  await writeManifest({ size: stat.size, sha256 })
  console.log(`Built ${output}`)
  console.log(`SHA-256 ${sha256}`)
}

async function requireFile(filePath) {
  try {
    const stat = await fsp.stat(filePath)
    if (stat.isFile()) return
  } catch {}
  throw new Error(`Required file is missing: ${filePath}`)
}

function printMissing({ docker, c2w }) {
  console.error('Cannot build runtime/linux-wasm/wasi-pi-runtime.wasm yet.')
  console.error('')
  console.error('Missing required tools:')
  if (!docker) console.error('- docker')
  if (!c2w) console.error('- c2w from container2wasm')
  console.error('')
  console.error('Expected build flow:')
  console.error(`  docker build -t ${image} -f ${path.relative(root, dockerfile)} .`)
  console.error(`  c2w ${image} -o ${path.relative(root, output)}`)
}

async function findExecutable(name) {
  const pathParts = String(process.env.PATH || '').split(path.delimiter).filter(Boolean)
  for (const dir of pathParts) {
    const candidate = path.join(dir, name)
    try {
      await fsp.access(candidate, fs.constants.X_OK)
      return candidate
    } catch {}
  }
  return undefined
}

function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: root,
      stdio: 'inherit'
    })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0) resolve()
      else reject(new Error(`${path.basename(command)} exited with ${code}`))
    })
  })
}

async function writeManifest({ size, sha256 }) {
  const manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8'))
  manifest.status = 'ready'
  manifest.size = size
  manifest.sha256 = sha256
  manifest.builtAt = new Date().toISOString()
  manifest.buildImage = image
  await fsp.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
}

async function sha256File(filePath) {
  const hash = createHash('sha256')
  const stream = fs.createReadStream(filePath)
  for await (const chunk of stream) hash.update(chunk)
  return hash.digest('hex')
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

main().catch((err) => {
  console.error(err?.message || String(err))
  process.exitCode = 1
})
