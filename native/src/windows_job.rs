use crate::{
    error::failure,
    identity::{
        ProcessIdentity,
        windows::{read_handle, read_handle_with},
    },
    windows::win_error,
};
use napi::{Result, bindgen_prelude::Buffer};
use napi_derive::napi;
use std::{
    cell::RefCell,
    ffi::c_void,
    mem::{size_of, zeroed},
    os::windows::io::{AsRawHandle, OwnedHandle},
    ptr::{null, null_mut},
    rc::{Rc, Weak},
};
use windows_sys::Win32::{
    Foundation::*,
    Security::SECURITY_ATTRIBUTES,
    Storage::FileSystem::{
        CreateFileW, FILE_ATTRIBUTE_NORMAL, FILE_FLAG_FIRST_PIPE_INSTANCE, FILE_GENERIC_READ,
        FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING, PIPE_ACCESS_OUTBOUND, ReadFile,
        WriteFile,
    },
    System::{
        JobObjects::*,
        Pipes::{
            ConnectNamedPipe, CreateNamedPipeW, CreatePipe, GetNamedPipeClientProcessId,
            PIPE_NOWAIT, PIPE_READMODE_BYTE, PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE,
            PeekNamedPipe,
        },
        Threading::*,
    },
};

#[cfg(feature = "fault-injection")]
thread_local! {
    static FAIL_ASSIGNMENT: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    static INPUT_INTERCEPT: std::cell::RefCell<Option<(String, String)>> = const { std::cell::RefCell::new(None) };
}

/// Only the separate fault-proof addon exports this thread-local, one-shot fault.
#[cfg(feature = "fault-injection")]
#[napi]
pub fn fail_next_windows_job_assignment() {
    FAIL_ASSIGNMENT.set(true);
}

/// Configure a one-shot competing client in the separate fault-proof addon only.
#[cfg(feature = "fault-injection")]
#[napi]
pub fn intercept_next_windows_job_input(executable: String, result: String) -> Result<()> {
    INPUT_INTERCEPT.with(|pending| {
        let mut pending = pending.borrow_mut();
        if pending.is_some() {
            return Err(failure(
                "invalid-argument",
                "input interceptor already configured",
            ));
        }
        *pending = Some((executable, result));
        Ok(())
    })
}

#[cfg(feature = "fault-injection")]
fn test_input_interceptor(name: &str) -> Result<Option<std::process::Child>> {
    use std::io::BufRead;
    use std::process::{Command, Stdio};
    let Some((executable, result)) = INPUT_INTERCEPT.take() else {
        return Ok(None);
    };
    let mut command = Command::new(executable);
    command.args(["competing-stdin", name, &result]).env_clear();
    if let Some(system_root) = std::env::var_os("SystemRoot") {
        command.env("SystemRoot", system_root);
    }
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| failure("operation-failed", "cannot start test input competitor"))?;
    let mut line = String::new();
    let read = child
        .stdout
        .take()
        .map(|output| std::io::BufReader::new(output).read_line(&mut line));
    if !matches!(read, Some(Ok(_))) || line.trim_end() != "connected" {
        let _ = child.kill();
        let _ = child.wait();
        let code = line
            .trim_end()
            .strip_prefix("connection-failed ")
            .and_then(|value| value.parse::<u32>().ok());
        return Err(failure(
            "operation-failed",
            match code {
                Some(code) => format!("test input competitor connection failed (Win32 {code})"),
                None => "test input competitor did not report a connection".into(),
            },
        ));
    }
    Ok(Some(child))
}

fn wide(value: &str) -> Result<Vec<u16>> {
    if value.is_empty() || value.contains('\0') {
        return Err(failure("invalid-argument", "empty string or embedded NUL"));
    }
    Ok(value.encode_utf16().chain(Some(0)).collect())
}

struct Handle(Option<HANDLE>);
impl Handle {
    fn new(raw: HANDLE, operation: &str) -> Result<Self> {
        Self::from_output(raw).ok_or_else(|| win_error(operation))
    }
    fn from_output(raw: HANDLE) -> Option<Self> {
        if raw.is_null() || raw == INVALID_HANDLE_VALUE {
            None
        } else {
            Some(Self(Some(raw)))
        }
    }
    fn from_distinct_outputs(first: HANDLE, second: HANDLE) -> (Option<Self>, Option<Self>) {
        let other = if first == second {
            None
        } else {
            Self::from_output(second)
        };
        (Self::from_output(first), other)
    }
    fn get(&self) -> Result<HANDLE> {
        self.0
            .ok_or_else(|| failure("invalid-argument", "resource is closed"))
    }
    fn close(&mut self) -> Result<()> {
        if let Some(raw) = self.0.take()
            && unsafe { CloseHandle(raw) } == 0
        {
            return Err(win_error("CloseHandle"));
        }
        Ok(())
    }
}
impl Drop for Handle {
    fn drop(&mut self) {
        let _ = self.close();
    }
}

fn process_exited(handle: HANDLE) -> Result<bool> {
    match unsafe { WaitForSingleObject(handle, 0) } {
        WAIT_TIMEOUT => Ok(false),
        WAIT_OBJECT_0 => Ok(true),
        _ => Err(win_error("WaitForSingleObject")),
    }
}

fn failed_lifetime_rollback(poll_owner: impl FnOnce() -> u32) -> Result<()> {
    // Capture DuplicateHandle's thread-local error before checking whether the owner exited.
    let mut error = win_error("DuplicateHandle(close remote job after failed admission)");
    match poll_owner() {
        WAIT_OBJECT_0 => Ok(()),
        WAIT_FAILED => {
            let wait_code = unsafe { GetLastError() };
            error.reason.push_str(&format!(
                "; WaitForSingleObject(owner) failed (Win32 {wait_code})"
            ));
            Err(error)
        }
        _ => Err(error),
    }
}

