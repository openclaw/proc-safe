#![cfg(target_os = "linux")]

use std::{
    fs::OpenOptions,
    io::pipe,
    process::{Command, Stdio},
};

fn closed_reader() -> Stdio {
    let (reader, writer) = pipe().unwrap();
    drop(reader);
    writer.into()
}

#[test]
fn setup_and_exec_errors_keep_status_126_when_stderr_fails() {
    // A nonexistent child of /dev/null is independent of host filesystem names.
    let missing = "/dev/null/missing";
    for args in [
        vec!["--read-only", missing, "--", "/bin/true"],
        vec!["--", missing],
    ] {
        let full = OpenOptions::new().write(true).open("/dev/full").unwrap();
        for stderr in [closed_reader(), full.into()] {
            let status = Command::new(env!("CARGO_BIN_EXE_proc-safe-filesystem-launch"))
                .args(&args)
                .stderr(stderr)
                .status()
                .unwrap();
            assert_eq!(status.code(), Some(126), "{args:?}: {status}");
        }
    }
}

#[test]
fn failed_launch_reports_to_writable_streams() {
    use std::{
        io::Read,
        os::{fd::OwnedFd, unix::net::UnixStream},
    };

    fn check(mut reader: impl Read, writer: impl Into<OwnedFd>) {
        let status = Command::new(env!("CARGO_BIN_EXE_proc-safe-filesystem-launch"))
            .args(["--cwd", "/dev/null/missing", "--", "/bin/true"])
            .stderr(Stdio::from(writer.into()))
            .status()
            .unwrap();
        assert_eq!(status.code(), Some(126));
        let mut message = String::new();
        reader.read_to_string(&mut message).unwrap();
        assert!(message.starts_with("proc-safe filesystem launch: "));
    }
    let (read, write) = pipe().unwrap();
    check(read, write);
    let (read, write) = UnixStream::pair().unwrap();
    check(read, write);
}

#[test]
fn failed_launch_exits_before_a_full_stderr_stream_is_drained() {
    use std::{
        io::{ErrorKind, Write},
        os::{fd::AsFd, unix::net::UnixStream},
        time::{Duration, Instant},
    };

    fn check(mut writer: impl Write + AsFd) {
        use std::os::fd::AsRawFd;
        let fd = writer.as_fd().as_raw_fd();
        let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
        assert!(flags >= 0);
        assert_eq!(
            unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) },
            0
        );
        for size in [4096, 1] {
            let bytes = [0; 4096];
            loop {
                match writer.write(&bytes[..size]) {
                    Ok(n) => assert_ne!(n, 0),
                    Err(e) if e.kind() == ErrorKind::WouldBlock => break,
                    Err(e) => panic!("fill stderr: {e}"),
                }
            }
        }
        assert_eq!(unsafe { libc::fcntl(fd, libc::F_SETFL, flags) }, 0);
        let mut child = Command::new(env!("CARGO_BIN_EXE_proc-safe-filesystem-launch"))
            .args(["--cwd", "/dev/null/missing", "--", "/bin/true"])
            .stderr(Stdio::from(writer.as_fd().try_clone_to_owned().unwrap()))
            .spawn()
            .unwrap();
        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            if let Some(status) = child.try_wait().unwrap() {
                assert_eq!(status.code(), Some(126));
                break;
            }
            if Instant::now() >= deadline {
                child.kill().unwrap();
                child.wait().unwrap();
                panic!("helper waited for the parent to drain stderr");
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(unsafe { libc::fcntl(fd, libc::F_GETFL) }, flags);
    }
    let (_reader, writer) = pipe().unwrap();
    check(writer);
    let (_reader, writer) = UnixStream::pair().unwrap();
    check(writer);
}
