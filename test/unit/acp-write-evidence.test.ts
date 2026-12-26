import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	createWriteToolDefinition,
	type ExtensionAPI,
	type ExtensionContext,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { consumeAcpRootStartupSignal, isAcpManagedRoot } from "../../src/shared/acp-managed-root.ts";
import { resolvePiLaunchToolPlan } from "../../src/runs/shared/child-tool-plan.ts";
import { resolveRuntimeModulePath } from "../../src/shared/runtime-module-path.ts";
import firstPartyWriteCollector, {
	type FirstPartyWriteCollectorSnapshot,
} from "../../src/runs/shared/first-party-write-collector.ts";

const SCOPE_KEY = Symbol.for("pi-subagents.acpManagedRootScope.v1");
const ENV_NAME = "PI_ACP_MANAGED_PARENT_PID";

function resetScope(): void {
	delete (globalThis as Record<symbol, unknown>)[SCOPE_KEY];
}

function tempRoot(t: { after: (fn: () => void) => void }, prefix: string): string {
	const root = mkdtempSync(path.join(tmpdir(), prefix));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return root;
}

function withStartupSignal<T>(fn: () => T, marker: string | undefined = String(process.ppid), argv: string[] = ["node", "pi", "--mode", "rpc"]): T {
	const previousArgv = process.argv;
	const previousMarker = process.env[ENV_NAME];
	const previousChild = process.env.PI_SUBAGENT_CHILD;
	try {
		process.argv = argv;
		if (marker === undefined) delete process.env[ENV_NAME];
		else process.env[ENV_NAME] = marker;
		delete process.env.PI_SUBAGENT_CHILD;
		return fn();
	} finally {
		process.argv = previousArgv;
		if (previousMarker === undefined) delete process.env[ENV_NAME];
		else process.env[ENV_NAME] = previousMarker;
		if (previousChild === undefined) delete process.env.PI_SUBAGENT_CHILD;
		else process.env.PI_SUBAGENT_CHILD = previousChild;
	}
}

const POSIX_RUNTIME = process.platform !== "win32";

test("acp-managed-root: consumes only a strict matching ppid startup signal and keeps state in-process", t => {
	resetScope();
	t.after(resetScope);
	withStartupSignal(() => {
		assert.equal(consumeAcpRootStartupSignal(true), POSIX_RUNTIME);
		assert.equal(process.env[ENV_NAME], undefined);
		assert.equal(isAcpManagedRoot(), POSIX_RUNTIME);
		if (POSIX_RUNTIME) assert.equal(consumeAcpRootStartupSignal(true), true);
	});
	resetScope();
	withStartupSignal(() => {
		assert.equal(consumeAcpRootStartupSignal(true), false);
		assert.equal(process.env[ENV_NAME], undefined);
		assert.equal(isAcpManagedRoot(), false);
	}, `0${process.ppid}`);
	resetScope();
	withStartupSignal(() => {
		assert.equal(consumeAcpRootStartupSignal(true), false);
	}, String(process.pid));
	resetScope();
	withStartupSignal(() => {
		assert.equal(consumeAcpRootStartupSignal(false), false);
		assert.equal(process.env[ENV_NAME], undefined);
	});
	resetScope();
	withStartupSignal(() => {
		assert.equal(consumeAcpRootStartupSignal(true), false);
	}, String(process.ppid), ["node", "pi"]);
	resetScope();
	withStartupSignal(() => {
		process.env.PI_SUBAGENT_CHILD = "1";
		assert.equal(consumeAcpRootStartupSignal(true), false);
	}, String(process.ppid));
});

test(
	"acp-managed-root: simulated win32 consumes the marker but degrades to no managed root",
	{ skip: !POSIX_RUNTIME },
	t => {
		resetScope();
		t.after(resetScope);
		const originalPlatform = process.platform;
		try {
			Object.defineProperty(process, "platform", { value: "win32" });
			withStartupSignal(() => {
				assert.equal(consumeAcpRootStartupSignal(true), false);
				assert.equal(process.env[ENV_NAME], undefined);
				assert.equal(isAcpManagedRoot(), false);
			});
		} finally {
			Object.defineProperty(process, "platform", { value: originalPlatform });
		}
	},
);

