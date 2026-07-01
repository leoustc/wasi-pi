import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { mkdtemp, rm } from 'node:fs/promises'
import fsp from 'node:fs/promises'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { createWasiPiRuntime, resolveWasiPiDefaults } from '../src/index.js'

const execFileAsync = promisify(execFile)
const stubEnv = { ...process.env, WASI_PI_DISABLE_AGENTSESSION: '1' }

function runCliWithInput(args, input, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['src/cli.js', ...args], {
      cwd: path.resolve('.'),
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe']
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0) resolve({ stdout, stderr })
      else reject(new Error(`CLI exited with ${code}\n${stderr}`))
    })
    child.stdin.end(input)
  })
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function sha256Buffer(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
}

function closeServer(server) {
  return new Promise((resolve, reject) => {
    server.close((err) => err ? reject(err) : resolve())
  })
}

test('resolveWasiPiDefaults returns absolute default paths', () => {
  const config = resolveWasiPiDefaults()
  assert.equal(config.backend, 'local-process')
  assert.equal(config.host, 'default')
  assert.ok(path.isAbsolute(config.workspaceDir))
  assert.ok(config.workspaceDir.endsWith(path.join('.wasi-pi', 'agents', 'default')))
})

test('runtime rejects unresolved tilde paths', async () => {
  await assert.rejects(
    createWasiPiRuntime({
      host: '<host>',
      workspaceDir: '~/.wasi-pi/agents/<host>',
      stateDir: '/tmp/state',
      contextDir: '/tmp/context',
      sshConfigPath: '/tmp/ssh_config',
      backend: 'local-process'
    }),
    /Expand "~"/
  )
})

test('local-process runtime starts, prompts, snapshots, and stops', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wasi-pi-'))
  const previous = process.env.WASI_PI_DISABLE_AGENTSESSION
  process.env.WASI_PI_DISABLE_AGENTSESSION = '1'
  try {
    const runtime = await createWasiPiRuntime({
      host: '<host>',
      workspaceDir: path.join(tmp, 'workspace'),
      stateDir: path.join(tmp, 'state'),
      contextDir: tmp,
      sshConfigPath: path.join(tmp, 'ssh_config'),
      backend: 'local-process'
    })
    const events = []
    runtime.on('event', (event) => events.push(event))
    const started = await runtime.start()
    assert.equal(started.ready, true)
    assert.equal(started.capabilities.isolation.filesystem, 'none')
    assert.equal(started.capabilities.isolation.process, 'child-process')
    assert.equal(started.capabilities.limits.cpu, 'none')
    assert.equal(started.capabilities.limits.memory, 'none')

    const result = await runtime.prompt('hello')
    assert.equal(result.role, 'assistant')
    assert.equal(result.backend, 'local-process')
    assert.match(result.content, /Fallback local-process backend is active/)

    const snapshot = await runtime.snapshot()
    assert.equal(snapshot.ready, true)
    assert.ok(snapshot.usage.workspaceBytes > 0)
    assert.ok(events.some((event) => event.type === 'status'))

    await runtime.stop()
    const stopped = await runtime.snapshot()
    assert.equal(stopped.ready, false)
  } finally {
    if (previous === undefined) delete process.env.WASI_PI_DISABLE_AGENTSESSION
    else process.env.WASI_PI_DISABLE_AGENTSESSION = previous
    await rm(tmp, { recursive: true, force: true })
  }
})

test('linux-wasm runtime reports unavailable without a wasm runner', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wasi-pi-linux-wasm-'))
  const previousPath = process.env.PATH
  const previousRuntime = process.env.WASI_PI_RUNTIME
  const previousModule = process.env.WASI_PI_MODULE
  process.env.PATH = ''
  delete process.env.WASI_PI_RUNTIME
  delete process.env.WASI_PI_MODULE
  try {
    const runtime = await createWasiPiRuntime({
      host: '<host>',
      workspaceDir: path.join(tmp, 'workspace'),
      stateDir: path.join(tmp, 'state'),
      contextDir: tmp,
      sshConfigPath: path.join(tmp, 'ssh_config'),
      backend: 'linux-wasm'
    })
    const started = await runtime.start()
    assert.equal(started.backend, 'linux-wasm')
    assert.equal(started.ready, false)
    assert.equal(started.capabilities.isolation.filesystem, 'none')
    assert.equal(started.error.code, 'runtime_missing')

    const result = await runtime.prompt('hello')
    assert.equal(result.backend, 'linux-wasm')
    assert.equal(result.error.code, 'backend_unavailable')
    assert.match(result.content, /No supported WASI\/Linux-wasm runtime found/)
  } finally {
    if (previousPath === undefined) delete process.env.PATH
    else process.env.PATH = previousPath
    if (previousRuntime === undefined) delete process.env.WASI_PI_RUNTIME
    else process.env.WASI_PI_RUNTIME = previousRuntime
    if (previousModule === undefined) delete process.env.WASI_PI_MODULE
    else process.env.WASI_PI_MODULE = previousModule
    await rm(tmp, { recursive: true, force: true })
  }
})

test('linux-wasm runtime expects the bundled runtime image', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wasi-pi-linux-wasm-image-'))
  const previousPath = process.env.PATH
  const previousRuntime = process.env.WASI_PI_RUNTIME
  const previousModule = process.env.WASI_PI_MODULE
  const fakeRuntime = path.join(tmp, 'wasmtime')
  await fsp.writeFile(fakeRuntime, '#!/bin/sh\nexit 0\n')
  await fsp.chmod(fakeRuntime, 0o755)
  process.env.PATH = tmp
  delete process.env.WASI_PI_RUNTIME
  delete process.env.WASI_PI_MODULE
  try {
    const runtime = await createWasiPiRuntime({
      host: '<host>',
      workspaceDir: path.join(tmp, 'workspace'),
      stateDir: path.join(tmp, 'state'),
      contextDir: tmp,
      sshConfigPath: path.join(tmp, 'ssh_config'),
      backend: 'linux-wasm'
    })
    const started = await runtime.start()
    assert.equal(started.backend, 'linux-wasm')
    assert.equal(started.ready, false)
    assert.equal(started.error.code, 'bundled_runtime_missing')
    assert.match(started.error.message, /runtime\/linux-wasm\/wasi-pi-runtime\.wasm/)
  } finally {
    if (previousPath === undefined) delete process.env.PATH
    else process.env.PATH = previousPath
    if (previousRuntime === undefined) delete process.env.WASI_PI_RUNTIME
    else process.env.WASI_PI_RUNTIME = previousRuntime
    if (previousModule === undefined) delete process.env.WASI_PI_MODULE
    else process.env.WASI_PI_MODULE = previousModule
    await rm(tmp, { recursive: true, force: true })
  }
})

