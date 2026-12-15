use crate::error::{failure, io};
use napi::Result;
use napi_derive::napi;

#[napi(object)]
pub struct ChildWaitState {
    pub kind: String,
    pub pid: Option<u32>,
}

#[napi(object)]
pub struct ChildExit {
    pub pid: u32,
    pub exit_code: Option<i32>,
    pub signal: Option<String>,
    pub signal_number: Option<i32>,
}

enum Observation {
    None,
    Running,
    Exited { pid: i32 },
}

fn validate_pid(pid: i32) -> Result<()> {
    if pid <= 0 {
        return Err(failure("invalid-argument", "pid must be positive"));
    }
    Ok(())
}

const REAPER_KERNEL_REQUIREMENT: &str =
    "child observation requires Linux 4.7 or newer (waitid __WALL)";

fn wait_failure(error: std::io::Error) -> napi::Error {
    if error.raw_os_error() == Some(libc::EINVAL) {
        failure("unsupported-platform", REAPER_KERNEL_REQUIREMENT)
    } else {
        io(error)
    }
}

#[napi]
pub fn child_observation_supported() -> Result<bool> {
    let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
    let result = unsafe {
        libc::waitid(
            libc::P_ALL,
            0,
            &mut info,
            libc::WEXITED | libc::WNOWAIT | libc::WNOHANG | libc::__WALL,
        )
    };
    if result == 0 {
        return Ok(true);
    }
    match std::io::Error::last_os_error().raw_os_error() {
        Some(libc::ECHILD) => Ok(true),
        Some(libc::EINVAL) => Ok(false),
        _ => Err(io(std::io::Error::last_os_error())),
    }
}

fn observe(pid: Option<i32>) -> Result<Observation> {
    if let Some(pid) = pid {
        validate_pid(pid)?;
    }
    let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
    let result = unsafe {
        libc::waitid(
            if pid.is_some() {
                libc::P_PID
            } else {
                libc::P_ALL
            },
            pid.unwrap_or(0) as libc::id_t,
            &mut info,
            libc::WEXITED | libc::WNOWAIT | libc::WNOHANG | libc::__WALL,
        )
    };
    if result != 0 {
        let error = std::io::Error::last_os_error();
        return if error.raw_os_error() == Some(libc::ECHILD) {
            Ok(Observation::None)
        } else {
            Err(wait_failure(error))
        };
    }
    let observed = unsafe { info.si_pid() };
    if observed == 0 {
        return Ok(Observation::Running);
    }
    if observed < 0 || pid.is_some_and(|pid| pid != observed) {
        return Err(failure("layout-mismatch", "unexpected child wait PID"));
    }
    match info.si_code {
        libc::CLD_EXITED | libc::CLD_KILLED | libc::CLD_DUMPED => {}
        libc::CLD_TRAPPED | libc::CLD_STOPPED | libc::CLD_CONTINUED => {
            // A non-exit event for one PID says nothing about other children's exits.
            return if pid.is_some() {
                Ok(Observation::Running)
            } else {
                Err(failure(
                    "incomplete",
                    "child wait returned a non-exit event",
                ))
            };
        }
        _ => return Err(failure("layout-mismatch", "unexpected child wait state")),
    }
    Ok(Observation::Exited { pid: observed })
}

fn signal_name(signal: i32) -> Option<&'static str> {
    match signal {
        libc::SIGHUP => Some("SIGHUP"),
        libc::SIGINT => Some("SIGINT"),
        libc::SIGQUIT => Some("SIGQUIT"),
        libc::SIGILL => Some("SIGILL"),
        libc::SIGTRAP => Some("SIGTRAP"),
        libc::SIGABRT => Some("SIGABRT"),
        libc::SIGBUS => Some("SIGBUS"),
        libc::SIGFPE => Some("SIGFPE"),
        libc::SIGKILL => Some("SIGKILL"),
        libc::SIGUSR1 => Some("SIGUSR1"),
        libc::SIGSEGV => Some("SIGSEGV"),
        libc::SIGUSR2 => Some("SIGUSR2"),
        libc::SIGPIPE => Some("SIGPIPE"),
        libc::SIGALRM => Some("SIGALRM"),
        libc::SIGTERM => Some("SIGTERM"),
        libc::SIGSTKFLT => Some("SIGSTKFLT"),
        libc::SIGCHLD => Some("SIGCHLD"),
        libc::SIGCONT => Some("SIGCONT"),
        libc::SIGSTOP => Some("SIGSTOP"),
        libc::SIGTSTP => Some("SIGTSTP"),
        libc::SIGTTIN => Some("SIGTTIN"),
        libc::SIGTTOU => Some("SIGTTOU"),
        libc::SIGURG => Some("SIGURG"),
        libc::SIGXCPU => Some("SIGXCPU"),
        libc::SIGXFSZ => Some("SIGXFSZ"),
        libc::SIGVTALRM => Some("SIGVTALRM"),
        libc::SIGPROF => Some("SIGPROF"),
        libc::SIGWINCH => Some("SIGWINCH"),
        libc::SIGIO => Some("SIGIO"),
        libc::SIGPWR => Some("SIGPWR"),
        libc::SIGSYS => Some("SIGSYS"),
        _ => None,
    }
}

