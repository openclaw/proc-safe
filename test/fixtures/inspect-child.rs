use std::process::Command;

fn main() {
    #[cfg(target_os = "linux")]
    if linux_fixture() {
        return;
    }
    let args: Vec<String> = std::env::args().skip(1).collect();
    #[cfg(all(windows, target_pointer_width = "32"))]
    if args.first().map(String::as_str) == Some("--wow64-command-range") {
        wow64_command_range();
        return;
    }
    #[cfg(target_os = "macos")]
    if matches!(
        args.first().map(String::as_str),
        Some("--suspended" | "--suspended-empty-env")
    ) {
        suspended(&args[1..], args[0] == "--suspended-empty-env");
        return;
    }
    #[cfg(target_os = "macos")]
    if args.first().map(String::as_str) == Some("--large-argv") {
        use std::os::unix::process::CommandExt;
        let limit = unsafe { libc::sysconf(libc::_SC_ARG_MAX) };
        assert!(limit > 128);
        let code = Command::new(std::env::current_exe().unwrap())
            .arg0("x".repeat(limit as usize - 64))
            .env_clear()
            .status()
            .unwrap();
        std::process::exit(code.code().unwrap_or(1));
    }
    if args
        .first()
        .is_some_and(|mode| mode.starts_with("--launch"))
    {
        // Bun's child_process environment conversion drops __proto__; set it in
        // this single-threaded native launcher so the real target receives it.
        unsafe {
            std::env::set_var("__proto__", "literal");
        }
        let mut command = Command::new(&args[1]);
        command.args(&args[2..]);
        #[cfg(unix)]
        if args[0] == "--launch-empty-argv0" {
            use std::os::unix::process::CommandExt;
            command.arg0("");
        }
        let code = command.status().unwrap();
        std::process::exit(code.code().unwrap_or(1));
    }
    println!("{}", std::process::id());
    std::io::copy(&mut std::io::stdin().lock(), &mut std::io::sink()).unwrap();
}

// This disposable x86 child holds its own command-line descriptor at the
// boundary while its 64-bit parent and a Worker inspect it.
#[cfg(all(windows, target_pointer_width = "32"))]
fn wow64_command_range() {
    use std::ffi::c_void;
    use std::io::{Read, Write};
    #[link(name = "ntdll")]
    unsafe extern "system" {
        fn NtQueryInformationProcess(
            handle: *mut c_void,
            class: u32,
            data: *mut c_void,
            size: u32,
            returned: *mut u32,
        ) -> i32;
    }
    #[derive(Clone, Copy)]
    #[repr(C)]
    struct Wide {
        length: u16,
        capacity: u16,
        buffer: u32,
    }
    let mut basic = [0usize; 6];
    let size = std::mem::size_of_val(&basic) as u32;
    let mut returned = 0;
    let rc = unsafe {
        NtQueryInformationProcess(
            usize::MAX as *mut _,
            0,
            basic.as_mut_ptr().cast(),
            size,
            &mut returned,
        )
    };
    assert!(rc >= 0 && returned == size && basic[1] != 0);
    unsafe {
        let params = *((basic[1] as *const u8).add(16).cast::<*mut u8>());
        assert!(!params.is_null() && *params.add(8).cast::<u32>() & 1 != 0);
        let command = params.add(64).cast::<Wide>();
        let saved = command.replace(Wide {
            length: 4,
            capacity: 4,
            buffer: 0xffff_fffe,
        });
        println!("{}", std::process::id());
        std::io::stdout().flush().unwrap();
        let _ = std::io::stdin().read(&mut [0u8]);
        command.write(saved);
    }
}

