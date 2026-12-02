# Sandbox Threat Model, Controls, and Operations

This document describes what `@grader/sandbox` protects against, what it does not protect against, how to pull the sandbox image and run the verification suites, and the operational requirements for deploying grading workers safely.

See [ADR-011](adr/011-sandbox-docker-cli-isolation.md) for why the runner invokes the Docker CLI directly and why stronger kernel-level isolation is deferred.

## Threat Model

Candidate submissions are untrusted code. The sandbox assumes a submission may attempt to:

- Exhaust CPU, memory, process count, disk space, or stdout/stderr output.
- Exfiltrate secrets or probe internal services over the network or DNS.
- Read host files, the Docker socket, or environment variables from the worker process.
- Modify the container root filesystem, the mounted `/workspace`, or execute binaries from `/tmp`.
- Escalate privileges via setuid binaries, Linux capabilities, or IPC namespaces.
- Deliver malicious GitHub tarballs containing path traversal (`..`), absolute paths, symlinks, hard links, device nodes, or decompression bombs.

## Security Controls

### 1. Input and Environment Validation

Before spawning `docker`, `@grader/sandbox` validates all inputs in `packages/sandbox/src/validation.ts`:

- `image` must match a strict repository/tag/digest pattern (no leading `-`, spaces, shell characters, or `..`).
- `command` must be a non-empty array of at most 64 strings (each `1..4096` chars, no NUL bytes, at most `32 KiB` total).
- `env` allows at most 20 entries with keys matching `/^[A-Z_][A-Z0-9_]{0,63}$/` and values up to 4096 chars without NUL bytes.
- `workspaceDir` must be an existing directory whose `realpath` resolves inside the configured `root` (symlinks escaping `root` are rejected).
- `buildDockerEnv()` forwards only `PATH`, `HOME`, and `DOCKER_HOST` to the `docker` CLI process so host secrets (database URLs, GitHub App keys, Redis passwords) are never exposed to `docker`.
- All `docker` invocations use `node:child_process` (`spawn` / `execFile`) with argument arrays and `shell: false`.

### 2. Container Isolation Flags

Every container is created with `buildDockerArgs()` using the following flags:

| Control                       | Docker Flag                                                       | Purpose                                                                      |
| ----------------------------- | ----------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Network & DNS isolation       | `--network none`                                                  | Blocks all outbound/inbound TCP/UDP traffic and DNS lookups.                 |
| Read-only rootfs              | `--read-only`                                                     | Prevents writes to `/`, `/etc`, `/usr`, etc.                                 |
| Read-only workspace           | `--mount type=bind,src=<dir>,dst=/workspace,readonly`             | Prevents candidate code from mutating `/workspace`.                          |
| Non-exec bounded `/tmp`       | `--tmpfs /tmp:rw,noexec,nosuid,nodev,size=<n>m`                   | Allows temporary files without execution, setuid, or device nodes.           |
| Unprivileged user             | `--user 65534:65534`                                              | Runs as `nobody:nogroup` inside the container.                               |
| Drop all capabilities         | `--cap-drop ALL`                                                  | Removes all Linux capabilities.                                              |
| Block privilege escalation    | `--security-opt no-new-privileges`                                | Prevents `setuid`/`setgid` or file capability elevation.                     |
| IPC isolation                 | `--ipc none`                                                      | Blocks shared memory / IPC with host or other containers.                    |
| Init & reaping                | `--init`                                                          | Reaps zombie processes cleanly.                                              |
| No implicit image pulls       | `--pull never`                                                    | Fails fast if the expected image is missing locally.                         |
| Memory + swap cap             | `--memory <n>m --memory-swap <n>m`                                | Disables swap headroom; triggers cgroup OOM kill on excess allocation.       |
| CPU cap                       | `--cpus <n>`                                                      | Caps CPU time available to the container.                                    |
| Process cap                   | `--pids-limit <n>`                                                | Stops fork/process bombs.                                                    |
| Open files / core / file size | `--ulimit nofile=256:256 --ulimit core=0 --ulimit fsize=67108864` | Caps file descriptors, disables core dumps, caps single file size at 64 MiB. |
| Labeling                      | `--label grader.sandbox=1`                                        | Enables targeted stale-container cleanup via `removeStaleSandboxes()`.       |

