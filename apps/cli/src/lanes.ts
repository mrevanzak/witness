// `witness run --config ios.yaml --config android.yaml`: one device app checked on iOS and
// Android at the same time. Each platform is a lane, a whole run of its own in
// <runDir>/ios and <runDir>/android, and the live page shows both phones side by side.
import { parseWitnessConfig, type WitnessConfig } from "@witness/domain"
import { Effect, FileSystem, Option, Schema } from "effect"

/** Two configs that cannot run side by side. */
export class LaneError extends Schema.TaggedError<LaneError>()("LaneError", { message: Schema.String }) {}

/** One run of a `witness run`: `name` is its platform when there are two, its config the --config given. */
export type Lane = { readonly name: string | undefined; readonly config: Option.Option<string> }

/** Why two configs cannot run at once, or undefined when they can. Pure. */
export const laneProblem = (a: WitnessConfig, b: WitnessConfig): string | undefined => {
	if (Option.isNone(a.device) || Option.isNone(b.device)) {
		return "two --config run one device app on iOS and Android at once; both configs need a `device`"
	}
	if (a.device.value.platform === b.device.value.platform) {
		return `both configs are for ${a.device.value.platform}; pass one iOS and one Android config`
	}
	// A health URL with $WITNESS_PORT is on each run's own port.
	return a.health === b.health && !a.health.includes("WITNESS_PORT")
		? `both configs wait on ${a.health}, but their dev servers start at the same time; give each its own port (--port $WITNESS_PORT)`
		: undefined
}

/** The runs the --config flags ask for: one, or an iOS and an Android lane. */
export const lanesOf = Effect.fnUntraced(function* (paths: readonly string[]) {
	if (paths.length < 2) {
		return [{ config: Option.fromUndefinedOr(paths[0]), name: undefined }] as readonly Lane[]
	}
	const fs = yield* FileSystem.FileSystem
	const configs = yield* Effect.forEach(paths, (p) =>
		fs.readFileString(p).pipe(
			Effect.flatMap(parseWitnessConfig),
			Effect.mapError((e) => new LaneError({ message: `${p}: ${e.message}` }))
		)
	)
	const [a, b] = configs
	const problem = laneProblem(a, b)
	if (problem) {
		return yield* new LaneError({ message: problem })
	}
	return configs.map((c, i) => ({
		config: Option.some(paths[i]),
		name: Option.getOrUndefined(Option.map(c.device, (d) => d.platform)),
	})) as readonly Lane[]
})
