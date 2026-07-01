# wasi-pi Design

`wasi-pi` is a standalone sandbox runtime for running a bundled Pi assistant in an isolated environment.

The goal is to put the assistant, its shell, and its remote-development tools behind a restartable jail.

## Goals

- Run Pi inside an isolated runtime instead of the Electron main process.
- Bundle the Pi coding agent dependency so host applications do not need to provide it.
- Use the Pi coding agent `AgentSession` SDK directly; do not use Pi RPC or spawn the Pi CLI.
- Give Pi a raw shell inside the jail.
- Provide only the tools needed for remote development: `bash`, `ssh`, `scp`, and optionally `rsync`.
- Persist generated scripts and selected agent state across jail restarts.
- Allow the host application to kill and restart the jail when the assistant misbehaves.
- Apply resource constraints so the jail cannot consume unlimited host CPU, memory, disk, or output buffers.
- Keep host applications independent from the runtime implementation through a small SDK-style API.

## Non-Goals

- Do not expose the host filesystem broadly.
- Do not give Pi direct access to the Electron main process.
- Do not let Pi edit host application source code unless that path is explicitly mounted.
- Do not require users to manually create SSH tunnels.
- Do not make this a general Docker replacement.

## Runtime Shape

Target architecture:

```text
host application
  -> wasi-pi client
      -> wasi-pi runtime
          -> disposable WASI/Linux-wasm jail
              -> pi agent
              -> bash
              -> ssh
              -> scp
              -> mounted workspace
              -> mounted state
```

The UI should not care whether the runtime is a local process, WASI module, or Linux-in-WASM VM. It should call the same JavaScript API.

## Phased Implementation

### Phase 1: Local Process Backend

Build the package and API first, backed by a normal local process using the bundled Pi `AgentSession` SDK.

This proves:
- chat/session lifecycle
- AgentSession prompt execution
- restart semantics
- mount path conventions
- logging and status reporting
- JSON response shape

No security claim is made in this phase.

### Phase 2: Constrained Tool Backend

Add a backend where Pi cannot directly execute arbitrary host commands. It can request only approved tool calls.

Allowed tools:
- `bash` inside a temporary workspace
- `ssh`
- `scp`
- optional `rsync`
- local file operations under the mounted workspace

This phase validates policy before the full WASM jail exists.

### Phase 3: WASI/Linux-wasm Backend

Run Pi, `bash`, `ssh`, and `scp` inside a disposable WASI/Linux-wasm environment.

Persistent mounts are explicit. Everything else is discarded on restart.

As a standalone package, `@leoustc/wasi-pi` owns the default runtime image location:

```text
runtime/linux-wasm/wasi-pi-runtime.wasm
```

Applications may override this with `runtimeImagePath` or `WASI_PI_MODULE`, but the normal distribution should include the built-in image. Until that file exists, the backend must return a structured unavailable error and must not fall back to host execution.

## Filesystem Model

Persistent writable mounts:

```text
/workspace -> ~/.wasi-pi/agents/<host>/
/state     -> ~/.wasi-pi/state/
```

The guest process runs with `HOME=/workspace` and `TMPDIR=/workspace/.tmp`.
All writes outside `/workspace` and selected `/state` files must fail, including writes to guest root, `/runtime`, `/tmp`, `/context`, and `/config`.

Read-only mounts:

```text
/context/AGENTS.md        -> ~/.wasi-pi/context/AGENTS.md
/context/ROLE.md          -> ~/.wasi-pi/context/ROLE.md
/context/WORKFLOW.md      -> ~/.wasi-pi/context/WORKFLOW.md
/context/skills/          -> ~/.wasi-pi/context/skills/
/runtime/WORKFLOW.md      -> bundled wasi-pi default workflow
/config/ssh_config        -> ~/.ssh/config
/config/runtime-config.json -> runtime/application config
```

Credential state:

```text
/state/auth.json      -> Pi-compatible OAuth/API-key credentials
/state/models.json    -> Pi-compatible provider/model definitions
/state/settings.json  -> Pi defaults such as defaultProvider/defaultModel
```

`wasi-pi login` uses Pi's SDK auth path. The default CLI flow is Codex device-code login so headless terminals work without a browser callback server. `wasi-pi login backend ...` configures a URL/API-key backend and counts as backend login/setup. `--mode reuse` may import a specific provider credential from an existing Pi auth file, but the runtime should not mount the entire host home directory or arbitrary credential folders. `wasi-pi logout` removes Codex auth and backend auth/settings, then clears the persisted provider selection. `wasi-pi login backend --clear-key` removes backend credentials while preserving URL/model configuration.

