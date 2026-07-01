# wasi-pi Progress

Last updated: 2026-07-01

## Current Status

`wasi-pi` is a standalone package skeleton for `@leoustc/wasi-pi`.

The CLI and SDK design are in place. The local-process backend can run the bundled Pi coding agent through `AgentSession`. The `wasi` and `linux-wasm` backend selectors are wired, but the real runtime image is not built yet.

The package currently has the Linux-wasm runtime slot and scaffolding:

```text
runtime/linux-wasm/runtime.json
runtime/linux-wasm/guest-agent.js
runtime/linux-wasm/rootfs/Dockerfile
runtime/linux-wasm/build-image.mjs
runtime/linux-wasm/install-image.mjs
runtime/linux-wasm/validate-image.mjs
runtime/linux-wasm/verify-isolation.mjs
runtime/linux-wasm/check-toolchain.mjs
```

The missing deliverable is:

```text
runtime/linux-wasm/wasi-pi-runtime.wasm
```

## Important Design Change In Progress

The latest direction is stricter than the earlier design.

Old design:

```text
/workspace -> writable
/state     -> writable
/context   -> staged read-only host mount
/config    -> staged read-only host mount
```

New intended design:

```text
/workspace -> writable host mount
/state     -> writable host mount
```

Context and SSH config should not be host-mounted. They should be sent in the stdin JSON request and hydrated inside the guest under:

```text
/workspace/.wasi-pi/context
/workspace/.ssh/config
```

Reason: `chmod` on same-user staged directories is not a strong read-only isolation boundary. The safer contract is to avoid mounting host context/config directories at all.

## Files Recently Changed

- `src/runtime-manifest.js`
  - Now expects only `workspace` and `state` mounts.
  - Rejects `context` and `sshConfig` host mounts.

- `runtime/linux-wasm/runtime.json`
  - Mount contract now lists only:
    - `/workspace`
    - `/state`

- `src/index.js`
  - `WasmJailRuntime` selects Wasmtime for `wasi`/`linux-wasm`.
  - Missing runtime/tool/image returns structured unavailable state.
  - Prompt path does not fall back to host execution for jailed backends.
  - Wasmtime args now map only `/workspace` and `/state`.
  - Runtime request now includes context payload instead of `/context` and `/config` paths.
  - WebAssembly image detection was tightened to require the full 8-byte WASM header.

- `runtime/linux-wasm/guest-agent.js`
  - Guest creates Pi `AgentSession` inside the runtime.
  - Guest hydrates context and SSH config into workspace-local files:
    - `/workspace/.wasi-pi/context`
    - `/workspace/.ssh/config`
  - Isolation self-test checks `/context`, `/config`, `/runtime`, `/tmp`, and root are not writable.

- `runtime/linux-wasm/verify-isolation.mjs`
  - Started moving verifier to only map `/workspace` and `/state`.
  - Verifier sends context/SSH config through the request payload.

- `test/runtime.test.js`
  - Tests were partially updated to expect no `/context::` or `/config::` Wasmtime mappings.
  - Tests were not rerun after the last interruption.

- `README.md`
  - Partially updated to document the two-mount design.

## Last Verified Commands

Before the stricter two-mount changes, these passed:

```sh
npm test
npm run check
npm pack --dry-run --cache /private/tmp/wasi-pi-npm-cache
make install
```

`make install` installed:

```text
/Users/leo/.local/bin/wasi-pi
```

After the latest two-mount edits, tests have not been rerun.

## Known Current Blockers

The macOS development machine does not have the Linux-wasm build/verify toolchain installed:

```text
docker: missing
c2w: missing
wasmtime: missing
```

Because of that, this machine cannot build or verify the real runtime image.

Expected current output:

```sh
wasi-pi doctor --backend linux-wasm
```

should report not ready because:

- Wasmtime is missing.
- `runtime/linux-wasm/wasi-pi-runtime.wasm` is missing.
- `runtime.json` status is still `image-missing`.

## Next Steps On Linux Host

1. Install prerequisites:

```sh
docker --version
c2w --version
wasmtime --version
```

2. Enter package folder:

```sh
cd wasi-pi
```

3. First fix any test/doc mismatch from the interrupted two-mount edit:

```sh
npm test
npm run check
```

Likely areas if tests fail:

- `runtime/linux-wasm/README.md` may still mention `/context` and `/config` host mounts.
- `API.md` and `DESIGN.md` may still mention context/config as read-only mounts.
- `test/runtime.test.js` may still assert old `/context::` or `/config::` mapdir behavior.
- `src/cli.js` doctor text may still say context/config are staged read-only.

4. Run Linux-wasm toolchain doctor:

```sh
make doctor-linux-wasm
```

5. Build the runtime image:

```sh
make build-linux-wasm
```

Expected output:

```text
runtime/linux-wasm/wasi-pi-runtime.wasm
```

6. Verify isolation:

```sh
make verify-linux-wasm
```

The verifier must prove only `/workspace` and `/state` are writable host mounts.

7. Verify CLI behavior:

```sh
wasi-pi doctor --backend linux-wasm
wasi-pi snapshot --backend linux-wasm --json
wasi-pi prompt --backend linux-wasm "hi"
```

8. Package check:

```sh
npm pack --dry-run
```

Confirm the tarball includes:

```text
runtime/linux-wasm/wasi-pi-runtime.wasm
runtime/linux-wasm/runtime.json
runtime/linux-wasm/guest-agent.js
```

## Do Not Claim Complete Until

Do not mark this work complete until a Linux host proves:

- real `wasi-pi-runtime.wasm` exists,
- `runtime.json` is `ready`,
- checksum matches,
- `make verify-linux-wasm` passes,
- `wasi-pi prompt --backend linux-wasm "hi"` runs through the guest,
- no host fallback is used for the jailed backend.

