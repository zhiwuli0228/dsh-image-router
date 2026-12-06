/**
 * dsh-image-router — image work without touching the session's model.
 *
 * DSH has no built-in "an image arrived, ask a vision model" policy. What it has
 * (see `dsh-llm`, `dsh-api-session-controller`, `dsh-tool-fs`) is:
 *
 *   - a text-only route silently projects images to text placeholders
 *     (`dsh-llm`, `projectImagesForTextModel`);
 *   - the Web prompt path refuses an image prompt outright unless the session's
 *     current route declares `image` input (`MODEL_DOES_NOT_SUPPORT_IMAGES`);
 *   - `read_image` refuses on a route that does not declare `image` input.
 *
 * The default mode here is **digest**, the same shape as the Codex-side
 * `image-router` proxy: the session keeps the model the user chose, and the
 * images in one prompt are sent *out of band* to a vision route whose answer
 * replaces them as text before admission. Nothing about the session's model
 * selection is written, so the GUI keeps showing the user's own model.
 *
 * `mode: switch` keeps the older policy as an explicit opt-in: lend the session's
 * next-request route to the vision model for image turns and restore it after.
 *
 * Deliberately dependency-free plain ESM (Node builtins only): a profile may
 * mount this file by absolute path, where no package dependency would resolve.
 *
 * @module dsh-image-router
 */

import { randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'

import { installSettings, SETTINGS_NAMESPACE } from './settings.js'
import { ENDPOINT_KEY_REF, ENDPOINT_PROVIDER, readEndpoint, routeForEndpoint, syncEndpoint } from './endpoint.js'

/** Plugin name shown by the loader and the plugin inventory. */
export const name = 'image-router'

/** Routing modes: `digest` never changes the session model; `switch` lends it. */
const MODES = new Set(['digest', 'switch'])

/**
 * Name fragments that mark a model as vision-capable when the route does not
 * declare its modalities. Only used as a fallback: an explicit declaration is
 * always authoritative, and a model the route describes as text-only stays out
 * even if its id says otherwise.
 */
const IMAGE_MODEL_HINTS = /(vision|visual|multimodal|omni|image|(?:^|[^a-z])vl(?:[^a-z]|$)|4o|gpt-4\.1|claude-3|claude-4|gemini|qwen-vl|glm-4v|internvl|llava|pixtral)/iu

/** File extensions treated as image work when they appear in prompt text (switch mode). */
const DEFAULT_EXTENSIONS = [
	'png',
	'jpg',
	'jpeg',
	'webp',
	'gif',
	'bmp',
	'avif',
	'tif',
	'tiff',
	'heic',
	'heif',
	'ico',
	'svg'
]

/** Default side-call instruction: extract text, then describe. */
const DEFAULT_INSTRUCTION = [
	'分析用户附上的图片，只输出以下两部分，不要寒暄：',
	'1. 文字内容：逐字提取图中所有可见文字；没有则写「无」。',
	'2. 画面描述：客观说明画面主体、布局、颜色与关键细节；若图中有报错信息、日志、表格或数据，原样保留关键内容。'
].join('\n')

/** Default cap on the digest answer, in tokens. */
const DEFAULT_MAX_TOKENS = 900

/** Default deadline for one digest call, in milliseconds. */
const DEFAULT_TIMEOUT_MS = 120000

/**
 * Documented per-field defaults. Both schema forms below resolve to these, so the
 * value `normalizeConfig` sees does not depend on which one the host produced.
 */
const CONFIG_DEFAULTS = {
	enabled: true,
	mode: 'digest',
	sticky: false,
	maxTokens: DEFAULT_MAX_TOKENS,
	timeoutMs: DEFAULT_TIMEOUT_MS,
	label: true,
	tool: true,
	dryRun: false,
	holdTurns: 0
}

/**
 * The plugin's configuration schema.
 *
 * Two consumers read this value and they want different things from it:
 *
 *  - **Cordis (the loader)** consumes a plugin schema through the Standard Schema
 *    interface only (`cordis/lib/index.js`: `runtime.Config['~standard'].validate(config)`).
 *  - **The settings service** treats a schema as a *callable* schemastery schema:
 *    `settings.register(ns, schema, { base })` stores it and later calls it to
 *    resolve defaults. A plain object with only `~standard` throws
 *    `TypeError: schema is not a function` there, which costs the deployment its
 *    editable section (and was observed doing exactly that).
 *
 * Schemastery is used whenever this module can resolve it, and that is the only
 * fully faithful form. It cannot always: the import is resolved from this file's
 * own location, and a profile installed through pnpm keeps every dependency
 * under `.pnpm`, so a plugin that does not depend on schemastery finds nothing —
 * the same property that lets this plugin be mounted by absolute path at all.
 *
 * The fallback therefore has to be **both** standard-shaped and callable. Being
 * callable is what the settings service needs; being standard-shaped is what the
 * loader needs. It is deliberately permissive: every field is optional, so the
 * loader never rejects a deployment's config and `apply` keeps owning the
 * semantics (normalizeConfig disables the plugin with a readable warning rather
 * than failing the boot).
 */
/**
 * Which schema form this deployment resolved: `'schemastery'` or `'fallback'`.
 *
 * Audited because the two forms are indistinguishable from the outside, and only
 * the fallback has to be defended against every consumer the settings service
 * reaches for (`describe()` calls `schema.toJSON()`, `resolve()` calls the schema
 * itself). A live `describe()` failure was hard to attribute precisely because
 * "which schema am I running here" was invisible.
 */
/**
 * Whether a configuration value is a **live cell** rather than the value itself.
 *
 * 0.2.x's schemastery resolves a `meta.volatile` field to a cosmokit cell — an
 * object with a `get()` and a `Symbol(cosmokit.volatile.write)` — instead of the
 * plain value. That reaches this plugin through `Config['~standard'].validate`,
 * which is what the loader hands to `apply`, so every configuration this half
 * reads has to go through {@link plainConfig} first. Verified against the real
 * runtimes: schemastery 3.18.4 (0.2.0) answers `{ get, [Symbol(cosmokit…)] }`
 * with `.get()` giving the value, while 3.18.2 (0.1.5) ignores the marker and
 * resolves the plain string — which is why one schema still serves both.
 *
 * @param value - a candidate configuration value.
 * @returns whether it is a live cell.
 */
export function isLiveValue(value) {
	if (value === null || typeof value !== 'object' || typeof value.get !== 'function') return false
	return Object.getOwnPropertySymbols(value).some((symbol) => String(symbol).startsWith('Symbol(cosmokit'))
}

/** The value a live cell holds, or the value itself. */
export function liveValue(value) {
	return isLiveValue(value) ? value.get() : value
}

/**
 * The configuration with every live cell replaced by the value it holds.
 *
 * Only the fields this plugin marks volatile arrive as cells, but the walk is
 * generic: a nested cell reached through a plain object would otherwise survive
 * as an object and read as "not a string" in {@link normalizeConfig}, which
 * disables the plugin with a validation problem instead of using the value.
 *
 * @param value - a configuration value of any shape.
 * @returns a plain, JSON-shaped equivalent.
 */
export function plainConfig(value) {
	const live = liveValue(value)
	if (live !== value) return plainConfig(live)
	if (Array.isArray(value)) return value.map((entry) => plainConfig(entry))
	if (value !== null && typeof value === 'object') {
		const result = {}
		for (const [key, entry] of Object.entries(value)) result[key] = plainConfig(entry)
		return result
	}
	return value
}

/**
 * Fields a configuration surface may edit **live**.
 *
 * DSH 0.2.x replaced the 0.1.x "register a namespace" API with a model where the
 * entry's own `Config` schema *is* the settings section, and it refuses any write
 * whose path is not `volatile` in that schema (`SettingsForms.write`, 0.2.0-rc.2:
 * `Config field "…" is not volatile`). Schemastery forbids a volatile node inside
 * another volatile node ("volatile fields require a fixed object path without an
 * enclosing volatile field"), so this is the list of TOP-LEVEL fields only — a
 * volatile ancestor already covers its subtree, `vision` covers `vision.endpoint.*`.
 *
 * 0.1.x ignores the marker, so one schema serves both generations. Mount-time
 * fields (`tool`, `traceFile`) and the switch-mode matchers (`imageExtensions`,
 * `hint`) are deliberately absent: editing them in a running process would claim
 * an effect they do not have.
 */
const LIVE_FIELDS = ['enabled', 'mode', 'sticky', 'vision', 'text', 'instruction', 'maxTokens', 'timeoutMs', 'label', 'dryRun', 'holdTurns']

/** Path of the endpoint credential inside the configuration. */
const API_KEY_PATH = ['vision', 'endpoint', 'apiKey']

/**
 * Mark the live-editable fields on a schemastery schema, where that form supports
 * it. The dependency-free fallback schema has no nodes to mark and is returned
 * unchanged — the caller keeps working, it simply has no live fields to offer.
 *
 * The flags are written straight onto `meta`, which is what every consumer reads:
 * 0.2.x's settings service tests `schema.meta.volatile` and `schema.meta.role`.
 * The schema API is not used because it is not portable between the two
 * schemastery builds in play: 3.18.2 (the peer version the CLI ships) has no
 * `.volatile()` at all, and its `.role(name)` does not write `meta.role` —
 * verified, `z.string().role('secret').meta` is `{}` while `meta.role = 'secret'`
 * serializes into `toJSON()` as the redactor expects.
 *
 * @param schema - the object schema just built.
 * @returns the same schema.
 */
function markLiveFields(schema) {
	// A schemastery schema IS a callable (`typeof schema === 'function'`), so the
	// usual "is it an object" guard rejects the one input this function exists for.
	const dict = schema === null || schema === undefined ? undefined : schema.dict
	if (dict === null || typeof dict !== 'object') return schema
	/** Set one meta flag on a node; a node without `meta` gets a fresh object. */
	const flag = (node, key, value) => {
		if (node === undefined || node === null) return
		if (node.meta === undefined || node.meta === null) node.meta = {}
		node.meta[key] = value
	}
	for (const key of LIVE_FIELDS) flag(dict[key], 'volatile', true)
	// The credential is declared a secret so a 0.2.x surface redacts it on the way
	// out (`redactSecrets`) instead of echoing a stored key back into an editor.
	flag(dict.vision?.dict?.endpoint?.dict?.apiKey, 'role', 'secret')
	return schema
}

const { schema: Config, form: schemaForm } = await loadConfigSchema()

export { Config, schemaForm, LIVE_FIELDS }

/**
 * Resolve `@deepseek-ai/schemastery`, trying more than this module's own location.
 *
 * A bare `import` from here resolves against this file's real path, which for an
 * installed plugin is a profile's `node_modules` — nowhere near the harness's own
 * packages, so the import fails and the plugin falls back. The fallback is enough
 * for activation and for the settings service, but **not** for the settings UI:
 * that page renders forms from `schema.toJSON()` and walks the descriptor, so a
 * schema without real field metadata degrades the configuration page itself.
 *
 * The harness is reachable, so it is used as a second anchor: the running CLI
 * (`process.argv[1]`, e.g. `.../@deepseek-ai/dsh/lib/bin.js`) and the global npm
 * root it was installed under. Each anchor is tried and the first real schemastery
 * wins; anything else falls back to the local equivalent.
 *
 * @returns the schemastery module, or `undefined` when no anchor resolves it.
 */
async function resolveSchemastery() {
	const { createRequire } = await import('node:module')
	const { pathToFileURL } = await import('node:url')
	const { join, dirname, resolve: resolvePath } = await import('node:path')

	/** Anchors as `[baseUrl, specifier]`; the first that resolves a usable module wins. */
	const anchors = []
	const fromThisFile = (specifier) => import(specifier).then((mod) => mod.default).catch(() => undefined)

	// 1. This module's own location — the normal case for a checkout with deps.
	try {
		const resolved = await fromThisFile('@deepseek-ai/schemastery')
		if (resolved !== undefined && typeof resolved.object === 'function') return resolved
	} catch {
		/* fall through to the harness anchors */
	}

	// 2. The running harness: the CLI script and the npm root above it.
	const cli = typeof process.argv[1] === 'string' && process.argv[1].length > 0 ? resolvePath(process.argv[1]) : undefined
	if (cli !== undefined) {
		// .../@deepseek-ai/dsh/lib/bin.js -> .../@deepseek-ai/dsh -> the package root
		const dshRoot = dirname(dirname(cli))
		anchors.push(pathToFileURL(join(dshRoot, 'package.json')).href)
		// The global root the package was installed into.
		const globalRoot = dirname(dirname(dshRoot))
		anchors.push(pathToFileURL(join(globalRoot, 'package.json')).href)
	}

	for (const anchor of anchors) {
		try {
			const requireFrom = createRequire(anchor)
			const resolved = requireFrom('@deepseek-ai/schemastery')
			const module = resolved?.default ?? resolved
			if (module !== undefined && typeof module.object === 'function') return module
		} catch {
			/* try the next anchor */
		}
	}
	return undefined
}

/** Load the schemastery schema when available, else the dependency-free equivalent. */
async function loadConfigSchema() {
	const z = await resolveSchemastery()
	const form = z === undefined || typeof z.object !== 'function' ? 'fallback' : 'schemastery'
	if (form === 'fallback') {
		/**
		 * The callable fallback.
		 *
		 * Three consumers read this value and each wants a different shape, which
		 * is why the fallback carries all three:
		 *
		 *  - **Cordis** uses `~standard.validate` (Standard Schema).
		 *  - **The settings service** *calls* it to layer defaults (`resolve()` does
		 *    `schema(mergeLayers(base, section))`), so it must be a function.
		 *  - **`settings.describe()`** calls `schema.toJSON()` to hand a
		 *    configuration surface the field metadata. Omitting that method is not
		 *    cosmetic: the throw happened inside `describe()`, so the whole
		 *    provider/settings directory failed to load and no plugin card could
		 *    render at all.
		 *
		 * `redactSecrets` walks the schema but is tolerant by construction (it reads
		 * `node.meta`/`node.type` and returns the value unchanged for anything else),
		 * so the fallback needs no schemastery metadata to survive it. No validation
		 * is declared because the semantic checks live in {@link normalizeConfig};
		 * a schema that rejected a half-filled deployment would fail the boot instead
		 * of disabling one plugin.
		 */
		const schema = (value) => ({ ...CONFIG_DEFAULTS, ...(value === null || value === undefined ? {} : value) })
		/** The permissive descriptor a surface renders: no declared fields, no secrets. */
		schema.toJSON = () => ({
			type: 'object',
			meta: { default: { ...CONFIG_DEFAULTS } },
			dict: {}
		})
		/** Zod-shaped parse, for any consumer that reaches for it. */
		schema.safeParse = (value) => ({ success: true, data: schema(value) })
		schema['~standard'] = {
			version: 1,
			vendor: 'dsh-image-router',
			validate: (value) => ({ value: schema(value) })
		}
		return { schema, form }
	}
	return {
		form,
		// The live-field markers are applied here rather than spelled inline on each
		// field: the rule they encode (top-level only, never nested) is then stated
		// once, next to LIVE_FIELDS, instead of being re-derived at every line.
		schema: markLiveFields(z.object({
		enabled: z.boolean().default(CONFIG_DEFAULTS.enabled),
		mode: z.string().default(CONFIG_DEFAULTS.mode),
		sticky: z.boolean().default(CONFIG_DEFAULTS.sticky),
		vision: z.object({
			provider: z.string(),
			model: z.string(),
			reasoningEffort: z.string(),
			// The custom-endpoint tier: an OpenAI-compatible endpoint the user
			// supplies directly instead of naming an already-configured route.
			endpoint: z.object({
				baseURL: z.string(),
				model: z.string(),
				api: z.string(),
				name: z.string(),
				apiKeyEnv: z.string(),
				apiKey: z.string(),
				images: z.boolean()
			})
		}),
		text: z.object({
			provider: z.string(),
			model: z.string(),
			reasoningEffort: z.string()
		}),
		instruction: z.string(),
		maxTokens: z.number().default(CONFIG_DEFAULTS.maxTokens),
		timeoutMs: z.number().default(CONFIG_DEFAULTS.timeoutMs),
		label: z.boolean().default(CONFIG_DEFAULTS.label),
		tool: z.boolean().default(CONFIG_DEFAULTS.tool),
		dryRun: z.boolean().default(CONFIG_DEFAULTS.dryRun),
		holdTurns: z.number().default(CONFIG_DEFAULTS.holdTurns),
		imageExtensions: z.array(z.string()),
		hint: z.string(),
		traceFile: z.string()
		}))
	}
}

/** Read and validate one configured route, or return `undefined`. */
function readRoute(value, label, problems) {
	if (value === undefined || value === null) return undefined
	if (typeof value !== 'object' || Array.isArray(value)) {
		problems.push(`${label} must be an object with provider and model`)
		return undefined
	}
	const provider = value.provider
	const model = value.model
	const reasoningEffort = value.reasoningEffort
	// A schema may materialize an unset optional object as `{}`, or an unset optional
	// string as `''`. Both are "absent", not "configured with missing fields": an
	// empty string that counted as present would make the route look explicitly
	// chosen, which silently outranks the Endpoint tier.
	const hasProvider = typeof provider === 'string' && provider.length > 0
	const hasModel = typeof model === 'string' && model.length > 0
	if (!hasProvider && !hasModel && reasoningEffort === undefined) return undefined
	if (!hasProvider) problems.push(`${label}.provider must be a non-empty string`)
	if (!hasModel) problems.push(`${label}.model must be a non-empty string`)
	if (reasoningEffort !== undefined && (typeof reasoningEffort !== 'string' || reasoningEffort.length === 0)) problems.push(`${label}.reasoningEffort must be a non-empty string when present`)
	if (problems.length > 0) return undefined
	return {
		provider,
		model,
		...(reasoningEffort === undefined ? {} : { reasoningEffort })
	}
}

/**
 * Normalize raw patch configuration without ever throwing, so a mistyped config
 * can only disable this plugin and never fail the profile tree.
 *
 * @param raw - Configuration object handed to `apply`.
 * @returns resolved config, or the problem list when it is unusable.
 */
export function normalizeConfig(raw) {
	const problems = []
	// Live cells first: on 0.2.x a volatile field arrives as a cosmokit cell, and a
	// cell read as a string fails every check below and disables the plugin.
	const config = plainConfig(raw === undefined || raw === null ? {} : raw)
	if (typeof config !== 'object' || Array.isArray(config)) return { problems: ['config must be an object'] }

	const enabled = config.enabled === undefined ? true : config.enabled
	if (typeof enabled !== 'boolean') problems.push('enabled must be a boolean')

	// `auto` and `sticky` are the pre-digest mode names; keep them working.
	let mode = config.mode === undefined ? 'digest' : config.mode
	let sticky = config.sticky === undefined ? false : config.sticky
	if (mode === 'auto') mode = 'switch'
	else if (mode === 'sticky') {
		mode = 'switch'
		sticky = true
	}
	if (typeof mode !== 'string' || !MODES.has(mode)) problems.push('mode must be "digest" or "switch"')
	if (typeof sticky !== 'boolean') problems.push('sticky must be a boolean')

	// The endpoint tier is resolved first because it can *be* the vision route:
	// a user who supplies an endpoint, a model and a key has configured the
	// vision route, and should not also have to name an upstream provider id.
	const visionInput = config.vision === undefined || config.vision === null || typeof config.vision !== 'object' || Array.isArray(config.vision) ? {} : config.vision
	const configuredEndpoint = readEndpoint(visionInput.endpoint, 'vision.endpoint', problems)
	// The key is read from the configuration, then dropped from the resolved result.
	// It is a credential, and this value is what the plugin's every later decision
	// reads (`env.config`) and what its settings section is composed from — so a key
	// left here is a key that can be logged, rendered or persisted. The endpoint tier
	// takes the plaintext from the raw configuration at the one moment it needs it.
	const endpoint = configuredEndpoint === undefined
		? undefined
		: (() => {
			const { apiKey, ...rest } = configuredEndpoint
			void apiKey
			return rest
		})()
	const endpointRoute = endpoint === undefined ? undefined : routeForEndpoint(endpoint)
	/**
	 * Which tier supplies the vision route.
	 *
	 * The Endpoint wins whenever it is genuinely configured, because it is the more
	 * complete specification: it carries the address and the credential, and its model
	 * *is* the route. An explicit `provider`/`model` sitting beside it is normally the
	 * residue of the deployment's own default route — the entry's configuration — and
	 * letting that residue win is exactly how a saved endpoint was ignored in the live
	 * deployment. A deliberate by-hand route+endpoint pair still works: the compose
	 * step (`mergeOverrides`) keeps the user's own route and drops its endpoint, so
	 * this rule never has to arbitrate between two deliberate choices.
	 */
	const explicitRoute = readRoute(config.vision, 'vision', problems)
	const vision = endpointRoute ?? explicitRoute
	/**
	 * A missing vision route is **not** a broken configuration.
	 *
	 * It used to be: `apply` rejected the entry, returned before registering
	 * anything, and the plugin looked installed-but-dead — on a fresh install the
	 * settings card could not even be written to, because there was no section to
	 * write and the card renders read-only without one. That is a chicken-and-egg
	 * gate: the card that configures the route needs the plugin to be mounted.
	 *
	 * So the plugin mounts with `vision === undefined`, publishes its card, and
	 * treats image work as "not yet configured": `rewritePrompt` passes images
	 * through untouched and audits why, and `describe_image` answers with the same
	 * instruction to open the card.
	 */
	const text = readRoute(config.text, 'text', problems)

	const holdTurns = config.holdTurns === undefined ? 0 : config.holdTurns
	if (!Number.isInteger(holdTurns) || holdTurns < 0) problems.push('holdTurns must be a non-negative integer')

	const dryRun = config.dryRun === undefined ? false : config.dryRun
	if (typeof dryRun !== 'boolean') problems.push('dryRun must be a boolean')

	// A blank instruction means "no override", not a broken configuration.
	//
	// `instruction` is the one field the settings card used to write on every save,
	// carrying whatever the section held — and an unset section holds nothing, so
	// the card persisted `instruction: ""`. On 0.2.x the entry's own Config IS the
	// settings section, so that empty string came back as a live configuration
	// value and this check rejected the whole entry: `apply` returned before it
	// registered anything, and the plugin "一直不生效" while the only evidence was
	// one warn line. Accepting the blank and falling back to the built-in prompt is
	// both the honest reading (empty = use the default) and what repairs every
	// profile that already stored the empty string.
	let instruction = DEFAULT_INSTRUCTION
	if (config.instruction !== undefined && config.instruction !== null) {
		if (typeof config.instruction !== 'string') problems.push('instruction must be a string when present')
		else if (config.instruction.trim().length > 0) instruction = config.instruction
	}

	const maxTokens = config.maxTokens === undefined ? DEFAULT_MAX_TOKENS : config.maxTokens
	if (!Number.isInteger(maxTokens) || maxTokens <= 0) problems.push('maxTokens must be a positive integer')

	const timeoutMs = config.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : config.timeoutMs
	if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) problems.push('timeoutMs must be a positive integer')

	const label = config.label === undefined ? true : config.label
	if (typeof label !== 'boolean') problems.push('label must be a boolean')

	const tool = config.tool === undefined ? true : config.tool
	if (typeof tool !== 'boolean') problems.push('tool must be a boolean')

	let imageExtensions = DEFAULT_EXTENSIONS
	if (config.imageExtensions !== undefined) {
		if (!Array.isArray(config.imageExtensions) || config.imageExtensions.some((entry) => typeof entry !== 'string' || entry.length === 0)) problems.push('imageExtensions must be an array of non-empty strings')
		// A schema may materialize an unset optional array as `[]`; that is "absent".
		else if (config.imageExtensions.length > 0) imageExtensions = config.imageExtensions.map((entry) => entry.replace(/^\./u, '').toLowerCase())
	}

	let hint
	if (config.hint !== undefined) {
		if (typeof config.hint !== 'string') problems.push('hint must be a regular expression source string')
		else {
			try {
				hint = new RegExp(config.hint, 'iu')
			} catch (error) {
				problems.push(`hint is not a valid regular expression: ${String(error)}`)
			}
		}
	}

	let traceFile
	if (config.traceFile !== undefined) {
		if (typeof config.traceFile !== 'string' || config.traceFile.length === 0) problems.push('traceFile must be a non-empty path string')
		else traceFile = config.traceFile
	}

	if (problems.length > 0) return { problems }
	return { enabled, mode, sticky, vision, endpoint, text, dryRun, holdTurns, imageExtensions, hint, instruction, maxTokens, timeoutMs, label, tool, traceFile }
}

