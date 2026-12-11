use tokio::process::Child;

#[cfg(target_os = "windows")]
mod win {
    use core::ffi::c_void;
    use std::mem::{size_of, zeroed};
    use std::ptr;

    const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS: u32 = 9;
    const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x0000_2000;
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    const STILL_ACTIVE: u32 = 259;

    #[repr(C)]
    struct JobObjectBasicLimitInformation {
        per_process_user_time_limit: i64,
        per_job_user_time_limit: i64,
        limit_flags: u32,
        minimum_working_set_size: usize,
        maximum_working_set_size: usize,
        active_process_limit: u32,
        affinity: usize,
        priority_class: u32,
        scheduling_class: u32,
    }

    #[repr(C)]
    struct IoCounters {
        read_operation_count: u64,
        write_operation_count: u64,
        other_operation_count: u64,
        read_transfer_count: u64,
        write_transfer_count: u64,
        other_transfer_count: u64,
    }

    #[repr(C)]
    struct JobObjectExtendedLimitInformation {
        basic_limit_information: JobObjectBasicLimitInformation,
        io_info: IoCounters,
        process_memory_limit: usize,
        job_memory_limit: usize,
        peak_process_memory_used: usize,
        peak_job_memory_used: usize,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateJobObjectW(
            lp_job_attributes: *mut c_void,
            lp_name: *const u16,
        ) -> *mut c_void;
        fn SetInformationJobObject(
            h_job: *mut c_void,
            job_object_information_class: u32,
            lp_job_object_information: *const c_void,
            cb_job_object_information_length: u32,
        ) -> i32;
        fn AssignProcessToJobObject(h_job: *mut c_void, h_process: *mut c_void) -> i32;
        fn TerminateJobObject(h_job: *mut c_void, u_exit_code: u32) -> i32;
        fn CloseHandle(h_object: *mut c_void) -> i32;
        fn GetLastError() -> u32;
        fn OpenProcess(
            dw_desired_access: u32,
            b_inherit_handle: i32,
            dw_process_id: u32,
        ) -> *mut c_void;
        fn GetExitCodeProcess(h_process: *mut c_void, lp_exit_code: *mut u32) -> i32;
    }

    pub struct JobHandle {
        raw: *mut c_void,
    }

    // Win32 Job Object HANDLEs are kernel handles safe to send across threads.
    unsafe impl Send for JobHandle {}
    unsafe impl Sync for JobHandle {}

    impl JobHandle {
        pub fn create_kill_on_close() -> Result<Self, String> {
            let handle = unsafe { CreateJobObjectW(ptr::null_mut(), ptr::null()) };
            if handle.is_null() {
                let err = unsafe { GetLastError() };
                return Err(format!("CreateJobObjectW failed (Win32 error {err})."));
            }

            let mut info: JobObjectExtendedLimitInformation = unsafe { zeroed() };
            info.basic_limit_information.limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;

            let ok = unsafe {
                SetInformationJobObject(
                    handle,
                    JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
                    (&info as *const JobObjectExtendedLimitInformation).cast::<c_void>(),
                    size_of::<JobObjectExtendedLimitInformation>() as u32,
                )
            };
            if ok == 0 {
                let err = unsafe { GetLastError() };
                unsafe {
                    CloseHandle(handle);
                }
                return Err(format!("SetInformationJobObject failed (Win32 error {err})."));
            }

            Ok(Self { raw: handle })
        }

        pub fn assign_process(&self, process_handle: *mut c_void) -> Result<(), String> {
            let ok = unsafe { AssignProcessToJobObject(self.raw, process_handle) };
            if ok == 0 {
                let err = unsafe { GetLastError() };
                return Err(format!(
                    "AssignProcessToJobObject failed (Win32 error {err})."
                ));
            }
            Ok(())
        }

        pub fn terminate(&self, exit_code: u32) -> Result<(), String> {
            let ok = unsafe { TerminateJobObject(self.raw, exit_code) };
            if ok == 0 {
                let err = unsafe { GetLastError() };
                return Err(format!("TerminateJobObject failed (Win32 error {err})."));
            }
            Ok(())
        }
    }

    impl Drop for JobHandle {
        fn drop(&mut self) {
            if !self.raw.is_null() {
                unsafe {
                    CloseHandle(self.raw);
                }
                self.raw = ptr::null_mut();
            }
        }
    }

