use crate::error::{failure, io};
use napi::Result;
use std::{
    cell::OnceCell,
    ffi::{CStr, CString},
    fs::{File, OpenOptions},
    io::{Read, Result as IoResult},
    os::{
        fd::{AsRawFd, FromRawFd, IntoRawFd},
        unix::fs::{MetadataExt, OpenOptionsExt},
    },
};

pub(crate) struct View {
    root: File,
    thread: OnceCell<ThreadPaths>,
}

struct ThreadPaths {
    directory: File,
    fdinfo: File,
}

impl std::ops::Deref for View {
    type Target = File;
    fn deref(&self) -> &File {
        &self.root
    }
}

fn crossed_mount() -> std::io::Error {
    std::io::Error::from_raw_os_error(libc::EXDEV)
}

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

// readdir reports the inode inside the original parent even if the entry has
// been overmounted. Pin the opened object while comparing both identities.
fn original_entry(parent: &File, name: &CStr, flags: libc::c_int) -> IoResult<File> {
    let file = raw_open_at(parent, name, flags | libc::O_NOFOLLOW | libc::O_NONBLOCK)?;
    let meta = file.metadata()?;
    if meta.dev() != parent.metadata()?.dev() {
        return Err(crossed_mount());
    }
    let list = raw_open_at(parent, c".", libc::O_DIRECTORY | libc::O_RDONLY)?;
    let dir = unsafe { libc::fdopendir(list.as_raw_fd()) };
    if dir.is_null() {
        return Err(std::io::Error::last_os_error());
    }
    // fdopendir assumed ownership of list's descriptor on success.
    let _ = list.into_raw_fd();
    let found = loop {
        let entry = unsafe { libc::readdir(dir) };
        if entry.is_null() {
            break false;
        }
        let entry = unsafe { &*entry };
        if unsafe { CStr::from_ptr(entry.d_name.as_ptr()) } == name {
            break entry.d_ino == meta.ino();
        }
    };
    unsafe { libc::closedir(dir) };
    if found {
        Ok(file)
    } else {
        Err(crossed_mount())
    }
}

pub(crate) fn link_bytes<'a>(link: &File, text: &'a mut [u8]) -> IoResult<&'a [u8]> {
    let len = unsafe {
        libc::readlinkat(
            link.as_raw_fd(),
            c"".as_ptr(),
            text.as_mut_ptr().cast(),
            text.len(),
        )
    };
    if len < 0 {
        return Err(std::io::Error::last_os_error());
    }
    if len as usize >= text.len() {
        return Err(crossed_mount());
    }
    Ok(&text[..len as usize])
}

fn thread_paths(root: &View) -> IoResult<&ThreadPaths> {
    if let Some(file) = root.thread.get() {
        return Ok(file);
    }
    let link = original_entry(root, c"thread-self", libc::O_PATH)?;
    let mut text = [0u8; 64];
    let mut parts = link_bytes(&link, &mut text)?.split(|&b| b == b'/');
    let (Some(pid), Some(b"task"), Some(tid), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return Err(crossed_mount());
    };
    let dir = libc::O_PATH | libc::O_DIRECTORY;
    let numeric = |bytes: &[u8]| {
        if bytes.is_empty() || !bytes.iter().all(u8::is_ascii_digit) {
            return Err(crossed_mount());
        }
        Ok(CString::new(bytes).expect("decimal path"))
    };
    let process = original_entry(root, &numeric(pid)?, dir)?;
    let tasks = original_entry(&process, c"task", dir)?;
    let thread = original_entry(&tasks, &numeric(tid)?, dir)?;
    let info = original_entry(&thread, c"fdinfo", dir)?;
    Ok(root.thread.get_or_init(|| ThreadPaths {
        directory: thread,
        fdinfo: info,
    }))
}

// Authenticate the fdinfo directory and the individual record before using it
// as the mount-ID source on kernels without openat2.
fn mount_id(root: &View, file: &File) -> IoResult<u64> {
    let name = CString::new(file.as_raw_fd().to_string()).unwrap();
    let mut info = String::new();
    original_entry(&thread_paths(root)?.fdinfo, &name, libc::O_RDONLY)?
        .read_to_string(&mut info)?;
    info.lines()
        .find_map(|line| line.strip_prefix("mnt_id:")?.trim().parse().ok())
        .ok_or_else(|| std::io::Error::from_raw_os_error(libc::EXDEV))
}