### 3. Resource Limits (Defaults and Hard Maxima)

Caller-supplied `limits` are validated to be positive numbers and silently clamped to hard maxima (with clamping logged via `logger`):

| Limit            | Default            | Hard Maximum      |
| ---------------- | ------------------ | ----------------- |
| `memoryMb`       | `256`              | `1024`            |
| `cpus`           | `1`                | `2`               |
| `pids`           | `128`              | `256`             |
| `timeoutMs`      | `30000` (30s)      | `600000` (10m)    |
| `maxOutputBytes` | `262144` (256 KiB) | `1048576` (1 MiB) |
| `tmpfsMb`        | `64`               | `256`             |

### 4. Preflight Verification, Output Caps, and Cleanup

- **Preflight (`verifySupport()`):** Once per runner instance, creates (without starting) a container with the exact sandbox flags, runs `docker inspect`, and verifies `HostConfig.NetworkMode === 'none'`, `HostConfig.ReadonlyRootfs === true`, `HostConfig.CapDrop` includes `ALL`, `HostConfig.SecurityOpt` includes `no-new-privileges`, and `HostConfig.PidsLimit > 0`.
- **Output flood & timeout:** Combined `stdout` + `stderr` is capped at `maxOutputBytes`; exceeding it sets `outputTruncated: true` and kills the container. Wall-clock timeout sets `timedOut: true` and runs `docker kill`.
- **Guaranteed removal:** Containers run without `--rm` so `docker inspect` can read `State.OOMKilled` and `ExitCode`, then are always removed in a `finally` block with `docker rm -f`. `removeStaleSandboxes(olderThanSeconds)` cleans up any leftover `grader.sandbox=1` containers.

### 5. Safe Submission Download and Extraction

`fetchAndExtractSubmission()` and `extractTarGzSafely()` fetch and unpack candidate commits without trusting the archive:

- Validates `repo` (`owner/name`, no `..`), `commitSha` (40 lowercase hex chars), `installationId` (positive integer), and `sandboxRoot` before requesting a token or making any HTTP call.
- Requests an installation token scoped to `[repoName]` with `permissions: { contents: 'read' }`.
- Enforces `maxCompressedBytes` (`25 MiB` default) while streaming the HTTP response, `maxTotalBytes` (`100 MiB` default) during `gunzipSync`, `maxEntries` (`10000` default), and `maxDepth` (`20` default).
- Uses an allowlist USTAR parser that accepts only regular files, directories, and PAX metadata headers, rejecting absolute paths, `..` traversal, symlinks, hard links, and character/block devices.
- Extracts into a fresh `sub-*` directory under `sandboxRoot` and removes it on error or via `cleanup()` / `withSubmissionWorkspace()`.

### 6. Server + Harness Isolation (`runWithServer`)

When grading a submission that runs an untrusted server (e.g., an HTTP API), `runWithServer()` runs two separate containers with a strict trust boundary:

- **Server container (untrusted):** Started via `startContainer()` with `--detach` and `--network none` (plus all standard hardening flags, resource limits, and read-only mounts). Its stdout/stderr (`server.logs`, capped at `logsMaxBytes`, default `65536` bytes) is **untrusted** and must never be parsed as test results.
- **Harness container (trusted test runner):** Started via `run()` with `--network container:<serverName>` and all standard hardening flags.
- **What each container can and cannot see:**
  - **Shared:** Only the loopback network namespace (`127.0.0.1`), which still has no external network or DNS access because the server container uses `--network none`.
  - **Isolated:** Separate PID namespaces (the server cannot see or signal harness processes in `/proc`), separate filesystems and `/tmp` tmpfs mounts (the server cannot read harness files or write to harness file descriptors), and separate `stdout`/`stderr` streams.
