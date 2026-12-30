"""Private desktop bridge for the ISPSoft 3.24 offline compiler.

Win32 bindings adapted from this project's Python implementation (7130234).
Only the owned worker receives UI messages. No PLC or COMMGR commands.
"""
from __future__ import annotations

import configparser
import ctypes
import ctypes.wintypes as wintypes
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import struct
import subprocess
import sys
import threading
import time
from typing import Any
import uuid

POWERSHELL = str(Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32/WindowsPowerShell/v1.0/powershell.exe")

class _PrivateDesktopProcess:
    """Owned ISPSoft process and private desktop used for silent UI work."""

    def __init__(self, process_id: int, process_handle: int, desktop_handle: int,
                 desktop_name: str, command: str):
        self.pid = process_id
        self.process_handle = process_handle
        self.desktop_handle = desktop_handle
        self.desktop_name = desktop_name
        self.command = command
        self._closed = False

    def poll(self) -> int | None:
        if self._closed:
            return getattr(self, "_exit_code", 0)
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
        kernel32.WaitForSingleObject.restype = wintypes.DWORD
        kernel32.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
        kernel32.GetExitCodeProcess.restype = wintypes.BOOL
        if kernel32.WaitForSingleObject(self.process_handle, 0) == 0x00000102:
            return None
        code = wintypes.DWORD()
        if not kernel32.GetExitCodeProcess(self.process_handle, ctypes.byref(code)):
            raise ctypes.WinError(ctypes.get_last_error())
        return int(code.value)

    def wait(self, timeout: float | None = None) -> int:
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
        kernel32.WaitForSingleObject.restype = wintypes.DWORD
        timeout_ms = 0xFFFFFFFF if timeout is None else max(0, int(timeout * 1000))
        if kernel32.WaitForSingleObject(self.process_handle, timeout_ms) == 0x00000102:
            raise subprocess.TimeoutExpired(self.command, timeout)
        return self.poll() or 0

    def terminate(self) -> None:
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.TerminateProcess.argtypes = [wintypes.HANDLE, wintypes.UINT]
        kernel32.TerminateProcess.restype = wintypes.BOOL
        if self.poll() is None and not kernel32.TerminateProcess(self.process_handle, 1):
            raise ctypes.WinError(ctypes.get_last_error())

    kill = terminate

    def windows(self) -> list[dict[str, Any]]:
        if self._closed:
            return []
        return _ide_windows_on_desktop(self.desktop_handle, self.pid)

    def close(self) -> None:
        if self._closed:
            return
        self._exit_code = self.poll()
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
        kernel32.CloseHandle.restype = wintypes.BOOL
        kernel32.CloseHandle(self.process_handle)
        user32 = ctypes.WinDLL("user32", use_last_error=True)
        user32.CloseDesktop.argtypes = [wintypes.HANDLE]
        user32.CloseDesktop.restype = wintypes.BOOL
        user32.CloseDesktop(self.desktop_handle)
        self._closed = True


def _process_ids(name: str) -> list[int]:
    if sys.platform != "win32":
        return []
    class PROCESSENTRY32W(ctypes.Structure):
        _fields_ = [("dwSize", wintypes.DWORD), ("cntUsage", wintypes.DWORD),
                    ("th32ProcessID", wintypes.DWORD), ("th32DefaultHeapID", ctypes.c_size_t),
                    ("th32ModuleID", wintypes.DWORD), ("cntThreads", wintypes.DWORD),
                    ("th32ParentProcessID", wintypes.DWORD), ("pcPriClassBase", ctypes.c_long),
                    ("dwFlags", wintypes.DWORD), ("szExeFile", wintypes.WCHAR * 260)]

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]
    kernel32.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
    kernel32.Process32FirstW.argtypes = [wintypes.HANDLE, ctypes.POINTER(PROCESSENTRY32W)]
    kernel32.Process32FirstW.restype = wintypes.BOOL
    kernel32.Process32NextW.argtypes = [wintypes.HANDLE, ctypes.POINTER(PROCESSENTRY32W)]
    kernel32.Process32NextW.restype = wintypes.BOOL
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    kernel32.CloseHandle.restype = wintypes.BOOL
    snapshot = kernel32.CreateToolhelp32Snapshot(0x00000002, 0)
    if snapshot == ctypes.c_void_p(-1).value:
        raise ctypes.WinError(ctypes.get_last_error())
    pids: list[int] = []
    entry = PROCESSENTRY32W()
    entry.dwSize = ctypes.sizeof(entry)
    try:
        has_entry = kernel32.Process32FirstW(snapshot, ctypes.byref(entry))
        while has_entry:
            if entry.szExeFile.casefold() == name.casefold():
                pids.append(int(entry.th32ProcessID))
            has_entry = kernel32.Process32NextW(snapshot, ctypes.byref(entry))
    finally:
        kernel32.CloseHandle(snapshot)
    return pids


