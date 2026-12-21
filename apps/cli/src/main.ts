#!/usr/bin/env node
// witness: independent, recorded QA for code changes.
import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { ComputerProvider, ComputerProviderLive } from "@witness/computer"
import { EXIT_ERROR, EXIT_USAGE, loadRunPair, pairRuns, pairSides } from "@witness/domain"
import {
	exitCodeOfResult,
	Git,
	type LiveEvent,
	modelFor,
	newRunId,
	type RunOutcome,
	runLayer,
	type SpecOptions,
	type VerifyMode,
	type VerifyOutcome,
	verify,
} from "@witness/orchestrator"
import { renderRun } from "@witness/renderer"
import { Config, Console, Effect, FileSystem, Layer, Option, Path, Schema } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { FetchHttpClient } from "effect/http"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import pkg from "../package.json" with { type: "json" }
import { buildImage } from "./image.ts"
import { init } from "./init.ts"
import { type Lane, lanesOf } from "./lanes.ts"
import { startLive } from "./live.ts"
import { publish } from "./publish.ts"
import { noReportOptions, writeReport } from "./report.ts"
import { runsDirFlag, runsDirFor } from "./runs.ts"
import { act, DAEMON_ENV, launchSession, sessionHost } from "./session.ts"
import { ACTIONS } from "./session-actions.ts"
import { upload } from "./upload.ts"
import { printVerdict } from "./verdict-text.ts"

/** The CLI was used wrongly (missing task, flags that don't go together). */
class UsageError extends Schema.TaggedError<UsageError>()("UsageError", { message: Schema.String }) {}

const setExit = (code: number) =>
	Effect.sync(() => {
		process.exitCode = code
	})

/** What `witness run` checks: one mode, with only the settings that mode uses. */
type RunMode =
	| { readonly _tag: "Agent"; readonly task: string }
	| { readonly _tag: "Session"; readonly task: string; readonly idleMs: number }
	| { readonly _tag: "Spec"; readonly task: string; readonly file: string; readonly options: SpecOptions }
	| { readonly _tag: "BootOnly" }

