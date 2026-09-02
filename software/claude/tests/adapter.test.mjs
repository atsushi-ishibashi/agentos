import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { Readable, Writable } from "node:stream";
import { resolve as resolvePath } from "node:path";
import {
	ClientSideConnection,
	PROTOCOL_VERSION,
	ndJsonStream,
} from "@agentclientprotocol/sdk";
import { LLMock } from "@copilotkit/llmock";
import {
	SYSTEM_PROMPT_ENV,
	SYSTEM_PROMPT_MODE_ENV,
	parseSystemPromptMode,
	resolveSystemPrompt,
	withSystemPrompt,
} from "../dist/system-prompt.js";

const packageDir = resolvePath(import.meta.dirname, "..");
const adapterPath = resolvePath(packageDir, "dist", "adapter.js");
const claudePath = resolvePath(packageDir, "dist", "claude-cli.mjs");

class TestClient {
	async writeTextFile() {
		return {};
	}

	async readTextFile() {
		return { content: "" };
	}

	async requestPermission() {
		return { outcome: { outcome: "cancelled" } };
	}

	async sessionUpdate() {}
}

async function withAdapter(run, extraEnv = {}) {
	const child = spawn(process.execPath, [adapterPath], {
		cwd: packageDir,
			env: {
			...process.env,
			CLAUDE_CODE_EXECUTABLE: claudePath,
				ANTHROPIC_API_KEY: "agentos-test-key",
				DISABLE_TELEMETRY: "1",
				...extraEnv,
		},
		stdio: ["pipe", "pipe", "pipe"],
	});
	let stderr = "";
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk) => {
		stderr += chunk;
	});
	const connection = new ClientSideConnection(
		() => new TestClient(),
		ndJsonStream(
			Writable.toWeb(child.stdin),
			Readable.toWeb(child.stdout),
		),
	);
	try {
		return await run(connection, child, () => stderr);
	} finally {
		if (child.exitCode === null && child.signalCode === null) {
			child.kill("SIGTERM");
		}
		await Promise.race([
			once(child, "exit"),
			new Promise((resolve) => setTimeout(resolve, 2_000)),
		]);
		assert.equal(
			child.exitCode === 0 || child.signalCode === "SIGTERM",
			true,
			`Claude ACP exited unexpectedly: ${stderr}`,
		);
	}
}

test("published Claude Agent ACP command initializes over stdio", async () => {
	await withAdapter(async (connection) => {
		const result = await connection.initialize({
			protocolVersion: PROTOCOL_VERSION,
			clientCapabilities: {},
			clientInfo: { name: "agentos-test", version: "0.0.1" },
		});

		assert.equal(result.protocolVersion, PROTOCOL_VERSION);
		assert.equal(
			result.agentInfo?.name,
			"@agentclientprotocol/claude-agent-acp",
		);
		assert.deepEqual(result.agentCapabilities?.sessionCapabilities?.list, {});
		assert.deepEqual(result.agentCapabilities?.sessionCapabilities?.resume, {});
		assert.deepEqual(result.agentCapabilities?.sessionCapabilities?.close, {});
	});
});

test("published Claude Agent ACP creates a session with the packaged upstream CLI", async () => {
	await withAdapter(async (connection, _child, getStderr) => {
		await connection.initialize({
			protocolVersion: PROTOCOL_VERSION,
			clientCapabilities: {},
			clientInfo: { name: "agentos-test", version: "0.0.1" },
		});

		let timeout;
		const deadline = new Promise((_, reject) => {
			timeout = setTimeout(
				() => reject(new Error(`session/new timed out: ${getStderr()}`)),
				30_000,
			);
		});
		try {
			const session = await Promise.race([
				connection.newSession({ cwd: packageDir, mcpServers: [] }),
				deadline,
			]);
			assert.equal(typeof session.sessionId, "string");
			assert.notEqual(session.sessionId.length, 0);
			const models = session.configOptions?.find(
				(option) => option.id === "model",
			);
			assert.equal(models?.type, "select");
			assert.ok(models.options.length > 1);
			const modelValues = new Set(models.options.map((option) => option.value));
			const qualified = models.options.find((option) => {
					const separator = option.value.lastIndexOf("/");
					return separator > 0 && modelValues.has(option.value.slice(0, separator));
				});
			assert.ok(
				qualified,
				"Claude ACP should expose variant-qualified model values for per-model discovery",
			);
			const effort = session.configOptions?.find(
				(option) => option.id === "effort",
			);
			assert.equal(effort?.type, "select");
			assert.ok(effort.options.length > 1);
			const selected = await connection.setSessionConfigOption({
				sessionId: session.sessionId,
				configId: "model",
				value: qualified.value,
			});
			assert.equal(
				selected.configOptions.find((option) => option.id === "model")
					?.currentValue,
				qualified.value.slice(0, qualified.value.lastIndexOf("/")),
			);
			assert.equal(
				selected.configOptions.find((option) => option.id === "effort")
					?.currentValue,
				qualified.value.slice(qualified.value.lastIndexOf("/") + 1),
			);
		} finally {
			clearTimeout(timeout);
		}
	});
});

