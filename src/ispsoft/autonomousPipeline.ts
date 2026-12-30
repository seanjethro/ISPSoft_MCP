import {
  ActuatorFeedbackLoop,
  AnalogProcessLoop,
  FatSuiteDocument,
  FatStepResult,
  PlantTwinPresetId,
} from './simVerification.js';
import {
  controlSimulator,
  manageSimFatSuite,
  manageSimPlantTwin,
  manageSimSafetyInvariants,
  runSimPowerCycle,
  runSimSafetyAudit,
  startSimulatorSession,
} from './simulator.js';
import {
  AdversarialFuzzOptions,
  DeepStaticProofReport,
  runAdversarialFaultFuzzer,
  runDeepStaticProofs,
} from './formalVerify.js';
import { generateCommissioningHandoverPack } from './commissioningPack.js';
import { normalizeVirtualPath, readFileBuffer } from './workspace.js';
import { computeContentHash } from './limits.js';

export interface AutonomousVerifyInput {
  project_path: string;
  plant_preset?: PlantTwinPresetId;
  actuator_loops?: ActuatorFeedbackLoop[];
  analog_loops?: AnalogProcessLoop[];
  safety_invariants?: Array<{ name: string; expression: string; description?: string; severity?: 'critical' | 'warning' }>;
  fat_suite?: FatSuiteDocument;
  fat_suite_path?: string;
  fuzz_options?: AdversarialFuzzOptions;
  run_adversarial_fuzz?: boolean;
  run_power_cycle_retain_audit?: boolean;
  min_coverage_pct?: number;
  generate_handover_on_pass?: boolean;
  engineer_name?: string;
  plant_area?: string;
}

export interface ActionableDefect {
  rank: number;
  stage: 'STATIC_PROOF' | 'FAT_SUITE' | 'ADVERSARIAL_FUZZ' | 'PRE_DOWNLOAD_AUDIT' | 'RETAIN_AUDIT' | 'COVERAGE';
  severity: 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'INFO';
  rule: string;
  location: string;
  symbol: string;
  message: string;
  recommended_tool: string;
  remediation: string;
  counterexample?: Record<string, unknown>;
}

const SEVERITY_ORDER: Record<ActionableDefect['severity'], number> = {
  CRITICAL: 0,
  HIGH: 1,
  MEDIUM: 2,
  INFO: 3,
};

