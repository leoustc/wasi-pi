export function validateLinuxWasmRuntimeManifest(manifest, { prefix = 'runtime.json', code } = {}) {
  const expectedMounts = {
    workspace: '/workspace',
    state: '/state'
  }
  const fail = (message) => ({ message, code })
  if (manifest.image !== 'wasi-pi-runtime.wasm') {
    return fail(`${prefix} image must be "wasi-pi-runtime.wasm"; got "${manifest.image}"`)
  }
  if (manifest.entrypoint !== '/runtime/guest-agent.js') {
    return fail(`${prefix} entrypoint must be "/runtime/guest-agent.js"; got "${manifest.entrypoint}"`)
  }
  for (const [name, guestPath] of Object.entries(expectedMounts)) {
    if (manifest.mounts?.[name] !== guestPath) {
      return fail(`${prefix} mount ${name} must be "${guestPath}"; got "${manifest.mounts?.[name]}"`)
    }
  }
  for (const name of ['context', 'sshConfig']) {
    if (manifest.mounts?.[name]) {
      return fail(`${prefix} must not host-mount ${name}; pass it through the request payload instead`)
    }
  }
  for (const tool of ['node', 'bash', 'ssh', 'scp', 'curl']) {
    if (!manifest.requires?.tools?.includes(tool)) {
      return fail(`${prefix} requires.tools is missing "${tool}"`)
    }
  }
  if (!manifest.requires?.runtime?.includes('wasmtime')) {
    return fail(`${prefix} requires.runtime is missing "wasmtime"`)
  }
  if (manifest.network?.outbound !== 'broad') {
    return fail(`${prefix} network.outbound must be "broad"; got "${manifest.network?.outbound}"`)
  }
  return undefined
}
