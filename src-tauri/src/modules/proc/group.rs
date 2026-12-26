// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
use std::io;
use std::process::{ChildStderr, ChildStdout, Command, ExitStatus};
use std::sync::Mutex;

use shared_child::SharedChild;

const TERMINATION_GRACE: std::time::Duration = std::time::Duration::from_millis(100);

#[cfg(unix)]
#[derive(PartialEq, Eq)]
enum Termination {
    Running,
    Signalled,
    Finished,
}

pub struct ProcessGroup {
    // Private, because a reap that bypasses `termination` frees the PGID while
    // it can still be signalled.
    child: SharedChild,
    #[cfg(unix)]
    termination: Mutex<Termination>,
    #[cfg(windows)]
    job: Mutex<Option<super::job::ProcessJob>>,
}

impl ProcessGroup {
    pub fn spawn(cmd: &mut Command) -> io::Result<Self> {
        super::hide_console(cmd);
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            unsafe {
                cmd.pre_exec(|| {
                    if libc::setpgid(0, 0) == -1 {
                        return Err(io::Error::last_os_error());
                    }
                    Ok(())
                });
            }
        }
        let child = SharedChild::spawn(cmd)?;
        #[cfg(windows)]
        let job = match super::job::ProcessJob::create_for(child.id()) {
            Ok(job) => Some(job),
            Err(error) => {
                if matches!(child.try_wait(), Ok(Some(_))) {
                    None
                } else {
                    if let Err(e) = child.kill() {
                        log::warn!("could not stop a process without a job object: {e}");
                    }
                    if let Err(e) = child.wait() {
                        log::warn!("could not reap a process without a job object: {e}");
                    }
                    return Err(error);
                }
            }
        };
        Ok(Self {
            child,
            #[cfg(unix)]
            termination: Mutex::new(Termination::Running),
            #[cfg(windows)]
            job: Mutex::new(job),
        })
    }

    pub fn take_stdout(&self) -> Option<ChildStdout> {
        self.child.take_stdout()
    }

    pub fn take_stderr(&self) -> Option<ChildStderr> {
        self.child.take_stderr()
    }

    #[cfg(all(test, unix))]
    fn id(&self) -> libc::pid_t {
        self.child.id() as libc::pid_t
    }

    fn begin_termination(&self) -> bool {
        #[cfg(unix)]
        {
            let mut state = self.termination.lock().unwrap_or_else(|e| e.into_inner());
            if *state == Termination::Running {
                let group = -(self.child.id() as libc::pid_t);
                *state = if unsafe { libc::kill(group, libc::SIGTERM) } == 0 {
                    Termination::Signalled
                } else {
                    Termination::Finished
                };
            }
            *state == Termination::Signalled
        }
        #[cfg(windows)]
        {
            self.job.lock().unwrap_or_else(|e| e.into_inner()).take();
            false
        }
    }

    fn finish_termination(&self) {
        #[cfg(unix)]
        {
            let mut state = self.termination.lock().unwrap_or_else(|e| e.into_inner());
            if *state == Termination::Signalled {
                let group = -(self.child.id() as libc::pid_t);
                unsafe { libc::kill(group, libc::SIGKILL) };
                *state = Termination::Finished;
            }
        }
    }

    pub fn kill(&self) {
        Self::kill_many(&[self]);
    }

    /// Blocks until the leader exits. On Unix it stays an unreaped zombie, so
    /// the kernel cannot reuse its PID or PGID yet.
    pub fn wait_exit(&self) -> io::Result<()> {
        #[cfg(unix)]
        {
            let pid = self.child.id() as libc::id_t;
            loop {
                let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
                let flags = libc::WEXITED | libc::WNOWAIT;
                if unsafe { libc::waitid(libc::P_PID, pid, &mut info, flags) } == 0 {
                    return Ok(());
                }
                let error = io::Error::last_os_error();
                if error.kind() != io::ErrorKind::Interrupted {
                    return Err(error);
                }
            }
        }
        #[cfg(windows)]
        {
            self.child.wait().map(|_| ())
        }
    }

    /// Terminates surviving descendants before the leader is reaped. Call it
    /// from one owner only: a second wait finds no child.
    pub fn wait_and_cleanup(&self) -> io::Result<ExitStatus> {
        self.wait_exit().inspect_err(|_| {
            // Without a waitable leader the PGID may already belong to others.
            #[cfg(unix)]
            {
                *self.termination.lock().unwrap_or_else(|e| e.into_inner()) = Termination::Finished;
            }
        })?;
        if self.begin_termination() {
            if self.has_survivors() {
                std::thread::sleep(TERMINATION_GRACE);
            }
            self.finish_termination();
        }
        self.child.wait()
    }

    // Linux accepts signals for a group holding only the zombie leader, which
    // would otherwise cost every command the full grace period.
    fn has_survivors(&self) -> bool {
        #[cfg(target_os = "linux")]
        {
            use std::io::Read;
            let leader = self.child.id();
            let Ok(entries) = std::fs::read_dir("/proc") else {
                return true;
            };
            let mut path = String::with_capacity(32);
            entries.flatten().any(|entry| {
                let name = entry.file_name();
                let Some(pid) = name.to_str().and_then(|name| name.parse::<u32>().ok()) else {
                    return false;
                };
                if pid == leader {
                    return false;
                }
                path.clear();
                let _ = std::fmt::Write::write_fmt(&mut path, format_args!("/proc/{pid}/stat"));
                // The fields needed here come right after the short name.
                let mut stat = [0u8; 256];
                std::fs::File::open(&path)
                    .and_then(|mut file| file.read(&mut stat))
                    .is_ok_and(|len| is_live_member(&stat[..len], leader))
            })
        }
        #[cfg(not(target_os = "linux"))]
        {
            true
        }
    }

    pub fn kill_many(groups: &[&Self]) {
        let mut signalled = false;
        for group in groups {
            signalled |= group.begin_termination();
        }
        if signalled {
            std::thread::sleep(TERMINATION_GRACE);
            for group in groups {
                group.finish_termination();
            }
        }
    }
}