fn live(handle: HANDLE) -> Result<()> {
    if process_exited(handle)? {
        return Err(failure("operation-failed", "pinned process has exited"));
    }
    Ok(())
}

#[napi]
pub struct NativePinnedProcess {
    handle: Handle,
    pid: u32,
    image: String,
    access: PinAccess,
}

#[derive(Clone, Copy, PartialEq)]
enum PinAccess {
    Observe,
    LifetimeOwner,
    JobMember,
}

impl PinAccess {
    fn parse(value: &str) -> Result<Self> {
        match value {
            "observe" => Ok(Self::Observe),
            "lifetime-owner" => Ok(Self::LifetimeOwner),
            "job-member" => Ok(Self::JobMember),
            _ => Err(failure("invalid-argument", "invalid pinned process access")),
        }
    }
    fn name(self) -> &'static str {
        match self {
            Self::Observe => "observe",
            Self::LifetimeOwner => "lifetime-owner",
            Self::JobMember => "job-member",
        }
    }
    fn identity(self, pid: u32, handle: HANDLE) -> Result<ProcessIdentity> {
        match self {
            Self::LifetimeOwner => read_handle_with(pid, handle, process_exited),
            Self::Observe | Self::JobMember => read_handle(pid, handle),
        }
    }
    fn mask(self) -> u32 {
        PROCESS_QUERY_LIMITED_INFORMATION
            | match self {
                Self::Observe => 0,
                Self::LifetimeOwner => PROCESS_DUP_HANDLE | PROCESS_SYNCHRONIZE,
                Self::JobMember => PROCESS_SET_QUOTA | PROCESS_TERMINATE,
            }
    }
    fn require(self, required: Self) -> Result<()> {
        if self != required {
            return Err(failure(
                "invalid-argument",
                format!(
                    "insufficient-pin-access[{},{}]",
                    required.name(),
                    self.name()
                ),
            ));
        }
        Ok(())
    }
}

/// Test-only observation of the kernel's granted mask, not the requested mask.
#[cfg(feature = "fault-injection")]
#[napi]
pub fn inspect_windows_pin_access(process: &NativePinnedProcess) -> Result<u32> {
    #[repr(C)]
    struct ObjectBasicInformation {
        attributes: u32,
        granted_access: u32,
        handle_count: u32,
        pointer_count: u32,
        reserved: [u32; 10],
    }
    #[link(name = "ntdll")]
    unsafe extern "system" {
        fn NtQueryObject(
            handle: HANDLE,
            class: u32,
            information: *mut c_void,
            length: u32,
            returned: *mut u32,
        ) -> i32;
    }
    let mut info: ObjectBasicInformation = unsafe { zeroed() };
    let mut returned = 0;
    let status = unsafe {
        NtQueryObject(
            process.handle.get()?,
            0, // ObjectBasicInformation
            (&mut info as *mut ObjectBasicInformation).cast(),
            size_of::<ObjectBasicInformation>() as u32,
            &mut returned,
        )
    };
    if status < 0 || returned as usize != size_of::<ObjectBasicInformation>() {
        return Err(failure(
            "operation-failed",
            "cannot inspect granted pin access",
        ));
    }
    Ok(info.granted_access)
}

#[cfg(feature = "fault-injection")]
#[napi(object, object_from_js = false)]
pub struct TestPinnedProcessOpen {
    pub process: NativePinnedProcess,
    pub granted_access: u32,
}

/// Disable the debug bypass on this thread only, then use the production open path.
#[cfg(feature = "fault-injection")]
#[napi]
pub fn open_windows_pin_without_debug(
    pid: u32,
    access: String,
) -> Result<Option<TestPinnedProcessOpen>> {
    use windows_sys::Win32::Security::*;
    // Windows SDK PRIVILEGE_SET_ALL_NECESSARY (SystemServices in windows-sys).
    const PRIVILEGE_SET_ALL_NECESSARY: u32 = 1;

    struct RevertGuard(bool);
    impl RevertGuard {
        fn revert(&mut self) -> Result<()> {
            if unsafe { RevertToSelf() } == 0 {
                return Err(win_error("RevertToSelf"));
            }
            self.0 = false;
            Ok(())
        }
    }
    impl Drop for RevertGuard {
        fn drop(&mut self) {
            // Never return to JavaScript under a leftover impersonation token.
            if self.0 && unsafe { RevertToSelf() } == 0 {
                std::process::abort();
            }
        }
    }

    let mut existing = null_mut();
    if unsafe { OpenThreadToken(GetCurrentThread(), TOKEN_QUERY, 1, &mut existing) } != 0 {
        Handle::new(existing, "OpenThreadToken(existing)")?.close()?;
        return Err(failure(
            "invalid-argument",
            "test opener requires an unimpersonated thread",
        ));
    }
    if unsafe { GetLastError() } != ERROR_NO_TOKEN {
        return Err(win_error("OpenThreadToken(existing)"));
    }
    if unsafe { ImpersonateSelf(SecurityImpersonation) } == 0 {
        return Err(win_error("ImpersonateSelf"));
    }
    let mut guard = RevertGuard(true);
    let result = (|| {
        let mut raw = null_mut();
        if unsafe {
            OpenThreadToken(
                GetCurrentThread(),
                TOKEN_ADJUST_PRIVILEGES | TOKEN_QUERY,
                1,
                &mut raw,
            )
        } == 0
        {
            return Err(win_error("OpenThreadToken"));
        }
        let token = Handle::new(raw, "OpenThreadToken")?;
        let mut luid = unsafe { zeroed() };
        if unsafe { LookupPrivilegeValueW(null(), SE_DEBUG_NAME, &mut luid) } == 0 {
            return Err(win_error("LookupPrivilegeValueW"));
        }
        let state = TOKEN_PRIVILEGES {
            PrivilegeCount: 1,
            Privileges: [LUID_AND_ATTRIBUTES {
                Luid: luid,
                Attributes: 0,
            }],
        };
        unsafe { SetLastError(ERROR_SUCCESS) };
        if unsafe { AdjustTokenPrivileges(token.get()?, 0, &state, 0, null_mut(), null_mut()) } == 0
        {
            return Err(win_error("AdjustTokenPrivileges"));
        }
        let error = unsafe { GetLastError() };
        if error != ERROR_SUCCESS && error != ERROR_NOT_ALL_ASSIGNED {
            return Err(win_error("AdjustTokenPrivileges"));
        }
        let mut required = PRIVILEGE_SET {
            PrivilegeCount: 1,
            Control: PRIVILEGE_SET_ALL_NECESSARY,
            Privilege: [LUID_AND_ATTRIBUTES {
                Luid: luid,
                Attributes: SE_PRIVILEGE_ENABLED,
            }],
        };
        let mut enabled = 0;
        if unsafe { PrivilegeCheck(token.get()?, &mut required, &mut enabled) } == 0 {
            return Err(win_error("PrivilegeCheck"));
        }
        if enabled != 0 {
            return Err(failure(
                "operation-failed",
                "debug privilege remains enabled",
            ));
        }
        open_pinned_process(pid, None, None, access)?
            .map(|process| {
                let granted_access = inspect_windows_pin_access(&process)?;
                Ok(TestPinnedProcessOpen {
                    process,
                    granted_access,
                })
            })
            .transpose()
    })();
    guard.revert()?;
    result
}

