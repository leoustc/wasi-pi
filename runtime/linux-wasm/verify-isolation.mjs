#!/usr/bin/env node
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const runtimeDir = path.join(root, 'runtime', 'linux-wasm')
const wasmPath = process.env.WASI_PI_MODULE || path.join(runtimeDir, 'wasi-pi-runtime.wasm')

async function main() {
  const wasmtime = await findExecutable('wasmtime')
  if (!wasmtime) throw new Error('Missing wasmtime. Install wasmtime before verifying Linux-wasm isolation.')
  if (!await wasmtimeSupportsMapdir(wasmtime)) {
    throw new Error(`Wasmtime does not advertise --mapdir support: ${wasmtime}`)
  }
  await requireFile(wasmPath)

  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'wasi-pi-isolation-'))
  try {
    const workspace = path.join(tmp, 'workspace')
    const state = path.join(tmp, 'state')
    const context = path.join(tmp, 'context')
    const config = path.join(tmp, 'config')
    await fsp.mkdir(workspace, { recursive: true })
    await fsp.mkdir(state, { recursive: true })
    await fsp.mkdir(path.join(workspace, '.tmp'), { recursive: true })
    await fsp.mkdir(context, { recursive: true })
    await fsp.mkdir(config, { recursive: true })
    const contextRole = path.join(context, 'ROLE.md')
    const sshConfig = path.join(config, 'ssh_config')
    const contextRoleText = 'Isolation verification context.\n'
    const sshConfigText = 'Host verify\n  HostName example.invalid\n'
    await fsp.writeFile(contextRole, contextRoleText)
    await fsp.writeFile(sshConfig, sshConfigText)

    const request = {
      type: 'verify-isolation',
      version: 1,
      sessionId: 'verify-isolation',
      host: 'verify',
      paths: {
        workspace: '/workspace',
        state: '/state'
      },
      context: {
        files: [{ path: 'ROLE.md', content: contextRoleText }],
        sshConfig: sshConfigText
      },
      provider: undefined,
      metadata: { verification: 'isolation' }
    }

    const response = await runWasmtime(wasmtime, {
      workspace,
      state,
      context,
      config,
      request
    })
    if (response.error) {
      const error = new Error(response.error.message || 'Guest returned an error during isolation verification.')
      error.code = response.error.code
      throw error
    }
    verifyGuestIsolationContract(response)
    await verifyHostMountEvidence({
      workspace,
      state,
      context,
      contextRole,
      contextRoleText,
      sshConfig,
      sshConfigText
    })
    console.log(JSON.stringify({
      ok: true,
      wasmPath,
      writableMounts: [workspace, state],
      readonlyMounts: [context, config],
      response: {
        content: response.content,
        raw: response.raw
      }
    }, null, 2))
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {})
  }
}

function runWasmtime(wasmtime, { workspace, state, request }) {
  return new Promise((resolve, reject) => {
    const child = spawn(wasmtime, [
      'run',
      '--env',
      'HOME=/workspace',
      '--env',
      'TMPDIR=/workspace/.tmp',
      '--mapdir',
      `/workspace::${workspace}`,
      '--mapdir',
      `/state::${state}`,
      wasmPath
    ], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        PATH: process.env.PATH,
        HOME: workspace
      }
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(stderr.trim() || `wasmtime exited with ${code}`))
        return
      }
      try {
        resolve(JSON.parse(stdout))
      } catch (err) {
        reject(new Error(`Invalid guest JSON response: ${err?.message || err}`))
      }
    })
    child.stdin.end(`${JSON.stringify(request)}\n`)
  })
}

function verifyGuestIsolationContract(response) {
  const raw = response?.raw || {}
  const required = [
    'workspaceWritable',
    'stateWritable',
    'contextReadonly',
    'configReadonly',
    'outsideMountsReadonly'
  ]
  const missing = required.filter((name) => raw[name] !== true)
  if (!missing.length) return
  throw new Error(`Guest isolation contract missing or false: ${missing.join(', ')}`)
}

async function verifyHostMountEvidence({ workspace, state, context, contextRole, contextRoleText, sshConfig, sshConfigText }) {
  await requireText(path.join(workspace, 'wasi-pi-workspace-write-test.txt'), 'workspace writable\n')
  await requireText(path.join(state, 'wasi-pi-state-write-test.txt'), 'state writable\n')
  await requireText(contextRole, contextRoleText)
  await requireText(sshConfig, sshConfigText)
  await requireText(path.join(workspace, '.wasi-pi', 'context', 'ROLE.md'), contextRoleText)
  await requireText(path.join(workspace, '.ssh', 'config'), sshConfigText)
  await requireMissing(path.join(context, 'wasi-pi-context-write-test.txt'), 'context mount was modified')
}

async function requireText(filePath, expected) {
  const actual = await fsp.readFile(filePath, 'utf8').catch(() => undefined)
  if (actual === expected) return
  throw new Error(`Isolation verification expected ${filePath} to contain ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}.`)
}

async function requireMissing(filePath, message) {
  const stat = await fsp.stat(filePath).catch(() => undefined)
  if (!stat) return
  throw new Error(`${message}: ${filePath}`)
}

async function requireFile(filePath) {
  const stat = await fsp.stat(filePath).catch(() => undefined)
  if (!stat?.isFile()) throw new Error(`Missing WASM image: ${filePath}`)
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
