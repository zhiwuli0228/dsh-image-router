/**
 * The custom-endpoint tier of the vision route.
 *
 * The plugin deliberately does **not** implement its own provider wire code.
 * A user who has an OpenAI-compatible endpoint and a key — a gateway, a
 * self-hosted server, a provider newer than the installed catalog — gets one
 * from `@deepseek-ai/dsh-llm-pi-ai`, which already owns that protocol,
 * discovery, image projection, replay and retry. This module is only the
 * translation layer: it turns the three fields a person can actually supply
 * (endpoint, model, key) into the two pieces of upstream state pi-ai reads.
 *
 *  1. **A route profile** in the `llm-pi-ai` settings namespace, written with
 *     `settings.mutate` so only `providers[ROUTE]` is touched. The user's other
 *     routes, and every other namespace, stay byte-identical.
 *  2. **A credential reference** in the harness credential store (`refs:` in
 *     `$DSH_HOME/.credentials.yaml`, the same layer `QWEN_TOKEN_PLAN_CN_API_KEY`
 *     lives in). The profile carries only the reference name, never the key, so
 *     the secret never enters settings, the trace file, or this plugin's own
 *     configuration.
 *
 * Everything here is best-effort and side-effect-scoped: a deployment without
 * the `llm` service, without pi-ai, or with a read-only settings provider gets a
 * trace line and keeps running with the explicit `vision.provider/model` route.
 *
 * @module image-router/endpoint
 */

/**
 * The route key the derived provider is written under. Fixed rather than
 * per-user, because a settings document is already per-user; a random suffix
 * would only leak stale routes that nothing cleans up.
 */
export const ENDPOINT_PROVIDER = 'image-router-vision'

/**
 * The credential reference holding the key typed into the card.
 *
 * Shell-identifier shape on purpose: this is the `refs:` layer of the
 * credential store, and it is what `vision.endpoint.apiKeyEnv` names. It is
 * also what pi-ai's ambient discovery asks for by name, so a key stored here is
 * found by both paths.
 */
export const ENDPOINT_KEY_REF = 'IMAGE_ROUTER_VISION_API_KEY'

/** Wire protocols the endpoint tier accepts, matching pi-ai's supported set. */
export const ENDPOINT_APIS = ['openai-completions', 'openai-responses', 'anthropic-messages']

/** The protocol assumed when the card leaves the field empty. */
export const DEFAULT_ENDPOINT_API = 'openai-completions'

/** Endpoint display name shown by model selectors. */
const DEFAULT_ENDPOINT_NAME = 'Image Router Vision'

/**
 * Whether a value is a non-empty string.
 *
 * @param value - candidate.
 * @returns whether it is usable as typed text.
 */
function filled(value) {
	return typeof value === 'string' && value.trim().length > 0
}

/**
 * Read and validate the `vision.endpoint` object.
 *
 * A schema may materialize an unset optional object as `{}`; that is "absent",
 * not "configured with missing fields", so an object with no filled field
 * returns `undefined` rather than a problem.
 *
 * @param value - the raw `vision.endpoint` value.
 * @param label - problem prefix.
 * @param problems - collector for human-readable validation failures.
 * @returns the normalized endpoint, or `undefined` when unset/invalid.
 */
export function readEndpoint(value, label, problems) {
	if (value === undefined || value === null) return undefined
	if (typeof value !== 'object' || Array.isArray(value)) {
		problems.push(`${label} must be an object with baseURL and model`)
		return undefined
	}
	const { baseURL, model, api, name, apiKeyEnv } = value
	const apiKey = value.apiKey
	const images = value.images
	// "Absent" is judged by keys, not by values: an object the card actually
	// wrote with blank fields is a half-filled endpoint the user must be told
	// about, while `{}` is what a schema materializes for an unset optional.
	const anyKey = [baseURL, model, api, name, apiKeyEnv, apiKey, images].some((entry) => entry !== undefined && entry !== null)
	if (!anyKey) return undefined
	if (images !== undefined && images !== null && typeof images !== 'boolean') problems.push(`${label}.images must be a boolean`)
	if (!filled(baseURL)) problems.push(`${label}.baseURL must be a non-empty URL`)
	if (!filled(model)) problems.push(`${label}.model must be a non-empty model id`)
	if (api !== undefined && !filled(api)) problems.push(`${label}.api must be one of ${ENDPOINT_APIS.join(', ')}`)
	else if (api !== undefined && !ENDPOINT_APIS.includes(api)) problems.push(`${label}.api must be one of ${ENDPOINT_APIS.join(', ')}`)
	if (name !== undefined && name !== null && typeof name !== 'string') problems.push(`${label}.name must be a string`)
	if (apiKeyEnv !== undefined && filled(apiKeyEnv)) {
		if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(apiKeyEnv)) problems.push(`${label}.apiKeyEnv must be a shell-style identifier such as ${ENDPOINT_KEY_REF}`)
	}
	if (problems.length > 0) return undefined
	return {
		baseURL: baseURL.trim(),
		model: model.trim(),
		api: filled(api) ? api : DEFAULT_ENDPOINT_API,
		// Image input is the reason this route exists, so it is declared by default.
		images: images === undefined || images === null ? true : images,
		...(filled(name) ? { name: name.trim() } : {}),
		...(filled(apiKeyEnv) ? { apiKeyEnv: apiKeyEnv.trim() } : {}),
		// The key is presence-only after this point: it is written to the credential
		// store and never echoed back into the settings section.
		...(filled(apiKey) ? { apiKey: apiKey.trim() } : {})
	}
}

