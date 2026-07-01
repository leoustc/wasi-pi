#!/usr/bin/env node
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline/promises'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { createWasiPiRuntime, resolveWasiPiDefaults } from './index.js'

const VERSION = '0.1.0'
const BACKEND_LOGIN_PROVIDERS = new Set(['openai-compatible', 'vllm', 'custom'])

async function main(argv) {
  const [command, ...args] = argv
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    printHelp()
    return 0
  }
  if (command === 'version' || command === '--version' || command === '-v') {
    console.log(VERSION)
    return 0
  }
  if (command === 'doctor') {
    console.log(JSON.stringify(await buildDoctorReport(args), null, 2))
    return 0
  }
  if (command === 'login' && args[0] === 'backend') {
    const backendArgs = args.slice(1)
    const update = await providerFromFlags(backendArgs)
    const savedProvider = await loadProviderConfig()
    const provider = {
      ...(savedProvider?.provider === update.provider ? savedProvider : {}),
      ...update
    }
    if (provider.clearKey) {
      delete provider.apiKeyEnv
      delete provider.apiKeyFile
    }
    await saveProviderConfig(provider)
    printResult({
      ok: true,
      provider: redactProvider(provider),
      stateDir: stateDir()
    }, backendArgs, formatBackendText)
    return 0
  }
  if (command === 'login') {
    const host = readFlag(args, '--host') || 'default'
    const savedProvider = await loadProviderConfig()
    const providerName = readFlag(args, '--provider') || savedProvider?.provider || 'codex'
    const mode = readFlag(args, '--mode') || await defaultLoginMode(providerName)
    const runtime = await createWasiPiRuntime(resolveWasiPiDefaults({
      host,
      backend: selectedBackend(args),
      runtimeImagePath: selectedRuntimeImage(args),
      provider: savedProvider || { provider: providerName }
    }))
    await runtime.start()
    const callbacks = mode === 'interactive' && !wantsJson(args) ? createLoginCallbacks() : undefined
    let result
    try {
      result = await runtime.login({
        provider: providerName,
        mode,
        baseUrl: readFlag(args, '--url') || savedProvider?.baseUrl,
        model: readFlag(args, '--model') || savedProvider?.model,
        from: readFlag(args, '--from'),
        callbacks
      })
    } finally {
      callbacks?.close?.()
      await runtime.stop()
    }
    printResult(result, args, formatProviderText)
    return 0
  }
  if (command === 'logout') {
    const host = readFlag(args, '--host') || 'default'
    const savedProvider = await loadProviderConfig()
    const providerName = readFlag(args, '--provider')
    const runtime = await createWasiPiRuntime(resolveWasiPiDefaults({
      host,
      backend: selectedBackend(args),
      runtimeImagePath: selectedRuntimeImage(args),
      provider: savedProvider || { provider: providerName || 'codex' }
    }))
    await runtime.start()
    try {
      const result = await runtime.logout(providerName ? { provider: providerName } : {})
      printResult(result, args, formatLogoutText)
    } finally {
      await runtime.stop()
    }
    return 0
  }
  if (command === 'snapshot') {
    const host = readFlag(args, '--host') || 'default'
    const runtime = await createWasiPiRuntime(resolveWasiPiDefaults({
      host,
      backend: selectedBackend(args),
      runtimeImagePath: selectedRuntimeImage(args),
      provider: await loadProviderConfig()
    }))
    await runtime.start()
    printResult(await runtime.snapshot(), args, formatSnapshotText)
    await runtime.stop()
    return 0
  }
  if (command === 'prompt') {
    const host = readFlag(args, '--host') || 'default'
    const interactive = hasFlag(args, '-i') || hasFlag(args, '--interactive')
    const prompt = remainingPrompt(args)
    if (!interactive && !prompt) throw new Error('prompt requires text. Example: wasi-pi prompt "hello"')
    const runtime = await createWasiPiRuntime(resolveWasiPiDefaults({
      host,
      backend: selectedBackend(args),
      runtimeImagePath: selectedRuntimeImage(args),
      provider: await loadProviderConfig()
    }))
    await runtime.start()
    try {
      if (interactive) {
        await runInteractivePrompt(runtime)
      } else {
        const result = await runtime.prompt(prompt)
        printResult(result, args, formatPromptText)
      }
    } finally {
      await runtime.stop()
    }
    return 0
  }
  throw new Error(`Unknown command: ${command}`)
}

