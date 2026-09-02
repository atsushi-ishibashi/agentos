import { describe, expect, it, vi } from "vitest";
import { NativeSidecarKernelProxy } from "../src/sidecar/rpc-client.js";

// The sidecar is authoritative for process event ordering: every
// `process_output` event for a process is emitted before its terminal
// `process_exited` event. The client must therefore complete `wait()` from the
// terminal event alone, without quiet-time timers that guessed when trailing
// output had stopped arriving. Fake timers make that guarantee testable: if the
// client still needs a timer to settle, nothing here can advance it.

const session = { connectionId: "conn-1", sessionId: "sess-1" };
const vm = { vmId: "vm-process-ordering" };

interface PumpEvent {
	ownership: { scope: string; vm_id: string };
	payload: Record<string, unknown>;
}

function createStubClient() {
	const queue: PumpEvent[] = [];
	let notify: (() => void) | null = null;

	const client = {
		async execute() {
			return { pid: 4242 };
		},
		async getProcessSnapshot() {
			return [];
		},
		async getSignalState() {
			return { handlers: new Map() };
		},
		async killProcess() {},
		async writeStdin() {},
		async closeStdin() {},
		async disposeVm() {},
		async dispose() {},
		waitForEvent(
			_filter: unknown,
			_unused: unknown,
			options: { signal: AbortSignal },
		) {
			return new Promise<PumpEvent>((resolve, reject) => {
				const tryDeliver = () => {
					const event = queue.shift();
					if (event) {
						resolve(event);
						return true;
					}
					return false;
				};
				if (tryDeliver()) {
					return;
				}
				notify = () => {
					if (tryDeliver()) {
						notify = null;
					}
				};
				options.signal.addEventListener("abort", () =>
					reject(new Error("aborted")),
				);
			});
		},
	};

	return {
		client,
		pushEvent(event: PumpEvent) {
			queue.push(event);
			notify?.();
		},
	};
}

function createProxy(client: unknown) {
	const options = {
		client,
		session,
		vm,
		env: {},
		cwd: "/work",
		localMounts: [],
		sidecarMounts: [],
		commandGuestPaths: new Map<string, string>(),
		ownsClient: true,
	};
	return new NativeSidecarKernelProxy(
		options as ConstructorParameters<typeof NativeSidecarKernelProxy>[0],
	);
}

async function flushMicrotasks(turns = 100): Promise<void> {
	for (let turn = 0; turn < turns; turn += 1) {
		await Promise.resolve();
	}
}

describe("sidecar-authoritative process event ordering", () => {
	it("completes wait() from the terminal event without timers", async () => {
		vi.useFakeTimers();
		const { client, pushEvent } = createStubClient();
		const proxy = createProxy(client);
		try {
			const stdout: string[] = [];
			const proc = proxy.spawn("node", ["script.js"], {
				onStdout: (chunk) => {
					stdout.push(new TextDecoder().decode(chunk));
				},
			});
			await flushMicrotasks();

			pushEvent({
				ownership: { scope: "vm", vm_id: vm.vmId },
				payload: {
					type: "process_output",
					process_id: `proc-${proc.pid}`,
					channel: "stdout",
					chunk: new TextEncoder().encode("tail"),
				},
			});
			await flushMicrotasks();
			expect(stdout.join("")).toBe("tail");

			let settled = false;
			const waiting = proc.wait().then((exitCode) => {
				settled = true;
				return exitCode;
			});
			pushEvent({
				ownership: { scope: "vm", vm_id: vm.vmId },
				payload: {
					type: "process_exited",
					process_id: `proc-${proc.pid}`,
					exit_code: 0,
				},
			});
			await flushMicrotasks();

			// No timer was advanced, so the terminal event alone settled wait()
			// with all ordered output already delivered.
			expect(settled).toBe(true);
			expect(stdout.join("")).toBe("tail");
			await expect(waiting).resolves.toBe(0);
		} finally {
			vi.useRealTimers();
			await proxy.dispose();
		}
	});
});
