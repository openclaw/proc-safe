use crate::error::failure;
use napi::Result;
use std::time::{Duration, Instant};

pub(super) struct Budget {
    started: Instant,
    timeout_ms: f64,
}

impl Budget {
    pub(super) fn new(timeout_ms: f64) -> Result<Self> {
        let started = Instant::now();
        if !timeout_ms.is_finite() || timeout_ms <= 0.0 {
            return Err(failure(
                "invalid-argument",
                "timeoutMs must be positive and finite",
            ));
        }
        Ok(Self {
            started,
            timeout_ms,
        })
    }

    pub(super) fn check(&self) -> Result<()> {
        if expired(self.started.elapsed(), self.timeout_ms) {
            return Err(failure("timeout", "process census exceeded timeoutMs"));
        }
        Ok(())
    }
}

fn expired(elapsed: Duration, timeout_ms: f64) -> bool {
    // The caller validated a positive finite timeout. Duration's entire range
    // fits below u128::MAX milliseconds, including when the float cast saturates.
    match elapsed.as_millis().cmp(&(timeout_ms as u128)) {
        std::cmp::Ordering::Less => false,
        std::cmp::Ordering::Greater => true,
        std::cmp::Ordering::Equal => {
            let nanos = elapsed.subsec_nanos() % 1_000_000;
            // One rounding preserves the sign of the difference at a fractional
            // deadline, even if the exact product alone would round to nanos.
            timeout_ms.fract().mul_add(1_000_000.0, -f64::from(nanos)) <= 0.0
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn observes_the_exact_integer_and_fractional_deadlines() {
        let whole = Duration::from_millis(1001);
        assert!(!expired(whole - Duration::from_nanos(1), 1001.0));
        assert!(expired(whole, 1001.0));
        let fraction = Duration::from_nanos(125_000);
        assert!(expired(fraction, 0.125));
        assert!(!expired(fraction, 0.125_f64.next_up()));
        // Binary64 stores 0.1 slightly above one tenth of a millisecond.
        assert!(!expired(Duration::from_nanos(100_000), 0.1));
        assert!(expired(Duration::from_nanos(100_001), 0.1));
        assert!(!expired(Duration::ZERO, f64::from_bits(1)));
        assert!(expired(Duration::from_nanos(1), f64::from_bits(1)));
        assert!(!expired(Duration::MAX, f64::MAX));
    }

    #[test]
    fn validates_the_requested_duration_before_checking_the_clock() {
        for invalid in [-1.0, 0.0, f64::INFINITY, f64::NAN] {
            assert!(Budget::new(invalid).is_err());
        }
        assert!(Budget::new(f64::MAX).unwrap().check().is_ok());
    }
}