async function buildDoctorReport(args) {
  const backend = selectedBackend(args)
  const host = readFlag(args, '--host') || 'default'
  const config = resolveWasiPiDefaults({
    host,
    backend,
    runtimeImagePath: selectedRuntimeImage(args),
    provider: await loadProviderConfig()
  })
  const runtime = await createWasiPiRuntime(config)
  await runtime.start()
  try {
    const snapshot = await runtime.snapshot()
    const checks = await buildDoctorChecks(snapshot, config)
    return {
      ok: checks.every((check) => check.ok),
      package: '@leoustc/wasi-pi',
      version: VERSION,
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      backend,
      checks,
      snapshot
    }
  } finally {
    await runtime.stop()
  }
}

async function buildDoctorChecks(snapshot, config) {
  const checks = [
    { name: 'runtime-created', ok: Boolean(snapshot), detail: snapshot?.backend || 'unknown' }
  ]
  if (snapshot.backend !== 'linux-wasm' && snapshot.backend !== 'wasi') {
    checks.push({
      name: 'local-process-warning',
      ok: true,
      detail: 'local-process is usable but does not provide filesystem jail isolation'
    })
    return checks
  }

  const code = snapshot.error?.code
  const image = await inspectRuntimeImage(config)
  checks.push({
    name: 'wasmtime-found',
    ok: code !== 'runtime_missing',
    detail: code === 'runtime_missing' ? snapshot.error.message : 'wasmtime executable found'
  })
  checks.push({
    name: 'runtime-image-present',
    ok: image.exists,
    detail: image.exists ? image.path : image.error
  })
  checks.push({
    name: 'runtime-image-valid-wasm',
    ok: image.validWasm,
    detail: image.validWasm ? 'runtime image has a valid WebAssembly header' : image.error
  })
  checks.push({
    name: 'runtime-manifest-ready',
    ok: image.manifestReady,
    detail: image.manifestDetail
  })
  checks.push({
    name: 'wasmtime-mapdir-supported',
    ok: snapshot.ready,
    detail: code === 'runtime_mapdir_unsupported'
      ? snapshot.error.message
      : (snapshot.ready ? 'wasmtime --mapdir support verified' : 'not verified until wasmtime and runtime image checks pass')
  })
  checks.push({
    name: 'filesystem-jail-active',
    ok: snapshot.ready && snapshot.capabilities?.isolation?.filesystem === 'jail',
    detail: snapshot.ready
      ? 'guest filesystem is mounted through the linux-wasm jail namespace'
      : (snapshot.error?.message || 'backend is not ready')
  })
  checks.push({
    name: 'writable-mounts-only',
    ok: snapshot.ready && snapshot.capabilities?.isolation?.process === 'jail',
    detail: snapshot.ready
      ? 'writable guest mounts are /workspace and /state; context/config are staged read-only'
      : 'run make verify-linux-wasm after installing the runtime image'
  })
  return checks
}

async function inspectRuntimeImage(config) {
  const imagePath = config.runtimeImagePath
  if (!imagePath) {
    return {
      path: undefined,
      exists: false,
      validWasm: false,
      manifestReady: false,
      error: 'runtimeImagePath is not configured',
      manifestDetail: 'runtimeImagePath is not configured'
    }
  }

  const stat = await fsp.stat(imagePath).catch(() => undefined)
  if (!stat?.isFile()) {
    return {
      path: imagePath,
      exists: false,
      validWasm: false,
      manifestReady: false,
      error: `runtime image is missing: ${imagePath}`,
      manifestDetail: `runtime image is missing: ${imagePath}`
    }
  }

  const validWasm = await hasWasmHeader(imagePath)
  const invalidWasmMessage = `runtime image is not a valid WebAssembly module: ${imagePath}`
  const bundled = isBundledRuntimeImage(config.backend, imagePath)
  if (!bundled) {
    return {
      path: imagePath,
      exists: true,
      validWasm,
      manifestReady: validWasm,
      error: validWasm ? undefined : invalidWasmMessage,
      manifestDetail: validWasm ? 'custom runtime image bypasses bundled manifest' : invalidWasmMessage
    }
  }

  const manifestPath = bundledRuntimeManifestPath()
  const manifest = await readJson(manifestPath, undefined)
  if (!manifest) {
    return runtimeImageInspection({
      imagePath,
      validWasm,
      error: invalidWasmMessage,
      manifestReady: false,
      manifestDetail: `missing bundled runtime manifest: ${manifestPath}`
    })
  }
  if (manifest.status !== 'ready') {
    return runtimeImageInspection({
      imagePath,
      validWasm,
      error: invalidWasmMessage,
      manifestReady: false,
      manifestDetail: `bundled runtime manifest is not ready: ${manifest.status}`
    })
  }
  if (!manifest.sha256) {
    return runtimeImageInspection({
      imagePath,
      validWasm,
      error: invalidWasmMessage,
      manifestReady: false,
      manifestDetail: 'bundled runtime manifest is missing sha256'
    })
  }
  const actualSha = await sha256File(imagePath)
  if (manifest.sha256 !== actualSha) {
    return runtimeImageInspection({
      imagePath,
      validWasm,
      error: invalidWasmMessage,
      manifestReady: false,
      manifestDetail: `bundled runtime image checksum mismatch. manifest=${manifest.sha256} actual=${actualSha}`
    })
  }
  if (manifest.size && manifest.size !== stat.size) {
    return runtimeImageInspection({
      imagePath,
      validWasm,
      error: invalidWasmMessage,
      manifestReady: false,
      manifestDetail: `bundled runtime image size mismatch. manifest=${manifest.size} actual=${stat.size}`
    })
  }
  return runtimeImageInspection({
    imagePath,
    validWasm,
    error: invalidWasmMessage,
    manifestReady: validWasm,
    manifestDetail: validWasm ? 'bundled runtime manifest is ready and matches the image' : invalidWasmMessage
  })
}