    pub fn is_pid_alive(pid: u32) -> bool {
        if pid == 0 {
            return false;
        }
        let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if handle.is_null() {
            return false;
        }
        let mut code: u32 = 0;
        let ok = unsafe { GetExitCodeProcess(handle, &mut code) };
        unsafe {
            CloseHandle(handle);
        }
        ok != 0 && code == STILL_ACTIVE
    }

    /// Bounded owned-PID tree termination fallback (used ONLY if Job Object assignment or
    /// termination fails). Never uses shell interpolation or global `/IM` image kill.
    pub async fn taskkill_owned_pid_tree(pid: u32) -> Result<(), String> {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let mut cmd = tokio::process::Command::new("taskkill");
        cmd.arg("/PID")
            .arg(pid.to_string())
            .arg("/T")
            .arg("/F")
            .creation_flags(CREATE_NO_WINDOW);
        let output = cmd
            .output()
            .await
            .map_err(|e| format!("Could not invoke taskkill for PID {pid}: {e}"))?;
        if output.status.success() || !is_pid_alive(pid) {
            return Ok(());
        }
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        Err(format!(
            "taskkill /PID {pid} /T /F failed (code {:?}): {stderr}",
            output.status.code()
        ))
    }
}

/// Owns a spawned child process tree so cancellation, timeout, or drop terminates the entire
/// owned descendant tree (including `.cmd` shim -> `cmd.exe` -> child/grandchild processes)
/// without ever touching unrelated user processes.
pub struct ProcessTreeGuard {
    pid: Option<u32>,
    #[cfg(target_os = "windows")]
    job: Option<win::JobHandle>,
    #[cfg(target_os = "windows")]
    job_assigned: bool,
}

impl ProcessTreeGuard {
    pub fn attach(child: &Child) -> Self {
        let pid = child.id();
        #[cfg(target_os = "windows")]
        {
            let mut job = None;
            let mut job_assigned = false;
            if let Some(raw_handle) = child.raw_handle() {
                if let Ok(j) = win::JobHandle::create_kill_on_close() {
                    if j.assign_process(raw_handle).is_ok() {
                        job_assigned = true;
                        job = Some(j);
                    }
                }
            }
            Self {
                pid,
                job,
                job_assigned,
            }
        }
        #[cfg(not(target_os = "windows"))]
        {
            Self { pid }
        }
    }

    /// Terminate the owned process tree and reap `child`. Returns an explicit warning string if
    /// termination could not be verified cleanly (never claims silent full termination on error).
    pub async fn terminate_tree(&mut self, child: &mut Child) -> Option<String> {
        let mut warnings: Vec<String> = Vec::new();

        #[cfg(target_os = "windows")]
        {
            let mut job_terminated = false;
            if self.job_assigned {
                if let Some(job) = &self.job {
                    match job.terminate(1) {
                        Ok(()) => job_terminated = true,
                        Err(e) => warnings.push(e),
                    }
                }
            }

            if !job_terminated {
                if let Some(pid) = self.pid {
                    if let Err(e) = win::taskkill_owned_pid_tree(pid).await {
                        warnings.push(e);
                    }
                }
            }
        }

        if let Err(e) = child.kill().await {
            // `InvalidInput` / already exited is expected when Job Object already killed child
            let still_alive = self.is_root_alive();
            if still_alive {
                warnings.push(format!("child.kill() failed: {e}"));
            }
        }
        let _ = tokio::time::timeout(std::time::Duration::from_secs(3), child.wait()).await;

        #[cfg(target_os = "windows")]
        {
            // Dropping the Job Object handle enforces KILL_ON_JOB_CLOSE immediately
            self.job = None;
        }

        if self.is_root_alive() {
            warnings.push(format!(
                "Child process (PID {:?}) is still running after the stop request.",
                self.pid
            ));
        } else if !warnings.is_empty() {
            // If fallback succeeded and root is verified dead, keep clean if job wasn't assigned
            #[cfg(target_os = "windows")]
            if self.job_assigned {
                warnings.clear();
            }
        }

        if warnings.is_empty() {
            None
        } else {
            Some(warnings.join(" | "))
        }
    }

    pub fn is_root_alive(&self) -> bool {
        #[cfg(target_os = "windows")]
        {
            self.pid.map(win::is_pid_alive).unwrap_or(false)
        }
        #[cfg(not(target_os = "windows"))]
        {
            false
        }
    }

