# @leoustc/wasi-pi

`@leoustc/wasi-pi` is a standalone sandbox runtime wrapper for running a bundled Pi assistant behind a restartable jail.

The current implementation provides the v1 SDK contract and a `local-process` backend using the bundled `@earendil-works/pi-coding-agent` **AgentSession SDK**. It does not use Pi RPC or spawn the Pi CLI. This backend does **not** provide real filesystem isolation.

The `wasi` and `linux-wasm` backend selectors are wired into the SDK and CLI. They resolve the built-in image slot at `runtime/linux-wasm/wasi-pi-runtime.wasm` and run it through Wasmtime when available. They fail safely with a structured unavailable state until that image exists. Advanced callers can override the image with `WASI_PI_MODULE` or `runtimeImagePath`.

Applications such as DevHub can embed this package by passing their own workspace, state, context, and SSH config paths.

## Usage

```js
import { createWasiPiRuntime, resolveWasiPiDefaults } from '@leoustc/wasi-pi'

const runtime = await createWasiPiRuntime(resolveWasiPiDefaults({
  backend: 'local-process'
}))

await runtime.start()
const result = await runtime.prompt('Create a script to inspect disk usage.')
await runtime.stop()

console.log(result.content)
```

For deterministic local tests without calling AgentSession, set:

```sh
WASI_PI_DISABLE_AGENTSESSION=1 wasi-pi prompt "hello"
```

See [API.md](./API.md) and [DESIGN.md](./DESIGN.md).

## Local Development

```sh
make install
```

This runs tests, syntax checks, package dry-run verification, then installs the package globally from the local folder. After install, `wasi-pi` should be available on your npm global bin path:

```sh
which wasi-pi
wasi-pi doctor
```

By default, `make install` installs under `~/.local/bin` to avoid requiring sudo. If your shell cannot find it, add this to your shell profile:

```sh
export PATH="$HOME/.local/bin:$PATH"
```

## CLI

There are two auth/config paths:

- `wasi-pi login` is Codex device-code OAuth when Codex is selected, and status reporting when a URL/API-key backend is already configured.
- `wasi-pi login backend` is URL/API-key setup for local or external OpenAI-compatible providers.
- `wasi-pi logout` clears Codex auth and backend auth/settings.

Configure a local vLLM backend:

```sh
wasi-pi login backend --type vllm --url http://127.0.0.1:8000/v1 --model qwen2.5-coder --api-key local
```

Configure an OpenAI-compatible backend with an environment variable:

```sh
wasi-pi login backend --type openai-compatible --url https://api.openai.com/v1 --model gpt-4.1 --api-key-env OPENAI_API_KEY
```

Configure with a direct API key. The key is stored in `~/.wasi-pi/state/provider-api-key` with `0600` permissions and is not printed in command output:

```sh
wasi-pi login backend --type vllm --url http://127.0.0.1:8000/v1 --model qwen2.5-coder --api-key <key>
```

`login backend` also writes Pi-compatible files:

```text
~/.wasi-pi/state/auth.json
~/.wasi-pi/state/models.json
~/.wasi-pi/state/settings.json
```

`login` uses Pi's own OAuth flow through the bundled AgentSession SDK. The CLI starts Codex device-code login and prints the URL/code in the terminal.

If `backend` has already selected a provider such as `vllm` or `openai-compatible`, plain `wasi-pi login` reports whether that backend has usable auth instead of starting Codex OAuth.

Login or reuse provider state:

```sh
wasi-pi login
wasi-pi login --mode reuse
wasi-pi logout
wasi-pi doctor --backend linux-wasm
wasi-pi snapshot
wasi-pi snapshot --backend linux-wasm --json
wasi-pi prompt "create a remote disk check script"
```

`--mode reuse` imports an existing Pi auth entry from `~/.pi/agent/auth.json` or a specific file passed with `--from <auth.json>`. It only reports `loggedIn: true` when auth is actually found.

`logout` removes Codex auth and backend auth/settings from `~/.wasi-pi/state`.

Use `wasi-pi login backend --type <provider> --clear-key` when you want to remove backend credentials but keep the URL/model backend selection.

CLI output is human-readable by default. Add `--json` to print the full SDK result:

```sh
wasi-pi prompt "hello" --json
```

Use interactive prompt mode to keep one Pi AgentSession alive across turns:

```sh
wasi-pi prompt -i
```

Exit interactive mode with `/exit`, `/quit`, or Ctrl-D.

CLI defaults match the SDK defaults from `resolveWasiPiDefaults()`:

```text
host: default
workspaceDir: ~/.wasi-pi/agents/default
stateDir: ~/.wasi-pi/state
contextDir: ~/.wasi-pi/context
sshConfigPath: ~/.ssh/config
```

Select an experimental jail backend:

```sh
wasi-pi snapshot --backend linux-wasm --json
WASI_PI_MODULE=/absolute/path/to/wasi-pi-runtime.wasm wasi-pi prompt --backend linux-wasm "hello"
```

Until a runtime image exists, these backends intentionally return `backend_unavailable` instead of silently falling back to host execution.

The Linux-wasm bridge invokes Wasmtime with an explicit guest namespace using mapped directories. Host filesystem mounts are limited to `/workspace` and `/state`, and both are writable by design. Context and SSH config are sent through the stdin request payload, then hydrated as copies under `/workspace/.wasi-pi/context` and `/workspace/.ssh/config` inside the guest.

Runtime image slot:

```text
runtime/linux-wasm/wasi-pi-runtime.wasm
runtime/linux-wasm/runtime.json
runtime/linux-wasm/guest-agent.js
runtime/linux-wasm/rootfs/Dockerfile
```

Build and verify:

```sh
make doctor-linux-wasm
make build-linux-wasm
make install-linux-wasm IMAGE=/path/to/wasi-pi-runtime.wasm SHA256=<sha256>
make install-linux-wasm URL=https://example.com/wasi-pi-runtime.wasm SHA256=<sha256>
make check-linux-wasm
make verify-linux-wasm
```

`make doctor-linux-wasm` checks the image-build prerequisites: Docker, `c2w`, Wasmtime, Wasmtime `--mapdir` support, and the runtime source files.
`make build-linux-wasm` expects Docker and `c2w` from container2wasm. `make verify-linux-wasm` runs the guest isolation self-test: workspace/state must be writable, while guest root, `/runtime`, `/tmp`, `/context`, and `/config` must reject writes.
`make install-linux-wasm` installs a prebuilt image from a local file or HTTPS URL into `runtime/linux-wasm/wasi-pi-runtime.wasm`, validates the WASM header, verifies the checksum when provided, and stamps `runtime.json`. URL installs require `SHA256=...` so remote runtime images are always pinned.

There is also a manual GitHub Actions workflow at `.github/workflows/linux-wasm-runtime.yml` that builds the image, runs the isolation verifier, and uploads `wasi-pi-runtime.wasm` as an artifact when a runner has Docker, Wasmtime, and `c2w`.

The runtime manifest records `status: "ready"`, image size, and SHA-256 after a successful build. The SDK rejects bundled images with missing, stale, or mismatched manifest metadata. `make release` and npm `prepublishOnly` both run `verify:linux-wasm`, so a published package must include a validated runtime image.

Use `wasi-pi doctor --backend linux-wasm` to inspect the end-to-end readiness checklist for the jailed AgentSession path: Wasmtime availability, runtime image validity, manifest readiness, `--mapdir` support, filesystem jail activation, and writable mount isolation.

```sh
make release
```

This runs tests, syntax checks, Linux-wasm image validation and isolation verification, package dry-run verification, checks npm login with `npm whoami`, then publishes to npm with public access.
