import { TerminalError } from '@restatedev/restate-sdk'
import { agent as harnessAgent, agentTool } from '@restatedev/harness'
import { gen, run } from '@restatedev/restate-sdk-gen'
import { HARNESS_AGENT_DEFAULTS } from './Agent.js'
import { agentOutput } from './Schema.js'
import { MAX_SKILL_CHARS, parseSkill } from './Skills.js'
import { tool } from './Tools.js'

/** A skill's input when it has no `assets/input.schema.json`: one task in words, as the harness's `agentTool` takes it. */
export const SKILL_TASK_INPUT = Object.freeze({
	type: 'object',
	properties: {
		task: {
			type: 'string',
			minLength: 1,
			description: 'A complete, self-contained description of the task.',
		},
	},
	required: ['task'],
	additionalProperties: false,
})

/**
 * @typedef {Object} SkillToolSpec
 * @property {string} skill The skill's folder name.
 * @property {(path: string, options: {signal: AbortSignal}) => Promise<string | undefined | null>} readText Fetches one file
 *   as text, `undefined` or `null` when there is none: the same reader as {@link textSkills} (an S3 client's `getObject`, a
 *   folder, a map).
 * @property {string} [prefix] Put before every path (`skills/`).
 * @property {object} agent The sub-agent's harness options: `model` (e.g. from `harnessModelOptions`), `tools`, limits, hooks.
 *   Its `instructions`, if any, must be a string: they go before the skill's body. Over {@link HARNESS_AGENT_DEFAULTS}.
 * @property {string} [description] What the parent's model reads to decide when to call it; default the skill's description.
 *
 * Everything else (`maxInputBytes`, `maxOutputBytes`, `validation`, `needsApproval`, `background`, `deferred`, …) goes to
 * {@link tool}.
 */

/**
 * A skill as a typed tool: an operation that reads `<skill>/SKILL.md` and its `assets/input.schema.json` and
 * `assets/output.schema.json` (the foundation layout) in one journaled step, and returns a tool that runs the skill as a
 * sub-agent. Use it inside an agent's options generator: `tools: { quote: yield* skillTool({...}) }`.
 *
 * - **Input.** The tool's arguments are the skill's input schema, checked before anything runs (the model gets
 *   `invalid_input`). A skill without one takes `{task}` ({@link SKILL_TASK_INPUT}).
 * - **Run.** The skill's body is the sub-agent's instructions; the arguments are its task. It runs through the harness's
 *   `agentTool`: in this invocation, every step journaled, its usage counted in the parent's, its approvals and progress
 *   going where the parent's go, an interrupt of the parent stopping it.
 * - **Output.** With an output schema the sub-agent must answer in it (a wrong answer goes back to it), and the tool checks the
 *   answer again before it is recorded (`invalid_output`). Without one the answer is text.
 *
 * Compared with {@link textSkills} (the model reads a skill and follows it itself, in its own context), this keeps the skill's
 * work out of the parent's context and its input and output under contract, like a fluamus card that executes a skill.
 * @param {SkillToolSpec} spec
 * @returns {import('@restatedev/restate-sdk-gen').Operation<import('@restatedev/harness').Tool<any>>}
 * @throws {TypeError} If the spec is invalid (when called). The operation fails with a `TerminalError` when the skill has no
 *   SKILL.md (404), no description, a body over {@link MAX_SKILL_CHARS} characters, or a schema that is not JSON (500).
 */
export function skillTool(spec) {
	const {
		skill,
		readText,
		prefix = '',
		agent: agentOptions,
		description,
		...toolOptions
	} = spec ?? {}
	if (typeof skill !== 'string' || !/^[A-Za-z0-9._-]+$/.test(skill) || skill.startsWith('.')) {
		throw new TypeError('skillTool needs a skill folder name')
	}
	if (typeof readText !== 'function') throw new TypeError('skillTool needs a readText function')
	if (!agentOptions || typeof agentOptions !== 'object' || !agentOptions.model) {
		throw new TypeError(`skillTool '${skill}' needs agent options with a model`)
	}
	if (agentOptions.instructions !== undefined && typeof agentOptions.instructions !== 'string') {
		throw new TypeError(`skillTool '${skill}': agent.instructions must be a string`)
	}

	return gen(function* () {
		const files = yield* run(
			async ({ signal }) => {
				const read = async (relative) => {
					const text = await readText(`${prefix}${skill}/${relative}`, { signal })
					return typeof text === 'string' ? text : null
				}
				return {
					skill: await read('SKILL.md'),
					input: await read('assets/input.schema.json'),
					output: await read('assets/output.schema.json'),
				}
			},
			{ name: `load-skill ${skill}` },
		)
		if (files.skill === null) {
			throw new TerminalError(`The skill ${skill} has no SKILL.md`, { errorCode: 404 })
		}
		const { meta, body } = parseSkill(files.skill)
		const said = description ?? meta.description
		if (typeof said !== 'string' || said.trim() === '') {
			throw new TerminalError(`The skill ${skill} has no description`, { errorCode: 500 })
		}
		if (body.length > MAX_SKILL_CHARS) {
			throw new TerminalError(
				`The skill ${skill} is ${body.length} characters, over the limit of ${MAX_SKILL_CHARS}`,
				{ errorCode: 500 },
			)
		}
		const inputSchema = parseSchema(files.input, skill, 'input')
		const outputSchema = parseSchema(files.output, skill, 'output')

		const subAgent = harnessAgent({
			...HARNESS_AGENT_DEFAULTS,
			name: `skill-${skill}`,
			...agentOptions,
			instructions: [agentOptions.instructions, body]
				.filter((part) => typeof part === 'string' && part.trim() !== '')
				.join('\n\n'),
			...(outputSchema ? { output: agentOutput(outputSchema, toolOptions.validation) } : {}),
		})
		const delegate = agentTool(subAgent, { description: said })

		return tool({
			description: said,
			input: inputSchema ?? SKILL_TASK_INPUT,
			...(outputSchema ? { output: outputSchema } : {}),
			...toolOptions,
			*execute(input, context) {
				const task = inputSchema
					? `Do this skill's task with this input (JSON):\n${JSON.stringify(input, null, 2)}`
					: input.task
				return yield* delegate.execute({ task }, context)
			},
		})
	})
}

/** A schema file's JSON, or undefined when there is none. */
function parseSchema(text, skill, kind) {
	if (text === null) return undefined
	let parsed
	try {
		parsed = JSON.parse(text)
	} catch (error) {
		throw new TerminalError(
			`assets/${kind}.schema.json of the skill ${skill} is not valid JSON: ${error.message}`,
			{ errorCode: 500 },
		)
	}
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		throw new TerminalError(
			`assets/${kind}.schema.json of the skill ${skill} is not a JSON Schema object`,
			{ errorCode: 500 },
		)
	}
	return parsed
}
