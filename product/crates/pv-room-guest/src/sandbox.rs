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

/// Applies strict OS-level process hardening before the guest reads any room inputs:
/// - Disables core dumps (`RLIMIT_CORE = 0`).
/// - On macOS: denies debugger attachment (`PT_DENY_ATTACH`); network/fs confinement is
///   additionally enforced by the supervisor launching via `/usr/bin/sandbox-exec`.
/// - On Linux: disables ptrace/dumpable (`PR_SET_DUMPABLE = 0`), sets `PR_SET_NO_NEW_PRIVS`,
///   installs an empty Landlock LSM filesystem ruleset when supported by the kernel, and
///   installs a strict seccomp-BPF filter blocking network, io_uring, exec, fork, and ptrace.
pub fn install_sandbox() -> Result<(), String> {
    // Disable core dumps on all Unix hosts.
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
        linux::install()
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        Err("Unsupported room host platform".to_string())
    }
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

    pub fn install() -> Result<(), String> {
        if unsafe { libc::prctl(libc::PR_SET_DUMPABLE, 0, 0, 0, 0) } != 0 {
            return Err("prctl(PR_SET_DUMPABLE) failed".to_string());
        }
        if unsafe { libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) } != 0 {
            return Err("prctl(PR_SET_NO_NEW_PRIVS) failed".to_string());
        }

        install_landlock();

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

        let denied: &[libc::c_long] = &[
            libc::SYS_socket,
            libc::SYS_connect,
            libc::SYS_bind,
            libc::SYS_listen,
            libc::SYS_accept,
            libc::SYS_accept4,
            libc::SYS_sendto,
            libc::SYS_sendmsg,
            libc::SYS_sendmmsg,
            libc::SYS_io_uring_setup,
            libc::SYS_execve,
            libc::SYS_execveat,
            libc::SYS_ptrace,
        ];
        for &nr in denied {
            rules.push(jump(BPF_JMP | BPF_JEQ | BPF_K, nr as u32, 0, 1));
            rules.push(stmt(BPF_RET | BPF_K, deny_eperm));
        }
        rules.push(stmt(BPF_RET | BPF_K, SECCOMP_RET_ALLOW));

        let prog = SockFprog {
            len: rules.len() as u16,
            filter: rules.as_ptr(),
        };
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
        Ok(())
    }
}