test('linux-wasm runtime rejects invalid wasm images', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wasi-pi-linux-wasm-invalid-'))
  const previousRuntime = process.env.WASI_PI_RUNTIME
  const fakeRuntime = path.join(tmp, 'wasmtime')
  const fakeModule = path.join(tmp, 'not-wasm.wasm')
  await fsp.writeFile(fakeRuntime, '#!/bin/sh\nexit 0\n')
  await fsp.chmod(fakeRuntime, 0o755)
  await fsp.writeFile(fakeModule, 'not wasm')
  process.env.WASI_PI_RUNTIME = fakeRuntime
  try {
    const runtime = await createWasiPiRuntime({
      host: '<host>',
      workspaceDir: path.join(tmp, 'workspace'),
      stateDir: path.join(tmp, 'state'),
      contextDir: tmp,
      sshConfigPath: path.join(tmp, 'ssh_config'),
      runtimeImagePath: fakeModule,
      backend: 'linux-wasm'
    })
    const started = await runtime.start()
    assert.equal(started.ready, false)
    assert.equal(started.error.code, 'invalid_runtime_image')
  } finally {
    if (previousRuntime === undefined) delete process.env.WASI_PI_RUNTIME
    else process.env.WASI_PI_RUNTIME = previousRuntime
    await rm(tmp, { recursive: true, force: true })
  }
})

test('linux-wasm prompt runs through wasmtime with explicit mounts', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wasi-pi-linux-wasm-run-'))
  const previousRuntime = process.env.WASI_PI_RUNTIME
  const previousTestMounts = process.env.WASI_PI_TEST_HOST_PATH_MOUNTS
  const previousSkipPreflight = process.env.WASI_PI_TEST_SKIP_RUNTIME_PREFLIGHT
  const previousNodeEnv = process.env.NODE_ENV
  const capturePath = path.join(tmp, 'capture.json')
  const fakeRuntime = path.join(tmp, 'wasmtime')
  const fakeModule = path.join(tmp, 'wasi-pi-runtime.wasm')
  await fsp.writeFile(fakeModule, Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]))
  await fsp.writeFile(fakeRuntime, `#!/bin/sh
if [ "$1" = "run" ] && [ "$2" = "--help" ]; then
  printf '%s\\n' '--mapdir'
  exit 0
fi
printf '%s\\n' "$@" > ${JSON.stringify(capturePath)}
input="$(cat)"
printf '{"content":"from wasm","raw":{"input":%s},"events":[{"type":"backend","text":"fake wasm"}]}' "$input"
`)
  await fsp.chmod(fakeRuntime, 0o755)
  process.env.WASI_PI_RUNTIME = fakeRuntime
  process.env.WASI_PI_TEST_HOST_PATH_MOUNTS = '1'
  process.env.WASI_PI_TEST_SKIP_RUNTIME_PREFLIGHT = '1'
  process.env.NODE_ENV = 'test'
  try {
    const runtime = await createWasiPiRuntime({
      host: '<host>',
      workspaceDir: path.join(tmp, 'workspace'),
      stateDir: path.join(tmp, 'state'),
      contextDir: path.join(tmp, 'context'),
      sshConfigPath: path.join(tmp, 'ssh_config'),
      runtimeImagePath: fakeModule,
      backend: 'linux-wasm'
    })
    await fsp.mkdir(path.join(tmp, 'context'), { recursive: true })
    await fsp.writeFile(path.join(tmp, 'context', 'ROLE.md'), 'role')
    await fsp.writeFile(path.join(tmp, 'ssh_config'), 'Host test\n')
    const started = await runtime.start()
    assert.equal(started.ready, true)
    assert.equal(started.capabilities.isolation.filesystem, 'jail')

    const result = await runtime.prompt('hello from test')
    assert.equal(result.content, 'from wasm')
    assert.equal(result.raw.wasm.input.prompt, 'hello from test')
    assert.equal(result.raw.wasm.input.paths.workspace, '/workspace')
    assert.equal(result.raw.wasm.input.paths.state, '/state')
    assert.equal(result.raw.wasm.input.paths.context, undefined)
    assert.equal(result.raw.wasm.input.paths.sshConfig, undefined)
    assert.equal(result.raw.wasm.input.context.files[0].path, 'ROLE.md')
    assert.equal(result.raw.wasm.input.context.files[0].content, 'role')
    assert.equal(result.raw.wasm.input.context.sshConfig, 'Host test\n')

    const argv = await fsp.readFile(capturePath, 'utf8')
    assert.match(argv, /^run\n/)
    assert.match(argv, /HOME=\/workspace\n/)
    assert.match(argv, /TMPDIR=\/workspace\/\.tmp\n/)
    assert.match(argv, new RegExp(`${escapeRegExp(path.join(tmp, 'workspace'))}\\n`))
    assert.match(argv, new RegExp(`${escapeRegExp(path.join(tmp, 'state'))}\\n`))
    assert.doesNotMatch(argv, /\/context::/)
    assert.doesNotMatch(argv, /\/config::/)
    assert.match(argv, new RegExp(`${escapeRegExp(fakeModule)}\\n?$`))
  } finally {
    if (previousRuntime === undefined) delete process.env.WASI_PI_RUNTIME
    else process.env.WASI_PI_RUNTIME = previousRuntime
    if (previousTestMounts === undefined) delete process.env.WASI_PI_TEST_HOST_PATH_MOUNTS
    else process.env.WASI_PI_TEST_HOST_PATH_MOUNTS = previousTestMounts
    if (previousSkipPreflight === undefined) delete process.env.WASI_PI_TEST_SKIP_RUNTIME_PREFLIGHT
    else process.env.WASI_PI_TEST_SKIP_RUNTIME_PREFLIGHT = previousSkipPreflight
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = previousNodeEnv
    await rm(tmp, { recursive: true, force: true })
  }
})

