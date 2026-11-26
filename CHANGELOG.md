# Changelog

All notable changes to this package are documented here. This project follows [Semantic Versioning](https://semver.org/).

## 1.2.0 - Unreleased

Documentation only. No code or behavior changes.

- Rewrote the README: plain wording, a full API reference with options tables, and examples that are checked against the build.
- Fixed type doc comments shown in editors: `killed` and `EINVAL` are described correctly.
- Package metadata: author, funding link, homepage, repository and issue tracker in `package.json`, and the copyright holder in `LICENSE`.

## 1.0.0 - 2026-11-24

First release.

- `endtree(pid, options?)` kills a process and all of its descendants and resolves once they have exited, with a report (`signalled`, `killed`, `alreadyExited`).
- Options: `signal` (default `SIGTERM`), `includeRoot`, `wait`, `timeout` (default 5000 ms) and `escalate` (`SIGKILL` for survivors, on by default).
- Freezes the tree with `SIGSTOP` before signalling, so children forked mid-kill are not missed; always resumes it afterwards.
- Detects reused pids by comparing process start times.
- `descendants(pid)` and `processTree(pid)` list a tree without killing it.
- Linux reads `/proc` (no child processes); macOS/BSD use `ps`; Windows uses PowerShell (or `wmic`) and `taskkill /T`.
- Never runs a shell; pids must be positive integers.
- `EndtreeError` with codes `EINVAL`, `EPERM`, `ETIMEDOUT`, `ELIST`.
- ESM + CommonJS (`require('endtree')(pid)` works), TypeScript types, zero dependencies.
