# Identity and visibility

## Ancestry

`readProcessAncestry(pid, { maxDepth?, throughPid? })` returns a frozen
`{ chain, complete, stoppedBy }` snapshot, or `null` if the starting process is
provably gone. `chain` contains the starting identity first. `maxDepth` defaults
to 32. `maxDepth` counts the starting process. `throughPid` stops after including
that PID, including when
it is the starting PID. The stop at `throughPid` takes precedence over the depth
limit. A later reported birth excludes the candidate parent. The walk compares
boot-relative births where available and epoch births otherwise. On Linux, when
both boot-relative births fall in the same tick, the walk rereads the child after
the parent lookup. The child must still have the recorded birth and parent PID,
or the walk stops before that parent with `unreadable-parent`. Equal birth values
alone cannot distinguish two process generations. These separate reads can also
miss changes that restore both observed values.

| `stoppedBy` | `complete` | Meaning |
|---|---|---|
| `root` | `true` | The last observed process has parent PID 0 or 1; neither parent is read. |
| `missing-parent` | `true` | The parent is provably gone. |
| `recycled-parent` | `true` | The recorded parent PID now identifies a process born after its child. |
| `through-pid` | `true` | The requested PID was included. |
| `cycle` | `false` | Following the parent would revisit an observed PID. |
| `max-depth` | `false` | The depth limit prevents another observation. |
| `unreadable-parent` | `false` | The parent identity is unknown, including denied access or visibility policy. |

Invalid arguments and failure to identify the starting PID throw `ProcSafeError`.
If an ancestry option getter throws, the error code is `operation-failed` and
`cause` retains the original exception. Option reads precede the starting PID lookup.
Starting with `pid <= 1` throws `invalid-argument` with
`details: { reason: "init-process" }` before any native read; `readProcessIdentity(1)`
is unchanged. Ancestry never reads PID 0 or 1.
Once the starting identity is known, parent observation failures never throw:
the partial chain remains useful for callers protecting observed ancestors.
`complete` describes why this walk ended, not an atomic census or a claim that
every ancestor is still alive. Applications decide whether partial observations
are sufficient for their operation.

This is a breaking change from 0.1: use `result?.chain` instead of the former
array return, handle `null` for a gone start, and check `complete`/`stoppedBy`
instead of assuming an array reached the root or catching parent read errors.

## Visibility and identity

`null` proves absence only in a permissive process view. A confirmed FreeBSD thread ID also returns `null` for identity and ancestry because thread and process IDs occupy disjoint ranges. After a missing FreeBSD record, the reader checks the three
`security.bsd.see_*` settings and `security.jail.jailed` before and after a signal-zero absence probe. It also checks the FreeBSD base-system MAC policies that can hide a PID (seeotheruids, Biba, LOMAC, MLS and partition). An enabled policy makes missing records ambiguous. Absence assumes third-party kernel extensions preserve these visibility semantics. Linux checks
the `hidepid` options of the `/proc` mount actually used. If that view can hide a
process, a missing-record result throws `ProcSafeError` with `code: "access-denied"`
and `details: { reason: "visibility-policy" }`. Failure to read the policy is
restricted too. The FreeBSD checks sample the current policy. As with the PID lookup, separately sampled settings cannot detect a temporary change reversed between observations.
Linux identity and command reads require a procfs mount in the caller's PID namespace. An inherited view from an ancestor namespace throws `incomplete`, even when the numeric PID exists in both. A successful observation can still describe an exited kernel object;
compare `startTimeSinceBootMicros` when present, otherwise `startTimeMicros`.

A Linux task ID that belongs to a non-leader thread returns `null` from identity, ancestry and command queries. The kernel identifies its thread-group leader separately.

On Linux, a zombie thread-group leader can have surviving threads. `exited` becomes true for a retained zombie once its thread count reaches one.

On Linux, `startTimeMicros` is an estimate in the **current** wall-clock frame,
computed from the process's boot-relative birth and bracketed realtime/boottime
samples at each read. Its uncertainty relative to that frame is less than
`2 * startTimeResolutionMicros + 1` microseconds: less than one tick lost when
procfs records birth, at most one tick for clock sampling, and less than one
microsecond lost in conversion. Unacceptably wide samples or observed clock
discontinuities throw `incomplete`. This bound does not limit wall-clock
corrections since the process was born: historical epoch time cannot be recovered
after those corrections. The estimate can change between reads, while
`startTimeSinceBootMicros` remains stable and tick-quantized. Use the latter for
identity and parentage comparisons across readers in the same PID namespace on the
same boot. With a nonzero time-namespace offset, proc-safe brackets the birth of
a fresh thread to determine whether this kernel shifts procfs birth ticks. It
caches a conclusive kernel convention and returns host-relative ticks. An
ambiguous convention, ambiguous rounding, or an offset for a different time
namespace yields `incomplete`. Process birth observations are never cached.

On macOS, protected processes such as `login` can deny `proc_pidinfo` while
still exposing their exact birth time and parent through `KERN_PROC_PID`.
Identity reads validate that kernel record before returning it. If both native
interfaces deny access, the read still throws `access-denied`; ancestry never
labels an unreadable parent as a complete walk.

On Windows, a process of another account, or an elevated process seen from a
non-elevated one, can refuse the handle an identity read needs. The read then
takes the birth time and parent from the system process list, which reports the
same birth time without opening the process. It verifies the list against the
caller's own birth time first. A refused process that is missing from the list,
or that has no threads because it exited or has not started, still throws
`access-denied`. Commands, census rows and process pins need the handle and stay
denied.
