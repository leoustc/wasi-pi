# wasi-pi Goal

Build `@leoustc/wasi-pi` as a standalone package that keeps its CLI and SDK API stable while running the Pi coding agent `AgentSession` inside a restartable Linux-wasm jail.

## Final Requirement

- Keep the existing CLI design:
  - `wasi-pi login`
  - `wasi-pi login backend ...`
  - `wasi-pi logout`
  - `wasi-pi doctor`
  - `wasi-pi snapshot`
  - `wasi-pi prompt`
  - `wasi-pi prompt -i`
- Keep the existing SDK design:
  - `resolveWasiPiDefaults()`
  - `createWasiPiRuntime()`
  - `runtime.start()`
  - `runtime.prompt()`
  - `runtime.login()`
  - `runtime.logout()`
  - `runtime.snapshot()`
  - `runtime.stop()`
- Run Pi through `@earendil-works/pi-coding-agent` `AgentSession`.
- Do not use Pi RPC.
- Do not spawn the Pi CLI for prompt handling.
- For `backend: "linux-wasm"` and `backend: "wasi"`, Pi `AgentSession` must execute inside the Linux-wasm guest.
- Do not fall back to host execution when a jailed backend is selected.
- If the jailed runtime is missing or broken, return a structured unavailable/error result gracefully.

## Isolation Requirement

Only explicit mount directories should be writable from the Linux-wasm guest.

The intended mount contract is:

```text
/workspace -> writable host workspaceDir
/state     -> writable host stateDir
```

Do not mount host home, host project source, host `~/.ssh`, host `~/.codex`, host `~/.pi`, `/`, `/etc`, `/usr`, or other broad host paths.

Context and SSH config should be copied into the guest request payload and hydrated inside `/workspace`, not mounted from the host:

```text
/workspace/.wasi-pi/context/*
/workspace/.ssh/config
```

The guest isolation verifier must prove:

- `/workspace` is writable.
- `/state` is writable.
- guest root is not writable.
- `/runtime` is not writable.
- `/tmp` is not writable unless explicitly remapped under `/workspace`.
- `/context` is not writable.
- `/config` is not writable.
- no host context/config directories are mounted.

## Runtime Image Requirement

The standalone package should own a built-in runtime image slot:

```text
runtime/linux-wasm/wasi-pi-runtime.wasm
runtime/linux-wasm/runtime.json
```

The runtime image must contain:

- Node.js or compatible JavaScript runtime
- bundled `@earendil-works/pi-coding-agent`
- `bash`
- `ssh`
- `scp`
- `curl`

The build path is:

```text
Docker rootfs -> container2wasm c2w -> wasi-pi-runtime.wasm
```

The release path must require:

- valid WebAssembly header
- ready `runtime.json`
- matching SHA-256
- matching image size
- passing Linux-wasm isolation verifier

## Completion Criteria

The goal is complete only when all of these are true:

- `npm test` passes.
- `npm run check` passes.
- `make doctor-linux-wasm` passes on a Linux host with Docker, `c2w`, and Wasmtime.
- `make build-linux-wasm` produces `runtime/linux-wasm/wasi-pi-runtime.wasm`.
- `make verify-linux-wasm` passes against the real image.
- `wasi-pi doctor --backend linux-wasm` reports ready.
- `wasi-pi prompt --backend linux-wasm "hi"` runs Pi `AgentSession` inside the guest and returns a response.
- Tests or verifier evidence proves only `/workspace` and `/state` are host-mounted writable directories.