    #[allow(dead_code)]
    pub fn pid(&self) -> Option<u32> {
        self.pid
    }
}

#[cfg(target_os = "windows")]
#[allow(dead_code)]
pub fn is_pid_alive(pid: u32) -> bool {
    win::is_pid_alive(pid)
}

#[cfg(test)]
#[cfg(target_os = "windows")]
mod tests {
    use super::*;
    use std::fs;
    use std::process::Stdio;
    use std::time::{Duration, SystemTime, UNIX_EPOCH};
    use tokio::process::Command;

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    fn make_temp_dir(label: &str) -> std::path::PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "central-hub-proctree-{label}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    async fn wait_for_pid_file(path: &std::path::Path, timeout: Duration) -> u32 {
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            if let Ok(text) = fs::read_to_string(path) {
                if let Ok(pid) = text.trim().parse::<u32>() {
                    if pid > 0 {
                        return pid;
                    }
                }
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "Timed out waiting for child PID file at {}",
                path.display()
            );
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    #[tokio::test]
    async fn cmd_shim_process_tree_cancellation_kills_parent_and_descendant_without_killing_unrelated() {
        let dir = make_temp_dir("cmd-shim");
        let child_pid_file = dir.join("descendant.pid");
        let shim_path = dir.join("fake-cli.cmd");

        // Simulates a Windows `.cmd` shim (like `codex.cmd` / `claude.cmd`):
        // cmd.exe /D /C fake-cli.cmd -> spawns powershell descendant that sleeps 60s
        let ps_cmd = format!(
            "$PID | Out-File -FilePath '{}' -Encoding ascii -NoNewline; Start-Sleep -Seconds 60",
            child_pid_file.display()
        );
        let shim_content = format!(
            "@echo off\r\npowershell -NoProfile -Command \"{ps_cmd}\"\r\n"
        );
        fs::write(&shim_path, shim_content).unwrap();

        // Spawn OWNED process tree via cmd.exe /D /C shim (same path as cli_bridge::build_tokio_command)
        let mut owned_cmd = Command::new("cmd.exe");
        owned_cmd
            .arg("/D")
            .arg("/C")
            .arg(&shim_path)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .kill_on_drop(true);
        let mut owned_child = owned_cmd.spawn().unwrap();
        let mut tree_guard = ProcessTreeGuard::attach(&owned_child);
        let parent_pid = owned_child.id().expect("owned parent PID");

        // Spawn UNRELATED process B (same powershell binary, NOT attached to owned tree)
        let mut unrelated_cmd = Command::new("powershell");
        unrelated_cmd
            .args(["-NoProfile", "-Command", "Start-Sleep -Seconds 60"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .kill_on_drop(true);
        let mut unrelated_child = unrelated_cmd.spawn().unwrap();
        let unrelated_pid = unrelated_child.id().expect("unrelated PID");

        // Wait until descendant process has spawned and recorded its PID
        let descendant_pid = wait_for_pid_file(&child_pid_file, Duration::from_secs(10)).await;

        assert!(is_pid_alive(parent_pid), "parent PID must be alive before cancel");
        assert!(
            is_pid_alive(descendant_pid),
            "descendant PID must be alive before cancel"
        );
        assert!(
            is_pid_alive(unrelated_pid),
            "unrelated PID must be alive before cancel"
        );

        // Terminate owned tree A ONLY
        let warn = tree_guard.terminate_tree(&mut owned_child).await;
        assert!(warn.is_none(), "expected clean tree termination, got: {warn:?}");

        // Poll briefly for OS process table cleanup
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while (is_pid_alive(parent_pid) || is_pid_alive(descendant_pid))
            && tokio::time::Instant::now() < deadline
        {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }

        assert!(
            !is_pid_alive(parent_pid),
            "owned parent PID {parent_pid} must be terminated after cancel"
        );
        assert!(
            !is_pid_alive(descendant_pid),
            "owned descendant PID {descendant_pid} must be terminated after cancel (no orphan!)"
        );
        assert!(
            is_pid_alive(unrelated_pid),
            "unrelated process PID {unrelated_pid} MUST remain alive after cancelling owned tree"
        );

        // Clean up unrelated test fixture process & temp dir
        let _ = unrelated_child.kill().await;
        let _ = unrelated_child.wait().await;
        let _ = fs::remove_dir_all(&dir);
    }
}
