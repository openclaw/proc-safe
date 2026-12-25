# Changelog

## Unreleased

- Read the birth time and parent of a live Windows process that refuses a handle, such as one owned by another account or running elevated. `readProcessIdentity` threw `access-denied` for these processes, and ancestry stopped at them. An exited process that refuses a handle still throws `access-denied`.

- Round Linux process birth timestamps after combining the clock offset and birth tick. A fractional-microsecond tick could previously place the epoch estimate one microsecond too early.
- Include original third-party Rust dependency notices in the source and native packages, and reject stale notice inventories before packaging.

## 0.10.1 - 2026-12-22

**Highlights:** All ten native npm packages now ship with the MIT license. Thanks @vincentkoc.

- Include the project license in every native npm package and reject missing or stale copies during release packaging.

## 0.10.0 - 2026-12-21

**Highlights:** Security fixes prevent Linux process lookups from trusting redirected procfs data and require fully qualified executable paths for Windows breakaway launches.

### Process identity and ancestry

- Reject bind-mounted process data that could substitute another process's command or stat record on Linux. Confirm absence even when a mount refers to a reaped process.
- Reject Linux identity and command lookups when procfs uses an ancestor PID namespace. Check missing-process visibility on the mount used for the lookup.
- Recheck the Linux child’s parent PID and birth before accepting a parent born in the same procfs tick. A changed or unreadable child leaves a partial ancestry chain.
- Return comparable Linux boot-relative process births across observer time namespaces. Report `incomplete` when tick rounding prevents an exact comparison.
- Keep a Linux process live in identity results while another thread survives its thread-group leader.
- Return `null` for Linux identity, ancestry and command queries when the number identifies a non-leader thread. Report `incomplete` if its thread-group ID disappears during observation.
- Check current FreeBSD process visibility when confirming absence, including changes made while a reader is running and base-system MAC policies that conceal process IDs.
- Return `null` for FreeBSD identity and ancestry queries on a confirmed live thread ID.
- Report an unverifiable Linux procfs mount without claiming a mount crossing when its verification records are unreadable.
- Preserve Linux missing-process results when mount names contain non-UTF-8 bytes.
- Honor the validated ancestry stop PID when options are supplied through a getter.
- Report `invalid-argument` for nonnumeric ancestry PIDs without invoking caller-provided conversion methods.

### Windows jobs, process pins and tokens

- Require a fully qualified Windows breakaway executable path so the launcher's current drive cannot change which payload it starts.
- Reject misplaced Windows pin identity expectations before opening the PID. Move top-level `imagePath` and `startTimeMicros` fields into `options.expect`. Malformed expectation objects and null access modes are rejected. Throwing pin option getters retain their cause.
- Capture Windows process pin expectations once so the verified image and birth time reach the native open.
- Keep parent-side Windows job stdout and stderr readers non-inheritable from creation so concurrent child launches cannot inherit them.
- Keep startup hotkeys and monitor values out of the Windows breakaway launcher's inherited-handle list and cleanup.
- Release acquired handles when Windows reports an incomplete job child creation record. A usable child process handle receives a termination attempt before the spawn fails.
- Reject missing or aliased handles in Windows job output pipe records and release each acquired endpoint.
- Read the exit state of Windows lifetime-owner pins from the retained handle's signal state, including when a process exits with code 259.
- Preserve the Windows lifetime rollback error when checking whether the pinned owner exited. Report a failed owner check separately.
- Preserve the original cause as `operation-failed` when the Windows lifetime binding’s `allowBreakaway` getter throws, before transferring a job handle.
- Reject unpaired surrogates in Windows job names, job spawn options and pinned process image expectations before native conversion can select a different object or value.
- Capture the supplied Windows job name and breakaway process arguments once, so accessors cannot change them between validation and launch.
- Pass the validated executable, command line, working directory, environment and stdin mode to a Windows job spawn.
- Preserve leading empty arguments in the Windows breakaway launcher's verbatim command line.
- Preserve trailing backslashes in a quote-free `argv0` alias passed to a Windows breakaway payload.
- Reject invalid `argv0` and `windowsVerbatimArguments` options before launching a Windows breakaway process.
- Sort Windows job environment entries by variable name, including names that are prefixes of others.
- Validate Windows job stdin writes against the Buffer’s actual byte length, including when a caller shadows its length properties.
- Recognize all nonzero Windows AppContainer flags when querying the current process token.
- Report `layout-mismatch` when a Windows AppContainer SID size query unexpectedly succeeds without a buffer.
- Return `layout-mismatch` if the Windows SID converter reports success without returning a string.

