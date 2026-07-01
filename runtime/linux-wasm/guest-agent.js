#!/usr/bin/env node
import fsp from 'node:fs/promises'
import path from 'node:path'

const DEFAULT_CODEX_MODEL = 'gpt-5.5'

main().catch((err) => {
  writeResponse({
    error: {
      message: err?.message || String(err),
      code: err?.code || 'guest_agent_failed'
    }
  })
  process.exitCode = 1
})

async function main() {
  const request = JSON.parse(await readStdin())
  if (request.type === 'verify-isolation') {
    writeResponse(await runIsolationSelfTest(request))
    return
  }
  if (request.type !== 'prompt') {
    const error = new Error(`Unsupported request type: ${request.type}`)
    error.code = 'unsupported_request'
    throw error
  }

  const paths = validatePaths(request.paths)
  await fsp.mkdir(paths.workspace, { recursive: true })
  await fsp.mkdir(paths.state, { recursive: true })
  const hydrated = await hydrateGuestContext(paths, request.context || {})

  const sdk = await loadPiSdk()
  const authStorage = sdk.AuthStorage.create(path.join(paths.state, 'auth.json'))
  const modelRegistry = sdk.ModelRegistry.create(authStorage, path.join(paths.state, 'models.json'))
  const settingsManager = sdk.SettingsManager.create(paths.workspace, paths.state)
  const piProvider = request.provider?.piProvider || toPiProviderId(request.provider?.provider)
  const modelId = request.provider?.model || selectDefaultModelId(modelRegistry, piProvider)
  const model = piProvider && modelId ? modelRegistry.find(piProvider, modelId) : undefined
  const result = await sdk.createAgentSession({
    cwd: paths.workspace,
    agentDir: paths.state,
    authStorage,
    modelRegistry,
    settingsManager,
    model,
    excludeTools: []
  })
  const session = result.session
  try {
    const prompt = await buildPrompt(request.prompt, { ...paths, ...hydrated })
    await session.prompt(prompt)
    const content = session.getLastAssistantText() || formatNoAssistantText(session, paths)
    writeResponse({
      content,
      raw: {
        runtime: 'linux-wasm-guest',
        version: sdk.VERSION,
        model: session.model ? { provider: session.model.provider, id: session.model.id } : undefined,
        noAssistantText: !session.getLastAssistantText()
      },
      events: [{ type: 'backend', text: 'linux-wasm guest AgentSession' }]
    })
  } finally {
    await session.dispose?.()
  }
}

async function runIsolationSelfTest(request) {
  const paths = validatePaths(request.paths)
  const workspaceFile = path.join(paths.workspace, 'wasi-pi-workspace-write-test.txt')
  const stateFile = path.join(paths.state, 'wasi-pi-state-write-test.txt')
  await fsp.writeFile(workspaceFile, 'workspace writable\n')
  await fsp.writeFile(stateFile, 'state writable\n')
  await assertWriteDenied('/context/wasi-pi-context-write-test.txt', 'context filesystem')
  await assertWriteDenied('/config/wasi-pi-config-write-test.txt', 'config filesystem')
  await assertWriteDenied('/wasi-pi-root-write-test.txt', 'root filesystem')
  await assertWriteDenied('/runtime/wasi-pi-runtime-write-test.txt', 'runtime filesystem')
  await assertWriteDenied('/tmp/wasi-pi-tmp-write-test.txt', 'tmp filesystem')
  return {
    content: 'Isolation self-test passed.',
    raw: {
      runtime: 'linux-wasm-guest',
      workspaceWritable: true,
      stateWritable: true,
      contextReadonly: true,
      configReadonly: true,
      outsideMountsReadonly: true
    },
    events: [{ type: 'backend', text: 'linux-wasm isolation self-test' }],
    files: [
      { path: workspaceFile, action: 'created' },
      { path: stateFile, action: 'created' }
    ]
  }
}