const runFlags = {
	base: Flag.String("base").pipe(
		Flag.withDescription("Diff base (default: merge-base with the default branch)"),
		Flag.optional
	),
	bootOnly: Flag.Boolean("boot-only").pipe(
		Flag.withDescription("Boot the app, take a screenshot, stop"),
		Flag.withDefault(false)
	),
	config: Flag.String("config").pipe(
		Flag.between(0, 2),
		Flag.withDescription(
			"witness.yaml outside the repo (may stage host files and secret env). Give it twice, an iOS and an Android config of one device app, to check both phones at once"
		)
	),
	cpus: Flag.Int("cpus").pipe(Flag.withDefault(2)),
	keep: Flag.Boolean("keep").pipe(
		Flag.withDescription("Keep the computer running afterwards"),
		Flag.withDefault(false)
	),
	live: Flag.Boolean("live").pipe(
		Flag.withDescription(
			"Stream the desktop, criteria and steps to a local page while the run goes (on by default; --no-live turns it off)"
		),
		Flag.withDefault(true)
	),
	memoryGb: Flag.Int("memory-gb").pipe(Flag.withDefault(4)),
	parallel: Flag.Boolean("parallel").pipe(
		Flag.withDescription(
			"Walkthrough and independent modes: verify the base commit and the change at the same time, in two computers or two devices (twice the --memory-gb and --cpus, or two simulators or emulators, at once; the live view shows the change)"
		),
		Flag.withDefault(false)
	),
	ref: Flag.String("ref").pipe(Flag.withDescription("Commit, branch or tag to verify"), Flag.withDefault("HEAD")),
	repo: Flag.String("repo").pipe(Flag.withDescription("App directory inside a git repo"), Flag.withDefault(".")),
	runsDir: runsDirFlag,
	services: Flag.String("services").pipe(
		Flag.withDescription(
			"Device apps: what this change needs kept running when the device is slimmed, comma-separated: simslim categories on iOS (e.g. photos,pim), avdslim groups on Android; on top of witness.yaml `device.services`"
		),
		Flag.optional
	),
	session: Flag.Boolean("session").pipe(
		Flag.withDescription(
			"Session mode: boot, record, and wait for `witness act` commands from the caller (a Claude Code session drives the QA)"
		),
		Flag.withDefault(false)
	),
	sessionIdle: Flag.Int("session-idle").pipe(
		Flag.withDescription("Session mode: close a session after this many seconds without a command (default 900)"),
		Flag.optional
	),
	slowMo: Flag.Int("slow-mo").pipe(
		Flag.withDescription(
			"Walkthrough mode: pause after each Playwright action so the video can be followed (ms, default 400)"
		),
		Flag.optional
	),
	specTimeout: Flag.Int("spec-timeout").pipe(
		Flag.withDescription("Walkthrough mode: stop the spec after this many seconds (default 900)"),
		Flag.optional
	),
	states: Flag.Literals("states", ["before-after", "after"]).pipe(
		Flag.withDescription(
			"before-after: also verify the base commit first, so the report shows the app before and after the change. after: the change only. Default: witness.yaml `states`, else before-after"
		),
		Flag.optional
	),
	task: Flag.String("task").pipe(Flag.withDescription("What the change is supposed to do"), Flag.optional),
	taskFile: Flag.FileText("task-file").pipe(Flag.withDescription("Read the task from a file"), Flag.optional),
	vnc: Flag.Boolean("vnc").pipe(
		Flag.withDescription(
			"Print the computer's noVNC URL (with --no-live; it opens watching, drop view_only=true to take over)"
		),
		Flag.withDefault(false)
	),
	walkthrough: Flag.String("walkthrough").pipe(
		Flag.withDescription(
			"Walkthrough mode: a Playwright spec drives the app (one of the app's own, run at the exact commit, or a file outside the repo)"
		),
		Flag.optional
	),
}
type RunFlags = Command.Command.Config.Infer<typeof runFlags>

/** The mode the flags ask for, refusing combinations that cannot mean anything. */
const runModeOf = Effect.fnUntraced(function* (f: RunFlags) {
	const path = yield* Path.Path
	const usage = (message: string) => Effect.fail(new UsageError({ message }))
	const chosen = [
		f.bootOnly && "--boot-only",
		f.session && "--session",
		Option.isSome(f.walkthrough) && "--walkthrough",
	]
	if (chosen.filter(Boolean).length > 1) {
		return yield* usage(`${chosen.filter(Boolean).join(" and ")} are different modes; pick one`)
	}
	const onlyFor = (flag: string, given: boolean, mode: string, ok: boolean) =>
		given && !ok ? usage(`${flag} only applies to ${mode}`) : Effect.void
	yield* onlyFor("--slow-mo", Option.isSome(f.slowMo), "--walkthrough", Option.isSome(f.walkthrough))
	yield* onlyFor("--spec-timeout", Option.isSome(f.specTimeout), "--walkthrough", Option.isSome(f.walkthrough))
	yield* onlyFor("--session-idle", Option.isSome(f.sessionIdle), "--session", f.session)
	if (f.session && (f.keep || f.parallel)) {
		return yield* usage(
			"--session cannot be combined with --keep or --parallel (a session checks the base commit, then the change)"
		)
	}
	if (f.bootOnly) {
		return { _tag: "BootOnly" } satisfies RunMode
	}
	const task = Option.orElse(f.task, () => f.taskFile)
	if (Option.isNone(task)) {
		return yield* usage("--task or --task-file is required (or --boot-only)")
	}
	if (f.session) {
		return {
			_tag: "Session",
			idleMs: Option.getOrElse(f.sessionIdle, () => 900) * 1000,
			task: task.value,
		} satisfies RunMode
	}
	if (Option.isSome(f.walkthrough)) {
		return {
			_tag: "Spec",
			file: path.resolve(f.walkthrough.value),
			options: {
				slowMo: Option.getOrElse(f.slowMo, () => 400),
				timeoutMs: Option.getOrElse(f.specTimeout, () => 900) * 1000,
			},
			task: task.value,
		} satisfies RunMode
	}
	return { _tag: "Agent", task: task.value } satisfies RunMode
})