#[napi]
pub fn open_pinned_process(
    pid: u32,
    image_path: Option<String>,
    start_time_micros: Option<f64>,
    access: String,
) -> Result<Option<NativePinnedProcess>> {
    if pid == 0 {
        return Err(failure("invalid-argument", "invalid PID"));
    }
    let access = PinAccess::parse(&access)?;
    // Acquire only the intended authority once; later operations never reopen this PID.
    let raw = unsafe { OpenProcess(access.mask(), 0, pid) };
    if raw.is_null() && unsafe { GetLastError() } == ERROR_INVALID_PARAMETER {
        return Ok(None);
    }
    let handle = Handle::new(raw, "OpenProcess")?;
    let identity = access.identity(pid, handle.get()?)?;
    let mut image = vec![0u16; 32768];
    let mut length = image.len() as u32;
    if unsafe { QueryFullProcessImageNameW(handle.get()?, 0, image.as_mut_ptr(), &mut length) } == 0
    {
        return Err(win_error("QueryFullProcessImageNameW"));
    }
    if length == 0 || length as usize >= image.len() {
        return Err(failure("layout-mismatch", "invalid process image length"));
    }
    let image = String::from_utf16(&image[..length as usize])
        .map_err(|_| failure("layout-mismatch", "invalid UTF-16 process image"))?;
    if image_path.is_some_and(|expected| expected != image)
        || start_time_micros.is_some_and(|expected| expected != identity.start_time_micros)
    {
        return Err(failure(
            "operation-failed",
            "pinned process identity does not match expectations",
        ));
    }
    Ok(Some(NativePinnedProcess {
        handle,
        pid,
        image,
        access,
    }))
}

#[napi]
impl NativePinnedProcess {
    #[napi(getter)]
    pub fn access(&self) -> Result<String> {
        self.handle.get()?;
        Ok(self.access.name().into())
    }
    #[napi(getter)]
    pub fn identity(&self) -> Result<ProcessIdentity> {
        self.access.identity(self.pid, self.handle.get()?)
    }
    #[napi(getter)]
    pub fn image_path(&self) -> Result<String> {
        self.handle.get()?;
        Ok(self.image.clone())
    }
    #[napi]
    pub fn close(&mut self) -> Result<()> {
        self.handle.close()
    }
    #[napi]
    pub fn bind_lifetime(&self, allow_breakaway: Option<bool>) -> Result<()> {
        self.access.require(PinAccess::LifetimeOwner)?;
        let owner = self.handle.get()?;
        live(owner)?;
        let job = create_job(None, true, allow_breakaway.unwrap_or(false))?;
        let local = job.raw()?;
        let mut remote = null_mut();
        if unsafe {
            DuplicateHandle(
                GetCurrentProcess(),
                local,
                owner,
                &mut remote,
                0,
                0,
                DUPLICATE_SAME_ACCESS,
            )
        } == 0
        {
            return Err(win_error("DuplicateHandle(job to owner)"));
        }
        let assigned = (|| {
            // The duplicate is non-inheritable. Only the pinned owner can keep this job alive.
            live(owner)?;
            #[cfg(feature = "fault-injection")]
            if FAIL_ASSIGNMENT.replace(false) {
                return Err(failure(
                    "operation-failed",
                    "injected job assignment failure",
                ));
            }
            if unsafe { AssignProcessToJobObject(local, GetCurrentProcess()) } == 0 {
                return Err(win_error("AssignProcessToJobObject(lifetime)"));
            }
            Ok(())
        })();
        if let Err(error) = assigned {
            let mut rollback = null_mut();
            if unsafe {
                DuplicateHandle(
                    owner,
                    remote,
                    GetCurrentProcess(),
                    &mut rollback,
                    0,
                    0,
                    DUPLICATE_CLOSE_SOURCE | DUPLICATE_SAME_ACCESS,
                )
            } != 0
            {
                Handle::new(rollback, "DuplicateHandle(rollback)")?.close()?;
            } else {
                failed_lifetime_rollback(|| unsafe { WaitForSingleObject(owner, 0) })?;
            }
            return Err(error);
        }
        // Owner death now closes its copy; releasing ours immediately enforces kill-on-close.
        let mut job = job;
        job.close()
    }
}

