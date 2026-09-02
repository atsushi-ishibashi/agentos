/**
 * Adapter-neutral launch contract for the session system prompt.
 *
 * The sidecar owns no agent-specific prompt policy: it assembles the agentOS
 * instructions plus the caller's `additionalInstructions` once and forwards the
 * text through `ACP_APPEND_SYSTEM_PROMPT`. This agentOS-owned launcher
 * translates that value into the Claude Agent SDK's `systemPrompt` option, the
 * same way the OpenCode and Pi CLI launchers translate it into their own
 * adapters' prompt mechanism.
 *
 * `ACP_SYSTEM_PROMPT_MODE` selects how the instructions combine with the SDK's
 * `claude_code` preset:
 *
 * - `preset-append` (default) keeps the preset and appends the instructions.
 * - `replace` drops the preset and sends the instructions as the whole system
 *   prompt. The preset expands to a large generic Claude Code prompt that
 *   describes a coding CLI; an agent that is not one is better served by its
 *   own prompt than by appending to a description of an environment that does
 *   not exist.
 */

export const SYSTEM_PROMPT_ENV = "ACP_APPEND_SYSTEM_PROMPT";
export const SYSTEM_PROMPT_MODE_ENV = "ACP_SYSTEM_PROMPT_MODE";

export const SYSTEM_PROMPT_MODES = ["preset-append", "replace"] as const;

export type SystemPromptMode = (typeof SYSTEM_PROMPT_MODES)[number];

/** The SDK's `systemPrompt` shape: preset + append, or a full replacement. */
export type SystemPromptOption = string | { append: string };

function invalid(detail: string): Error {
	return new Error(
		`Invalid ${SYSTEM_PROMPT_MODE_ENV}: ${detail}. Provide one of ${SYSTEM_PROMPT_MODES.join(
			", ",
		)}.`,
	);
}

/**
 * Parse the requested mode. An unset or blank value keeps the preset-appending
 * default; an unrecognized value is a hard error rather than a silent fallback,
 * so a typo cannot leave the ~16K-token preset in place for a caller that asked
 * to replace it.
 */
export function parseSystemPromptMode(raw: string | undefined): SystemPromptMode {
	const value = raw?.trim();
	if (!value) return "preset-append";
	if (!SYSTEM_PROMPT_MODES.includes(value as SystemPromptMode)) {
		throw invalid(`unknown mode ${JSON.stringify(value)}`);
	}
	return value as SystemPromptMode;
}

/**
 * Resolve the SDK option for a mode and the assembled instructions.
 *
 * Returns `undefined` when there is nothing to apply, which leaves the upstream
 * adapter's own default in place. `replace` without instructions is an error:
 * the SDK ignores an empty prompt and falls back to the preset, which is the
 * opposite of what the caller asked for.
 */
export function resolveSystemPrompt(
	mode: SystemPromptMode,
	raw: string | undefined,
): SystemPromptOption | undefined {
	const prompt = raw ?? "";
	if (mode === "replace") {
		if (!prompt.trim()) {
			throw new Error(
				`${SYSTEM_PROMPT_MODE_ENV}=replace requires instructions in ${SYSTEM_PROMPT_ENV}, but it is unset or blank. Pass \`additionalInstructions\` when opening the session, or drop the replace mode.`,
			);
		}
		return prompt;
	}
	if (!prompt) return undefined;
	return { append: prompt };
}

function asRecord(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

/**
 * Apply the resolved prompt to the session's `_meta.systemPrompt` without
 * mutating the caller's params. The launch contract wins over a params-supplied
 * prompt: its text is assembled from this very session's request, so honoring a
 * stale `_meta` value instead would silently drop the caller's instructions.
 */
export function withSystemPrompt<T extends Record<string, unknown>>(
	params: T,
	systemPrompt: SystemPromptOption | undefined,
): T {
	if (systemPrompt === undefined) return params;
	return {
		...params,
		_meta: { ...asRecord(params._meta), systemPrompt },
	};
}
