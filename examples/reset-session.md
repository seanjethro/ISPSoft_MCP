# Why doesn’t Reset clear M10?

[Watch the session](reset-session.gif) · [Inspect the captured calls](reset-session.jsonl) · [Run the replay](../README.md#quickstart)

Codex CLI 0.180.0 used the local ISPSoft MCP server over stdio in an isolated workspace. The GIF condenses the recorded CLI events into 22 seconds. The headings, ladder sketches and comparison table are annotations. Assistant quotes are excerpts. The [event log](reset-session.jsonl) preserves the prompt, all 22 `ispsoft_invoke` requests and their decoded results, plus selected replies. It omits discovery calls, transport envelopes and idle time.

For the recording, the server used gateway mode, `ISPSOFT_MCP_MAX_RESPONSE_TOKENS=12000` to keep results inline, and `ISPSOFT_LIVE_PLC_WRITES_ENABLED=false`. The offline replay uses the same settings. The desktop snippets keep the normal response limit, so a client may need to retrieve a large result with `ispsoft_read_artifact`.

## Prompt

> Why doesn’t Reset clear M10? Investigate /workspace/sample_es2.isp offline with ISPSoft MCP only. Fix a separate /workspace/reset.isp copy and verify the result. Leave the sample untouched.
>
> Use only the ispsoft MCP server, with no shell, network, native IDE, hardware or other tools. Compare the basic static check, formal static proof and project cross-references. Read Prog0, explain the cause and propose the correction before editing. Validate IL, dry-run the ladder append with the original project hash, then write a backed-up candidate with in_place=false and expected_content_hash. Read it back. Rerun both checks and confirm the active reset contact. Verify the original and backup hashes.
>
> Run two fresh simulator sessions at 100 ms per scan, one per project. Hold X0 for 49 scans, then 1 more scan, drop X0 for one scan, set X2 for one scan, hold it one more scan and release for one. Use ispsoft_sim_run_sequence with six steps and expect X0,T0,X2,M10 on each step so the observed values are returned. Close both sessions. Show the measured traces and any limits of the result. Keep progress updates brief. This isolated sample session will be published. Use only virtual project paths.

## Diagnosis

> I’ll inspect Prog0 and compare the three offline reports before proposing a change.

The `ispsoft_read_pou` result for `Prog0` shows three networks. When T0 finishes, the third network increments D10 and sets M10. The label on X2 comes from the device directory. No active logic reads it.

> The basic check passed, but formal proof flagged M10’s missing reset and the unused X2 pushbutton. Cross-references confirm X2 has no reader.

| Operation | Original | Copy |
| --- | --- | --- |
| `ispsoft_static_check_and_compile` | STATIC_CHECK_PASSED | STATIC_CHECK_PASSED |
| `ispsoft_formal_static_proof` | FAILED, 2 findings | PROVEN_CLEAN, 0 findings |
| `ispsoft_project_cross_references` | X2 absent, 1 M10 write | 1 X2 read, 2 M10 writes |

The two original findings were `LATCH_WITHOUT_RESET` on M10 and `FLOATING_OR_UNREFERENCED_IO` on X2. The formal verdict covers the server’s 11 checks. See the [original PDF](sample-es2.pdf) for the ladder, device table and audit.

## Edit and readback

> I’ll append an active `LD X2` / `RST M10` rung after Prog0’s `SET M10`…

```text
LD X2
RST M10
```

`ispsoft_validate_il` returned two valid ES2 instructions. Both `ispsoft_edit_ld_rungs` requests used the source project hash and `in_place: false`. The preview returned `DRY_RUN_PASSED` and 4 networks. The write returned `GENERATED_UNCOMPILED`. Reading `Prog0` back showed the three original networks and one active X2 contact driving an M10 reset coil in network 4.

`ispsoft_inspect_project` returned identical SHA-256 hashes for the original before and after the edit and for the backup, `reset.before.isp`. The copy's hash matched the editor's write result.

```text
Original and backup   977d54b79e5a9186cf5cd84ac1752606bc4330313369830a2ce1b64d2fa2e929
Copy                  59929d448dfbbe0c84b1ff314f1bd38774ade79122a3c9ea75f3093d1405144d
```

## Measured results

`ispsoft_sim_start` created a fresh 100 ms session for each project. The table pairs the **observed** fields from both `ispsoft_sim_run_sequence` responses.

| Scan | X0 | T0 | X2 | Original M10 | Copy M10 |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 49 | 1 | 0 | 0 | 0 | 0 |
| 50 | 1 | 1 | 0 | 1 | 1 |
| 51 | 0 | 0 | 0 | 1 | 1 |
| 52 | 0 | 0 | 1 | 1 | 0 |
| 53 | 0 | 0 | 1 | 1 | 0 |
| 54 | 0 | 0 | 0 | 1 | 0 |

![Scan trace showing both M10 values diverging on the rising edge of X2 at scan 52.](reset-trace.svg)

> M10 clears on the first reset scan and remains clear after release. The five-second timer behavior is preserved in this sequence.

Both sequences passed their own expectations. The original test expected the fault. The copy had to clear M10. `ispsoft_sim_control` returned `SESSION_CLOSED` for both sessions.

**Scope.** X0 and T0 dropped on scan 51, before X2 went high. If the set condition remains active, M10 can latch again after reset is released. This run did not test that case. There was no native compile, download or physical I/O test.

The separate [replay](reset-replay.mjs) uses no AI service. It measures every scan and checks the recorded findings and both traces against fresh results.