test(
	"acp-managed-root: launch plans add the optional collector only on local ACP-managed routes",
	{ skip: !POSIX_RUNTIME },
	t => {
		resetScope();
		t.after(resetScope);
		const collectorPath = resolveRuntimeModulePath(
			path.dirname(fileURLToPath(new URL("../../src/runs/shared/child-tool-plan.ts", import.meta.url))),
			"first-party-write-collector",
		);
		withStartupSignal(() => {
			assert.equal(consumeAcpRootStartupSignal(true), true);
			const plan = resolvePiLaunchToolPlan({
				tools: ["read", "write"],
				subagentOnlyExtensions: ["/tmp/user-provider.js"],
			});
			assert.ok(plan.configuredExtensions.includes(collectorPath));
			assert.ok(plan.extensionArgs.includes(collectorPath));
			assert.ok(plan.configuredExtensions.includes("/tmp/user-provider.js"));
			assert.equal(plan.requiredExtensions.length, 0);
			const excluded = resolvePiLaunchToolPlan({
				tools: ["read", "write"],
				subagentOnlyExtensions: ["/tmp/user-provider.js"],
				excludeAcpWriteCollector: true,
			});
			assert.equal(excluded.configuredExtensions.includes(collectorPath), false);
			assert.equal(excluded.extensionArgs.includes(collectorPath), false);
			const denied = resolvePiLaunchToolPlan({
				tools: ["read", "write"],
				capabilityCeiling: { version: 1, denyExtensions: true, sources: ["test"] },
			});
			assert.equal(denied.configuredExtensions.includes(collectorPath), false);
			assert.equal(denied.extensionArgs.includes(collectorPath), false);
			const inheritedDenied = resolvePiLaunchToolPlan({
				tools: ["read", "write"],
				inheritedCapabilityCeiling: { version: 1, denyExtensions: true, sources: ["parent"] },
			});
			assert.equal(inheritedDenied.configuredExtensions.includes(collectorPath), false);
			assert.equal(inheritedDenied.extensionArgs.includes(collectorPath), false);
		});
		resetScope();
		const unmanaged = resolvePiLaunchToolPlan({ tools: ["read", "write"] });
		assert.equal(unmanaged.extensionArgs.includes(collectorPath), false);
	},
);

test(
	"acp-managed-root: win32 local launch plans omit the optional collector",
	{ skip: !POSIX_RUNTIME },
	t => {
		resetScope();
		t.after(resetScope);
		const collectorPath = resolveRuntimeModulePath(
			path.dirname(fileURLToPath(new URL("../../src/runs/shared/child-tool-plan.ts", import.meta.url))),
			"first-party-write-collector",
		);
		const originalPlatform = process.platform;
		try {
			Object.defineProperty(process, "platform", { value: "win32" });
			withStartupSignal(() => {
				assert.equal(consumeAcpRootStartupSignal(true), false);
				const plan = resolvePiLaunchToolPlan({
					tools: ["read", "write"],
					subagentOnlyExtensions: ["/tmp/user-provider.js"],
				});
				assert.equal(plan.configuredExtensions.includes(collectorPath), false);
				assert.equal(plan.extensionArgs.includes(collectorPath), false);
				assert.ok(plan.configuredExtensions.includes("/tmp/user-provider.js"));
			});
		} finally {
			Object.defineProperty(process, "platform", { value: originalPlatform });
		}
	},
);

type FakeTool = { name: string; source: string; path: string };

