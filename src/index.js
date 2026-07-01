import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fork, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { validateLinuxWasmRuntimeManifest } from './runtime-manifest.js'

const DEFAULT_LIMITS = Object.freeze({
  cpu: { cores: 2 },
  memory: { maxBytes: 1024 * 1024 * 1024 },
  disk: { tempMaxBytes: 1024 * 1024 * 1024 },
  process: { idleTimeoutMs: 30 * 60 * 1000 },
  io: { maxResponseBytes: 10 * 1024 * 1024 }
})

const LOCAL_PROCESS_CAPABILITIES = Object.freeze({
  backend: 'local-process',
  isolation: {
    filesystem: 'none',
    process: 'child-process',
    network: 'broad'
  },
  limits: {
    cpu: 'none',
    memory: 'none',
    disk: 'checked',
    output: 'bounded'
  }
})

const UNAVAILABLE_WASM_CAPABILITIES = Object.freeze({
  backend: 'linux-wasm',
  isolation: {
    filesystem: 'none',
    process: 'none',
    network: 'broad'
  },
  limits: {
    cpu: 'none',
    memory: 'none',
    disk: 'checked',
    output: 'bounded'
  }
})

const SUPPORTED_BACKENDS = new Set(['local-process', 'wasi', 'linux-wasm'])
const SUPPORTED_PROVIDERS = new Set(['codex', 'openai-codex', 'openai-compatible', 'vllm', 'custom'])
const DEFAULT_CODEX_MODEL = 'gpt-5.5'

export function resolveWasiPiDefaults(options = {}) {
  const host = String(options.host || 'default').trim()
  const home = os.homedir()
  const baseDir = options.baseDir ? requireAbsolutePath(options.baseDir, 'baseDir') : path.join(home, '.wasi-pi')
  return {
    host,
    workspaceDir: path.join(baseDir, 'agents', host),
    stateDir: path.join(baseDir, 'state'),
    contextDir: path.join(baseDir, 'context'),
    sshConfigPath: path.join(home, '.ssh', 'config'),
    runtimeImagePath: options.runtimeImagePath || process.env.WASI_PI_MODULE || bundledRuntimeImagePath(options.backend),
    backend: options.backend || 'local-process',
    provider: options.provider,
    limits: mergeLimits(options.limits)
  }
}

export async function createWasiPiRuntime(config) {
  const normalized = normalizeConfig(config)
  if (normalized.backend === 'wasi' || normalized.backend === 'linux-wasm') return new WasmJailRuntime(normalized)
  return new LocalProcessWasiPiRuntime(normalized)
}

function normalizeConfig(config) {
  if (!config || typeof config !== 'object') throw new Error('createWasiPiRuntime requires a config object.')
  const host = String(config.host || 'default').trim()
  const backend = config.backend || 'local-process'
  if (!SUPPORTED_BACKENDS.has(backend)) throw new Error(`Unsupported backend: ${backend}`)
  const normalized = {
    host,
    workspaceDir: requireAbsolutePath(config.workspaceDir, 'workspaceDir'),
    stateDir: requireAbsolutePath(config.stateDir, 'stateDir'),
    contextDir: requireAbsolutePath(config.contextDir, 'contextDir'),
    sshConfigPath: requireAbsolutePath(config.sshConfigPath, 'sshConfigPath'),
    runtimeImagePath: config.runtimeImagePath ? requireAbsolutePath(config.runtimeImagePath, 'runtimeImagePath') : undefined,
    backend,
    provider: config.provider ? sanitizeProviderConfig(config.provider) : undefined,
    limits: mergeLimits(config.limits)
  }
  return normalized
}

function requireAbsolutePath(value, name) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`config.${name} is required.`)
  if (value.startsWith('~')) throw new Error(`config.${name} must be an absolute path. Expand "~" before creating the runtime.`)
  if (!path.isAbsolute(value)) throw new Error(`config.${name} must be an absolute path.`)
  return path.resolve(value)
}

function mergeLimits(limits = {}) {
  return {
    cpu: { ...DEFAULT_LIMITS.cpu, ...(limits.cpu || {}) },
    memory: { ...DEFAULT_LIMITS.memory, ...(limits.memory || {}) },
    disk: { ...DEFAULT_LIMITS.disk, ...(limits.disk || {}) },
    process: { ...DEFAULT_LIMITS.process, ...(limits.process || {}) },
    io: { ...DEFAULT_LIMITS.io, ...(limits.io || {}) }
  }
}

function sanitizeProviderConfig(provider) {
  if (!provider || typeof provider !== 'object') throw new Error('provider config must be an object.')
  const name = provider.provider
  if (!SUPPORTED_PROVIDERS.has(name)) throw new Error(`Unsupported provider: ${name}`)
  return omitUndefined({
    provider: name,
    model: provider.model,
    baseUrl: provider.baseUrl,
    apiKeyEnv: provider.apiKeyEnv,
    apiKeyFile: provider.apiKeyFile,
    headers: provider.headers && typeof provider.headers === 'object' ? { ...provider.headers } : undefined
  })
}

function omitUndefined(value) {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined))
}

class EventHub {
  #listeners = new Set()

  on(event, listener) {
    if (event !== 'event') throw new Error(`Unsupported event channel: ${event}`)
    if (typeof listener !== 'function') throw new Error('listener must be a function.')
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  emit(event) {
    for (const listener of this.#listeners) {
      try {
        listener(event)
      } catch {
        // Listener failures must not break runtime lifecycle.
      }
    }
  }
}

class LocalProcessWasiPiRuntime {
  #config
  #events = new EventHub()
  #sessionId = randomUUID()
  #startedAt = undefined
  #ready = false
  #provider = undefined
  #worker = undefined
  #workerSeq = 0
  #workerPending = new Map()
  #usage = {
    stdoutBytes: 0,
    stderrBytes: 0,
    restartCount: 0
  }

  constructor(config) {
    this.#config = config
    this.#provider = config.provider ? providerSnapshot(config.provider, inferAuthSource(config.provider)) : undefined
  }

  on(event, listener) {
    return this.#events.on(event, listener)
  }