Do not mount:

```text
~
~/.ssh/private_keys
host application source code
system roots such as /, /etc, /usr
```

If SSH private key access is needed, prefer `ssh-agent` forwarding or a narrow host adapter instead of mounting raw private keys into the jail.

If Codex/Pi credentials need to be reused, copy or import only the selected provider entry into `/state/auth.json`; do not mount `~/.codex`, `~/.pi`, or other host credential directories wholesale unless the user explicitly chooses that trust model.

## Process Model

Each assistant session has one jail process.

Lifecycle:

```text
create -> start -> ready -> running -> stop
                         -> restart
                         -> exited
                         -> error
```

Restart behavior:

- kill the jail process
- discard temporary jail filesystem state
- keep `/workspace`
- keep selected `/state`
- start a fresh shell and Pi session

## Tool Model

Pi may use a raw shell inside the jail.

Inside the jail, the shell should only see:
- the mounted workspace
- the mounted state directory
- read-only context/config files
- bundled binaries needed for operation

Required binaries:

```text
node
bash
ssh
scp
curl
```

Optional binaries:

```text
rsync
git
tar
gzip
sed
awk
grep
cat
ls
chmod
```

Keep the required set small. Add optional tools only when there is a clear workflow need.

## Network Model

The jail intentionally has broad outbound network access.

Pi may need network access for:
- `ssh`
- `scp`
- optional `rsync`
- provider login
- model/provider API calls
- `curl`
- web search or documentation lookup

Host applications should not treat network isolation as the security boundary. The security boundary is:
- restricted filesystem mounts
- no host shell access
- no direct Electron main-process access
- disposable runtime state
- fast restart
- explicit persistence only through `/workspace` and selected `/state`

Preferred SSH behavior remains:
- read host aliases from `/config/ssh_config`
- connect using alias names, not raw hostnames
- copy generated artifacts with `scp`
- execute remote scripts with `ssh -t <host> bash <remote-script>` when an interactive TTY is useful
- use non-interactive `ssh <host> bash <remote-script>` for automation that does not need a TTY

If a future backend supports network policy, applications may add optional allowlists. The default design allows outbound network from inside the jail.

## Resource Constraints

`wasi-pi` should support explicit resource limits per runtime session.

Suggested configuration:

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
```

Default limits should be conservative:

```text
memory.maxBytes: 1 GiB
cpu.cores: 2
disk.tempMaxBytes: 1 GiB
io.maxResponseBytes: 10 MiB
process.idleTimeoutMs: 30 minutes
```

The exact defaults may change by platform, but the package must make limits visible in `snapshot()`.

Enforcement model:
- The backend must enforce memory limits if the runtime supports it.
- CPU limits may be enforced by runtime settings, host process priority, or watchdog termination.
- Temporary jail disk usage should be discarded on restart.
- Persistent `/workspace` and `/state` quotas should be checked by the host before and after each prompt.
- Output buffers must be bounded so a noisy jail cannot exhaust Electron memory.
- If a limit is exceeded, the runtime returns a structured error and may restart or stop the jail.

Limit error shape:

```ts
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

Resource constraints are part of the isolation model. Filesystem and process isolation protect the host; resource limits protect host availability.

## Public API

The primary interface is a direct SDK-style API.

Applications call:

```ts
const result = await runtime.prompt('<prompt string>')
```

`PromptResult` is the stable package contract. Pi-specific or backend-specific data may be exposed under `raw`, but callers must not depend on internal Pi response shapes.

```ts
type PromptResult = {
  role: 'assistant'
  content: string
  sessionId: string
  backend: 'local-process' | 'wasi' | 'linux-wasm'
  raw?: unknown
  events?: AgentEvent[]
  files?: RuntimeFileChange[]
  commands?: RuntimeCommandRecord[]
  error?: {
    message: string
    code?: string
  }
}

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

Authentication and provider setup:

```ts
await runtime.login({
  provider: 'codex',
  mode: 'interactive'
})

await runtime.configureModel({
  provider: 'vllm',
  baseUrl: 'http://127.0.0.1:8000/v1',
  model: 'qwen2.5-coder-32b-instruct',
  apiKeyEnv: 'VLLM_API_KEY'
})
```

Provider configuration:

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
  mode: 'interactive' | 'token' | 'reuse'
  token?: string
  baseUrl?: string
  model?: string
}
```