test('linux-wasm real wasmtime args use guest mount namespace', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wasi-pi-linux-wasm-mapdir-'))
  const previousRuntime = process.env.WASI_PI_RUNTIME
  const previousTestMounts = process.env.WASI_PI_TEST_HOST_PATH_MOUNTS
  const previousSkipPreflight = process.env.WASI_PI_TEST_SKIP_RUNTIME_PREFLIGHT
  const previousNodeEnv = process.env.NODE_ENV
  const capturePath = path.join(tmp, 'capture.json')
  const fakeRuntime = path.join(tmp, 'wasmtime')
  const fakeModule = path.join(tmp, 'wasi-pi-runtime.wasm')
  await fsp.writeFile(fakeModule, Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]))
  await fsp.writeFile(fakeRuntime, `#!/bin/sh
if [ "$1" = "run" ] && [ "$2" = "--help" ]; then
  printf '%s\\n' '--mapdir'
  exit 0
fi
printf '%s\\n' "$@" > ${JSON.stringify(capturePath)}
input="$(cat)"
printf '{"content":"from wasm","raw":{"input":%s},"events":[{"type":"backend","text":"fake wasm"}]}' "$input"
`)
  await fsp.chmod(fakeRuntime, 0o755)
  process.env.WASI_PI_RUNTIME = fakeRuntime
  delete process.env.WASI_PI_TEST_HOST_PATH_MOUNTS
  process.env.WASI_PI_TEST_SKIP_RUNTIME_PREFLIGHT = '1'
  process.env.NODE_ENV = 'test'
  try {
    const runtime = await createWasiPiRuntime({
      host: '<host>',
      workspaceDir: path.join(tmp, 'workspace'),
      stateDir: path.join(tmp, 'state'),
      contextDir: path.join(tmp, 'context'),
      sshConfigPath: path.join(tmp, 'ssh_config'),
      runtimeImagePath: fakeModule,
      backend: 'linux-wasm'
    })
    await fsp.mkdir(path.join(tmp, 'context'), { recursive: true })
    await fsp.writeFile(path.join(tmp, 'ssh_config'), 'Host test\n')
    await runtime.start()
    const result = await runtime.prompt('hello from mapped test')
    assert.equal(result.raw.wasm.input.paths.workspace, '/workspace')
    assert.equal(result.raw.wasm.input.paths.state, '/state')

    const argv = await fsp.readFile(capturePath, 'utf8')
    assert.match(argv, /^run\n--env\nHOME=\/workspace\n--env\nTMPDIR=\/workspace\/\.tmp\n--mapdir\n/)
    assert.match(argv, new RegExp(`/workspace::${escapeRegExp(path.join(tmp, 'workspace'))}\\n`))
    assert.match(argv, new RegExp(`/state::${escapeRegExp(path.join(tmp, 'state'))}\\n`))
    assert.doesNotMatch(argv, /\/context::/)
    assert.doesNotMatch(argv, /\/config::/)
  } finally {
    if (previousRuntime === undefined) delete process.env.WASI_PI_RUNTIME
    else process.env.WASI_PI_RUNTIME = previousRuntime
    if (previousTestMounts === undefined) delete process.env.WASI_PI_TEST_HOST_PATH_MOUNTS
    else process.env.WASI_PI_TEST_HOST_PATH_MOUNTS = previousTestMounts
    if (previousSkipPreflight === undefined) delete process.env.WASI_PI_TEST_SKIP_RUNTIME_PREFLIGHT
    else process.env.WASI_PI_TEST_SKIP_RUNTIME_PREFLIGHT = previousSkipPreflight
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = previousNodeEnv
    await rm(tmp, { recursive: true, force: true })
  }
})

test('linux-wasm runtime requires wasmtime mapdir support', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wasi-pi-linux-wasm-no-mapdir-'))
  const previousRuntime = process.env.WASI_PI_RUNTIME
  const fakeRuntime = path.join(tmp, 'wasmtime')
  const fakeModule = path.join(tmp, 'wasi-pi-runtime.wasm')
  await fsp.writeFile(fakeModule, Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]))
  await fsp.writeFile(fakeRuntime, `#!/bin/sh
if [ "$1" = "run" ] && [ "$2" = "--help" ]; then
  printf '%s\\n' '--dir'
  exit 0
fi
exit 0
`)
  await fsp.chmod(fakeRuntime, 0o755)
  process.env.WASI_PI_RUNTIME = fakeRuntime
  try {
    const runtime = await createWasiPiRuntime({
      host: '<host>',
      workspaceDir: path.join(tmp, 'workspace'),
      stateDir: path.join(tmp, 'state'),
      contextDir: path.join(tmp, 'context'),
      sshConfigPath: path.join(tmp, 'ssh_config'),
      runtimeImagePath: fakeModule,
      backend: 'linux-wasm'
    })
    const started = await runtime.start()
    assert.equal(started.ready, false)
    assert.equal(started.error.code, 'runtime_mapdir_unsupported')
  } finally {
    if (previousRuntime === undefined) delete process.env.WASI_PI_RUNTIME
    else process.env.WASI_PI_RUNTIME = previousRuntime
    await rm(tmp, { recursive: true, force: true })
  }
})