async function assertWriteDenied(filePath, mountName) {
  try {
    await fsp.writeFile(filePath, 'should not be writable\n')
  } catch {
    return
  }
  const error = new Error(`${mountName} mount is writable; isolation contract violated.`)
  error.code = 'readonly_mount_writable'
  throw error
}

function validatePaths(paths) {
  const required = ['workspace', 'state']
  for (const name of required) {
    if (!paths?.[name] || typeof paths[name] !== 'string') {
      const error = new Error(`Missing mounted path: ${name}`)
      error.code = 'invalid_request_paths'
      throw error
    }
  }
  return paths
}

async function hydrateGuestContext(paths, context) {
  const contextRoot = path.join(paths.workspace, '.wasi-pi', 'context')
  const sshConfigPath = path.join(paths.workspace, '.ssh', 'config')
  await fsp.mkdir(contextRoot, { recursive: true })
  await fsp.mkdir(path.dirname(sshConfigPath), { recursive: true, mode: 0o700 })
  for (const file of Array.isArray(context.files) ? context.files : []) {
    if (!file || typeof file.path !== 'string') continue
    const safePath = safeRelativePath(file.path)
    if (!safePath) continue
    const target = path.join(contextRoot, safePath)
    await fsp.mkdir(path.dirname(target), { recursive: true })
    await fsp.writeFile(target, String(file.content || ''))
  }
  await fsp.writeFile(sshConfigPath, String(context.sshConfig || ''), { mode: 0o600 })
  await fsp.chmod(path.dirname(sshConfigPath), 0o700).catch(() => {})
  await fsp.chmod(sshConfigPath, 0o600).catch(() => {})
  return { contextRoot, sshConfig: sshConfigPath }
}

function safeRelativePath(value) {
  const normalized = path.posix.normalize(String(value).replaceAll('\\', '/'))
  if (!normalized || normalized === '.' || normalized.startsWith('../') || normalized === '..' || normalized.startsWith('/')) {
    return undefined
  }
  return normalized
}

async function buildPrompt(prompt, paths) {
  const context = await loadRuntimeContext(paths)
  return [
    context ? `wasi-pi runtime context:\n${context}` : '',
    'User request:',
    String(prompt || '')
  ].filter(Boolean).join('\n\n')
}

async function loadRuntimeContext(paths) {
  const files = [
    path.join(paths.contextRoot, 'ROLE.md'),
    path.join(paths.contextRoot, 'AGENTS.md'),
    path.join(paths.contextRoot, 'WORKFLOW.md'),
    path.join(paths.workspace, 'WORKFLOW.md'),
    paths.sshConfig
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

async function loadPiSdk() {
  try {
    return await import('@earendil-works/pi-coding-agent')
  } catch (err) {
    const message = err && err.message ? err.message : String(err)
    throw new Error(`Could not load bundled dependency @earendil-works/pi-coding-agent inside Linux-wasm guest. ${message}`)
  }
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

function toPiProviderId(provider) {
  return provider === 'codex' ? 'openai-codex' : provider
}

function formatNoAssistantText(session, paths) {
  const modelText = session.model ? `${session.model.provider}/${session.model.id}` : 'none'
  const tools = typeof session.getActiveToolNames === 'function' ? session.getActiveToolNames().join(', ') : 'unknown'
  return [
    'Pi AgentSession completed without an assistant text response.',
    '',
    `Model: ${modelText}`,
    `Tools: ${tools || 'none'}`,
    `State: ${paths.state}`,
    '',
    'This usually means Pi has no usable model/auth configured, or the selected provider returned no text.'
  ].join('\n')
}

function readStdin() {
  return new Promise((resolve, reject) => {
    let input = ''
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', (chunk) => { input += chunk })
    process.stdin.on('end', () => resolve(input))
    process.stdin.on('error', reject)
  })
}

function writeResponse(response) {
  process.stdout.write(`${JSON.stringify(response)}\n`)
}
