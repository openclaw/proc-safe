//! Reads one process's birth and parent from the system process list, without opening the process.
use super::{ProcessIdentity, identity, windows::filetime_micros};
use std::{
    ffi::c_void,
    mem::{size_of, size_of_val},
};
use windows_sys::Win32::Foundation::{STATUS_INFO_LENGTH_MISMATCH, STATUS_SUCCESS};

const SYSTEM_PROCESS_INFORMATION: u32 = 5;
/// 64-bit sizes of a process record header and of each thread record that follows it.
const HEADER_BYTES: usize = 256;
const THREAD_BYTES: usize = 80;
/// Room for processes and threads that start between the size query and the read.
const GROWTH_BYTES: usize = 256 << 10;
const MAX_BYTES: usize = 64 << 20;

#[link(name = "ntdll")]
unsafe extern "system" {
    fn NtQuerySystemInformation(
        class: u32,
        info: *mut c_void,
        length: u32,
        actual: *mut u32,
    ) -> i32;
}

/// Fixed prefix of a SystemProcessInformation record through the inherited parent PID.
#[repr(C)]
#[derive(Clone, Copy)]
struct Entry {
    next: u32,
    threads: u32,
    private_working_set: i64,
    hard_faults: u32,
    peak_threads: u32,
    cycles: u64,
    created: i64,
    user: i64,
    kernel: i64,
    image_length: u16,
    image_capacity: u16,
    image: usize,
    base_priority: i32,
    pid: usize,
    parent_pid: usize,
}

#[derive(Debug, PartialEq)]
struct Listed {
    created_ticks: u64,
    parent_pid: u32,
    threads: u32,
}

/// Returns the caller's own record, which proves the layout, and the requested one.
/// None means that either is missing or that the list is malformed.
fn select(bytes: &[u8], own_pid: u32, pid: u32) -> Option<(Listed, Listed)> {
    let mut own = None;
    let mut selected = None;
    let mut offset = 0usize;
    loop {
        let record = bytes.get(offset..)?;
        if record.len() < HEADER_BYTES {
            return None;
        }
        // The header covers the whole integer-only prefix; the read needs no alignment.
        let entry = unsafe { record.as_ptr().cast::<Entry>().read_unaligned() };
        let span = match entry.next as usize {
            0 => record.len(),
            next => next,
        };
        let required = (entry.threads as usize)
            .checked_mul(THREAD_BYTES)?
            .checked_add(HEADER_BYTES)?;
        if span < required || span > record.len() {
            return None;
        }
        for (wanted, slot) in [(own_pid, &mut own), (pid, &mut selected)] {
            if entry.pid != wanted as usize {
                continue;
            }
            if entry.created < 0 || entry.parent_pid > u32::MAX as usize {
                return None;
            }
            let listed = Listed {
                created_ticks: entry.created as u64,
                parent_pid: entry.parent_pid as u32,
                threads: entry.threads,
            };
            if slot.replace(listed).is_some() {
                return None;
            }
        }
        if entry.next == 0 {
            break;
        }
        offset += entry.next as usize;
    }
    Some((own?, selected?))
}

fn query_into(buffer: &mut [u64]) -> (i32, usize) {
    let mut actual = 0;
    let status = unsafe {
        NtQuerySystemInformation(
            SYSTEM_PROCESS_INFORMATION,
            buffer.as_mut_ptr().cast(),
            size_of_val(buffer) as u32,
            &mut actual,
        )
    };
    (status, actual as usize)
}

/// Asks for the size once and reads once. Returns the buffer and its used length, or None when
/// the system refuses the list, memory is short, or the list outgrew the buffer meanwhile.
fn query() -> Option<(Vec<u64>, usize)> {
    let (status, required) = query_into(&mut []);
    if status != STATUS_INFO_LENGTH_MISMATCH || required == 0 || required > MAX_BYTES {
        return None;
    }
    // u64 elements provide the pointer alignment the kernel requires.
    let elements = (required + GROWTH_BYTES).div_ceil(size_of::<u64>());
    let mut storage = Vec::new();
    storage.try_reserve_exact(elements).ok()?;
    storage.resize(elements, 0u64);
    let (status, actual) = query_into(&mut storage);
    (status == STATUS_SUCCESS && actual <= size_of_val(storage.as_slice()))
        .then_some((storage, actual))
}

/// None means the list proves nothing: it is unavailable or malformed, omits the PID, disagrees
/// with the caller's own birth time, or shows no threads, which cannot distinguish an exited
/// process kept by a handle from one still being created.
pub(super) fn read(pid: u32, own_created_ticks: u64) -> Option<ProcessIdentity> {
    let (storage, length) = query()?;
    let bytes = unsafe { std::slice::from_raw_parts(storage.as_ptr().cast::<u8>(), length) };
    let (own, process) = select(bytes, std::process::id(), pid)?;
    if own.created_ticks != own_created_ticks || process.threads == 0 || process.created_ticks == 0
    {
        return None;
    }
    let micros = filetime_micros(process.created_ticks).ok()?;
    identity(pid, process.parent_pid, micros, 1.0, None, false).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    const RECORD_BYTES: usize = HEADER_BYTES + THREAD_BYTES;

    /// A record with one thread.
    fn record(pid: usize, created: i64, next: usize) -> Vec<u8> {
        let mut bytes = vec![0; RECORD_BYTES];
        bytes[..4].copy_from_slice(&(next as u32).to_le_bytes());
        bytes[4..8].copy_from_slice(&1u32.to_le_bytes());
        bytes[32..40].copy_from_slice(&created.to_le_bytes());
        bytes[80..88].copy_from_slice(&pid.to_le_bytes());
        bytes
    }

    fn list(processes: &[(usize, i64)]) -> Vec<u8> {
        let last = processes.len() - 1;
        processes
            .iter()
            .enumerate()
            .flat_map(|(index, (pid, created))| {
                record(*pid, *created, if index == last { 0 } else { RECORD_BYTES })
            })
            .collect()
    }

    #[test]
    fn selects_only_the_requested_process() {
        let (own, selected) = select(&list(&[(8, 10), (12, 20), (16, 30)]), 8, 16).unwrap();
        assert_eq!(own.created_ticks, 10);
        assert_eq!(selected.created_ticks, 30);
    }

    #[test]
    fn rejects_lists_it_cannot_verify() {
        let complete = list(&[(8, 10), (12, 20)]);
        assert!(select(&complete, 8, 12).is_some());
        for bytes in [
            Vec::new(),
            complete[..complete.len() - 1].to_vec(),
            complete[..RECORD_BYTES + size_of::<Entry>()].to_vec(),
            list(&[(8, 10)]),
            list(&[(12, 20)]),
            list(&[(8, 10), (12, 20), (12, 21)]),
            list(&[(8, 10), (12, -1)]),
            [record(12, 20, HEADER_BYTES), record(8, 10, 0)].concat(),
            [record(12, 20, 4096), record(8, 10, 0)].concat(),
        ] {
            assert_eq!(select(&bytes, 8, 12), None);
        }
    }
}
