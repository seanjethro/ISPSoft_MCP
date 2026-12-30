# Live I/O and verification limits

[The README example](../examples/reset-check.mjs) uses only a temporary workspace and the built-in Soft-PLC. It never requests a network connection. **Live PLC writes are off by default.** Local project files are writable, so work on copies.

## What the tests establish

| Check | Evidence | Limit |
| --- | --- | --- |
| `npm run example` | A real MCP stdio client reproduces a missing reset path in the ES2 sample. | The static checker is an offline analyzer. Hardware timing, wiring, and vendor compilation remain unverified. |
| `npm run verify:es2` | Compares standalone and combined factory acceptance tests (FAT), reports and stale-write guards in a disposable workspace. | At 50 ms per scan the disabled and contradictory resets both miss M10 assertions on scans 102–104. Holding X0 high can set M10 again after reset release. |
| [Native integration test](native-ispsoft.md) | Checks one ES2 candidate in the simulator and ISPSoft 3.24, including vendor-generated ladder readback and rollback bytes. | Requires local Windows software and an actual vendor project. No physical PLC readback or download. |
| `npm run demo` | A loopback Modbus TCP server accepts one authorized simulated change, rejects a duplicate, and freezes further writes on a simulated fault. | The script plays both the requester and the reviewer using temporary credentials. It never contacts a physical controller. |
| `npm run verify` | The harness checks schemas, both transports, HTTP authentication responses, and PDF structure. | Passing checks do not establish field readiness, certification, or functional safety. |

Static analysis skips disabled networks, inactive programs and programs missing from an explicit task schedule. It tests ordinary ladder contact conditions for contradictions within a limit of ten distinct bits and 64 operations. A satisfiable condition may still be unreachable in a particular sequence. Complex reset conditions require separate review. Use application-specific FAT scenarios to exercise machine behavior.

`ispsoft_autonomous_verify_loop` reports measured FAT coverage before power-cycle testing. Only a completed offline pass can trigger its automatic handover. A standalone `ispsoft_generate_commissioning_pack` has no FAT result and cannot certify a complete pass. Check the project hash, `offline_verification` and per-stage evidence in the saved manifest. The field approval flag remains false.

The demo also compares the five gateway schemas with the uncompressed catalog using the [character-based estimate](../src/ispsoft/tokenOptimizer.ts) of 3.7 characters per token. Actual client tokenization varies.

## What the loopback demo does

Run `npm run demo` from the clone. [The script](../scripts/demo.ts) creates a simulated ES2 pump and binds the Modbus server to `127.0.0.1` on an ephemeral port.

1. A direct write fails with `LIVE_PLC_WRITE_BLOCKED`. A self-confirmation flag cannot grant permission.
2. The script enables the permit flow in its own process. An empty address list, a protected tag, and a change beyond the allowed step size each block a request.
3. The example reviewer signs one request to change `D202` from 750 to 820 RPM. Two concurrent calls present the same permit. One succeeds and reads back 820, the other fails.
4. A second change triggers the configured watchdog check with `M600` high. The server freezes further writes and verifies the local audit chain.

**Freezing writes only affects this server.** It cannot stop a running machine, disconnect power, or replace independent safeguards.

## Where authority lives

| Boundary | Behavior |
| --- | --- |
| Network | Non-loopback PLC targets require an entry in `ISPSOFT_ALLOWED_PLC_HOSTS`. This applies to reads as well as writes. |
| MCP client | `ispsoft_safety_status` reports the current mode. `ispsoft_propose_live_change` can request a change. The MCP catalog contains no approval, policy editing, or freeze release tool. |
| Human review | The HTTP `/api/safety/*` routes require separate human credentials. A reviewer can inspect a proposal, approve or reject it, and manage policy. Approval issues a short-lived, single-use permit. |
| Write checks | The server checks write enablement, signing configuration, target, address policy, permit, and baseline. Extra limits, a controller permissive, a required simulation, dual approval, and watchdog devices depend on policy. |
| Evidence | Review the backup, device readback, and audit record. The local hash chain can detect altered records within a retained ledger. It cannot establish that an entire file was never replaced or deleted. |

The server defaults to an empty writable address list. Keep `ISPSOFT_LIVE_PLC_WRITES_ENABLED` off for local development. Keep `ISPSOFT_PERMIT_SIGNING_SECRET`, human credentials, and `ISPSOFT_OT_SAFETY_DIR` out of the workspace and outside the assistant’s reach. An assistant with shell or filesystem access can have privileges beyond its MCP tools. Use separate operating-system permissions and network controls for those boundaries.

## Before any field use

Have a qualified controls engineer review model compatibility, interlocks, failure modes, backups, and the recovery procedure. Validate a candidate with vendor tooling and a controlled commissioning process. Retain independent physical safety systems. See [NIST SP 800-82 Rev. 3](https://csrc.nist.gov/pubs/sp/800/82/r3/final) for general OT security guidance.

[Policy defaults](../src/ispsoft/safety/policy.ts) · [Execution checks](../src/ispsoft/safety/gate.ts) · [Human review routes](../server.ts) · [Environment variables](../.env.example)