export function runAutonomousVerifyLoop(input: AutonomousVerifyInput) {
  const normPath = normalizeVirtualPath(input.project_path);
  const defects: Omit<ActionableDefect, 'rank'>[] = [];

  // Stage 1: Deep Static Formal Proofs (Octal, 32-bit overlap, double coils, write-to-X, unresettable latch, SFC deadlock, races)
  const staticProof: DeepStaticProofReport = runDeepStaticProofs(normPath);
  for (const f of staticProof.findings) {
    defects.push({
      stage: 'STATIC_PROOF',
      severity: f.severity,
      rule: f.rule,
      location: `${f.pou}:${f.location}`,
      symbol: f.symbol,
      message: f.message,
      recommended_tool:
        f.rule === 'ILLEGAL_OCTAL_XY' || f.rule === 'REGISTER_32BIT_OVERLAP' || f.rule === 'REGISTER_32BIT_UNALIGNED'
          ? 'ispsoft_refactor_symbol'
          : f.rule === 'SFC_DEADLOCK_OR_UNREACHABLE'
            ? 'ispsoft_write_sfc_pou'
            : 'ispsoft_apply_project_transaction',
      remediation: f.remediation,
    });
  }

  // Stage 2: Soft-PLC Simulation + Plant Twin + Automated FAT Suite + Retain Power-Cycle + Coverage
  let fatResult: {
    total: number;
    passed: number;
    failed: number;
    scenarios: Array<{ id: string; name: string; passed: boolean; error?: string; failed_steps: FatStepResult[] }>;
  } = { total: 0, passed: 0, failed: 0, scenarios: [] };
  let coveragePct = 0;
  let warmRetainedCount = 0;
  let coldResetCount = 0;
  let auditVerdict = 'NOT_RUN';

  const hasCompileBlockers = staticProof.findings.some((f) => f.rule === 'COMPILE_ERROR');
  if (!hasCompileBlockers) {
    const sess = startSimulatorSession(normPath, 50);
    const sid = sess.session_id;
    try {
      if (sess.project_hash !== staticProof.project_content_hash) throw new Error('Project changed before FAT');
      if (input.plant_preset) {
        manageSimPlantTwin(sid, {
          action: 'load_preset',
          preset_id: input.plant_preset,
          apply_suggested_invariants: true,
          source: 'mcp',
        });
      } else if ((input.actuator_loops?.length ?? 0) > 0 || (input.analog_loops?.length ?? 0) > 0) {
        manageSimPlantTwin(sid, { action: 'set_enabled', enabled: true, source: 'mcp' });
        for (const a of input.actuator_loops ?? []) {
          manageSimPlantTwin(sid, { action: 'upsert_actuator', actuator: a, source: 'mcp' });
        }
        for (const an of input.analog_loops ?? []) {
          manageSimPlantTwin(sid, { action: 'upsert_analog', analog: an, source: 'mcp' });
        }
      }

      for (const inv of input.safety_invariants ?? []) {
        manageSimSafetyInvariants(sid, {
          action: 'add',
          name: inv.name,
          expression: inv.expression,
          description: inv.description,
          severity: inv.severity ?? 'critical',
          stop_on_violation: false,
          source: 'mcp',
        });
      }

      const fatRun = manageSimFatSuite(sid, {
        action: 'run',
        suite: input.fat_suite,
        suite_path: input.fat_suite_path,
        source: 'mcp',
      });
      const result = fatRun.result;
      if (!result || result.project_hash !== staticProof.project_content_hash || !result.scenarios_total || result.scenarios_total !== result.scenario_results.length ||
          result.scenario_results.some(s => !s.steps_total || s.step_results.length !== s.steps_total)) {
        throw new Error('No FAT scenarios reported. Verification is incomplete.');
      }
      coveragePct = result.coverage_percent;
      fatResult = {
        total: result.scenarios_total,
        passed: result.scenarios_passed,
        failed: result.scenarios_total - result.scenarios_passed,
        scenarios: result.scenario_results.map((s) => {
          const failed_steps = s.step_results.filter(item => !item.passed);
          const [step] = failed_steps;
          const error = step?.error || step?.mismatches?.map(
            m => `${m.address} expected ${m.expected}, observed ${m.actual}`,
          ).join(', ');
          return { id: s.id, name: s.name, passed: s.passed, failed_steps, ...(error ? { error } : {}) };
        }),
      };
      if (result.passed !== (fatResult.failed === 0 && result.invariant_violations === 0) ||
          !Number.isFinite(coveragePct) || fatResult.scenarios.some(s => s.passed && s.failed_steps.length) ||
          fatResult.passed !== fatResult.scenarios.filter(s => s.passed).length) {
        throw new Error('FAT result is inconsistent. Verification is incomplete.');
      }
      if (result.invariant_violations > 0) {
        defects.push({
          stage: 'FAT_SUITE', severity: 'CRITICAL', rule: 'FAT_INVARIANT_VIOLATION',
          location: result.suite_id, symbol: result.suite_name,
          message: String(result.invariant_violations) + ' safety invariant violations occurred during FAT.',
          recommended_tool: 'ispsoft_apply_project_transaction',
          remediation: 'Review the violations and repeat the acceptance tests after correcting the logic.',
        });
      }

      for (const sc of fatResult.scenarios) {
        if (!sc.passed) {
          defects.push({
            stage: 'FAT_SUITE',
            severity: 'CRITICAL',
            rule: 'FAT_SCENARIO_FAILED',
            location: `FAT:${sc.id}`,
            symbol: sc.name,
            message: `FAT scenario "${sc.name}" failed: ${sc.error ?? 'assertion mismatch'}`,
            recommended_tool: 'ispsoft_apply_project_transaction',
            remediation: `Inspect failing FAT step in "${sc.name}", fix PLC logic, and re-run ispsoft_autonomous_verify_loop.`,
          });
        }
      }

      if (input.run_power_cycle_retain_audit !== false) {
        const warm = runSimPowerCycle(sid, 'WARM', 'mcp');
        warmRetainedCount = warm.audit.retained_count;
        const cold = runSimPowerCycle(sid, 'COLD', 'mcp');
        coldResetCount = cold.audit.reset_count;
      }

      const minCov = input.min_coverage_pct ?? 0;
      if (minCov > 0 && coveragePct < minCov) {
        defects.push({
          stage: 'COVERAGE',
          severity: 'HIGH',
          rule: 'LOW_COVERAGE',
          location: 'SIM_COVERAGE',
          symbol: `${coveragePct}%`,
          message: `Execution coverage (${coveragePct}%) is below required threshold (${minCov}%).`,
          recommended_tool: 'ispsoft_sim_fat_suite',
          remediation: `Add FAT test scenarios covering unexercised LD rungs, ST branches, or SFC transitions.`,
        });
      }

      const audit = runSimSafetyAudit(sid);
      auditVerdict = audit.verdict;
      for (const chk of audit.checks) {
        if (chk.status === 'fail') {
          defects.push({
            stage: 'PRE_DOWNLOAD_AUDIT',
            severity: 'HIGH',
            rule: `AUDIT_${chk.category.toUpperCase()}`,
            location: chk.id,
            symbol: chk.category,
            message: chk.message,
            recommended_tool: 'ispsoft_apply_project_transaction',
            remediation: chk.remediation ?? 'Resolve safety audit failure before commissioning.',
          });
        }
      }
    } finally {
      try {
        controlSimulator(sid, 'CLOSE');
      } catch {
        // ignore
      }
    }
  }

  // Stage 3: Adversarial Fault Fuzzer (E-Stop, 4-20mA wire break, stuck feedback, Start+Stop conflict, chatter, mid-cycle power loss)
  const fuzzReport =
    input.run_adversarial_fuzz !== false && !hasCompileBlockers
      ? runAdversarialFaultFuzzer(normPath, {
          plant_preset: input.plant_preset,
          actuator_loops: input.actuator_loops,
          analog_loops: input.analog_loops,
          safety_invariants: input.safety_invariants,
          ...input.fuzz_options,
        })
      : null;

  if (fuzzReport) {
    for (const cx of fuzzReport.counterexamples) {
      defects.push({
        stage: 'ADVERSARIAL_FUZZ',
        severity: cx.severity,
        rule: `FUZZ_${cx.scenario.toUpperCase()}`,
        location: `Scan#${cx.failing_scan}`,
        symbol: cx.scenario,
        message: cx.message,
        recommended_tool: 'ispsoft_apply_project_transaction',
        remediation: cx.remediation,
        counterexample: {
          fault_injected: cx.fault_injected,
          failing_scan: cx.failing_scan,
          violated_invariants: cx.violated_invariants,
          observed_outputs: cx.observed_outputs,
        },
      });
    }
  }

  // Rank defects by severity (CRITICAL -> HIGH -> MEDIUM -> INFO)
  defects.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
  const rankedDefects: ActionableDefect[] = defects.map((d, idx) => ({ rank: idx + 1, ...d }));

  const blockingCount = rankedDefects.filter((d) => d.severity === 'CRITICAL' || d.severity === 'HIGH').length;
  if (computeContentHash('isp', readFileBuffer(normPath)) !== staticProof.project_content_hash ||
      (fuzzReport && fuzzReport.project_content_hash !== staticProof.project_content_hash)) {
    throw new Error('Project changed during verification. Repeat all stages on one version.');
  }
  const complete = fatResult.total > 0 && !!fuzzReport?.scenarios_executed &&
    auditVerdict !== 'NOT_RUN' && input.run_power_cycle_retain_audit !== false;
  const offlinePassed = complete && auditVerdict !== 'FAIL' && !blockingCount && !!fuzzReport?.survived_all && fatResult.failed === 0;

  // Stage 4: Only a complete offline pass can produce an automatic handover.
  const handoverPack =
    offlinePassed && input.generate_handover_on_pass
      ? generateCommissioningHandoverPack({
          project_path: normPath,
          engineer_name: input.engineer_name,
          plant_area: input.plant_area,
          static_proof: staticProof,
          fuzz_report: fuzzReport ?? undefined,
          fat_summary: {
            project_content_hash: staticProof.project_content_hash,
            passed: fatResult.passed,
            failed: fatResult.failed,
            total: fatResult.total,
            coverage_pct: coveragePct,
          },
        })
      : null;

  return {
    success: true,
    project_path: normPath,
    project_content_hash: staticProof.project_content_hash,
    model: staticProof.model,
    ready_for_field_commissioning: false,
    offline_verification_passed: offlinePassed,
    verdict: blockingCount ? 'DEFECTS_FOUND_HEAL_REQUIRED' : !complete ? 'VERIFICATION_INCOMPLETE'
      : offlinePassed ? (rankedDefects.length ? 'OFFLINE_PASSED_WITH_ADVISORIES' : 'OFFLINE_PASSED') : 'OFFLINE_FAILED',
    blocking_defect_count: blockingCount,
    total_defect_count: rankedDefects.length,
    stages: {
      static_proof: {
        verdict: staticProof.verdict,
        summary: staticProof.summary,
      },
      fat_suite: fatResult,
      adversarial_fuzz: fuzzReport
        ? {
            survived_all: fuzzReport.survived_all,
            passed: fuzzReport.scenarios_passed,
            failed: fuzzReport.scenarios_failed,
            executed: fuzzReport.scenarios_executed,
          }
        : { skipped: true },
      power_cycle_retain: {
        skipped: hasCompileBlockers || input.run_power_cycle_retain_audit === false,
        warm_retained_count: warmRetainedCount,
        cold_reset_count: coldResetCount,
      },
      coverage_pct: coveragePct,
      pre_download_audit: auditVerdict,
    },
    defects: rankedDefects,
    next_agent_action: offlinePassed
      ? 'Offline checks passed. Review the tested scenarios before any field work.'
      : blockingCount ? 'Resolve the blocking defects and repeat verification.'
        : 'Complete all verification stages and review the results.',
    ...(handoverPack ? { handover_pack: handoverPack } : {}),
  };
}