/** The orchestrator's mode for a run mode that needs no session process. */
const verifyModeOf = (mode: Exclude<RunMode, { _tag: "Session" }>): VerifyMode => {
	switch (mode._tag) {
		case "Agent":
			return { _tag: "Agent", execute: {} }
		case "BootOnly":
			return mode
		case "Spec":
			return { _tag: "Spec", file: mode.file, options: mode.options }
	}
}

/** Opens the live view for whoever started the run (a person or an agent), never in CI. */
const openLive = Effect.fnUntraced(function* (onTakeover?: (human: boolean) => Effect.Effect<void>) {
	const live = yield* startLive(onTakeover)
	yield* Console.log(`live view: ${live.url}`)
	const noOpen = yield* Config.Boolean("WITNESS_NO_OPEN").pipe(Config.withDefault(false))
	const ci = yield* Config.Boolean("CI").pipe(Config.withDefault(false))
	if (!(noOpen || ci)) {
		yield* ChildProcessSpawner.ChildProcessSpawner.use((s) =>
			s.exitCode(ChildProcess.make(process.platform === "darwin" ? "open" : "xdg-open", [live.url]))
		).pipe(Effect.ignore)
	}
	return live
})

const printOutcome = Effect.fnUntraced(function* (o: RunOutcome, heading: string) {
	const r = o.result
	switch (r._tag) {
		case "Booted":
			return yield* Console.log(`BOOTED in ${(r.bootMs / 1000).toFixed(1)} s (boot only, no verdict)`)
		case "Blocked":
			return yield* printVerdict(heading, r.blocked)
		case "Verified":
			return yield* printVerdict(heading, r.verdict)
	}
})

/** What a lane runs, and the session hooks it has when it takes `witness act` commands. */
type PreparedLane = {
	readonly finished: Effect.Effect<void>
	readonly mode: VerifyMode
	readonly takeover: ((human: boolean) => Effect.Effect<void>) | undefined
}