  async start() {
    this.#events.emit({ type: 'status', state: 'starting', detail: 'starting local-process backend' })
    await fsp.mkdir(this.#config.workspaceDir, { recursive: true })
    await fsp.mkdir(this.#config.stateDir, { recursive: true })
    await this.#writeWorkflowSeed()
    this.#startedAt = new Date().toISOString()
    this.#ready = true
    await this.#refreshUsage()
    this.#events.emit({ type: 'status', state: 'ready', detail: 'local-process backend ready; no isolation claim' })
    return this.snapshot()
  }

  async prompt(text, options = {}) {
    const prompt = String(text || '').trim()
    if (!prompt) {
      return this.#promptResult('Send a prompt string for the assistant.', { error: { message: 'Prompt is empty.', code: 'empty_prompt' } })
    }
    if (!this.#ready) await this.start()
    const maxPromptBytes = this.#config.limits.io?.maxPromptBytes
    if (maxPromptBytes && Buffer.byteLength(prompt) > maxPromptBytes) {
      const error = {
        message: 'Prompt exceeds maxPromptBytes.',
        code: 'output_limit_exceeded',
        limit: maxPromptBytes,
        observed: Buffer.byteLength(prompt)
      }
      this.#events.emit({ type: 'limit', error })
      return this.#promptResult(error.message, { error })
    }

    this.#events.emit({ type: 'status', state: 'running', detail: 'processing prompt' })
    const timeoutMs = options.timeoutMs || this.#config.limits.process?.maxRuntimeMs
    if (timeoutMs && timeoutMs < 1) {
      return this.#promptResult('Prompt timeout is invalid.', { error: { message: 'timeoutMs must be positive.', code: 'invalid_timeout' } })
    }

    const workflowPath = path.join(this.#config.workspaceDir, 'WORKFLOW.md')
    const result = await this.#runPiPrompt(prompt, workflowPath, options)
    this.#usage.stdoutBytes += Buffer.byteLength(result.content)
    await this.#refreshUsage()
    this.#events.emit({ type: 'usage', usage: { ...this.#usage } })
    this.#events.emit({ type: 'status', state: 'ready', detail: 'prompt complete' })
    return enforceResponseLimit(result, this.#config.limits, (error) => this.#events.emit({ type: 'limit', error }))
  }

  async login(options) {
    const providerName = options?.provider || this.#provider?.provider || this.#config.provider?.provider
    if (!SUPPORTED_PROVIDERS.has(providerName)) throw new Error(`Unsupported provider: ${providerName}`)
    const piProvider = toPiProviderId(providerName)
    const config = sanitizeProviderConfig({
      ...(this.#config.provider || {}),
      provider: providerName,
      baseUrl: options?.baseUrl || this.#config.provider?.baseUrl,
      model: options?.model || this.#config.provider?.model
    })
    await fsp.mkdir(this.#config.stateDir, { recursive: true })
    const authPath = path.join(this.#config.stateDir, 'auth.json')
    let authSource = inferAuthSource(config)

    if ((options?.mode || 'interactive') === 'interactive') {
      const sdk = await loadPiSdk()
      const authStorage = sdk.AuthStorage.create(authPath)
      await authStorage.login(piProvider, normalizeLoginCallbacks(options?.callbacks, this.#events))
      authStorage.reload?.()
      authSource = authStorage.hasAuth?.(piProvider) ? 'state' : inferAuthSource(config)
      config.model ||= await chooseDefaultModelId(this.#config.stateDir, piProvider)
      await writeSettingsDefaults(this.#config.stateDir, { provider: piProvider, model: config.model })
    } else if (options?.mode === 'reuse') {
      authSource = await reuseExistingPiAuth({
        stateDir: this.#config.stateDir,
        provider: piProvider,
        from: options?.from
      }) || inferAuthSource(config)
      if (authSource !== 'none') {
        config.model ||= await chooseDefaultModelId(this.#config.stateDir, piProvider)
        await writeSettingsDefaults(this.#config.stateDir, { provider: piProvider, model: config.model })
      }
    } else {
      throw new Error(`Unsupported login mode: ${options?.mode}`)
    }

    this.#provider = {
      ...providerSnapshot({ ...config, piProvider }, authSource),
      loggedIn: authSource !== 'none'
    }
    await fsp.writeFile(
      path.join(this.#config.stateDir, 'provider.json'),
      JSON.stringify(redactProviderSnapshot(this.#provider), null, 2)
    )
    this.#events.emit({ type: 'status', state: 'ready', detail: `provider configured: ${providerName}` })
    return this.#provider
  }

  async logout(options = {}) {
    await fsp.mkdir(this.#config.stateDir, { recursive: true })
    const sdk = await loadPiSdk()
    const authStorage = sdk.AuthStorage.create(path.join(this.#config.stateDir, 'auth.json'))

    const providerNames = options.provider
      ? [options.provider]
      : uniqueProviders(['codex', this.#config.provider?.provider, ...(authStorage.list?.() || [])])
    for (const providerName of providerNames) {
      if (!SUPPORTED_PROVIDERS.has(providerName)) continue
      const piProvider = toPiProviderId(providerName)
      authStorage.logout(piProvider)
      await clearProviderRuntimeConfig(this.#config.stateDir, piProvider)
    }
    await removeOwnedApiKeyFile(this.#config.stateDir, this.#config.provider?.apiKeyFile)
    await fsp.rm(path.join(this.#config.stateDir, 'provider.json'), { force: true }).catch(() => {})
    this.#config.provider = undefined
    const providerName = options.provider || 'codex'
    this.#provider = {
      ...providerSnapshot({ provider: providerName, piProvider: toPiProviderId(providerName) }, 'none'),
      scope: options.provider ? 'provider' : 'all',
      cleared: providerNames.map(toPiProviderId)
    }
    this.#events.emit({ type: 'status', state: 'ready', detail: options.provider ? `provider logged out: ${providerName}` : 'all providers logged out' })
    return this.#provider
  }

  async configureModel(config) {
    const provider = sanitizeProviderConfig(config)
    this.#config.provider = provider
    this.#provider = providerSnapshot(provider, inferAuthSource(provider))
    this.#events.emit({ type: 'status', state: 'ready', detail: `model configured: ${provider.provider}` })
    return this.#provider
  }

  async restart() {
    this.#events.emit({ type: 'status', state: 'restarting', detail: 'restarting local-process backend' })
    this.#disposePiSession()
    this.#ready = false
    this.#usage.restartCount = (this.#usage.restartCount || 0) + 1
    return this.start()
  }

  async stop() {
    this.#disposePiSession()
    this.#ready = false
    this.#events.emit({ type: 'status', state: 'exited', detail: 'runtime stopped' })
  }

  async snapshot() {
    await this.#refreshUsage()
    return {
      backend: this.#config.backend,
      host: this.#config.host,
      workspaceDir: this.#config.workspaceDir,
      stateDir: this.#config.stateDir,
      startedAt: this.#startedAt,
      ready: this.#ready,
      provider: this.#provider ? redactProviderSnapshot(this.#provider) : undefined,
      capabilities: LOCAL_PROCESS_CAPABILITIES,
      limits: this.#config.limits,
      usage: { ...this.#usage }
    }
  }

  async #writeWorkflowSeed() {
    const workflowPath = path.join(this.#config.workspaceDir, 'WORKFLOW.md')
    if (fs.existsSync(workflowPath)) return
    const workflow = [
      '# wasi-pi Workspace Workflow',
      '',
      'Do coding locally, copy artifacts to the remote host, then run them with SSH.',
      '',
      '```text',
      'write local script/code -> review -> scp to remote -> ssh -t <host> bash <remote-script>',
      '```',
      '',
      '- Put scripts under `scripts/`.',
      '- Put logs under `logs/`.',
      '- Prefer SSH config aliases over raw hostnames.'
    ].join('\n')
    await fsp.writeFile(workflowPath, workflow)
  }

  async #runPiPrompt(prompt, workflowPath, options) {
    try {
      if (process.env.WASI_PI_DISABLE_AGENTSESSION === '1') {
        throw new Error('Pi AgentSession disabled by WASI_PI_DISABLE_AGENTSESSION=1.')
      }
      const timeoutMs = options.timeoutMs || this.#config.limits.process?.maxRuntimeMs
      const response = await withTimeout(this.#sendWorker('prompt', {
        config: this.#config,
        prompt,
        workflowPath,
        metadata: options.metadata || {}
      }), timeoutMs)
      return this.#promptResult(response.content || '', {
        raw: response.raw,
        files: response.files,
        events: response.events
      })
    } catch (err) {
      const message = err && err.message ? err.message : String(err)
      const code = err?.code === 'timeout_exceeded' ? 'timeout_exceeded' : 'pi_unavailable'
      if (code === 'timeout_exceeded') {
        this.#events.emit({ type: 'limit', error: { message, code } })
        this.#disposePiSession()
      }
      const content = [
        'Pi backend is not available yet.',
        '',
        message,
        '',
        'Fallback local-process backend is active.',
        `Workspace: ${this.#config.workspaceDir}`,
        `State: ${this.#config.stateDir}`,
        '',
        'The normal backend is the bundled Pi AgentSession SDK, not Pi RPC or CLI.',
        'The AgentSession runs inside the local-process worker; future WASI backends will replace this worker boundary.',
        'Install/configure provider credentials with `wasi-pi login` or `wasi-pi login backend`, then retry.',
        '',
        `Prompt: ${prompt}`
      ].join('\n')
      return this.#promptResult(content, {
        raw: {
          backend: 'local-process-fallback',
          workflowPath,
          metadata: options.metadata || {},
          piError: message
        },
        files: fs.existsSync(workflowPath) ? [{ path: workflowPath, action: 'created' }] : [],
        events: [{ type: 'backend', text: 'local-process fallback' }],
        error: { message, code }
      })
    }
  }

  #ensureWorker() {
    if (this.#worker && !this.#worker.killed) return this.#worker
    const workerPath = fileURLToPath(new URL('./agent-worker.js', import.meta.url))
    const worker = fork(workerPath, [], {
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      env: process.env
    })
    this.#worker = worker
    worker.stderr?.on('data', (chunk) => {
      this.#usage.stderrBytes += Buffer.byteLength(chunk)
      this.#events.emit({ type: 'log', level: 'error', message: String(chunk).trim() })
    })
    worker.on('message', (message) => {
      if (message?.type === 'worker_event') {
        this.#events.emit({ type: 'log', level: 'debug', message: message.event?.text || 'local-process worker event' })
        return
      }
      if (!message || typeof message !== 'object' || !message.id) return
      const pending = this.#workerPending.get(message.id)
      if (!pending) return
      this.#workerPending.delete(message.id)
      if (message.ok) pending.resolve(message.result)
      else pending.reject(workerError(message.error))
    })
    worker.on('exit', (code, signal) => {
      if (this.#worker === worker) this.#worker = undefined
      const reason = signal || (code ?? 'unknown')
      const error = new Error(`local-process worker exited (${reason}).`)
      for (const pending of this.#workerPending.values()) pending.reject(error)
      this.#workerPending.clear()
    })
    worker.on('error', (err) => {
      this.#events.emit({ type: 'log', level: 'error', message: err?.message || String(err) })
    })
    this.#events.emit({ type: 'status', state: 'ready', detail: 'local-process worker started' })
    return worker
  }

  #sendWorker(type, payload) {
    const worker = this.#ensureWorker()
    const id = `${Date.now()}-${++this.#workerSeq}`
    return new Promise((resolve, reject) => {
      this.#workerPending.set(id, { resolve, reject })
      const sent = worker.send({ id, type, ...payload }, (err) => {
        if (!err) return
        this.#workerPending.delete(id)
        reject(err)
      })
      if (!sent) {
        this.#workerPending.delete(id)
        reject(new Error('local-process worker IPC channel is not writable.'))
      }
    })
  }

  async #buildPrompt(prompt) {
    const context = await loadRuntimeContext(this.#config)
    return [
      context ? `wasi-pi runtime context:\n${context}` : '',
      'User request:',
      prompt
    ].filter(Boolean).join('\n\n')
  }

  #disposePiSession() {
    const worker = this.#worker
    this.#worker = undefined
    for (const pending of this.#workerPending.values()) {
      pending.reject(new Error('local-process worker stopped.'))
    }
    this.#workerPending.clear()
    if (!worker || worker.killed) return
    try { worker.send({ type: 'dispose' }) } catch {}
    worker.kill()
  }

  #formatNoAssistantText(session) {
    const modelText = session.model ? `${session.model.provider}/${session.model.id}` : 'none'
    const tools = typeof session.getActiveToolNames === 'function' ? session.getActiveToolNames().join(', ') : 'unknown'
    return [
      'Pi AgentSession completed without an assistant text response.',
      '',
      `Model: ${modelText}`,
      `Tools: ${tools || 'none'}`,
      `State: ${this.#config.stateDir}`,
      '',
      'This usually means Pi has no usable model/auth configured, or the selected provider returned no text.',
      'Run one of:',
      '- `wasi-pi login`',
      '- `wasi-pi login backend --type vllm --url <url> --model <model> --api-key <key>`',
      '- `wasi-pi login backend --type openai-compatible --url <url> --model <model> --api-key-env <env>`',
      '- configure Pi auth/model files under the state directory',
      '',
      'Then retry the prompt.'
    ].join('\n')
  }

  async #refreshUsage() {
    const started = this.#startedAt ? Date.parse(this.#startedAt) : undefined
    this.#usage.runningMs = started ? Math.max(0, Date.now() - started) : 0
    this.#usage.workspaceBytes = await safeDirSize(this.#config.workspaceDir)
    this.#usage.stateBytes = await safeDirSize(this.#config.stateDir)
  }

  #promptResult(content, extra = {}) {
    return {
      role: 'assistant',
      content,
      sessionId: this.#sessionId,
      backend: this.#config.backend,
      ...extra
    }
  }
}

class WasmJailRuntime {
  #config
  #events = new EventHub()
  #sessionId = randomUUID()
  #startedAt = undefined
  #ready = false
  #provider = undefined
  #authRuntime = undefined
  #runtimeInfo = undefined
  #lastError = undefined
  #usage = {
    stdoutBytes: 0,
    stderrBytes: 0,
    restartCount: 0
  }

  constructor(config) {
    this.#config = config
    this.#provider = config.provider ? providerSnapshot(config.provider, inferAuthSource(config.provider)) : undefined
    this.#authRuntime = new LocalProcessWasiPiRuntime({ ...config, backend: 'local-process' })
  }

  on(event, listener) {
    return this.#events.on(event, listener)
  }

  async start() {
    this.#events.emit({ type: 'status', state: 'starting', detail: `starting ${this.#config.backend} backend` })
    await fsp.mkdir(this.#config.workspaceDir, { recursive: true })
    await fsp.mkdir(this.#config.stateDir, { recursive: true })
    await writeWorkflowSeed(this.#config.workspaceDir)
    this.#startedAt = new Date().toISOString()
    this.#runtimeInfo = await detectWasmRuntime(this.#config)
    this.#lastError = this.#runtimeInfo.error
    this.#ready = Boolean(this.#runtimeInfo.available)
    await this.#refreshUsage()
    this.#events.emit({
      type: 'status',
      state: this.#ready ? 'ready' : 'error',
      detail: this.#ready ? `${this.#config.backend} runtime ready` : this.#lastError.message
    })
    return this.snapshot()
  }

  async prompt(text, options = {}) {
    const prompt = String(text || '').trim()
    if (!prompt) {
      return this.#promptResult('Send a prompt string for the assistant.', { error: { message: 'Prompt is empty.', code: 'empty_prompt' } })
    }
    if (!this.#startedAt) await this.start()
    if (!this.#ready) {
      const message = this.#lastError?.message || `${this.#config.backend} backend is not available.`
      return this.#promptResult([
        `${this.#config.backend} backend is not available yet.`,
        '',
        message,
        '',
        'This package now has the backend selection and lifecycle boundary, but it still needs a real WASI/Linux-wasm image that can run Node, the bundled Pi AgentSession SDK, bash, ssh, and scp.',
        '',
        'Set `WASI_PI_MODULE=/absolute/path/to/wasi-pi-runtime.wasm` or pass `runtimeImagePath` once the runtime image exists.',
        '',
        `Prompt: ${prompt}`
      ].join('\n'), {
        raw: {
          backend: this.#config.backend,
          runtime: this.#runtimeInfo,
          metadata: options.metadata || {}
        },
        events: [{ type: 'backend', text: `${this.#config.backend} unavailable` }],
        error: { message, code: 'backend_unavailable' }
      })
    }
    try {
      this.#events.emit({ type: 'status', state: 'running', detail: `processing prompt in ${this.#config.backend}` })
      const result = await runWasmPrompt({
        config: this.#config,
        runtimeInfo: this.#runtimeInfo,
        sessionId: this.#sessionId,
        prompt,
        metadata: options.metadata || {},
        timeoutMs: options.timeoutMs || this.#config.limits.process?.maxRuntimeMs
      })
      this.#usage.stdoutBytes += Buffer.byteLength(result.content || '')
      await this.#refreshUsage()
      this.#events.emit({ type: 'usage', usage: { ...this.#usage } })
      this.#events.emit({ type: 'status', state: 'ready', detail: 'prompt complete' })
      return enforceResponseLimit(this.#promptResult(result.content || '', {
        raw: result.raw,
        files: result.files,
        events: result.events,
        commands: result.commands
      }), this.#config.limits, (error) => this.#events.emit({ type: 'limit', error }))
    } catch (err) {
      const message = err?.message || String(err)
      const code = err?.code || 'wasm_prompt_failed'
      if (code === 'timeout_exceeded') this.#events.emit({ type: 'limit', error: { message, code } })
      this.#events.emit({ type: 'status', state: 'error', detail: message })
      return this.#promptResult([
        `${this.#config.backend} prompt failed.`,
        '',
        message,
        '',
        'No host fallback was used. The Pi AgentSession must run inside the configured WASI/Linux-wasm runtime for this backend.',
        '',
        `Prompt: ${prompt}`
      ].join('\n'), {
        raw: {
          backend: this.#config.backend,
          runtime: this.#runtimeInfo,
          metadata: options.metadata || {}
        },
        events: [{ type: 'backend', text: `${this.#config.backend} failed` }],
        error: { message, code }
      })
    }
  }

  async login(options) {
    await this.#authRuntime.start()
    const result = await this.#authRuntime.login(options)
    this.#provider = result
    return result
  }

  async logout(options = {}) {
    await this.#authRuntime.start()
    const result = await this.#authRuntime.logout(options)
    this.#provider = result
    return result
  }

  async configureModel(config) {
    await this.#authRuntime.start()
    const result = await this.#authRuntime.configureModel(config)
    this.#provider = result
    return result
  }

  async restart() {
    this.#events.emit({ type: 'status', state: 'restarting', detail: `restarting ${this.#config.backend} backend` })
    this.#ready = false
    this.#runtimeInfo = undefined
    this.#lastError = undefined
    this.#usage.restartCount = (this.#usage.restartCount || 0) + 1
    return this.start()
  }

  async stop() {
    await this.#authRuntime.stop().catch(() => {})
    this.#ready = false
    this.#events.emit({ type: 'status', state: 'exited', detail: 'runtime stopped' })
  }

  async snapshot() {
    await this.#refreshUsage()
    return {
      backend: this.#config.backend,
      host: this.#config.host,
      workspaceDir: this.#config.workspaceDir,
      stateDir: this.#config.stateDir,
      startedAt: this.#startedAt,
      ready: this.#ready,
      provider: this.#provider ? redactProviderSnapshot(this.#provider) : undefined,
      capabilities: this.#capabilities(),
      limits: this.#config.limits,
      usage: { ...this.#usage },
      error: this.#lastError
    }
  }

  async #refreshUsage() {
    const started = this.#startedAt ? Date.parse(this.#startedAt) : undefined
    this.#usage.runningMs = started ? Math.max(0, Date.now() - started) : 0
    this.#usage.workspaceBytes = await safeDirSize(this.#config.workspaceDir)
    this.#usage.stateBytes = await safeDirSize(this.#config.stateDir)
  }

  #capabilities() {
    if (!this.#runtimeInfo?.available) {
      return {
        ...UNAVAILABLE_WASM_CAPABILITIES,
        backend: this.#config.backend
      }
    }
    return {
      backend: this.#config.backend,
      isolation: {
        filesystem: 'jail',
        process: 'jail',
        network: 'broad'
      },
      limits: {
        cpu: 'watchdog',
        memory: 'watchdog',
        disk: 'checked',
        output: 'bounded'
      }
    }
  }

  #promptResult(content, extra = {}) {
    return {
      role: 'assistant',
      content,
      sessionId: this.#sessionId,
      backend: this.#config.backend,
      ...extra
    }
  }
}

function withTimeout(promise, timeoutMs) {
  if (!timeoutMs) return promise
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const error = new Error(`Prompt timed out after ${timeoutMs}ms.`)
      error.code = 'timeout_exceeded'
      reject(error)
    }, timeoutMs)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (err) => {
        clearTimeout(timer)
        reject(err)
      }
    )
  })
}

function workerError(error) {
  const err = new Error(error?.message || 'local-process worker failed.')
  if (error?.code) err.code = error.code
  return err
}

async function writeWorkflowSeed(workspaceDir) {
  const workflowPath = path.join(workspaceDir, 'WORKFLOW.md')
  if (fs.existsSync(workflowPath)) return
  const workflow = [
    '# wasi-pi Workspace Workflow',
    '',
    'Do coding locally, copy artifacts to the remote host, then run them with SSH.',
    '',
    '```text',
    'write local script/code -> review -> scp to remote -> ssh -t <host> bash <remote-script>',
    '```',
    '',
    '- Put scripts under `scripts/`.',
    '- Put logs under `logs/`.',
    '- Prefer SSH config aliases over raw hostnames.'
  ].join('\n')
  await fsp.writeFile(workflowPath, workflow)
}

async function detectWasmRuntime(config) {
  const runtime = process.env.WASI_PI_RUNTIME || await findExecutable(['wasmtime'])
  const modulePath = config.runtimeImagePath || process.env.WASI_PI_MODULE || bundledRuntimeImagePath(config.backend)
  if (!runtime) {
    return {
      available: false,
      backend: config.backend,
      modulePath,
      error: {
        message: `No supported WASI/Linux-wasm runtime found. Install wasmtime or set WASI_PI_RUNTIME to a wasmtime-compatible executable path.`,
        code: 'runtime_missing'
      }
    }
  }
  if (!modulePath) {
    return {
      available: false,
      backend: config.backend,
      runtime,
      error: {
        message: `No ${config.backend} runtime image configured. Set WASI_PI_MODULE or pass runtimeImagePath.`,
        code: 'runtime_image_missing'
      }
    }
  }
  if (!fs.existsSync(modulePath)) {
    const bundledPath = bundledRuntimeImagePath(config.backend)
    const bundled = bundledPath && path.resolve(modulePath) === path.resolve(bundledPath)
    return {
      available: false,
      backend: config.backend,
      runtime,
      modulePath,
      error: {
        message: bundled
          ? `Built-in ${config.backend} runtime image is missing: ${modulePath}. Build or vendor runtime/linux-wasm/wasi-pi-runtime.wasm before claiming jail isolation.`
          : `${config.backend} runtime image does not exist: ${modulePath}`,
        code: bundled ? 'bundled_runtime_missing' : 'runtime_image_missing'
      }
    }
  }
  if (!await isWasmModule(modulePath)) {
    return {
      available: false,
      backend: config.backend,
      runtime,
      modulePath,
      error: {
        message: `${config.backend} runtime image is not a valid WebAssembly module: ${modulePath}`,
        code: 'invalid_runtime_image'
      }
    }
  }
  const manifestError = await validateBundledRuntimeManifest(config.backend, modulePath)
  if (manifestError) {
    return {
      available: false,
      backend: config.backend,
      runtime,
      modulePath,
      error: manifestError
    }
  }
  if (!await wasmtimeSupportsMapdir(runtime)) {
    return {
      available: false,
      backend: config.backend,
      runtime,
      modulePath,
      error: {
        message: `Selected Wasmtime executable does not advertise --mapdir support: ${runtime}`,
        code: 'runtime_mapdir_unsupported'
      }
    }
  }
  return {
    available: true,
    backend: config.backend,
    runtime,
    modulePath,
    mounts: {
      writable: {
        workspace: { host: config.workspaceDir, guest: '/workspace' },
        state: { host: config.stateDir, guest: '/state' }
      }
    }
  }
}

function bundledRuntimeImagePath(backend) {
  if (backend !== 'wasi' && backend !== 'linux-wasm') return undefined
  return fileURLToPath(new URL('../runtime/linux-wasm/wasi-pi-runtime.wasm', import.meta.url))
}

async function validateBundledRuntimeManifest(backend, modulePath) {
  const bundledPath = bundledRuntimeImagePath(backend)
  if (!bundledPath || path.resolve(modulePath) !== path.resolve(bundledPath)) return undefined
  const manifestPath = fileURLToPath(new URL('../runtime/linux-wasm/runtime.json', import.meta.url))
  const manifest = await readJsonIfExists(manifestPath)
  if (!manifest) {
    return { message: `Missing Linux-wasm runtime manifest: ${manifestPath}`, code: 'runtime_manifest_missing' }
  }
  const contractError = validateLinuxWasmRuntimeManifest(manifest, {
    prefix: 'Linux-wasm runtime manifest',
    code: 'runtime_manifest_invalid'
  })
  if (contractError) return contractError
  if (manifest.status !== 'ready') {
    return { message: `Linux-wasm runtime manifest is not ready: ${manifest.status}`, code: 'runtime_manifest_not_ready' }
  }
  if (!manifest.sha256) {
    return { message: 'Linux-wasm runtime manifest is missing sha256.', code: 'runtime_manifest_invalid' }
  }
  const actual = await sha256File(modulePath)
  if (manifest.sha256 !== actual) {
    return {
      message: `Linux-wasm runtime image checksum mismatch. manifest=${manifest.sha256} actual=${actual}`,
      code: 'runtime_checksum_mismatch'
    }
  }
  const stat = await fsp.stat(modulePath).catch(() => undefined)
  if (manifest.size && stat?.size !== manifest.size) {
    return {
      message: `Linux-wasm runtime image size mismatch. manifest=${manifest.size} actual=${stat?.size}`,
      code: 'runtime_size_mismatch'
    }
  }
  return undefined
}

async function runWasmPrompt({ config, runtimeInfo, sessionId, prompt, metadata, timeoutMs }) {
  if (!runtimeInfo?.available) {
    const error = new Error(runtimeInfo?.error?.message || 'WASI runtime is unavailable.')
    error.code = runtimeInfo?.error?.code || 'backend_unavailable'
    throw error
  }
  await validateWasmMounts(config)
  const contextPayload = await prepareGuestContextPayload(config)
  const request = {
    type: 'prompt',
    version: 1,
    sessionId,
    host: config.host,
    prompt,
    metadata,
    paths: {
      workspace: '/workspace',
      state: '/state'
    },
    context: contextPayload,
    provider: config.provider ? redactProviderSnapshot(providerSnapshot(config.provider, inferAuthSource(config.provider))) : undefined,
    limits: config.limits
  }
  const args = buildWasmtimeArgs({
    modulePath: runtimeInfo.modulePath,
    workspaceDir: config.workspaceDir,
    stateDir: config.stateDir
  })
  const completed = await runChildJson(runtimeInfo.runtime, args, request, timeoutMs)
  if (!completed || typeof completed !== 'object') throw new Error('WASI runtime returned an empty response.')
  if (completed.error) {
    const error = new Error(completed.error.message || 'WASI runtime prompt failed.')
    error.code = completed.error.code || 'wasm_prompt_failed'
    throw error
  }
  return {
    content: completed.content || '',
    raw: {
      backend: config.backend,
      runtime: {
        executable: runtimeInfo.runtime,
        modulePath: runtimeInfo.modulePath,
        mounts: runtimeInfo.mounts
      },
      wasm: completed.raw
    },
    files: Array.isArray(completed.files) ? completed.files : [],
    events: Array.isArray(completed.events) ? completed.events : [{ type: 'backend', text: `${config.backend} prompt` }],
    commands: Array.isArray(completed.commands) ? completed.commands : []
  }
}

async function validateWasmMounts(config) {
  const workspace = path.resolve(config.workspaceDir)
  const state = path.resolve(config.stateDir)
  const forbidden = [os.homedir(), '/', '/etc', '/usr', '/bin', '/sbin', '/var']
  if (workspace === state || workspace.startsWith(`${state}${path.sep}`) || state.startsWith(`${workspace}${path.sep}`)) {
    const error = new Error('workspaceDir and stateDir must be separate writable mounts for the WASI backend.')
    error.code = 'invalid_mounts'
    throw error
  }
  for (const mount of [workspace, state]) {
    if (forbidden.some((item) => mount === path.resolve(item))) {
      const error = new Error(`Refusing unsafe writable WASI mount: ${mount}`)
      error.code = 'unsafe_mount'
      throw error
    }
  }
  await fsp.mkdir(workspace, { recursive: true })
  await fsp.mkdir(state, { recursive: true })
  await fsp.mkdir(path.join(workspace, '.tmp'), { recursive: true })
}

async function prepareGuestContextPayload(config) {
  return {
    files: await readContextFiles(config.contextDir),
    sshConfig: await fsp.readFile(config.sshConfigPath, 'utf8').catch(() => '')
  }
}

async function readContextFiles(source, relativeRoot = '') {
  const files = []
  try {
    const stat = await fsp.stat(source)
    if (!stat.isDirectory()) return files
  } catch {
    return files
  }
  const entries = await fsp.readdir(source, { withFileTypes: true })
  for (const entry of entries) {
    const from = path.join(source, entry.name)
    const relativePath = path.join(relativeRoot, entry.name)
    if (entry.isDirectory()) {
      files.push(...await readContextFiles(from, relativePath))
    } else if (entry.isFile()) {
      files.push({
        path: relativePath.split(path.sep).join('/'),
        content: await fsp.readFile(from, 'utf8').catch(() => '')
      })
    }
  }
  return files
}

function buildWasmtimeArgs({ modulePath, workspaceDir, stateDir }) {
  if (process.env.WASI_PI_TEST_HOST_PATH_MOUNTS === '1') {
    return [
      'run',
      '--env',
      'HOME=/workspace',
      '--env',
      'TMPDIR=/workspace/.tmp',
      '--dir',
      workspaceDir,
      '--dir',
      stateDir,
      modulePath
    ]
  }
  return [
    'run',
    '--env',
    'HOME=/workspace',
    '--env',
    'TMPDIR=/workspace/.tmp',
    '--mapdir',
    `/workspace::${workspaceDir}`,
    '--mapdir',
    `/state::${stateDir}`,
    modulePath
  ]
}

function runChildJson(command, args, input, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        PATH: process.env.PATH,
        HOME: '/workspace'
      }
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    const timer = timeoutMs
      ? setTimeout(() => {
          settled = true
          child.kill('SIGKILL')
          const error = new Error(`WASI prompt timed out after ${timeoutMs}ms.`)
          error.code = 'timeout_exceeded'
          reject(error)
        }, timeoutMs)
      : undefined

    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('error', (err) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      reject(err)
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (code !== 0) {
        const error = new Error(stderr.trim() || `WASI runtime exited with code ${code}.`)
        error.code = 'wasm_runtime_failed'
        reject(error)
        return
      }
      try {
        resolve(JSON.parse(stdout))
      } catch (err) {
        const error = new Error(`WASI runtime returned invalid JSON. ${err?.message || err}`)
        error.code = 'invalid_wasm_response'
        reject(error)
      }
    })
    child.stdin.end(`${JSON.stringify(input)}\n`)
  })
}

