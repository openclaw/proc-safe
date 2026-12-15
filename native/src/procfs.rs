use crate::error::{failure, io};
use napi::Result;
use std::{
    ffi::CStr,
    fs::File,
    io::{Read, Result as IoResult},
    os::fd::{AsRawFd, FromRawFd},
};

pub(crate) fn open_at(directory: &File, name: &CStr, flags: libc::c_int) -> IoResult<File> {
    let fd = unsafe {
        libc::openat(
            directory.as_raw_fd(),
            name.as_ptr(),
            flags | libc::O_CLOEXEC,
        )
    };
    if fd < 0 {
        return Err(std::io::Error::last_os_error());
    }
    // SAFETY: openat returned a new owned descriptor.
    Ok(unsafe { File::from_raw_fd(fd) })
}

pub(crate) fn read_at(directory: &File, name: &CStr) -> IoResult<Vec<u8>> {
    let mut bytes = Vec::new();
    open_at(directory, name, libc::O_RDONLY | libc::O_NOFOLLOW)?.read_to_end(&mut bytes)?;
    Ok(bytes)
}

fn status_value<'a>(status: &'a [u8], key: &[u8]) -> Option<&'a [u8]> {
    status
        .split(|&c| c == b'\n')
        .find_map(|line| line.strip_prefix(key).map(<[u8]>::trim_ascii))
}

pub(crate) fn check_filesystem(file: &File) -> Result<()> {
    let mut fs = std::mem::MaybeUninit::<libc::statfs>::uninit();
    if unsafe { libc::fstatfs(file.as_raw_fd(), fs.as_mut_ptr()) } != 0 {
        return Err(io(std::io::Error::last_os_error()));
    }
    if unsafe { fs.assume_init() }.f_type != libc::PROC_SUPER_MAGIC as _ {
        return Err(failure("incomplete", "process view is not procfs"));
    }
    Ok(())
}

pub(crate) fn root() -> Result<File> {
    let root = File::open("/proc").map_err(io)?;
    check_filesystem(&root)?;
    // A mount in an ancestor PID namespace can have the same numeric self PID.
    // Its NStgid contains one number for each namespace down to the caller.
    let status = read_at(&root, c"thread-self/status").map_err(io)?;
    let own = std::process::id().to_string();
    if status_value(&status, b"Tgid:") == Some(own.as_bytes()) {
        match status_value(&status, b"NStgid:") {
            Some(ids) if ids == own.as_bytes() => return Ok(root),
            // A kernel built without PID namespaces exposes neither interface.
            None => match open_at(
                &root,
                c"thread-self/ns/pid",
                libc::O_PATH | libc::O_NOFOLLOW,
            ) {
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(root),
                Err(e) => return Err(io(e)),
                Ok(_) => {}
            },
            _ => {}
        }
    }
    Err(failure(
        "incomplete",
        "procfs does not identify the caller in its PID namespace",
    ))
}
