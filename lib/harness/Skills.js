import { readFile, readdir } from 'node:fs/promises'
import path from 'node:path'

/** Largest skill file handed to the model, in characters; a skill should point at files rather than be one huge text. */
export const MAX_SKILL_CHARS = 200_000

/**
 * Splits a SKILL.md into its front matter (`name`, `description`, simple `key: value` lines) and its body.
 * @param {string} text
 * @returns {{meta: Record<string, string>, body: string}}
 */
export function parseSkill(text) {
	const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text)
	if (!match) return { meta: {}, body: text }
	const meta = {}
	for (const line of match[1].split(/\r?\n/)) {
		const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line)
		if (!kv) continue
		meta[kv[1]] = kv[2].replace(/^(['"])(.*)\1$/, '$2').trim()
	}
	return { meta, body: text.slice(match[0].length) }
}

/**
 * A harness `SkillSource` over any text store laid out like `.agents/skills/`: `<name>/SKILL.md` with front matter, and files
 * beside it. `readText(path)` fetches one file as text, or `undefined`/`null` when there is none (an S3 bucket, an HTTP server, a
 * map in code); every call is a journaled step of the harness, so it may do plain I/O. An S3 client whose `getObject(key)`
 * answers the text or `null` (`s3mini`) is a reader as it is: `readText: (key) => s3.getObject(key)`.
 *
 * Only the skills named are offered, so an agent gets exactly the skills it was given. A named skill without a SKILL.md, or
 * without a description, is skipped (the harness logs a warning). The model sees each skill's description, loads the body with
 * `load_skill` and the files with `read_skill_file`; paths that leave the skill's folder are refused. Scripts are files like any
 * other: reading works, running them needs a sandbox, which this source does not have.
 * @param {{names: string[], readText: (path: string, options: {signal: AbortSignal}) => Promise<string|undefined>, prefix?: string, retry?: object}} options
 *   `prefix`: put before every path (`skills/`), default none.
 * @returns {import('@restatedev/harness').SkillSource}
 */
export function textSkills({ names, readText, prefix = '', retry }) {
	if (!Array.isArray(names))
		throw new TypeError('textSkills needs the names of the skills to offer')
	if (typeof readText !== 'function') throw new TypeError('textSkills needs a readText function')
	const fileOf = (skill, relative) => `${prefix}${skill}/${relative}`
	return {
		async list({ signal }) {
			const found = []
			for (const name of names) {
				const text = await readText(fileOf(name, 'SKILL.md'), { signal })
				if (typeof text !== 'string') continue
				const { meta } = parseSkill(text)
				found.push({
					name: meta.name || name,
					description: meta.description ?? '',
					location: name,
				})
			}
			return found
		},
		async load(skill, { signal }) {
			const text = await readText(fileOf(skill.location ?? skill.name, 'SKILL.md'), {
				signal,
			})
			if (typeof text !== 'string')
				throw new Error(`The skill ${skill.name} has no SKILL.md any more`)
			return cap(parseSkill(text).body)
		},
		async read(skill, relative, { signal }) {
			const safe = confine(relative)
			const text = await readText(fileOf(skill.location ?? skill.name, safe), { signal })
			if (typeof text !== 'string')
				throw new Error(`No file ${safe} in the skill ${skill.name}`)
			return cap(text)
		},
		...(retry ? { retry } : {}),
	}
}

/**
 * {@link textSkills} over a folder on this machine (`.agents/skills`, a checked-out foundation). Without `names`, every subfolder
 * that has a SKILL.md is offered.
 * @param {string} dir
 * @param {{names?: string[]}} [options]
 * @returns {import('@restatedev/harness').SkillSource}
 */
export function folderSkills(dir, { names } = {}) {
	const root = path.resolve(dir)
	const readText = async (relative) => {
		const full = path.resolve(root, relative)
		if (!full.startsWith(root + path.sep)) return undefined
		try {
			return await readFile(full, 'utf8')
		} catch (error) {
			if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return undefined
			throw error
		}
	}
	if (names) return textSkills({ names, readText })
	const source = textSkills({ names: [], readText })
	return {
		...source,
		async list(options) {
			const entries = await readdir(root, { withFileTypes: true }).catch(() => [])
			const all = entries
				.filter((entry) => entry.isDirectory())
				.map((entry) => entry.name)
				.sort()
			return textSkills({ names: all, readText }).list(options)
		},
	}
}

/** A relative path inside a skill, normalised; anything that climbs out or is absolute is refused. */
function confine(relative) {
	if (typeof relative !== 'string' || relative === '')
		throw new Error('A skill file needs a path')
	const normal = path.posix.normalize(relative.replaceAll('\\', '/'))
	if (normal.startsWith('/') || normal === '..' || normal.startsWith('../')) {
		throw new Error(`The path ${relative} is outside the skill`)
	}
	return normal
}

const cap = (text) =>
	text.length > MAX_SKILL_CHARS
		? `${text.slice(0, MAX_SKILL_CHARS)}\n\n[cut at ${MAX_SKILL_CHARS} characters]`
		: text
