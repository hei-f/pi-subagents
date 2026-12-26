/**
 * One-shot startup scope for a root Pi process launched by the ACP adapter.
 *
 * The adapter writes its own pid into the child environment. The root extension
 * factory consumes and deletes that variable, and only accepts a strict match
 * with this process's parent pid. The accepted state lives in process memory
 * keyed by pid, so a second session_start, a new session or an extension module
 * reload keeps the scope, while child processes never inherit it.
 */

const MANAGED_PARENT_PID_ENV = "PI_ACP_MANAGED_PARENT_PID";
const ROOT_SCOPE_KEY = Symbol.for("pi-subagents.acpManagedRootScope.v1");

type AcpRootScope = { enabled: true; pid: number };

function readState(): AcpRootScope | undefined {
	const state = (globalThis as Record<symbol, unknown>)[ROOT_SCOPE_KEY];
	if (!state || typeof state !== "object") return undefined;
	const candidate = state as Partial<AcpRootScope>;
	return candidate.enabled === true && candidate.pid === process.pid ? (candidate as AcpRootScope) : undefined;
}

function isRpcHost(): boolean {
	const args = process.argv.slice(1);
	for (let index = 0; index < args.length; index += 1) {
		if (args[index] === "--mode" && args[index + 1] === "rpc") return true;
		if (args[index] === "--mode=rpc") return true;
	}
	return false;
}

/** Consumes the startup variable once and remembers a valid root grant for this process. */
export function consumeAcpRootStartupSignal(eligibleRootContext: boolean): boolean {
	const marker = process.env[MANAGED_PARENT_PID_ENV];
	if (marker !== undefined) delete process.env[MANAGED_PARENT_PID_ENV];
	if (readState()) return true;
	if (!eligibleRootContext || marker === undefined) return false;
	if (process.platform === "win32" || process.env.PI_SUBAGENT_CHILD === "1" || !isRpcHost()) return false;
	if (!/^\d+$/.test(marker) || marker !== String(process.ppid)) return false;
	(globalThis as Record<symbol, unknown>)[ROOT_SCOPE_KEY] = { enabled: true, pid: process.pid } satisfies AcpRootScope;
	return true;
}

export function isAcpManagedRoot(): boolean {
	return readState() !== undefined;
}
