# ADR-011: Docker CLI Sandbox Runner and Deferred Stronger Isolation

Status: Accepted  
Date: 2026-12-01

## Context

The Challenge Auto-Grader executes untrusted candidate submissions during automated grading. The sandbox layer must:

- Enforce strict resource limits (CPU, memory, PIDs, wall-clock timeout, output size, `/tmp` size) and isolation controls (`--network none`, `--read-only`, `--cap-drop ALL`, `no-new-privileges`, unprivileged UID/GID).
- Inspect exact container exit state (`State.OOMKilled`, `ExitCode`) after a run completes or is killed.
- Keep the implementation auditable, minimal-dependency, and testable without requiring external orchestration infrastructure during initial development.

See [docs/sandbox.md](../sandbox.md) for the full threat model, controls, residual risks, and dedicated-machine deployment requirement.

## Decision

1. **Invoke the `docker` CLI directly via `node:child_process` (`spawn` / `execFile` with argument arrays, `shell: false`):** `@grader/sandbox` does not use `dockerode` or open HTTP connections to the Docker socket from Node.js. Every flag is constructed by a pure `buildDockerArgs()` function and passed as an explicit argument array with a minimal `buildDockerEnv()` (`PATH`, `HOME`, `DOCKER_HOST` only).
2. **Verify containment settings at runtime with `verifySupport()`:** Before running the first submission on a runner instance, create (without starting) a container using the exact sandbox flags, run `docker inspect`, and assert that `NetworkMode`, `ReadonlyRootfs`, `CapDrop`, `SecurityOpt`, and `PidsLimit` match the required policy.
3. **Run containers without `--rm`, then inspect and remove in `finally`:** Retaining the exited container long enough to call `docker inspect` allows reliable detection of `State.OOMKilled` and `ExitCode` before `docker rm -f` removes it. `removeStaleSandboxes()` provides a sweep for any orphaned `grader.sandbox=1` containers.
4. **Defer stronger kernel-level isolation (microVMs / user-space kernels):** Stronger isolation technologies such as Firecracker, Kata Containers, or gVisor (`runsc`) are deferred to a later hardening phase. For current deployments, shared-kernel residual risk is mitigated operationally by requiring grading workers to run on dedicated, isolated machines/VMs.

## Alternatives considered

- **Using `dockerode` over the Docker Engine API:** Rejected for `@grader/sandbox` because mapping all security flags, ulimits, mounts, and cleanup through `dockerode` adds an unnecessary dependency and indirection compared to a pure `string[]` builder that can be unit-tested directly against exact CLI flags.
- **Deploying Firecracker / Kata Containers / gVisor immediately:** Deferred because it introduces substantial host/kernel setup and CI complexity (nested virtualization or custom OCI runtime configuration) before the end-to-end grading pipeline is complete. The `SandboxRunner` interface (`run`, `verifySupport`, `removeStaleSandboxes`) isolates the rest of the worker from the underlying runtime, allowing a future runtime swap without changing callers.
- **In-process JavaScript sandboxes (`node:vm`, `isolated-vm`):** Rejected because candidate challenges run arbitrary CLI test suites and tooling, not single-expression JS snippets, and in-process VMs do not enforce OS-level PID, filesystem, or network boundaries.

## Consequences

### Good

- `buildDockerArgs()` is a pure function whose exact security flags and forbidden-flag invariants are fast and deterministic to unit test.
- The runner has zero third-party runtime dependencies, reducing supply-chain surface.
- Preflight `verifySupport()` catches misconfigured Docker daemons (for example, environments ignoring `--pids-limit` or `--read-only`) before any untrusted code runs.
- `HOSTILE_FIXTURES` continuously proves containment against real hostile payloads in CI.

### Costs and risks

- **Shared Linux kernel:** Standard Docker containers do not provide a hardware virtualization boundary. A kernel or container-runtime escape vulnerability could compromise the worker host; therefore, workers must run on dedicated machines as documented in [docs/sandbox.md](../sandbox.md).
- **Per-run CLI overhead:** Spawning `docker run`, `docker inspect`, and `docker rm -f` adds a few hundred milliseconds per run compared to long-lived container pools or microVM snapshots.
- **Docker CLI output dependency:** `verifySupport()` and `State.OOMKilled` inspection rely on `docker inspect --format` JSON/field output remaining compatible with standard Docker CLI versions.
