# @leoustc/wasi-pi API

This document defines the v1 public API for `@leoustc/wasi-pi`.

The package exposes a small SDK-style interface backed by the bundled Pi coding agent `AgentSession` SDK. Applications call `prompt()` and lifecycle methods. `wasi-pi` does not use Pi RPC and does not spawn the Pi CLI. Transport details such as stdio, IPC, or WebSocket are internal implementation details.

## Install

```sh
npm install @leoustc/wasi-pi
```

## Basic Usage

```ts
import { createWasiPiRuntime } from '@leoustc/wasi-pi'

const runtime = await createWasiPiRuntime({
  host: 'default',
  workspaceDir: '/home/user/.wasi-pi/agents/default',
  stateDir: '/home/user/.wasi-pi/state',
  contextDir: '/home/user/.wasi-pi/context',
  sshConfigPath: '/home/user/.ssh/config',
  backend: 'local-process',
  provider: {
    provider: 'vllm',
    baseUrl: 'http://127.0.0.1:8000/v1',
    model: 'qwen2.5-coder-32b-instruct'
  },
  limits: {
    cpu: { cores: 2 },
    memory: { maxBytes: 1024 * 1024 * 1024 },
    io: { maxResponseBytes: 10 * 1024 * 1024 }
  }
})

await runtime.start()
await runtime.login({ provider: 'codex', mode: 'interactive' })

const result = await runtime.prompt('Create a script to inspect disk usage.')

await runtime.stop()
```

## Runtime Config

```ts
type WasiPiRuntimeConfig = {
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

type RuntimeBackend = 'local-process' | 'wasi' | 'linux-wasm'
```

Default values:
- `host`: `default`
- `backend`: `local-process`
- `workspaceDir`: `~/.wasi-pi/agents/default`
- `stateDir`: `~/.wasi-pi/state`
- `contextDir`: `~/.wasi-pi/context`
- `sshConfigPath`: `~/.ssh/config`
- `runtimeImagePath`: built-in `runtime/linux-wasm/wasi-pi-runtime.wasm` for `wasi` and `linux-wasm`

Path rules:
- `workspaceDir`, `stateDir`, `contextDir`, and `sshConfigPath` must be absolute paths.
- The runtime constructor should reject unresolved `~` and relative paths.
- A separate helper may expand defaults before calling the runtime constructor.

## Runtime Interface

```ts
type WasiPiRuntime = {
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
```

## Prompt

```ts
type PromptOptions = {
  timeoutMs?: number
  metadata?: Record<string, unknown>
}

type PromptResult = {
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

type RuntimePromptError = {
  message: string
  code?: string
}
```

`PromptResult` is the stable contract. Backend-specific or Pi-specific payloads belong in `raw`.

## Provider Auth

`wasi-pi` supports two provider setup paths:

- `login()` is for Codex device-code OAuth through Pi's SDK auth storage.
- `backend`/`configureModel()` is for URL/API-key model providers such as vLLM or OpenAI-compatible endpoints.

```ts
type PiProviderConfig = {
  provider: 'codex' | 'openai-compatible' | 'vllm' | 'custom'
  model?: string
  baseUrl?: string
  apiKeyEnv?: string
  apiKeyFile?: string
  headers?: Record<string, string>
}

type PiLoginOptions = {
  provider: PiProviderConfig['provider']
  mode: 'interactive' | 'reuse'
  baseUrl?: string
  model?: string
  from?: string
  callbacks?: PiLoginCallbacks
}

type PiLoginCallbacks = {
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

type RuntimeProviderSnapshot = {
  provider: PiProviderConfig['provider']
  model?: string
  baseUrl?: string
  loggedIn?: boolean
  authSource?: 'state' | 'mounted' | 'env' | 'none'
}

type PiLogoutOptions = {
  provider?: PiProviderConfig['provider']
}
```

Secrets must never appear in `snapshot()`, logs, events, or errors.

CLI `login backend` writes Pi-compatible provider files under `stateDir`:

```text
auth.json
models.json
settings.json
```

`login({ provider: 'codex', mode: 'interactive' })` runs Pi's own OAuth flow using the SDK `AuthStorage.login()` path. `codex` is the public alias; internally Pi stores the credential as its Codex OAuth provider.

`login({ mode: 'reuse' })` reports `loggedIn: true` only when auth can be resolved from state, mounted files, env, `from`, or `~/.pi/agent/auth.json`.