/**
 * The route the endpoint tier resolves to, in the same shape as an explicit
 * `vision` route so every consumer stays unaware of which tier produced it.
 *
 * @param endpoint - a normalized endpoint.
 * @returns a `{ provider, model }` selection.
 */
export function routeForEndpoint(endpoint) {
	return { provider: ENDPOINT_PROVIDER, model: endpoint.model }
}

/**
 * Normalize a base URL for comparison: one gateway is one gateway whether or not
 * the caller typed a trailing slash or an upper-case scheme.
 *
 * @param value - candidate URL.
 * @returns the comparison form, or an empty string when unusable.
 */
function comparableUrl(value) {
	return typeof value === 'string' ? value.trim().replace(/\/+$/u, '').toLowerCase() : ''
}

/**
 * The credential reference a derived route authenticates through.
 *
 * A second copy of a secret is a bug waiting to happen: the user rotates the key
 * their provider already uses, image analysis keeps failing on the copy taken
 * earlier, and the 401 says nothing about which of the two keys it tried. So an
 * endpoint that points at a gateway this deployment already has a provider for
 * reuses that provider's reference. Priority:
 *
 *  1. the endpoint's own `apiKeyEnv`, when the card named one;
 *  2. the `apiKeyEnv` of a configured provider on the same base URL — one key
 *     then serves chat and vision, and rotating it fixes both;
 *  3. {@link ENDPOINT_KEY_REF}, the plugin's own reference, which is what a
 *     gateway no other provider knows needs.
 *
 * @param endpoint - a normalized endpoint.
 * @param providers - the live `llm-pi-ai.providers` map, when readable.
 * @returns `{ ref }`, plus `inheritedFrom` when the reference was borrowed.
 */
export function endpointKeyRef(endpoint, providers) {
	if (filled(endpoint?.apiKeyEnv)) return { ref: endpoint.apiKeyEnv.trim() }
	const base = comparableUrl(endpoint?.baseURL)
	if (base.length > 0 && providers !== null && typeof providers === 'object' && !Array.isArray(providers)) {
		for (const [id, profile] of Object.entries(providers)) {
			// The derived route is this plugin's own output; matching it would make
			// the reference point at itself.
			if (id === ENDPOINT_PROVIDER) continue
			if (profile === null || typeof profile !== 'object' || Array.isArray(profile)) continue
			if (!filled(profile.apiKeyEnv)) continue
			if (comparableUrl(profile.baseURL) !== base) continue
			return { ref: profile.apiKeyEnv.trim(), inheritedFrom: id }
		}
	}
	return { ref: ENDPOINT_KEY_REF }
}

/**
 * The `llm-pi-ai` route profile for one endpoint.
 *
 * `api` and `baseURL` are what turn a hand-declared gateway into a route pi-ai
 * can reach; `models` replaces the route's catalog wholesale, which is exactly
 * right for a route pi-ai ships nothing about. `apiKeyEnv` is a *reference*, so
 * no secret is stored here.
 *
 * @param endpoint - a normalized endpoint.
 * @param providers - the live `llm-pi-ai.providers` map, when readable.
 * @returns the profile object written at `providers[ENDPOINT_PROVIDER]`.
 */
export function endpointProfile(endpoint, providers) {
	const keyRef = endpointKeyRef(endpoint, providers).ref
	return {
		displayName: endpoint.name ?? DEFAULT_ENDPOINT_NAME,
		api: endpoint.api,
		baseURL: endpoint.baseURL,
		apiKeyEnv: keyRef,
		// The modality declaration is not optional in practice: pi-ai's
		// `defaultInput` is `["text"]`, so a route that declares nothing is a
		// text-only route, and an image sent to it is projected to a placeholder
		// instead of reaching the endpoint. This is the one field that makes the
		// derived route actually usable for the purpose it exists for.
		models: [{ id: endpoint.model, input: endpoint.images === false ? ['text'] : ['text', 'image'] }]
	}
}

/**
 * The single `set` operation the endpoint tier owns inside `llm-pi-ai`.
 *
 * Path-addressed rather than a whole-section `replace` because another card may
 * own other routes in the same namespace; this touches exactly one key.
 *
 * Even at that path the write **replaces** the profile object rather than
 * merging into it (`applyPathOp`: `{...section, [head]: op.value}`), so whatever
 * the Models page added to this route — `headers`, `compat`, a longer
 * `timeoutMs` — would be dropped by a save from this card. The route this card
 * writes is also a route the user can edit there, so the existing profile is
 * merged under the fields this card owns.
 *
 * @param endpoint - a normalized endpoint.
 * @param readProfile - reads the current `providers[ENDPOINT_PROVIDER]` value.
 * @param readProviders - reads the whole live `providers` map, so the key
 *   reference can reuse an existing provider's (see {@link endpointKeyRef}).
 * @returns one settings path operation.
 */