### Command inspection and process census

- Report an incomplete Darwin command observation if a requested environment name appears beyond an ambiguous empty entry. Index requested names once when scanning the argument image.
- Keep an enumerated Darwin process as an unknown census row when its fallback kernel record is inaccessible.
- Keep Windows WOW64 command and environment reads inside the target’s 32-bit address space, including when a string or memory region straddles the boundary.
- Report `layout-mismatch` if Windows returns an unexpected nonzero memory-region record size while inspecting selected environment variables.
- Report `layout-mismatch` if the Windows command-line parser returns a null argument entry during process inspection.
- Validate the alignment and bounds of a Windows process-owner SID before using it in a census row.
- Enforce Darwin and Windows census deadlines at the first elapsed nanosecond that reaches the requested timeout, including exact millisecond boundaries.
- Reject unpaired UTF-16 surrogates in requested environment names so command inspection cannot return a different variable after string conversion.
- Reject sparse command-inspection environment key lists with `invalid-argument` before native access.
- Keep census PID and command selections fixed between validation and native process enumeration.
- Limit command environment keys and census PID filters to the selection’s initial length when caller code appends entries during inspection.
- Report exceptions from command and census option getters and selection iterators as `operation-failed`, preserving the original cause.
- Report `incomplete` when Darwin cannot observe a coalition for a PID that still exists, including an unreaped zombie.

### Linux supervision, filesystem launches and diagnostics

- Preserve exit status 126 after a Linux filesystem launch fails with a full stderr pipe or socket, even when the caller waits for exit before reading diagnostics.
- Keep filesystem launcher failures at exit status 126 when stderr is full or its pipe reader has closed.
- Distinguish Linux traced-child stop notifications from malformed wait results and report when a consuming wait removed one.
- Reject malformed Unicode in filesystem launch paths, arguments and environment entries before Node can substitute another path or value.
- Reject malformed filesystem grant lists, paths, arguments and environment values with `invalid-argument` before preparing a launch.
- Keep Linux filesystem grants and target arguments within their submitted array lengths when element getters append entries.
- Apply the validated page limit throughout a Linux residency sample.
- Document the stable write permission required for Linux page-cache residency samples to distinguish cold pages under permission changes.

### Systemd connections and replies

- Publish the validated systemd peer PID and UID together and close a newly acquired bus when credential inspection fails.
- Preserve the systemd connection setup error and peer details if closing the rejected connection also fails. Both causes are available to callers.
- Preserve queued systemd replies and owner-disconnect errors when a receiver resumes at its deadline.
- Report a standard D-Bus `TimedOut` reply as `timeout` and preserve its remote error name.
- Report `timeout` for positive systemd deadlines that round to zero nanoseconds.
- Share the systemd close acknowledgement with reentrant callers, including async hooks, so every caller waits for the native connection owner to finish.
- Apply the verified systemd deadline, target and argument values to the operation sent to the owner thread. Reject missing argument entries before submission.
- Preserve exact systemd peer addresses and D-Bus strings by rejecting unpaired UTF-16 surrogates before connecting or submitting a request.
- Reject invalid D-Bus argument counts before a method can be dispatched with missing arguments.
- Report exceptions from systemd option, target and argument accessors as `operation-failed` before authenticating a peer or submitting a request.
- Ignore call-only reply budget options when opening a systemd connection.
- Use the declared libsystemd ABI when releasing D-Bus errors after method calls and property reads.

### Native bindings, errors and test support

- Require callable native methods before reporting Linux reaper or Windows job support. Process, job, service-manager and test-support operations report `helper-unavailable` for a missing or non-callable addon method. A throwing native method getter retains its cause. Cold identity calls reuse the method checked while loading the addon.
- Use the package import context for native initialization and capability inspection after a status-only call in another async context.
- Keep failed native bindings out of the cache when inspecting a capability throws.
- Select the same Linux libc target for native builds, installed-package checks and runtime loading when the diagnostic report is inconclusive.
- Validate the native status `probe` option before loading the addon. Reject non-boolean values and preserve the cause of a throwing getter.
- Read the native mode once per status query so its reported source, probe decision and disabled status agree.
- Preserve the original cause as `operation-failed` when an ancestry, page-residency, filesystem launch, Windows process spawn, raw test spawn, job creation or job spawn option throws, before the native operation.
- Preserve unprintable native exceptions as the cause of an `operation-failed` error, including when inspecting the original error throws.
- Report unrecognized native errors as `operation-failed` when their messages lack a code delimiter.
- Reject malformed Unicode paths and arguments and invalid argument counts before launching a Windows test-support child.
- Reject sparse detached-fixture argument lists before spawning and retain each validated argument.

