/**
 * The editable settings namespace.
 *
 * This is the half that makes the plugin configurable from
 * 设置 → 插件 → 插件配置 instead of only from the profile patch: the Host
 * registers the namespace, and the browser half (`client/client.js`) registers
 * the card that edits it, keyed by {@link SETTINGS_NAMESPACE}. The card and this
 * constant must keep spelling the same value.
 *
 * Two traps this module exists to avoid, both learned from dshmarket's settings
 * half, which hit them first:
 *
 *  1. **Only the service.** `@deepseek-ai/dsh-settings` used to export
 *     `installSettingsSection` and `settingsNamespace` helpers; dsh 0.1.2-alpha.1
 *     deleted them. A missing *named export* is not a missing service: `ctx.inject`
 *     degrades quietly, but an ESM named import that resolves to nothing is a
 *     SyntaxError at module evaluation — cordis reports it as a failed entry and
 *     the host exits 1. So this file imports nothing and reaches the service
 *     through `ctx.inject(['settings'], …)`.
 *  2. **No new dependency.** The schema arrives as an argument, so this module
 *     stays importable from a checkout that has no `node_modules` at all — the
 *     same property the rest of the plugin keeps.
 *
 * Injection is also the graceful-degradation boundary: on a host with no settings
 * service the callback never runs, the composed patch configuration stands, and
 * nothing about the plugin changes.
 *
 * @module image-router/settings
 */

/** Namespace the card on the browser side keys itself to. */
export const SETTINGS_NAMESPACE = 'image-router'

/** The namespace pattern the removed `settingsNamespace` helper used to enforce. */
const NAMESPACE_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/

if (!NAMESPACE_PATTERN.test(SETTINGS_NAMESPACE)) throw new TypeError(`settings namespace "${SETTINGS_NAMESPACE}" must match ${String(NAMESPACE_PATTERN)}`)

/**
 * Namespace spellings a loader can hand this plugin's section.
 *
 * The card resolves the section the same way (see `sectionView` in the browser
 * half): a profile sets the entry id itself, and a bundle-inserted or grouped
 * row arrives prefixed — `include:image-router`, `group:image-router`. The Host
 * tracker must accept the same spellings, or a deployment whose section carries
 * the prefixed id saves into a namespace the live layer never notices, and the
 * saved route only lands on the next host re-apply.
 */
const NAMESPACE_SUFFIXES = [':', '#', '/', '='].map((separator) => separator + SETTINGS_NAMESPACE)

/**
 * Whether a settings namespace is this plugin's section.
 *
 * @param ns - namespace a `describe()` row or a `settings/document-updated`
 *   event reports.
 * @returns whether it is this plugin's section under any accepted spelling.
 */
export function isSectionNamespace(ns) {
	return typeof ns === 'string' && (ns === SETTINGS_NAMESPACE || NAMESPACE_SUFFIXES.some((suffix) => ns.endsWith(suffix)))
}

/**
 * Register the namespace and keep the environment's override layer current.
 *
 * `base` is the configuration the loader composed for this entry, so the card
 * shows the values actually in force (a `vision` route that came from the profile
 * patch is visible, not blank) and a save writes the user's layer on top of it.
 * That is also why the same JSON shape serves both layers.
 *
 * @param env - the plugin environment exposing `ctx`, `trace`, and `setOverrides`.
 * @param schema - the configuration schema to validate the section with.
 * @param base - the composed configuration the section starts from.
 * @param onChange - optional callback run after every registration and every
 *   saved change; the endpoint tier uses it to re-push a custom endpoint
 *   upstream. Failures are contained: a throwing callback cannot break the
 *   settings registration that just succeeded.
 *
 * On a deployment whose settings service has no `register` — 0.2.x, where a
 * plugin's own `Config` is the section — this is a traced no-op. The override
 * layer stays absent on purpose: `env.config` then reads the composed entry
 * configuration, which is exactly what a 0.2.x write changes.
 */
/**
 * Keep the override layer current on a host whose settings service has no
 * `register` (0.2.x), where the entry's own `Config` *is* the section.
 *
 * Written because relying on the host to re-apply the entry is not enough: the
 * card promises "no restart", and a saved route that only reaches the next
 * `apply` reads as "I switched the model and it still uses the old one". Two
 * signals are combined, because either one alone has been observed to lag:
 *
 *  - `settings/document-updated` — emitted by the settings service with the
 *    entry id (the namespace) when a section's value changed;
 *  - a re-read of `describe()` on each event, which is the authoritative value —
 *    the event only says *that* something changed.
 *
 * A read failure keeps the previous layer: a transient describe error must not
 * silently revert a route the user just saved.
 *
 * @param env - the plugin environment exposing `ctx`, `trace` and `setOverrides`.
 * @param settings - the settings service.
 */
