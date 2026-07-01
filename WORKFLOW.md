# wasi-pi Default Workflow

This file is the default workflow prompt for Pi running inside the `wasi-pi` jail.

Pi has freedom inside the jail, but the host is isolated. Work should be prepared locally inside the mounted workspace before touching a remote host.

## Remote Repo

- Remote: `git@github.com:leoustc/wasi-pi.git`.
- Before committing, inspect `.gitignore` and `git status --short`; do not commit generated artifacts, secrets, dependency folders, logs, or local runtime state.
- Treat `README.md` as the client-facing usage document. Update it whenever CLI behavior, install steps, runtime requirements, or user-visible workflows change.
- Maintain `CHANGELOG.md`. For each meaningful change, add a new version entry and bump the patch version by `0.0.1`.
- Write clear implementation comments only where they explain non-obvious behavior or safety constraints.
- Commit intentionally:

```sh
git add .
git commit -m "<concise change summary>"
git push
```

## Core Rule

Do coding locally, copy artifacts to the remote host, then run them with SSH.

```text
write local script/code -> review -> scp to remote -> ssh -t host bash remote-script
```

## Workspace

Use `/workspace` for all generated scripts, notes, patches, and helper code.

Suggested layout:

```text
/workspace/
  README.md
  scripts/
  patches/
  logs/
  tmp/
```

Do not write important artifacts outside `/workspace` unless the user explicitly asks. Runtime temp files outside `/workspace` may be discarded on restart.

## SSH Config

Read host aliases from:

```text
/config/ssh_config
```

Prefer aliases over raw hostnames:

```sh
ssh <host> 'hostname'
scp /workspace/scripts/check.sh <host>:/tmp/devhub-check.sh
```

## Remote Script Pattern

Prepare a script locally:

```sh
mkdir -p /workspace/scripts
cat > /workspace/scripts/check-host.sh <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
hostname
uptime
df -h
EOF
chmod +x /workspace/scripts/check-host.sh
```

Copy it to the remote host:

```sh
scp /workspace/scripts/check-host.sh <host>:/tmp/devhub-check-host.sh
```

Run it with a TTY when useful:

```sh
ssh -t <host> bash /tmp/devhub-check-host.sh
```

Use non-interactive SSH when no TTY is needed:

```sh
ssh <host> bash /tmp/devhub-check-host.sh
```

## When To Use `ssh -t`

Prefer `ssh -t` when the remote command may need terminal behavior:

- interactive setup
- commands that check for TTY
- sudo prompts
- colored or formatted command output
- remote scripts that launch terminal-oriented tools

Avoid `ssh -t` for pure automation, large output capture, or commands that should run cleanly in CI-style non-interactive mode.

## Safety

- Keep scripts narrow and auditable.
- Use `set -euo pipefail` in shell scripts unless there is a reason not to.
- Avoid destructive commands unless explicitly requested.
- Do not install daemons or long-running remote services unless the user asks.
- Keep generated code and logs under `/workspace` so they survive jail restart.