### Packaging and startup diagnostics

- Inspect and publish the same digest-checked copy of each release archive, even if the original changes during registry verification.
- Reject an npm pack report for the wrong version before collecting the archive. Verify every release archive's embedded package name and version before starting platform publication. Reject duplicate or aliased root package manifests during the bounded offline archive check.
- Reject non-regular and oversized local release inputs before reading archive contents or contacting the registry.
- Reject Windows package binaries whose import tables or DLL names have ambiguous address mappings.
- Check complete glibc symbol versions in Linux package verification so an unrecognized ABI requirement cannot pass as an older one.
- Keep process headers out of macOS startup diagnostics when a process name contains the call graph marker. Sample collection skips non-regular output and caps reads at one MiB plus one overflow byte.
- Preserve the observed child exit when a startup sampler rejects with an unreadable error code.
- Keep package checks on the selected npm CLI file when they run in a different working directory. Archive checks find bundled dependencies through linked npm installations and skip directories named `npm-cli.js`.
- Resolve the selected Node installation’s npm symlink in package checks when another npm appears first on PATH.
- Verify a newly published package when its version first appears missing on the final scheduled registry lookup.
- Wait for an already-started package verification when its paired callback throws synchronously, before release tooling returns the error.

### Known issues

We have not verified clean Windows installations without the Visual C++ Redistributable on x64 or ARM64 with Node.js 22 or 24. The Windows CI runners have build tools installed.

## 0.9.0 - 2026-12-01

**Highlights:** Confirm owned child shutdown on Linux 4.4.

- Let dedicated Linux supervisors collect exclusively owned child exits and confirm shutdown on kernels that support full-class reaping, including Linux 4.4.

## 0.8.1 - 2026-11-28

**Highlights:** Complete macOS x64 release-consumer validation.

- Verify the pinned x64 Bun runtime before the timed installed-package checks on macOS. Package APIs and the 30-second behavioral limit are unchanged.

## 0.8.0 - 2026-11-27

**Highlights:** Add Linux process command inspection.

- Add Linux command inspection with exact argument boundaries, explicitly selected environment values, bounded procfs reads, and process-instance-safe observations. Linux process census remains unsupported.

## 0.7.0 - 2026-11-24

**Highlights:** Add opt-in Windows Job breakaway spawning and Linux child-observation capability checks.

- Add opt-in Windows Job breakaway spawning with inherited stdio and JSON IPC. Ordinary children stay contained by default.

- Report unsupported Linux child-observation wait masks with `unsupported-platform` instead of a generic error, document the Linux 4.7 requirement, and expose `childObservationSupported()` for capability checks. Thanks @rainman74.

## 0.6.0 - 2026-11-13

**Highlights:** Add Linux filesystem-restricted launch and restore native compatibility on older Linux hosts, Windows without the VC redistributable, and macOS Terminal.

- Add Linux filesystem-restricted launch: prepare a native helper that enforces caller-supplied paths before target execution, preserving the existing supervisor and explicit inherited descriptors. Requires Landlock ABI 3 or later, fails closed when unavailable, and rejects invalid executable formats without a shell fallback.

- Linux glibc bindings load on glibc 2.28 and newer, matching Node.js's own Linux requirement; 0.4.2 and 0.5.0 required glibc 2.34 and failed to load on hosts such as Ubuntu 20.04 and RHEL 8. Thanks @guhyun9454.

- Fix Windows native loading on systems without the Visual C++ redistributable, while retaining the OS-serviced Universal CRT. Thanks @paulcam206.

- Read macOS protected-process identities from validated kernel records when libproc denies access, allowing ancestry walks through Terminal login processes without treating unknown ancestors as complete. Thanks @Stardust-LV.