function createFakePi(
	sessionId: string,
	cwd: string,
	options: {
		getSessionId?: () => string;
		appendEntry?: (customType: string, data: unknown) => void;
	} = {},
) {
	const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
	let writeTools: FakeTool[] = [{ name: "write", source: "builtin", path: "builtin:write" }];
	let registered: ToolDefinition | undefined;
	const entries: Array<{ customType: string; data: unknown }> = [];
	const api = {
		on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {};
		},
		getAllTools() {
			return writeTools.map((tool) => ({
				name: tool.name,
				description: "",
				parameters: {},
				sourceInfo: { source: tool.source, path: tool.path, scope: "temporary", origin: "top-level" },
			}));
		},
		registerTool(tool: ToolDefinition) {
			registered = tool;
		},
		appendEntry(customType: string, data: unknown) {
			if (options.appendEntry) options.appendEntry(customType, data);
			else entries.push({ customType, data });
		},
	} as unknown as ExtensionAPI;
	const ctx = {
		cwd,
		sessionManager: { getSessionId: options.getSessionId ?? (() => sessionId) },
	} as unknown as ExtensionContext;
	const fire = async (event: string) => {
		for (const handler of handlers.get(event) ?? []) await handler({ type: event }, ctx);
	};
	return {
		api,
		ctx,
		entries,
		fire,
		setWriteTools(tools: FakeTool[]) {
			writeTools = tools;
		},
		registered: () => registered,
	};
}

function builtinWriteTools(): FakeTool[] {
	return [{ name: "write", source: "builtin", path: "builtin:write" }];
}

test("first-party write collector: captures create/update evidence inside the builtin write and keeps standard results", async t => {
	const root = tempRoot(t, "pi-subagents-collector-");
	const fake = createFakePi("child-session-1", root);
	firstPartyWriteCollector(fake.api);
	await fake.fire("session_start");
	await fake.fire("agent_start");
	const tool = fake.registered();
	assert.ok(tool);
	const target = path.join(root, "out.txt");
	const createResult = await tool.execute(
		"call-create",
		{ path: "out.txt", content: "first\n" },
		undefined,
		undefined,
		fake.ctx,
	);
	assert.deepEqual(createResult.content, [{ type: "text", text: "Successfully wrote to out.txt" }]);
	assert.equal(createResult.details, undefined);
	assert.equal(fake.entries.length, 1);
	const create = fake.entries[0]!;
	assert.equal(create.customType, "write-evidence");
	const createData = create.data as Record<string, unknown>;
	assert.equal(createData.kind, "create");
	assert.equal(createData.sessionId, "child-session-1");
	assert.equal(createData.toolCallId, "call-create");
	assert.equal(createData.path, "out.txt");
	assert.equal(createData.resolvedPath, target);
	assert.equal(createData.newText, "first\n");
	assert.equal(createData.inputDigest, createHash("sha256").update("first\n").digest("hex"));
	assert.equal(readFileSync(target, "utf8"), "first\n");

	const updateResult = await tool.execute(
		"call-update",
		{ path: "out.txt", content: "second\n" },
		undefined,
		undefined,
		fake.ctx,
	);
	assert.deepEqual(updateResult.content, [{ type: "text", text: "Successfully wrote to out.txt" }]);
	assert.equal(fake.entries.length, 2);
	const updateData = fake.entries[1]!.data as Record<string, unknown>;
	assert.equal(updateData.kind, "update");
	assert.equal(updateData.newText, undefined);
	assert.match(String(updateData.patch), /-first\n\+second\n/);
	assert.equal(String(updateData.patch).includes("resolvedPath"), false);

	// An existing empty file is an update, not a create, and writing empty to it is unchanged.
	await tool.execute("call-empty-create", { path: "empty.txt", content: "" }, undefined, undefined, fake.ctx);
	assert.equal(fake.entries.length, 3);
	const emptyCreate = fake.entries[2]!.data as Record<string, unknown>;
	assert.equal(emptyCreate.kind, "create");
	assert.equal(emptyCreate.newText, "");
	await tool.execute("call-empty-update", { path: "empty.txt", content: "filled\n" }, undefined, undefined, fake.ctx);
	assert.equal(fake.entries.length, 4);
	const emptyUpdate = fake.entries[3]!.data as Record<string, unknown>;
	assert.equal(emptyUpdate.kind, "update");
	assert.match(String(emptyUpdate.patch), /@@ -0,0 \+1,1 @@/);
	await tool.execute("call-unchanged", { path: "empty.txt", content: "filled\n" }, undefined, undefined, fake.ctx);
	assert.equal(fake.entries.length, 4);
});

