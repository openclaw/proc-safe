use crate::error::{failure, io};
use napi::Result;
use std::{
    ffi::{CStr, CString},
    fs::{File, OpenOptions},
    io::{Read, Result as IoResult},
    os::{
        fd::{AsRawFd, FromRawFd},
        unix::fs::OpenOptionsExt,
    },
};

fn raw_open_at(directory: &File, name: &CStr, flags: libc::c_int) -> IoResult<File> {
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

// Older kernels expose descriptor mount identities in the calling thread's fdinfo.
fn mount_id(root: &File, file: &File) -> IoResult<u64> {
    let name = CString::new(format!("thread-self/fdinfo/{}", file.as_raw_fd())).unwrap();
    let mut info = String::new();
    raw_open_at(
        root,
        &name,
        libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK,
    )?
    .read_to_string(&mut info)?;
    info.lines()
        .find_map(|line| line.strip_prefix("mnt_id:")?.trim().parse().ok())
        .ok_or_else(|| std::io::Error::from_raw_os_error(libc::EXDEV))
}

pub(crate) fn open_at(
    root: &File,
    directory: &File,
    name: &CStr,
    flags: libc::c_int,
) -> IoResult<File> {
    let mut how: libc::open_how = unsafe { std::mem::zeroed() };
    how.flags = (flags | libc::O_CLOEXEC | libc::O_NONBLOCK) as u64;
    // O_PATH accepts only a limited set of flags with openat2.
    if flags & libc::O_PATH != 0 {
        how.flags &= !(libc::O_NONBLOCK as u64);
    }
    how.resolve = libc::RESOLVE_NO_XDEV;
    let fd = unsafe {
        libc::syscall(
            libc::SYS_openat2,
            directory.as_raw_fd(),
            name.as_ptr(),
            &how,
            size_of::<libc::open_how>(),
        )
    };
    if fd >= 0 {
        // SAFETY: openat2 returned a new owned descriptor.
        return Ok(unsafe { File::from_raw_fd(fd as i32) });
    }
    let error = std::io::Error::last_os_error();
    if !matches!(error.raw_os_error(), Some(libc::ENOSYS | libc::EPERM)) {
        return Err(error);
    }
    let file = raw_open_at(directory, name, flags | libc::O_NONBLOCK)?;
    if mount_id(root, directory)? != mount_id(root, &file)? {
        return Err(std::io::Error::from_raw_os_error(libc::EXDEV));
    }
    Ok(file)
}

pub(crate) fn observation_error(err: std::io::Error) -> napi::Error {
    if err.raw_os_error() == Some(libc::EXDEV) {
        failure("incomplete", "process observation crossed a procfs mount")
    } else {
        io(err)
    }
}

pub(crate) fn read_at(directory: &File, name: &CStr) -> IoResult<Vec<u8>> {
    let mut bytes = Vec::new();
    open_at(
        directory,
        directory,
        name,
        libc::O_RDONLY | libc::O_NOFOLLOW,
    )?
    .read_to_end(&mut bytes)?;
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
    let root = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_PATH | libc::O_DIRECTORY)
        .open("/proc")
        .map_err(io)?;
    check_filesystem(&root)?;
    // A mount in an ancestor PID namespace can have the same numeric self PID.
    // Its NStgid contains one number for each namespace down to the caller.
    let status = read_at(&root, c"thread-self/status").map_err(observation_error)?;
    let own = std::process::id().to_string();
    if status_value(&status, b"Tgid:") == Some(own.as_bytes()) {
        match status_value(&status, b"NStgid:") {
            Some(ids) if ids == own.as_bytes() => return Ok(root),
            // A kernel built without PID namespaces exposes neither interface.
            None => match open_at(
                &root,
                &root,
                c"thread-self/ns/pid",
                libc::O_PATH | libc::O_NOFOLLOW,
            ) {
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(root),
                Err(e) => return Err(observation_error(e)),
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
