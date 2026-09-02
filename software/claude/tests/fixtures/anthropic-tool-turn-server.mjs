/**
 * Minimal Anthropic Messages mock that replays a single turn shaped
 * "assistant text -> tool call -> final assistant text".
 *
 * LLMock fixtures can return either text or tool calls for one assistant
 * message, never both, so the turn shape from the adapter regression cannot be
 * expressed there. This server emits one assistant message carrying a text
 * block followed by a `tool_use` block, then answers the follow-up request
 * (the one carrying the `tool_result`) with the final text block.
 */

import { createServer } from "node:http";

const TOOL_USE_ID = "toolu_agentos_turn_shape";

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
 * @param {{ marker: string, toolName: string, preToolText: string, finalText: string }} turn
 */
export async function startToolTurnMock(turn) {
	const server = createServer((req, res) => {
		const chunks = [];
		req.on("data", (chunk) => chunks.push(chunk));
		req.on("error", (error) => {
			console.error(`anthropic-tool-turn-server: request error: ${error}`);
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
				res.end(JSON.stringify({ error: { message: `Unhandled ${req.method} ${url}` } }));
				return;
			}
			let body;
			try {
				body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
			} catch (error) {
				res.writeHead(400, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ error: { message: `Malformed JSON: ${error}` } }));
				return;
			}
			const model = body.model ?? "claude-sonnet-4-5";
			// Side requests the CLI makes for its own bookkeeping must not consume
			// the turn fixture; only the marked prompt drives the tool-call shape.
			const content = !promptText(body).includes(turn.marker)
				? [{ type: "text", text: "ok" }]
				: hasToolResult(body)
					? [{ type: "text", text: turn.finalText }]
					: [
							{ type: "text", text: turn.preToolText },
							{
								type: "tool_use",
								id: TOOL_USE_ID,
								name: turn.toolName,
								input: { question: turn.marker },
							},
						];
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