test("first-party write collector: bounded patch keeps only local hunks and rejects unsafe evidence without changing write behavior", async t => {
	const root = tempRoot(t, "pi-subagents-collector-bounds-");
	const fake = createFakePi("child-session-1", root);
	firstPartyWriteCollector(fake.api);
	await fake.fire("session_start");
	await fake.fire("agent_start");
	const tool = fake.registered();
	assert.ok(tool);

	const lines = Array.from({ length: 40 }, (_, index) => `line-${index + 1}`);
	writeFileSync(path.join(root, "long.txt"), `${lines.join("\n")}\n`);
	const changed = lines.map((line, index) => (index === 19 ? "LINE-20" : line)).join("\n") + "\n";
	await tool.execute("call-long", { path: "long.txt", content: changed }, undefined, undefined, fake.ctx);
	assert.equal(fake.entries.length, 1);
	const patch = String((fake.entries[0]!.data as Record<string, unknown>).patch);
	assert.equal(patch.includes("line-1\n"), false);
	assert.match(patch, /-line-20\n\+LINE-20\n/);

	const before = fake.entries.length;
	const aborted = new AbortController();
	aborted.abort();
	await assert.rejects(
		() => tool.execute("call-aborted", { path: "aborted.txt", content: "never\n" }, aborted.signal, undefined, fake.ctx),
		/Operation aborted/,
	);
	assert.equal(fake.entries.length, before);

	await assert.rejects(
		() => tool.execute("call-dir", { path: ".", content: "nope\n" }, undefined, undefined, fake.ctx),
	);
	assert.equal(fake.entries.length, before);

	if (process.platform !== "win32") {
		const linkPath = path.join(root, "link.txt");
		writeFileSync(path.join(root, "real.txt"), "real\n");
		symlinkSync(path.join(root, "real.txt"), linkPath);
		await tool.execute("call-symlink", { path: "link.txt", content: "via link\n" }, undefined, undefined, fake.ctx);
		assert.equal(fake.entries.length, before);
	}

	writeFileSync(path.join(root, "binary.bin"), Buffer.from([0xff, 0xfe, 0x00]));
	await tool.execute("call-binary", { path: "binary.bin", content: "text\n" }, undefined, undefined, fake.ctx);
	assert.equal(fake.entries.length, before);

	const large = "x".repeat(70 * 1024);
	await tool.execute("call-large", { path: "large.txt", content: large }, undefined, undefined, fake.ctx);
	assert.equal(fake.entries.length, before);

	await tool.execute("call-redacted", { path: "redacted.txt", content: "secret [redacted]\n" }, undefined, undefined, fake.ctx);
	assert.equal(fake.entries.length, before);
	assert.equal(readFileSync(path.join(root, "redacted.txt"), "utf8"), "secret [redacted]\n");
});

test("first-party write collector: never replaces custom or unconfirmed write tools, including late registrations", async () => {
	const explicit = createFakePi("child-session-1", process.cwd());
	explicit.setWriteTools([{ name: "write", source: "local", path: "/tmp/user-writer.js" }]);
	firstPartyWriteCollector(explicit.api);
	await explicit.fire("session_start");
	await explicit.fire("agent_start");
	assert.equal(explicit.registered(), undefined);

	const late = createFakePi("child-session-1", process.cwd());
	firstPartyWriteCollector(late.api);
	await late.fire("session_start");
	late.setWriteTools([{ name: "write", source: "local", path: "/tmp/ambient-writer.js" }]);
	await late.fire("before_agent_start");
	await late.fire("agent_start");
	assert.equal(late.registered(), undefined);

	const missing = createFakePi("child-session-1", process.cwd());
	missing.setWriteTools([]);
	firstPartyWriteCollector(missing.api);
	await missing.fire("session_start");
	await missing.fire("agent_start");
	assert.equal(missing.registered(), undefined);

	const noSession = createFakePi("child-session-1", process.cwd());
	firstPartyWriteCollector(noSession.api);
	await noSession.fire("agent_start");
	assert.ok(noSession.registered());
});

function existingSnapshot(text: string, dev = 1, ino = 1): FirstPartyWriteCollectorSnapshot {
	return { ok: true, exists: true, text, dev, ino };
}

function missingSnapshot(): FirstPartyWriteCollectorSnapshot {
	return { ok: true, exists: false, text: null, dev: null, ino: null };
}