- Include code signatures on both macOS native bindings and verify their integrity before packaging.

## 0.5.0 - 2026-11-05

**Highlights:** Add private stdin for Windows Job children and harden release provenance verification and build downloads.

- Add opt-in private stdin for Windows Job children, with explicit nonblocking prefix writes, backpressure and broken-pipe observations, and owned EOF closure; default NUL input and atomic job admission are unchanged.

- Patch denial-of-service issues in the release provenance verifier's dependency chain.

- Harden build and release downloads against compromised CA keys with patched Node, pnpm, Bun, and Alpine system trust stores. Thanks @joshavant.

## 0.4.2 - 2026-10-19

- Darwin census handles concurrent exits: processes already exiting report parentage, process group, owner, and state instead of an incomplete row, and a process reaped while its row is read is omitted instead of returned without `identity`.

## 0.4.1 - 2026-10-17

- Darwin census works in sandboxes that deny `sysctl.proc_translated`, including under Rosetta; native arm64 command inspection no longer requires that query.

## 0.4.0 - 2026-10-17

- Add Darwin process census with independent parentage, process groups, ownership, and kernel state, including zombies and foreign-owner topology when birth identity is denied; Darwin and Windows censuses accept selected `pids`, and Windows rows report known parent PIDs.

## 0.3.0 - 2026-10-13

- Add `windows-token` AppContainer SID inspection, with explicit errors when token state cannot be determined. Thanks @jonathanlindsay for the AppContainer detection idea.

- Add async `getProcSafeNativeStatus()` for runtime health checks with optional probing, path-free load reasons, and actionable guidance.

## 0.2.0 - 2026-10-10

- **Breaking:** `readProcessAncestry` now returns a self-first `{ chain, complete, stoppedBy }` snapshot or `null` for a provably gone start, instead of an array; unreadable parents preserve an incomplete chain, `throughPid` stops inclusively, and starting PIDs ≤1 throw `invalid-argument` with `details.reason: "init-process"` before any native read (`readProcessIdentity(1)` is unchanged).
- Fixed default ancestry walks on macOS: `readProcessAncestry` no longer reads launchd (PID 1), which macOS denies to non-root callers, so walks from ordinary processes stop cleanly instead of throwing `access-denied`.

## 0.1.0 - 2026-10-10

First release.

- `@openclaw/proc-safe/identity`: process identity and ancestry for Darwin, Linux, Windows, and FreeBSD — parent PID, exact birth time, clock-change-safe boot-relative birth on Linux/FreeBSD, and exited-but-retained state. Proven absence returns `null`; anything uncertain, including processes hidden by FreeBSD visibility sysctls or Linux `hidepid`, throws `ProcSafeError`.
- `@openclaw/proc-safe/inspect`: Darwin and Windows command inspection (executable, argv, Windows cwd and raw command line) that only returns the environment keys you name, plus complete Windows process censuses with explicit unknown facts and enforced timeouts. Command inspection refuses to guess under Rosetta.
- `@openclaw/proc-safe/windows-job`: Windows Job Objects on x64 and ARM64 — atomic child admission with handle allowlists, nonblocking owned output, least-privilege pinned processes, process-lifetime retention, and lifetime transfer to a verified owner with rollback.
- `@openclaw/proc-safe/reaper`: Linux subreaper admission, non-consuming child wait observations, and PID-specific reaping that reports `signalNumber` for every signal exit, real-time signals included.
- `@openclaw/proc-safe/systemd`: lazy sd-bus connections with authenticated direct peers, ordered asynchronous calls, native timeouts that include queue time, bounded replies, signature-typed property values, and stable `peer-uid-mismatch` refusals.
- `@openclaw/proc-safe/darwin`: resource-coalition IDs with optional names.
- `@openclaw/proc-safe/diagnostics`: page-cache residency sampling that never faults file data in.
- `@openclaw/proc-safe/test-support`: fixtures for testing supervisors (Linux group-kill seccomp denial, Windows console-free raw spawns).
- Prebuilt N-API bindings for ten targets — macOS arm64/x64, Linux glibc/musl x64/arm64, Windows x64/arm64, FreeBSD 14.4+ x64/arm64 — loaded on first use, never at import time, with `PROC_SAFE_NATIVE=auto|off|require`.
- Releases publish with npm provenance; verification requires the exact protected-tag certificate identity.
