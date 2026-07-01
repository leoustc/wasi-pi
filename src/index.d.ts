export type RuntimeBackend = 'local-process' | 'wasi' | 'linux-wasm'
export type RuntimeState = 'starting' | 'ready' | 'running' | 'restarting' | 'exited' | 'error'

export type RuntimeLimits = {
  cpu?: {
    cores?: number
    percent?: number
  }
  memory?: {
    maxBytes: number
  }
  disk?: {
    workspaceMaxBytes?: number
    stateMaxBytes?: number
    tempMaxBytes?: number
  }
  process?: {
    maxRuntimeMs?: number
    idleTimeoutMs?: number
    maxRestarts?: number
  }
  io?: {
    maxStdoutBytes?: number
    maxStderrBytes?: number
    maxPromptBytes?: number
    maxResponseBytes?: number
  }
}

export type PiProviderConfig = {
  provider: 'codex' | 'openai-compatible' | 'vllm' | 'custom'
  model?: string
  baseUrl?: string
  apiKeyEnv?: string
  apiKeyFile?: string
  headers?: Record<string, string>
}

export type PiLoginOptions = {
  provider: PiProviderConfig['provider']
  mode: 'interactive' | 'reuse'
  baseUrl?: string
  model?: string
  from?: string
  callbacks?: PiLoginCallbacks
}

export type PiLoginCallbacks = {
  onAuth?: (info: { url: string; instructions?: string }) => void
  onDeviceCode?: (info: {
    userCode: string
    verificationUri: string
    intervalSeconds?: number
    expiresInSeconds?: number
  }) => void
  onPrompt?: (prompt: { message: string; placeholder?: string; allowEmpty?: boolean }) => Promise<string> | string
  onProgress?: (message: string) => void
  onManualCodeInput?: () => Promise<string> | string
  onSelect?: (prompt: {
    message: string
    options: Array<{ id: string; label: string }>
  }) => Promise<string | undefined> | string | undefined
}

export type RuntimeProviderSnapshot = {
  provider: PiProviderConfig['provider']
  piProvider?: string
  model?: string
  baseUrl?: string
  loggedIn?: boolean
  authSource?: 'state' | 'mounted' | 'env' | 'imported' | 'none'
  scope?: 'provider' | 'all'
  cleared?: string[]
}

export type PiLogoutOptions = {
  provider?: PiProviderConfig['provider']
}

export type RuntimeCapabilities = {
  backend: RuntimeBackend
  isolation: {
    filesystem: 'none' | 'mounts' | 'jail'
    process: 'none' | 'child-process' | 'jail'
    network: 'broad'
  }
  limits: {
    cpu: 'none' | 'watchdog' | 'enforced'
    memory: 'none' | 'watchdog' | 'enforced'
    disk: 'none' | 'checked' | 'enforced'
    output: 'bounded'
  }
}

export type RuntimeUsage = {
  cpuPercent?: number
  memoryBytes?: number
  workspaceBytes?: number
  stateBytes?: number
  tempBytes?: number
  stdoutBytes?: number
  stderrBytes?: number
  runningMs?: number
  restartCount?: number
}

export type RuntimeSnapshot = {
  backend: RuntimeBackend
  host?: string
  workspaceDir: string
  stateDir: string
  startedAt?: string
  pid?: number
  ready: boolean
  provider?: RuntimeProviderSnapshot
  capabilities: RuntimeCapabilities
  limits?: RuntimeLimits
  usage?: RuntimeUsage
  error?: RuntimePromptError
}

export type AgentEvent = {
  type: string
  text?: string
  data?: unknown
}

export type RuntimeFileChange = {
  path: string
  action: 'created' | 'updated' | 'deleted'
}

export type RuntimeCommandRecord = {
  tool: 'bash' | 'ssh' | 'scp' | 'rsync'
  command: string
  exitCode?: number
}

export type RuntimePromptError = {
  message: string
  code?: string
  limit?: number
  observed?: number
}

export type PromptOptions = {
  timeoutMs?: number
  metadata?: Record<string, unknown>
}

export type PromptResult = {
  role: 'assistant'
  content: string
  sessionId: string
  backend: RuntimeBackend
  raw?: unknown
  events?: AgentEvent[]
  files?: RuntimeFileChange[]
  commands?: RuntimeCommandRecord[]
  error?: RuntimePromptError
}

export type RuntimeLimitError = {
  message: string
  code:
    | 'memory_limit_exceeded'
    | 'cpu_limit_exceeded'
    | 'disk_limit_exceeded'
    | 'timeout_exceeded'
    | 'output_limit_exceeded'
  limit?: number
  observed?: number
}

export type RuntimeEvent =
  | { type: 'status'; state: RuntimeState; detail?: string }
  | { type: 'log'; level: 'debug' | 'info' | 'warn' | 'error'; message: string }
  | { type: 'usage'; usage: RuntimeUsage }
  | { type: 'limit'; error: RuntimeLimitError }
  | { type: 'file'; change: RuntimeFileChange }
  | { type: 'command'; command: RuntimeCommandRecord }
  | { type: 'login'; event: string; [key: string]: unknown }

export type WasiPiRuntimeConfig = {
  host?: string
  workspaceDir: string
  stateDir: string
  contextDir: string
  sshConfigPath: string
  runtimeImagePath?: string
  backend: RuntimeBackend
  provider?: PiProviderConfig
  limits?: RuntimeLimits
}

export type WasiPiRuntime = {
  start(): Promise<RuntimeSnapshot>
  prompt(text: string, options?: PromptOptions): Promise<PromptResult>
  login(options: PiLoginOptions): Promise<RuntimeProviderSnapshot>
  logout(options?: PiLogoutOptions): Promise<RuntimeProviderSnapshot>
  configureModel(config: PiProviderConfig): Promise<RuntimeProviderSnapshot>
  restart(): Promise<RuntimeSnapshot>
  stop(): Promise<void>
  snapshot(): Promise<RuntimeSnapshot>
  on(event: 'event', listener: (event: RuntimeEvent) => void): () => void
}

export function resolveWasiPiDefaults(options: {
  host?: string
  baseDir?: string
  backend?: RuntimeBackend
  runtimeImagePath?: string
  provider?: PiProviderConfig
  limits?: RuntimeLimits
}): WasiPiRuntimeConfig

export function createWasiPiRuntime(config: WasiPiRuntimeConfig): Promise<WasiPiRuntime>

export const constants: {
  DEFAULT_LIMITS: Required<RuntimeLimits>
  LOCAL_PROCESS_CAPABILITIES: RuntimeCapabilities
}
