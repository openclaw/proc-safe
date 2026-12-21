#[cfg(target_os = "macos")]
mod darwin;
#[cfg(target_os = "linux")]
mod diagnostics;
mod error;
mod identity;
#[cfg(any(target_os = "macos", target_os = "linux", windows))]
mod inspect;
#[cfg(target_os = "linux")]
mod procfs;
#[cfg(target_os = "linux")]
mod reaper;
#[cfg(target_os = "linux")]
mod systemd;
#[cfg(any(target_os = "linux", target_os = "windows"))]
mod test_support;
#[cfg(windows)]
mod windows;
#[cfg(windows)]
mod windows_job;
#[cfg(any(windows, test))]
mod windows_sid;
#[cfg(windows)]
mod windows_token;