/**
 * The audit file used when the profile names none.
 *
 * Silently discarding the audit is how a deployment ends up with no evidence:
 * "images are not recognised" arrives with nothing to read, and a later fix looks
 * like it repaired itself. So the default is a real file under the harness home
 * rather than a no-op — the same reasoning that makes the settings section keep
 * working without a restart: an operator must be able to see what happened.
 *
 * @returns the default audit path for this deployment.
 */
export function defaultTraceFile() {
	const home = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim().length > 0
		? process.env.DSH_HOME.trim()
		: join(homedir(), '.dsh')
	return join(home, 'logs', 'image-router.log')
}

/**
 * Values that turn the audit off explicitly, for a deployment that wants none.
 *
 * Written as a spelling a person would try, so "I do not want a log file" does
 * not require knowing an internal switch.
 */
const TRACE_OFF = new Set(['off', 'none', 'false', 'no'])

/**
 * Build the audit-line writer.
 *
 * With no configured path the writer targets {@link defaultTraceFile}; the
 * parent directory is created on the first line, and any failure degrades to a
 * silent no-op so an unwritable log can never affect routing.
 *
 * @param traceFile - the configured path, or a falsy value for the default.
 * @returns the audit writer.
 */
function createTrace(traceFile) {
	const configured = typeof traceFile === 'string' && traceFile.trim().length > 0 ? traceFile.trim() : undefined
	if (configured !== undefined && TRACE_OFF.has(configured.toLowerCase())) return () => {}
	const target = configured ?? defaultTraceFile()
	let ready = false
	return (line) => {
		try {
			if (!ready) {
				mkdirSync(dirname(target), { recursive: true })
				ready = true
			}
			appendFileSync(target, `${new Date().toISOString()} ${line}\n`)
		} catch {
			/* An unwritable trace file must never affect routing. */
		}
	}
}

/** Whether one path or file name carries image work. */
export function nameLooksLikeImage(value, extensions) {
	const pattern = new RegExp(`\\.(?:${extensions.map((extension) => extension.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('|')})(?![\\w])`, 'iu')
	return pattern.test(value)
}

/** Whether a content block is a file reference that names an image. */
function fileBlockLooksLikeImage(part, extensions) {
	const mediaType = part.mediaType ?? part.media_type ?? part.mimeType
	if (typeof mediaType === 'string' && mediaType.toLowerCase().startsWith('image/')) return true
	for (const candidate of [part.name, part.fileName, part.filename, part.path, part.displayPath]) if (typeof candidate === 'string' && nameLooksLikeImage(candidate, extensions)) return true
	return false
}

/** Whether a content block is a staged upload receipt rather than an admitted attachment. */
function isReceiptPart(part) {
	return part !== null && typeof part === 'object' && part.type === 'file' && typeof part.receiptId === 'string' && part.receiptId.length > 0
}

/**
 * Replace each staged upload receipt that names an image with the image part the
 * Host would admit for it.
 *
 * DSH 0.2.2 changed the ordinary prompt shape. A composer no longer inlines a
 * pasted image as `{ type: 'image', mediaType, data }`; it uploads the image
 * through the file-upload service and sends `{ type: 'file', receiptId }`, and
 * only `sessionController.prompt()` turns that receipt into
 * `{ type: 'image', attachment }` — which happens *after* this wrapper runs.
 * Reading just `type: 'image'` therefore stopped seeing every pasted image, with
 * no error and no trace line: the digest simply never started.
 *
 * The receipt is resolved here through the same service the Host uses, so both
 * prompt shapes reach the same decision. Everything is optional: a deployment
 * without the file-upload service, a session with no resolvable agent, and a
 * receipt this session never staged all answer `undefined`, leaving the request
 * exactly as it arrived for the Host's own path to judge.
 *
 * @param env - `{ ctx, config, trace }`.
 * @param request - the inbound prompt request.
 * @returns `{ content, consumed, agent, fileUploads }` when at least one receipt
 *   named an image, where `content` is the request content with the image
 *   receipts resolved, or `undefined` when there is nothing to resolve.
 */