#[cfg(target_os = "linux")]
fn linux_fixture() -> bool {
    use std::io::{Read, Write};
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::process::CommandExt;
    let mode = std::env::args_os().nth(1).unwrap_or_default();
    match mode.to_str() {
        Some("--linux-invalid-argv" | "--linux-invalid-env") => {
            let mut command = Command::new(std::env::current_exe().unwrap());
            command.arg("--linux-target");
            if mode == "--linux-invalid-argv" {
                command.arg(std::ffi::OsStr::from_bytes(b"invalid-\xff"));
            } else {
                command.env("PROC_SAFE_INVALID", std::ffi::OsStr::from_bytes(b"\xff"));
            }
            panic!("fixture exec failed: {}", command.exec());
        }
        Some("--linux-denied" | "--linux-target") => {
            if mode == "--linux-denied" {
                assert_eq!(unsafe { libc::prctl(libc::PR_SET_DUMPABLE, 0) }, 0);
            }
            println!("{}", std::process::id());
            std::io::stdout().flush().unwrap();
            std::thread::sleep(std::time::Duration::from_secs(60));
            true
        }
        Some("--linux-zombie") => {
            let pid = unsafe { libc::fork() };
            assert!(pid >= 0);
            if pid == 0 {
                unsafe { libc::_exit(0) };
            }
            let mut info = unsafe { std::mem::zeroed::<libc::siginfo_t>() };
            assert_eq!(
                unsafe {
                    libc::waitid(
                        libc::P_PID,
                        pid as u32,
                        &mut info,
                        libc::WEXITED | libc::WNOWAIT,
                    )
                },
                0
            );
            println!("{pid}");
            std::io::stdout().flush().unwrap();
            std::io::stdin().read_exact(&mut [0]).unwrap();
            assert_eq!(unsafe { libc::waitpid(pid, std::ptr::null_mut(), 0) }, pid);
            true
        }
        _ => false,
    }
}

#[cfg(target_os = "macos")]
fn suspended(args: &[String], empty_env: bool) {
    use std::ffi::CString;
    use std::io::{self, Write};
    let strings: Vec<CString> = args
        .iter()
        .map(|value| CString::new(value.as_str()).unwrap())
        .collect();
    let mut argv: Vec<*mut libc::c_char> = strings
        .iter()
        .map(|value| value.as_ptr().cast_mut())
        .collect();
    argv.push(std::ptr::null_mut());
    let environment = CString::new("PROBE=x").unwrap();
    let envp = [
        c"".as_ptr().cast_mut(),
        environment.as_ptr().cast_mut(),
        std::ptr::null_mut(),
    ];
    let envp = if empty_env { &envp[..] } else { &envp[1..] };
    let mut attributes = std::ptr::null_mut();
    let mut pid = 0;
    unsafe {
        // Keep exclusive wait ownership even if the launcher inherited SIGCHLD ignored.
        assert_ne!(libc::signal(libc::SIGCHLD, libc::SIG_DFL), libc::SIG_ERR);
        assert_eq!(libc::posix_spawnattr_init(&mut attributes), 0);
        assert_eq!(
            libc::posix_spawnattr_setflags(
                &mut attributes,
                libc::POSIX_SPAWN_START_SUSPENDED as i16
            ),
            0
        );
        let result = libc::posix_spawn(
            &mut pid,
            strings[0].as_ptr(),
            std::ptr::null(),
            &attributes,
            argv.as_ptr(),
            envp.as_ptr(),
        );
        libc::posix_spawnattr_destroy(&mut attributes);
        assert_eq!(result, 0);
    }
    let released = writeln!(io::stdout().lock(), "{pid}")
        .and_then(|_| io::copy(&mut io::stdin().lock(), &mut io::sink()));
    // Only this fixture reaps the child. Its PID stays reserved through the signal.
    unsafe {
        assert_eq!(libc::kill(pid, libc::SIGKILL), 0);
        loop {
            let waited = libc::waitpid(pid, std::ptr::null_mut(), 0);
            if waited == pid {
                break;
            }
            assert_eq!(
                io::Error::last_os_error().kind(),
                io::ErrorKind::Interrupted
            );
        }
    }
    released.unwrap();
}