def _ide_windows() -> list[dict[str, Any]]:
    """Enumerate ISPSoft top-level windows without assuming the app is visible."""
    if sys.platform != "win32":
        return []
    pids = set(_process_ids("NewISPSoft.exe"))
    if not pids:
        return []
    user32 = ctypes.WinDLL("user32", use_last_error=True)
    user32.EnumWindows.argtypes = [ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM), wintypes.LPARAM]
    user32.EnumWindows.restype = wintypes.BOOL
    user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
    user32.GetWindowTextLengthW.argtypes = [wintypes.HWND]
    user32.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
    user32.GetClassNameW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
    user32.IsWindowVisible.argtypes = [wintypes.HWND]
    user32.IsIconic.argtypes = [wintypes.HWND]
    windows: list[dict[str, Any]] = []
    callback_type = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

    def inspect(hwnd: int, _lparam: int) -> bool:
        pid = wintypes.DWORD()
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        if pid.value not in pids:
            return True
        length = max(1, user32.GetWindowTextLengthW(hwnd) + 1)
        title = ctypes.create_unicode_buffer(length)
        class_name = ctypes.create_unicode_buffer(256)
        user32.GetWindowTextW(hwnd, title, length)
        user32.GetClassNameW(hwnd, class_name, len(class_name))
        windows.append({"handle": int(hwnd), "pid": pid.value, "title": title.value,
                        "class_name": class_name.value,
                        "visible": bool(user32.IsWindowVisible(hwnd)),
                        "minimized": bool(user32.IsIconic(hwnd))})
        return True

    callback = callback_type(inspect)
    user32.EnumWindows(callback, 0)
    return windows


def _ide_windows_on_desktop(desktop_handle: int, process_id: int) -> list[dict[str, Any]]:
    """Enumerate ISPSoft windows on an MCP-owned private desktop."""
    user32 = ctypes.WinDLL("user32", use_last_error=True)
    user32.EnumDesktopWindows.argtypes = [wintypes.HANDLE, ctypes.c_void_p, wintypes.LPARAM]
    user32.EnumDesktopWindows.restype = wintypes.BOOL
    user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
    user32.GetWindowTextLengthW.argtypes = [wintypes.HWND]
    user32.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
    user32.GetClassNameW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
    user32.IsWindowVisible.argtypes = [wintypes.HWND]
    user32.IsIconic.argtypes = [wintypes.HWND]
    callback_type = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    windows: list[dict[str, Any]] = []

    def inspect(hwnd: int, _lparam: int) -> bool:
        pid = wintypes.DWORD()
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        if pid.value != process_id:
            return True
        length = max(1, user32.GetWindowTextLengthW(hwnd) + 1)
        title = ctypes.create_unicode_buffer(length)
        class_name = ctypes.create_unicode_buffer(256)
        user32.GetWindowTextW(hwnd, title, length)
        user32.GetClassNameW(hwnd, class_name, len(class_name))
        windows.append({"handle": int(hwnd), "pid": pid.value, "title": title.value,
                        "class_name": class_name.value,
                        "visible": bool(user32.IsWindowVisible(hwnd)),
                        "minimized": bool(user32.IsIconic(hwnd))})
        return True

    callback = callback_type(inspect)
    if not user32.EnumDesktopWindows(desktop_handle, callback, 0):
        error = ctypes.get_last_error()
        # EnumDesktopWindows may report ERROR_NO_MORE_FILES (18) after it
        # finishes walking the desktop. That is a normal end condition, not
        # evidence that ISPSoft failed to launch.
        if error not in (0, 18):
            raise ctypes.WinError(error)
    return windows


def _create_private_desktop(name: str) -> int:
    """Create a worker desktop without switching the MCP/user thread to it."""
    result: dict[str, Any] = {}

    def create() -> None:
        user32 = ctypes.WinDLL("user32", use_last_error=True)
        user32.CreateDesktopW.argtypes = [wintypes.LPCWSTR, wintypes.LPCWSTR,
                                         ctypes.c_void_p, wintypes.DWORD,
                                         wintypes.DWORD, ctypes.c_void_p]
        user32.CreateDesktopW.restype = wintypes.HANDLE
        # Include window, menu, enumeration and object access for the legacy VCL UI.
        # The worker must not have the right to switch the user's active desktop.
        access = 0x0001 | 0x0002 | 0x0004 | 0x0040 | 0x0080
        handle = user32.CreateDesktopW(name, None, None, 0, access, None)
        result["handle"] = int(handle) if handle else 0
        result["error"] = ctypes.get_last_error()

    creator = threading.Thread(target=create, name=f"ispsoft-desktop-{name}", daemon=True)
    creator.start()
    creator.join()
    if not result.get("handle"):
        error = result.get("error", 0)
        raise ctypes.WinError(error) if error else OSError("Windows did not create a private desktop.")
    return result["handle"]