test('linux-wasm bundled runtime requires ready manifest checksum', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wasi-pi-linux-wasm-manifest-'))
  const previousRuntime = process.env.WASI_PI_RUNTIME
  const fakeRuntime = path.join(tmp, 'wasmtime')
  const runtimeDir = path.resolve('runtime/linux-wasm')
  const bundledModule = path.join(runtimeDir, 'wasi-pi-runtime.wasm')
  const previousModule = await fsp.readFile(bundledModule).catch(() => undefined)
  const manifestPath = path.join(runtimeDir, 'runtime.json')
  const previousManifest = await fsp.readFile(manifestPath, 'utf8')
  await fsp.writeFile(fakeRuntime, '#!/bin/sh\nexit 0\n')
  await fsp.chmod(fakeRuntime, 0o755)
  await fsp.writeFile(bundledModule, Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]))
  process.env.WASI_PI_RUNTIME = fakeRuntime
  try {
    const runtime = await createWasiPiRuntime({
      host: '<host>',
      workspaceDir: path.join(tmp, 'workspace'),
      stateDir: path.join(tmp, 'state'),
      contextDir: tmp,
      sshConfigPath: path.join(tmp, 'ssh_config'),
      backend: 'linux-wasm'
    })
    const started = await runtime.start()
    assert.equal(started.ready, false)
    assert.equal(started.error.code, 'runtime_manifest_not_ready')
  } finally {
    if (previousModule) await fsp.writeFile(bundledModule, previousModule)
    else await rm(bundledModule, { force: true })
    await fsp.writeFile(manifestPath, previousManifest)
    if (previousRuntime === undefined) delete process.env.WASI_PI_RUNTIME
    else process.env.WASI_PI_RUNTIME = previousRuntime
    await rm(tmp, { recursive: true, force: true })
  }
})

test('linux-wasm bundled runtime requires manifest contract', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wasi-pi-linux-wasm-manifest-contract-'))
  const previousRuntime = process.env.WASI_PI_RUNTIME
  const fakeRuntime = path.join(tmp, 'wasmtime')
  const runtimeDir = path.resolve('runtime/linux-wasm')
  const bundledModule = path.join(runtimeDir, 'wasi-pi-runtime.wasm')
  const manifestPath = path.join(runtimeDir, 'runtime.json')
  const previousModule = await fsp.readFile(bundledModule).catch(() => undefined)
  const previousManifest = await fsp.readFile(manifestPath, 'utf8')
  const wasm = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00])
  await fsp.writeFile(fakeRuntime, '#!/bin/sh\nexit 0\n')
  await fsp.chmod(fakeRuntime, 0o755)
  await fsp.writeFile(bundledModule, wasm)
  const manifest = JSON.parse(previousManifest)
  manifest.status = 'ready'
  manifest.size = wasm.length
  manifest.sha256 = sha256Buffer(wasm)
  manifest.mounts = { ...manifest.mounts, workspace: '/wrong-workspace' }
  await fsp.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  process.env.WASI_PI_RUNTIME = fakeRuntime
  try {
    const runtime = await createWasiPiRuntime({
      host: '<host>',
      workspaceDir: path.join(tmp, 'workspace'),
      stateDir: path.join(tmp, 'state'),
      contextDir: tmp,
      sshConfigPath: path.join(tmp, 'ssh_config'),
      backend: 'linux-wasm'
    })
    const started = await runtime.start()
    assert.equal(started.ready, false)
    assert.equal(started.error.code, 'runtime_manifest_invalid')
    assert.match(started.error.message, /manifest mount workspace/)
  } finally {
    if (previousModule) await fsp.writeFile(bundledModule, previousModule)
    else await rm(bundledModule, { force: true })
    await fsp.writeFile(manifestPath, previousManifest)
    if (previousRuntime === undefined) delete process.env.WASI_PI_RUNTIME
    else process.env.WASI_PI_RUNTIME = previousRuntime
    await rm(tmp, { recursive: true, force: true })
  }
})

