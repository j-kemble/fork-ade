// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
use std::io;
use std::process::Command;
use std::sync::{Arc, Mutex};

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
    pub child: Arc<SharedChild>,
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
        let child = Arc::new(SharedChild::spawn(cmd)?);
        #[cfg(windows)]
        let job = match super::job::ProcessJob::create_for(child.id()) {
            Ok(job) => Some(job),
            Err(error) => {
                if child.try_wait()?.is_some() {
                    None
                } else {
                    let _ = child.kill();
                    let _ = child.wait();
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

    fn begin_termination(&self) -> bool {
        #[cfg(unix)]
        {
            let mut state = self.termination.lock().unwrap();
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
            self.job.lock().unwrap().take();
            false
        }
    }

    fn finish_termination(&self) {
        #[cfg(unix)]
        {
            let mut state = self.termination.lock().unwrap();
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

impl Drop for ProcessGroup {
    fn drop(&mut self) {
        self.kill();
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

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
}