async function resolveImageReceipts(env, request) {
	const content = request?.content
	if (!Array.isArray(content)) return undefined
	const receipts = content.filter(isReceiptPart)
	if (receipts.length === 0) return undefined
	const sessionId = request.sessionId
	if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined
	const fileUploads = typeof env.ctx.get === 'function' ? env.ctx.get('fileUploads') : undefined
	if (fileUploads === undefined || typeof fileUploads.resolve !== 'function' || typeof fileUploads.resolveAgent !== 'function') return undefined
	let agent
	try {
		agent = await fileUploads.resolveAgent(sessionId)
	} catch (error) {
		// A cold session has no agent yet and the host resolves it as part of the
		// prompt itself; that one turn is simply left to the ordinary path.
		env.trace(`receipt-resolve-skipped session=${sessionId} ${error?.message ?? String(error)}`)
		return undefined
	}
	const resolved = content.slice()
	const consumed = []
	for (let index = 0; index < resolved.length; index += 1) {
		const part = resolved[index]
		if (!isReceiptPart(part)) continue
		let staged
		try {
			staged = fileUploads.resolve(agent, part.receiptId)
		} catch {
			staged = undefined
		}
		if (staged === null || typeof staged !== 'object' || staged.type !== 'image' || staged.attachment === undefined) continue
		const name = typeof staged.attachment.name === 'string' && staged.attachment.name.length > 0 ? staged.attachment.name : undefined
		resolved[index] = {
			type: 'image',
			attachment: staged.attachment,
			// `admitPromptContent` counts a stored image by the bytes of the upload
			// that stored it, so the receipt's own byte count travels with the part.
			...(typeof staged.encodedBytes === 'number' ? { encodedBytes: staged.encodedBytes } : {}),
			...(name === undefined ? {} : { name })
		}
		consumed.push({ receiptId: part.receiptId, name })
	}
	if (consumed.length === 0) return undefined
	// Without this line a receipt prompt that resolves to no image would be
	// indistinguishable from a prompt that carried no attachment at all.
	env.trace(`receipt-images session=${sessionId} receipts=${consumed.length} of=${receipts.length}`)
	return { content: resolved, consumed, agent, fileUploads }
}

/**
 * Hand one rewritten prompt to the Host, keeping the receipts it consumed
 * retirable.
 *
 * The consumed receipt no longer appears in the content, so the Host's own
 * `bindPrompt` never sees it and the staged upload would stay in memory until the
 * session is disposed. Binding it here with the same prompt identity lets the
 * Host's ordinary retirement path drop it when the message is observed, and
 * restores the previous binding when the prompt is refused.
 *
 * @param scan - result of `resolveImageReceipts`, when one applied.
 * @param request - the prompt request as it arrived.
 * @param receiver - `this` of the wrapped `prompt`.
 * @param original - the wrapped `prompt`.
 * @param nextArgs - arguments to forward.
 * @returns the Host's admission result.
 */
async function forwardWithReceipts(scan, request, receiver, original, nextArgs) {
	if (scan === undefined || scan.consumed.length === 0) return original.apply(receiver, nextArgs)
	const { fileUploads, agent, consumed } = scan
	const requestId = typeof request?.requestId === 'string' && request.requestId.length > 0 ? request.requestId : undefined
	if (requestId === undefined || typeof fileUploads.bindPrompt !== 'function') return original.apply(receiver, nextArgs)
	let binding
	try {
		binding = fileUploads.bindPrompt(agent, consumed.map((entry) => entry.receiptId), requestId)
	} catch {
		// An unknown or already-retired receipt must never keep the prompt out.
		return original.apply(receiver, nextArgs)
	}
	try {
		const result = await original.apply(receiver, nextArgs)
		binding?.commit?.()
		return result
	} catch (error) {
		binding?.[Symbol.dispose]?.()
		throw error
	}
}

/**
 * Whether this prompt asks for image work. Switch mode trusts two signals: an
 * image content block (a pasted or attached image), and an image reference the
 * model would have to resolve — an image file block, or image file name/path
 * text (`see shot.png`, `@design/mock.PNG`, `data:image/png;base64,...`).
 *
 * @param content - Prompt content blocks.
 * @param extensions - Accepted image extensions, without the dot.
 * @param hint - Optional extra regular expression.
 * @returns whether the turn needs a vision-capable route.
 */
export function promptWantsVision(content, extensions, hint) {
	if (!Array.isArray(content)) return false
	for (const part of content) {
		if (part === null || typeof part !== 'object') continue
		if (part.type === 'image') return true
		if (part.type === 'file' && fileBlockLooksLikeImage(part, extensions)) return true
		const text = typeof part.text === 'string' ? part.text : undefined
		if (text === undefined) continue
		if (/data:image\//iu.test(text)) return true
		if (nameLooksLikeImage(text, extensions)) return true
		if (hint !== undefined && hint.test(text)) return true
	}
	return false
}

/** Whether two selections already name the same provider/model pair. */
export function sameModel(left, right) {
	if (left === undefined || left === null || right === undefined || right === null) return false
	return left.provider === right.provider && left.model === right.model
}

/**
 * Decide what this prompt does to the session's model selection (switch mode).
 *
 * @param input - Prompt content, current selection, the route this plugin lent
 *   (when one is outstanding), and resolved configuration.
 * @returns `lend` to install the vision route and remember `input.current`,
 *   `release` to restore `route`, `forget` to drop a lent route the user has
 *   since changed by hand, or `undefined` to leave the selection alone.
 */
export function decideRoute(input) {
	// Nothing to lend without a vision route: a `lend` here would hand `install` an
	// undefined route and fail on its first property read.
	if (input.vision === undefined || input.vision === null) return undefined
	if (promptWantsVision(input.content, input.extensions, input.hint)) {
		if (sameModel(input.current, input.vision)) return undefined
		return { action: 'lend', route: input.vision, reason: 'image' }
	}
	if (input.sticky === true) return undefined
	if (input.lent !== undefined) {
		if (!sameModel(input.current, input.vision)) return { action: 'forget', reason: 'changed-by-hand' }
		return { action: 'release', route: input.lent, reason: 'restore' }
	}
	if (input.text !== undefined && sameModel(input.current, input.vision)) return { action: 'release', route: input.text, reason: 'text' }
	return undefined
}

/** Image content blocks in one prompt, in order. */
function imageParts(content) {
	return Array.isArray(content) ? content.filter((part) => part !== null && typeof part === 'object' && part.type === 'image') : []
}

/** One digest call may never be asked for more than this, whatever the image count. */
const DIGEST_TOKEN_CEILING = 32768
/** How many paid-for analyses one instance keeps. */
const ANALYSIS_CACHE_LIMIT = 200
/**
 * The per-image marker a multi-image answer is split on.
 *
 * Anchored to a whole line and tolerant of spacing, because a model that follows
 * the instruction loosely writes `---图1---` or `--- 图 1 ---` and both mean the
 * same thing. A marker that appears twice, out of order, or not at all is treated
 * as "no segments" rather than guessed at: a wrong split would attach one image's
 * contents to another image's position, which is worse than the merged block this
 * fallback already produced.
 */
const SEGMENT_MARKER = /^[-—\s]*图\s*(\d+)\s*[-—\s]*$/u

/** Stable 32-bit FNV-1a, so an instruction never becomes a cache key verbatim. */
function hashText(text) {
	let hash = 0x811c9dc5
	for (let index = 0; index < text.length; index += 1) {
		hash ^= text.charCodeAt(index)
		hash = Math.imul(hash, 0x01000193) >>> 0
	}
	return hash.toString(16).padStart(8, '0')
}

/**
 * Identity of one image's answer.
 *
 * The attachment is content-addressed, so the id IS the image. The route and the
 * instruction are part of the identity because both change the answer: switching
 * vision models or rewriting the instruction must not be served a stale reading.
 * The token budget is deliberately absent — a truncated answer is never cached, so
 * the budget cannot leak into a later hit.
 *
 * @param config - the configuration in force.
 * @param ref - admitted image reference.
 * @returns cache key.
 */
function analysisKeyOf(config, ref, route = config.vision) {
	const label = route === undefined ? 'none' : `${route.provider}/${route.model}/${route.reasoningEffort ?? ''}`
	return `${label}\u0000${hashText(config.instruction)}\u0000${String(ref?.attachmentId ?? '')}`
}

/** Read one cached analysis, refreshing its position so the LRU evicts the coldest. */
function recallAnalysis(env, key) {
	const cache = env.analysisCache
	if (cache === undefined) return undefined
	const cached = cache.get(key)
	if (cached === undefined) return undefined
	cache.delete(key)
	cache.set(key, cached)
	return cached
}

/** Remember one analysis, evicting the coldest entry past the limit. */
function rememberAnalysis(env, key, analysis) {
	const cache = env.analysisCache
	if (cache === undefined) return
	cache.delete(key)
	cache.set(key, analysis)
	while (cache.size > ANALYSIS_CACHE_LIMIT) {
		const oldest = cache.keys().next()
		if (oldest.done === true) break
		cache.delete(oldest.value)
	}
}

/**
 * The instruction for one call, with a per-image output contract when needed.
 *
 * A single image keeps the configured instruction unchanged — same prompt, same
 * answer as before this contract existed. From two images on, the merged answer
 * loses the correspondence between an image and the text that was written next to
 * it, so the answer is asked to carry one labelled segment per image.
 *
 * @param instruction - the configured instruction.
 * @param count - how many images this call carries.
 * @returns the instruction to send.
 */
function instructionFor(instruction, count) {
	if (count < 2) return instruction
	return `${instruction}\n\n本次附了 ${count} 张图片：请按输入顺序逐图输出，每张以独占一行的「--- 图k ---」开头（k 从 1 开始，与图片顺序一致），不要把几张图的内容合并到同一段。`
}

/**
 * Split one multi-image answer into per-image segments.
 *
 * @param text - the model's answer.
 * @param count - how many images were sent.
 * @returns one body per image in order, or `undefined` when the answer does not
 *   carry exactly `count` markers numbered 1..count.
 */
function splitSegments(text, count) {
	const lines = text.split(/\r?\n/u)
	const marks = []
	for (const [index, line] of lines.entries()) {
		const match = SEGMENT_MARKER.exec(line.trim())
		if (match === null) continue
		marks.push({ number: Number(match[1]), line: index })
	}
	if (marks.length !== count) return undefined
	for (const [index, mark] of marks.entries()) {
		if (mark.number !== index + 1) return undefined
	}
	const segments = []
	for (const [index, mark] of marks.entries()) {
		const end = index + 1 < marks.length ? marks[index + 1].line : lines.length
		const body = lines.slice(mark.line + 1, end).join('\n').trim()
		if (body.length === 0) return undefined
		segments.push(body)
	}
	return segments
}

/**
 * Ask the vision route about the images of one prompt, out of band.
 *
 * The call is a hand-built one-shot: a plugin-sourced user message carrying the
 * instruction and the admitted image references, streamed through `ctx.llm` so
 * the endpoint, credentials, retry policy, and attachment resolution are the
 * deployment's own. Nothing is appended to the session log; the answer only
 * becomes text inside the prompt it was made for.
 *
 * @param env - `{ ctx, config, trace }`.
 * @param refs - admitted image references, in prompt order.
 * @param sessionId - session the call is attributed to, when known.
 * @param signal - caller cancellation.
 * @returns the analysis text, or `undefined` when the call could not be trusted.
 */
async function analyzeImages(env, refs, sessionId, signal) {
	// The route in force is either the one someone configured or — on a first
	// install, where demanding a second, separate choice is unreasonable — one the
	// deployment already serves. Only when neither exists is there nothing to do.
	const vision = typeof env.resolveVision === 'function' ? await env.resolveVision() : env.config.vision
	// No vision route yet is a configuration state, not a failure, but it is a
	// state the user can fix: report it as a visible diagnostic instead of
	// silently passing the image to a model that cannot read it.
	if (vision === undefined) {
		env.trace(`digest-skipped no-vision-configured images=${refs.length} — no configured route declares image input, and the plugin card names none`)
		return { failure: { kind: 'no-vision-configured' } }
	}
	const llm = typeof env.ctx.get === 'function' ? env.ctx.get('llm') : undefined
	if (llm === undefined || typeof llm.stream !== 'function') {
		// Audited rather than silent: this is the one failure path with no provider
		// attempt behind it, so without a line here the audit file looks like the
		// model simply answered nothing and the caller has nothing to go on.
		env.trace(`digest-no-llm images=${refs.length} — the llm service is not resolvable in this deployment (its entry must be mounted for image analysis)`)
		return { failure: { kind: 'no-llm' } }
	}
	// One image, one answer: the same screenshot pasted into a second session is a
	// free hit, and `describe_image` on a file already digested costs nothing. A
	// miss (any member missing) still costs exactly one call for the whole batch.
	const keys = refs.map((ref) => analysisKeyOf(env.config, ref, vision))
	const cached = keys.map((key) => recallAnalysis(env, key))
	if (refs.length > 0 && cached.every((entry) => typeof entry === 'string')) {
		env.trace(`digest-cache hit=${refs.length}/${refs.length} images=${refs.length} — served from earlier analyses`)
		const segments = refs.length > 1 ? cached : undefined
		return { text: segments === undefined ? cached[0] : segments.join('\n\n'), segments, route: vision }
	}
	const timeout = AbortSignal.timeout(env.config.timeoutMs)
	const combined = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
	const instruction = instructionFor(env.config.instruction, refs.length)
	// A fixed budget truncates as soon as the second image arrives: the default 900
	// was sized for one screen. Scaling keeps the per-image share constant instead of
	// silently cutting the answer off mid-list.
	const budget = Math.min(env.config.maxTokens * Math.max(refs.length, 1), DIGEST_TOKEN_CEILING)
	const content = [{ type: 'text', text: instruction }]
	for (const ref of refs) content.push({ type: 'image', attachment: ref })
	const messages = [{
		id: randomUUID(),
		role: 'user',
		source: { kind: 'plugin', plugin: 'image-router' },
		content
	}]
	const options = {
		provider: vision.provider,
		model: vision.model,
		...(vision.reasoningEffort === undefined ? {} : { reasoningEffort: vision.reasoningEffort }),
		messages,
		maxTokens: budget,
		...(typeof sessionId === 'string' && sessionId.length > 0 ? { sessionId } : {}),
		signal: combined
	}

	/**
	 * One attempt, reported as data rather than as a decision.
	 *
	 * The `finish` chunk carries `reason` as an OBJECT — `mapStopReason` answers
	 * `{ kind: 'stop' | 'max-tokens' | 'tool-calls' | 'error' | … }`, with the failure
	 * under `reason.failure`. Comparing it to a string therefore missed every failure
	 * the adapter reported, including its own "completed response with no content",
	 * and turned a diagnosable error into a silent empty answer.
	 */
	const attempt = async (maxTokens) => {
		const text = { value: '' }
		let failure
		let failureCode
		let finishReason
		let sawReasoning = false
		const shapes = []
		try {
			for await (const chunk of llm.stream({ ...options, maxTokens })) {
				if (chunk === null || typeof chunk !== 'object') continue
				const type = typeof chunk.type === 'string' ? chunk.type : '(no type)'
				if (shapes.length < 12 && !shapes.includes(type)) shapes.push(type)
				if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
					text.value += chunk.text
				} else if (chunk.type === 'reasoning-delta') {
					sawReasoning = true
				} else if (chunk.type === 'block-end' && chunk.block?.type === 'text') {
					// The adapter emits the completed block as well as any deltas
					// (`text_end` → `block-end` with `block: { type: 'text', text }`), and a
					// provider that does not stream deltas delivers the whole answer ONLY
					// this way: reading just `text-delta` produced an empty analysis with a
					// `stop` finish and no error anywhere.
					if (typeof chunk.block.text === 'string' && chunk.block.text.length > text.value.length) text.value = chunk.block.text
				} else if (chunk.type === 'finish') {
					const reason = chunk.reason ?? chunk.finishReason
					if (reason !== null && typeof reason === 'object') {
						finishReason = typeof reason.kind === 'string' ? reason.kind : 'unknown'
						failureCode = typeof reason.failure?.code === 'string' ? reason.failure.code : undefined
						if (reason.kind === 'error') failure = reason.failure?.message ?? failureCode ?? 'error'
						else if (reason.kind === 'aborted') failure = 'aborted'
					} else if (typeof reason === 'string') {
						finishReason = reason
						if (reason === 'error' || reason === 'aborted') failure = reason
					}
				} else if (chunk.error !== undefined && failure === undefined) {
					failure = chunk.error?.message ?? String(chunk.error)
				}
			}
		} catch (error) {
			failure = error?.message ?? String(error)
		}
		return {
			text: text.value,
			failure,
			failureCode,
			finishReason,
			sawReasoning,
			observed: `chunks=${shapes.length === 0 ? 'none' : shapes.join('+')}${finishReason === undefined ? '' : ` finish=${finishReason}`}`
		}
	}

	/**
	 * Turn one complete answer into the value the callers consume, and cache it.
	 *
	 * `cacheable` is false for an answer the route stopped on a length budget: the
	 * text is still worth showing, but caching it would serve that truncation to
	 * every later prompt carrying the same image.
	 */
	const settle = (text, cacheable) => {
		const trimmed = text.trim()
		if (!cacheable) return { text: trimmed, segments: undefined, route: vision }
		if (refs.length === 1) {
			rememberAnalysis(env, keys[0], trimmed)
			return { text: trimmed, segments: undefined, route: vision }
		}
		const segments = splitSegments(trimmed, refs.length)
		if (segments === undefined) {
			// Without markers there is no way to say which sentence belongs to which
			// image, so nothing is cached: a merged answer is an answer about the batch.
			env.trace(`digest-unsegmented images=${refs.length} — no per-image markers in the answer, kept as one block`)
			return { text: trimmed, segments: undefined, route: vision }
		}
		for (const [index, segment] of segments.entries()) rememberAnalysis(env, keys[index], segment)
		return { text: segments.join('\n\n'), segments, route: vision }
	}

	const first = await attempt(budget)
	const firstText = first.text.trim()
	// A failure is never answered with partial text. A truncated analysis is worse than
	// no analysis: nothing downstream knows it stops mid-sentence, whereas leaving the
	// image in place lets the prompt's own path judge it and report the real reason.
	// `max-tokens` is that truncation, reported as a finish reason rather than an error,
	// so it is the one case where a non-empty answer must not be trusted yet.
	const firstComplete = first.failure === undefined && firstText.length > 0 && first.finishReason !== 'max-tokens'
	if (firstComplete) return settle(firstText, true)

	/**
	 * On this protocol the token budget is shared with the model's own reasoning
	 * ("reasoning and the answer share `max_tokens` here, so an uncapped reasoning
	 * phase can consume the whole response and leave no answer" — pi-ai's own note).
	 * A budget that suits a plain model can therefore be spent entirely on thinking and
	 * the answer never starts. One retry with room for both beats failing on a setting
	 * the user has no way to reason about.
	 */
	const retryBudget = Math.min(Math.max(budget * 4, 4096), DIGEST_TOKEN_CEILING)
	const budgetShared = first.failureCode === 'EMPTY_RESPONSE'
		|| (first.failure === undefined && first.sawReasoning)
		|| first.finishReason === 'max-tokens'
	if (retryBudget > budget && budgetShared) {
		// An empty answer that stopped on `max-tokens` means the reasoning spent the
		// budget before the answer began; an answer with text that stopped there means
		// the answer itself ran out of room. Both want the same retry, different audit.
		const why = first.finishReason === 'max-tokens' && firstText.length > 0 ? 'answer-hit-length-budget' : 'reasoning-consumed-budget'
		env.trace(`digest-retry reason=${why} budget=${budget}->${retryBudget} images=${refs.length} ${first.observed}`)
		const second = await attempt(retryBudget)
		const retried = second.text.trim()
		if (second.failure === undefined && retried.length > 0) {
			const truncated = second.finishReason === 'max-tokens'
			env.trace(`digest-retry-ok budget=${retryBudget} chars=${retried.length}${truncated ? ' truncated=yes' : ''}`)
			if (!truncated) return settle(retried, true)
			return settle(retried, false)
		}
		env.trace(`digest-empty images=${refs.length} budget=${retryBudget} ${second.observed} — no text even with room for the reasoning${second.failure === undefined ? '' : ` (${second.failure})`}`)
		return { failure: { kind: 'digest-empty', reason: second.failure, observed: second.observed, route: vision } }
	}

	if (first.failure !== undefined) {
		env.trace(`digest-failed reason=${first.failure}${first.failureCode === undefined ? '' : ` code=${first.failureCode}`} images=${refs.length} ${first.observed}`)
		return { failure: { kind: 'digest-failed', reason: first.failure, code: first.failureCode, observed: first.observed, route: vision } }
	}
	if (firstText.length > 0) {
		// Truncated and no room left to retry: the text is shown, the audit says why.
		env.trace(`digest-truncated images=${refs.length} budget=${budget} chars=${firstText.length} ${first.observed} — the answer hit the length budget`)
		return settle(firstText, false)
	}
	// An empty answer is the one failure a user cannot diagnose from the outside: the
	// route resolved, the credential resolved, and nothing came back. The chunk shapes
	// and the finish reason say whether the adapter produced a different shape than
	// expected, stopped on a length budget, or answered nothing at all.
	env.trace(`digest-empty images=${refs.length} budget=${budget} ${first.observed} — the route produced no text`)
	return { failure: { kind: 'digest-empty', observed: first.observed, route: vision } }
}

