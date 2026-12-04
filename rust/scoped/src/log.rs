//! Tiny logger with Python logging format: "HH:MM:SS LEVEL   scoped: msg".
use std::sync::atomic::{AtomicBool, Ordering};

pub static VERBOSE: AtomicBool = AtomicBool::new(false);

pub fn stamp() -> String {
    unsafe {
        let t = libc::time(std::ptr::null_mut());
        let mut tm: libc::tm = std::mem::zeroed();
        #[cfg(unix)]
        libc::localtime_r(&t, &mut tm);
        #[cfg(windows)]
        libc::localtime_s(&mut tm, &t);
        format!("{:02}:{:02}:{:02}", tm.tm_hour, tm.tm_min, tm.tm_sec)
    }
}

pub fn emit(level: &str, msg: std::fmt::Arguments) {
    if level == "DEBUG" && !VERBOSE.load(Ordering::Relaxed) {
        return;
    }
    eprintln!("{} {:<7} scoped: {}", stamp(), level, msg);
}

#[macro_export]
macro_rules! info { ($($a:tt)*) => { $crate::log::emit("INFO", format_args!($($a)*)) } }
#[macro_export]
macro_rules! warn_ { ($($a:tt)*) => { $crate::log::emit("WARNING", format_args!($($a)*)) } }
#[macro_export]
macro_rules! error_ { ($($a:tt)*) => { $crate::log::emit("ERROR", format_args!($($a)*)) } }
#[macro_export]
macro_rules! debug_ { ($($a:tt)*) => { $crate::log::emit("DEBUG", format_args!($($a)*)) } }