#[napi]
pub struct NativeJob {
    handle: Rc<RefCell<Handle>>,
}

impl NativeJob {
    fn raw(&self) -> Result<HANDLE> {
        self.handle.borrow().get()
    }
}

fn create_job(name: Option<String>, kill: bool, allow_breakaway: bool) -> Result<NativeJob> {
    let name = name.as_deref().map(wide).transpose()?;
    let raw = unsafe { CreateJobObjectW(null(), name.as_ref().map_or(null(), |s| s.as_ptr())) };
    let handle = Handle::new(raw, "CreateJobObjectW")?;
    // Never modify a pre-existing named job whose limits belong to another owner.
    if unsafe { GetLastError() } == ERROR_ALREADY_EXISTS {
        return Err(failure("operation-failed", "named job already exists"));
    }
    let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { zeroed() };
    if kill {
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    }
    if allow_breakaway {
        limits.BasicLimitInformation.LimitFlags |= JOB_OBJECT_LIMIT_BREAKAWAY_OK;
    }
    if unsafe {
        SetInformationJobObject(
            handle.get()?,
            JobObjectExtendedLimitInformation,
            (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        )
    } == 0
    {
        return Err(win_error("SetInformationJobObject"));
    }
    Ok(NativeJob {
        handle: Rc::new(RefCell::new(handle)),
    })
}

#[napi]
pub fn create_windows_job(
    name: Option<String>,
    kill_on_job_close: bool,
    allow_breakaway: Option<bool>,
) -> Result<NativeJob> {
    create_job(name, kill_on_job_close, allow_breakaway.unwrap_or(false))
}

#[napi]
pub fn open_windows_job(name: String) -> Result<Option<NativeJob>> {
    let name = wide(&name)?;
    let raw = unsafe {
        OpenJobObjectW(
            0x0001 | 0x0004 | 0x0008, // assign, query, terminate access
            0,
            name.as_ptr(),
        )
    };
    if raw.is_null() && unsafe { GetLastError() } == ERROR_FILE_NOT_FOUND {
        return Ok(None);
    }
    Ok(Some(NativeJob {
        handle: Rc::new(RefCell::new(Handle::new(raw, "OpenJobObjectW")?)),
    }))
}

#[napi(object)]
pub struct JobAccounting {
    pub active_processes: u32,
    pub total_processes: u32,
    pub terminated_processes: u32,
}

fn job_accounting(handle: HANDLE) -> Result<JobAccounting> {
    let mut info: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = unsafe { zeroed() };
    let mut bytes = 0;
    if unsafe {
        QueryInformationJobObject(
            handle,
            JobObjectBasicAccountingInformation,
            (&mut info as *mut JOBOBJECT_BASIC_ACCOUNTING_INFORMATION).cast(),
            size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
            &mut bytes,
        )
    } == 0
    {
        return Err(win_error("QueryInformationJobObject(accounting)"));
    }
    if bytes as usize != size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() {
        return Err(failure("layout-mismatch", "invalid job accounting size"));
    }
    Ok(JobAccounting {
        active_processes: info.ActiveProcesses,
        total_processes: info.TotalProcesses,
        terminated_processes: info.TotalTerminatedProcesses,
    })
}

#[napi]
pub struct NativeJobMemberSnapshot {
    // Observing members must not keep a kill-on-close Job alive.
    job: Weak<RefCell<Handle>>,
    members: Option<Vec<OwnedHandle>>,
    total: u32,
}

#[napi]
impl NativeJobMemberSnapshot {
    #[napi]
    pub fn settled(&self) -> Result<bool> {
        let members = self
            .members
            .as_ref()
            .ok_or_else(|| failure("invalid-argument", "snapshot is closed"))?;
        let owner = self
            .job
            .upgrade()
            .ok_or_else(|| failure("invalid-argument", "snapshot Job is closed"))?;
        let mut exited = true;
        for member in members {
            if !process_exited(member.as_raw_handle())? {
                exited = false;
                break;
            }
        }
        // Read accounting last to include admissions made during the handle checks.
        let current = job_accounting(owner.borrow().get()?)?;
        if current.total_processes != self.total {
            return Err(failure(
                "incomplete",
                "Job admissions changed after the member snapshot",
            ));
        }
        Ok(exited && current.active_processes == 0)
    }

    #[napi]
    pub fn close(&mut self) {
        self.members.take();
    }
}

#[napi]
impl NativeJob {
    #[napi]
    pub fn assign_current(&self) -> Result<()> {
        if unsafe { AssignProcessToJobObject(self.raw()?, GetCurrentProcess()) } == 0 {
            return Err(win_error("AssignProcessToJobObject"));
        }
        Ok(())
    }
    #[napi]
    pub fn assign(&self, process: &NativePinnedProcess) -> Result<()> {
        process.access.require(PinAccess::JobMember)?;
        let handle = process.handle.get()?;
        // Job-member pins intentionally lack SYNCHRONIZE; query exit through the same handle.
        if read_handle(process.pid, handle)?.exited {
            return Err(failure("operation-failed", "pinned process has exited"));
        }
        if unsafe { AssignProcessToJobObject(self.raw()?, handle) } == 0 {
            return Err(win_error("AssignProcessToJobObject"));
        }
        Ok(())
    }
    #[napi]
    pub fn close(&mut self) -> Result<()> {
        self.handle.borrow_mut().close()
    }
    #[napi]
    pub fn retain(&mut self) -> Result<()> {
        self.assign_current()?;
        // Deliberately relinquish Rust/JS ownership. The OS closes this at process exit,
        // including after Worker teardown or a crash; no JS finalizer may kill the caller.
        self.handle.borrow_mut().0.take();
        Ok(())
    }
    #[napi]
    pub fn accounting(&self) -> Result<JobAccounting> {
        job_accounting(self.raw()?)
    }
    #[napi]
    pub fn snapshot_members(&self) -> Result<NativeJobMemberSnapshot> {
        // Resources absent from this census cannot be pinned retroactively after termination.
        let job = self.raw()?;
        let before = job_accounting(job)?;
        let pids = self.process_ids()?;
        if pids.len() != before.active_processes as usize {
            return Err(failure(
                "incomplete",
                "Job membership changed before pinning",
            ));
        }
        let mut members = Vec::with_capacity(pids.len());
        for pid in pids {
            let member = crate::windows::open_process(
                pid,
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
            )?
            .ok_or_else(|| failure("incomplete", "Job member exited before pinning"))?;
            let mut inside = 0;
            if unsafe { IsProcessInJob(member.as_raw_handle(), job, &mut inside) } == 0 {
                return Err(win_error("IsProcessInJob(snapshot member)"));
            }
            if inside == 0 {
                return Err(failure(
                    "incomplete",
                    "pinned process is not a member of this Job",
                ));
            }
            members.push(member);
        }
        let after = job_accounting(job)?;
        if before.total_processes != after.total_processes
            || before.active_processes != after.active_processes
        {
            return Err(failure(
                "incomplete",
                "Job membership changed during pinning",
            ));
        }
        Ok(NativeJobMemberSnapshot {
            job: Rc::downgrade(&self.handle),
            members: Some(members),
            total: after.total_processes,
        })
    }
    #[napi]
    pub fn process_ids(&self) -> Result<Vec<u32>> {
        // Match the consumer's bounded, single complete observation; never return a prefix.
        const CAPACITY: usize = 4096;
        let mut storage = vec![0usize; CAPACITY + 1];
        let bytes = storage.len() * size_of::<usize>();
        let mut returned = 0;
        if unsafe {
            QueryInformationJobObject(
                self.raw()?,
                JobObjectBasicProcessIdList,
                storage.as_mut_ptr().cast(),
                bytes as u32,
                &mut returned,
            )
        } == 0
        {
            return Err(if unsafe { GetLastError() } == ERROR_MORE_DATA {
                failure(
                    "incomplete",
                    "job process list exceeds observation capacity",
                )
            } else {
                win_error("QueryInformationJobObject(process IDs)")
            });
        }
        let header = storage.as_ptr().cast::<u32>();
        let assigned = unsafe { *header } as usize;
        let listed = unsafe { *header.add(1) } as usize;
        if assigned != listed
            || listed > CAPACITY
            || returned as usize > bytes
            || (returned as usize) < 8 + listed * size_of::<usize>()
        {
            return Err(failure("incomplete", "job process list is incomplete"));
        }
        let mut result = Vec::with_capacity(listed);
        for &pid in &storage[1..1 + listed] {
            if pid == 0 || pid > u32::MAX as usize || result.contains(&(pid as u32)) {
                return Err(failure("layout-mismatch", "invalid job process ID"));
            }
            result.push(pid as u32);
        }
        Ok(result)
    }
    #[napi]
    pub fn terminate(&self, exit_code: u32) -> Result<()> {
        if unsafe { TerminateJobObject(self.raw()?, exit_code) } == 0 {
            return Err(win_error("TerminateJobObject"));
        }
        Ok(())
    }
    #[napi]
    pub fn spawn(
        &self,
        executable: String,
        command_line: String,
        cwd: Option<String>,
        environment: Option<Vec<String>>,
        pipe_stdin: bool,
    ) -> Result<NativeJobChild> {
        let executable = wide(&executable)?;
        let mut command = wide(&command_line)?;
        if command.len() > 32767 {
            return Err(failure(
                "invalid-argument",
                "command line exceeds Windows limit",
            ));
        }
        let cwd = cwd.as_deref().map(wide).transpose()?;
        let environment = environment
            .map(|entries| -> Result<Vec<u16>> {
                let mut block = Vec::new();
                for entry in entries {
                    block.extend(wide(&entry)?);
                }
                block.push(0);
                if block.len() == 1 {
                    block.push(0);
                }
                Ok(block)
            })
            .transpose()?;
        let sa = SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: null_mut(),
            bInheritHandle: 1,
        };
        let (stdout, stdout_write) = output_pipe()?;
        let (stderr, stderr_write) = output_pipe()?;
        let (stdin, stdin_write) = if pipe_stdin {
            let (reader, writer) = input_pipe(&sa)?;
            (reader, Some(writer))
        } else {
            let nul = wide("NUL")?;
            let reader = Handle::new(
                unsafe {
                    CreateFileW(
                        nul.as_ptr(),
                        FILE_GENERIC_READ,
                        FILE_SHARE_READ | FILE_SHARE_WRITE,
                        &sa,
                        OPEN_EXISTING,
                        FILE_ATTRIBUTE_NORMAL,
                        null_mut(),
                    )
                },
                "CreateFileW(NUL)",
            )?;
            (reader, None)
        };
        let mut size = 0;
        unsafe {
            InitializeProcThreadAttributeList(null_mut(), 2, 0, &mut size);
        }
        if size == 0 {
            return Err(win_error("InitializeProcThreadAttributeList(size)"));
        }
        let mut attributes = vec![0usize; size.div_ceil(size_of::<usize>())];
        let ptr = attributes.as_mut_ptr().cast::<c_void>();
        if unsafe { InitializeProcThreadAttributeList(ptr, 2, 0, &mut size) } == 0 {
            return Err(win_error("InitializeProcThreadAttributeList"));
        }
        struct Attributes(*mut c_void);
        impl Drop for Attributes {
            fn drop(&mut self) {
                unsafe {
                    DeleteProcThreadAttributeList(self.0);
                }
            }
        }
        let attributes_guard = Attributes(ptr);
        let inherited = [stdin.get()?, stdout_write.get()?, stderr_write.get()?];
        let jobs = [self.raw()?];
        for (attribute, values) in [
            (PROC_THREAD_ATTRIBUTE_HANDLE_LIST, inherited.as_slice()),
            (PROC_THREAD_ATTRIBUTE_JOB_LIST, jobs.as_slice()),
        ] {
            if unsafe {
                UpdateProcThreadAttribute(
                    ptr,
                    0,
                    attribute as usize,
                    values.as_ptr().cast(),
                    std::mem::size_of_val(values),
                    null_mut(),
                    null(),
                )
            } == 0
            {
                return Err(win_error("UpdateProcThreadAttribute"));
            }
        }
        let mut startup: STARTUPINFOEXW = unsafe { zeroed() };
        startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
        startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        startup.StartupInfo.hStdInput = stdin.get()?;
        startup.StartupInfo.hStdOutput = stdout_write.get()?;
        startup.StartupInfo.hStdError = stderr_write.get()?;
        startup.lpAttributeList = ptr;
        let mut info: PROCESS_INFORMATION = unsafe { zeroed() };
        let created = unsafe {
            CreateProcessW(
                executable.as_ptr(),
                command.as_mut_ptr(),
                null(),
                null(),
                1,
                CREATE_NEW_PROCESS_GROUP
                    | CREATE_UNICODE_ENVIRONMENT
                    | EXTENDED_STARTUPINFO_PRESENT
                    | CREATE_NO_WINDOW,
                environment.as_ref().map_or(null(), |e| e.as_ptr().cast()),
                cwd.as_ref().map_or(null(), |c| c.as_ptr()),
                &startup.StartupInfo,
                &mut info,
            )
        };
        // Read the error before destructors can replace the thread's last-error value.
        if created == 0 {
            return Err(win_error("CreateProcessW(JOB_LIST)"));
        }
        let process = take_created_process(&info)?;
        drop(attributes_guard);
        Ok(NativeJobChild {
            process,
            pid: info.dwProcessId,
            stdin: stdin_write,
            stdout: Pipe {
                handle: stdout,
                ended: false,
            },
            stderr: Pipe {
                handle: stderr,
                ended: false,
            },
        })
    }
}