test("published Claude Agent ACP completes sequential prompts against LLMock", async () => {
	const mock = new LLMock({ port: 0, logLevel: "silent" });
	mock.addFixtures([
		{ match: { userMessage: "Reply with host-acp-first" }, response: { content: "host-acp-first" } },
		{ match: { userMessage: "Reply with host-acp-second" }, response: { content: "host-acp-second" } },
	]);
	const baseUrl = await mock.start();
	try {
		await withAdapter(
			async (connection) => {
				await connection.initialize({
					protocolVersion: PROTOCOL_VERSION,
					clientCapabilities: {},
					clientInfo: { name: "agentos-test", version: "0.0.1" },
				});
				const session = await connection.newSession({
					cwd: packageDir,
					mcpServers: [],
				});
				const first = await connection.prompt({
					sessionId: session.sessionId,
					prompt: [{ type: "text", text: "Reply with host-acp-first" }],
				});
				assert.equal(first.stopReason, "end_turn");
				const second = await connection.prompt({
					sessionId: session.sessionId,
					prompt: [{ type: "text", text: "Reply with host-acp-second" }],
				});
				assert.equal(second.stopReason, "end_turn");
				assert.ok(mock.getRequests().length >= 2);
			},
			{ ANTHROPIC_BASE_URL: baseUrl },
		);
	} finally {
		await mock.stop();
	}
});

test("published Claude Agent ACP prompts a second process while the first remains live", async () => {
	const mock = new LLMock({ port: 0, logLevel: "silent" });
	mock.addFixtures([
		{
			match: { userMessage: "Reply with second-live-process" },
			response: { content: "second-live-process" },
		},
	]);
	const baseUrl = await mock.start();
	try {
		await withAdapter(
			async (firstConnection) => {
				await firstConnection.initialize({
					protocolVersion: PROTOCOL_VERSION,
					clientCapabilities: {},
					clientInfo: { name: "agentos-test", version: "0.0.1" },
				});
				await firstConnection.newSession({ cwd: packageDir, mcpServers: [] });

				await withAdapter(
					async (secondConnection) => {
						await secondConnection.initialize({
							protocolVersion: PROTOCOL_VERSION,
							clientCapabilities: {},
							clientInfo: { name: "agentos-test", version: "0.0.1" },
						});
						const secondSession = await secondConnection.newSession({
							cwd: packageDir,
							mcpServers: [],
						});
						const result = await secondConnection.prompt({
							sessionId: secondSession.sessionId,
							prompt: [
								{ type: "text", text: "Reply with second-live-process" },
							],
						});
						assert.equal(result.stopReason, "end_turn");
					},
					{ ANTHROPIC_BASE_URL: baseUrl },
				);
			},
			{ ANTHROPIC_BASE_URL: baseUrl },
		);
	} finally {
		await mock.stop();
	}
});

test("parses the system-prompt mode launch contract", () => {
	assert.equal(parseSystemPromptMode(undefined), "preset-append");
	assert.equal(parseSystemPromptMode("  "), "preset-append");
	assert.equal(parseSystemPromptMode(" replace "), "replace");
	assert.equal(parseSystemPromptMode("preset-append"), "preset-append");
	for (const value of ["Replace", "append", "preset", "true"]) {
		assert.throws(
			() => parseSystemPromptMode(value),
			(error) => error.message.includes(SYSTEM_PROMPT_MODE_ENV),
			`expected ${value} to fail with a named error`,
		);
	}
});