#[cfg(any(target_os = "linux", all(test, unix)))]
fn is_live_member(stat: &[u8], group: u32) -> bool {
    // The command name may itself contain spaces, parentheses and any bytes.
    let Some(name_end) = stat.iter().rposition(|&byte| byte == b')') else {
        return false;
    };
    let Ok(fields) = std::str::from_utf8(&stat[name_end + 1..]) else {
        return false;
    };
    let mut fields = fields.split_ascii_whitespace();
    let state = fields.next();
    !matches!(state, None | Some("Z" | "X" | "x"))
        && fields.nth(1).and_then(|pgrp| pgrp.parse().ok()) == Some(group)
}

impl Drop for ProcessGroup {
    fn drop(&mut self) {
        self.kill();
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[test]
    fn terminates_multiple_live_groups_in_one_batch() {
        let groups: Vec<_> = (0..4)
            .map(|_| {
                ProcessGroup::spawn(Command::new("/bin/sh").args(["-c", "exec sleep 5"])).unwrap()
            })
            .collect();
        ProcessGroup::kill_many(&groups.iter().collect::<Vec<_>>());
        for group in &groups {
            assert!(!group.child.wait().unwrap().success());
        }
    }

    fn alive(pid: libc::pid_t) -> bool {
        unsafe { libc::kill(pid, 0) == 0 }
    }

    #[test]
    fn cleanup_kills_grandchildren_before_reaping_the_leader() {
        use std::io::Read;
        // The grandchild ignores SIGTERM, so only the final SIGKILL stops it.
        let group = ProcessGroup::spawn(
            Command::new("/bin/sh")
                .args([
                    "-c",
                    "(trap '' TERM; echo ready; while :; do sleep 1; done) & echo $!; sleep 0.3; exit 7",
                ])
                .stdout(std::process::Stdio::piped()),
        )
        .unwrap();
        let mut stdout = group.take_stdout().unwrap();
        group.wait_exit().unwrap();
        assert!(alive(group.id()), "leader was reaped");
        assert_eq!(group.wait_and_cleanup().unwrap().code(), Some(7));
        assert!(*group.termination.lock().unwrap() == Termination::Finished);

        // Reaching end of file proves every writer in the group is gone.
        let mut output = String::new();
        stdout.read_to_string(&mut output).unwrap();
        assert!(output.contains("ready"));
    }

    #[test]
    fn a_kill_racing_the_waiter_never_signals_after_the_reap() {
        let group = Arc::new(
            ProcessGroup::spawn(Command::new("/bin/sh").args(["-c", "exec sleep 5"])).unwrap(),
        );
        let waiter = group.clone();
        let waiter = std::thread::spawn(move || waiter.wait_and_cleanup());
        group.kill();
        assert!(!waiter.join().unwrap().unwrap().success());
        assert!(*group.termination.lock().unwrap() == Termination::Finished);
    }

    #[test]
    fn termination_survives_a_poisoned_lock() {
        let group =
            ProcessGroup::spawn(Command::new("/bin/sh").args(["-c", "exec sleep 5"])).unwrap();
        std::thread::scope(|scope| {
            let _ = scope
                .spawn(|| {
                    let _guard = group.termination.lock().unwrap();
                    panic!("poison");
                })
                .join();
        });
        assert!(group.termination.is_poisoned());
        group.kill();
        assert!(!group.child.wait().unwrap().success());
    }

    #[test]
    fn parses_live_group_members_from_proc_stat() {
        assert!(is_live_member(b"12 (a) b) S 1 77 77 0", 77));
        assert!(!is_live_member(b"12 (sh) Z 1 77 77 0", 77));
        assert!(!is_live_member(b"12 (sh) S 77 78 77 0", 77));
        assert!(is_live_member(b"12 (\xff\xfe) S 1 77 77 0", 77));
        assert!(!is_live_member(b"garbage", 77));
    }
}