async function findExecutable(names) {
  const pathParts = String(process.env.PATH || '').split(path.delimiter).filter(Boolean)
  for (const name of names) {
    if (path.isAbsolute(name) && await isExecutable(name)) return name
    for (const dir of pathParts) {
      const candidate = path.join(dir, name)
      if (await isExecutable(candidate)) return candidate
    }
  }
  return undefined
}

async function isExecutable(filePath) {
  try {
    await fsp.access(filePath, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

async function wasmtimeSupportsMapdir(runtime) {
  if (process.env.NODE_ENV === 'test' && process.env.WASI_PI_TEST_SKIP_RUNTIME_PREFLIGHT === '1') return true
  try {
    const output = await runText(runtime, ['run', '--help'], 5000)
    return /(^|\s)--mapdir(\s|$)/.test(output)
  } catch {
    return false
  }
}

function runText(command, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        PATH: process.env.PATH
      }
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      settled = true
      child.kill('SIGKILL')
      reject(new Error(`${path.basename(command)} help timed out.`))
    }, timeoutMs)
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(err)
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (code !== 0) {
        reject(new Error(stderr.trim() || `${path.basename(command)} exited with ${code}`))
        return
      }
      resolve(`${stdout}\n${stderr}`)
    })
  })
}

async function isWasmModule(filePath) {
  try {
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
  } catch {
    return false
  }
}

