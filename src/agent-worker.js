import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'

const DEFAULT_CODEX_MODEL = 'gpt-5.5'

let session
let sessionKey
let piInfo

process.on('message', async (message) => {
  if (!message || typeof message !== 'object') return
  if (message.type === 'dispose') {
    await dispose()
    return
  }
  if (message.type !== 'prompt') return

  try {
    const result = await runPrompt(message)
    process.send?.({ id: message.id, ok: true, result })
  } catch (err) {
    process.send?.({
      id: message.id,
      ok: false,
      error: {
        message: err?.message || String(err),
        code: err?.code
      }
    })
  }
})

process.on('SIGTERM', async () => {
  await dispose()
  process.exit(0)
})

process.on('SIGINT', async () => {
  await dispose()
  process.exit(0)
})

async function runPrompt(message) {
  if (process.env.WASI_PI_DISABLE_AGENTSESSION === '1') {
    throw new Error('Pi AgentSession disabled by WASI_PI_DISABLE_AGENTSESSION=1.')
  }
  const config = message.config
  const workflowPath = message.workflowPath || path.join(config.workspaceDir, 'WORKFLOW.md')
  const currentSession = await ensurePiSession(config)
  const wrappedPrompt = await buildPrompt(config, message.prompt)
  await currentSession.prompt(wrappedPrompt)
  const lastText = currentSession.getLastAssistantText()
  return {
    content: lastText || formatNoAssistantText(currentSession, config),
    raw: {
      backend: 'pi-coding-agent',
      runtime: 'local-process-worker',
      pid: process.pid,
      version: piInfo?.version,
      noAssistantText: !lastText,
      model: currentSession.model ? { provider: currentSession.model.provider, id: currentSession.model.id } : undefined,
      workflowPath,
      metadata: message.metadata || {}
    },
    files: fs.existsSync(workflowPath) ? [{ path: workflowPath, action: 'created' }] : [],
    events: [{ type: 'backend', text: 'pi-coding-agent worker' }]
  }
}

async function ensurePiSession(config) {
  const key = JSON.stringify({
    workspaceDir: config.workspaceDir,
    stateDir: config.stateDir,
    provider: config.provider
  })
  if (session && sessionKey === key) return session
  await dispose()

  const sdk = await loadPiSdk()
  const authStorage = sdk.AuthStorage.create(path.join(config.stateDir, 'auth.json'))
  const modelRegistry = sdk.ModelRegistry.create(authStorage, path.join(config.stateDir, 'models.json'))
  const settingsManager = sdk.SettingsManager.create(config.workspaceDir, config.stateDir)
  const piProvider = config.provider?.provider ? toPiProviderId(config.provider.provider) : undefined
  const modelId = config.provider?.model || selectDefaultModelId(modelRegistry, piProvider)
  const model = piProvider && modelId ? modelRegistry.find(piProvider, modelId) : undefined
  const result = await sdk.createAgentSession({
    cwd: config.workspaceDir,
    agentDir: config.stateDir,
    authStorage,
    modelRegistry,
    settingsManager,
    model,
    excludeTools: []
  })
  session = result.session
  sessionKey = key
  piInfo = {
    version: sdk.VERSION,
    modelFallbackMessage: result.modelFallbackMessage
  }
  session.subscribe?.((event) => {
    if (!event || typeof event !== 'object') return
    process.send?.({
      type: 'worker_event',
      event: { type: 'log', text: `pi event: ${event.type || 'unknown'}` }
    })
  })
  return session
}

async function dispose() {
  try { await session?.dispose?.() } catch {}
  session = undefined
  sessionKey = undefined
  piInfo = undefined
}

async function loadPiSdk() {
  try {
    return await import('@earendil-works/pi-coding-agent')
  } catch (err) {
    const message = err && err.message ? err.message : String(err)
    throw new Error(`Could not load bundled dependency @earendil-works/pi-coding-agent. ${message}`)
  }
}

async function buildPrompt(config, prompt) {
  const context = await loadRuntimeContext(config)
  return [
    context ? `wasi-pi runtime context:\n${context}` : '',
    'User request:',
    prompt
  ].filter(Boolean).join('\n\n')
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

function formatNoAssistantText(currentSession, config) {
  const modelText = currentSession.model ? `${currentSession.model.provider}/${currentSession.model.id}` : 'none'
  const tools = typeof currentSession.getActiveToolNames === 'function' ? currentSession.getActiveToolNames().join(', ') : 'unknown'
  return [
    'Pi AgentSession completed without an assistant text response.',
    '',
    `Model: ${modelText}`,
    `Tools: ${tools || 'none'}`,
    `State: ${config.stateDir}`,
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

function toPiProviderId(provider) {
  return provider === 'codex' ? 'openai-codex' : provider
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
