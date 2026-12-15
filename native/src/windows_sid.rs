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
    use super::token_sid;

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
