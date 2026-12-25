// This file is copied from https://github.com/wezterm/wezterm (MIT license).
// Copyright (c) 2018-Present Wez Furlong
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
// The above copyright notice and this permission notice shall be included in
// all copies or substantial portions of the Software.
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

use super::{JobObject, procthreadattr::ProcThreadAttributeList, quoted};
use anyhow::{Context, Result, bail, ensure};
use std::ffi::{OsStr, OsString};
use std::io::{self, Error as IoError, PipeReader, PipeWriter};
use std::mem;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::Path;
use std::ptr;
use std::sync::{Arc, LazyLock};
use winapi::shared::minwindef::{DWORD, FARPROC};
use winapi::shared::ntdef::NTSTATUS;
use winapi::shared::winerror::{HRESULT, S_OK};
use winapi::um::handleapi::INVALID_HANDLE_VALUE;
use winapi::um::libloaderapi::{GetModuleHandleW, GetProcAddress};
use winapi::um::processthreadsapi::*;
use winapi::um::synchapi::WaitForSingleObject;
use winapi::um::winbase::{
    EXTENDED_STARTUPINFO_PRESENT, INFINITE, STARTF_USESTDHANDLES, STARTUPINFOEXW, WAIT_OBJECT_0,
};
use winapi::um::wincon::COORD;
use winapi::um::winnt::{HANDLE, OSVERSIONINFOW};

#[link(name = "ntdll")]
unsafe extern "system" {
    fn RtlGetVersion(info: *mut OSVERSIONINFOW) -> NTSTATUS;
}

type Create = unsafe extern "system" fn(COORD, HANDLE, HANDLE, DWORD, *mut HANDLE) -> HRESULT;
type Close = unsafe extern "system" fn(HANDLE);
type Release = unsafe extern "system" fn(HANDLE) -> HRESULT;

struct Api {
    create: Create,
    close: Close,
    release: Option<Release>,
}

// Keep the bridge usable for non-TTY operations on pre-ConPTY Windows.
// kernel32 is already loaded for the lifetime of the process.
static API: LazyLock<Option<Api>> = LazyLock::new(|| unsafe {
    let mut version: OSVERSIONINFOW = mem::zeroed();
    version.dwOSVersionInfoSize = mem::size_of::<OSVERSIONINFOW>() as u32;
    if RtlGetVersion(&mut version) != 0 || version.dwBuildNumber < 17763 {
        return None;
    }
    let name: Vec<u16> = "kernel32.dll\0".encode_utf16().collect();
    let module = GetModuleHandleW(name.as_ptr());
    if module.is_null() {
        return None;
    }
    let create = GetProcAddress(module, c"CreatePseudoConsole".as_ptr());
    let close = GetProcAddress(module, c"ClosePseudoConsole".as_ptr());
    let release = GetProcAddress(module, c"ReleasePseudoConsole".as_ptr());
    if create.is_null() || close.is_null() {
        return None;
    }
    Some(Api {
        create: mem::transmute::<FARPROC, Create>(create),
        close: mem::transmute::<FARPROC, Close>(close),
        release: (!release.is_null()).then(|| mem::transmute::<FARPROC, Release>(release)),
    })
});

pub struct Console {
    handle: HANDLE,
    api: &'static Api,
    // Keep the console ends open until a client attaches, then drop them for EOF.
    creation_handles: Option<(PipeReader, PipeWriter)>,
}

// Only the owning session moves the console and closes it once on drop.
unsafe impl Send for Console {}

impl Drop for Console {
    fn drop(&mut self) {
        unsafe { (self.api.close)(self.handle) }
    }
}

impl Console {
    pub fn open() -> Result<(Self, PipeReader, PipeWriter)> {
        let api = API.as_ref().context("Windows ConPTY is unavailable")?;
        let (input, writer) = io::pipe()?;
        let (reader, output) = io::pipe()?;
        let mut handle = ptr::null_mut();
        const PSEUDOCONSOLE_RESIZE_QUIRK: DWORD = 0x2;
        let result = unsafe {
            (api.create)(
                COORD { X: 120, Y: 30 },
                input.as_raw_handle().cast(),
                output.as_raw_handle().cast(),
                PSEUDOCONSOLE_RESIZE_QUIRK,
                &mut handle,
            )
        };
        ensure!(
            result == S_OK,
            "failed to create pseudo console: HRESULT {result}"
        );
        Ok((
            Self {
                handle,
                api,
                creation_handles: Some((input, output)),
            },
            reader,
            writer,
        ))
    }