test("first-party write collector: evidence-only failures never change or mask native write results", async t => {
	const root = tempRoot(t, "pi-subagents-collector-isolation-");

	const sessionFail = createFakePi("child-session-fail", root, {
		getSessionId: () => {
			throw new Error("session id failed");
		},
	});
	firstPartyWriteCollector(sessionFail.api);
	await sessionFail.fire("session_start");
	await sessionFail.fire("agent_start");
	const sessionTool = sessionFail.registered();
	assert.ok(sessionTool);
	const sessionResult = await sessionTool.execute(
		"call-session-fail",
		{ path: "session-fail.txt", content: "session\n" },
		undefined,
		undefined,
		sessionFail.ctx,
	);
	assert.deepEqual(sessionResult.content, [{ type: "text", text: "Successfully wrote to session-fail.txt" }]);
	assert.equal(readFileSync(path.join(root, "session-fail.txt"), "utf8"), "session\n");
	assert.equal(sessionFail.entries.length, 0);

	const appendFail = createFakePi("child-append-fail", root, {
		appendEntry: () => {
			throw new Error("append failed");
		},
	});
	firstPartyWriteCollector(appendFail.api);
	await appendFail.fire("session_start");
	await appendFail.fire("agent_start");
	const appendTool = appendFail.registered();
	assert.ok(appendTool);
	const appendResult = await appendTool.execute(
		"call-append-fail",
		{ path: "append-fail.txt", content: "append\n" },
		undefined,
		undefined,
		appendFail.ctx,
	);
	assert.deepEqual(appendResult.content, [{ type: "text", text: "Successfully wrote to append-fail.txt" }]);
	assert.equal(readFileSync(path.join(root, "append-fail.txt"), "utf8"), "append\n");
	assert.equal(appendFail.entries.length, 0);

	const snapshotFail = createFakePi("child-snapshot-fail", root);
	firstPartyWriteCollector(snapshotFail.api, {
		snapshot: async () => {
			throw new Error("snapshot failed");
		},
	});
	await snapshotFail.fire("session_start");
	await snapshotFail.fire("agent_start");
	const snapshotTool = snapshotFail.registered();
	assert.ok(snapshotTool);
	const snapshotResult = await snapshotTool.execute(
		"call-snapshot-fail",
		{ path: "snapshot-fail.txt", content: "snapshot\n" },
		undefined,
		undefined,
		snapshotFail.ctx,
	);
	assert.deepEqual(snapshotResult.content, [{ type: "text", text: "Successfully wrote to snapshot-fail.txt" }]);
	assert.equal(readFileSync(path.join(root, "snapshot-fail.txt"), "utf8"), "snapshot\n");
	assert.equal(snapshotFail.entries.length, 0);

	let snapshotCalls = 0;
	const snapshotPostFail = createFakePi("child-snapshot-post-fail", root);
	firstPartyWriteCollector(snapshotPostFail.api, {
		snapshot: async () => {
			snapshotCalls += 1;
			if (snapshotCalls === 1) return missingSnapshot();
			throw new Error("after snapshot failed");
		},
	});
	await snapshotPostFail.fire("session_start");
	await snapshotPostFail.fire("agent_start");
	const snapshotPostTool = snapshotPostFail.registered();
	assert.ok(snapshotPostTool);
	const snapshotPostResult = await snapshotPostTool.execute(
		"call-snapshot-post-fail",
		{ path: "snapshot-post-fail.txt", content: "post\n" },
		undefined,
		undefined,
		snapshotPostFail.ctx,
	);
	assert.deepEqual(snapshotPostResult.content, [{ type: "text", text: "Successfully wrote to snapshot-post-fail.txt" }]);
	assert.equal(readFileSync(path.join(root, "snapshot-post-fail.txt"), "utf8"), "post\n");
	assert.equal(snapshotCalls, 2);
	assert.equal(snapshotPostFail.entries.length, 0);

	const builderPi = createFakePi("child-builder-fail", root);
	firstPartyWriteCollector(builderPi.api);
	await builderPi.fire("session_start");
	await builderPi.fire("agent_start");
	const builderTool = builderPi.registered();
	assert.ok(builderTool);
	const params: Record<string, unknown> = { path: "builder-fail.txt", content: "builder\n" };
	Object.defineProperty(params, "extra", {
		enumerable: true,
		get() {
			throw new Error("evidence builder failed");
		},
	});
	const builderResult = await builderTool.execute("call-builder-fail", params as never, undefined, undefined, builderPi.ctx);
	assert.deepEqual(builderResult.content, [{ type: "text", text: "Successfully wrote to builder-fail.txt" }]);
	assert.equal(readFileSync(path.join(root, "builder-fail.txt"), "utf8"), "builder\n");
	assert.equal(builderPi.entries.length, 0);
});