async function sha256File(filePath) {
  const hash = createHash('sha256')
  const stream = fs.createReadStream(filePath)
  for await (const chunk of stream) hash.update(chunk)
  return hash.digest('hex')
}

async function loadPiSdk() {
  try {
    return await import('@earendil-works/pi-coding-agent')
  } catch (err) {
    const message = err && err.message ? err.message : String(err)
    throw new Error(`Could not load bundled dependency @earendil-works/pi-coding-agent. ${message}`)
  }
}

async function loadRuntimeContext(config) {
  const files = [
    path.join(config.contextDir, 'ROLE.md'),
    path.join(config.contextDir, 'AGENTS.md'),
    path.join(config.contextDir, 'WORKFLOW.md'),
    path.join(config.workspaceDir, 'WORKFLOW.md')
  ]
  const parts = []
  for (const file of files) {
    try {
      const text = await fsp.readFile(file, 'utf8')
      if (text.trim()) parts.push(`# ${path.basename(file)}\n${text}`)
    } catch {
      // Context files are optional.
    }
  }
  return parts.join('\n\n').slice(0, 20000)
}

function providerSnapshot(provider, authSource) {
  return omitUndefined({
    provider: provider.provider,
    piProvider: provider.piProvider,
    model: provider.model,
    baseUrl: provider.baseUrl,
    loggedIn: authSource !== 'none',
    authSource
  })
}

