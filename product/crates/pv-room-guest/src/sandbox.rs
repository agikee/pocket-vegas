//! Minimal OS-level sandbox installation for `pv-room-guest`.
//! All `unsafe` OS syscall FFI in the entire workspace is isolated to this module.
#![allow(unsafe_code)]

use std::mem::MaybeUninit;

/// Returns current process maximum resident set size in bytes without touching the filesystem.
pub fn current_rss_bytes() -> u64 {
    let mut usage = MaybeUninit::<libc::rusage>::zeroed();
    let rc = unsafe { libc::getrusage(libc::RUSAGE_SELF, usage.as_mut_ptr()) };
    if rc != 0 {
        return 1;
    }
    let ru = unsafe { usage.assume_init() };
    let raw = ru.ru_maxrss.max(1) as u64;
    #[cfg(target_os = "macos")]
    {
        raw
    }
    #[cfg(not(target_os = "macos"))]
    {
        // Linux reports ru_maxrss in KiB.
        raw.saturating_mul(1024)
    }
}

/// Phase 1: Process-wide hardening installed BEFORE spawning the watchdog thread so every thread
/// inherits `RLIMIT_CORE=0`, `PR_SET_DUMPABLE=0`, `PR_SET_NO_NEW_PRIVS`, and the empty Landlock
/// filesystem ruleset (or `PT_DENY_ATTACH` on macOS).
pub fn install_pre_thread_hardening() -> Result<(), String> {
    let zero_limit = libc::rlimit {
        rlim_cur: 0,
        rlim_max: 0,
    };
    if unsafe { libc::setrlimit(libc::RLIMIT_CORE, &zero_limit) } != 0 {
        return Err("Failed to set RLIMIT_CORE=0".to_string());
    }

    #[cfg(target_os = "macos")]
    {
        // PT_DENY_ATTACH = 31 on Darwin; prevents ptrace attachment to live room memory.
        const PT_DENY_ATTACH: libc::c_int = 31;
        unsafe {
            libc::ptrace(PT_DENY_ATTACH, 0, std::ptr::null_mut(), 0);
        }
        Ok(())
    }

    #[cfg(target_os = "linux")]
    {
        linux::install_pre_thread()
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        Err("Unsupported room host platform".to_string())
    }
}

/// Phase 2: Strict syscall allowlist (default `SECCOMP_RET_KILL_PROCESS`) applied across all
/// threads via `SECCOMP_FILTER_FLAG_TSYNC` on Linux. On macOS, network and filesystem
/// confinement is enforced by the supervisor launching via `/usr/bin/sandbox-exec`.
pub fn install_seccomp_allowlist() -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        linux::install_seccomp_allowlist()
    }

    #[cfg(not(target_os = "linux"))]
    {
        Ok(())
    }
}

/// Invokes a syscall intentionally excluded from the strict Linux seccomp allowlist
/// (`SYS_getuid`). Used solely by `--selftest-seccomp-kill` to verify `SECCOMP_RET_KILL_PROCESS`
/// immediately terminates the process with `SIGSYS`.
#[cfg(target_os = "linux")]
pub fn probe_disallowed_syscall() -> i64 {
    unsafe { libc::syscall(libc::SYS_getuid) }
}

#[cfg(target_os = "linux")]
mod linux {
    use std::mem;

    #[repr(C)]
    struct SockFilter {
        code: u16,
        jt: u8,
        jf: u8,
        k: u32,
    }

    #[repr(C)]
    struct SockFprog {
        len: u16,
        filter: *const SockFilter,
    }

    #[repr(C)]
    struct LandlockRulesetAttr {
        handled_access_fs: u64,
    }

    const BPF_LD: u16 = 0x00;
    const BPF_W: u16 = 0x00;
    const BPF_ABS: u16 = 0x20;
    const BPF_JMP: u16 = 0x05;
    const BPF_JEQ: u16 = 0x10;
    #[cfg(target_arch = "x86_64")]
    const BPF_JGE: u16 = 0x30;
    const BPF_K: u16 = 0x00;
    const BPF_RET: u16 = 0x06;

    const SECCOMP_RET_KILL_PROCESS: u32 = 0x8000_0000;
    const SECCOMP_RET_ERRNO: u32 = 0x0005_0000;
    const SECCOMP_RET_ALLOW: u32 = 0x7fff_0000;
    const SECCOMP_SET_MODE_FILTER: libc::c_ulong = 1;
    const SECCOMP_FILTER_FLAG_TSYNC: libc::c_ulong = 1;
    const SECCOMP_MODE_FILTER: libc::c_ulong = 2;

    const OFFSET_NR: u32 = 0;
    const OFFSET_ARCH: u32 = 4;

    #[cfg(target_arch = "x86_64")]
    const AUDIT_ARCH: u32 = 0xc000_003e;
    #[cfg(target_arch = "aarch64")]
    const AUDIT_ARCH: u32 = 0xc000_00b7;

    fn stmt(code: u16, k: u32) -> SockFilter {
        SockFilter {
            code,
            jt: 0,
            jf: 0,
            k,
        }
    }

    fn jump(code: u16, k: u32, jt: u8, jf: u8) -> SockFilter {
        SockFilter { code, jt, jf, k }
    }