/**
 * One routing failure, as text the user actually sees.
 *
 * The digest path used to pass the image through on every failure, on the theory
 * that the prompt's own path would name the real reason. For a text-only session
 * model that reason is a bare refusal that never mentions this plugin — so a
 * failed route read as "images do not work" with no way to fix it. Replacing the
 * image with this block guarantees the failure and its fix are readable.
 *
 * Never carries file names or secrets, matching the success header's rule.
 *
 * @param failure - the failure `analyzeImages` returned.
 * @param imageCount - how many images the prompt carried.
 * @returns the visible diagnostic text.
 */
function digestFailureText(failure, imageCount) {
	const route = failure?.route === undefined ? undefined : `${failure.route.provider}/${failure.route.model}`
	const routeLabel = route === undefined ? '' : ` · ${route}`
	const count = imageCount > 1 ? ` · ${imageCount} 张` : ''
	if (failure?.kind === 'no-vision-configured') {
		return `[图片路由失败 · 未配置视觉路由]\n当前没有可用的视觉路由，${imageCount} 张图片未进入分析。请打开 插件 → dsh-image-router 的配置页，选择一个支持图片的模型（或直接填写 provider / model）后保存，下一轮即生效。`
	}
	if (failure?.kind === 'no-llm') {
		return `[图片路由失败 · llm 服务不可用]\n当前部署没有可用的 llm 服务，无法调用视觉路由分析图片。`
	}
	if (failure?.kind === 'digest-failed') {
		const code = failure.code === undefined ? '' : `（${failure.code}）`
		const reason = typeof failure.reason === 'string' && failure.reason.length > 0 ? failure.reason : '未知错误'
		return `[图片路由失败${routeLabel}${count}]\n视觉路由调用报错${code}：${reason}\n请检查该路由的模型名、API Key 与配额，或换一条路由后重试；完整原因见审计日志。`
	}
	// digest-empty
	const hint = '视觉路由没有返回任何文字（可能被 maxTokens 预算耗尽，或适配器返回了空响应）。'
	return `[图片路由失败${routeLabel}${count}]\n${hint}\n可在配置页调大 maxTokens / timeoutMs 后重试。`
}

/**
 * Replace the images of one prompt with a text analysis of them.
 *
 * @param env - `{ ctx, config, trace }`.
 * @param request - the inbound prompt request.
 * @param signal - caller cancellation.
 * @returns a rewritten request, or `undefined` to leave the request untouched.
 */
async function rewritePrompt(env, request, signal) {
	if (request === null || typeof request !== 'object') return undefined
	const images = imageParts(request.content)
	if (images.length === 0) return undefined
	const attachments = typeof env.ctx.get === 'function' ? env.ctx.get('attachments') : undefined
	if (attachments === undefined || typeof attachments.admitPromptContent !== 'function') {
		env.trace('digest-skipped no attachment service')
		return undefined
	}
	let refs
	try {
		const admitted = await attachments.admitPromptContent(images)
		refs = admitted.map((part) => part?.attachment).filter((ref) => ref !== undefined)
	} catch (error) {
		env.trace(`digest-admit-failed ${error?.message ?? String(error)}`)
		return undefined
	}
	if (refs.length !== images.length) {
		env.trace(`digest-skipped admitted=${refs.length} images=${images.length}`)
		return undefined
	}
	const analysis = await analyzeImages(env, refs, request.sessionId, signal)
	const sessionId = request.sessionId
	if (analysis === undefined) {
		// Keep the images: the prompt's own path then decides, and any refusal names
		// the real reason instead of hiding it behind this plugin.
		return undefined
	}
	if (analysis.failure !== undefined) {
		// A routing failure is a state the user can fix, so it must be readable:
		// replacing the images with the diagnostic guarantees the model answers
		// about the reason instead of the session model refusing the images with a
		// message that never mentions this plugin.
		const text = digestFailureText(analysis.failure, images.length)
		const failedRoute = analysis.failure.route
		env.trace(`digest-failure-shown session=${typeof sessionId === 'string' ? sessionId : '?'} kind=${analysis.failure.kind}${failedRoute === undefined ? '' : ` vision=${failedRoute.provider}/${failedRoute.model}`} images=${images.length} chars=${text.length}`)
		const content = []
		let placed = false
		for (const part of request.content) {
			if (part !== null && typeof part === 'object' && part.type === 'image') {
				if (!placed) {
					content.push({ type: 'text', text })
					placed = true
				}
				continue
			}
			content.push(part)
		}
		if (!placed) content.push({ type: 'text', text })
		return { ...request, content }
	}
	// The route that actually served this image, which is not always a configured
	// one: on a first install it is the route the deployment already served.
	const served = analysis.route
	const names = images.map((part) => (typeof part.name === 'string' && part.name.length > 0 ? part.name : undefined)).filter((name) => name !== undefined)
	// Deliberately no file names in the visible text: a name like `shot.png` reads
	// as a path, and a model that tries to open it costs a round trip and gets a
	// confusing refusal on a route without image input.
	const route = env.config.label && served !== undefined ? `${served.provider}/${served.model}` : undefined
	const total = images.length
	const headerFor = (segment) => {
		if (route === undefined) return '[图片分析]'
		if (segment === undefined) return `[图片分析 · ${route}${total > 1 ? ` · ${total} 张` : ''}]`
		return `[图片分析 · ${route} · 图${segment}/${total}]`
	}
	// Each image's analysis goes back where that image was, when the answer is
	// segmentable. A prompt that interleaves prose with images ("this is the home
	// page" / image / "this is settings" / image) then keeps that pairing instead of
	// collapsing every answer into one block at the first image's position.
	const content = []
	let seen = 0
	for (const part of request.content) {
		if (part !== null && typeof part === 'object' && part.type === 'image') {
			seen += 1
			if (analysis.segments !== undefined && seen <= analysis.segments.length) {
				content.push({ type: 'text', text: `${headerFor(seen)}\n${analysis.segments[seen - 1]}` })
			} else if (seen === 1) {
				content.push({ type: 'text', text: `${headerFor(undefined)}\n${analysis.text}` })
			}
			continue
		}
		content.push(part)
	}
	// The route is recorded on the decision line, not just the mount line: which
	// route actually served an image is the question a user asks when a card's saved
	// configuration looks ignored, and a mount-time value cannot answer it.
	env.trace(`digest session=${typeof sessionId === 'string' ? sessionId : '?'} vision=${served === undefined ? '(none)' : `${served.provider}/${served.model}`}${served?.evidence === undefined ? '' : ` via=${served.evidence}`} images=${images.length}${analysis.segments === undefined ? '' : ' segments=yes'} chars=${analysis.text.length}${names.length === 0 ? '' : ` names=${names.join(',')}`}`)
	return { ...request, content }
}