def _create_private_desktop_process(executable: Path, project_path: Path,
                                    environment: dict[str, str], desktop_name: str,
                                    desktop_handle: int) -> _PrivateDesktopProcess:
    """Start ISPSoft directly on its private desktop with the disposable project argument."""
    class StartupInfo(ctypes.Structure):
        _fields_ = [("cb", wintypes.DWORD), ("lpReserved", wintypes.LPWSTR),
                    ("lpDesktop", wintypes.LPWSTR), ("lpTitle", wintypes.LPWSTR),
                    ("dwX", wintypes.DWORD), ("dwY", wintypes.DWORD),
                    ("dwXSize", wintypes.DWORD), ("dwYSize", wintypes.DWORD),
                    ("dwXCountChars", wintypes.DWORD), ("dwYCountChars", wintypes.DWORD),
                    ("dwFillAttribute", wintypes.DWORD), ("dwFlags", wintypes.DWORD),
                    ("wShowWindow", wintypes.WORD), ("cbReserved2", wintypes.WORD),
                    ("lpReserved2", ctypes.c_void_p), ("hStdInput", wintypes.HANDLE),
                    ("hStdOutput", wintypes.HANDLE), ("hStdError", wintypes.HANDLE)]

    class ProcessInformation(ctypes.Structure):
        _fields_ = [("hProcess", wintypes.HANDLE), ("hThread", wintypes.HANDLE),
                    ("dwProcessId", wintypes.DWORD), ("dwThreadId", wintypes.DWORD)]

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.CreateProcessW.argtypes = [wintypes.LPCWSTR, wintypes.LPWSTR,
                                        ctypes.c_void_p, ctypes.c_void_p, wintypes.BOOL,
                                        wintypes.DWORD, ctypes.c_void_p, wintypes.LPCWSTR,
                                        ctypes.POINTER(StartupInfo), ctypes.POINTER(ProcessInformation)]
    kernel32.CreateProcessW.restype = wintypes.BOOL
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    startup = StartupInfo()
    startup.cb = ctypes.sizeof(startup)
    desktop_spec = f"WinSta0\\{desktop_name}"
    startup.lpDesktop = desktop_spec
    startup.dwFlags = 0x00000001  # STARTF_USESHOWWINDOW
    startup.wShowWindow = 0  # SW_HIDE on the isolated desktop.
    command_line = subprocess.list2cmdline([str(executable), str(project_path)])
    mutable_command = ctypes.create_unicode_buffer(command_line)
    environment_data = "\0".join(f"{key}={value}" for key, value in
                                  sorted(environment.items(), key=lambda item: item[0].casefold())) + "\0\0"
    environment_block = ctypes.create_unicode_buffer(environment_data)
    info = ProcessInformation()
    flags = (0x00000008 | 0x00000200 | 0x00004000 | 0x00000400)  # detached, new group, below normal, Unicode environment
    if not kernel32.CreateProcessW(str(executable), mutable_command, None, None, False,
                                   flags, environment_block, str(executable.parent),
                                   ctypes.byref(startup), ctypes.byref(info)):
        raise ctypes.WinError(ctypes.get_last_error())
    kernel32.CloseHandle(info.hThread)
    return _PrivateDesktopProcess(int(info.dwProcessId), int(info.hProcess),
                                  desktop_handle, desktop_name, command_line)


def _prepare_background_profile(profile_root: Path, project_path: Path) -> Path:
    """Create an ISPSoft per-worker settings profile pointing at a disposable project copy."""
    app_settings = profile_root / "Delta Industrial Automation" / "ISPSoft_New"
    app_settings.mkdir(parents=True, exist_ok=True)
    user_appdata = os.environ.get("APPDATA")
    user_settings = (Path(user_appdata) / "Delta Industrial Automation" / "ISPSoft_New"
                     if user_appdata else None)
    if user_settings is not None and user_settings.is_dir():
        for name in ("ISPSoft.ini", "ISPSoftBar.ini", "ISPSoftDock.ini"):
            source = user_settings / name
            if source.is_file():
                shutil.copy2(source, app_settings / name)
    config_path = app_settings / "ISPSoft.ini"
    config = configparser.ConfigParser(interpolation=None)
    if config_path.is_file():
        with config_path.open("r", encoding="cp1252") as stream:
            config.read_file(stream)
    if not config.has_section("MainForm"):
        config.add_section("MainForm")
    if not config.has_section("Project"):
        config.add_section("Project")
    config.set("MainForm", "loadPreviousPrj", "1")
    config.set("Project", "ProjectName", str(project_path))
    config.set("MainForm", "MRUfile0", str(project_path))
    with config_path.open("w", encoding="cp1252", newline="") as stream:
        config.write(stream)
    return profile_root


def _parse_native_compile_diagnostics(text: str) -> dict[str, Any]:
    """Parse Windows OCR output without treating missing/ambiguous text as success."""
    def count(label: str) -> int | None:
        matches = re.findall(r"\b([0-9Oo]+)\s+" + label + r"s?\b", text, re.I)
        values = {int(m.upper().replace("O", "0")) for m in matches}
        return values.pop() if len(values) == 1 else None

    return {"errors": count("Error"), "warnings": count("Warning"),
            "compile_pane_detected": bool(re.search(r"Compile\s+Message", text, re.I))}


