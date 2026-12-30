# Verify an ES2 ladder with ISPSoft 3.24

Use a trusted, local Windows session with the English ISPSoft 3.24 interface, Windows PowerShell and Windows OCR. Install Python 3.10 or newer and build the server with Node.js 20 or newer. Close ISPSoft before the test. The worker refuses to use an existing IDE session.

## Reproduce the native test

Use **a copy of an actual ES2 project saved by ISPSoft**. Keep its matching `.ini` file beside it if present. Choose a simple project containing one ladder program called `Prog0`, or pass the program name as a second argument. The synthetic sample shipped with the server is for offline simulation only.

```powershell
npm install
npm run build
npm run verify:native -- "C:\PLC\Lab\Example.isp" Prog0
```

The test enables the integration only for its isolated MCP child process. It copies the project to a temporary workspace, validates the following program, previews the edit and saves a new candidate and rollback copy.

```text
LD X0
OR X1
SET M10

LD X2
RST M10

LD M10
OUT Y0
```

The simulator pulses X1, releases it, pulses X2 and releases it. The test requires M10 and Y0 to turn on, stay on, clear and stay clear. It then runs **Check** and **Compile** separately against the same saved candidate. A passing test requires zero errors and warnings, matching instructions in the vendor-generated project, unchanged original and backup bytes and restored compiler files. No PLC connection or project download is involved.

## Enable the tool in a local MCP client

Add `ISPSOFT_NATIVE_ENABLED=true` to the server environment in the [client configuration](clients.md). Restart the server. If needed, set `ISPSOFT_PYTHON` and `ISPSOFT_EXE` to absolute local paths to Python and `NewISPSoft.exe`. The default install path is under `Delta Industrial Automation\ISPSoft 3.24` in Program Files. The integration starts a desktop application and processes local project files. Use a dedicated local stdio server with trusted projects. A native request occupies its server process until cleanup completes. Allow at least four minutes per request in the client.

1. Inspect `ispsoft_get_capabilities` → `operations.native_windows_ide_automation`. Availability requires opt-in, a working Python helper, the expected ISPSoft version, OCR and an idle IDE.
2. Use `ispsoft_read_pou` to obtain the current **project** hash. Preview a change with `dry_run: true`, save to a new path with `in_place: false` and compare the candidate and backup with the intended change. Re-read after any external save.
3. Invoke `ispsoft_compile_and_check` with the candidate path and its own hash. In gateway mode the arguments for `ispsoft_invoke` are

```json
{
  "tool": "ispsoft_compile_and_check",
  "args": {
    "project_path": "/workspace/candidate.isp",
    "expected_content_hash": "isp:sha256:<candidate digest>",
    "action": "compile"
  }
}
```

| Result | Evidence |
| --- | --- |
| `DRY_RUN_PASSED` | Offline static validation only. |
| `NATIVE_CHECK_PASSED` | ISPSoft Check diagnostics. No compiled project or readback. |
| `NATIVE_COMPILE_READBACK_VERIFIED` | ISPSoft Compile diagnostics, fresh compiled code and instruction positions, plus a matching `.~isp` ladder. Review the warning count separately. |
| `NATIVE_PROJECT_REQUIRED` or `UNSUPPORTED_NATIVE_LADDER` | Supply a supported vendor project or use `ispsoft_static_check_and_compile` for offline analysis. |

The qualified subset is ISPSoft 3.24 ES2 ladder programs with contacts, parallel links and OUT, SET or RST coils. The worker uses a private Windows desktop, verifies the project window and menu by process and OCR, and operates on a unique scratch copy. Readback compares program names, activation, network order and IDs, physical node and link data and the decoded instruction sequence. The compiler may normalize comments, line endings and edit flags. The check covers the ladder in the vendor project. It does not read controller memory or prove machine behavior.

## Recovery

ISPSoft can write four shared compiler files even when its project and profile are isolated. The worker serializes access, saves the previous bytes and checks restoration before reporting success. Keep other IDE sessions closed until the request completes. If a concurrent session or restoration failure occurs, stop and review the returned `recovery_directory`. Its `prior` folder contains previous compiler files. Preserve any newer work before reconciling those files with the ISPSoft profile. Keep recovery data private because it can contain project files, screenshots and local settings.

A timeout, unreadable diagnostics, changed project, missing output or mismatched ladder cannot produce verified readback. Resolve the reported condition before retrying. Review the [operating limits](live-io.md) separately before field work.