function runtimeImageInspection({ imagePath, validWasm, error, manifestReady, manifestDetail }) {
  return {
    path: imagePath,
    exists: true,
    validWasm,
    manifestReady,
    error: validWasm ? undefined : error,
    manifestDetail
  }
}

async function hasWasmHeader(filePath) {
  const handle = await fsp.open(filePath, 'r')
  try {
    const buffer = Buffer.alloc(8)
    const { bytesRead } = await handle.read(buffer, 0, 8, 0)
    return bytesRead === 8 && buffer.equals(Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]))
  } finally {
    await handle.close()
  }
}

function isBundledRuntimeImage(backend, imagePath) {
  const bundled = bundledRuntimeImagePath(backend)
  return Boolean(bundled && path.resolve(imagePath) === path.resolve(bundled))
}

function bundledRuntimeImagePath(backend) {
  if (backend !== 'wasi' && backend !== 'linux-wasm') return undefined
  return fileURLToPath(new URL('../runtime/linux-wasm/wasi-pi-runtime.wasm', import.meta.url))
}

function bundledRuntimeManifestPath() {
  return fileURLToPath(new URL('../runtime/linux-wasm/runtime.json', import.meta.url))
}

async function sha256File(filePath) {
  const hash = createHash('sha256')
  hash.update(await fsp.readFile(filePath))
  return hash.digest('hex')
}

function createLoginCallbacks() {
  let rl
  const input = async (question) => {
    rl ||= readline.createInterface({ input: process.stdin, output: process.stdout })
    return rl.question(question)
  }
  return {
    close() {
      rl?.close()
      rl = undefined
    },
    onAuth(info) {
      console.log('\nOpen this URL in your browser:')
      console.log(info.url)
      if (info.instructions) console.log(info.instructions)
      console.log('')
    },
    onDeviceCode(info) {
      console.log('\nOpen this URL in your browser:')
      console.log(info.verificationUri)
      console.log(`Code: ${info.userCode}`)
      if (info.expiresInSeconds) console.log(`Expires in: ${info.expiresInSeconds}s`)
      console.log('')
    },
    async onPrompt(prompt) {
      const answer = await input(`${prompt.message} `)
      if (!answer && !prompt.allowEmpty) throw new Error('Input is required.')
      return answer
    },
    onProgress(message) {
      if (message) console.log(message)
    },
    async onManualCodeInput() {
      return input('Paste authorization code or redirect URL: ')
    },
    async onSelect(prompt) {
      const selected = preferredLoginOption(prompt.options)
      if (selected && selected.includes('device')) return selected

      console.log(prompt.message)
      prompt.options.forEach((option, index) => {
        const marker = option.id === selected ? ' (default)' : ''
        console.log(`  ${index + 1}. ${option.label}${marker}`)
      })
      const defaultIndex = Math.max(0, prompt.options.findIndex((option) => option.id === selected))
      const answer = (await input(`Select [${defaultIndex + 1}]: `)).trim()
      if (!answer) return selected
      const index = Number.parseInt(answer, 10)
      if (Number.isFinite(index) && index >= 1 && index <= prompt.options.length) return prompt.options[index - 1].id
      const matched = prompt.options.find((option) => option.id === answer)
      if (matched) return matched.id
      throw new Error(`Invalid selection: ${answer}`)
    }
  }
}