fn take_created_process(info: &PROCESS_INFORMATION) -> Result<Handle> {
    // Adopt both distinct outputs before any early return can relinquish the record.
    let (process, thread) = Handle::from_distinct_outputs(info.hProcess, info.hThread);
    let process =
        process.ok_or_else(|| failure("layout-mismatch", "missing created process handle"))?;
    let finish = match thread {
        Some(mut thread) => thread.close(),
        None => Err(failure(
            "layout-mismatch",
            "missing or aliased created thread handle",
        )),
    };
    let finish = finish.and_then(|()| {
        if info.dwProcessId == 0 {
            Err(failure("layout-mismatch", "missing created process PID"))
        } else {
            Ok(())
        }
    });
    if let Err(error) = finish {
        unsafe {
            TerminateProcess(process.get()?, 1);
        }
        return Err(error);
    }
    Ok(process)
}

fn private_pipe() -> Result<(Handle, Handle)> {
    let mut read = null_mut();
    let mut write = null_mut();
    if unsafe { CreatePipe(&mut read, &mut write, null(), 0) } == 0 {
        return Err(win_error("CreatePipe"));
    }
    take_pipe_handles(read, write)
}

fn take_pipe_handles(read: HANDLE, write: HANDLE) -> Result<(Handle, Handle)> {
    match Handle::from_distinct_outputs(read, write) {
        (Some(read), Some(write)) => Ok((read, write)),
        _ => Err(failure("layout-mismatch", "invalid CreatePipe handle pair")),
    }
}

