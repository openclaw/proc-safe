mod time;

use super::{ProcessIdentity, identity};
use crate::error::{failure, io};
use crate::procfs;
use napi::Result;
use std::{ffi::CString, fs::File, os::fd::AsRawFd};

fn visibility_permissive(directory: &procfs::View) -> bool {
    let name = CString::new(format!("thread-self/fdinfo/{}", directory.as_raw_fd())).unwrap();
    let Ok(mounts) = procfs::read_entry(directory, directory, c"thread-self/mountinfo") else {
        return false;
    };
    let Ok(fdinfo) = procfs::read_entry(directory, directory, &name) else {
        return false;
    };
    let Some(id) = fdinfo
        .split(|&c| c == b'\n')
        .find_map(|line| line.strip_prefix(b"mnt_id:"))
    else {
        return false;
    };
    mount_permissive(&mounts, id.trim_ascii())
}

fn mount_permissive(mounts: &[u8], id: &[u8]) -> bool {
    let Some(line) = mounts
        .split(|&c| c == b'\n')
        .find(|line| line.split(|&b| b == b' ').next() == Some(id))
    else {
        return false;
    };
    // Mount paths and sources can contain arbitrary non-UTF-8 bytes.
    let fields: Vec<_> = line.split(|&b| b == b' ').collect();
    let Some(separator) = fields.iter().position(|&field| field == b"-") else {
        return false;
    };
    if fields.get(separator + 1).copied() != Some(b"proc".as_slice()) {
        return false;
    }
    let (Some(mount), Some(super_options)) = (fields.get(5), fields.get(separator + 3)) else {
        return false;
    };
    [mount, super_options].iter().all(|opts| {
        opts.split(|&b| b == b',')
            .all(|option| match option.strip_prefix(b"hidepid=") {
                Some(value) => value == b"0" || value == b"off",
                None => true,
            })
    })
}

fn clock_nanos(clock: libc::clockid_t) -> Result<i128> {
    let mut time = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    if unsafe { libc::clock_gettime(clock, &mut time) } != 0 {
        return Err(io(std::io::Error::last_os_error()));
    }
    if time.tv_sec < 0 || !(0..1_000_000_000).contains(&time.tv_nsec) {
        return Err(failure("layout-mismatch", "invalid process clock value"));
    }
    Ok(i128::from(time.tv_sec) * 1_000_000_000 + i128::from(time.tv_nsec))
}

fn boot_epoch_bounds() -> Result<((i128, i128), i128)> {
    let before = clock_nanos(libc::CLOCK_BOOTTIME)?;
    let realtime = clock_nanos(libc::CLOCK_REALTIME)?;
    let after = clock_nanos(libc::CLOCK_BOOTTIME)?;
    Ok((clock_sample_bounds(before, realtime, after)?, after))
}

fn clock_sample_bounds(before: i128, realtime: i128, after: i128) -> Result<(i128, i128)> {
    if after < before {
        return Err(failure(
            "incomplete",
            "boot clock changed during process observation",
        ));
    }
    // Measure the uncertainty with the non-jumping clock. Realtime endpoints
    // could hide a long deschedule if a backward wall-clock step cancels it.
    Ok((realtime - after, realtime - before))
}

fn boot_epoch_lower(before: (i128, i128), after: (i128, i128), hz: i128) -> Result<i128> {
    // Check each bracket, not just their intersection: a wide final bracket
    // could otherwise hide a wall-clock step by containing the earlier one.
    let tick = 1_000_000_000 / hz;
    if before.1 - before.0 > tick || after.1 - after.0 > tick {
        return Err(failure(
            "incomplete",
            "process clock sampling exceeded one tick",
        ));
    }
    let lower = before.0.max(after.0);
    if lower > before.1.min(after.1) {
        return Err(failure(
            "incomplete",
            "boot time changed during process observation",
        ));
    }
    Ok(lower)
}

fn group_exited(state: &str, threads: Option<&str>) -> Result<bool> {
    let count = threads
        .and_then(|v| v.parse::<u32>().ok())
        .ok_or_else(|| failure("layout-mismatch", "invalid procfs thread count"))?;
    if count == 0 {
        // Procfs can lose the signal-handler lock while a task is being reaped.
        return Err(failure("incomplete", "procfs thread count unavailable"));
    }
    Ok(count == 1 && matches!(state, "Z" | "X" | "x"))
}

pub fn read(pid: u32) -> Result<Option<ProcessIdentity>> {
    read_from(&procfs::root()?, pid)
}

