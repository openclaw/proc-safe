use crate::error::failure;
use napi::{Error, Result};
use std::{
    ffi::c_void,
    os::windows::io::{FromRawHandle, OwnedHandle},
};
use windows_sys::Win32::{
    Foundation::{ERROR_ACCESS_DENIED, ERROR_INVALID_PARAMETER, GetLastError, HANDLE},
    System::Threading::{OpenProcess, PROCESS_ACCESS_RIGHTS},
};

#[link(name = "ntdll")]
unsafe extern "system" {
    pub(crate) fn NtQueryInformationProcess(
        process: HANDLE,
        class: u32,
        info: *mut c_void,
        length: u32,
        actual: *mut u32,
    ) -> i32;
}

fn error_code(code: u32) -> &'static str {
    if code == ERROR_ACCESS_DENIED {
        "access-denied"
    } else {
        "operation-failed"
    }
}

pub(crate) fn process_error(operation: &str, code: u32) -> Error {
    failure(error_code(code), format!("{operation} failed ({code})"))
}

pub(crate) fn last_process_error(operation: &str) -> Error {
    process_error(operation, unsafe { GetLastError() })
}

// Job and token operations include the Win32 prefix in their public messages.
pub(crate) fn win_error(operation: &str) -> Error {
    let code = unsafe { GetLastError() };
    failure(
        error_code(code),
        format!("{operation} failed (Win32 {code})"),
    )
}

pub(crate) fn open_process(pid: u32, access: PROCESS_ACCESS_RIGHTS) -> Result<Option<OwnedHandle>> {
    let raw = unsafe { OpenProcess(access, 0, pid) };
    if !raw.is_null() {
        return Ok(Some(unsafe { OwnedHandle::from_raw_handle(raw) }));
    }
    let code = unsafe { GetLastError() };
    if code == ERROR_INVALID_PARAMETER {
        Ok(None)
    } else {
        Err(process_error("OpenProcess", code))
    }
}