fn output_pipe() -> Result<(Handle, Handle)> {
    // A concurrent launch with general inheritance must never receive the parent's reader.
    let (read, write) = private_pipe()?;
    if unsafe { SetHandleInformation(write.get()?, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT) } == 0
    {
        return Err(win_error("SetHandleInformation"));
    }
    Ok((read, write))
}

const INPUT_PIPE_WRITE_LIMIT: u32 = 65536;

// The anonymous output pipes are not a supported nonblocking-write transport.
// Use an outbound byte-mode named pipe whose server writer is explicitly NOWAIT.
fn input_pipe(sa: &SECURITY_ATTRIBUTES) -> Result<(Handle, InputPipe)> {
    // System-preferred cryptographic RNG; available before the JOB_LIST platform floor.
    #[link(name = "bcrypt")]
    unsafe extern "system" {
        fn BCryptGenRandom(algorithm: HANDLE, buffer: *mut u8, length: u32, flags: u32) -> i32;
    }
    const BCRYPT_USE_SYSTEM_PREFERRED_RNG: u32 = 2;
    let mut random = [0u8; 16];
    if unsafe {
        BCryptGenRandom(
            null_mut(),
            random.as_mut_ptr(),
            random.len() as u32,
            BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        )
    } < 0
    {
        return Err(failure(
            "operation-failed",
            "cannot generate private input pipe name",
        ));
    }
    let nonce = u128::from_le_bytes(random);
    let pipe_name = format!(r"\\.\pipe\proc-safe-input-{nonce:032x}");
    let name = wide(&pipe_name)?;
    // No SECURITY_ATTRIBUTES: the parent writer is never inheritable.
    let writer = Handle::new(
        unsafe {
            CreateNamedPipeW(
                name.as_ptr(),
                PIPE_ACCESS_OUTBOUND | FILE_FLAG_FIRST_PIPE_INSTANCE,
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_NOWAIT | PIPE_REJECT_REMOTE_CLIENTS,
                1,
                INPUT_PIPE_WRITE_LIMIT,
                0,
                0,
                null(),
            )
        },
        "CreateNamedPipeW(stdin)",
    )?;
    #[cfg(feature = "fault-injection")]
    let _competitor = test_input_interceptor(&pipe_name)?;
    let reader = Handle::new(
        unsafe {
            CreateFileW(
                name.as_ptr(),
                FILE_GENERIC_READ,
                0,
                sa,
                OPEN_EXISTING,
                FILE_ATTRIBUTE_NORMAL,
                null_mut(),
            )
        },
        "CreateFileW(stdin)",
    )?;
    // The client normally connects between CreateNamedPipeW and this call.
    if unsafe { ConnectNamedPipe(writer.get()?, null_mut()) } == 0
        && unsafe { GetLastError() } != ERROR_PIPE_CONNECTED
    {
        return Err(win_error("ConnectNamedPipe(stdin)"));
    }
    // Default pipe ACLs can admit local readers. Never expose the writer until the
    // connected client is proven to be our own creating process. A collision or
    // interception fails closed, before CreateProcessW or any input write.
    let mut client_pid = 0;
    if unsafe { GetNamedPipeClientProcessId(writer.get()?, &mut client_pid) } == 0 {
        return Err(win_error("GetNamedPipeClientProcessId(stdin)"));
    }
    if client_pid != unsafe { GetCurrentProcessId() } {
        return Err(failure(
            "operation-failed",
            "private input pipe peer mismatch",
        ));
    }
    // The client handle retains its default blocking read mode, independently of
    // the server's NOWAIT mode. Only this reader joins the child handle allowlist.
    Ok((
        reader,
        InputPipe {
            handle: writer,
            broken: false,
        },
    ))
}

