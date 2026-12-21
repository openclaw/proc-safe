use super::{ProcessIdentity, identity};
use crate::{
    error::failure,
    windows::{NtQueryInformationProcess, last_process_error as error, open_process},
};
use napi::Result;
use std::{
    ffi::c_void,
    mem::{size_of, zeroed},
    os::windows::io::AsRawHandle,
};
use windows_sys::Win32::{
    Foundation::{FILETIME, HANDLE, STILL_ACTIVE},
    System::Threading::{GetExitCodeProcess, GetProcessTimes, PROCESS_QUERY_LIMITED_INFORMATION},
};

#[repr(C)]
struct BasicInformation {
    exit_status: i32,
    peb_base: *mut c_void,
    affinity_mask: usize,
    base_priority: i32,
    unique_pid: usize,
    parent_pid: usize,
}

pub fn read(pid: u32) -> Result<Option<ProcessIdentity>> {
    let Some(handle) = open_process(pid, PROCESS_QUERY_LIMITED_INFORMATION)? else {
        return Ok(None);
    };
    read_handle(pid, handle.as_raw_handle()).map(Some)
}

pub(crate) fn read_handle(pid: u32, handle: HANDLE) -> Result<ProcessIdentity> {
    read_handle_with(pid, handle, query_exited)
}

pub(crate) fn read_handle_with(
    pid: u32,
    handle: HANDLE,
    read_exit: impl FnOnce(HANDLE) -> Result<bool>,
) -> Result<ProcessIdentity> {
    let (created, _) = process_times(handle)?;
    let mut basic: BasicInformation = unsafe { zeroed() };
    let mut actual = 0;
    let result = unsafe {
        NtQueryInformationProcess(
            handle,
            0,
            (&mut basic as *mut BasicInformation).cast(),
            size_of::<BasicInformation>() as u32,
            &mut actual,
        )
    };
    if result < 0 {
        return Err(failure(
            if result as u32 == 0xc0000022 {
                "access-denied"
            } else {
                "operation-failed"
            },
            format!("process parent query failed ({result:#x})"),
        ));
    }
    if actual as usize != size_of::<BasicInformation>()
        || basic.unique_pid != pid as usize
        || basic.parent_pid > u32::MAX as usize
    {
        return Err(failure(
            "layout-mismatch",
            "invalid process basic information",
        ));
    }
    let ticks = u64::from(created.dwHighDateTime) << 32 | u64::from(created.dwLowDateTime);
    // Divide in integer space before any conversion to f64; FILETIME is not exactly representable.
    let micros = (ticks / 10)
        .checked_sub(11_644_473_600_000_000)
        .ok_or_else(|| failure("layout-mismatch", "invalid process FILETIME"))?;
    identity(
        pid,
        basic.parent_pid as u32,
        micros,
        1.0,
        None,
        read_exit(handle)?,
    )
}

fn process_times(handle: HANDLE) -> Result<(FILETIME, FILETIME)> {
    let mut created: FILETIME = unsafe { zeroed() };
    let mut exited: FILETIME = unsafe { zeroed() };
    let mut kernel: FILETIME = unsafe { zeroed() };
    let mut user: FILETIME = unsafe { zeroed() };
    if unsafe { GetProcessTimes(handle, &mut created, &mut exited, &mut kernel, &mut user) } == 0 {
        return Err(error("GetProcessTimes"));
    }
    Ok((created, exited))
}

fn query_exited(handle: HANDLE) -> Result<bool> {
    let mut exit_code = 0;
    if unsafe { GetExitCodeProcess(handle, &mut exit_code) } == 0 {
        return Err(error("GetExitCodeProcess"));
    }
    if exit_code != STILL_ACTIVE as u32 {
        return Ok(true);
    }
    // Query-only handles cannot wait. This fallback assumes a zero exit time while live.
    let (_, exited) = process_times(handle)?;
    Ok(exited.dwHighDateTime != 0 || exited.dwLowDateTime != 0)
}
