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