struct InputPipe {
    handle: Handle,
    broken: bool,
}
impl InputPipe {
    fn write(&mut self, bytes: &[u8]) -> Result<Option<u32>> {
        if bytes.is_empty() || bytes.len() > u32::MAX as usize {
            return Err(failure(
                "invalid-argument",
                "stdin bytes must have positive unsigned 32-bit length",
            ));
        }
        if self.broken {
            return Ok(None);
        }
        let mut written = 0;
        // One bounded kernel attempt prevents a large request from returning zero
        // indefinitely on Windows even while the pipe is empty. No suffix is queued
        // or retried; the caller observes the accepted prefix, including zero.
        // https://learn.microsoft.com/en-us/windows/win32/ipc/named-pipe-type-read-and-wait-modes
        let requested = bytes.len().min(INPUT_PIPE_WRITE_LIMIT as usize) as u32;
        if unsafe {
            WriteFile(
                self.handle.get()?,
                bytes.as_ptr(),
                requested,
                &mut written,
                null_mut(),
            )
        } == 0
        {
            let code = unsafe { GetLastError() };
            if matches!(
                code,
                ERROR_BROKEN_PIPE | ERROR_NO_DATA | ERROR_PIPE_NOT_CONNECTED
            ) {
                self.broken = true;
                self.handle.close()?;
                return Ok(None);
            }
            // Preserve this error before cleanup or any further Windows call.
            return Err(win_error("WriteFile(stdin)"));
        }
        if written > requested {
            return Err(failure("incomplete", "invalid input pipe write length"));
        }
        Ok(Some(written))
    }
}

struct Pipe {
    handle: Handle,
    ended: bool,
}
impl Pipe {
    fn read(&mut self, max_bytes: u32) -> Result<Option<Buffer>> {
        if max_bytes == 0 {
            return Err(failure("invalid-argument", "maxBytes must be positive"));
        }
        if self.ended {
            return Ok(None);
        }
        let handle = self.handle.get()?;
        let mut available = 0;
        if unsafe {
            PeekNamedPipe(
                handle,
                null_mut(),
                0,
                null_mut(),
                &mut available,
                null_mut(),
            )
        } == 0
        {
            if unsafe { GetLastError() } == ERROR_BROKEN_PIPE {
                self.ended = true;
                self.handle.close()?;
                return Ok(None);
            }
            return Err(win_error("PeekNamedPipe"));
        }
        let count = available.min(max_bytes);
        let mut output = Vec::new();
        output
            .try_reserve_exact(count as usize)
            .map_err(|_| failure("operation-failed", "cannot allocate output buffer"))?;
        output.resize(count as usize, 0);
        if count == 0 {
            return Ok(Some(output.into()));
        }
        let mut read = 0;
        // This owner has the only read handle; no other reader can consume peeked bytes.
        if unsafe { ReadFile(handle, output.as_mut_ptr(), count, &mut read, null_mut()) } == 0 {
            return Err(win_error("ReadFile"));
        }
        if read == 0 || read > count {
            return Err(failure(
                "incomplete",
                "pipe read did not return available bytes",
            ));
        }
        output.truncate(read as usize);
        Ok(Some(output.into()))
    }
}

