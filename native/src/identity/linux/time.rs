use crate::error::{failure, io};
use crate::procfs::{View, link_bytes, observation_error, open_at, read_entry};
use napi::Result;
use std::ffi::CString;
use std::sync::OnceLock;

fn offset_from(record: &[u8]) -> Option<i128> {
    let mut rows = record.split(|&c| c == b'\n').filter_map(|line| {
        let mut fields = line
            .split(|c| c.is_ascii_whitespace())
            .filter(|s| !s.is_empty());
        (fields.next()? == b"boottime").then_some(fields)
    });
    let mut fields = rows.next()?;
    let number = |s| std::str::from_utf8(s).ok()?.parse::<i64>().ok();
    let sec = number(fields.next()?)?;
    let ns = number(fields.next()?)?;
    if !(0..1_000_000_000).contains(&ns) || fields.next().is_some() || rows.next().is_some() {
        return None;
    }
    let offset = i128::from(sec) * 1_000_000_000 + i128::from(ns);
    i64::try_from(offset).ok().map(i128::from)
}

pub(super) fn boottime_offset(root: &View) -> Result<i128> {
    // /proc/<tid>/timens_offsets observes this thread's namespace for children.
    // /proc/thread-self/ is a task subdirectory and lacks that file.
    let tid = unsafe { libc::syscall(libc::SYS_gettid) };
    if tid < 0 {
        return Err(io(std::io::Error::last_os_error()));
    }
    let name = CString::new(tid.to_string()).expect("decimal TID");
    let dir = open_at(
        root,
        root,
        &name,
        libc::O_PATH | libc::O_DIRECTORY | libc::O_NOFOLLOW,
    )
    .map_err(observation_error)?;
    let link = |path| open_at(root, &dir, path, libc::O_PATH | libc::O_NOFOLLOW);
    let current = match link(c"ns/time") {
        Ok(link) => link,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(0),
        Err(e) => return Err(observation_error(e)),
    };
    let children = link(c"ns/time_for_children").map_err(observation_error)?;
    let (mut a, mut b) = ([0; 64], [0; 64]);
    if link_bytes(&current, &mut a).map_err(observation_error)?
        != link_bytes(&children, &mut b).map_err(observation_error)?
    {
        return Err(failure(
            "incomplete",
            "time namespace offsets describe a different namespace",
        ));
    }
    let record = read_entry(root, &dir, c"timens_offsets").map_err(observation_error)?;
    offset_from(&record)
        .ok_or_else(|| failure("layout-mismatch", "invalid boottime namespace offset"))
}

// The time namespace ABI predates virtualization of /proc/<pid>/stat.
// A newly created task's host birth is bracketed by the caller's pre-spawn
// clock and the new task's first reading. Establish the kernel convention
// from those observations, independent of release strings and backports.
pub(super) fn stat_uses_namespace(hz: u64, offset: i128) -> Result<bool> {
    static SHIFTED: OnceLock<bool> = OnceLock::new();
    if let Some(&value) = SHIFTED.get() {
        return Ok(value);
    }
    let unknown = || failure("incomplete", "cannot distinguish the procfs birth clock");
    if hz == 0 || 1_000_000_000 % hz != 0 {
        return Err(unknown());
    }
    let before = super::clock_nanos(libc::CLOCK_BOOTTIME)?;
    let (ticks, after) = std::thread::Builder::new()
        .spawn(|| -> Result<_> {
            let after = super::clock_nanos(libc::CLOCK_BOOTTIME)?;
            let root = crate::procfs::root()?;
            let tid = unsafe { libc::syscall(libc::SYS_gettid) };
            if tid < 0 {
                return Err(io(std::io::Error::last_os_error()));
            }
            let stat = read_entry(&root, &root, c"thread-self/stat").map_err(observation_error)?;
            Ok((
                super::birth_ticks(&super::stat_fields(tid as u32, &stat)?)?,
                after,
            ))
        })
        .map_err(|_| unknown())?
        .join()
        .map_err(|_| unknown())??;
    let shifted = classify(ticks, hz, offset, before, after).ok_or_else(unknown)?;
    // Do not hold a process-global initialization lock while spawning.
    Ok(*SHIFTED.get_or_init(|| shifted))
}

