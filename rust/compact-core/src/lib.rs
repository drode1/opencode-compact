#![forbid(unsafe_code)]

//! Pure compaction policy shared by the JavaScript OpenCode adapter.
//!
//! This crate has no OpenCode, file-system, network, or UI dependency. The
//! JavaScript plugin remains the compatibility boundary until OpenCode exposes
//! a supported native plugin ABI.

/// Measured context usage and the optional retry cooldown boundary.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct UsageMeasurement {
    pub used: Option<u64>,
    pub window: Option<u64>,
    pub baseline: u64,
    pub retry_after: Option<u64>,
}

impl UsageMeasurement {
    pub const fn unknown() -> Self {
        Self {
            used: None,
            window: None,
            baseline: 0,
            retry_after: None,
        }
    }

    pub const fn measured(used: u64, window: u64) -> Self {
        Self {
            used: Some(used),
            window: Some(window),
            baseline: 0,
            retry_after: None,
        }
    }

    pub const fn with_baseline(mut self, baseline: u64) -> Self {
        self.baseline = baseline;
        self
    }

    pub const fn with_retry_after(mut self, retry_after: u64) -> Self {
        self.retry_after = Some(retry_after);
        self
    }

    fn valid(self) -> Option<(u64, u64)> {
        match (self.used, self.window) {
            (Some(used), Some(window)) if window > 0 => Some((used, window)),
            _ => None,
        }
    }

    fn retry_ready(self, used: u64) -> bool {
        self.retry_after
            .is_none_or(|retry_after| used >= retry_after)
    }
}

/// Returns the inclusive integer threshold for a percentage of a window.
pub const fn window_threshold(window: u64, percent: u64) -> u64 {
    window.saturating_mul(percent).saturating_add(99) / 100
}

/// Growth required by an explicit stage compaction.
pub const fn stage_growth_required(window: u64) -> u64 {
    window_threshold(window, 15)
}

/// Whether idle compaction may run: 55% used and 30% measured growth.
pub fn idle_eligible(measurement: UsageMeasurement) -> bool {
    let Some((used, window)) = measurement.valid() else {
        return false;
    };
    used >= window_threshold(window, 55)
        && used.saturating_sub(measurement.baseline) >= window_threshold(window, 30)
        && measurement.retry_ready(used)
}

/// Whether an explicit stage marker may compact after measurable growth.
pub fn stage_eligible(measurement: UsageMeasurement) -> bool {
    let Some((used, window)) = measurement.valid() else {
        return false;
    };
    used >= window_threshold(window, 30)
        && used.saturating_sub(measurement.baseline) >= stage_growth_required(window)
        && measurement.retry_ready(used)
}

fn safe_session_id(session_id: &str) -> String {
    session_id
        .encode_utf16()
        .map(|unit| {
            if (b'a' as u16..=b'z' as u16).contains(&unit)
                || (b'A' as u16..=b'Z' as u16).contains(&unit)
                || (b'0' as u16..=b'9' as u16).contains(&unit)
                || unit == b'_' as u16
                || unit == b'-' as u16
            {
                unit as u8 as char
            } else {
                '_'
            }
        })
        .collect()
}

/// Stable inbox ID for one session, generation, and attempt.
pub fn compact_id(session_id: &str, generation: u64, attempt: u64) -> String {
    format!(
        "msg_compactauto_{}_g{generation}_a{attempt}",
        safe_session_id(session_id)
    )
}

/// Stable inbox ID for the synthetic continuation after stage compaction.
pub fn stage_continuation_id(session_id: &str, generation: u64) -> String {
    format!(
        "msg_compactauto_{}_g{generation}_continue",
        safe_session_id(session_id)
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn idle_threshold_has_inclusive_usage_and_growth_boundaries() {
        assert!(!idle_eligible(UsageMeasurement::measured(5_499, 10_000)));
        assert!(idle_eligible(UsageMeasurement::measured(5_500, 10_000)));
        assert!(!idle_eligible(
            UsageMeasurement::measured(8_000, 10_000).with_baseline(5_001)
        ));
        assert!(idle_eligible(
            UsageMeasurement::measured(8_000, 10_000).with_baseline(5_000)
        ));
        assert!(!idle_eligible(UsageMeasurement::measured(109_999, 200_000)));
        assert!(idle_eligible(UsageMeasurement::measured(110_000, 200_000)));
    }

    #[test]
    fn stage_threshold_has_inclusive_usage_and_growth_boundaries() {
        assert!(!stage_eligible(UsageMeasurement::measured(2_999, 10_000)));
        assert!(stage_eligible(UsageMeasurement::measured(3_000, 10_000)));
        assert!(!stage_eligible(
            UsageMeasurement::measured(5_000, 10_000).with_baseline(3_501)
        ));
        assert!(stage_eligible(
            UsageMeasurement::measured(5_000, 10_000).with_baseline(3_500)
        ));
        assert_eq!(stage_growth_required(200_000), 30_000);
        assert!(!stage_eligible(
            UsageMeasurement::measured(90_000, 200_000).with_baseline(60_001)
        ));
        assert!(stage_eligible(
            UsageMeasurement::measured(90_000, 200_000).with_baseline(60_000)
        ));
    }

    #[test]
    fn unknown_invalid_and_cooldown_measurements_never_pass() {
        assert!(!idle_eligible(UsageMeasurement::unknown()));
        assert!(!stage_eligible(UsageMeasurement::unknown()));
        assert!(!idle_eligible(UsageMeasurement::measured(6_000, 0)));
        assert!(!stage_eligible(UsageMeasurement::measured(6_000, 0)));
        assert!(!idle_eligible(
            UsageMeasurement::measured(6_000, 10_000).with_retry_after(6_501)
        ));
        assert!(!stage_eligible(
            UsageMeasurement::measured(6_000, 10_000).with_retry_after(6_501)
        ));
        assert!(stage_eligible(
            UsageMeasurement::measured(6_500, 10_000).with_retry_after(6_500)
        ));
    }

    #[test]
    fn ids_are_stable_and_sanitize_utf16_code_units_like_javascript() {
        let id = compact_id("ses-test-123", 4, 2);
        assert_eq!(id, "msg_compactauto_ses-test-123_g4_a2");
        assert_eq!(compact_id("ses-test-123", 4, 2), id);
        assert_ne!(compact_id("ses-test-123", 5, 2), id);
        assert_ne!(compact_id("ses-test-123", 4, 3), id);
        assert_eq!(compact_id("a😀b", 0, 1), "msg_compactauto_a__b_g0_a1");
        assert_eq!(
            stage_continuation_id("session", 7),
            "msg_compactauto_session_g7_continue"
        );
    }
}