    fn install_landlock() {
        // Landlock ABI v1 access bits (bits 0..=12): deny ALL filesystem operations after startup.
        const LANDLOCK_ACCESS_FS_ALL_V1: u64 = (1 << 13) - 1;
        let attr = LandlockRulesetAttr {
            handled_access_fs: LANDLOCK_ACCESS_FS_ALL_V1,
        };
        let fd = unsafe {
            libc::syscall(
                libc::SYS_landlock_create_ruleset,
                &attr as *const LandlockRulesetAttr,
                mem::size_of::<LandlockRulesetAttr>(),
                0u32,
            )
        };
        if fd >= 0 {
            let _ =
                unsafe { libc::syscall(libc::SYS_landlock_restrict_self, fd as libc::c_int, 0u32) };
            unsafe {
                libc::close(fd as libc::c_int);
            }
        }
    }

    pub fn install_pre_thread() -> Result<(), String> {
        if unsafe { libc::prctl(libc::PR_SET_DUMPABLE, 0, 0, 0, 0) } != 0 {
            return Err("prctl(PR_SET_DUMPABLE) failed".to_string());
        }
        if unsafe { libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) } != 0 {
            return Err("prctl(PR_SET_NO_NEW_PRIVS) failed".to_string());
        }
        install_landlock();
        Ok(())
    }

    pub fn install_seccomp_allowlist() -> Result<(), String> {
        let deny_eperm = SECCOMP_RET_ERRNO | (libc::EPERM as u32);
        let mut rules = vec![
            stmt(BPF_LD | BPF_W | BPF_ABS, OFFSET_ARCH),
            jump(BPF_JMP | BPF_JEQ | BPF_K, AUDIT_ARCH, 1, 0),
            stmt(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
            stmt(BPF_LD | BPF_W | BPF_ABS, OFFSET_NR),
        ];

        #[cfg(target_arch = "x86_64")]
        {
            // Disallow x32 ABI syscalls.
            rules.push(jump(BPF_JMP | BPF_JGE | BPF_K, 0x4000_0000, 0, 1));
            rules.push(stmt(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS));
        }

        // Return EPERM deterministically for socket/open probes so --selftest verifies both
        // network and filesystem denial cleanly without triggering SIGSYS; every other unlisted
        // syscall (clone, clone3, fork, execve, connect, io_uring_setup, ptrace, ...) kills
        // the entire process via SECCOMP_RET_KILL_PROCESS.
        #[cfg(target_arch = "x86_64")]
        let soft_denied: &[libc::c_long] = &[libc::SYS_socket, libc::SYS_openat, libc::SYS_open];
        #[cfg(not(target_arch = "x86_64"))]
        let soft_denied: &[libc::c_long] = &[libc::SYS_socket, libc::SYS_openat];

        for &nr in soft_denied {
            rules.push(jump(BPF_JMP | BPF_JEQ | BPF_K, nr as u32, 0, 1));
            rules.push(stmt(BPF_RET | BPF_K, deny_eperm));
        }

        // Minimal strict syscall allowlist required for the stdio JSON room loop, allocator,
        // RSS query, watchdog futex wait, and clean/panic exit.
        let allowed: &[libc::c_long] = &[
            libc::SYS_read,
            libc::SYS_readv,
            libc::SYS_write,
            libc::SYS_writev,
            libc::SYS_close,
            libc::SYS_fstat,
            libc::SYS_lseek,
            libc::SYS_brk,
            libc::SYS_mmap,
            libc::SYS_munmap,
            libc::SYS_mremap,
            libc::SYS_mprotect,
            libc::SYS_madvise,
            libc::SYS_futex,
            libc::SYS_clock_gettime,
            libc::SYS_clock_nanosleep,
            libc::SYS_nanosleep,
            libc::SYS_sched_yield,
            libc::SYS_getrusage,
            libc::SYS_getrandom,
            libc::SYS_rt_sigreturn,
            libc::SYS_rt_sigprocmask,
            libc::SYS_rt_sigaction,
            libc::SYS_sigaltstack,
            libc::SYS_restart_syscall,
            libc::SYS_getpid,
            libc::SYS_gettid,
            libc::SYS_tgkill,
            libc::SYS_exit,
            libc::SYS_exit_group,
        ];
        for &nr in allowed {
            rules.push(jump(BPF_JMP | BPF_JEQ | BPF_K, nr as u32, 0, 1));
            rules.push(stmt(BPF_RET | BPF_K, SECCOMP_RET_ALLOW));
        }

        // Default action: kill the entire process immediately on any non-allowlisted syscall.
        rules.push(stmt(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS));

        let prog = SockFprog {
            len: rules.len() as u16,
            filter: rules.as_ptr(),
        };
        let rc = unsafe {
            libc::syscall(
                libc::SYS_seccomp,
                SECCOMP_SET_MODE_FILTER,
                SECCOMP_FILTER_FLAG_TSYNC,
                &prog as *const SockFprog,
            )
        };
        if rc != 0 {
            let err = std::io::Error::last_os_error();
            if err.raw_os_error() == Some(libc::ENOSYS) {
                if unsafe {
                    libc::prctl(
                        libc::PR_SET_SECCOMP,
                        SECCOMP_MODE_FILTER,
                        &prog as *const SockFprog,
                    )
                } != 0
                {
                    return Err("prctl(PR_SET_SECCOMP) failed".to_string());
                }
            } else {
                return Err(format!("seccomp(TSYNC) failed: {err}"));
            }
        }
        Ok(())
    }
}