/**
 * Whether one model's metadata says it accepts images.
 *
 * An explicit declaration wins in both directions: a route that declares its
 * modalities answers the question, and one that describes a text-only model
 * keeps it out even when its id looks like a vision model. Only silence falls
 * back to the id, because a catalog route may simply not disclose the field.
 *
 * @param model - model metadata from `llm.listModels()`.
 * @returns whether this model should be offered as a vision route.
 */
export function modelAcceptsImages(model) {
	const modalities = model?.inputModalities
	if (Array.isArray(modalities) && modalities.length > 0) return modalities.includes('image')
	return IMAGE_MODEL_HINTS.test(String(model?.id ?? ''))
}

/**
 * The capability oracle behind the plugin card's model picker.
 *
 * The card runs in the browser, where the only model-shaped call available is
 * `remote.llm.discoverModels(settingsNs, request)`. Registering a discovery
 * handler for this plugin's own namespace is what makes that call answer with
 * the thing the card actually needs — the image-capable models of a route —
 * instead of every model the route serves. It also keeps the filtering where
 * the capability data lives: only the Host can read `inputModalities`.
 *
 * Read-only and failure-tolerant: an unknown or unreachable route answers with
 * an empty list, and the probe refuses to hang on one bad route.
 *
 * @param provider - route to inspect.
 * @param llmCtx - a context carrying the `llm` service.
 * @param trace - audit writer.
 * @param signal - caller cancellation.
 * @returns the image-capable models of that route.
 */
export async function discoverVisionModels(provider, llmCtx, trace = () => {}, signal) {
	const id = typeof provider === 'string' && provider.trim().length > 0 ? provider.trim() : undefined
	if (id === undefined) return []
	// A route that is not registered (or a deployment without the llm service)
	// has nothing to advertise; that is an answer, not a failure.
	const llm = llmCtx !== undefined && typeof llmCtx.get === 'function' ? llmCtx.get('llm') : undefined
	if (llm === undefined || typeof llm.listModels !== 'function') {
		trace(`discover-no-llm provider=${id}`)
		return []
	}
	let models
	try {
		models = await llm.listModels(id)
	} catch (error) {
		trace(`discover-failed provider=${id} ${String(error)}`)
		return []
	}
	const visible = []
	for (const model of models ?? []) {
		if (model === null || typeof model !== 'object' || typeof model.id !== 'string' || model.id.length === 0) continue
		if (!modelAcceptsImages(model)) continue
		visible.push({
			id: model.id,
			...(typeof model.name === 'string' && model.name.length > 0 ? { name: model.name } : {})
		})
		if (visible.length >= 50) break
		if (signal?.aborted === true) break
	}
	trace(`discover provider=${id} models=${models?.length ?? 0} imageCapable=${visible.length}`)
	return visible
}

/** Model-facing tool name for the on-demand analysis of one image file. */
const TOOL_NAME = 'describe_image'
/** Model-facing tool description: when to reach for it instead of `read_image`. */
const TOOL_DESCRIPTION = [
	'Analyse an image file with the deployment\'s vision model and return the analysis as text: the text visible in the image, then a description of what it shows.',
	'Use it for an image the current model cannot accept directly, or when only the image\'s content in words is needed — it works on any model because the image never enters this conversation.',
	'Accepts PNG/JPEG/WebP/GIF, including extension-less files whose bytes are one of those formats.',
	'Independent files may be described concurrently.'
].join(' ')

/** Sniff the supported image formats from their magic bytes. */
export function imageMediaTypeFromBytes(bytes) {
	if (!(bytes instanceof Uint8Array) || bytes.length < 12) return undefined
	if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png'
	if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
	if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return 'image/gif'
	if (bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp'
	return undefined
}

/**
 * The route to use when neither the card nor the profile names one.
 *
 * Requiring a second, separate choice is unreasonable on a first install: the
 * deployment already has a model and a key, and the plugin still refuses to
 * analyse anything until someone picks a route it could have found itself. So
 * when no explicit route is configured the plugin asks the LLM registry which
 * routes declare image input, and uses one of them.
 *
 * Preference, strongest evidence first:
 *
 *  1. a route that declares `image` in `inputModalities` — the adapter's own
 *     answer, which is what actually decides whether the request is accepted;
 *  2. failing that, a model whose id names a known vision family. That is weaker,
 *     so it is only consulted when no route discloses its modalities at all.
 *
 * Within each pass, the provider the configured `text` route already uses is
 * tried first: one gateway then serves both, which is the shape a deployment
 * with a single key actually has.
 *
 * Read-only and failure-tolerant: any error is one audit line and "no route".
 *
 * @param ctx - context carrying the `llm` service.
 * @param config - the configuration in force, for the `text` route hint.
 * @param trace - audit writer.
 * @returns `{ provider, model, evidence }`, or `undefined`.
 */
export async function discoverVisionRoute(ctx, config, trace = () => {}) {
	const llm = ctx !== undefined && typeof ctx.get === 'function' ? ctx.get('llm') : undefined
	if (llm === undefined || typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') {
		trace('vision-discover-skipped no-llm')
		return undefined
	}
	let providers
	try {
		providers = llm.listProviders()
	} catch (error) {
		trace(`vision-discover-failed ${String(error)}`)
		return undefined
	}
	const routes = []
	for (const provider of providers ?? []) {
		const id = provider !== null && typeof provider === 'object' && typeof provider.id === 'string' ? provider.id : undefined
		if (id !== undefined && id.length > 0) routes.push(id)
	}
	if (routes.length === 0) return undefined
	// The provider the text route already uses goes first, so the auto-picked
	// vision route shares its credential and its base URL.
	const preferred = typeof config?.text?.provider === 'string' ? config.text.provider : undefined
	const ordered = preferred !== undefined && routes.includes(preferred) ? [preferred, ...routes.filter((id) => id !== preferred)] : routes

	/** One pass over every route's models, keeping the first acceptable one. */
	const scan = async (accept) => {
		for (const provider of ordered) {
			let models
			try {
				models = await llm.listModels(provider)
			} catch (error) {
				trace(`vision-discover-failed provider=${provider} ${String(error)}`)
				continue
			}
			for (const model of models ?? []) {
				if (model === null || typeof model !== 'object' || typeof model.id !== 'string' || model.id.length === 0) continue
				if (!accept(model)) continue
				return { provider, model: model.id }
			}
		}
		return undefined
	}
	const declared = await scan((model) => Array.isArray(model.inputModalities) && model.inputModalities.length > 0 && model.inputModalities.includes('image'))
	if (declared !== undefined) return { ...declared, evidence: 'declared' }
	const hinted = await scan((model) => !Array.isArray(model.inputModalities) && IMAGE_MODEL_HINTS.test(String(model.id)))
	if (hinted !== undefined) return { ...hinted, evidence: 'name' }
	trace(`vision-discover-none providers=${ordered.join(',')} — no route declares image input`)
	return undefined
}

/**
 * How long one discovery result is trusted, so a prompt carrying images does not
 * re-walk every provider each time, while a route added later is picked up.
 */
const VISION_DISCOVERY_TTL_MS = 15_000
const VISION_DISCOVERY_RETRY_MS = 5_000

/**
 * Register `describe_image`: read one image through the deployment filesystem,
 * persist it, and answer with the vision route's text analysis.
 *
 * The image is analysed out of band, so this works on a session whose model
 * declares no image input at all — which is exactly the gap `read_image` leaves
 * (`read_image` gates on the calling route's modalities).
 *
 * @param ctx - Cordis plugin context carrying `tools`, `fs`, and `attachments`.
 * @param config - resolved configuration.
 * @param trace - audit writer.
 */
function registerDescribeTool(env) {
	/**
	 * Injected rather than read: a plugin's `apply` runs while the tree is still
	 * settling, so `ctx.get('tools')` is legitimately empty at this point — the
	 * same reason the session controller is injected below.
	 */
	env.ctx.inject(['tools'], (runtimeCtx) => {
		try {
			const tools = typeof runtimeCtx.get === 'function' ? runtimeCtx.get('tools') : runtimeCtx.tools
			if (tools === undefined || typeof tools.register !== 'function') {
				env.trace('tool-skipped no tools service')
				return
			}
			registerDescribeDefinition(runtimeCtx, tools, env)
		} catch (error) {
			runtimeCtx.logger?.warn?.(`image-router: ${TOOL_NAME} was not registered: ${String(error)}`)
			env.trace(`tool-failed ${String(error)}`)
		}
	})
}

/** Build and register the tool definition on a context whose tools service is live. */
function registerDescribeDefinition(ctx, tools, env) {
	const definition = {
		name: TOOL_NAME,
		description: TOOL_DESCRIPTION,
		parameters: {
			type: 'object',
			additionalProperties: false,
			properties: {
				file_path: {
					type: 'string',
					description: 'Path to the image file, resolved by the filesystem backend.'
				},
				question: {
					type: 'string',
					description: 'What to ask about this image; omit for the default transcript-and-describe analysis.'
				}
			},
			required: ['file_path']
		},
		output: {
			schema: { type: 'string' },
			render: (_args, value) => [{ type: 'text', text: value }]
		},
		async execute(args, exec) {
			const requested = typeof args?.file_path === 'string' ? args.file_path.trim() : ''
			if (requested.length === 0) throw new Error('file_path must be a non-empty string')
			const fs = typeof ctx.get === 'function' ? ctx.get('fs') : ctx.fs
			const attachments = typeof ctx.get === 'function' ? ctx.get('attachments') : ctx.attachments
			if (fs === undefined || typeof fs.resolve !== 'function') throw new Error(`${TOOL_NAME}: no filesystem service is mounted`)
			if (attachments === undefined || typeof attachments.saveImage !== 'function') throw new Error(`${TOOL_NAME}: no attachment service is mounted`)

			const cwd = exec?.agent?.session?.header?.cwd
			const target = await fs.resolve(requested, {
				...(typeof cwd === 'string' && cwd.length > 0 ? { cwd } : {}),
				signal: exec?.signal
			})
			const info = await fs.stat(target, exec?.signal)
			if (info === undefined) throw new Error(`cannot describe "${target.displayPath}": not found`)
			if (info.type !== 'file') throw new Error(`cannot describe "${target.displayPath}": not a regular file`)

			const limits = attachments.imageLimits ?? {}
			const byteCap = Math.min(limits.maxImageBytes ?? 20971520, limits.maxMessageImageBytes ?? 209715200)
			const data = await fs.readBytes(target, exec?.signal, byteCap)
			const mediaType = imageMediaTypeFromBytes(data)
			if (mediaType === undefined) throw new Error(`cannot describe "${target.displayPath}": the file content is not a supported PNG/JPEG/WebP/GIF image`)
			if (Array.isArray(limits.mediaTypes) && !limits.mediaTypes.includes(mediaType)) throw new Error(`cannot describe "${target.displayPath}": ${mediaType} images are not accepted by this deployment`)

			const name = basename(target.displayPath) || 'image'
			const reference = await attachments.saveImage({ data, mediaType, name })
			const question = typeof args?.question === 'string' ? args.question.trim() : ''
			const config = env.config
			const vision = typeof env.resolveVision === 'function' ? await env.resolveVision() : config.vision
			if (vision === undefined) throw new Error(`${TOOL_NAME}: no image-capable route is available — configure one in "Settings → Models", or name a vision model in the plugin card`)
			const instruction = question.length === 0 ? config.instruction : `${config.instruction}\n\n针对这次请求的额外要求：${question}`
			const sessionId = exec?.agent?.session?.header?.id
			const analysis = await analyzeImages({ ctx, config: { ...config, instruction }, trace: env.trace, analysisCache: env.analysisCache, resolveVision: async () => vision }, [reference], typeof sessionId === 'string' ? sessionId : undefined, exec?.signal)
			if (analysis === undefined) throw new Error(`${TOOL_NAME}: the vision model produced no analysis (see the plugin audit file for the reason)`)
			if (analysis.failure !== undefined) throw new Error(`${TOOL_NAME}: ${digestFailureText(analysis.failure, 1)}`)
			env.trace(`tool session=${typeof sessionId === 'string' ? sessionId : '?'} path=${target.displayPath} mediaType=${mediaType} bytes=${data.length} vision=${vision.provider}/${vision.model} chars=${analysis.text.length}${question.length === 0 ? '' : ' question=yes'}`)
			return analysis.text
		}
	}
	ctx.effect(() => tools.register(definition), 'image-router: describe_image tool')
	const visionNow = env.config.vision
	env.trace(`tool-registered name=${TOOL_NAME} vision=${visionNow === undefined ? 'auto' : `${visionNow.provider}/${visionNow.model}`}`)
}

/** Wrap `prompt` so image prompts are digested by the vision route (no model switching). */
function digestWrapper(env, original) {
	return async function digestingPrompt(...args) {
		const request = args[0]
		try {
			// A pasted image arrives as a staged upload receipt on 0.2.2 and later
			// (`{ type: 'file', receiptId }`); resolving it here is what keeps this
			// wrapping shape-independent.
			const scan = await resolveImageReceipts(env, request)
			const content = scan === undefined ? request?.content : scan.content
			const images = imageParts(content)
			if (images.length > 0) {
				if (env.config.dryRun) env.trace(`digest-dryRun session=${request?.sessionId ?? '?'} images=${images.length}${scan === undefined ? '' : ' via=receipt'}`)
				else {
					const rewritten = await rewritePrompt(env, { ...request, content }, args[1])
					if (rewritten !== undefined) return await forwardWithReceipts(scan, request, this, original, [rewritten, ...args.slice(1)])
				}
			}
		} catch (error) {
			env.ctx.logger?.warn?.(`image-router: digest skipped: ${String(error)}`)
			const frame = typeof error?.stack === 'string' ? error.stack.split('\n')[1]?.trim() : undefined
			env.trace(`session=${request?.sessionId ?? '?'} error=${error?.message ?? String(error)}${frame === undefined ? '' : ` at=${frame}`}`)
		}
		return original.apply(this, args)
	}
}

/**
 * Wrap `prompt` so image turns are lent the vision route and restored afterwards.
 *
 * @returns the wrapper, or `undefined` when the selection API is unavailable (the
 *   caller decides how to proceed; see `mount`).
 */
function switchWrapper(env, controller, original) {
	const ctx = env.ctx
	const trace = env.trace
	const selection = selectionApi(controller)
	if (selection === undefined) return undefined

	/**
	 * Route lent to each session, so the previous selection can be restored, and
	 * the image-free turns still held on it. Keyed by session id rather than by the
	 * agent object, so a controller that hands back a fresh agent wrapper per call
	 * still resumes the same state; entries live only while a route is lent.
	 */
	const lent = new Map()
	const held = new Map()
	/** Resolved route cache: each route is validated against the adapter registry once. */
	const resolvedRoutes = new Map()
	/** Targets that already failed validation, so each failure logs once. */
	const failedRoutes = new Set()

	const resolveRoute = async (route) => {
		const key = `${route.provider}\u0000${route.model}\u0000${route.reasoningEffort ?? ''}`
		const cached = resolvedRoutes.get(key)
		if (cached !== undefined) return cached
		const llm = typeof ctx.get === 'function' ? ctx.get('llm') : undefined
		let selected = route
		if (llm !== undefined && typeof llm.resolveCallConfig === 'function') {
			const callConfig = await llm.resolveCallConfig({
				provider: route.provider,
				model: route.model,
				...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort })
			})
			selected = {
				provider: callConfig.provider,
				model: callConfig.model,
				...(callConfig.reasoningEffort === undefined ? {} : { reasoningEffort: callConfig.reasoningEffort })
			}
		}
		resolvedRoutes.set(key, selected)
		return selected
	}

	/** Install one route for the session's next request, or give up with one warning. */
	const install = async (agent, sessionId, route, reason, current) => {
		const config = env.config
		const key = `${route.provider}\u0000${route.model}\u0000${route.reasoningEffort ?? ''}`
		if (failedRoutes.has(key)) return false
		let selected
		try {
			selected = await resolveRoute(route)
		} catch (error) {
			failedRoutes.add(key)
			ctx.logger?.warn?.(`image-router: cannot route ${reason} turn to ${route.provider}/${route.model}: ${String(error)}`)
			trace(`session=${sessionId} ${reason}-failed target=${route.provider}/${route.model} error=${String(error)}`)
			return false
		}
		if (sameModel(current, selected)) return false
		if (config.dryRun) {
			ctx.logger?.info?.(`image-router: [dryRun] ${reason} turn would use ${selected.provider}/${selected.model}`)
			trace(`session=${sessionId} ${reason}-dryRun from=${current.provider}/${current.model} to=${selected.provider}/${selected.model}`)
			return false
		}
		selection.selectForNextRequest(agent, selected)
		ctx.logger?.info?.(`image-router: ${reason} turn → ${selected.provider}/${selected.model}`)
		trace(`session=${sessionId} ${reason} from=${current.provider}/${current.model} to=${selected.provider}/${selected.model}`)
		return true
	}

	const routeForPrompt = async (request) => {
		if (request === null || typeof request !== 'object') return
		const sessionId = request.sessionId
		if (typeof sessionId !== 'string' || sessionId.length === 0) return
		// One snapshot per prompt: the configuration in force when the turn arrives.
		const config = env.config
		const resolvedAgent = await resolveAgent(selection, sessionId)
		if (resolvedAgent.error !== undefined) {
			// The prompt being routed is what creates this session's first agent, so a
			// cold session has none yet: leave this one turn unrouted.
			trace(`session=${sessionId} resolve-skipped ${String(resolvedAgent.error)}`)
			return
		}
		const agent = resolvedAgent.agent
		const current = selection.selectionFor(agent).current
		// The 0.2.2 prompt shape names an uploaded image only by its receipt, so the
		// detection reads the resolved content while the forwarded request keeps the
		// receipts the Host resolves itself.
		const scan = await resolveImageReceipts(env, request)
		const content = scan === undefined ? request.content : scan.content
		const wantsVision = promptWantsVision(content, config.imageExtensions, config.hint)
		if (!wantsVision) {
			// A turn that needs no vision first burns one held turn.
			const remaining = held.get(sessionId)
			if (remaining !== undefined && remaining > 0) {
				held.set(sessionId, remaining - 1)
				trace(`session=${sessionId} hold remaining=${remaining - 1}`)
				return
			}
		}
		const decision = decideRoute({
			content,
			current,
			lent: lent.get(sessionId),
			vision: config.vision,
			text: config.text,
			sticky: config.sticky,
			extensions: config.imageExtensions,
			hint: config.hint
		})
		if (decision === undefined) return
		if (decision.action === 'forget') {
			lent.delete(sessionId)
			held.delete(sessionId)
			ctx.logger?.info?.('image-router: the model was changed by hand — releasing the lent route')
			trace(`session=${sessionId} forget current=${current.provider}/${current.model}`)
			return
		}
		if (decision.action === 'release') {
			lent.delete(sessionId)
			held.delete(sessionId)
			await install(agent, sessionId, decision.route, decision.reason, current)
			return
		}
		const installed = await install(agent, sessionId, decision.route, decision.reason, current)
		if (!installed) return
		lent.set(sessionId, { ...current })
		if (config.holdTurns > 0) held.set(sessionId, config.holdTurns)
	}

	/**
	 * The wrapper forwards every argument positionally and preserves `this`, so
	 * the gateway's own invocation keeps working unchanged. Routing failures are
	 * swallowed on purpose: the prompt must still be admitted.
	 */
	return async function routingPrompt(...args) {
		try {
			await routeForPrompt(args[0])
		} catch (error) {
			ctx.logger?.warn?.(`image-router: routing skipped: ${String(error)}`)
			const frame = typeof error?.stack === 'string' ? error.stack.split('\n')[1]?.trim() : undefined
			trace(`session=${args[0]?.sessionId ?? '?'} error=${error?.message ?? String(error)}${frame === undefined ? '' : ` at=${frame}`}`)
		}
		return original.apply(this, args)
	}
}