test("resolves the SDK system prompt for each mode", () => {
	assert.equal(resolveSystemPrompt("preset-append", undefined), undefined);
	assert.equal(resolveSystemPrompt("preset-append", ""), undefined);
	assert.deepEqual(resolveSystemPrompt("preset-append", "# agentOS"), {
		append: "# agentOS",
	});
	assert.equal(resolveSystemPrompt("replace", "# agentOS"), "# agentOS");
	for (const value of [undefined, "", "   "]) {
		assert.throws(
			() => resolveSystemPrompt("replace", value),
			(error) =>
				error.message.includes(SYSTEM_PROMPT_MODE_ENV) &&
				error.message.includes(SYSTEM_PROMPT_ENV),
			`expected replace with ${JSON.stringify(value)} to fail`,
		);
	}
});

test("applies the resolved prompt to session meta without mutating params", () => {
	const params = {
		cwd: "/home/agentos",
		_meta: { claudeCode: { options: { model: "x" } } },
	};
	const merged = withSystemPrompt(params, { append: "# agentOS" });

	assert.deepEqual(merged._meta.systemPrompt, { append: "# agentOS" });
	assert.deepEqual(merged._meta.claudeCode, { options: { model: "x" } });
	assert.equal(merged.cwd, "/home/agentos");
	assert.equal(params._meta.systemPrompt, undefined);
	assert.equal(withSystemPrompt(params, undefined), params);
	assert.equal(
		withSystemPrompt({ _meta: { systemPrompt: "stale" } }, "# agentOS")._meta
			.systemPrompt,
		"# agentOS",
	);
});

test("published Claude Agent ACP appends to or replaces the claude_code preset", async () => {
	async function systemPromptSentToModel(extraEnv) {
		const mock = new LLMock({ port: 0, logLevel: "silent" });
		mock.addFixtures([
			{
				match: { userMessage: "Reply with system-prompt" },
				response: { content: "system-prompt" },
			},
		]);
		const baseUrl = await mock.start();
		try {
			await withAdapter(
				async (connection) => {
					await connection.initialize({
						protocolVersion: PROTOCOL_VERSION,
						clientCapabilities: {},
						clientInfo: { name: "agentos-test", version: "0.0.1" },
					});
					const session = await connection.newSession({
						cwd: packageDir,
						mcpServers: [],
					});
					const result = await connection.prompt({
						sessionId: session.sessionId,
						prompt: [{ type: "text", text: "Reply with system-prompt" }],
					});
					assert.equal(result.stopReason, "end_turn");
				},
				{ ANTHROPIC_BASE_URL: baseUrl, ...extraEnv },
			);
			// Claude Code also issues small toolless background calls; the main
			// turn is the request that carries the tool schema.
			const request = mock
				.getRequests()
				.find((entry) => (entry.body?.tools ?? []).length > 0);
			assert.ok(request, "expected a tool-carrying request to reach the mock model");
			return (request.body.messages ?? [])
				.filter((message) => message.role === "system")
				.map((message) => message.content)
				.join("\n");
		} finally {
			await mock.stop();
		}
	}

	const appended = await systemPromptSentToModel({
		[SYSTEM_PROMPT_ENV]: "# agentOS instructions marker",
	});
	assert.match(appended, /You are Claude Code/);
	assert.match(appended, /# agentOS instructions marker/);

	const replaced = await systemPromptSentToModel({
		[SYSTEM_PROMPT_ENV]: "# agentOS instructions marker",
		[SYSTEM_PROMPT_MODE_ENV]: "replace",
	});
	assert.match(replaced, /# agentOS instructions marker/);
	assert.doesNotMatch(replaced, /You are Claude Code/);
	assert.ok(
		replaced.length * 10 < appended.length,
		`expected replace mode to drop the preset, got ${replaced.length} of ${appended.length} characters`,
	);
});

test("published Claude Agent ACP fails fast on an unusable system-prompt mode", async () => {
	for (const env of [
		{ [SYSTEM_PROMPT_MODE_ENV]: "preset" },
		{ [SYSTEM_PROMPT_MODE_ENV]: "replace" },
	]) {
		const child = spawn(process.execPath, [adapterPath], {
			cwd: packageDir,
			env: {
				...process.env,
				CLAUDE_CODE_EXECUTABLE: claudePath,
				ANTHROPIC_API_KEY: "agentos-test-key",
				DISABLE_TELEMETRY: "1",
				[SYSTEM_PROMPT_ENV]: "",
				...env,
			},
			stdio: ["pipe", "pipe", "pipe"],
		});
		let stderr = "";
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (chunk) => {
			stderr += chunk;
		});
		const [code] = await once(child, "exit");

		assert.notEqual(code, 0);
		assert.match(stderr, new RegExp(SYSTEM_PROMPT_MODE_ENV));
	}
});