fn process_entry<T>(
    root: &procfs::View,
    pid: u32,
    result: std::io::Result<T>,
) -> Result<Option<T>> {
    match result {
        Ok(entry) => Ok(Some(entry)),
        Err(error) if matches!(error.raw_os_error(), Some(libc::ENOENT | libc::ESRCH)) => {
            if pid != std::process::id() && !visibility_permissive(root) {
                return Err(super::visibility::denied());
            }
            // Confirm absence if the procfs view and the signal namespace disagree.
            if unsafe { libc::kill(pid as i32, 0) } == -1 {
                let probe = std::io::Error::last_os_error();
                if probe.raw_os_error() == Some(libc::ESRCH) {
                    return Ok(None);
                }
                return Err(io(probe));
            }
            Err(failure(
                "incomplete",
                "live process has no readable procfs identity",
            ))
        }
        Err(error) => Err(procfs::observation_error(error)),
    }
}

// A numeric procfs directory can name an individual thread. Check its status
// through the same retained descriptor used to read the process facts.
pub(crate) fn process_directory(root: &procfs::View, pid: u32) -> Result<Option<File>> {
    let name = CString::new(pid.to_string()).expect("numeric PID");
    let opened = procfs::open_at(
        root,
        root,
        &name,
        libc::O_PATH | libc::O_DIRECTORY | libc::O_NOFOLLOW,
    );
    let Some(directory) = process_entry(root, pid, opened)? else {
        return Ok(None);
    };
    let read = procfs::read_entry(root, &directory, c"status");
    let Some(status) = process_entry(root, pid, read)? else {
        return Ok(None);
    };
    Ok(is_group_leader(&status, pid)?.then_some(directory))
}

fn is_group_leader(status: &[u8], pid: u32) -> Result<bool> {
    if procfs::status_value(status, b"Pid:") != Some(pid.to_string().as_bytes()) {
        return Err(failure("layout-mismatch", "procfs task ID does not match"));
    }
    let tgid = procfs::status_value(status, b"Tgid:")
        .filter(|bytes| bytes.iter().all(u8::is_ascii_digit))
        .and_then(|value| std::str::from_utf8(value).ok())
        .and_then(|value| value.parse::<i32>().ok())
        .ok_or_else(|| failure("layout-mismatch", "invalid procfs thread-group ID"))?;
    if tgid == 0 {
        // The pinned PID can outlive the thread group's PID link during teardown.
        return Err(failure("incomplete", "procfs thread-group ID unavailable"));
    }
    Ok(tgid as u32 == pid)
}

fn birth_micros(ticks: u64, hz: i128, epoch_ns: i128) -> (i128, i128) {
    let boot_ns = i128::from(ticks) * 1_000_000_000 / hz;
    // A fractional microsecond in the birth tick can carry into the epoch.
    ((epoch_ns + boot_ns).div_euclid(1000), boot_ns / 1000)
}

pub(crate) fn read_from(root: &procfs::View, pid: u32) -> Result<Option<ProcessIdentity>> {
    let Some(directory) = process_directory(root, pid)? else {
        return Ok(None);
    };
    let offset = time::boottime_offset(root)?;
    let hz = unsafe { libc::sysconf(libc::_SC_CLK_TCK) };
    if hz <= 0 {
        return Err(failure(
            "operation-failed",
            "clock tick frequency is unavailable",
        ));
    }
    let shifted = offset != 0 && time::stat_uses_namespace(hz as u64, offset)?;
    let (before, _) = boot_epoch_bounds()?;
    let read = procfs::read_entry(root, &directory, c"stat");
    let Some(stat) = process_entry(root, pid, read)? else {
        return Ok(None);
    };
    let (after, now) = boot_epoch_bounds()?;
    let fields = stat_fields(pid, &stat)?;
    let parent: u32 = fields
        .get(1)
        .and_then(|v| v.parse().ok())
        .ok_or_else(|| failure("layout-mismatch", "invalid procfs parent PID"))?;
    let ticks = birth_ticks(&fields)?;
    let ticks = if shifted {
        time::host_ticks(ticks, hz as u64, offset, now)?
    } else {
        ticks
    };
    let lower = boot_epoch_lower(before, after, i128::from(hz))?;
    // /proc btime truncates a whole second in addition to the birth tick.
    let (micros, since_boot) = birth_micros(ticks, i128::from(hz), lower + offset);
    let micros = u64::try_from(micros)
        .map_err(|_| failure("layout-mismatch", "process start time overflow"))?;
    let since_boot = u64::try_from(since_boot).map_err(|_| {
        failure(
            "layout-mismatch",
            "process boot-relative start time overflow",
        )
    })?;
    let state = fields
        .first()
        .filter(|value| value.len() == 1)
        .ok_or_else(|| failure("layout-mismatch", "invalid procfs process state"))?;
    identity(
        pid,
        parent,
        micros,
        1_000_000.0 / hz as f64,
        Some(since_boot),
        group_exited(state, fields.get(17).copied())?,
    )
    .map(Some)
}