const run = Command.make(
	"run",
	runFlags,
	Effect.fn(function* (f) {
		const fs = yield* FileSystem.FileSystem
		const path = yield* Path.Path
		const mode = yield* runModeOf(f)
		const lanes = yield* lanesOf(f.config).pipe(Effect.mapError((e) => new UsageError({ message: e.message })))
		const runsDir = yield* runsDirFor(f.runsDir)
		const daemonRunId = Option.fromUndefinedOr(process.env[DAEMON_ENV])
		if (mode._tag === "Session" && Option.isNone(daemonRunId)) {
			return yield* setExit(
				yield* launchSession(
					runsDir,
					lanes.flatMap((l) => (l.name ? [l.name] : []))
				)
			)
		}
		yield* ComputerProvider.use((p) => p.cleanupOrphans).pipe(Effect.ignore)

		// Lanes share one run folder (<runDir>/ios, <runDir>/android), so they need its id up front.
		const runId = Option.getOrUndefined(daemonRunId) ?? (lanes.length > 1 ? newRunId(new Date()) : undefined)
		const runDir = path.resolve(runsDir, runId ?? "")
		const laneDir = (lane: Lane) => path.resolve(runDir, lane.name ?? "")

		// A session's process serves `witness act` for the whole run, one endpoint per lane;
		// `finished` tells that lane's waiting clients it's over.
		const prepared = yield* Effect.forEach(lanes, (lane) =>
			mode._tag === "Session"
				? fs.makeDirectory(laneDir(lane), { recursive: true }).pipe(
						Effect.andThen(sessionHost(laneDir(lane), mode.idleMs)),
						Effect.map(
							(host): PreparedLane => ({
								finished: host.finished,
								mode: { _tag: "Session", program: host.program },
								takeover: host.takeover,
							})
						)
					)
				: Effect.succeed<PreparedLane>({ finished: Effect.void, mode: verifyModeOf(mode), takeover: undefined })
		)
		// Take over is for a lone desktop; phones are driven from the session.
		const live = f.live
			? Option.some(yield* openLive(lanes.length === 1 ? prepared[0].takeover : undefined))
			: Option.none()
		const outcomes: readonly VerifyOutcome[] = yield* Effect.forEach(
			lanes,
			(lane, i) => {
				const { finished, mode: verifyMode } = prepared[i]
				const laneName = lane.name
				const toLive = Option.match(live, {
					onNone: () => undefined,
					onSome: (l) => (laneName ? (e: LiveEvent) => l.publish({ ...e, lane: laneName }) : l.publish),
				})
				const layer = laneName
					? runLayer(runDir, `${runId}-${laneName}`, toLive, laneName)
					: runLayer(runsDir, runId, toLive)
				return verify({
					base: f.base,
					configPath: lane.config,
					cpus: f.cpus,
					enableVnc: f.vnc || f.live,
					keep: f.keep,
					memoryGb: f.memoryGb,
					mode: verifyMode,
					onComputer: (c) =>
						c.liveView && !f.live
							? Console.log(`${c.kind === "phone" ? "screen" : "desktop (noVNC)"}: ${c.liveView}`)
							: Effect.void,
					parallel: f.parallel,
					ref: f.ref,
					repo: f.repo,
					services: Option.match(f.services, {
						onNone: () => [],
						onSome: (s) =>
							s
								.split(",")
								.map((x) => x.trim())
								.filter(Boolean),
					}),
					states: f.states,
					task: mode._tag === "BootOnly" ? "boot only" : mode.task,
				}).pipe(
					Effect.provide(layer.pipe(Layer.provideMerge(modelFor(verifyMode)))),
					Effect.tap(() => finished)
				)
			},
			{ concurrency: "unbounded" }
		)

		for (const [i, outcome] of outcomes.entries()) {
			const name = lanes[i].name
			const tag = name ? `${name} · ` : ""
			if (i > 0) {
				yield* Console.log("")
			}
			// The before run is evidence only; the exit code is the change's verdict.
			if (Option.isSome(outcome.before)) {
				yield* printOutcome(outcome.before.value, `${tag}before (base commit): `)
				yield* Console.log("")
			}
			yield* printOutcome(outcome, `${tag}${Option.isSome(outcome.before) ? "after (the change): " : ""}`)
			yield* Console.log(`run dir: ${outcome.runDir}`)
		}
		// Both phones must pass: the worst lane's code.
		yield* setExit(Math.max(...outcomes.map((o) => exitCodeOfResult(o.result))))
	}, Effect.scoped)
).pipe(Command.withDescription("Verify a change: boot it in a fresh computer, check it, record it, write a verdict"))

/** A pair's videos are labelled before and after (--label renames the after); a single run takes --label as is. */
const headerOf = (label: string, sides: number, flag: Option.Option<string>) => {
	if (sides === 1) {
		return flag
	}
	return label === "after" ? Option.orElse(flag, () => Option.some(label)) : Option.some(label)
}

