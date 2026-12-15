//! A single-threaded boundary before the application runtime starts.
//! The caller owns policy, inherited descriptors, and process supervision.

#[cfg(target_os = "linux")]
#[path = "../filesystem_launch.rs"]
mod filesystem_launch;

fn report(error: &std::io::Error) {
    use std::io::Write;
    // A failed execve can return with SIGPIPE reset for the intended target.
    #[cfg(target_os = "linux")]
    if unsafe { libc::signal(libc::SIGPIPE, libc::SIG_IGN) } == libc::SIG_ERR {
        return;
    }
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