/**
 * Resolve the session model-selection API (switch mode only).
 *
 * `ctx.sessionController` is the Typert Remote facade. Two traps live here: its
 * `resolveAgent` is the Remote-facing variant, which does not hand back the live
 * agent the selection primitives need, and the primitives themselves live on its
 * internal `agents` member — a different object from the root-level `agents`
 * service, which is the Agent registry and carries none of them. The internal
 * member is therefore preferred whenever it carries the whole trio; a facade
 * that re-exports the primitives stays supported.
 *
 * @param controller - the injected session controller service.
 * @returns `{ source, selectionFor, selectForNextRequest }`, or `undefined`.
 */
function selectionApi(controller) {
	const inner = controller.agents
	if (inner !== null && typeof inner === 'object' && typeof inner.selectionFor === 'function' && typeof inner.selectForNextRequest === 'function' && typeof inner.resolveAgent === 'function') {
		return {
			source: inner,
			selectionFor: inner.selectionFor.bind(inner),
			selectForNextRequest: inner.selectForNextRequest.bind(inner)
		}
	}
	if (typeof controller.selectionFor === 'function' && typeof controller.selectForNextRequest === 'function' && typeof controller.resolveAgent === 'function') {
		return {
			source: controller,
			selectionFor: controller.selectionFor.bind(controller),
			selectForNextRequest: controller.selectForNextRequest.bind(controller)
		}
	}
	return undefined
}

/**
 * Resolve the live agent for one session.
 *
 * `resolveAgent` answers `{ agent }` or `{ error }` — never a bare agent, and the
 * Remote-facing variant may answer neither. A session without a live agent yet
 * (the first prompt after a restart) answers `{ error }`, because the very prompt
 * being routed is what creates it; that turn is left unrouted instead of failing.
 *
 * @param api - the resolved selection API.
 * @param sessionId - session whose agent is needed.
 * @returns `{ agent }` or `{ error }`.
 */
async function resolveAgent(api, sessionId) {
	const found = await api.source.resolveAgent(sessionId)
	if (found === undefined || found === null) return { error: 'resolveAgent returned nothing' }
	if (found.error !== undefined) return { error: found.error }
	const agent = found.agent ?? found
	if (agent === null || typeof agent !== 'object' || agent.session === undefined) return { error: 'resolveAgent returned no live agent' }
	return { agent }
}

/**
 * Mount the router.
 *
 * Never throws: a service the plugin does not recognize or a configuration it
 * cannot use disables routing with a warning instead of failing the profile.
 *
 * @param ctx - Cordis plugin context; the session controller is injected optionally.
 * @param rawConfig - Patch configuration.
 */
/**
 * Compose the loader configuration with the settings-section override layer.
 *
 * A schema may materialize an unset optional object as `{}` and an unset optional
 * array as `[]`; those are "unset", not "set to empty", so they never enter the
 * layer. Returns `undefined` when there is nothing to override.
 *
 * @param raw - the configuration the loader composed for this entry.
 * @param overrides - the live settings section, when one is mounted.
 * @returns the merged configuration, or `undefined` for "no overrides".
 */
function mergeOverrides(raw, overrides) {
	if (overrides === undefined || overrides === null) return undefined
	const layer = {}
	for (const [key, value] of Object.entries(overrides)) {
		if (value === undefined || value === null) continue
		if (typeof value === 'string' && value.length === 0) continue
		if (Array.isArray(value) && value.length === 0) continue
		if (typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 0) continue
		layer[key] = value
	}
	if (Object.keys(layer).length === 0) return undefined
	// `vision` merges field by field rather than wholesale, and an empty value never
	// overwrites one that carries information. The section is composed from a
	// schema-shaped base, so it can name only some of the vision fields the composed
	// configuration already has — or none at all.
	//
	// The precedence between the two tiers follows which one the user actually spoke
	// through, because the section is the user's own layer and `raw` is the entry's
	// configured default:
	//
	//  - the section names an Endpoint → that Endpoint is the configuration; a route
	//    beside it is the entry's default and must not survive (this is exactly how a
	//    saved endpoint was ignored live: `visionKeys=provider,model,endpoint ->
	//    qwen-token-plan-cn/…` while the section's own file held only `endpoint`);
	//  - the section names a route → that route is the configuration, even if the
	//    default carried an Endpoint;
	//  - the section names neither → the default decides, Endpoint included.
	const composed = { ...raw, ...layer }
	const baseVision = raw !== null && typeof raw === 'object' && raw.vision !== null && typeof raw.vision === 'object' && !Array.isArray(raw.vision) ? raw.vision : undefined
	const layerVision = layer.vision
	if (baseVision !== undefined && layerVision !== null && typeof layerVision === 'object' && !Array.isArray(layerVision)) {
		const layerRoute = (typeof layerVision.provider === 'string' && layerVision.provider.length > 0) || (typeof layerVision.model === 'string' && layerVision.model.length > 0)
		// Presence is not enough: a schema materializes an unset optional object as
		// `{}` (or with blank strings), and treating that as "the user chose an
		// endpoint" dropped the provider/model the base carries — after which the
		// layer held nothing, `vision` resolved to `{}`, and images silently passed
		// through unanalysed. Judge by whether the endpoint says anything at all.
		const layerEndpoint = layerVision.endpoint !== null && typeof layerVision.endpoint === 'object' && !Array.isArray(layerVision.endpoint)
		const layerEndpointFilled = layerEndpoint && Object.values(layerVision.endpoint).some((value) => {
			if (typeof value === 'string') return value.trim().length > 0
			return value !== undefined && value !== null
		})
		// Start from the default only when the section does not decide the tier itself.
		const mergedVision = layerEndpointFilled || layerRoute ? {} : { ...baseVision }
		if (layerRoute && mergedVision.endpoint === undefined && baseVision.endpoint !== undefined) {
			// The user chose a route, so the default's endpoint must not also be present.
			delete mergedVision.endpoint
		}
		for (const [key, value] of Object.entries(layerVision)) {
			if (value === undefined || value === null) continue
			if (typeof value === 'string' && value.length === 0) continue
			if (typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 0) continue
			mergedVision[key] = value
		}
		composed.vision = mergedVision
	}
	return composed
}

/**
 * The plugin's live view of its own configuration.
 *
 * `config` is a getter rather than a snapshot, so every decision reads the
 * configuration in force at that moment: a change saved on the plugin
 * configuration page reaches the next prompt, the next side call and the next
 * tool call without a restart. An override that does not validate is ignored in
 * favour of the last good configuration — a mistyped GUI edit must not be able to
 * break a router that was working.
 *
 * @param ctx - the plugin context (rebound to the injected scope before mount).
 * @param raw - the loader-composed configuration.
 * @param resolved - that configuration, already normalized.
 * @param trace - audit writer.
 * @returns the environment the wrappers and the tool share.
 */