pub(crate) fn open_at(
    root: &View,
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
    let (base, path) = match name.to_bytes().strip_prefix(b"thread-self/") {
        Some(tail) => (
            &thread_paths(root).map_err(|_| crossed_mount())?.directory,
            tail,
        ),
        None => (directory, name.to_bytes()),
    };
    legacy_open(root, base, path, flags)
}

fn legacy_open(root: &View, directory: &File, path: &[u8], flags: libc::c_int) -> IoResult<File> {
    let mut parts = path.splitn(2, |&b| b == b'/');
    let name = CString::new(parts.next().unwrap_or_default()).expect("component from C string");
    let tail = parts.next();
    let open_flags = if tail.is_some() {
        libc::O_PATH | libc::O_DIRECTORY
    } else {
        flags
    };
    // Pin and verify each intermediate directory before traversing it. Resolving
    // a whole path at once could leave and re-enter this mount through a symlink.
    let file = raw_open_at(
        directory,
        &name,
        open_flags | libc::O_NOFOLLOW | libc::O_NONBLOCK,
    )?;
    let id = |f: &File| mount_id(root, f).map_err(|_| crossed_mount());
    if id(directory)? != id(&file)? {
        return Err(std::io::Error::from_raw_os_error(libc::EXDEV));
    }
    match tail {
        Some(rest) => legacy_open(root, &file, rest, flags),
        None => Ok(file),
    }
}

pub(crate) fn observation_error(err: std::io::Error) -> napi::Error {
    if err.raw_os_error() == Some(libc::EXDEV) {
        failure(
            "incomplete",
            "could not verify a single procfs mount for the process observation",
        )
    } else {
        io(err)
    }
}

pub(crate) fn read_entry(root: &View, directory: &File, name: &CStr) -> IoResult<Vec<u8>> {
    let mut bytes = Vec::new();
    open_at(root, directory, name, libc::O_RDONLY | libc::O_NOFOLLOW)?.read_to_end(&mut bytes)?;
    Ok(bytes)
}

pub(crate) fn status_value<'a>(status: &'a [u8], key: &[u8]) -> Option<&'a [u8]> {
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

pub(crate) fn root() -> Result<View> {
    let root = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_PATH | libc::O_DIRECTORY)
        .open("/proc")
        .map_err(io)?;
    check_filesystem(&root)?;
    let root = View {
        root,
        thread: OnceCell::new(),
    };
    // A mount in an ancestor PID namespace can have the same numeric self PID.
    // Its NStgid contains one number for each namespace down to the caller.
    let status = read_entry(&root, &root, c"thread-self/status").map_err(observation_error)?;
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, os::unix::fs::symlink};

    #[test]
    fn unavailable_mount_metadata_does_not_claim_a_crossing() {
        let view = View {
            // A non-directory supplies no thread-self or fdinfo records.
            root: File::open("/dev/null").unwrap(),
            thread: OnceCell::new(),
        };
        let directory = File::open("/proc/self").unwrap();
        let error = legacy_open(&view, &directory, b"status", libc::O_RDONLY).unwrap_err();
        assert_eq!(
            observation_error(error).reason,
            "incomplete: could not verify a single procfs mount for the process observation"
        );
    }

    #[test]
    fn legacy_traversal_rejects_an_intermediate_symlink_on_the_same_mount() {
        let tmp = std::env::temp_dir().join(format!("proc-safe-view-{}", std::process::id()));
        fs::create_dir(&tmp).unwrap();
        struct Cleanup(std::path::PathBuf);
        impl Drop for Cleanup {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }
        let _cleanup = Cleanup(tmp.clone());
        fs::create_dir(tmp.join("real")).unwrap();
        fs::write(tmp.join("real/status"), b"other task").unwrap();
        symlink("real", tmp.join("redirect")).unwrap();
        let parent = File::open(&tmp).unwrap();
        let view = root().unwrap();
        assert!(legacy_open(&view, &parent, b"real/status", libc::O_RDONLY).is_ok());
        assert!(legacy_open(&view, &parent, b"redirect/status", libc::O_RDONLY).is_err());
    }
}
