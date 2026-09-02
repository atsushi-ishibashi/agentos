/**
 * Minimal Anthropic Messages mock that replays one turn issuing several
 * `tool_use` blocks in a single assistant message.
 *
 * LLMock fixtures describe one tool call per assistant message, so the shape
 * this regression needs — several tools in flight at once, finishing at
 * different times — cannot be expressed there. The tools run for real in the
 * packaged CLI, so their results (and their durations) come from the commands
 * the caller supplies.
 */

import { createServer } from "node:http";

function textOf(content) {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((block) => block?.type === "text" && typeof block.text === "string")
		.map((block) => block.text)
		.join("");
}

function promptText(body) {
	return (body.messages ?? [])
		.filter((message) => message.role === "user")
		.map((message) => textOf(message.content))
		.join("\n");
}

function hasToolResult(body) {
	return (body.messages ?? []).some(
		(message) =>
			Array.isArray(message.content) &&
			message.content.some((block) => block?.type === "tool_result"),
	);
}

function message(model, content, stopReason) {
	return {
		id: `msg_${Math.random().toString(36).slice(2, 12)}`,
		type: "message",
		role: "assistant",
		content,
		model,
		stop_reason: stopReason,
		stop_sequence: null,
		usage: { input_tokens: 1, output_tokens: 1 },
	};
}

function streamEvents(model, content, stopReason) {
	const events = [
		{
			type: "message_start",
			message: { ...message(model, [], null), stop_reason: null },
		},
	];
	content.forEach((block, index) => {
		if (block.type === "text") {
			events.push({
				type: "content_block_start",
				index,
				content_block: { type: "text", text: "" },
			});
			events.push({
				type: "content_block_delta",
				index,
				delta: { type: "text_delta", text: block.text },
			});
		} else {
			events.push({
				type: "content_block_start",
				index,
				content_block: {
					type: "tool_use",
					id: block.id,
					name: block.name,
					input: {},
				},
			});
			events.push({
				type: "content_block_delta",
				index,
				delta: {
					type: "input_json_delta",
					partial_json: JSON.stringify(block.input),
				},
			});
		}
		events.push({ type: "content_block_stop", index });
	});
	events.push({
		type: "message_delta",
		delta: { stop_reason: stopReason, stop_sequence: null },
		usage: { output_tokens: 1 },
	});
	events.push({ type: "message_stop" });
	return events;
}

/**
 * @param {{
 *   marker: string,
 *   finalText: string,
 *   tools: Array<{ id: string, name: string, input: Record<string, unknown> }>,
 * }} turn
 */
export async function startParallelToolsMock(turn) {
	const server = createServer((req, res) => {
		const chunks = [];
		req.on("data", (chunk) => chunks.push(chunk));
		req.on("error", (error) => {
			console.error(`anthropic-parallel-tools-server: request error: ${error}`);
			if (!res.writableEnded) res.destroy();
		});
		req.on("end", () => {
			const url = (req.url ?? "").split("?")[0];
			if (url === "/v1/models") {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						data: [{ id: "claude-sonnet-4-5", type: "model" }],
						has_more: false,
					}),
				);
				return;
			}
			if (url === "/v1/messages/count_tokens") {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ input_tokens: 1 }));
				return;
			}
			if (url !== "/v1/messages" || req.method !== "POST") {
				res.writeHead(404, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						error: { message: `Unhandled ${req.method} ${url}` },
					}),
				);
				return;
			}
			let body;
			try {
				body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
			} catch (error) {
				res.writeHead(400, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({ error: { message: `Malformed JSON: ${error}` } }),
				);
				return;
			}
			const model = body.model ?? "claude-sonnet-4-5";
			// Side requests the CLI makes for its own bookkeeping must not consume
			// the turn fixture; only the marked prompt drives the tool calls.
			const content = !promptText(body).includes(turn.marker)
				? [{ type: "text", text: "ok" }]
				: hasToolResult(body)
					? [{ type: "text", text: turn.finalText }]
					: turn.tools.map((tool) => ({
							type: "tool_use",
							id: tool.id,
							name: tool.name,
							input: tool.input,
						}));
			const stopReason = content.some((block) => block.type === "tool_use")
				? "tool_use"
				: "end_turn";
			if (body.stream !== true) {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify(message(model, content, stopReason)));
				return;
			}
			res.writeHead(200, {
				"Content-Type": "text/event-stream",
				"Cache-Control": "no-cache",
				Connection: "keep-alive",
			});
			for (const event of streamEvents(model, content, stopReason)) {
				res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
			}
			res.end();
		});
	});
	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const { port } = server.address();
	return {
		baseUrl: `http://127.0.0.1:${port}`,
		async stop() {
			await new Promise((resolve) => server.close(resolve));
		},
	};
}