function inferAuthSource(provider) {
  if (provider.apiKeyEnv) return process.env[provider.apiKeyEnv] ? 'env' : 'none'
  if (provider.apiKeyFile) return fs.existsSync(provider.apiKeyFile) ? 'mounted' : 'none'
  return 'none'
}

async function removeOwnedApiKeyFile(stateDir, filePath) {
  if (!filePath) return
  const ownedPath = path.join(stateDir, 'provider-api-key')
  if (path.resolve(filePath) !== path.resolve(ownedPath)) return
  await fsp.rm(ownedPath, { force: true }).catch(() => {})
}

async function clearProviderRuntimeConfig(stateDir, provider) {
  const modelsPath = path.join(stateDir, 'models.json')
  const models = await readJsonIfExists(modelsPath)
  if (models?.providers?.[provider]) {
    delete models.providers[provider]
    await fsp.writeFile(modelsPath, JSON.stringify(models, null, 2), { mode: 0o600 })
    await fsp.chmod(modelsPath, 0o600).catch(() => {})
  }

  const settingsPath = path.join(stateDir, 'settings.json')
  const settings = await readJsonIfExists(settingsPath)
  if (settings?.defaultProvider === provider) {
    delete settings.defaultProvider
    delete settings.defaultModel
    await fsp.writeFile(settingsPath, JSON.stringify(settings, null, 2), { mode: 0o600 })
    await fsp.chmod(settingsPath, 0o600).catch(() => {})
  }
}

