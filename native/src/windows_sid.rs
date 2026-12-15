#[cfg(windows)]
pub(crate) fn information_size(
    token: windows_sys::Win32::Foundation::HANDLE,
    class: windows_sys::Win32::Security::TOKEN_INFORMATION_CLASS,
    header_size: usize,
    label: &str,
) -> napi::Result<u32> {
    use windows_sys::Win32::Foundation::{
        ERROR_ACCESS_DENIED, ERROR_INSUFFICIENT_BUFFER, GetLastError,
    };
    use windows_sys::Win32::Security::GetTokenInformation;

    let mut length = 0;
    let ok = unsafe { GetTokenInformation(token, class, std::ptr::null_mut(), 0, &mut length) };
    checked_probe_size(ok != 0, length, header_size, || {
        let code = unsafe { GetLastError() };
        if code == ERROR_INSUFFICIENT_BUFFER {
            Ok(())
        } else {
            Err(crate::error::failure(
                if code == ERROR_ACCESS_DENIED {
                    "access-denied"
                } else {
                    "operation-failed"
                },
                format!("GetTokenInformation({label}) size failed (Win32 {code})"),
            ))
        }
    })
}

fn checked_probe_size(
    succeeded: bool,
    length: u32,
    header_size: usize,
    check_failure: impl FnOnce() -> napi::Result<()>,
) -> napi::Result<u32> {
    if succeeded {
        return Err(crate::error::failure(
            "layout-mismatch",
            "token size probe succeeded without a buffer",
        ));
    }
    check_failure()?;
    if (length as usize) < header_size || length > 65536 {
        return Err(crate::error::failure(
            "layout-mismatch",
            "invalid token information size",
        ));
    }
    Ok(length)
}

/// Locate a SID inside the bytes returned by GetTokenInformation. Both callers
/// supply word-aligned storage and an offset from its start.
pub(crate) fn token_sid(bytes: &[u8], offset: usize, header_size: usize) -> Option<&[u8]> {
    if offset < header_size || !offset.is_multiple_of(4) {
        return None;
    }
    let tail = bytes.get(offset..)?;
    let header = tail.get(..8)?;
    if header[0] != 1 || header[1] > 15 {
        return None;
    }
    tail.get(..8 + 4 * usize::from(header[1]))
}

#[cfg(test)]
mod tests {
    use super::{checked_probe_size, token_sid};

    #[test]
    fn probe_success_never_reads_a_stale_last_error() {
        let result = checked_probe_size(true, 32, 8, || {
            panic!("last error belongs to an earlier call")
        });
        assert!(result.unwrap_err().reason.starts_with("layout-mismatch:"));
        let denied = checked_probe_size(false, 0, 8, || {
            Err(crate::error::failure("access-denied", "denied"))
        });
        assert!(denied.unwrap_err().reason.starts_with("access-denied:"));
        for length in [7, 8, 65536, 65537] {
            assert_eq!(
                checked_probe_size(false, length, 8, || Ok(())).is_ok(),
                (8..=65536).contains(&length)
            );
        }
    }

    #[test]
    fn requires_an_aligned_sid_after_the_token_header() {
        for header in [8, 16] {
            for offset in [0, 4, 8, 9, 12, 16, 17, 20] {
                let mut bytes = [0; 32];
                bytes[offset] = 1;
                bytes[offset + 1] = 1;
                let valid = offset >= header && offset % 4 == 0;
                assert_eq!(token_sid(&bytes, offset, header).is_some(), valid);
                assert!(token_sid(&bytes[..offset + 11], offset, header).is_none());
            }
        }
    }
}
