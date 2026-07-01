#!/usr/bin/env node
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { validateLinuxWasmRuntimeManifest } from '../../src/runtime-manifest.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const runtimeDir = path.join(root, 'runtime', 'linux-wasm')

async function main() {
  const docker = await findExecutable('docker')
  const c2w = await findExecutable('c2w')
  const wasmtime = await findExecutable('wasmtime')
  const checks = [
    await fileCheck('package.json', path.join(root, 'package.json')),
    await fileCheck('package-lock.json', path.join(root, 'package-lock.json')),
    await fileCheck('guest-agent', path.join(runtimeDir, 'guest-agent.js')),
    await fileCheck('dockerfile', path.join(runtimeDir, 'rootfs', 'Dockerfile')),
    await manifestContractCheck(path.join(runtimeDir, 'runtime.json')),
    toolCheck('docker', docker),
    toolCheck('c2w', c2w),
    toolCheck('wasmtime', wasmtime),
    {
      name: 'wasmtime-mapdir',
      ok: Boolean(wasmtime && await wasmtimeSupportsMapdir(wasmtime)),
      detail: wasmtime ? 'wasmtime run --help advertises --mapdir' : 'wasmtime is missing'
    }
  ]
  const ok = checks.every((check) => check.ok)
  console.log(JSON.stringify({
    ok,
    root,
    runtimeDir,
    buildImage: process.env.WASI_PI_BUILD_IMAGE || 'leoustc/wasi-pi-linux-wasm-runtime:local',
    checks,
    next: ok
      ? ['make build-linux-wasm', 'make verify-linux-wasm']
      : ['install missing tools', 'rerun make doctor-linux-wasm']
  }, null, 2))
  if (!ok) process.exitCode = 1
}

async function manifestContractCheck(filePath) {
  try {
    const manifest = JSON.parse(await fsp.readFile(filePath, 'utf8'))
    validateManifestContract(manifest)
    return { name: 'runtime-manifest-contract', ok: true, detail: filePath }
  } catch (err) {
    return {
      name: 'runtime-manifest-contract',
      ok: false,
      detail: err?.message || String(err)
    }
  }
}

function validateManifestContract(manifest) {
  const error = validateLinuxWasmRuntimeManifest(manifest)
  if (error) throw new Error(error.message)
}

async function fileCheck(name, filePath) {
  const stat = await fsp.stat(filePath).catch(() => undefined)
  return {
    name,
    ok: Boolean(stat?.isFile()),
    detail: stat?.isFile() ? filePath : `missing: ${filePath}`
  }
}

function toolCheck(name, executable) {
  return {
    name,
    ok: Boolean(executable),
    detail: executable || `missing executable on PATH: ${name}`
  }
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

function wasmtimeSupportsMapdir(wasmtime) {
  return new Promise((resolve) => {
    const child = spawn(wasmtime, ['run', '--help'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH }
    })
    let output = ''
    child.stdout.on('data', (chunk) => { output += chunk })
    child.stderr.on('data', (chunk) => { output += chunk })
    child.on('error', () => resolve(false))
    child.on('close', (code) => resolve(code === 0 && /(^|\s)--mapdir(\s|$)/.test(output)))
  })
}

main().catch((err) => {
  console.error(err?.message || String(err))
  process.exitCode = 1
})