function toPiProviderId(provider) {
  return provider === 'codex' ? 'openai-codex' : provider
}

async function chooseDefaultModelId(stateDir, provider) {
  const sdk = await loadPiSdk()
  const authStorage = sdk.AuthStorage.create(path.join(stateDir, 'auth.json'))
  const modelRegistry = sdk.ModelRegistry.create(authStorage, path.join(stateDir, 'models.json'))
  return selectDefaultModelId(modelRegistry, provider)
}

function selectDefaultModelId(modelRegistry, provider) {
  if (!provider) return undefined
  const available = modelRegistry.getAvailable?.().filter((model) => model.provider === provider) || []
  const all = modelRegistry.getAll?.().filter((model) => model.provider === provider) || []
  const candidates = available.length ? available : all
  return candidates.find((model) => model.id === defaultModelForProvider(provider))?.id || candidates[0]?.id
}

function defaultModelForProvider(provider) {
  return provider === 'openai-codex' ? DEFAULT_CODEX_MODEL : undefined
}

function fromPiProviderId(provider) {
  return provider === 'openai-codex' ? 'codex' : provider
}

function uniqueProviders(providers) {
  const normalized = []
  for (const provider of providers) {
    if (!provider) continue
    const publicProvider = fromPiProviderId(provider)
    if (!normalized.includes(publicProvider)) normalized.push(publicProvider)
  }
  return normalized
}