_COMPILER_SIDECAR_NAMES = (
    "CompiledCode.txt", "CompiledProgPos.txt", "CompiledProgStep.txt",
    "AccumlatorStep.txt",
)


def _snapshot_compiler_sidecars(root: Path) -> dict[str, bytes | None]:
    """Preserve pre-existing ISPSoft compiler state before running a worker."""
    return {name: (root / name).read_bytes() if (root / name).is_file() else None
            for name in _COMPILER_SIDECAR_NAMES}


def _restore_compiler_sidecars(root: Path, before: dict[str, bytes | None],
                               worker_hashes: dict[str, str]) -> dict[str, Any]:
    """Restore the prior shared compiler files only when their current bytes
    still match this worker's captured outputs. Preserve concurrent changes.
    """
    restored: list[str] = []
    conflicts: list[str] = []
    for name, original in before.items():
        path = root / name
        current = path.read_bytes() if path.is_file() else None
        if current == original:
            continue
        expected_hash = worker_hashes.get(name)
        if (current is None and expected_hash is not None) or (
                current is not None and hashlib.sha256(current).hexdigest() != expected_hash):
            conflicts.append(name)
            continue
        if original is None:
            if current is not None:
                path.unlink()
        else:
            temporary = path.with_name(f".{path.name}.{uuid.uuid4().hex}.restore")
            try:
                temporary.write_bytes(original)
                os.replace(temporary, path)
            finally:
                temporary.unlink(missing_ok=True)
        restored.append(name)
    return {"success": not conflicts, "restored_files": restored,
            "concurrent_change_files": conflicts}


def _try_acquire_native_compile_mutex() -> int | None:
    """Serialize fixed-name ISPSoft compiler sidecars across MCP processes in this logon session."""
    if sys.platform != "win32":
        return None
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.CreateMutexW.argtypes = [ctypes.c_void_p, wintypes.BOOL, wintypes.LPCWSTR]
    kernel32.CreateMutexW.restype = wintypes.HANDLE
    kernel32.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    kernel32.WaitForSingleObject.restype = wintypes.DWORD
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    kernel32.CloseHandle.restype = wintypes.BOOL
    kernel32.ReleaseMutex.argtypes = [wintypes.HANDLE]
    kernel32.ReleaseMutex.restype = wintypes.BOOL
    handle = kernel32.CreateMutexW(None, False, "Local\\ISPSoftMCP.NativeCompile.v1")
    if not handle:
        raise ctypes.WinError(ctypes.get_last_error())
    state = kernel32.WaitForSingleObject(handle, 0)
    if state == 0x00000000:  # WAIT_OBJECT_0
        return int(handle)
    if state == 0x00000080:  # WAIT_ABANDONED
        kernel32.ReleaseMutex(handle)
        kernel32.CloseHandle(handle)
        raise RuntimeError("An earlier MCP compile worker ended unexpectedly; compiler state needs review.")
    kernel32.CloseHandle(handle)
    if state == 0x00000102:  # WAIT_TIMEOUT
        return None
    raise ctypes.WinError(ctypes.get_last_error())


def _release_native_compile_mutex(handle: int) -> None:
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.ReleaseMutex.argtypes = [wintypes.HANDLE]
    kernel32.ReleaseMutex.restype = wintypes.BOOL
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    kernel32.CloseHandle.restype = wintypes.BOOL
    mutex_handle = wintypes.HANDLE(handle)
    if not kernel32.ReleaseMutex(mutex_handle):
        raise ctypes.WinError(ctypes.get_last_error())
    kernel32.CloseHandle(mutex_handle)


def _run_windows_ocr(image_path: Path, timeout: float = 30.0) -> str:
    """Read a Windows image through the built-in OCR API without a console window."""
    ocr_script = Path(__file__).with_name("ispsoft_native_ocr.ps1")
    powershell = POWERSHELL
    if powershell is None or not ocr_script.is_file():
        raise OSError("Windows PowerShell or the bundled OCR helper is unavailable.")
    result = subprocess.run(
        [powershell, "-NoProfile", "-NonInteractive", "-File", str(ocr_script), "-ImagePath", str(image_path)],
        capture_output=True, text=True, timeout=timeout,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000))
    if result.returncode != 0:
        raise RuntimeError(result.stderr.strip() or "Windows OCR failed.")
    return result.stdout.strip()


