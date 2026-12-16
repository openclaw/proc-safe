//! A single-threaded boundary before the application runtime starts.
//! The caller owns policy, inherited descriptors, and process supervision.

#[cfg(target_os = "linux")]
#[path = "../filesystem_launch.rs"]
mod filesystem_launch;

#[cfg(target_os = "linux")]
fn report(error: &std::io::Error) {
    use std::{
        fs::File,
        io::{Write, pipe},
        os::{
            fd::{AsFd, AsRawFd},
            unix::fs::FileTypeExt,
        },
    };
    // A failed execve can return with SIGPIPE reset for the intended target.
    if unsafe { libc::signal(libc::SIGPIPE, libc::SIG_IGN) } == libc::SIG_ERR {
        return;
    }
    let Ok(fd) = std::io::stderr().as_fd().try_clone_to_owned() else {
        return;
    };
    let mut output = File::from(fd);
    let Ok(metadata) = output.metadata() else {
        return;
    };
    let message = format!("proc-safe filesystem launch: {error}\n");
    let bytes = message.as_bytes();
    if metadata.file_type().is_socket() {
        unsafe {
            libc::send(
                output.as_raw_fd(),
                bytes.as_ptr().cast(),
                bytes.len(),
                libc::MSG_DONTWAIT | libc::MSG_NOSIGNAL,
            )
        };
    } else if metadata.file_type().is_fifo() {
        // O_NONBLOCK on stderr would also change the caller's open file description.
        // Stage at most one atomic write in an empty pipe, then offer it without waiting.
        let Ok((reader, mut writer)) = pipe() else {
            return;
        };
        if let Ok(n) = writer.write(&bytes[..bytes.len().min(libc::PIPE_BUF)]) {
            unsafe {
                libc::tee(
                    reader.as_raw_fd(),
                    output.as_raw_fd(),
                    n,
                    libc::SPLICE_F_NONBLOCK,
                )
            };
        }
    } else {
        let _ = output.write_all(bytes);
    }
}

#[cfg(not(target_os = "linux"))]
fn report(error: &std::io::Error) {
    use std::io::Write;
    let _ = writeln!(
        std::io::stderr().lock(),
        "proc-safe filesystem launch: {error}"
    );
}

fn main() {
    #[cfg(target_os = "linux")]
    let result = filesystem_launch::run();
    #[cfg(not(target_os = "linux"))]
    let result: std::io::Result<()> = Err(std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        "filesystem-restricted launch requires Linux",
    ));

    if let Err(error) = result {
        report(&error);
        std::process::exit(126);
    }
}