export function endpointSettingsOp(endpoint, readProfile, readProviders) {
	let providers
	try {
		providers = typeof readProviders === 'function' ? readProviders() : undefined
	} catch {
		providers = undefined
	}
	const mine = endpointProfile(endpoint, providers)
	let existing
	try {
		existing = typeof readProfile === 'function' ? readProfile() : undefined
	} catch {
		existing = undefined
	}
	const value = existing !== null && typeof existing === 'object' && !Array.isArray(existing)
		? { ...existing, ...mine, models: mine.models }
		: mine
	return { op: 'set', path: ['providers', ENDPOINT_PROVIDER], value }
}

/** The operation that withdraws the derived route. */
export function endpointCleanupOp() {
	return { op: 'unset', path: ['providers', ENDPOINT_PROVIDER] }
}

/**
 * Apply the endpoint tier to the upstream services.
 *
 * Never throws: every failure is a trace line, because a configuration problem
 * here must not disable image routing that may still work through the explicit
 * route, and must never fail the host.
 *
 * @param services - `{ settings, readProfile, trace }`; any may be absent.
 * @param endpoint - the normalized endpoint, or `undefined` to withdraw.
 * @returns a short outcome string for the caller's audit line.
 */
export async function syncEndpoint(services, endpoint) {
	const trace = typeof services.trace === 'function' ? services.trace : () => {}
	const settings = services.settings
	const credentials = services.credentials

	if (endpoint === undefined) {
		if (settings === undefined) return 'endpoint-withdraw-skipped no settings service'
		try {
			await settings.mutate('llm-pi-ai', [endpointCleanupOp()])
			return 'endpoint-withdrawn'
		} catch (error) {
			return `endpoint-withdraw-failed ${String(error)}`
		}
	}

	if (settings === undefined) {
		trace('endpoint-skipped no settings service')
		return 'endpoint-skipped no settings service'
	}

	// What the write is about to name, so the audit answers "which key will this
	// route actually read?" without the key itself ever appearing.
	let borrowedFrom
	try {
		const providers = typeof services.readProviders === 'function' ? services.readProviders() : undefined
		borrowedFrom = endpointKeyRef(endpoint, providers).inheritedFrom
	} catch {
		borrowedFrom = undefined
	}

	try {
		await settings.mutate('llm-pi-ai', [endpointSettingsOp(endpoint, services.readProfile, services.readProviders)])
	} catch (error) {
		trace(`endpoint-route-failed ${String(error)}`)
		return `endpoint-route-failed ${String(error)}`
	}

	if (filled(endpoint.apiKey)) {
		// Resolve the reference only AFTER the profile write: the write is what
		// records which provider this endpoint borrows its key from, and resolving
		// earlier would pick a reference the route does not actually use. A key
		// typed into the card therefore lands in the same place chat uses, so
		// rotating it once rotates vision too instead of leaving a stale copy
		// behind that answers 401 and names nothing.
		let ref = filled(endpoint.apiKeyEnv) ? endpoint.apiKeyEnv.trim() : undefined
		if (ref === undefined) {
			try {
				const stored = typeof services.readProfile === 'function' ? services.readProfile() : undefined
				const written = stored !== null && typeof stored === 'object' && !Array.isArray(stored) ? stored.apiKeyEnv : undefined
				if (filled(written)) ref = written.trim()
			} catch {
				ref = undefined
			}
		}
		ref = ref ?? ENDPOINT_KEY_REF
		if (filled(borrowedFrom)) trace(`endpoint-key-ref ref=${ref} borrowed-from=${borrowedFrom} — one secret serves chat and vision`)
		if (credentials === undefined) {
			trace(`endpoint-key-skipped no credentials service ref=${ref}`)
			return 'endpoint-route-ok key-skipped'
		}
		try {
			// A reference another provider owns is already in use: replacing its value
			// is the point (one key), but it must be visible, because it also changes
			// what chat authenticates with.
			let previous
			try {
				previous = typeof credentials.resolve === 'function' ? (await credentials.resolve(ref))?.value : undefined
			} catch {
				previous = undefined
			}
			if (typeof previous === 'string' && previous.length > 0 && previous !== endpoint.apiKey) trace(`endpoint-key-overwritten ref=${ref}`)
			await credentials.set(ref, endpoint.apiKey)
			// The key itself is never traced; only the reference it landed under.
			trace(`endpoint-key-stored ref=${ref}`)
			return 'endpoint-route-ok key-stored'
		} catch (error) {
			trace(`endpoint-key-failed ${String(error)}`)
			return `endpoint-key-failed ${String(error)}`
		}
	}

	return 'endpoint-route-ok'
}