def _private_ide_menu_command(process: _PrivateDesktopProcess, command: str,
                              timeout: float = 20.0,
                              evidence_dir: Path | None = None) -> dict[str, Any]:
    """Invoke ISPSoft Compile > Check/Compile without switching the user's desktop.

    ISPSoft 3.24 uses custom DevExpress menu controls, so normal keyboard
    shortcuts sent from the MCP process are ignored. A short-lived helper
    thread joins only the worker GUI input queue while attached to the worker's
    private desktop. It never calls SwitchDesktop or injects input on the
    user's desktop.
    """
    if sys.platform != "win32":
        return {"success": False, "status": "WINDOWS_REQUIRED"}
    if not isinstance(command, str) or command not in {"check", "compile"}:
        return {"success": False, "status": "UNSUPPORTED_COMMAND"}
    windows = process.windows()
    main = next((item for item in windows if item.get("class_name") == "TMainFrm"), None)
    if main is None:
        return {"success": False, "status": "WORKER_WINDOW_NOT_FOUND",
                "windows": windows}

    user32 = ctypes.WinDLL("user32", use_last_error=True)
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    user32.EnumChildWindows.argtypes = [wintypes.HWND, ctypes.c_void_p, wintypes.LPARAM]
    user32.EnumChildWindows.restype = wintypes.BOOL
    user32.GetClassNameW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
    user32.GetClassNameW.restype = ctypes.c_int
    user32.GetWindowTextLengthW.argtypes = [wintypes.HWND]
    user32.GetWindowTextLengthW.restype = ctypes.c_int
    user32.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
    user32.GetWindowTextW.restype = ctypes.c_int
    user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
    user32.GetWindowThreadProcessId.restype = wintypes.DWORD
    user32.SendMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
    user32.SendMessageW.restype = ctypes.c_ssize_t
    user32.AttachThreadInput.argtypes = [wintypes.DWORD, wintypes.DWORD, wintypes.BOOL]
    user32.AttachThreadInput.restype = wintypes.BOOL
    user32.SetThreadDesktop.argtypes = [wintypes.HANDLE]
    user32.SetThreadDesktop.restype = wintypes.BOOL
    user32.SetFocus.argtypes = [wintypes.HWND]
    user32.SetActiveWindow.argtypes = [wintypes.HWND]
    kernel32.GetCurrentThreadId.restype = wintypes.DWORD

    bars: list[int] = []
    callback = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

    def find_compile_bar(hwnd: int, _lparam: int) -> bool:
        class_name = ctypes.create_unicode_buffer(128)
        title = ctypes.create_unicode_buffer(128)
        user32.GetClassNameW(hwnd, class_name, len(class_name))
        length = user32.GetWindowTextLengthW(hwnd)
        if length:
            user32.GetWindowTextW(hwnd, title, min(length + 1, len(title)))
        if class_name.value == "TdxBarControl" and title.value == "Custom 1":
            bars.append(int(hwnd))
        return True

    user32.EnumChildWindows(main["handle"], callback(find_compile_bar), 0)
    if not bars:
        return {"success": False, "status": "COMPILE_MENU_NOT_FOUND",
                "main_window": main}
    thread_id = wintypes.DWORD()
    worker_gui_thread = user32.GetWindowThreadProcessId(main["handle"], ctypes.byref(thread_id))
    outcome: dict[str, Any] = {"command": command}
    completed = threading.Event()

    class Point(ctypes.Structure):
        _fields_ = [("x", wintypes.LONG), ("y", wintypes.LONG)]

    class Message(ctypes.Structure):
        _fields_ = [("hwnd", wintypes.HWND), ("message", wintypes.UINT),
                    ("wParam", wintypes.WPARAM), ("lParam", wintypes.LPARAM),
                    ("time", wintypes.DWORD), ("pt", Point)]

    user32.PeekMessageW.argtypes = [ctypes.POINTER(Message), wintypes.HWND,
                                    wintypes.UINT, wintypes.UINT, wintypes.UINT]
    user32.PeekMessageW.restype = wintypes.BOOL

    def click(hwnd: int, x: int, y: int) -> None:
        packed = (y << 16) | (x & 0xFFFF)
        for message, wparam in ((0x0200, 0), (0x0201, 1), (0x0202, 0)):
            user32.SendMessageW(hwnd, message, wparam, packed)

    def interact() -> None:
        helper_thread = kernel32.GetCurrentThreadId()
        attached = False
        try:
            if not user32.SetThreadDesktop(process.desktop_handle):
                raise ctypes.WinError(ctypes.get_last_error())
            message = Message()
            user32.PeekMessageW(ctypes.byref(message), None, 0, 0, 0)
            attached = bool(user32.AttachThreadInput(helper_thread, worker_gui_thread, True))
            if not attached:
                raise ctypes.WinError(ctypes.get_last_error())
            user32.SetActiveWindow(main["handle"])
            user32.SetFocus(bars[0])
            # ISPSoft 3.24's custom Compile menu occupies this verified point
            # in the menu bar on the worker's own desktop.
            click(bars[0], 155, 20)
            deadline = time.monotonic() + 2.0
            popup = None
            while time.monotonic() < deadline:
                popup = next((item for item in process.windows()
                              if item.get("class_name") == "TdxBarSubMenuControl"
                              and item.get("visible")), None)
                if popup:
                    break
                time.sleep(0.05)
            if popup is None:
                raise RuntimeError("Compile menu did not open on the worker desktop.")
            # The menu has Check at y=10 and Compile at y=34 in the verified
            # ISPSoft 3.24 popup. Refuse the operation if the popup geometry
            # differs so a display/DPI change cannot select another command.
            rect = wintypes.RECT()
            user32.GetWindowRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]
            user32.GetWindowRect.restype = wintypes.BOOL
            if not user32.GetWindowRect(popup["handle"], ctypes.byref(rect)):
                raise ctypes.WinError(ctypes.get_last_error())
            width, height = rect.right - rect.left, rect.bottom - rect.top
            outcome["menu_geometry"] = {"width": width, "height": height}
            if width < 40 or height < 44 or height > 100:
                raise RuntimeError(f"Unqualified Compile menu geometry: {width}x{height}.")
            if evidence_dir is None:
                raise RuntimeError("A session evidence directory is required to verify menu labels.")
            menu_image = evidence_dir / "compile-menu.bmp"
            menu_capture = _capture_private_window_bmp(process, popup["handle"], menu_image)
            menu_text = _run_windows_ocr(menu_image, timeout=15.0)
            if not re.search(r"\bCheck\b", menu_text, re.I) or not re.search(r"\bCompile\b", menu_text, re.I):
                raise RuntimeError("OCR did not confirm both Check and Compile in the opened menu; command was not selected.")
            outcome["menu_evidence"] = menu_capture
            outcome["menu_ocr_text"] = menu_text
            click(popup["handle"], min(40, width - 2),
                  max(1, round(height * (0.20 if command == "check" else 0.65))))
            outcome.update(success=True, status="COMMAND_INVOKED",
                           command_window=popup, input_attached_to_worker=True,
                           user_desktop_switched=False)
        except Exception as exc:
            outcome.update(success=False, status="COMMAND_FAILED", error=str(exc))
        finally:
            if attached:
                user32.AttachThreadInput(helper_thread, worker_gui_thread, False)
            completed.set()

    thread = threading.Thread(target=interact, name="ISPSoftPrivateDesktopInput", daemon=True)
    thread.start()
    if not completed.wait(timeout):
        return {"success": False, "status": "COMMAND_TIMEOUT",
                "error": "Private desktop interaction did not complete before timeout."}
    thread.join(timeout=0.2)
    return outcome