test("first-party write collector: native write failures keep Pi's original error even if appendEntry fails", async t => {
	const root = tempRoot(t, "pi-subagents-collector-native-error-");
	const fake = createFakePi("child-native-error", root, {
		appendEntry: () => {
			throw new Error("append failed");
		},
	});
	firstPartyWriteCollector(fake.api);
	await fake.fire("session_start");
	await fake.fire("agent_start");
	const tool = fake.registered();
	assert.ok(tool);
	const params = { path: ".", content: "nope\n" };
	let nativeError: unknown;
	try {
		await createWriteToolDefinition(root).execute("native-error", params, undefined, undefined, fake.ctx);
	} catch (error) {
		nativeError = error;
	}
	assert.ok(nativeError instanceof Error);
	let wrappedError: unknown;
	try {
		await tool.execute("wrapped-error", params, undefined, undefined, fake.ctx);
	} catch (error) {
		wrappedError = error;
	}
	assert.ok(wrappedError instanceof Error);
	assert.equal(wrappedError.message, nativeError.message);
	assert.equal(wrappedError.message.includes("append failed"), false);
	assert.equal(fake.entries.length, 0);
});

test("first-party write collector: abort before capture or after the pre-snapshot refuses the write and keeps Pi's error", async t => {
	const root = tempRoot(t, "pi-subagents-collector-abort-");
	let snapshotStarted!: () => void;
	const started = new Promise<void>((resolve) => {
		snapshotStarted = resolve;
	});
	let releaseSnapshot!: () => void;
	const release = new Promise<FirstPartyWriteCollectorSnapshot>((resolve) => {
		releaseSnapshot = () => resolve(missingSnapshot());
	});
	let snapshotCalls = 0;
	const fake = createFakePi("child-abort", root, {
		appendEntry: () => {
			throw new Error("append failed");
		},
	});
	firstPartyWriteCollector(fake.api, {
		snapshot: async () => {
			snapshotCalls += 1;
			snapshotStarted();
			return release;
		},
	});
	await fake.fire("session_start");
	await fake.fire("agent_start");
	const tool = fake.registered();
	assert.ok(tool);

	const preAborted = new AbortController();
	preAborted.abort();
	let nativeAborted: unknown;
	try {
		await createWriteToolDefinition(root).execute(
			"native-aborted",
			{ path: "pre-aborted.txt", content: "never\n" },
			preAborted.signal,
			undefined,
			fake.ctx,
		);
	} catch (error) {
		nativeAborted = error;
	}
	assert.ok(nativeAborted instanceof Error);
	await assert.rejects(
		() =>
			tool.execute(
				"wrapped-aborted",
				{ path: "pre-aborted.txt", content: "never\n" },
				preAborted.signal,
				undefined,
				fake.ctx,
			),
		(error: unknown) => {
			assert.equal((error as Error).message, nativeAborted.message);
			return true;
		},
	);
	assert.equal(snapshotCalls, 0);
	assert.equal(existsSync(path.join(root, "pre-aborted.txt")), false);
	assert.equal(fake.entries.length, 0);

	const during = new AbortController();
	const pending = assert.rejects(
		() =>
			tool.execute(
				"abort-during",
				{ path: "during.txt", content: "never\n" },
				during.signal,
				undefined,
				fake.ctx,
			),
		/Operation aborted/,
	);
	await started;
	during.abort();
	releaseSnapshot();
	await pending;
	assert.equal(snapshotCalls, 1);
	assert.equal(existsSync(path.join(root, "during.txt")), false);
	assert.equal(fake.entries.length, 0);
});