function installLiveSection(env, settings) {
	if (settings === undefined || typeof settings.describe !== 'function') return
	// `describe()` itself emits `settings/document-updated`, so the handler below
	// calls back into the very function that announced the change. Re-entering it
	// is harmless in principle but re-projects the whole document; the flag keeps
	// one publish per change and makes the recursion impossible by construction.
	let publishing = false
	const read = () => {
		try {
			const rows = settings.describe()
			// Exact id first (a deployment that sets the entry id itself keeps the plain
			// spelling), then a prefixed id — a bundle-inserted row arrives as
			// `include:image-router` on some loaders. Same precedence as the card.
			const usable = Array.isArray(rows) ? rows.filter((candidate) => candidate !== null && typeof candidate === 'object' && isSectionNamespace(candidate.ns)) : []
			const row = usable.find((candidate) => candidate.ns === SETTINGS_NAMESPACE) ?? usable[0]
			const value = row?.value
			return value !== null && typeof value === 'object' && !Array.isArray(value) ? { ns: row.ns, value } : undefined
		} catch (error) {
			env.trace(`settings-live-read-failed ${String(error)}`)
			return undefined
		}
	}
	const publish = (why) => {
		if (publishing) return
		publishing = true
		try {
			const found = read()
			if (found === undefined) return
			env.setOverrides(found.value)
			// Shape only: this section carries the endpoint's plaintext key until the
			// endpoint tier moves it into the credential store, and an audit file is
			// exactly the place a secret must never appear.
			const vision = found.value.vision !== null && typeof found.value.vision === 'object' ? found.value.vision : undefined
			const route = typeof vision?.provider === 'string' && vision.provider.length > 0 && typeof vision.model === 'string' ? `${vision.provider}/${vision.model}` : vision?.endpoint !== undefined ? 'endpoint' : '(none)'
			env.trace(`settings-live ns=${found.ns} via=${why} visionKeys=${vision === undefined ? 'none' : Object.keys(vision).join(',')} -> ${route}`)
		} finally {
			publishing = false
		}
	}
	publish('install')
	let off
	if (typeof env.ctx.on === 'function') {
		off = env.ctx.on('settings/document-updated', (ns) => {
			if (!isSectionNamespace(ns)) return
			publish('document-updated')
		})
	}
	env.ctx.effect(() => () => {
		if (typeof off === 'function') off()
		env.setOverrides(undefined)
	}, 'image-router: live settings section')
}

/**
 * Register the namespace and keep the environment's override layer current.
 *
 * `base` is the configuration the loader composed for this entry, so the card
 * shows the values actually in force (a `vision` route that came from the profile
 * patch is visible, not blank) and a save writes the user's layer on top of it.
 * That is also why the same JSON shape serves both layers.
 *
 * @param env - the plugin environment exposing `ctx`, `trace`, and `setOverrides`.
 * @param schema - the configuration schema to validate the section with.
 * @param base - the composed configuration the section starts from.
 * @param onChange - optional callback run after every registration and every
 *   saved change; the endpoint tier uses it to re-push a custom endpoint
 *   upstream. Failures are contained: a throwing callback cannot break the
 *   settings registration that just succeeded.
 *
 * On a deployment whose settings service has no `register` — 0.2.x, where a
 * plugin's own `Config` is the section — the section is tracked through
 * `describe()` plus `settings/document-updated` (see {@link installLiveSection}):
 * a save still reaches the next decision without waiting for the host to
 * re-apply the entry.
 */
export function installSettings(env, schema, base, onChange) {
	const notify = () => {
		if (typeof onChange !== 'function') return
		try {
			onChange()
		} catch (error) {
			env.trace(`settings-onChange-failed ${String(error)}`)
		}
	}
	env.ctx.inject(['settings'], (sctx) => {
		try {
			const settings = sctx.settings
			/**
			 * 0.2.x removed the registration API entirely: the entry's own `Config`
			 * schema *is* the settings section (the service keys sections by profile
			 * entry id, projects them with `describe()` and writes through
			 * `mutate()`). There is nothing to register, so the override layer is
			 * fed from the service instead — without that, `env.config` would only
			 * change when the host happened to re-apply the entry, which is exactly
			 * the "saved the card, still on the old route" complaint.
			 */
			if (settings === undefined || typeof settings.register !== 'function') {
				env.trace(`settings-unsupported register=${typeof settings?.register} — the entry Config is the section; tracking describe()`)
				installLiveSection(env, settings)
				// The endpoint tier still needs one push, and the live section above is
				// what makes the configuration readable at the moment it runs.
				notify()
				return
			}
			const scope = settings.register(SETTINGS_NAMESPACE, schema, { base })
			// The section's value object is read live: the settings layer replaces its
			// fields in place, so a saved change reaches the next decision without a
			// restart. The watch is what keeps the audit trail honest about that.
			env.setOverrides(scope.get())
			sctx.effect(() => () => env.setOverrides(undefined), 'image-router: settings namespace')
			scope.watch(() => {
				env.setOverrides(scope.get())
				env.trace(`settings-changed ns=${SETTINGS_NAMESPACE}`)
				notify()
			})
			// The installed section is audited in SHAPE only, never its values: which
			// fields arrived decides whether the host layer can resolve a route from it,
			// and "the section is registered yet the composed route stays in force" is
			// otherwise invisible.
			const installed = scope.get()
			const asObject = installed !== null && typeof installed === 'object' ? installed : undefined
			const vision = asObject?.vision
			const visionKeys = vision !== null && typeof vision === 'object' ? Object.keys(vision).join(',') : typeof vision
			const endpointKeys = vision !== null && typeof vision === 'object' && vision.endpoint !== null && typeof vision.endpoint === 'object' ? Object.keys(vision.endpoint).join(',') : 'none'
			env.trace(`settings-registered ns=${SETTINGS_NAMESPACE} keys=${asObject === undefined ? typeof installed : Object.keys(asObject).join(',')} visionKeys=${visionKeys} endpointKeys=${endpointKeys}`)
			notify()
		} catch (error) {
			env.trace(`settings-failed ${String(error)}`)
		}
	})
}