def _capture_private_window_bmp(process: _PrivateDesktopProcess, window_handle: int,
                                target: Path) -> dict[str, Any]:
    """Capture a worker window with PrintWindow without switching desktops."""
    if sys.platform != "win32":
        raise OSError("Windows is required for private desktop capture.")
    user32 = ctypes.WinDLL("user32", use_last_error=True)
    gdi32 = ctypes.WinDLL("gdi32", use_last_error=True)
    class Rect(ctypes.Structure):
        _fields_ = [("left", wintypes.LONG), ("top", wintypes.LONG),
                    ("right", wintypes.LONG), ("bottom", wintypes.LONG)]
    class BitmapInfoHeader(ctypes.Structure):
        _fields_ = [("size", wintypes.DWORD), ("width", wintypes.LONG),
                    ("height", wintypes.LONG), ("planes", wintypes.WORD),
                    ("bits", wintypes.WORD), ("compression", wintypes.DWORD),
                    ("size_image", wintypes.DWORD), ("x_pixels_per_meter", wintypes.LONG),
                    ("y_pixels_per_meter", wintypes.LONG), ("colors_used", wintypes.DWORD),
                    ("colors_important", wintypes.DWORD)]
    user32.GetWindowRect.argtypes = [wintypes.HWND, ctypes.POINTER(Rect)]
    user32.GetWindowRect.restype = wintypes.BOOL
    user32.PrintWindow.argtypes = [wintypes.HWND, wintypes.HDC, wintypes.UINT]
    user32.PrintWindow.restype = wintypes.BOOL
    user32.GetDC.argtypes = [wintypes.HWND]
    user32.GetDC.restype = wintypes.HDC
    user32.ReleaseDC.argtypes = [wintypes.HWND, wintypes.HDC]
    gdi32.CreateCompatibleDC.argtypes = [wintypes.HDC]
    gdi32.CreateCompatibleDC.restype = wintypes.HDC
    gdi32.CreateCompatibleBitmap.argtypes = [wintypes.HDC, ctypes.c_int, ctypes.c_int]
    gdi32.CreateCompatibleBitmap.restype = wintypes.HBITMAP
    gdi32.SelectObject.argtypes = [wintypes.HDC, wintypes.HGDIOBJ]
    gdi32.SelectObject.restype = wintypes.HGDIOBJ
    gdi32.GetDIBits.argtypes = [wintypes.HDC, wintypes.HBITMAP, wintypes.UINT,
                                wintypes.UINT, wintypes.LPVOID, wintypes.LPVOID,
                                wintypes.UINT]
    gdi32.GetDIBits.restype = ctypes.c_int
    gdi32.DeleteObject.argtypes = [wintypes.HGDIOBJ]
    gdi32.DeleteDC.argtypes = [wintypes.HDC]
    rect = Rect()
    if not user32.GetWindowRect(window_handle, ctypes.byref(rect)):
        raise ctypes.WinError(ctypes.get_last_error())
    width, height = rect.right - rect.left, rect.bottom - rect.top
    if width <= 0 or height <= 0 or width * height > 80_000_000:
        raise OSError(f"Invalid private window dimensions: {width}x{height}.")
    screen_dc = user32.GetDC(None)
    if not screen_dc:
        raise ctypes.WinError(ctypes.get_last_error())
    memory_dc = None
    bitmap = None
    previous = None
    try:
        memory_dc = gdi32.CreateCompatibleDC(screen_dc)
        bitmap = gdi32.CreateCompatibleBitmap(screen_dc, width, height)
        if not memory_dc or not bitmap:
            raise ctypes.WinError(ctypes.get_last_error())
        previous = gdi32.SelectObject(memory_dc, bitmap)
        if not user32.PrintWindow(window_handle, memory_dc, 2):
            raise OSError("PrintWindow could not capture the private ISPSoft window.")
        header = BitmapInfoHeader(ctypes.sizeof(BitmapInfoHeader), width, -height,
                                  1, 32, 0, width * height * 4, 0, 0, 0, 0)
        pixels = ctypes.create_string_buffer(width * height * 4)
        rows = gdi32.GetDIBits(memory_dc, bitmap, 0, height, pixels,
                               ctypes.byref(header), 0)
        if rows != height:
            raise OSError(f"Private desktop capture returned {rows} of {height} rows.")
        # BITMAPFILEHEADER (14 bytes) followed by the top-down 32-bit DIB.
        dib_header = struct.pack("<IiiHHIIiiII", ctypes.sizeof(BitmapInfoHeader),
                                 width, -height, 1, 32, 0, width * height * 4,
                                 0, 0, 0, 0)
        file_header = struct.pack("<2sIHHI", b"BM", 14 + len(dib_header) + len(pixels),
                                  0, 0, 14 + len(dib_header))
        target.write_bytes(file_header + dib_header + pixels.raw)
        return {"path": str(target), "width": width, "height": height,
                "sha256": hashlib.sha256(target.read_bytes()).hexdigest(), "private_desktop": process.desktop_name}
    finally:
        if memory_dc and previous:
            gdi32.SelectObject(memory_dc, previous)
        if bitmap:
            gdi32.DeleteObject(bitmap)
        if memory_dc:
            gdi32.DeleteDC(memory_dc)
        user32.ReleaseDC(None, screen_dc)