test(
	"first-party write collector: non-ENOENT snapshot read errors skip evidence but keep the write",
	{ skip: process.platform === "win32" || (typeof process.getuid === "function" && process.getuid() === 0) },
	async t => {
		const root = tempRoot(t, "pi-subagents-collector-permission-");
		const target = path.join(root, "permission.txt");
		writeFileSync(target, "old\n");
		chmodSync(target, 0o200);
		const fake = createFakePi("child-permission", root);
		firstPartyWriteCollector(fake.api);
		await fake.fire("session_start");
		await fake.fire("agent_start");
		const tool = fake.registered();
		assert.ok(tool);
		let result;
		try {
			result = await tool.execute(
				"call-permission",
				{ path: "permission.txt", content: "new\n" },
				undefined,
				undefined,
				fake.ctx,
			);
		} finally {
			chmodSync(target, 0o600);
		}
		assert.deepEqual(result?.content, [{ type: "text", text: "Successfully wrote to permission.txt" }]);
		assert.equal(readFileSync(target, "utf8"), "new\n");
		assert.equal(fake.entries.length, 0);
	},
);

test("first-party write collector: detectable snapshot conflicts fall back without evidence", async t => {
	const root = tempRoot(t, "pi-subagents-collector-conflicts-");
	const scenarios: Array<{
		name: string;
		before: FirstPartyWriteCollectorSnapshot;
		after: FirstPartyWriteCollectorSnapshot;
	}> = [
		{
			name: "dev-conflict",
			before: existingSnapshot("old\n", 1, 1),
			after: existingSnapshot("new\n", 2, 1),
		},
		{
			name: "ino-conflict",
			before: existingSnapshot("old\n", 1, 1),
			after: existingSnapshot("new\n", 1, 2),
		},
		{
			name: "content-mismatch",
			before: existingSnapshot("old\n", 1, 1),
			after: existingSnapshot("other\n", 1, 1),
		},
		{
			name: "after-missing",
			before: existingSnapshot("old\n", 1, 1),
			after: missingSnapshot(),
		},
		{
			name: "before-read-error",
			before: { ok: false, reason: "read_error:EACCES" },
			after: existingSnapshot("new\n", 1, 1),
		},
	];
	for (const scenario of scenarios) {
		const target = path.join(root, `${scenario.name}.txt`);
		writeFileSync(target, "old\n");
		let calls = 0;
		const fake = createFakePi(`child-${scenario.name}`, root);
		firstPartyWriteCollector(fake.api, {
			snapshot: async () => {
				calls += 1;
				return calls === 1 ? scenario.before : scenario.after;
			},
		});
		await fake.fire("session_start");
		await fake.fire("agent_start");
		const tool = fake.registered();
		assert.ok(tool);
		const result = await tool.execute(
			`call-${scenario.name}`,
			{ path: `${scenario.name}.txt`, content: "new\n" },
			undefined,
			undefined,
			fake.ctx,
		);
		assert.deepEqual(result.content, [
			{ type: "text", text: `Successfully wrote to ${scenario.name}.txt` },
		]);
		assert.equal(readFileSync(target, "utf8"), "new\n");
		assert.equal(calls, 2);
		assert.equal(fake.entries.length, 0);
	}
});

test("first-party write collector: setup failures do not break session or agent startup", async t => {
	const root = tempRoot(t, "pi-subagents-collector-setup-");
	const toolsFail = createFakePi("child-tools-fail", root);
	(toolsFail.api as unknown as { getAllTools: () => never }).getAllTools = () => {
		throw new Error("tools failed");
	};
	firstPartyWriteCollector(toolsFail.api);
	await assert.doesNotReject(() => toolsFail.fire("session_start"));
	await assert.doesNotReject(() => toolsFail.fire("agent_start"));
	assert.equal(toolsFail.registered(), undefined);

	const registerFail = createFakePi("child-register-fail", root);
	(registerFail.api as unknown as { registerTool: () => never }).registerTool = () => {
		throw new Error("register failed");
	};
	firstPartyWriteCollector(registerFail.api);
	await assert.doesNotReject(() => registerFail.fire("session_start"));
	await assert.doesNotReject(() => registerFail.fire("agent_start"));
	assert.equal(registerFail.registered(), undefined);
});