function normalizeLoginCallbacks(callbacks, events) {
  const emit = (event) => events.emit({ type: 'login', ...event })
  return {
    onAuth(info) {
      emit({ event: 'auth_url', url: info.url, instructions: info.instructions })
      callbacks?.onAuth?.(info)
    },
    onDeviceCode(info) {
      emit({ event: 'device_code', ...info })
      callbacks?.onDeviceCode?.(info)
    },
    onPrompt(prompt) {
      emit({ event: 'prompt', message: prompt.message })
      if (callbacks?.onPrompt) return callbacks.onPrompt(prompt)
      if (prompt.allowEmpty) return ''
      throw new Error(`Interactive input required: ${prompt.message}`)
    },
    onProgress(message) {
      emit({ event: 'progress', message })
      callbacks?.onProgress?.(message)
    },
    onManualCodeInput() {
      emit({ event: 'manual_code' })
      if (callbacks?.onManualCodeInput) return callbacks.onManualCodeInput()
      throw new Error('Manual authorization code input is required.')
    },
    onSelect(prompt) {
      emit({ event: 'select', message: prompt.message, options: prompt.options })
      if (callbacks?.onSelect) return callbacks.onSelect(prompt)
      return preferredLoginOption(prompt.options)
    },
    signal: callbacks?.signal
  }
}