async function runInteractivePrompt(runtime) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  try {
    console.log('wasi-pi interactive prompt. Type /exit or /quit to leave.')
    for (;;) {
      const text = (await rl.question('you> ')).trim()
      if (!text) continue
      if (text === '/exit' || text === '/quit') break
      const result = await runtime.prompt(text)
      const output = formatPromptText(result)
      if (output) console.log(`pi> ${output}`)
    }
  } catch (err) {
    if (err?.code !== 'ERR_USE_AFTER_CLOSE') throw err
  } finally {
    rl.close()
  }
}

function preferredLoginOption(options = []) {
  return options.find((option) => option.id === 'device_code')?.id ||
    options.find((option) => option.id?.includes?.('device'))?.id ||
    options[0]?.id
}

function isDeviceLoginProvider(provider) {
  return provider === 'codex' || provider === 'openai-codex'
}

async function defaultLoginMode(provider) {
  if (!isDeviceLoginProvider(provider)) return 'reuse'
  return await hasStoredProviderAuth('openai-codex') ? 'reuse' : 'interactive'
}

async function hasStoredProviderAuth(provider) {
  const auth = await readJson(path.join(stateDir(), 'auth.json'), {})
  return Boolean(auth?.[provider])
}

function readFlag(args, name) {
  const idx = args.indexOf(name)
  if (idx === -1) return undefined
  return args[idx + 1]
}

function readRepeatedFlag(args, name) {
  const values = []
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] !== name) continue
    if (args[i + 1] !== undefined) values.push(args[i + 1])
    i += 1
  }
  return values
}

function hasFlag(args, name) {
  return args.includes(name)
}

function remainingPrompt(args) {
  const filtered = []
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--host' || args[i] === '--backend' || args[i] === '--runtime-image') {
      i += 1
      continue
    }
    if (args[i] === '--json' || args[i] === '-i' || args[i] === '--interactive') continue
    filtered.push(args[i])
  }
  return filtered.join(' ').trim()
}

function selectedBackend(args) {
  return readFlag(args, '--backend') || process.env.WASI_PI_BACKEND || 'local-process'
}

function selectedRuntimeImage(args) {
  return readFlag(args, '--runtime-image') || process.env.WASI_PI_MODULE
}

function wantsJson(args) {
  return hasFlag(args, '--json')
}

function printResult(value, args, formatter) {
  if (wantsJson(args)) {
    console.log(JSON.stringify(value, null, 2))
    return
  }
  console.log(formatter(value))
}

function formatPromptText(result) {
  if (result.error && result.error.code !== 'pi_unavailable') return `Error: ${result.error.message}`
  return result.content || ''
}

function formatProviderText(result) {
  const isLogin = isDeviceLoginProvider(result.provider)
  const lines = [
    isLogin
      ? (result.loggedIn ? 'Login successful.' : 'Login not configured.')
      : (result.loggedIn ? 'Backend auth configured.' : 'Backend auth not configured.'),
    `Provider: ${result.provider}`,
    result.piProvider && result.piProvider !== result.provider ? `Pi provider: ${result.piProvider}` : null,
    result.model ? `Model: ${result.model}` : null,
    result.baseUrl ? `Base URL: ${result.baseUrl}` : null,
    `Logged in: ${Boolean(result.loggedIn)}`,
    `Auth source: ${result.authSource || 'none'}`
  ].filter(Boolean)
  return lines.join('\n')
}

function formatLogoutText(result) {
  if (result.scope === 'all') {
    return [
      'Logout successful.',
      'Cleared Codex login and backend settings.',
      `Logged in: ${Boolean(result.loggedIn)}`,
      `Auth source: ${result.authSource || 'none'}`
    ].join('\n')
  }
  const isLogin = isDeviceLoginProvider(result.provider)
  const lines = [
    isLogin ? 'Logout successful.' : 'Backend credentials cleared.',
    `Provider: ${result.provider}`,
    result.piProvider && result.piProvider !== result.provider ? `Pi provider: ${result.piProvider}` : null,
    `Logged in: ${Boolean(result.loggedIn)}`,
    `Auth source: ${result.authSource || 'none'}`
  ].filter(Boolean)
  return lines.join('\n')
}