def find_ide() -> Path:
    if sys.platform != "win32":
        raise RuntimeError("WINDOWS_REQUIRED")
    configured = os.getenv("ISPSOFT_EXE")
    candidates = [Path(configured)] if configured else [
        Path(os.environ.get(key, default)) / "Delta Industrial Automation" / "ISPSoft 3.24" / "NewISPSoft.exe"
        for key, default in (("ProgramFiles(x86)", r"C:\Program Files (x86)"),
                             ("ProgramFiles", r"C:\Program Files"))]
    exe = next((p for p in candidates if p.is_absolute() and p.is_file()), None)
    if not exe or exe.name.lower() != "newispsoft.exe":
        raise RuntimeError("ISPSOFT_NOT_FOUND")
    result = subprocess.run(
        [POWERSHELL, "-NoProfile", "-NonInteractive", "-File",
         str(Path(__file__).with_name("ispsoft_native_ocr.ps1")), "-Probe", str(exe)],
        capture_output=True, text=True, timeout=12, creationflags=subprocess.CREATE_NO_WINDOW)
    if result.returncode:
        raise RuntimeError("OCR_PROBE_FAILED")
    if result.stdout.strip() != "3.24":
        raise RuntimeError("ISPSOFT_VERSION_UNSUPPORTED")
    return exe.resolve()