function preferredLoginOption(options = []) {
  return options.find((option) => option.id === 'device_code')?.id ||
    options.find((option) => option.id?.includes?.('device'))?.id ||
    options[0]?.id
}

async function reuseExistingPiAuth({ stateDir, provider, from }) {
  const localAuthPath = path.join(stateDir, 'auth.json')
  const candidates = [
    from,
    localAuthPath,
    path.join(os.homedir(), '.pi', 'agent', 'auth.json')
  ].filter(Boolean)
  for (const candidate of candidates) {
    const auth = await readJsonIfExists(candidate)
    if (!auth?.[provider]) continue
    if (candidate !== localAuthPath) {
      const local = await readJsonIfExists(localAuthPath) || {}
      local[provider] = auth[provider]
      await fsp.mkdir(stateDir, { recursive: true })
      await fsp.writeFile(localAuthPath, JSON.stringify(local, null, 2), { mode: 0o600 })
      await fsp.chmod(localAuthPath, 0o600).catch(() => {})
    }
    await writeSettingsDefaults(stateDir, { provider })
    return candidate === localAuthPath ? 'state' : 'imported'
  }
  return undefined
}

async function writeSettingsDefaults(stateDir, { provider, model }) {
  const settingsPath = path.join(stateDir, 'settings.json')
  const settings = await readJsonIfExists(settingsPath) || {}
  settings.defaultProvider = provider
  if (model) settings.defaultModel = model
  await fsp.mkdir(stateDir, { recursive: true })
  await fsp.writeFile(settingsPath, JSON.stringify(settings, null, 2), { mode: 0o600 })
  await fsp.chmod(settingsPath, 0o600).catch(() => {})
}

async function readJsonIfExists(filePath) {
  try {
    return JSON.parse(await fsp.readFile(filePath, 'utf8'))
  } catch {
    return undefined
  }
}

function redactProviderSnapshot(snapshot) {
  return omitUndefined({
    provider: snapshot.provider,
    piProvider: snapshot.piProvider,
    model: snapshot.model,
    baseUrl: snapshot.baseUrl,
    loggedIn: snapshot.loggedIn,
    authSource: snapshot.authSource
  })
}

async function safeDirSize(root) {
  try {
    const stat = await fsp.stat(root)
    if (!stat.isDirectory()) return stat.size
    let total = 0
    const entries = await fsp.readdir(root, { withFileTypes: true })
    for (const entry of entries) {
      const fullPath = path.join(root, entry.name)
      if (entry.isDirectory()) total += await safeDirSize(fullPath)
      else if (entry.isFile()) total += (await fsp.stat(fullPath)).size
    }
    return total
  } catch {
    return 0
  }
}

function enforceResponseLimit(result, limits, onLimit) {
  const maxResponseBytes = limits.io?.maxResponseBytes
  if (!maxResponseBytes) return result
  const observed = Buffer.byteLength(JSON.stringify(result))
  if (observed <= maxResponseBytes) return result
  const error = {
    message: 'Prompt response exceeds maxResponseBytes.',
    code: 'output_limit_exceeded',
    limit: maxResponseBytes,
    observed
  }
  onLimit(error)
  return {
    role: 'assistant',
    content: error.message,
    sessionId: result.sessionId,
    backend: result.backend,
    error
  }
}

export const constants = {
  DEFAULT_LIMITS,
  LOCAL_PROCESS_CAPABILITIES
}
