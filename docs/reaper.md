# Linux child ownership and reaping

```ts
import {
  becomeChildSubreaper, isChildSubreaper, inspectChildWaitState, reapChild,
} from '@openclaw/proc-safe/reaper';

becomeChildSubreaper();
const enabled = isChildSubreaper();
const state = inspectChildWaitState(adoptedPid);
if (state.kind === 'exited') {
  const exit = reapChild(state.pid);
}
```

The application must coordinate all child owners in the process. Enabling subreaping
is a process-wide setting, including when called from a Worker. Enable it before
launching children in a dedicated owner process. It does not retroactively transfer
already-adopted processes. This package reports kernel facts; it does not discover
ownership policy, schedule cleanup, retry waits, or decide which children to signal.
The real ownership proof uses Node and its libuv child registry. Applications that
currently gate their subreaper on Node must retain that gate; Bun ownership semantics
are not established by this API's importability or `isSupported()` result.

`inspectChildWaitState(pid?)` never reaps. It uses `waitid` with `WNOWAIT`, `WNOHANG`,
`WEXITED`, and `__WALL`, including non-SIGCHLD children and children created by another
thread in the process. With a positive PID it observes only that PID; without a PID it
observes all children. Kernels before Linux 4.7 reject `__WALL` in `waitid` options, so
non-consuming observation requires **Linux 4.7 or newer**: on older kernels
`inspectChildWaitState()` raises `unsupported-platform` instead of degrading to direct
children, `reapChild()` reports the same error when the kernel rejects its mask,
`childObservationSupported()` returns `false`, and there is no silent fallback.
The probe also returns `false` when the binding is unavailable or the wait cannot be
performed. Actual operations retain typed errors such as `access-denied` for denied
waits. The probe is an uncached observation: a later seccomp restriction can change it.

Its frozen result is:

- `{ kind: 'none' }`: `ECHILD`. With a PID, it is not our unreaped child; without a
  PID, no children remain. This does not mean that a supplied PID does not exist.
- `{ kind: 'running' }`: waitable children exist but none has an exit status available.
  This includes children that are stopped or otherwise not executing.
- `{ kind: 'exited', pid }`: an exited child whose status is still retained.

Linux can report a traced child's stop even to an exit-only wait. For that PID,
inspection returns `running` and leaves the stop pending. When inspecting all children,
a non-exit notification yields `incomplete` because another child may have exited.
A consuming wait (`reapChild` or `collectOwnedChildExit`) reports `incomplete` if
it consumed a non-exit notification. A debugger that needs the notification must
retain wait ownership of the tracee.

An inspection is an observation, not a retained handle. Keep ownership coordinated:
another thread or library can otherwise reap between inspection and a following
signal or reap. In particular, **never pass a libuv-owned child to `reapChild`**.
The caller must select an owned adopted child and inspect it before reaping.
Use the positive PID form of the reaping operations while another owner still has children.

`reapChild(pid)` uses nonblocking `waitpid` with `__WALL` for exactly one positive PID.
It returns `null` while that child has no exit status, or a frozen
`{ pid, exitCode, signal, signalNumber }`. Normal exits have an `exitCode` and null
signal fields. Signal exits always have a numeric `signalNumber` and null `exitCode`;
`signal` is the Node signal name when one exists, otherwise null. Linux real-time
signals are reaped normally and retain their numeric signal without a Node name.
`ECHILD` throws
`ProcSafeError` with code `operation-failed` and `details: { reason: 'not-a-child' }`.
That includes reaping an already-reaped PID. A missing Node signal name never
prevents a requested exited child from being reaped.

A dedicated supervisor can use `collectOwnedChildExit(pid)` to consume one adopted
child's exit, or `collectOwnedChildExit("all-owned")` to collect any remaining
exit **after all children managed by libuv or another waiter have been joined**.
Both forms use nonblocking `waitpid` with `__WALL`, including on Linux 4.4.
The caller must have exclusive wait ownership of every selected PID.

A collected exit returns `{ kind: "reaped", pid }`. A child without a ready exit
returns `{ kind: "running" }`. Only kernel `ECHILD` returns `{ kind: "none" }`. After a reaped exit, check again. Only `"none"` from
the all-owned selection confirms that no children remain.

All PIDs must be positive platform integers; zero and negative group selectors are
rejected. Linux GNU/musl x64 and arm64 are supported. Imports remain lazy everywhere;
unsupported platforms throw `unsupported-platform`, and missing or disabled native
bindings throw `helper-unavailable`. `isSupported()` tests platform and binding
availability without throwing. System-call failures remain typed errors.
