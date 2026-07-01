NPM ?= npm
NPM_CACHE ?= /tmp/wasi-pi-npm-cache
PACKAGE ?= @leoustc/wasi-pi
TAG ?= latest
PREFIX ?= $(HOME)/.local

.PHONY: help install uninstall link test check pack release whoami doctor-linux-wasm check-linux-wasm build-linux-wasm install-linux-wasm validate-linux-wasm verify-linux-wasm

help:
	@printf '%s\n' 'Targets:'
	@printf '%s\n' '  make install   Install this package globally from the local folder'
	@printf '%s\n' '  make link      Link this package globally for local development'
	@printf '%s\n' '  make uninstall Remove the globally installed package'
	@printf '%s\n' '  make test      Run package tests'
	@printf '%s\n' '  make check     Run syntax check'
	@printf '%s\n' '  make doctor-linux-wasm Check Linux-wasm build and verify toolchain prerequisites'
	@printf '%s\n' '  make check-linux-wasm Check whether the bundled Linux-wasm image exists'
	@printf '%s\n' '  make build-linux-wasm Build the bundled Linux-wasm image when Docker and c2w are available'
	@printf '%s\n' '  make install-linux-wasm IMAGE=/path/to.wasm [SHA256=...] Install a verified prebuilt runtime image'
	@printf '%s\n' '  make install-linux-wasm URL=https://.../wasi-pi-runtime.wasm [SHA256=...] Install a verified runtime image URL'
	@printf '%s\n' '  make validate-linux-wasm Validate runtime image manifest and checksum'
	@printf '%s\n' '  make verify-linux-wasm Verify the Linux-wasm writable mount contract'
	@printf '%s\n' '  make pack      Verify npm package contents'
	@printf '%s\n' '  make release   Publish package to npm'

install: test check pack
	mkdir -p "$(PREFIX)"
	$(NPM) install -g --prefix "$(PREFIX)" .
	@printf '%s\n' 'Installed wasi-pi to $(PREFIX)/bin/wasi-pi'
	@printf '%s\n' 'If `which wasi-pi` does not find it, add this to your shell profile:'
	@printf '%s\n' '  export PATH="$(PREFIX)/bin:$$PATH"'

link: test check
	$(NPM) link

uninstall:
	$(NPM) uninstall -g --prefix "$(PREFIX)" $(PACKAGE)

test:
	$(NPM) test

check:
	$(NPM) run check

doctor-linux-wasm:
	$(NPM) run doctor:linux-wasm

check-linux-wasm:
	@test -f runtime/linux-wasm/guest-agent.js || (printf '%s\n' 'Missing runtime/linux-wasm/guest-agent.js'; exit 1)
	@test -f runtime/linux-wasm/runtime.json || (printf '%s\n' 'Missing runtime/linux-wasm/runtime.json'; exit 1)
	@test -f runtime/linux-wasm/wasi-pi-runtime.wasm || (printf '%s\n' 'Missing runtime/linux-wasm/wasi-pi-runtime.wasm'; exit 1)

build-linux-wasm:
	$(NPM) run build:linux-wasm

install-linux-wasm:
	@test -n "$(IMAGE)$(URL)" || (printf '%s\n' 'IMAGE or URL is required. Examples:'; printf '%s\n' '  make install-linux-wasm IMAGE=/path/to/wasi-pi-runtime.wasm SHA256=...'; printf '%s\n' '  make install-linux-wasm URL=https://example.com/wasi-pi-runtime.wasm SHA256=...'; exit 1)
	@test -z "$(IMAGE)" || test -z "$(URL)" || (printf '%s\n' 'Use IMAGE or URL, not both.'; exit 1)
	@test -z "$(URL)" || test -n "$(SHA256)" || (printf '%s\n' 'SHA256 is required when installing runtime image from URL.'; exit 1)
	$(NPM) run install:linux-wasm -- $(if $(IMAGE),--image "$(IMAGE)",--url "$(URL)") $(if $(SHA256),--sha256 "$(SHA256)",)

validate-linux-wasm: check-linux-wasm
	$(NPM) run validate:linux-wasm

verify-linux-wasm: validate-linux-wasm
	$(NPM) run verify:linux-wasm

pack:
	NPM_CONFIG_CACHE=$(NPM_CACHE) $(NPM) pack --dry-run

whoami:
	$(NPM) whoami

release: test check verify-linux-wasm pack whoami
	$(NPM) publish --access public --tag $(TAG)
