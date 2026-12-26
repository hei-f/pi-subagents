import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import {
	acceptanceFailureMessage,
	evaluateAcceptance,
	formatAcceptancePrompt,
	resolveAcceptanceReportMode,
	resolveEffectiveAcceptance,
} from "../../src/runs/shared/acceptance.ts";
import {
	createStructuredOutputRuntime,
	createStructuredOutputToolParameters,
} from "../../src/runs/shared/structured-output.ts";
import { buildRunnerChildLaunch } from "../../src/runs/background/runner-child-launch.ts";

describe("fork without child acceptance prompt injection", () => {
	it("formats no acceptance prompt for any policy or structured output mode", () => {
		const checked = resolveEffectiveAcceptance({
			agentName: "worker",
			acceptanceRole: "writer",
			task: "Implement the change",
			explicit: { level: "checked", criteria: ["Ship the change"], evidence: ["changed-files"] },
		});
		const verified = resolveEffectiveAcceptance({
			agentName: "worker",
			task: "Verify the change",
			explicit: { level: "verified", verify: [{ id: "gate", command: `${process.execPath} -e "process.exit(0)"` }] },
		});

		for (const acceptance of [checked, verified]) {
			for (const options of [{}, { structuredOutput: true }, { reportOptional: true }]) {
				assert.equal(formatAcceptancePrompt(acceptance, options), "");
			}
		}
	});

	it("removes the dedicated structured_output acceptanceReport field and runtime requirement", () => {
		const schema = { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] } as const;
		for (const policy of [undefined, false, "checked", { level: "verified", verify: [{ id: "gate", command: "true" }] }, { level: "checked", report: "on" }]) {
			assert.equal(resolveAcceptanceReportMode(policy), "off");
		}
		const parameters = createStructuredOutputToolParameters(schema as unknown as import("../../src/shared/types.ts").JsonSchemaObject);
		assert.deepEqual(parameters, {
			type: "object",
			properties: { value: schema },
			required: ["value"],
			additionalProperties: false,
		});
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fork-no-acceptance-schema-"));
		try {
			const runtime = createStructuredOutputRuntime(schema as unknown as import("../../src/shared/types.ts").JsonSchemaObject, dir, { acceptanceReport: "required" });
			assert.equal(runtime.acceptanceReportPath, undefined);
			assert.equal(runtime.acceptanceReportRequired, undefined);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("does not reject a missing child report while explicit host verification still runs", async () => {
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "fork-no-acceptance-report-"));
		try {
			const marker = path.join(cwd, "gate-ran.txt");
			const acceptance = resolveEffectiveAcceptance({
				agentName: "worker",
				task: "Implement and verify",
				explicit: {
					level: "verified",
					criteria: ["Return the requested change"],
					evidence: ["changed-files", "commands-run"],
					verify: [{ id: "gate", command: `${process.execPath} -e "require('node:fs').writeFileSync('gate-ran.txt', 'ok')"` }],
				},
			});
			const ledger = await evaluateAcceptance({ acceptance, output: "Done without an acceptance report", cwd });

			assert.equal(ledger.status, "verified");
			assert.equal(acceptanceFailureMessage(ledger), undefined);
			assert.equal(ledger.runtimeChecks.some((check) => check.id === "attestation" && check.status === "failed"), false);
			assert.deepEqual(ledger.verifyRuns.map((run) => [run.id, run.status]), [["gate", "passed"]]);
			assert.equal(fs.readFileSync(marker, "utf-8"), "ok");
		} finally {
			fs.rmSync(cwd, { recursive: true, force: true });
		}
	});

	it("still rejects a failed explicit host verification without a child report", async () => {
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "fork-failed-gate-"));
		try {
			const acceptance = resolveEffectiveAcceptance({
				agentName: "worker",
				task: "Implement and verify",
				explicit: { level: "verified", verify: [{ id: "bad-gate", command: `${process.execPath} -e "process.exit(7)"` }] },
			});
			const ledger = await evaluateAcceptance({ acceptance, output: "Done without an acceptance report", cwd });

			assert.equal(ledger.status, "rejected");
			assert.deepEqual(ledger.verifyRuns.map((run) => [run.id, run.status]), [["bad-gate", "failed"]]);
			assert.match(acceptanceFailureMessage(ledger) ?? "", /acceptance verification 'bad-gate' failed/i);
		} finally {
			fs.rmSync(cwd, { recursive: true, force: true });
		}
	});

	it("keeps fresh and resumed runner launches free of acceptance prompt text", () => {
		const acceptance = resolveEffectiveAcceptance({
			agentName: "worker",
			task: "Implement the change",
			explicit: { level: "checked", criteria: ["Ship the change"], evidence: ["changed-files"] },
		});
		for (const resume of [false, true]) {
			const launch = buildRunnerChildLaunch({
				agent: "worker",
				task: "Implement the change",
				systemPrompt: "KEEP_CHILD_SYSTEM_PROMPT",
				inheritProjectContext: false,
				inheritGlobalContext: false,
				inheritSkills: false,
				effectiveAcceptance: acceptance,
				...(resume ? { restoresOwnSession: true } : {}),
			}, { cwd: process.cwd(), id: "run", flatIndex: 0 }, { sessionEnabled: true, watchdogStatus() {} });
			const serialized = JSON.stringify(launch.session);
			assert.match(serialized, /KEEP_CHILD_SYSTEM_PROMPT/, `${resume ? "resume" : "fresh"} launch keeps the child system prompt`);
			assert.doesNotMatch(serialized, /Acceptance Contract|criteriaSatisfied|acceptance-report|acceptanceReport/, `${resume ? "resume" : "fresh"} launch injects no acceptance instructions`);
		}
	});
});