function formatBackendText(result) {
  const provider = result.provider || {}
  return [
    'Backend saved.',
    `Provider: ${provider.provider}`,
    provider.model ? `Model: ${provider.model}` : null,
    provider.baseUrl ? `Base URL: ${provider.baseUrl}` : null,
    provider.apiKeyEnv ? `API key env: ${provider.apiKeyEnv}` : null,
    provider.apiKeyFile ? 'API key file: <stored>' : null,
    `State: ${result.stateDir}`
  ].filter(Boolean).join('\n')
}

function formatSnapshotText(snapshot) {
  return [
    `Backend: ${snapshot.backend}`,
    `Host: ${snapshot.host || 'default'}`,
    `Ready: ${Boolean(snapshot.ready)}`,
    `Workspace: ${snapshot.workspaceDir}`,
    `State: ${snapshot.stateDir}`,
    snapshot.provider ? `Provider: ${snapshot.provider.provider}` : null,
    snapshot.provider?.model ? `Model: ${snapshot.provider.model}` : null,
    snapshot.provider?.baseUrl ? `Base URL: ${snapshot.provider.baseUrl}` : null,
    snapshot.provider ? `Auth source: ${snapshot.provider.authSource || 'none'}` : null,
    `Filesystem isolation: ${snapshot.capabilities?.isolation?.filesystem || 'unknown'}`,
    `Process isolation: ${snapshot.capabilities?.isolation?.process || 'unknown'}`
  ].filter(Boolean).join('\n')
}

async function providerFromFlags(args) {
  const provider = readFlag(args, '--type') || readFlag(args, '--provider')
  if (!provider) throw new Error('login backend requires --type <openai-compatible|vllm|custom>')
  if (!BACKEND_LOGIN_PROVIDERS.has(provider)) throw new Error(`Unsupported backend login provider: ${provider}`)
  const apiKey = readFlag(args, '--api-key')
  const config = {
    provider,
    baseUrl: readFlag(args, '--url') || readFlag(args, '--base-url'),
    model: readFlag(args, '--model'),
    apiKeyEnv: readFlag(args, '--api-key-env'),
    apiKeyFile: readFlag(args, '--api-key-file'),
    headers: parseHeaders(readRepeatedFlag(args, '--header'))
  }
  if (apiKey) {
    const filePath = path.join(stateDir(), 'provider-api-key')
    await fsp.mkdir(stateDir(), { recursive: true })
    await fsp.writeFile(filePath, `${apiKey}\n`, { mode: 0o600 })
    await fsp.chmod(filePath, 0o600).catch(() => {})
    config.apiKeyFile = filePath
    config.apiKey = apiKey
  }
  if (hasFlag(args, '--clear-key')) {
    config.apiKeyEnv = undefined
    config.apiKeyFile = undefined
    config.clearKey = true
    await fsp.rm(path.join(stateDir(), 'provider-api-key'), { force: true }).catch(() => {})
  }
  return Object.fromEntries(Object.entries(config).filter(([, value]) => value !== undefined && value !== ''))
}

async function saveProviderConfig(provider) {
  await fsp.mkdir(stateDir(), { recursive: true })
  await writePiProviderFiles(provider)
  const savedProvider = { ...provider }
  delete savedProvider.apiKey
  delete savedProvider.clearKey
  await fsp.writeFile(providerConfigPath(), JSON.stringify(savedProvider, null, 2), { mode: 0o600 })
  await fsp.chmod(providerConfigPath(), 0o600).catch(() => {})
}

