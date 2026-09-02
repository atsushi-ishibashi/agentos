#!/usr/bin/env node

/**
 * Minimal stdio MCP server used to assert the tool-name shape the Claude
 * Agent SDK derives from an ACP `mcpServers` entry. It advertises a single
 * tool so the regression test can look for `mcp__<configured-name>__<tool>`.
 */

import { createInterface } from "node:readline";

const TOOLS = [
	{
		name: "ask_question",
		description: "Answer a question about a repository.",
		inputSchema: {
			type: "object",
			properties: { question: { type: "string" } },
			required: ["question"],
		},
	},
];

function send(message) {
	process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
}

function result(id, value) {
	send({ id, result: value });
}

const rl = createInterface({ input: process.stdin });

rl.on("line", (line) => {
	const text = line.trim();
	if (!text) return;
	let message;
	try {
		message = JSON.parse(text);
	} catch (error) {
		console.error(`mcp-stdio-server: malformed JSON-RPC line: ${error}`);
		return;
	}
	const { id, method } = message;
	if (id === undefined) return; // notification
	switch (method) {
		case "initialize":
			result(id, {
				protocolVersion: message.params?.protocolVersion ?? "2025-06-18",
				capabilities: { tools: {} },
				serverInfo: { name: "agentos-test-mcp", version: "0.0.1" },
			});
			return;
		case "tools/list":
			result(id, { tools: TOOLS });
			return;
		case "tools/call":
			result(id, {
				content: [{ type: "text", text: "agentos-test-mcp-answer" }],
				isError: false,
			});
			return;
		case "resources/list":
			result(id, { resources: [] });
			return;
		case "prompts/list":
			result(id, { prompts: [] });
			return;
		case "ping":
			result(id, {});
			return;
		default:
			send({
				id,
				error: { code: -32601, message: `Method not found: ${method}` },
			});
	}
});

process.on("SIGTERM", () => process.exit(0));