#[napi]
pub fn become_child_subreaper() -> Result<()> {
    if unsafe { libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) } != 0 {
        return Err(io(std::io::Error::last_os_error()));
    }
    Ok(())
}

#[napi]
pub fn is_child_subreaper() -> Result<bool> {
    let mut value = 0_i32;
    if unsafe { libc::prctl(libc::PR_GET_CHILD_SUBREAPER, &mut value, 0, 0, 0) } != 0 {
        return Err(io(std::io::Error::last_os_error()));
    }
    match value {
        0 => Ok(false),
        1 => Ok(true),
        _ => Err(failure("layout-mismatch", "invalid child subreaper flag")),
    }
}

#[napi]
pub fn inspect_child_wait_state(pid: Option<i32>) -> Result<ChildWaitState> {
    let (kind, pid) = match observe(pid)? {
        Observation::None => ("none", None),
        Observation::Running => ("running", None),
        Observation::Exited { pid, .. } => ("exited", Some(pid as u32)),
    };
    Ok(ChildWaitState {
        kind: kind.into(),
        pid,
    })
}

enum Collected {
    None,
    Running,
    Reaped { pid: i32, status: i32 },
}

fn collect_exit(pid: Option<i32>) -> Result<Collected> {
    if let Some(pid) = pid {
        validate_pid(pid)?;
    }
    let mut status = 0_i32;
    let result =
        unsafe { libc::waitpid(pid.unwrap_or(-1), &mut status, libc::WNOHANG | libc::__WALL) };
    if result == 0 {
        return Ok(Collected::Running);
    }
    if result < 0 {
        let error = std::io::Error::last_os_error();
        return match error.raw_os_error() {
            Some(libc::ECHILD) => Ok(Collected::None),
            Some(libc::EINVAL) => Err(failure(
                "unsupported-platform",
                "full-class child reaping requires waitpid __WALL",
            )),
            _ => Err(io(error)),
        };
    }
    if pid.is_some_and(|pid| pid != result) {
        return Err(failure("layout-mismatch", "unexpected reaped PID"));
    }
    if libc::WIFSTOPPED(status) || libc::WIFCONTINUED(status) {
        return Err(failure(
            "incomplete",
            "child wait consumed a non-exit event",
        ));
    }
    if !libc::WIFEXITED(status) && !libc::WIFSIGNALED(status) {
        return Err(failure("layout-mismatch", "unexpected child wait status"));
    }
    Ok(Collected::Reaped {
        pid: result,
        status,
    })
}

#[napi]
pub fn collect_owned_child_exit(pid: Option<i32>) -> Result<ChildWaitState> {
    let (kind, pid) = match collect_exit(pid)? {
        Collected::None => ("none", None),
        Collected::Running => ("running", None),
        Collected::Reaped { pid, .. } => ("reaped", Some(pid as u32)),
    };
    Ok(ChildWaitState {
        kind: kind.into(),
        pid,
    })
}

#[napi]
pub fn reap_child(pid: i32) -> Result<Option<ChildExit>> {
    let status = match collect_exit(Some(pid))? {
        Collected::None => return Err(failure("operation-failed", "not-a-child")),
        Collected::Running => return Ok(None),
        Collected::Reaped { status, .. } => status,
    };
    let (exit_code, signal, signal_number) = if libc::WIFEXITED(status) {
        (Some(libc::WEXITSTATUS(status)), None, None)
    } else {
        let number = libc::WTERMSIG(status);
        (None, signal_name(number).map(str::to_owned), Some(number))
    };
    Ok(Some(ChildExit {
        pid: pid as u32,
        exit_code,
        signal,
        signal_number,
    }))
}