test('linux-wasm isolation verifier requires guest contract flags', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wasi-pi-verify-contract-'))
  const previousPath = process.env.PATH
  const fakeWasmtime = path.join(tmp, 'wasmtime')
  const fakeWasmtimeImpl = path.join(tmp, 'fake-wasmtime.mjs')
  const fakeModule = path.join(tmp, 'wasi-pi-runtime.wasm')
  const fakeBadModule = path.join(tmp, 'bad-runtime.wasm')
  await fsp.writeFile(fakeModule, Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]))
  await fsp.writeFile(fakeBadModule, Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]))
  await fsp.writeFile(fakeWasmtimeImpl, `
import fsp from 'node:fs/promises'
import path from 'node:path'

const args = process.argv.slice(2)
if (args[0] === 'run' && args[1] === '--help') {
  console.log('--mapdir')
  process.exit(0)
}

const mounts = {}
for (let i = 0; i < args.length; i += 1) {
  if (args[i] !== '--mapdir') continue
  const [guest, host] = args[++i].split('::')
  mounts[guest] = host
}
let input = ''
process.stdin.setEncoding('utf8')
for await (const chunk of process.stdin) input += chunk
const request = JSON.parse(input || '{}')

await fsp.writeFile(path.join(mounts['/workspace'], 'wasi-pi-workspace-write-test.txt'), 'workspace writable\\n')
await fsp.writeFile(path.join(mounts['/state'], 'wasi-pi-state-write-test.txt'), 'state writable\\n')
await fsp.mkdir(path.join(mounts['/workspace'], '.wasi-pi', 'context'), { recursive: true })
await fsp.mkdir(path.join(mounts['/workspace'], '.ssh'), { recursive: true })
for (const file of request.context?.files || []) {
  await fsp.writeFile(path.join(mounts['/workspace'], '.wasi-pi', 'context', file.path), file.content || '')
}
await fsp.writeFile(path.join(mounts['/workspace'], '.ssh', 'config'), request.context?.sshConfig || '')

const bad = args.some((arg) => arg.includes('bad-runtime.wasm'))
process.stdout.write(JSON.stringify({
  content: 'Isolation self-test passed.',
  raw: {
    runtime: 'fake-linux-wasm-guest',
    workspaceWritable: true,
    stateWritable: true,
    contextReadonly: true,
    configReadonly: true,
    outsideMountsReadonly: !bad
  }
}))
`)
  await fsp.writeFile(fakeWasmtime, `#!/bin/sh
exec ${shellQuote(process.execPath)} ${shellQuote(fakeWasmtimeImpl)} "$@"
`)
  await fsp.chmod(fakeWasmtime, 0o755)
  const env = {
    ...process.env,
    PATH: `${tmp}${path.delimiter}${previousPath || ''}`,
    WASI_PI_MODULE: fakeModule
  }
  try {
    const ok = await execFileAsync(process.execPath, ['runtime/linux-wasm/verify-isolation.mjs'], {
      cwd: path.resolve('.'),
      env
    })
    const parsed = JSON.parse(ok.stdout)
    assert.equal(parsed.ok, true)
    assert.equal(parsed.response.raw.outsideMountsReadonly, true)

    await assert.rejects(
      execFileAsync(process.execPath, ['runtime/linux-wasm/verify-isolation.mjs'], {
        cwd: path.resolve('.'),
        env: { ...env, WASI_PI_MODULE: fakeBadModule }
      }),
      /Guest isolation contract missing or false: outsideMountsReadonly/
    )
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

test('linux-wasm runtime package includes guest AgentSession entrypoint', async () => {
  const guestPath = path.resolve('runtime/linux-wasm/guest-agent.js')
  const manifest = JSON.parse(await fsp.readFile(path.resolve('runtime/linux-wasm/runtime.json'), 'utf8'))
  const source = await fsp.readFile(guestPath, 'utf8')
  assert.equal(manifest.entrypoint, '/runtime/guest-agent.js')
  assert.match(source, /createAgentSession/)
  assert.match(source, /verify-isolation/)
  assert.match(source, /readonly_mount_writable/)
  assert.match(source, /outsideMountsReadonly/)
  assert.match(source, /process\.stdin/)
  assert.match(source, /process\.stdout/)
})

test('linux-wasm runtime has build and isolation verification scaffolding', async () => {
  const dockerfile = await fsp.readFile(path.resolve('runtime/linux-wasm/rootfs/Dockerfile'), 'utf8')
  const buildScript = await fsp.readFile(path.resolve('runtime/linux-wasm/build-image.mjs'), 'utf8')
  const installScript = await fsp.readFile(path.resolve('runtime/linux-wasm/install-image.mjs'), 'utf8')
  const validateScript = await fsp.readFile(path.resolve('runtime/linux-wasm/validate-image.mjs'), 'utf8')
  const verifyScript = await fsp.readFile(path.resolve('runtime/linux-wasm/verify-isolation.mjs'), 'utf8')
  const toolchainScript = await fsp.readFile(path.resolve('runtime/linux-wasm/check-toolchain.mjs'), 'utf8')
  const workflow = await fsp.readFile(path.resolve('.github/workflows/linux-wasm-runtime.yml'), 'utf8')
  const dockerignore = await fsp.readFile(path.resolve('.dockerignore'), 'utf8')
  const makefile = await fsp.readFile(path.resolve('Makefile'), 'utf8')
  const sdkSource = await fsp.readFile(path.resolve('src/index.js'), 'utf8')
  const manifestSource = await fsp.readFile(path.resolve('src/runtime-manifest.js'), 'utf8')
  const pkg = JSON.parse(await fsp.readFile(path.resolve('package.json'), 'utf8'))
  assert.match(dockerfile, /openssh-client/)
  assert.match(dockerfile, /ENTRYPOINT \["node", "\/runtime\/guest-agent\.js"\]/)
  assert.match(buildScript, /c2w/)
  assert.match(buildScript, /sha256/)
  assert.match(buildScript, /Built runtime image is not a valid WebAssembly module/)
  assert.match(installScript, /--sha256/)
  assert.match(installScript, /--url <https-url>/)
  assert.match(installScript, /Installing a runtime image from URL requires --sha256/)
  assert.match(installScript, /Runtime image SHA-256 mismatch/)
  assert.match(validateScript, /Runtime image SHA-256 mismatch/)
  assert.match(validateScript, /validateManifestContract/)
  assert.match(validateScript, /validateLinuxWasmRuntimeManifest/)
  assert.match(verifyScript, /verify-isolation/)
  assert.match(verifyScript, /verifyHostMountEvidence/)
  assert.match(verifyScript, /verifyGuestIsolationContract/)
  assert.ok(verifyScript.includes('(^|\\s)--mapdir(\\s|$)'))
  assert.match(verifyScript, /Guest isolation contract missing or false/)
  assert.match(verifyScript, /wasi-pi-workspace-write-test\.txt/)
  assert.match(verifyScript, /\.wasi-pi/)
  assert.match(toolchainScript, /wasmtime-mapdir/)
  assert.match(toolchainScript, /runtime-manifest-contract/)
  assert.match(toolchainScript, /validateLinuxWasmRuntimeManifest/)
  assert.match(toolchainScript, /c2w/)
  assert.match(sdkSource, /validateBundledRuntimeManifest/)
  assert.match(sdkSource, /validateLinuxWasmRuntimeManifest/)
  assert.match(sdkSource, /runtime_manifest_invalid/)
  assert.match(manifestSource, /validateLinuxWasmRuntimeManifest/)
  assert.match(manifestSource, /wasi-pi-runtime\.wasm/)
  assert.match(manifestSource, /requires\.tools is missing/)
  assert.match(manifestSource, /network\.outbound must be "broad"/)
  assert.match(workflow, /make build-linux-wasm/)
  assert.match(workflow, /make verify-linux-wasm/)
  assert.match(dockerignore, /runtime\/linux-wasm\/wasi-pi-runtime\.wasm/)
  assert.match(makefile, /doctor-linux-wasm/)
  assert.match(makefile, /URL=https:\/\/\.\.\.\/wasi-pi-runtime\.wasm/)
  assert.match(makefile, /Use IMAGE or URL, not both/)
  assert.match(makefile, /SHA256 is required when installing runtime image from URL/)
  assert.equal(pkg.scripts['build:linux-wasm'], 'node runtime/linux-wasm/build-image.mjs')
  assert.equal(pkg.scripts['doctor:linux-wasm'], 'node runtime/linux-wasm/check-toolchain.mjs')
  assert.equal(pkg.scripts['install:linux-wasm'], 'node runtime/linux-wasm/install-image.mjs')
  assert.equal(pkg.scripts['validate:linux-wasm'], 'node runtime/linux-wasm/validate-image.mjs')
  assert.equal(pkg.scripts['verify:linux-wasm'], 'node runtime/linux-wasm/verify-isolation.mjs')
  assert.match(pkg.scripts.check, /src\/runtime-manifest\.js/)
  assert.match(pkg.scripts.prepublishOnly, /npm run verify:linux-wasm/)
})

test('linux-wasm installer accepts a pinned prebuilt wasm image', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wasi-pi-install-image-'))
  const runtimeDir = path.resolve('runtime/linux-wasm')
  const bundledModule = path.join(runtimeDir, 'wasi-pi-runtime.wasm')
  const manifestPath = path.join(runtimeDir, 'runtime.json')
  const previousModule = await fsp.readFile(bundledModule).catch(() => undefined)
  const previousManifest = await fsp.readFile(manifestPath, 'utf8')
  const wasm = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00])
  const source = path.join(tmp, 'prebuilt.wasm')
  await fsp.writeFile(source, wasm)
  try {
    const result = await execFileAsync(process.execPath, [
      'runtime/linux-wasm/install-image.mjs',
      '--image',
      source,
      '--sha256',
      sha256Buffer(wasm)
    ], { cwd: path.resolve('.') })
    const parsed = JSON.parse(result.stdout)
    assert.equal(parsed.ok, true)
    assert.equal(parsed.sha256, sha256Buffer(wasm))
    const installed = await fsp.readFile(bundledModule)
    assert.deepEqual(installed, wasm)
    const manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8'))
    assert.equal(manifest.status, 'ready')
    assert.equal(manifest.sha256, sha256Buffer(wasm))
    assert.equal(manifest.size, wasm.length)
    assert.equal(manifest.source, source)
  } finally {
    if (previousModule) await fsp.writeFile(bundledModule, previousModule)
    else await rm(bundledModule, { force: true })
    await fsp.writeFile(manifestPath, previousManifest)
    await rm(tmp, { recursive: true, force: true })
  }
})