const render = Command.make(
	"render",
	{
		animation: Flag.Boolean("animation").pipe(
			Flag.withDescription(
				"Zoom on each action, glide the cursor and ripple clicks; --no-animation plays the recording as captured. Default: witness.yaml `animation`, else on"
			),
			Flag.optional
		),
		label: Flag.String("label").pipe(
			Flag.withDescription('Header label, e.g. "after" (a run with a before/ run is labelled before and after)'),
			Flag.optional
		),
		layout: Flag.Literals("layout", ["pr", "hosted"]).pipe(
			Flag.withDescription(
				"pr: criteria rail, captions and verdict card in the video. hosted: the app fills the frame, captions go to captions.vtt. Default: witness.yaml `evidence`, else pr"
			),
			Flag.optional
		),
		runDir: Argument.String("run-dir"),
	},
	Effect.fn(function* (f) {
		const pair = yield* loadRunPair(f.runDir)
		const sides = pairSides(pair)
		for (const { label, run: side } of sides) {
			const header = headerOf(label, sides.length, f.label)
			const r = yield* renderRun(side.dir, {
				animate: Option.getOrUndefined(f.animation),
				label: Option.getOrUndefined(header),
				layout: Option.getOrUndefined(f.layout),
			})
			yield* Console.log(
				[
					`${r.polished} (${r.durationSec.toFixed(1)} s, ${r.layout} layout${r.animate ? "" : ", no animation"})`,
					r.gif,
					...Option.toArray(r.captions),
				].join("\n")
			)
		}
	})
).pipe(
	Command.withDescription(
		"Render polished.mp4 and preview.gif from a finished run (and from its before/ run, when it recorded one)"
	)
)

const report = Command.make(
	"report",
	{ runDir: Argument.String("run-dir") },
	Effect.fn(function* ({ runDir }) {
		yield* Console.log(yield* writeReport(yield* loadRunPair(runDir), runDir, { ...noReportOptions, bundle: false }))
	})
).pipe(
	Command.withDescription(
		'Write report.md ("## Manual verification") for a finished run; a run with a before/ run gets a before/after report'
	)
)

const compare = Command.make(
	"compare",
	{
		after: Argument.String("after-run"),
		before: Argument.String("before-run"),
		intro: Flag.String("intro").pipe(Flag.optional),
		note: Flag.String("note").pipe(Flag.withDescription("An extra note line"), Flag.optional),
		out: Flag.String("out").pipe(Flag.withDescription("Output folder (self-contained: report.md + media/)")),
		preview: Flag.String("preview").pipe(Flag.optional),
	},
	Effect.fn(function* (f) {
		const pair = yield* pairRuns(f.before, f.after)
		yield* Console.log(
			yield* writeReport(pair, f.out, {
				...noReportOptions,
				bundle: true,
				intro: f.intro,
				notes: Option.toArray(f.note),
				preview: f.preview,
			})
		)
	})
).pipe(Command.withDescription("Write a before/after report bundle from two runs of the same walkthrough"))

const actCmd = Command.make(
	"act",
	{
		action: Argument.Literals("action", ACTIONS),
		args: Argument.String("args").pipe(Argument.variadic()),
		label: Flag.String("label").pipe(Flag.withDescription("Caption for the video, at most 8 words"), Flag.optional),
		run: Flag.String("run").pipe(
			Flag.withDescription("The session's run dir (default: the only open session)"),
			Flag.optional
		),
		runsDir: runsDirFlag,
	},
	Effect.fn(function* (f) {
		yield* setExit(yield* act({ ...f, runsDir: yield* runsDirFor(f.runsDir) }))
	})
).pipe(Command.withDescription("Send one recorded action to a session started with `run --session`"))

const publishCmd = Command.make(
	"publish",
	{
		dryRun: Flag.Boolean("dry-run").pipe(Flag.withDefault(false)),
		mode: Flag.Literals("mode", ["auto", "description", "comment"]).pipe(Flag.withDefault("auto")),
		pr: Flag.String("pr").pipe(Flag.withDescription("PR number")),
		repo: Flag.String("repo").pipe(Flag.withDefault(".")),
		report: Flag.String("report").pipe(
			Flag.between(1, 8),
			Flag.withDescription(
				"report.md to publish; give one per phone (e.g. <runDir>/ios/report.md and <runDir>/android/report.md) for one section with both"
			)
		),
	},
	Effect.fn(function* (f) {
		yield* publish(f)
	})
).pipe(Command.withDescription("Put a report on a PR: your PR's description, or a comment on someone else's"))

