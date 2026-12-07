# ADR-002: Docker as the Sandbox (Deferring gVisor and Firecracker)

Status: Accepted

## Context

The worker evaluates untrusted candidate code pulled from GitHub pull requests. Executing untrusted code directly on the host risks credential exfiltration, filesystem tampering, resource exhaustion, and lateral network attacks.

## Decision

Use hardened Docker containers (`--network none`, `--read-only`, `--cap-drop ALL`, `--security-opt no-new-privileges`, `--user 65534:65534`, `--pids-limit`, `--memory`/`--memory-swap`, `--cpus`, bounded `tmpfs`, `--pull never`) run on a dedicated worker host, paired with an automated adversarial containment suite.

## Consequences

- Works natively on standard Linux hosts and CI runners without nested virtualization.
- **Residual risk:** Standard Docker containers share the host Linux kernel; a kernel vulnerability could theoretically allow container escape. Operators must run `WORKER_HANDLER=runner` on a dedicated, isolated worker VM with no sensitive host secrets.

## Deferred Alternatives

- **gVisor (`runsc`):** Provides user-space syscall interception; deferred for initial deployment because of I/O overhead and setup complexity, and remains the primary drop-in runtime upgrade path.
- **Firecracker microVMs:** Provides hardware-virtualized kernel isolation; deferred because it requires KVM/bare-metal support and custom rootfs/snapshot lifecycle management.