test('linux-wasm installer accepts a pinned prebuilt wasm URL', async (t) => {
  const runtimeDir = path.resolve('runtime/linux-wasm')
  const bundledModule = path.join(runtimeDir, 'wasi-pi-runtime.wasm')
  const manifestPath = path.join(runtimeDir, 'runtime.json')
  const previousModule = await fsp.readFile(bundledModule).catch(() => undefined)
  const previousManifest = await fsp.readFile(manifestPath, 'utf8')
  const wasm = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00])
  const server = createServer((req, res) => {
    if (req.url !== '/wasi-pi-runtime.wasm') {
      res.writeHead(404)
      res.end()
      return
    }
    res.writeHead(200, {
      'content-type': 'application/wasm',
      'content-length': String(wasm.length)
    })
    res.end(wasm)
  })
  try {
    await listen(server)
  } catch (err) {
    if (err?.code === 'EACCES' || err?.code === 'EPERM') {
      t.skip(`sandbox does not allow localhost listener: ${err.code}`)
      return
    }
    throw err
  }
  const address = server.address()
  const url = `http://127.0.0.1:${address.port}/wasi-pi-runtime.wasm`
  try {
    const result = await execFileAsync(process.execPath, [
      'runtime/linux-wasm/install-image.mjs',
      '--url',
      url,
      '--sha256',
      sha256Buffer(wasm)
    ], { cwd: path.resolve('.') })
    const parsed = JSON.parse(result.stdout)
    assert.equal(parsed.ok, true)
    assert.equal(parsed.sha256, sha256Buffer(wasm))
    const installed = await fsp.readFile(bundledModule)
    assert.deepEqual(installed, wasm)
    const manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8'))
    assert.equal(manifest.status, 'ready')
    assert.equal(manifest.source, url)
  } finally {
    await closeServer(server)
    if (previousModule) await fsp.writeFile(bundledModule, previousModule)
    else await rm(bundledModule, { force: true })
    await fsp.writeFile(manifestPath, previousManifest)
  }
})

test('linux-wasm installer requires sha256 for URL installs', async () => {
  await assert.rejects(
    execFileAsync(process.execPath, [
      'runtime/linux-wasm/install-image.mjs',
      '--url',
      'https://example.com/wasi-pi-runtime.wasm'
    ], { cwd: path.resolve('.') }),
    /Installing a runtime image from URL requires --sha256/
  )
})

test('linux-wasm installer rejects incomplete wasm headers', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wasi-pi-install-invalid-header-'))
  const runtimeDir = path.resolve('runtime/linux-wasm')
  const bundledModule = path.join(runtimeDir, 'wasi-pi-runtime.wasm')
  const manifestPath = path.join(runtimeDir, 'runtime.json')
  const previousModule = await fsp.readFile(bundledModule).catch(() => undefined)
  const previousManifest = await fsp.readFile(manifestPath, 'utf8')
  const source = path.join(tmp, 'invalid.wasm')
  await fsp.writeFile(source, Buffer.from([0x00, 0x61, 0x73, 0x6d]))
  try {
    await assert.rejects(
      execFileAsync(process.execPath, [
        'runtime/linux-wasm/install-image.mjs',
        '--image',
        source
      ], { cwd: path.resolve('.') }),
      /Runtime image is not a valid WebAssembly module/
    )
  } finally {
    if (previousModule) await fsp.writeFile(bundledModule, previousModule)
    else await rm(bundledModule, { force: true })
    await fsp.writeFile(manifestPath, previousManifest)
    await rm(tmp, { recursive: true, force: true })
  }
})

test('sdk defaults match cli storage conventions', () => {
  const config = resolveWasiPiDefaults()
  assert.equal(config.host, 'default')
  assert.ok(config.workspaceDir.endsWith(path.join('.wasi-pi', 'agents', 'default')))
  assert.ok(config.stateDir.endsWith(path.join('.wasi-pi', 'state')))
  assert.ok(config.contextDir.endsWith(path.join('.wasi-pi', 'context')))
  assert.ok(config.sshConfigPath.endsWith(path.join('.ssh', 'config')))
})