const uploadCmd = Command.make(
	"upload",
	{
		note: Flag.String("note").pipe(Flag.optional),
		pr: Flag.String("pr").pipe(Flag.withDescription("PR number shown on the page"), Flag.optional),
		preview: Flag.String("preview").pipe(Flag.optional),
		repoName: Flag.String("repo-name").pipe(Flag.optional),
		runs: Argument.String("run-dir").pipe(Argument.variadic({ max: 2, min: 1 })),
		title: Flag.String("title").pipe(Flag.optional),
	},
	Effect.fn(function* (f) {
		// One run (with the before/ it recorded, if any), or two as before/after.
		const [first, second] = f.runs
		const pair = second === undefined ? yield* loadRunPair(first!) : yield* pairRuns(first!, second)
		yield* upload(pair, {
			...noReportOptions,
			notes: Option.toArray(f.note),
			pr: f.pr,
			preview: f.preview,
			repo: f.repoName,
			title: f.title,
		})
	})
).pipe(
	Command.withDescription(
		"Publish a run (or a before/after pair) as an unlisted hosted report; needs WITNESS_REPORTS_URL and WITNESS_UPLOAD_TOKEN"
	)
)

const initCmd = Command.make(
	"init",
	{
		evidence: Flag.Literals("evidence", ["pr", "hosted"]).pipe(
			Flag.withDescription(
				"Where `publish` puts evidence: pr (media in the PR) or hosted (a hosted report linked from the PR). Asked when omitted on a terminal"
			),
			Flag.optional
		),
		force: Flag.Boolean("force").pipe(Flag.withDescription("Overwrite an existing file"), Flag.withDefault(false)),
		out: Flag.String("out").pipe(
			Flag.withDescription("Where to write it (default: <repo>/.witness/witness.yaml)"),
			Flag.optional
		),
		repo: Flag.String("repo").pipe(
			Flag.withDescription("The app's repo (or the folder in it that holds the app)"),
			Flag.withDefault(".")
		),
	},
	Effect.fn(function* (f) {
		yield* init(f)
	})
).pipe(
	Command.withDescription(
		"Draft a witness.yaml from the repo's lockfile, scripts, Playwright webServer, docker compose and .env.example, and choose where evidence is published"
	)
)

const cleanup = Command.make(
	"cleanup",
	{},
	Effect.fn(function* () {
		const n = yield* ComputerProvider.use((p) => p.cleanupOrphans)
		yield* Console.log(`removed ${n} orphaned run(s)`)
	})
).pipe(Command.withDescription("Remove computers and networks left by crashed runs"))

const imageCmd = Command.make(
	"image",
	{
		tag: Flag.String("tag").pipe(
			Flag.withDescription("Image tag. Default: WITNESS_COMPUTER_IMAGE, else witness-computer:dev"),
			Flag.optional
		),
	},
	Effect.fn(function* (f) {
		yield* buildImage(Option.getOrUndefined(f.tag))
	})
).pipe(Command.withDescription("Build the computer image runs boot (needs Docker)"))

const witness = Command.make("witness").pipe(
	Command.withDescription("Independent, recorded QA for code changes made by AI agents or humans"),
	Command.withSubcommands([initCmd, imageCmd, run, actCmd, render, report, compare, uploadCmd, publishCmd, cleanup])
)

const Services = Layer.mergeAll(Git.layer, ComputerProviderLive).pipe(
	Layer.provideMerge(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer))
)

/** Errors that mean the command was used wrongly; anything else stopped it. Neither is a verdict. */
const USAGE = new Set(["UsageError", "InitError", "SessionError"])

witness.pipe(
	Command.run({ version: pkg.version }),
	Effect.catch((e) =>
		Console.error("message" in e && typeof e.message === "string" ? e.message : String(e)).pipe(
			Effect.andThen(setExit("_tag" in e && USAGE.has(e._tag) ? EXIT_USAGE : EXIT_ERROR))
		)
	),
	Effect.provide(Services),
	NodeRuntime.runMain
)
