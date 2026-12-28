# ISPSoft MCP tool recipes

The JSON examples are the `params` objects for MCP `tools/call` requests. In MCP Inspector, select the tool named in `name` and supply the contents of `arguments`. Use a fresh sample workspace.

## Recipe 1: Audit & Profile an Existing `.isp` Project (Single Turn via Batch)
Use `ispsoft_run_batch` to inspect, statically verify, simulate, and profile a project in one round-trip:

```json
{
  "name": "ispsoft_run_batch",
  "arguments": {
    "return_mode": "all",
    "stop_on_error": false,
    "steps": [
      { "id": "overview", "tool": "ispsoft_get_project_overview", "args": { "project_path": "/workspace/sample_es2.isp" } },
      { "id": "compile", "tool": "ispsoft_static_check_and_compile", "args": { "project_path": "/workspace/sample_es2.isp" } },
      { "id": "sim", "tool": "ispsoft_sim_start", "args": { "project_path": "/workspace/sample_es2.isp", "scan_interval_ms": 50 } },
      { "id": "diag", "tool": "ispsoft_sim_diagnostics", "args": { "session_id": "$steps.sim.session_id", "sample_cycles": 10 } },
      { "id": "close", "tool": "ispsoft_sim_control", "args": { "session_id": "$steps.sim.session_id", "command": "CLOSE" } }
    ]
  }
}
```

## Recipe 2: Safe Ladder (LD) Interlock Edit With OCC Hash Check
1. Request the schemas from `ispsoft_discover_tools` with `hydrate: ["ispsoft_edit_ld_rungs", "ispsoft_validate_il"]`.
2. Read the current POU & `project_content_hash` via `ispsoft_invoke` (`tool: "ispsoft_read_pou"`).
3. Validate new IL syntax via `ispsoft_invoke` (`tool: "ispsoft_validate_il"`).
4. Preview with `dry_run: true` and `expected_content_hash` via `ispsoft_invoke` (`tool: "ispsoft_edit_ld_rungs"`).
5. Commit (`dry_run: false`) and verify interlock behavior in Soft-PLC (`ispsoft_sim_run_sequence`).

## Recipe 3: Closed-Loop Multi-Step Verification in QuickJS-WASM
Pass this JavaScript as the `code` argument to `ispsoft_execute_code` to check the idle and start states.

```js
const sim = await plc.call('ispsoft_sim_start', { project_path: '/workspace/sample_es2.isp', scan_interval_ms: 20 });
if (!sim.success) return sim;
try {
  const seq = await plc.call('ispsoft_sim_run_sequence', {
    session_id: sim.session_id,
    steps: [
      { label: 'idle', cycles: 2, expect: { Y0: false } },
      { label: 'start', bits: { X0: true }, cycles: 2, expect: { Y0: true } }
    ]
  });
  return { status: seq.status, results: seq.results, error: seq.error };
} finally {
  await plc.call('ispsoft_sim_control', { session_id: sim.session_id, command: 'CLOSE' });
}
```

## Recipe 4: Export & Download Complete PLC Engineering PDF Dossier
Generate a multi-section PDF with software-rendered vector Ladder Diagrams, variables, cross-references, HWCONFIG, Modbus map, and static audit:

```json
{
  "name": "ispsoft_invoke",
  "arguments": {
    "tool": "ispsoft_export_project_pdf",
    "args": {
      "project_path": "/workspace/sample_es2.isp",
      "author": "Controls Engineering",
      "plant_area": "Pump Skid 01"
    }
  }
}
```

Download the generated PDF through any of three channels:
- **Workspace File**: Saved at `pdf_path` (e.g. `/workspace/reports/sample_es2_documentation.pdf`) — retrieve binary over pure MCP via `ispsoft_manage_workspace_files` (`action: "download_base64"`), or pass `include_base64: true`.
- **MCP Binary Resource**: `resources/read` on `ispsoft://projects/sample_es2.isp/documentation.pdf` (`mimeType: "application/pdf"`, `blob: "<base64>"`).
- **Direct HTTP Download**: `GET /api/projects/pdf?path=/workspace/sample_es2.isp` or `GET /api/projects/download?path=/workspace/reports/sample_es2_documentation.pdf`.