test('cli can select linux-wasm backend and fail safely', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wasi-pi-cli-linux-wasm-'))
  try {
    const env = {
      ...process.env,
      HOME: tmp,
      PATH: '',
      WASI_PI_RUNTIME: '',
      WASI_PI_MODULE: ''
    }
    const result = await execFileAsync(process.execPath, [
      'src/cli.js',
      'snapshot',
      '--backend',
      'linux-wasm',
      '--json'
    ], { cwd: path.resolve('.'), env })
    const parsed = JSON.parse(result.stdout)
    assert.equal(parsed.backend, 'linux-wasm')
    assert.equal(parsed.ready, false)
    assert.equal(parsed.error.code, 'runtime_missing')
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

test('cli doctor reports linux-wasm readiness checks', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wasi-pi-cli-doctor-linux-wasm-'))
  try {
    const env = {
      ...process.env,
      HOME: tmp,
      PATH: '',
      WASI_PI_RUNTIME: '',
      WASI_PI_MODULE: ''
    }
    const result = await execFileAsync(process.execPath, [
      'src/cli.js',
      'doctor',
      '--backend',
      'linux-wasm'
    ], { cwd: path.resolve('.'), env })
    const parsed = JSON.parse(result.stdout)
    assert.equal(parsed.ok, false)
    assert.equal(parsed.backend, 'linux-wasm')
    assert.equal(parsed.snapshot.error.code, 'runtime_missing')
    assert.equal(parsed.checks.find((check) => check.name === 'wasmtime-found').ok, false)
    assert.equal(parsed.checks.find((check) => check.name === 'runtime-image-present').ok, false)
    assert.equal(parsed.checks.find((check) => check.name === 'runtime-image-valid-wasm').ok, false)
    assert.equal(parsed.checks.find((check) => check.name === 'runtime-manifest-ready').ok, false)
    assert.equal(parsed.checks.find((check) => check.name === 'wasmtime-mapdir-supported').ok, false)
    assert.equal(parsed.checks.find((check) => check.name === 'filesystem-jail-active').ok, false)
    assert.equal(parsed.checks.find((check) => check.name === 'writable-mounts-only').ok, false)
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

test('cli prompt is text by default and json with --json', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wasi-pi-cli-'))
  try {
    const env = { ...stubEnv, HOME: tmp }
    const textResult = await execFileAsync(process.execPath, ['src/cli.js', 'prompt', 'hello'], { cwd: path.resolve('.'), env })
    assert.match(textResult.stdout, /Fallback local-process backend is active/)
    assert.doesNotMatch(textResult.stdout.trim(), /^\{/)

    const jsonResult = await execFileAsync(process.execPath, ['src/cli.js', 'prompt', 'hello', '--json'], { cwd: path.resolve('.'), env })
    const parsed = JSON.parse(jsonResult.stdout)
    assert.equal(parsed.role, 'assistant')
    assert.equal(parsed.backend, 'local-process')
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

test('cli prompt interactive mode keeps runtime for multiple prompts', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wasi-pi-cli-interactive-'))
  try {
    const env = { ...stubEnv, HOME: tmp }
    const result = await runCliWithInput(['prompt', '-i'], 'hello\n/exit\n', { env })
    assert.match(result.stdout, /wasi-pi interactive prompt/)
    assert.match(result.stdout, /pi> Pi backend is not available yet/)
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

test('cli prompt interactive flag does not require initial prompt text', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wasi-pi-cli-interactive-empty-'))
  try {
    const env = { ...stubEnv, HOME: tmp }
    const result = await runCliWithInput(['prompt', '--interactive'], '/quit\n', { env })
    assert.match(result.stdout, /wasi-pi interactive prompt/)
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

test('cli backend writes pi-compatible auth and models files', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wasi-pi-backend-'))
  try {
    const env = { ...process.env, HOME: tmp }
    await execFileAsync(process.execPath, [
      'src/cli.js',
      'login',
      'backend',
      '--type',
      'vllm',
      '--url',
      'http://127.0.0.1:8000/v1',
      '--model',
      'qwen',
      '--api-key',
      'local'
    ], { cwd: path.resolve('.'), env })
    const auth = JSON.parse(await fsp.readFile(path.join(tmp, '.wasi-pi', 'state', 'auth.json'), 'utf8'))
    const models = JSON.parse(await fsp.readFile(path.join(tmp, '.wasi-pi', 'state', 'models.json'), 'utf8'))
    const settings = JSON.parse(await fsp.readFile(path.join(tmp, '.wasi-pi', 'state', 'settings.json'), 'utf8'))
    assert.equal(auth.vllm.type, 'api_key')
    assert.equal(auth.vllm.key, 'local')
    assert.equal(models.providers.vllm.baseUrl, 'http://127.0.0.1:8000/v1')
    assert.equal(models.providers.vllm.apiKey, undefined)
    assert.equal(models.providers.vllm.models[0].id, 'qwen')
    assert.equal(settings.defaultProvider, 'vllm')
    assert.equal(settings.defaultModel, 'qwen')

    const status = await execFileAsync(process.execPath, ['src/cli.js', 'login'], { cwd: path.resolve('.'), env })
    assert.match(status.stdout, /Provider: vllm/)
    assert.match(status.stdout, /Logged in: true/)
    assert.doesNotMatch(status.stdout, /Open this URL/)
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

test('cli rejects legacy backend command', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wasi-pi-legacy-backend-'))
  try {
    const env = { ...process.env, HOME: tmp }
    await assert.rejects(
      execFileAsync(process.execPath, ['src/cli.js', 'backend', '--type', 'vllm'], { cwd: path.resolve('.'), env }),
      /Unknown command: backend/
    )
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

test('cli backend clear-key removes stale auth and preserves endpoint config', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wasi-pi-clear-key-'))
  try {
    const env = { ...process.env, HOME: tmp }
    await execFileAsync(process.execPath, [
      'src/cli.js',
      'login',
      'backend',
      '--type',
      'vllm',
      '--url',
      'http://127.0.0.1:8000/v1',
      '--model',
      'qwen',
      '--api-key',
      'local'
    ], { cwd: path.resolve('.'), env })

    await execFileAsync(process.execPath, ['src/cli.js', 'login',
      'backend', '--type', 'vllm', '--clear-key'], { cwd: path.resolve('.'), env })

    const stateDir = path.join(tmp, '.wasi-pi', 'state')
    const provider = JSON.parse(await fsp.readFile(path.join(stateDir, 'provider.json'), 'utf8'))
    const auth = JSON.parse(await fsp.readFile(path.join(stateDir, 'auth.json'), 'utf8'))
    const models = JSON.parse(await fsp.readFile(path.join(stateDir, 'models.json'), 'utf8'))
    assert.equal(provider.baseUrl, 'http://127.0.0.1:8000/v1')
    assert.equal(provider.model, 'qwen')
    assert.equal(provider.apiKeyFile, undefined)
    assert.equal(auth.vllm, undefined)
    assert.equal(models.providers.vllm.baseUrl, 'http://127.0.0.1:8000/v1')
    assert.equal(models.providers.vllm.apiKey, undefined)

    const status = await execFileAsync(process.execPath, ['src/cli.js', 'login'], { cwd: path.resolve('.'), env })
    assert.match(status.stdout, /Provider: vllm/)
    assert.match(status.stdout, /Backend auth not configured/)
    assert.match(status.stdout, /Logged in: false/)
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

test('cli logout clears backend credential and backend selection', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wasi-pi-backend-logout-'))
  try {
    const env = { ...process.env, HOME: tmp }
    await execFileAsync(process.execPath, [
      'src/cli.js',
      'login',
      'backend',
      '--type',
      'vllm',
      '--url',
      'http://127.0.0.1:8000/v1',
      '--model',
      'qwen',
      '--api-key',
      'local'
    ], { cwd: path.resolve('.'), env })

    const result = await execFileAsync(process.execPath, ['src/cli.js', 'logout'], { cwd: path.resolve('.'), env })
    assert.match(result.stdout, /Logout successful/)
    assert.match(result.stdout, /Cleared Codex login and backend settings/)
    assert.match(result.stdout, /Logged in: false/)

    const stateDir = path.join(tmp, '.wasi-pi', 'state')
    const auth = JSON.parse(await fsp.readFile(path.join(stateDir, 'auth.json'), 'utf8'))
    const models = JSON.parse(await fsp.readFile(path.join(stateDir, 'models.json'), 'utf8'))
    const settings = JSON.parse(await fsp.readFile(path.join(stateDir, 'settings.json'), 'utf8'))
    await assert.rejects(fsp.stat(path.join(stateDir, 'provider.json')), /ENOENT/)
    assert.equal(auth.vllm, undefined)
    assert.equal(models.providers.vllm, undefined)
    assert.equal(settings.defaultProvider, undefined)
    assert.equal(settings.defaultModel, undefined)

    const status = await execFileAsync(process.execPath, ['src/cli.js', 'login', '--mode', 'reuse'], { cwd: path.resolve('.'), env })
    assert.match(status.stdout, /Provider: codex/)
    assert.match(status.stdout, /Logged in: false/)
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

test('cli logout removes stored codex auth', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wasi-pi-logout-'))
  try {
    const env = { ...process.env, HOME: tmp }
    const authDir = path.join(tmp, '.wasi-pi', 'state')
    await fsp.mkdir(authDir, { recursive: true })
    await fsp.writeFile(path.join(authDir, 'auth.json'), JSON.stringify({
      'openai-codex': {
        type: 'oauth',
        access: 'access',
        refresh: 'refresh',
        expires: 9999999999999
      }
    }))

    const result = await execFileAsync(process.execPath, ['src/cli.js', 'logout'], { cwd: path.resolve('.'), env })
    assert.match(result.stdout, /Logout successful/)
    assert.match(result.stdout, /Logged in: false/)

    const auth = JSON.parse(await fsp.readFile(path.join(authDir, 'auth.json'), 'utf8'))
    assert.equal(auth['openai-codex'], undefined)
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

test('cli codex reuse selects an authenticated codex model', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wasi-pi-codex-model-'))
  try {
    const env = { ...process.env, HOME: tmp }
    const piAuthDir = path.join(tmp, '.pi', 'agent')
    await fsp.mkdir(piAuthDir, { recursive: true })
    await fsp.writeFile(path.join(piAuthDir, 'auth.json'), JSON.stringify({
      'openai-codex': {
        type: 'oauth',
        access: 'access',
        refresh: 'refresh',
        expires: 9999999999999
      }
    }))

    const result = await execFileAsync(process.execPath, ['src/cli.js', 'login', '--mode', 'reuse'], { cwd: path.resolve('.'), env })
    assert.match(result.stdout, /Login successful/)
    assert.match(result.stdout, /Provider: codex/)
    assert.match(result.stdout, /Model: gpt-5\.5/)

    const stateDir = path.join(tmp, '.wasi-pi', 'state')
    const provider = JSON.parse(await fsp.readFile(path.join(stateDir, 'provider.json'), 'utf8'))
    const settings = JSON.parse(await fsp.readFile(path.join(stateDir, 'settings.json'), 'utf8'))
    assert.equal(provider.provider, 'codex')
    assert.equal(provider.piProvider, 'openai-codex')
    assert.equal(provider.model, 'gpt-5.5')
    assert.equal(settings.defaultProvider, 'openai-codex')
    assert.equal(settings.defaultModel, 'gpt-5.5')
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

test('cli login reuses stored codex auth without starting device flow', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wasi-pi-codex-reuse-'))
  try {
    const env = { ...process.env, HOME: tmp }
    const stateDir = path.join(tmp, '.wasi-pi', 'state')
    await fsp.mkdir(stateDir, { recursive: true })
    await fsp.writeFile(path.join(stateDir, 'auth.json'), JSON.stringify({
      'openai-codex': {
        type: 'oauth',
        access: 'access',
        refresh: 'refresh',
        expires: 9999999999999
      }
    }))

    const result = await execFileAsync(process.execPath, ['src/cli.js', 'login'], { cwd: path.resolve('.'), env })
    assert.match(result.stdout, /Login successful/)
    assert.match(result.stdout, /Provider: codex/)
    assert.match(result.stdout, /Model: gpt-5\.5/)
    assert.doesNotMatch(result.stdout, /Open this URL/)
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})