`logout()` removes Codex auth and backend auth/settings, clears the persisted provider selection, and returns a logged-out provider snapshot.

`logout({ provider })` is a narrower provider-specific form for embedders that need it.

Use backend `--clear-key` semantics when callers need to clear credentials while preserving URL/model configuration.

## Events

```ts
type RuntimeEvent =
  | { type: 'status'; state: RuntimeState; detail?: string }
  | { type: 'log'; level: 'debug' | 'info' | 'warn' | 'error'; message: string }
  | { type: 'usage'; usage: RuntimeUsage }
  | { type: 'limit'; error: RuntimeLimitError }
  | { type: 'file'; change: RuntimeFileChange }
  | { type: 'command'; command: RuntimeCommandRecord }
  | { type: 'login'; event: string; [key: string]: unknown }

type RuntimeState =
  | 'starting'
  | 'ready'
  | 'running'
  | 'restarting'
  | 'exited'
  | 'error'
```

Events are for diagnostics and UI status. `prompt()` remains the primary API.

## Snapshot

```ts
type RuntimeSnapshot = {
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
```

## Capabilities

```ts
type RuntimeCapabilities = {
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
```

The `local-process` backend must report that it does not provide real filesystem or process isolation.

## Resource Limits

```ts
type RuntimeLimits = {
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

type RuntimeUsage = {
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

type RuntimeLimitError = {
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
```

## File And Command Records

```ts
type AgentEvent = {
  type: string
  text?: string
  data?: unknown
}

type RuntimeFileChange = {
  path: string
  action: 'created' | 'updated' | 'deleted'
}

type RuntimeCommandRecord = {
  tool: 'bash' | 'ssh' | 'scp' | 'rsync'
  command: string
  exitCode?: number
}
```

## Defaults Helper

```ts
const config = resolveWasiPiDefaults({
  backend: 'local-process'
})

const runtime = await createWasiPiRuntime(config)
```

Suggested default paths:
- `workspaceDir`: `~/.wasi-pi/agents/<host>` or `~/.wasi-pi/agents/default` when no host is provided
- `stateDir`: `~/.wasi-pi/state`
- `contextDir`: `~/.wasi-pi/context`
- `sshConfigPath`: `~/.ssh/config`

The helper may expand `~`; the runtime constructor should receive absolute paths only.

## CLI And SDK Mapping

The CLI uses the same default resolver as the SDK:

```ts
resolveWasiPiDefaults({ backend: 'local-process' })
```

Equivalent CLI and SDK examples:

```sh
wasi-pi prompt "hello"
```

```ts
const runtime = await createWasiPiRuntime(resolveWasiPiDefaults())
await runtime.start()
await runtime.prompt('hello')
await runtime.stop()
```

The CLI prints human-readable output by default. Add `--json` to print the full SDK-compatible JSON result:

```sh
wasi-pi prompt "hello" --json
```

```sh
wasi-pi prompt --host <host> "hello"
```

```ts
const runtime = await createWasiPiRuntime(resolveWasiPiDefaults({ host: '<host>' }))
```

`wasi-pi login backend ...` writes provider config under the same default `stateDir` used by `resolveWasiPiDefaults()`.

## Backend Notes

`local-process`:
- Used for API and lifecycle development.
- Does not provide real filesystem/process isolation.
- May reuse normal host credentials.
- Must bound output buffers and report capabilities honestly.

`wasi` / `linux-wasm`:
- Intended isolation backend.
- Selectable through the SDK and CLI today.
- Resolves the built-in image at `runtime/linux-wasm/wasi-pi-runtime.wasm` unless `runtimeImagePath` or `WASI_PI_MODULE` overrides it.
- Runs the image through Wasmtime with mapped guest directories.
- Writable guest mounts are limited to `/workspace` and `/state`.
- Sets guest `HOME=/workspace` and `TMPDIR=/workspace/.tmp`; runtime verification fails if root, `/runtime`, `/tmp`, `/context`, or `/config` are writable.
- `contextDir` and `sshConfigPath` are copied into temporary read-only staging directories before mounting at `/context` and `/config`.
- Returns `backend_unavailable` / `bundled_runtime_missing` until that image exists and a `wasmtime` executable is available.
- Must use explicit mounts.
- Must persist only `/workspace` and selected `/state`.
- Should enforce or report resource limits.