export function createEnv(ctx, raw, resolved, trace) {
	let overrides
	/**
	 * The last override layer that validated, consulted only while the *current*
	 * layer is invalid. It is deliberately not a cache of "the configuration in
	 * force": with such a cache, clearing the section (which the settings disposer
	 * does) kept serving the override it had last accepted instead of falling back
	 * to the composed configuration.
	 */
	let lastValidOverride
	let configTraced = false
	/** Last inferred vision route, and when it was inferred. */
	let visionCache
	/** When the last inference run happened, hit or miss, so a miss is not re-probed per prompt. */
	let lastVisionProbe
	let visionTraced = false
	let active = ctx
	return {
		trace,
		/**
		 * Analyses already paid for, keyed by content address + route + instruction.
		 *
		 * Scoped to this plugin instance rather than to the module: an attachment id is
		 * stable across sessions and across restarts, so a module-level map would also
		 * survive a settings change that altered the answer, and would leak one
		 * deployment's images into the next instance created in the same process.
		 * Per-instance is exactly "while this router is running": a second paste of the
		 * same screenshot in another session is free, a restart re-reads once.
		 */
		analysisCache: new Map(),
		/** Replace the settings override layer; `undefined` restores the composed config. */
		setOverrides(values) {
			overrides = values
		},
		/** Rebind the context the wrappers use, once the session scope is injected. */
		bindCtx(next) {
			active = next
		},
		get ctx() {
			return active
		},
		/**
		 * The configuration in force *now*.
		 *
		 * Re-resolved on every read rather than served from a cache, because the
		 * settings layer arrives asynchronously and the interesting reads happen on
		 * both sides of it: a mount that captured the loader's configuration before
		 * the user's section was installed kept routing to the composed route for the
		 * whole process (observed live as `mounted … vision=<composed route>` while the
		 * saved section named an endpoint route).
		 *
		 * With no section, the composed configuration is in force. With a section that
		 * validates, that section wins. With a section that does not validate, the last
		 * one that did is used, so a mistyped save cannot break a working router.
		 */
		get config() {
			if (overrides === undefined || overrides === null) return resolved
			const merged = mergeOverrides(raw, overrides)
			if (merged === undefined) return resolved
			const next = normalizeConfig(merged)
			if (next.problems !== undefined) {
				trace(`settings-invalid ${next.problems.join('; ')}`)
				return lastValidOverride ?? resolved
			}
			if (!configTraced) {
				configTraced = true
				const vision = merged.vision !== null && typeof merged.vision === 'object' ? merged.vision : undefined
				trace(`config-resolved overrides=${Object.keys(overrides).join(',')} visionKeys=${vision === undefined ? 'none' : Object.keys(vision).join(',')} endpointKeys=${vision?.endpoint !== null && typeof vision?.endpoint === 'object' ? Object.keys(vision.endpoint).join(',') : 'none'} -> ${next.vision === undefined ? '(not configured)' : `${next.vision.provider}/${next.vision.model}`}`)
			}
			lastValidOverride = next
			return next
		},
		/** Whether a settings section is installed right now. */
		get hasOverrides() {
			return overrides !== undefined && overrides !== null
		},
		/**
		 * The raw settings section in force, key and all.
		 *
		 * The resolved configuration deliberately drops the endpoint credential, so
		 * the one consumer that must write it to the credential store reads it here
		 * rather than from a value every other reader also sees.
		 */
		get overrides() {
			return overrides
		},
		/**
		 * The vision route to use *now*, configured or inferred.
		 *
		 * A configured route always wins and is returned as-is, so nothing about the
		 * documented behaviour changes for a deployment that picked one. Only when
		 * nothing is configured does the plugin look for a route the deployment
		 * already serves (see {@link discoverVisionRoute}) — a first install then
		 * works on its own instead of demanding a second, separate model choice.
		 *
		 * The answer is cached for a short while so a prompt carrying several images
		 * walks the provider list once, and a negative answer is retried after a
		 * shorter delay so a route added later is picked up without a restart.
		 *
		 * @returns the route to analyse with, or `undefined` when there is none.
		 */
		async resolveVision() {
			const configured = this.config.vision
			if (configured !== undefined) return configured
			const now = Date.now()
			if (visionCache !== undefined && now - visionCache.at < VISION_DISCOVERY_TTL_MS) return visionCache.route
			if (visionCache === undefined && lastVisionProbe !== undefined && now - lastVisionProbe < VISION_DISCOVERY_RETRY_MS) return undefined
			lastVisionProbe = now
			const found = await discoverVisionRoute(active, this.config, trace)
			if (found === undefined) {
				visionCache = undefined
				trace('vision-discover-miss — no configured route declares image input; images are passed through')
				return undefined
			}
			visionCache = { at: now, route: found }
			if (!visionTraced) {
				visionTraced = true
				trace(`vision-discover provider=${found.provider} model=${found.model} evidence=${found.evidence} — inferred because no route is configured`)
			}
			return found
		}
	}
}

/**
 * The configuration produced by composing the entry's own configuration with a
 * settings section.
 *
 * This is the single definition of that composition, used by `createEnv`'s live
 * getter and by anything that has to reason about what a section will resolve to.
 * Two implementations of "how a section layers over the configuration" is how a
 * base ends up stating something the composition then contradicts.
 *
 * `vision` is merged field by field and an empty value never overwrites one that
 * carries information, because the section is schema-shaped: it can name only some
 * of the vision fields the configuration already has, or none at all.
 *
 * @param raw - the entry's own configuration.
 * @param section - the settings section in force, when one is mounted.
 * @returns the composed configuration, or `undefined` when there is no section.
 */
export function composeConfig(raw, section) {
	if (section === undefined || section === null) return undefined
	const merged = mergeOverrides(raw, section)
	return merged === undefined ? undefined : normalizeConfig(merged)
}

/**
 * The composition base of the settings section: the values the card shows and the
 * host layers under the user's own section.
 * * Two properties are load-bearing, and both came out of auditing a live
 * configuration that looked ignored:
 *
 *  - **The Endpoint tier's `apiKey` is never carried.** The section is handed back
 *    by `describe()` as the resolved value, and a configuration surface seeds its
 *    editor from that; leaving the key in round-tripped it into
 *    `$DSH_HOME/settings.yaml` as plain text.
 *  - **No `vision.provider`/`vision.model` are carried.** The host composes the
 *    section DEEPLY from this base and the user's own section, so a base naming a
 *    route survives into the section beside the user's `endpoint` and reads as an
 *    explicit route — and an explicit route outranks an Endpoint, so the endpoint
 *    was ignored entirely. This is not conditional on knowing about the endpoint:
 *    the base is computed at registration time, before the user's section is read,
 *    so the configuration in hand there is the loader's and cannot know an Endpoint
 *    is about to arrive. A conditional guard therefore never fired in the live
 *    deployment (`visionKeys=provider,model,endpoint -> qwen-token-plan-cn/…`
 *    while the section's own file held only `endpoint`).
 *
 * Omitting the route costs nothing the card needs: the card displays a route by
 * looking one up, and the route in force still reaches it as the value the Host
 * resolves from `base → user section`. A configuration with no Endpoint anywhere
 * keeps the loader's route in force regardless, because that route lives in the
 * entry's own configuration, which this base layers over rather than replaces.
 *
 * @param resolved - a configuration to derive the base from.
 * @returns a schema-shaped subset, with no credential and no route.
 */
export function configBase(resolved) {
	const endpoint = resolved.endpoint === undefined
		? undefined
		: (() => {
			const { apiKey, ...rest } = resolved.endpoint
			void apiKey
			return rest
		})()
	// Only fields that cannot shadow a route: the endpoint itself (so the card can
	// edit it) and `reasoningEffort` (which the route does not contain). `vision`
	// itself may be absent — an unconfigured plugin still has a card to fill in.
	const visionRoute = resolved.vision
	const vision = {
		...(visionRoute === undefined || visionRoute.reasoningEffort === undefined ? {} : { reasoningEffort: visionRoute.reasoningEffort }),
		...(endpoint === undefined ? {} : { endpoint })
	}
	return {
		enabled: resolved.enabled,
		mode: resolved.mode,
		sticky: resolved.sticky,
		vision,
		...(resolved.text === undefined ? {} : { text: resolved.text }),
		instruction: resolved.instruction,
		maxTokens: resolved.maxTokens,
		timeoutMs: resolved.timeoutMs,
		label: resolved.label,
		tool: resolved.tool,
		dryRun: resolved.dryRun,
		holdTurns: resolved.holdTurns,
		imageExtensions: resolved.imageExtensions,
		...(resolved.hint === undefined ? {} : { hint: resolved.hint }),
		...(resolved.traceFile === undefined ? {} : { traceFile: resolved.traceFile })
	}
}

