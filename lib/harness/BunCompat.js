import { createRequire } from 'node:module'

/**
 * Lets `@restatedev/harness` load under Bun. Its code mode does `import variant from '@jitl/quickjs-singlefile-cjs-release-sync'`
 * and reads `variant.default` in a top-level `await`: Node hands an ES import the whole CommonJS `module.exports` (which has
 * `default`), Bun honours the module's `__esModule` flag and hands over `exports.default` itself, so `variant.default` is
 * undefined there and importing the harness fails, code mode or not.
 *
 * This requires the very module the harness resolves (same path; Bun and Node share one instance between `require` and
 * `import`) and gives the variant a `default` that points at itself; under Node it is the same object and gains a harmless
 * self-reference only when it has none. Synchronous on purpose: a top-level `await` here would let Bun evaluate sibling
 * imports (the harness) before it finishes. It must run before the harness is first imported, so `harness.js` imports it first.
 */
const fromHarness = createRequire(import.meta.resolve('@restatedev/harness'))
const exported = fromHarness('@jitl/quickjs-singlefile-cjs-release-sync')
const variant = exported?.default
if (variant && typeof variant === 'object' && variant.default === undefined) {
	variant.default = variant
}