    pub fn spawn(&mut self, shell: &Path, args: &[OsString], cwd: &Path) -> Result<Child> {
        let program = std::env::current_exe()?;
        let mut argv = vec![
            program.as_os_str(),
            OsStr::new("--conpty-utf8-exec"),
            shell.as_os_str(),
        ];
        argv.extend(args.iter().map(OsString::as_os_str));
        let mut cmdline = quoted(&argv);
        ensure!(
            !cmdline[..cmdline.len() - 1].contains(&0),
            "NUL in command line"
        );
        let exe: Vec<u16> = program.as_os_str().encode_wide().chain([0]).collect();
        let cwd: Vec<u16> = cwd.as_os_str().encode_wide().chain([0]).collect();
        let job = Arc::new(JobObject::create()?);
        let mut si: STARTUPINFOEXW = unsafe { mem::zeroed() };
        si.StartupInfo.cb = mem::size_of::<STARTUPINFOEXW>() as u32;
        si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        si.StartupInfo.hStdInput = INVALID_HANDLE_VALUE;
        si.StartupInfo.hStdOutput = INVALID_HANDLE_VALUE;
        si.StartupInfo.hStdError = INVALID_HANDLE_VALUE;

        let mut attrs = ProcThreadAttributeList::with_capacity(/*num_attributes*/ 2)?;
        attrs.set_pty(self.handle)?;
        attrs.set_job(job.as_raw_handle().cast())?;
        si.lpAttributeList = attrs.as_mut_ptr();

        let mut pi: PROCESS_INFORMATION = unsafe { mem::zeroed() };

        // Inherit the bridge environment. The UTF-8 shim applies the TTY
        // settings before launching the shell.
        let res = unsafe {
            CreateProcessW(
                exe.as_ptr(),
                cmdline.as_mut_ptr(),
                ptr::null_mut(),
                ptr::null_mut(),
                0,
                EXTENDED_STARTUPINFO_PRESENT,
                ptr::null_mut(),
                cwd.as_ptr(),
                &mut si.StartupInfo,
                &mut pi,
            )
        };
        if res == 0 {
            let err = IoError::last_os_error();
            let cmd = String::from_utf16_lossy(&cmdline);
            bail!("{}", create_process_error(&cmd, &cwd, &err));
        }
        let _thread = unsafe { OwnedHandle::from_raw_handle(pi.hThread.cast()) };
        let process = unsafe { OwnedHandle::from_raw_handle(pi.hProcess.cast()) };
        self.creation_handles.take();
        // On Windows 11 24H2+, allow EOF when the last client leaves.
        if let Some(release) = self.api.release {
            unsafe { release(self.handle) };
        }
        Ok(Child { process, job })
    }
}

pub struct Child {
    process: OwnedHandle,
    pub job: Arc<JobObject>,
}

impl Child {
    pub fn wait(self) -> Result<i32> {
        let handle = self.process.as_raw_handle().cast();
        let mut status = 0;
        if unsafe { WaitForSingleObject(handle, INFINITE) } != WAIT_OBJECT_0
            || unsafe { GetExitCodeProcess(handle, &mut status) } == 0
        {
            return Err(IoError::last_os_error().into());
        }
        self.job.preserve_descendants()?;
        Ok(status as i32)
    }
}

fn create_process_error(cmd: &str, cwd: &[u16], error: &IoError) -> String {
    let cwd = String::from_utf16_lossy(cwd);
    format!(
        "CreateProcessW `{}` in cwd `{}` failed: {error}",
        crate::bounded(cmd.trim_end_matches('\0'), 240),
        crate::bounded(cwd.trim_end_matches('\0'), 240),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_cwd_fails_before_the_shell_can_start() -> Result<()> {
        let (mut console, _reader, _writer) = Console::open()?;
        let missing = std::env::current_exe()?.join("gone");
        let Err(error) = console.spawn(
            Path::new("cmd.exe"),
            &["/c".into(), "exit".into()],
            &missing,
        ) else {
            bail!("spawn fell back to a different directory");
        };
        assert!(error.to_string().contains("CreateProcessW"));
        Ok(())
    }

    #[test]
    fn launch_error_bounds_command_and_strips_wide_terminators() {
        let cmd = format!("HEAD{}TAIL\0", "中😀".repeat(5000));
        let cwd: Vec<_> = "test dir\0".encode_utf16().collect();
        let error = IoError::from_raw_os_error(206);
        let message = create_process_error(&cmd, &cwd, &error);
        let preview = message
            .strip_prefix("CreateProcessW `")
            .unwrap()
            .strip_suffix(&format!("` in cwd `test dir` failed: {error}"))
            .unwrap();
        assert_eq!(preview.chars().count(), 240);
        assert!(
            preview.starts_with("HEAD") && preview.contains("...") && preview.ends_with("TAIL")
        );
        assert!(!message.contains('\0'));
    }
}