fn stat_fields(pid: u32, stat: &[u8]) -> Result<Vec<&str>> {
    let prefix = format!("{pid} (");
    let end = stat
        .iter()
        .rposition(|byte| *byte == b')')
        .ok_or_else(|| failure("layout-mismatch", "invalid procfs comm field"))?;
    if !stat.starts_with(prefix.as_bytes()) || end < prefix.len() - 1 {
        return Err(failure("layout-mismatch", "procfs PID does not match"));
    }
    let numeric = std::str::from_utf8(&stat[end + 1..])
        .map_err(|_| failure("layout-mismatch", "invalid procfs numeric fields"))?;
    Ok(numeric.split_whitespace().collect())
}

fn birth_ticks(fields: &[&str]) -> Result<u64> {
    fields
        .get(19)
        .and_then(|v| v.parse().ok())
        .ok_or_else(|| failure("layout-mismatch", "invalid procfs start ticks"))
}

#[cfg(test)]
mod tests {
    use super::{
        birth_micros, boot_epoch_lower, clock_sample_bounds, group_exited, mount_permissive,
    };

    #[test]
    fn rounds_epoch_after_combining_clock_and_birth_tick() {
        assert_eq!(birth_micros(1, 1024, 437), (976, 976));
        assert_eq!(birth_micros(1, 1024, 438), (977, 976));
        assert_eq!(birth_micros(1, 1024, -976_562), (0, 976));
        assert_eq!(birth_micros(1, 1024, -976_563), (-1, 976));
        assert_eq!(birth_micros(1, 3, 667), (333_334, 333_333));
        assert_eq!(birth_micros(1, 100, 999), (10_000, 10_000));
        let wide = i128::from(u64::MAX) * 1_000_000;
        assert_eq!(birth_micros(u64::MAX, 1, 0), (wide, wide));
    }

    #[test]
    fn distinguishes_a_detached_group_from_a_non_leader() {
        let leader = |bytes: &[u8]| super::is_group_leader(bytes, 9);
        assert!(leader(b"Pid:\t9\nTgid:\t9\n").unwrap());
        assert!(!leader(b"Pid:\t9\nTgid:\t8\n").unwrap());
        assert!(
            leader(b"Pid:\t9\nTgid:\t0\n")
                .unwrap_err()
                .reason
                .starts_with("incomplete:")
        );
        for fields in [
            "Pid: 8\nTgid: 9",
            "Pid: 9",
            "Pid: 9\nTgid: -1",
            "Pid: 9\nTgid: +9",
        ] {
            assert!(
                leader(fields.as_bytes())
                    .unwrap_err()
                    .reason
                    .starts_with("layout-mismatch:")
            );
        }
    }

    #[test]
    fn finds_visibility_options_in_non_utf8_mount_tables() {
        let table = b"12 1 0:1 / /other rw - tmpfs f\xff rw\n13 1 0:2 / /proc rw - proc p\xff rw,hidepid=off\n14 1 0:3 / /hidden rw - proc proc rw,hidepid=2";
        assert!(mount_permissive(table, b"13"));
        assert!(!mount_permissive(table, b"12"));
        assert!(!mount_permissive(table, b"14"));
        assert!(!mount_permissive(table, b"15"));
    }

    #[test]
    fn classifies_group_exit_and_teardown_observations() {
        assert!(group_exited("Z", Some("1")).unwrap());
        assert!(!group_exited("Z", Some("2")).unwrap());
        assert!(!group_exited("R", Some("1")).unwrap());
        assert!(
            group_exited("Z", Some("0"))
                .unwrap_err()
                .reason
                .starts_with("incomplete:")
        );
        for invalid in [None, Some("bad"), Some("-1")] {
            assert!(
                group_exited("Z", invalid)
                    .unwrap_err()
                    .reason
                    .starts_with("layout-mismatch:")
            );
        }
    }

    #[test]
    fn intersects_tight_clock_brackets() {
        assert_eq!(boot_epoch_lower((100, 200), (150, 250), 100).unwrap(), 150);
        assert!(boot_epoch_lower((100, 200), (201, 300), 100).is_err());
    }

    #[test]
    fn rejects_a_clock_step_hidden_by_the_intersection() {
        let tight = (100, 200);
        let stepped = (100, 1_000_000_100);
        assert!(boot_epoch_lower(tight, stepped, 100).is_err());
        assert!(boot_epoch_lower(stepped, tight, 100).is_err());
    }

    #[test]
    fn rejects_a_backward_step_cancelling_elapsed_realtime() {
        let first = clock_sample_bounds(0, 1_000_000_100, 200).unwrap();
        // A 1 s pause with a 1 s backward realtime step must still measure
        // as a wide sample, even though realtime barely advanced.
        let paused = clock_sample_bounds(300, 1_000_000_101, 1_000_000_300).unwrap();
        assert!(boot_epoch_lower(first, paused, 100).is_err());
        assert!(clock_sample_bounds(200, 1_000_000_100, 100).is_err());
    }
}