#[napi]
pub struct NativeJobChild {
    process: Handle,
    pid: u32,
    stdin: Option<InputPipe>,
    stdout: Pipe,
    stderr: Pipe,
}
#[napi]
impl NativeJobChild {
    #[napi(getter)]
    pub fn pid(&self) -> Result<u32> {
        self.process.get()?;
        Ok(self.pid)
    }
    #[napi]
    pub fn read_stdout(&mut self, max_bytes: u32) -> Result<Option<Buffer>> {
        self.process.get()?;
        self.stdout.read(max_bytes)
    }
    #[napi]
    pub fn read_stderr(&mut self, max_bytes: u32) -> Result<Option<Buffer>> {
        self.process.get()?;
        self.stderr.read(max_bytes)
    }
    #[napi]
    pub fn write_stdin(&mut self, bytes: Buffer) -> Result<Option<u32>> {
        self.process.get()?;
        self.stdin
            .as_mut()
            .ok_or_else(|| failure("invalid-argument", "stdin is not open for writing"))?
            .write(&bytes)
    }
    #[napi]
    pub fn close_stdin(&mut self) -> Result<()> {
        self.process.get()?;
        if let Some(mut input) = self.stdin.take() {
            input.handle.close()?;
        }
        Ok(())
    }
    #[napi]
    pub fn exit_code(&self) -> Result<Option<u32>> {
        let handle = self.process.get()?;
        match unsafe { WaitForSingleObject(handle, 0) } {
            WAIT_TIMEOUT => Ok(None),
            WAIT_OBJECT_0 => {
                let mut code = 0;
                if unsafe { GetExitCodeProcess(handle, &mut code) } == 0 {
                    return Err(win_error("GetExitCodeProcess"));
                }
                Ok(Some(code))
            }
            _ => Err(win_error("WaitForSingleObject")),
        }
    }
    #[napi]
    pub fn close(&mut self) -> Result<()> {
        let stdin = self
            .stdin
            .take()
            .map_or(Ok(()), |mut input| input.handle.close());
        let stdout = self.stdout.handle.close();
        let stderr = self.stderr.handle.close();
        let process = self.process.close();
        stdin.and(stdout).and(stderr).and(process)
    }
}

#[napi]
pub fn is_current_process_in_job() -> Result<bool> {
    let mut inside = 0;
    if unsafe { IsProcessInJob(GetCurrentProcess(), null_mut(), &mut inside) } == 0 {
        return Err(win_error("IsProcessInJob"));
    }
    Ok(inside != 0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_process_output_releases_the_other_created_handle() {
        let name = format!("proc-safe-spawn-output-{}", std::process::id());
        let owner = create_job(Some(name.clone()), false, false).unwrap();
        let mut info: PROCESS_INFORMATION = unsafe { zeroed() };
        info.hThread = owner.handle.borrow_mut().0.take().unwrap();
        info.dwProcessId = 17;
        let error = take_created_process(&info).err().unwrap();
        assert!(error.reason.starts_with("layout-mismatch:"));
        assert!(open_windows_job(name).unwrap().is_none());
    }

    #[test]
    fn incomplete_pipe_outputs_release_each_acquired_handle() {
        for case in ["missing-reader", "invalid-writer", "alias"] {
            let name = format!("proc-safe-pipe-{case}-{}", std::process::id());
            let owner = create_job(Some(name.clone()), false, false).unwrap();
            let acquired = owner.handle.borrow_mut().0.take().unwrap();
            let (read, write) = match case {
                "missing-reader" => (null_mut(), acquired),
                "invalid-writer" => (acquired, INVALID_HANDLE_VALUE),
                _ => (acquired, acquired),
            };
            let error = take_pipe_handles(read, write).err().unwrap();
            assert!(error.reason.starts_with("layout-mismatch:"));
            assert!(open_windows_job(name).unwrap().is_none());
        }
    }

    #[test]
    fn only_the_child_writer_becomes_inheritable() {
        fn inherits(handle: &Handle) -> bool {
            let mut flags = 0;
            assert_ne!(
                unsafe { GetHandleInformation(handle.get().unwrap(), &mut flags) },
                0
            );
            flags & HANDLE_FLAG_INHERIT != 0
        }
        let (read, write) = private_pipe().unwrap();
        assert!(!inherits(&read) && !inherits(&write));
        let (read, write) = output_pipe().unwrap();
        assert!(!inherits(&read) && inherits(&write));
    }

    #[test]
    fn rollback_failure_preserves_the_duplication_error_across_the_owner_poll() {
        for state in [WAIT_TIMEOUT, WAIT_FAILED, WAIT_OBJECT_0] {
            unsafe { SetLastError(ERROR_ACCESS_DENIED) };
            let result = failed_lifetime_rollback(|| {
                unsafe { SetLastError(ERROR_INVALID_HANDLE) };
                state
            });
            if state == WAIT_OBJECT_0 {
                assert!(result.is_ok());
            } else {
                let reason = result.unwrap_err().reason;
                assert!(reason.starts_with("access-denied: DuplicateHandle(close remote job after failed admission) failed (Win32 5)"));
                assert_eq!(
                    reason.contains("WaitForSingleObject(owner) failed (Win32 6)"),
                    state == WAIT_FAILED
                );
            }
        }
    }

    #[test]
    fn breakaway_permission_is_explicit_and_never_silent() {
        for allow_breakaway in [false, true] {
            let job = create_job(None, true, allow_breakaway).unwrap();
            let mut observed: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { zeroed() };
            assert_ne!(
                unsafe {
                    QueryInformationJobObject(
                        job.raw().unwrap(),
                        JobObjectExtendedLimitInformation,
                        (&mut observed as *mut JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                        size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                        null_mut(),
                    )
                },
                0
            );
            let flags = observed.BasicLimitInformation.LimitFlags;
            assert_ne!(flags & JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, 0);
            assert_eq!(flags & JOB_OBJECT_LIMIT_BREAKAWAY_OK != 0, allow_breakaway);
            assert_eq!(flags & JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK, 0);
        }
    }
}