- **Why only harness `stdout` is trusted:** Because the two containers do not share processes, `/proc`, filesystems, or stdio descriptors, the untrusted server cannot forge test output onto the harness `stdout`.
- **Why a runner may only join its own containers:** `networkMode: { kind: 'container', name }` requires `name` to match `/^grader-sandbox-[a-f0-9]{16}$/` and to be present in the runner instance's active `Set` of started containers (removed on `stop()`). This prevents callers or compromised inputs from joining arbitrary Docker containers (such as Postgres, Redis, or host-networked services).
- **Lifecycle & watchdog:** Inputs for both containers are validated before either starts. If the server exits before the harness starts, the harness is skipped (`harness: null`, `server.exitedEarly: true`). A watchdog stops the server after `harness.limits.timeoutMs + 10s`, and `finally` always kills and removes the server container.

## Pulling the Sandbox Image

Because the runner sets `--pull never`, the sandbox image must be pulled onto the worker host (and CI runner) ahead of time:

```bash
docker pull node:26-slim
```

Verify it is present locally:

```bash
docker image ls node:26-slim
```

## Running the Test Suites

### Unit tests (no Docker daemon or network required)

```bash
npm test --workspace=packages/sandbox
```

This runs validation, argument-building, runner mock, and safe tarball extraction tests (`sandbox.test.ts` and `submission-fetch.test.ts`). The real-Docker suites are skipped unless `SANDBOX_TESTS=1` is set.

### Real-Docker integration and hostile payload containment suite

Requires a running Docker daemon and `node:26-slim` pulled locally:

```bash
SANDBOX_TESTS=1 npm test --workspace=packages/sandbox
```

This executes:

- `packages/sandbox/src/sandbox.docker.test.ts`: functional, resource-limit, concurrency, preflight, and stale-cleanup tests.
- `packages/sandbox/src/hostile.docker.test.ts`: containment tests for all 9 fixtures in `HOSTILE_FIXTURES` (`infinite-loop`, `memory-bomb`, `process-bomb`, `output-flood`, `network-dns`, `host-files-docker-sock`, `env-leak`, `filesystem-writes`, `privilege-checks`) plus an assertion that zero `grader.sandbox=1` containers remain after each test.

In CI, `.github/workflows/sandbox-hostile.yml` runs this suite on every pull request or push affecting `packages/sandbox/**`, on a daily schedule (`0 3 * * *`), and via `workflow_dispatch`, and fails the job if any `grader.sandbox=1` container is left behind.

## What the Sandbox Does Not Protect Against (Residual Risks)

Linux containers share the host OS kernel. Even with `--cap-drop ALL`, `--security-opt no-new-privileges`, `--network none`, `--read-only`, `--user 65534:65534`, and cgroup limits:

1. **Kernel vulnerabilities and container escapes:** A vulnerability in the host Linux kernel, `runc`, or Docker Engine could allow untrusted candidate code to break out of container namespaces/cgroups and gain host access.
2. **Docker daemon privilege:** The worker process invokes `docker`, which communicates with a privileged daemon. Any escape into the host or compromise of the worker host exposes whatever that machine can reach.
3. **Microarchitectural / side-channel attacks:** Shared CPU caches and hardware side channels (e.g., Spectre-class issues) are not eliminated by standard container isolation.
4. **Host-level aggregate exhaustion:** Per-container cgroup limits bound a single run, but running too many concurrent containers on an undersized host can still saturate host I/O or memory if worker concurrency is misconfigured.

## Dedicated-Machine Requirement for Production Deployment

Because containers share the host kernel, **real deployments MUST run grading workers on dedicated, isolated machines (or dedicated VMs)** that do not host any other sensitive workloads:

- **Do not co-locate** PostgreSQL, Redis, the API server, GitHub App private keys, or other internal services on the worker host.
- **Isolate network reachability** at the cloud/VPC firewall level so the worker host can only reach the specific endpoints it needs (Redis, PostgreSQL, GitHub API) and cannot reach internal metadata services (`169.254.169.254`) or unrelated internal infrastructure.
- **Treat worker hosts as untrusted/ephemeral:** Minimize stored state on disk, keep host kernels and Docker patched, and cycle worker nodes periodically.