Login behavior:
- `login()` runs inside the jail when the provider supports interactive login.
- Login state should persist only under `/state`.
- Host applications may provide a terminal-like login view, but the package API owns the login lifecycle.
- Local Codex credentials may be reused only if explicitly mounted or imported into `/state`.
- External OpenAI-compatible endpoints such as vLLM should be configured with `baseUrl`, `model`, and optional API key.
- Provider settings must be visible in `snapshot()` without exposing secrets.
- CLI backend setup must write Pi-compatible `auth.json` and `models.json` under `/state`.
- `login()` must not report `loggedIn: true` when auth source is `none`.
- Phase 1 may reuse normal host credentials because it is a local-process backend with no security claim.
- Phase 2/3 must use explicit credential mounts, imports into `/state`, or a documented host adapter.

Lifecycle API:

```ts
await runtime.start()
await runtime.login({ provider: 'codex', mode: 'interactive' })
await runtime.prompt('Create a script to inspect disk usage.')
await runtime.restart()
await runtime.stop()
const snapshot = await runtime.snapshot()
```

Snapshot:

```ts
type RuntimeSnapshot = {
  backend: 'local-process' | 'wasi' | 'linux-wasm'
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
}

type RuntimeCapabilities = {
  backend: 'local-process' | 'wasi' | 'linux-wasm'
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

type RuntimeProviderSnapshot = {
  provider: PiProviderConfig['provider']
  model?: string
  baseUrl?: string
  loggedIn?: boolean
  authSource?: 'state' | 'mounted' | 'env' | 'none'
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
```

Runtime events are optional but must use a stable shape when emitted:

```ts
type RuntimeEvent =
  | { type: 'status'; state: RuntimeState; detail?: string }
  | { type: 'log'; level: 'debug' | 'info' | 'warn' | 'error'; message: string }
  | { type: 'usage'; usage: RuntimeUsage }
  | { type: 'limit'; error: RuntimeLimitError }
  | { type: 'file'; change: RuntimeFileChange }
  | { type: 'command'; command: RuntimeCommandRecord }
```

The runtime may internally use stdio, IPC, or WebSocket, but that is not part of the public application integration. The public contract is `prompt()` plus lifecycle methods.

## Package Boundary

Suggested package name:

```text
@leoustc/wasi-pi
```

Suggested layout:

```text
wasi-pi/
  DESIGN.md
  API.md
  WORKFLOW.md
  README.md
  package.json
  src/
    index.ts
    types.ts
    runtime.ts
    mounts.ts
    events.ts
    backends/
      local-process.ts
      constrained-tools.ts
      linux-wasm.ts
```

Public API:

```ts
const runtime = await createWasiPiRuntime({
  host: 'default',
  workspaceDir: '/home/user/.wasi-pi/agents/default',
  stateDir: '/home/user/.wasi-pi/state',
  sshConfigPath: '/home/user/.ssh/config',
  contextDir: '/home/user/.wasi-pi/context',
  backend: 'local-process',
  provider: {
    provider: 'vllm',
    baseUrl: 'http://127.0.0.1:8000/v1',
    model: 'qwen2.5-coder-32b-instruct'
  },
  limits: {
    cpu: { cores: 2 },
    memory: { maxBytes: 1024 * 1024 * 1024 }
  }
})

runtime.on('event', (event) => {})
await runtime.start()
await runtime.login({ provider: 'vllm', mode: 'reuse' })
const result = await runtime.prompt('Check the remote service logs.')
await runtime.restart()
await runtime.stop()
```

## Security Boundary

The jail is the primary isolation boundary. The SDK API is the control boundary.

Important rules:
- The Electron renderer never talks directly to the jail process.
- The host application owns runtime lifecycle.
- Persistent mounts are explicit.
- Restart must be fast and reliable.
- Core runtime configuration requires absolute host filesystem paths.
- Convenience helpers may expand `~`, but runtime constructors should reject unresolved or relative paths.
- Runtime logs must include mount metadata and backend type.
- Broad outbound network is allowed; do not rely on network isolation for safety.
- The `local-process` backend is for API and lifecycle development only; it must not claim filesystem or process isolation.

## Open Questions

- Which WASI/Linux-wasm runtime should be used first?
- Can Pi be compiled or bundled for that runtime without Node?
- If Pi requires Node, should the jail run a Node-compatible Linux-wasm image?
- Should SSH use raw private keys, `ssh-agent`, or a host-side SSH adapter?
- What is the exact provider config mapping for Pi, local Codex, OpenAI-compatible APIs, and vLLM?

## Current Recommendation

Build the package API first with the local-process backend. Keep the UI integration stable. Add the real WASI/Linux-wasm backend after the lifecycle, mounts, resource reporting, and restart behavior are proven.
