# wasi-pi Linux-wasm Runtime

This directory is the built-in runtime image slot for `@leoustc/wasi-pi`.

Expected packaged image:

```text
runtime/linux-wasm/wasi-pi-runtime.wasm
```

The JavaScript SDK automatically resolves this image when callers select:

```text
backend: "wasi"
backend: "linux-wasm"
```

## Required Runtime Contents

The image is built from:

```text
runtime/linux-wasm/rootfs/Dockerfile
```

Build command:

```sh
make build-linux-wasm
```

This expects Docker plus `c2w` from container2wasm and writes:

```text
runtime/linux-wasm/wasi-pi-runtime.wasm
```

Install a prebuilt image:

```sh
make install-linux-wasm IMAGE=/path/to/wasi-pi-runtime.wasm SHA256=<sha256>
```

This validates the WebAssembly header, verifies the optional SHA-256, copies the image into the built-in runtime slot, and updates `runtime.json`.

The build also updates `runtime/linux-wasm/runtime.json` with:

```json
{
  "status": "ready",
  "size": 123,
  "sha256": "..."
}
```

The SDK refuses the bundled image if the manifest is not `ready` or the checksum does not match.

The image must provide a Linux/WASI-compatible userspace that can run:

- Node.js or a compatible JavaScript runtime for the bundled Pi `AgentSession` SDK
- `bash`
- `ssh`
- `scp`
- `curl`

Optional tools:

- `rsync`
- `git`
- `tar`
- `gzip`
- `sed`
- `awk`
- `grep`

## Mount Contract

The host runtime requires Wasmtime `--mapdir` and exposes a small guest namespace:

```text
/workspace          -> writable ~/.wasi-pi/agents/<host>
/state              -> writable ~/.wasi-pi/state
/context            -> read-only staged copy of ~/.wasi-pi/context
/config/ssh_config  -> read-only staged copy of ~/.ssh/config
```

Only `/workspace` and selected `/state` files should persist across restarts.
The guest receives `HOME=/workspace` and `TMPDIR=/workspace/.tmp` so normal agent temp/home writes stay inside the writable workspace mount.
No other guest path is allowed to be writable.

The image must read one JSON request from stdin and write one JSON response to stdout. Request paths are always guest paths, never host absolute paths.

If `wasmtime run --help` does not advertise `--mapdir`, the SDK and verifier reject that runtime.

Bundled guest entrypoint source:

```text
runtime/linux-wasm/guest-agent.js
```

The image should execute that file with the guest JavaScript runtime. `guest-agent.js` creates the Pi `AgentSession` inside the Linux-wasm guest using only the mounted paths supplied in stdin JSON.

Request shape:

```json
{
  "type": "prompt",
  "version": 1,
  "sessionId": "...",
  "host": "default",
  "prompt": "user prompt",
  "paths": {
    "workspace": "/workspace",
    "state": "/state",
    "context": "/context",
    "sshConfig": "/config/ssh_config"
  },
  "provider": {
    "provider": "codex",
    "piProvider": "openai-codex",
    "model": "gpt-5.5"
  }
}
```

Response shape:

```json
{
  "content": "assistant text",
  "raw": {},
  "events": []
}
```

Isolation self-test request:

```json
{
  "type": "verify-isolation",
  "paths": {
    "workspace": "/workspace",
    "state": "/state",
    "context": "/context",
    "sshConfig": "/config/ssh_config"
  }
}
```

Run it with:

```sh
make verify-linux-wasm
```

The self-test writes to workspace/state and fails if context/config, the guest root, `/runtime`, or `/tmp` are writable. The host verifier requires the guest to report each isolation flag as true, then checks the resulting workspace/state marker files and confirms the read-only context/config staging files were not changed.

`make release` depends on this verifier, so the npm package cannot be released as standalone unless the runtime image exists, validates, and passes the mount isolation self-test.
The image validator also checks `runtime.json` declares the expected guest entrypoint, required tools, broad outbound network access, and fixed mount namespace.

## Current Status

The runtime slot is defined, but the `.wasm` image is not committed yet.

Until `wasi-pi-runtime.wasm` exists, the SDK returns:

```text
error.code = "bundled_runtime_missing"
```

This is intentional. The package must not silently fall back to host execution when the user selected a jail backend.