def compile_copy(exe: Path, project: Path, action: str) -> dict:
    """All paths except the four fixed-name compiler files are private scratch."""
    if _process_ids(exe.name):
        raise RuntimeError("ISPSOFT_BUSY")
    folder = project.parent
    profile = _prepare_background_profile(folder / "profile", project)
    shared = Path(os.environ["APPDATA"]) / "Delta Industrial Automation" / "ISPSoft_New"
    before = _snapshot_compiler_sidecars(shared)
    restore_dir = folder / "prior"
    restore_dir.mkdir()
    for name, data in before.items():
        if data is not None:
            (restore_dir / name).write_bytes(data)
    desktop = "ISPSoftMCP_" + uuid.uuid4().hex
    handle = _create_private_desktop(desktop)
    worker = None
    conflict = False
    result = {"success": False, "status": "WORKER_FAILED", "action": action}
    try:
        worker = _create_private_desktop_process(
            exe, project, dict(os.environ, APPDATA=str(profile)), desktop, handle)

        def main_window():
            nonlocal conflict
            if worker.poll() is not None:
                raise RuntimeError("WORKER_EXITED")
            if set(_process_ids(exe.name)) - {worker.pid}:
                conflict = True
                raise RuntimeError("ISPSOFT_BUSY")
            if any(w["pid"] == worker.pid for w in _ide_windows()):
                raise RuntimeError("DESKTOP_ISOLATION_FAILED")
            return next((w for w in worker.windows() if w["class_name"] == "TMainFrm"
                         and project.stem.casefold() in w["title"].casefold()), None)

        deadline = time.monotonic() + 85
        while not main_window():
            if time.monotonic() >= deadline:
                raise RuntimeError("PROJECT_OPEN_UNCONFIRMED")
            time.sleep(.25)
        result.update(title_match=True, private_desktop=True)
        stamps = {n: (shared / n).stat().st_mtime_ns if (shared / n).exists() else None
                  for n in _COMPILER_SIDECAR_NAMES}
        command = _private_ide_menu_command(worker, action, evidence_dir=folder)
        if not command.get("success"):
            raise RuntimeError(command.get("status", "COMMAND_FAILED"))
        result["menu_verified"] = True
        deadline = time.monotonic() + 35
        while time.monotonic() < deadline:
            time.sleep(.5)
            main = main_window()
            if main is None:
                raise RuntimeError("PROJECT_TITLE_CHANGED")
            image = folder / "ispsoft-result.bmp"
            capture = _capture_private_window_bmp(worker, main["handle"], image)
            text = _run_windows_ocr(image, timeout=15)
            counts = _parse_native_compile_diagnostics(text)
            if counts["compile_pane_detected"] and None not in (counts["errors"], counts["warnings"]):
                result.update(diagnostics=counts, capture_sha256=capture["sha256"])
                if counts["errors"]:
                    result["status"] = "NATIVE_" + action.upper() + "_ERRORS"
                    break
                outputs = {}
                for name, stamp in stamps.items():
                    path = shared / name
                    if path.is_file() and path.stat().st_mtime_ns != stamp and path.stat().st_size:
                        data = path.read_bytes()
                        (folder / name).write_bytes(data)
                        outputs[name] = hashlib.sha256(data).hexdigest()
                result["outputs"] = outputs
                if action == "check" or ("CompiledCode.txt" in outputs and "CompiledProgPos.txt" in outputs):
                    result.update(success=True, status="NATIVE_" + action.upper() + "_PASSED")
                    break
        else:
            result["status"] = "NATIVE_RESULT_UNCONFIRMED"
    except RuntimeError as exc:
        result.update(success=False, status=str(exc))
    finally:
        if worker:
            worker.terminate()
            worker.wait(10)
            worker.close()
        else:
            ctypes.WinDLL("user32").CloseDesktop(wintypes.HANDLE(handle))
        # No restoration while another IDE could be writing these files.
        if conflict or _process_ids(exe.name):
            result.update(success=False, status="CONCURRENT_IDE_SESSION", recovery_required=True)
        else:
            hashes = result.get("outputs") or {n: hashlib.sha256(buf).hexdigest() for n, buf in
                                               _snapshot_compiler_sidecars(shared).items() if buf is not None}
            restored = _restore_compiler_sidecars(shared, before, hashes)
            if not restored["success"] or _snapshot_compiler_sidecars(shared) != before:
                result.update(success=False, status="COMPILER_RESTORE_FAILED", recovery_required=True)
            else:
                result["sidecars_restored"] = True
    return result


def main():
    exe = find_ide()
    if sys.argv[1:] == ["probe"]:
        if _process_ids(exe.name):
            return {"success": False, "status": "ISPSOFT_BUSY"}
        return {"success": True, "status": "AVAILABLE", "version": "3.24"}
    action, filename = sys.argv[1:]
    project = Path(filename).resolve(strict=True)
    if action not in ("check", "compile") or not re.fullmatch(r"ES2__MCP_[0-9a-f]{12}\.isp", project.name):
        raise RuntimeError("INVALID_REQUEST")
    mutex = _try_acquire_native_compile_mutex()
    if not mutex:
        raise RuntimeError("ISPSOFT_BUSY")
    try:
        return compile_copy(exe, project, action)
    finally:
        _release_native_compile_mutex(mutex)


if __name__ == "__main__":
    try:
        response = main()
    except Exception as exc:
        reason = str(exc) if re.fullmatch("[A-Z_]+", str(exc)) else type(exc).__name__
        prior = len(sys.argv) == 3 and (Path(sys.argv[2]).parent / "prior").exists()
        response = {"success": False, "status": reason, "recovery_required": prior}
    print(json.dumps(response))