fn classify(ticks: u64, hz: u64, offset: i128, before: i128, after: i128) -> Option<bool> {
    let tick = i128::from(1_000_000_000 / hz);
    let fits = |delta: i128| {
        (before - delta).div_euclid(tick) <= i128::from(ticks)
            && i128::from(ticks) <= (after - delta).div_euclid(tick)
    };
    match (fits(0), fits(offset)) {
        (true, false) => Some(true),
        (false, true) => Some(false),
        _ => None,
    }
}

pub(super) fn host_ticks(ticks: u64, hz: u64, offset: i128, now: i128) -> Result<u64> {
    if offset == 0 {
        return Ok(ticks);
    }
    let ambiguous = || {
        failure(
            "incomplete",
            "cannot distinguish host birth tick in this time namespace",
        )
    };
    if hz == 0 || 1_000_000_000 % hz != 0 {
        return Err(ambiguous());
    }
    let tick = i128::from(1_000_000_000 / hz);
    let modulus = 1i128 << 64;
    let low = i128::from(ticks) * tick;
    let high = (low + tick - 1).min(modulus - 1);
    if low > high {
        return Err(failure("layout-mismatch", "invalid namespace birth ticks"));
    }
    // The kernel adds the signed offset in u64 nanoseconds before quantizing.
    // Propagate that complete bin back to the host clock, including wraparound.
    // Only times between host boot and the final observation can name this task.
    let mut answer = None;
    for carry in [-modulus, 0, modulus] {
        let first = (low - offset + carry).max(0);
        let last = (high - offset + carry).min(now - offset).min(modulus - 1);
        if first > last {
            continue;
        }
        let first_tick = (first / tick) as u64;
        if first / tick != last / tick || answer.is_some_and(|n| n != first_tick) {
            return Err(ambiguous());
        }
        answer = Some(first_tick);
    }
    answer.ok_or_else(ambiguous)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_signed_normalized_offsets() {
        assert_eq!(
            offset_from(b"monotonic 1 0\nboottime -1 500000000\n"),
            Some(-500000000)
        );
        for record in [
            &b"monotonic 1 0"[..],
            b"boottime 0 -1",
            b"boottime 1 1000000000",
            b"boottime 0 0\nboottime 0 1",
        ] {
            assert_eq!(offset_from(record), None);
        }
    }

    #[test]
    fn classifies_only_disjoint_fresh_birth_observations() {
        let tick = 10_000_000;
        for offset in [2 * tick, -2 * tick] {
            assert_eq!(
                classify(10, 100, offset, 10 * tick, 11 * tick - 1),
                Some(true)
            );
            assert_eq!(
                classify(
                    (10 - offset / tick) as u64,
                    100,
                    offset,
                    10 * tick,
                    11 * tick - 1
                ),
                Some(false)
            );
        }
        assert_eq!(classify(10, 100, 1, 10 * tick + 1, 11 * tick - 1), None);
        assert_eq!(classify(20, 100, 2 * tick, 10 * tick, 13 * tick), None);
        assert_eq!(classify(10, 100, 2 * tick, 10 * tick, 13 * tick), None);
    }

    #[test]
    fn accepts_only_a_unique_host_tick() {
        let tick = 10_000_000;
        assert_eq!(host_ticks(23, 100, 20 * tick, 50 * tick).unwrap(), 3);
        assert_eq!(host_ticks(3, 100, -20 * tick, 50 * tick).unwrap(), 23);
        assert!(
            host_ticks(23, 100, 1, 50 * tick)
                .unwrap_err()
                .reason
                .starts_with("incomplete:")
        );
        // A target born in the first tick may predate a negative virtual origin.
        let wrapped = (1i128 << 64) - tick;
        assert_eq!(
            host_ticks((wrapped / tick) as u64, 100, -tick, 50 * tick).unwrap(),
            0
        );
        assert!(
            host_ticks(
                ((wrapped - 2 * tick) / tick) as u64,
                100,
                -10 * tick,
                50 * tick
            )
            .is_err()
        );
    }
}