export function apply(ctx, rawConfig) {
	// The one place the loader's configuration is unwrapped: everything below reads
	// `raw` (or a resolution of it), so no other reader has to know about live cells.
	const raw = plainConfig(rawConfig === null || rawConfig === undefined ? {} : rawConfig)
	const resolved = normalizeConfig(raw)
	const trace = createTrace(resolved.traceFile)
	if (resolved.problems !== undefined) {
		ctx.logger?.warn?.(`image-router: disabled — ${resolved.problems.join('; ')}`)
		trace(`apply-disabled problems=${resolved.problems.join('; ')}`)
		return
	}
	if (!resolved.enabled) {
		ctx.logger?.info?.('image-router: disabled by configuration')
		trace('apply-disabled by-config')
		return
	}
	const visionEntry = resolved.vision === undefined ? '(not configured)' : `${resolved.vision.provider}/${resolved.vision.model}`
	trace(`apply-entered mode=${resolved.mode} vision=${visionEntry} schema=${schemaForm}`)
	if (resolved.vision === undefined) {
		// Mounted on purpose: the settings card and `describe_image` are how the user
		// supplies the route, so disabling here would leave them nothing to click.
		ctx.logger?.info?.('image-router: mounted without a vision route — pick a vision model in the plugin settings card to enable image analysis')
		trace('apply-vision-pending — no vision route configured; the plugin stays mounted so the settings card can supply one')
	}
	const env = createEnv(ctx, raw, resolved, trace)

	/**
	 * Upstream services the endpoint tier writes through, filled by the optional
	 * injection below. Held here rather than in `env` because they are a
	 * deployment fact, not part of the routing configuration.
	 */
	const services = { trace }

	/** Last endpoint configuration pushed upstream, so an unchanged section is a no-op. */
	/**
	 * The signature of the endpoint most recently written upstream, or `''` when none
	 * has been.
	 *
	 * Initialized to `''` and compared with `===`, so leaving it `undefined` made the
	 * first sync of every process look like a *withdrawal* and issue an `unset` for a
	 * route this process never wrote — deleting a route a previous session had pushed
	 * (or one the user had configured for that provider id).
	 */
	let lastEndpointSignature = ''
	/** Serializes syncs: the settings watch and the service injection can both fire. */
	let syncChain = Promise.resolve()

	/**
	 * Ask the llm service whether it now serves the route this card wrote.
	 *
	 * Read-only and best-effort: the model may legitimately be unresolvable for a
	 * moment after the settings write (the adapter re-registers on its own
	 * schedule), and a routing failure here must never look like a plugin
	 * failure. The audit line is the whole point — it turns "is my endpoint
	 * actually live?" into something the user can read.
	 */
	const probeDerivedRoute = async () => {
		try {
			const llm = typeof env.ctx.get === 'function' ? env.ctx.get('llm') : undefined
			if (llm === undefined || typeof llm.resolveModelInfo !== 'function') return
			const visionNow = env.config.vision
			if (visionNow === undefined) return
			const info = await llm.resolveModelInfo(ENDPOINT_PROVIDER, visionNow.model)
			const modalities = Array.isArray(info?.inputModalities) ? info.inputModalities.join('+') : 'unknown'
			trace(`endpoint-route-live provider=${ENDPOINT_PROVIDER} model=${visionNow.model} modalities=${modalities}`)
		} catch (error) {
			trace(`endpoint-route-not-live-yet ${String(error)}`)
		}
	}

	/**
	 * Push the endpoint tier to the upstream services when it differs from what
	 * was pushed last.
	 *
	 * Two properties matter here:
	 *
	 *  - **The key stays write-only, and the shared config is never mutated.**
	 *    `env.config.endpoint` never carries the key at all (the resolver drops it),
	 *    so the plaintext is read here from the section that declared it — live, at
	 *    the moment of a credential write — and never travels through the
	 *    configuration value the rest of the plugin reads.
	 *  - **The key is not part of the signature.** It only decides whether a
	 *    credential write happens, so adding or clearing it must not make the
	 *    derived route look changed.
	 *
	 * @param reason - short label for the audit line.
	 * @returns the outcome string, for the audit line.
	 */
	const declaredApiKey = () => {
		// Read from the layer in force, not from the resolution: the resolution strips
		// it deliberately.
		for (const source of [env.overrides, raw]) {
			const endpoint = source !== null && typeof source === 'object' ? source.vision?.endpoint : undefined
			const key = endpoint !== null && typeof endpoint === 'object' ? endpoint.apiKey : undefined
			if (typeof key === 'string' && key.length > 0) return key
		}
		return undefined
	}
	/**
	 * Withdraw the plaintext credential from the configuration it was typed into.
	 *
	 * The card hands the key over by writing it as a configuration field, and the
	 * endpoint tier moves it into the credential store. On 0.1.x the persisted
	 * section never carried it (observed: an imported section held `baseURL`,
	 * `model`, `images` and no key). On 0.2.x an entry's configuration IS the
	 * settings store — the profile patch — so a key left in place would sit on disk
	 * in clear text, which is the one thing this plugin promises not to do. The
	 * credential is already stored by the time this runs, and the route keeps
	 * referring to it by `apiKeyEnv`.
	 */
	const scrubApiKey = async () => {
		const settings = services.settings
		if (settings === undefined || typeof settings.mutate !== 'function') return
		try {
			await settings.mutate(SETTINGS_NAMESPACE, [{ op: 'unset', path: API_KEY_PATH }])
			trace('endpoint-key-scrubbed layer=config')
		} catch (error) {
			trace(`endpoint-key-scrub-failed ${String(error)}`)
		}
	}
	/**
	 * Whether a failure is the HMR re-entrancy refusal rather than a real one.
	 *
	 * `apply` runs inside the host's hot-reload transaction, and `settings.mutate`
	 * opens a transaction of its own: writing the derived route from this entry's
	 * activation therefore fails with "HMR transactions cannot be nested", the
	 * derived provider is never written, and the audit makes it look like a routing
	 * error. Observed live (2026-11-22) as `endpoint-route-failed … nested`.
	 *
	 * @param error - whatever the settings write threw.
	 * @returns whether the write has to be retried outside the transaction.
	 */
	const isNestedTransaction = (error) => /transactions? cannot be nested/iu.test(error?.message ?? String(error))

	const syncEndpointTier = (reason) => {
		syncChain = syncChain.then(async () => {
			try {
				const configured = env.config.endpoint
				if (configured === undefined) {
					// A derived route can be left behind by an earlier endpoint tier or by
					// a switch back to a plain `vision` route. `lastEndpointSignature`
					// starts as `''`, which used to mean "nothing was ever written here" —
					// so a stale route survived every restart and kept answering with the
					// key it was created with. The stored profile is the arbiter, not this
					// process's memory.
					let stale
					try {
						stale = typeof services.readProfile === 'function' ? services.readProfile() : undefined
					} catch {
						stale = undefined
					}
					if (lastEndpointSignature === '' && stale === undefined) return 'endpoint-unchanged'
					const outcome = await syncEndpoint(services, undefined)
					lastEndpointSignature = ''
					trace(`endpoint-result reason=${reason} ${outcome}`)
					return outcome
				}
				const signature = JSON.stringify(configured)
				if (signature === lastEndpointSignature) return 'endpoint-unchanged'
				const apiKey = declaredApiKey()
				const outcome = await syncEndpoint(services, { ...configured, ...(apiKey === undefined ? {} : { apiKey }) })
				// Remember the signature only when the upstream write really happened.
				// A sync that ran before the settings service was available must stay
				// eligible, or the endpoint would be configured in the card and never
				// reach pi-ai for the lifetime of the process.
				lastEndpointSignature = outcome.startsWith('endpoint-route-ok') ? signature : undefined
				trace(`endpoint-result reason=${reason} ${outcome} keyProvided=${apiKey === undefined ? 'no' : 'yes'}`)
				// The key reached the credential store above, so the configuration no
				// longer needs it — and on 0.2.x the configuration is the settings file.
				if (apiKey !== undefined && outcome.startsWith('endpoint-route-ok')) await scrubApiKey()
				// One resolving probe, so the audit answers the question a user actually
				// has next: did the upstream adapter accept the route this card wrote?
				// It writes nothing and is skipped when the route is not live yet.
				if (outcome.startsWith('endpoint-route-ok')) await probeDerivedRoute()
				return outcome
			} catch (error) {
				trace(`endpoint-sync-failed reason=${reason} ${String(error)}`)
				return `endpoint-sync-failed ${String(error)}`
			}
		})
		return syncChain
	}

	/**
	 * Schedule one endpoint sync so it runs OUTSIDE the caller's HMR transaction.
	 *
	 * The activation path itself is inside that transaction, so a settings write
	 * issued synchronously from `apply` is refused with "HMR transactions cannot be
	 * nested". Deferring is the fix, but one turn of the event loop is not enough:
	 * an observed hot reload refused four retries spanning 360 ms and only
	 * succeeded after a restart, because the host's transaction stays open for the
	 * whole reload. The backoff therefore climbs into seconds and gives up loudly
	 * rather than retrying invisibly.
	 *
	 * @param reason - short label for the audit line.
	 * @param attempt - retry counter.
	 */
	const scheduleEndpointSync = (reason, attempt = 0) => {
		const BACKOFF_MS = [0, 250, 700, 1500, 3000, 6000]
		const delay = BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)]
		const timer = setTimeout(() => {
			void syncEndpointTier(reason).then((outcome) => {
				if (!isNestedTransaction(outcome)) return
				if (attempt + 1 < BACKOFF_MS.length) scheduleEndpointSync(reason, attempt + 1)
				else trace(`endpoint-sync-abandoned reason=${reason} attempts=${BACKOFF_MS.length} — the host kept refusing nested transactions; the write is retried on the next apply`)
			})
		}, delay)
		// A pending host shutdown must not be held open by this timer.
		timer.unref?.()
	}

	/**
	 * The on-demand tool is registered on its own, before (and independently of)
	 * the session controller: it needs only `tools` + `fs` + `attachments`, so it
	 * also works in a profile whose entry points never prompt through the Web
	 * session controller (headless, sdk, acp).
	 */
	if (resolved.tool) registerDescribeTool(env)

	/** The editable namespace; a saved change reaches the next decision, not the next boot. */
	installSettings(env, Config, configBase(resolved), () => {
		scheduleEndpointSync('settings-changed')
	})

	/**
	 * Optional injection: the endpoint tier writes through the settings and
	 * credentials services, so it must wait for all three. Injecting `llm` alone
	 * is a real trap — this factory runs at entry-activation time, before the
	 * settings namespace is registered, so `get('settings')` answers `undefined`
	 * and the endpoint tier silently does nothing in a deployment that has it.
	 *
	 * Nothing is registered with `llm` here: the custom endpoint is written as a
	 * pi-ai route profile, and pi-ai owns the wire protocol, discovery, image
	 * projection and retry for it. A deployment that mounts no settings or no
	 * credentials simply never runs this factory, and the explicit
	 * `vision.provider/model` route keeps working.
	 */
	ctx.inject(['llm', 'settings', 'credentials'], async (tierCtx) => {
		try {
			services.settings = tierCtx.get('settings')
			services.credentials = tierCtx.get('credentials')
			/**
			 * Reads the route profile this card owns, so a save preserves whatever
			 * the Models page added to it (headers, compat, timeouts).
			 *
			 * `settings.get(ns)` is the 0.1.x resolved-value read. 0.2.x dropped it,
			 * so the same value is read from `describe()`, which both generations
			 * answer with one row per namespace — without it, every save from the card
			 * would rewrite the route wholesale and drop whatever the Models page had
			 * added to it (headers, compat, a longer timeout). A read failure is not
			 * fatal, and the write then behaves as it did before the merge.
			 */
			services.readProfile = () => {
				const settings = services.settings
				if (settings === undefined) return undefined
				try {
					const value = typeof settings.get === 'function' ? settings.get('llm-pi-ai') : undefined
					const fromGet = value !== null && typeof value === 'object' && !Array.isArray(value) ? value.providers?.[ENDPOINT_PROVIDER] : undefined
					if (fromGet !== null && typeof fromGet === 'object' && !Array.isArray(fromGet)) return fromGet
					if (typeof settings.describe !== 'function') return undefined
					const rows = settings.describe({ redactSecrets: true })
					const row = Array.isArray(rows) ? rows.find((candidate) => candidate !== null && typeof candidate === 'object' && candidate.ns === 'llm-pi-ai') : undefined
					const described = row?.value
					const profile = described !== null && typeof described === 'object' && !Array.isArray(described) ? described.providers?.[ENDPOINT_PROVIDER] : undefined
					return profile !== null && typeof profile === 'object' && !Array.isArray(profile) ? profile : undefined
				} catch (error) {
					trace(`endpoint-read-profile-failed ${String(error)}`)
					return undefined
				}
			}
			/**
			 * The whole live `providers` map, so the derived route can borrow the
			 * credential reference of a provider that already points at the same
			 * gateway. Storing a second copy of one key is how a rotated key leaves
			 * image analysis answering 401 with a reference nobody recognises.
			 */
			services.readProviders = () => {
				const settings = services.settings
				if (settings === undefined) return undefined
				try {
					const value = typeof settings.get === 'function' ? settings.get('llm-pi-ai') : undefined
					const fromGet = value !== null && typeof value === 'object' && !Array.isArray(value) ? value.providers : undefined
					if (fromGet !== null && typeof fromGet === 'object' && !Array.isArray(fromGet)) return fromGet
					if (typeof settings.describe !== 'function') return undefined
					const rows = settings.describe({ redactSecrets: true })
					const row = Array.isArray(rows) ? rows.find((candidate) => candidate !== null && typeof candidate === 'object' && candidate.ns === 'llm-pi-ai') : undefined
					const described = row?.value
					const providers = described !== null && typeof described === 'object' && !Array.isArray(described) ? described.providers : undefined
					return providers !== null && typeof providers === 'object' && !Array.isArray(providers) ? providers : undefined
				} catch (error) {
					trace(`endpoint-read-providers-failed ${String(error)}`)
					return undefined
				}
			}
			tierCtx.effect(() => () => {
				delete services.settings
				delete services.credentials
				delete services.readProfile
				delete services.readProviders
			}, 'image-router: endpoint services')
			trace(`endpoint-services settings=${services.settings === undefined ? 'no' : 'yes'} credentials=${services.credentials === undefined ? 'no' : 'yes'}`)
			// Deferred, not awaited here: this factory runs inside the host's HMR
			// transaction, where `settings.mutate` is refused with "transactions
			// cannot be nested".
			scheduleEndpointSync('apply')
		} catch (error) {
			trace(`endpoint-services-failed ${String(error)}`)
		}
	})

	/**
	 * The capability oracle the card's model picker calls.
	 *
	 * `remote.llm.discoverModels(settingsNs, request)` is the only model-shaped
	 * call a browser plugin has, and it answers per namespace. Registering this
	 * plugin's own namespace is therefore what lets the card ask "which of this
	 * route's models actually take images?" — a question only the Host can
	 * answer, since `inputModalities` never crosses to the browser.
	 *
	 * Optional injection: a deployment without the llm service simply never
	 * registers, the card's discovery call fails, and it falls back to the
	 * route's whole model list with a caveat.
	 */
	ctx.inject(['llm'], (llmCtx) => {
		try {
			const llm = llmCtx.get('llm')
			if (llm === undefined || typeof llm.registerModelDiscovery !== 'function') {
				trace('vision-oracle-skipped no llm service')
				return
			}
			llmCtx.effect(() => llm.registerModelDiscovery(SETTINGS_NAMESPACE, (request, signal) => {
				const provider = request !== null && typeof request === 'object' ? request.provider : undefined
				return discoverVisionModels(provider, llmCtx, trace, signal)
			}), 'image-router: vision model oracle')
			trace(`vision-oracle-registered ns=${SETTINGS_NAMESPACE}`)
		} catch (error) {
			trace(`vision-oracle-failed ${String(error)}`)
		}
	})

	/**
	 * Optional injection, not a required dependency. `sessionController` ships
	 * with the Web app bundle, so a profile that has no session controller
	 * (headless, sdk, acp) must still activate this entry: a required dependency
	 * would leave the entry pending, and DSH aborts the boot with
	 * "1 entry did not activate". `ctx.inject` lets the entry activate now and
	 * the routing wiring appear whenever the service does.
	 */
	ctx.inject(['sessionController'], (sessionCtx) => {
		trace('inject-fired')
		try {
			env.bindCtx(sessionCtx)
			mount(env)
		} catch (error) {
			sessionCtx.logger?.warn?.(`image-router: disabled — ${String(error)}`)
			trace(`mount-threw ${String(error)}`)
		}
	})
}

/** Wire the router onto a context whose session controller is available. */
function mount(env) {
	const ctx = env.ctx
	const trace = env.trace
	const resolved = env.config
	const controller = ctx.sessionController
	if (controller === null || typeof controller !== 'object' || typeof controller.prompt !== 'function') {
		ctx.logger?.warn?.('image-router: disabled — sessionController.prompt is unavailable in this deployment')
		trace('mount-skipped sessionController.prompt unavailable')
		return
	}
	// The mode is read PER PROMPT, not captured at mount: a mode switched in the
	// card then takes effect on the next image instead of waiting for the host to
	// re-apply the whole entry (on 0.2.x that re-apply can be delayed by the reload
	// transaction). The ROUTE is per-call either way; both wrappers read
	// `env.config` as they run.
	//
	// Switch mode additionally needs a model-selection API. A deployment without
	// one (0.2.x removed it) degrades to digest with one audit line instead of
	// silently disabling every image path — which is what made "switch mode does
	// nothing" look like a broken plugin.
	const original = controller.prompt
	const digest = digestWrapper(env, original)
	let switchPath
	try {
		switchPath = selectionApi(controller) === undefined ? undefined : switchWrapper(env, controller, original)
	} catch (error) {
		switchPath = undefined
		trace(`selection-api-failed ${String(error)}`)
	}
	let degradationTraced = false
	const routed = async function routedPrompt(...args) {
		if (env.config.mode === 'switch' && switchPath !== undefined) return switchPath.apply(this, args)
		if (env.config.mode === 'switch' && switchPath === undefined && !degradationTraced) {
			degradationTraced = true
			trace('mode-degraded switch->digest — no model-selection API on this deployment; image turns are digested instead')
			ctx.logger?.info?.('image-router: switch mode needs a model-selection API this deployment does not expose — image turns fall back to digest (the session model is never changed)')
		}
		return digest.apply(this, args)
	}

	controller.prompt = routed
	ctx.effect(() => () => {
		if (controller.prompt === routed) controller.prompt = original
	}, 'image-router: session prompt router')

	const live = env.config
	const visionLabel = live.vision === undefined ? 'auto' : `${live.vision.provider}/${live.vision.model}`
	trace(`mounted mode=${live.mode} vision=${visionLabel} settings=${env.hasOverrides ? 'yes' : 'no'} maxTokens=${live.maxTokens} timeoutMs=${live.timeoutMs} label=${live.label} dryRun=${live.dryRun} trace=${resolved.traceFile === undefined ? defaultTraceFile() : 'configured'}`)
	if (live.mode === 'switch' && switchPath === undefined) {
		// The per-prompt dispatcher also records this on the first image turn; the
		// mount line says it once at startup so a card showing "switch" explains
		// itself before anyone pastes an image.
		ctx.logger?.info?.('image-router: switch mode needs a model-selection API this deployment does not expose — image turns fall back to digest (the session model is never changed)')
		return
	}
	if (live.mode === 'digest') {
		if (live.vision === undefined) {
			// Not a warning any more: the plugin looks for an image-capable route the
			// deployment already serves, and only reports a miss once that search
			// comes back empty. A first install therefore works without a detour.
			ctx.logger?.info?.('image-router: mounted in digest mode — no route is configured in the card, so the plugin uses an image-capable model this deployment already serves')
			return
		}
		ctx.logger?.info?.(`image-router: mounted in digest mode — images are analysed by ${live.vision.provider}/${live.vision.model} and replaced with text; the session model is never changed`)
		return
	}
	if (live.vision === undefined) {
		ctx.logger?.info?.('image-router: mounted in switch mode — no route configured in the card; image turns use a discovered image-capable route')
		return
	}
	ctx.logger?.info?.(`image-router: mounted in switch mode — image turns → ${live.vision.provider}/${live.vision.model}${live.sticky ? ' (sticky: the lent route is never released)' : `, released after ${live.holdTurns} image-free turn(s)`}${live.dryRun ? ' [dryRun]' : ''}`)
}