async function writePiProviderFiles(provider) {
  const providerId = provider.provider
  if (!providerId) return
  const authPath = path.join(stateDir(), 'auth.json')
  const modelsPath = path.join(stateDir(), 'models.json')
  const settingsPath = path.join(stateDir(), 'settings.json')
  if (provider.clearKey) {
    const auth = await readJson(authPath, {})
    delete auth[providerId]
    await fsp.writeFile(authPath, JSON.stringify(auth, null, 2), { mode: 0o600 })
    await fsp.chmod(authPath, 0o600).catch(() => {})
  }
  if (provider.apiKey || provider.apiKeyEnv || provider.apiKeyFile) {
    const auth = await readJson(authPath, {})
    auth[providerId] = {
      type: 'api_key',
      key: provider.apiKey ? provider.apiKey : provider.apiKeyEnv ? `$${provider.apiKeyEnv}` : `!cat ${shellQuote(provider.apiKeyFile)}`
    }
    await fsp.writeFile(authPath, JSON.stringify(auth, null, 2), { mode: 0o600 })
    await fsp.chmod(authPath, 0o600).catch(() => {})
  }
  if ((provider.provider === 'vllm' || provider.provider === 'openai-compatible' || provider.provider === 'custom') && provider.baseUrl && provider.model) {
    const models = await readJson(modelsPath, { providers: {} })
    models.providers ||= {}
    models.providers[providerId] = {
      baseUrl: provider.baseUrl,
      api: 'openai-completions',
      headers: provider.headers,
      compat: provider.provider === 'vllm'
        ? { supportsDeveloperRole: false, supportsReasoningEffort: false }
        : undefined,
      models: [{ id: provider.model }]
    }
    if (!models.providers[providerId].compat) delete models.providers[providerId].compat
    if (!models.providers[providerId].headers) delete models.providers[providerId].headers
    await fsp.writeFile(modelsPath, JSON.stringify(models, null, 2), { mode: 0o600 })
    await fsp.chmod(modelsPath, 0o600).catch(() => {})

    const settings = await readJson(settingsPath, {})
    settings.defaultProvider = providerId
    settings.defaultModel = provider.model
    await fsp.writeFile(settingsPath, JSON.stringify(settings, null, 2), { mode: 0o600 })
    await fsp.chmod(settingsPath, 0o600).catch(() => {})
  }
}

function parseHeaders(values) {
  if (!values.length) return undefined
  const headers = {}
  for (const value of values) {
    const index = value.indexOf(':')
    if (index <= 0) throw new Error(`Invalid --header value: ${value}`)
    const name = value.slice(0, index).trim()
    const headerValue = value.slice(index + 1).trim()
    if (!name) throw new Error(`Invalid --header value: ${value}`)
    headers[name] = headerValue
  }
  return headers
}

async function readJson(filePath, fallback) {
  try {
    return JSON.parse(await fsp.readFile(filePath, 'utf8'))
  } catch {
    return fallback
  }
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`
}

async function loadProviderConfig() {
  try {
    return JSON.parse(await fsp.readFile(providerConfigPath(), 'utf8'))
  } catch {
    return undefined
  }
}

function providerConfigPath() {
  return path.join(defaultConfig().stateDir, 'provider.json')
}

function stateDir() {
  return defaultConfig().stateDir
}

function defaultConfig() {
  return resolveWasiPiDefaults({ backend: 'local-process' })
}

function redactProvider(provider) {
  return {
    provider: provider.provider,
    model: provider.model,
    baseUrl: provider.baseUrl,
    apiKeyEnv: provider.apiKeyEnv,
    apiKeyFile: provider.apiKeyFile ? '<stored>' : undefined
  }
}

function printHelp() {
  console.log(`wasi-pi ${VERSION}

Usage:
  wasi-pi help
  wasi-pi version
  wasi-pi doctor [--backend local-process|wasi|linux-wasm]
  wasi-pi login
  wasi-pi login backend --type vllm --url <url> --model <model> [--api-key <key>]
  wasi-pi login backend --type openai-compatible --url <url> --model <model> [--api-key-env <env>]
  wasi-pi login backend --type <provider> --clear-key
  wasi-pi login --mode reuse [--from <auth.json>]
  wasi-pi logout
  wasi-pi snapshot [--host <host>] [--backend local-process|wasi|linux-wasm]
  wasi-pi prompt [--host <host>] [--backend local-process|wasi|linux-wasm] "<prompt>"
  wasi-pi prompt -i
  Add --json to print the full JSON result.

Auth modes:
  wasi-pi login uses Codex device-code OAuth.
  wasi-pi login backend stores URL/API-key model provider settings.
  wasi-pi logout clears Codex auth and backend settings.
  wasi-pi login backend --clear-key only clears backend credentials and keeps URL/model settings.

Backend examples:
  wasi-pi login backend --type vllm --url http://127.0.0.1:8000/v1 --model qwen2.5-coder
  wasi-pi login backend --type openai-compatible --url https://api.openai.com/v1 --model gpt-4.1 --api-key-env OPENAI_API_KEY

Current backend:
  local-process is usable today and does not provide filesystem isolation.
  wasi/linux-wasm can be selected, but require a runtime executable and WASI_PI_MODULE image.
  Login uses Pi AgentSession SDK auth. The default is Codex device-code login.
`)
}

main(process.argv.slice(2)).then((code) => {
  process.exitCode = code
}).catch((err) => {
  console.error(err && err.message ? err.message : String(err))
  process.exitCode = 1
})
