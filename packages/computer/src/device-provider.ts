// ComputerProvider for a device app: a fresh iOS simulator or Android emulator per
// run, the app installed on it, and deleted when the run's scope closes. The app's
// setup and start commands (npm ci, Metro) run on this Mac in a temporary copy of the
// commit; agent-device drives the device; the platform backend (device/ios.ts,
// device/android.ts) creates it, opens deep links and records its screen.
//
// shortcut: simulators and emulators only; physical phones are next.

import { execFile } from "node:child_process"
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import type { DeviceConfig } from "@witness/domain"
import { Effect, FileSystem, Option, Path, Schedule, Scope } from "effect"
import { ChildProcessSpawner } from "effect/process"
import { type Computer, type ComputerSpec, ControlError, DeviceError } from "./computer.ts"
import { type AgentDevice, loadAgentDevice, type Rect } from "./device/agent-device.ts"
import { makeAndroid } from "./device/android.ts"
import { type Gesture, gestureFor, type Key } from "./device/gestures.ts"
import { type Backend, failWith, hostEnv, makeHost, q, type Recording, waitUntil } from "./device/host.ts"
import { makeIos } from "./device/ios.ts"
import { appFrame, parseScreenTree } from "./device/screen-tree.ts"
import { messageOf } from "./message.ts"
import type { Health, RecordingResult, Screenshot, ShotOptions } from "./protocol.ts"
import { Artifacts, makeArtifacts } from "./server/artifacts.ts"
import { makeExec } from "./server/exec.ts"

export { pickDeviceType, pickImage } from "./device/android.ts"
export { pickSimulator } from "./device/ios.ts"

/** A TCP port nothing listens on now, picked by the OS: the run's own port for the app's dev server. */
const freePort = Effect.callback<number, DeviceError>((resume) => {
	const server = createServer()
	server.once("error", (e) => resume(Effect.fail(failWith("port")(e))))
	server.listen(0, "127.0.0.1", () => {
		const { port } = server.address() as AddressInfo
		server.close(() => resume(Effect.succeed(port)))
	})
})

/** One live-view frame: raw bytes, at most 10 s (a busy emulator can be slow to answer). */
const FRAME_EXEC = { encoding: "buffer", maxBuffer: 64_000_000, timeout: 10_000 } as const

const pngSize = (png: Uint8Array) => {
	const b = Buffer.from(png)
	return { height: b.readUInt32BE(20), width: b.readUInt32BE(16) }
}

/** Runs a touch, typing or button gesture with agent-device; keys go to the platform. */
const perform = (agentDevice: AgentDevice, pressKey: (key: Key) => Effect.Effect<void, DeviceError>, g: Gesture) => {
	switch (g.kind) {
		case "press":
			return agentDevice.call(g.kind, (c) =>
				c.interactions.press({ ...g.at, ...(g.doubleTap ? { doubleTap: true } : {}) })
			)
		case "longPress":
			return agentDevice.call(g.kind, (c) => c.interactions.longPress({ ...g.at, durationMs: g.durationMs }))
		case "swipe":
			return agentDevice.call(g.kind, (c) =>
				c.interactions.pan({
					durationMs: g.durationMs,
					dx: g.to.x - g.from.x,
					dy: g.to.y - g.from.y,
					x: g.from.x,
					y: g.from.y,
				})
			)
		case "type":
			return agentDevice.call(g.kind, (c) => c.interactions.type({ text: g.text }))
		case "button":
			return agentDevice.call(g.button, (c) =>
				({
					appSwitch: () => c.command.appSwitcher(),
					back: () => c.command.back({ mode: "system" }),
					home: () => c.command.home(),
				})[g.button]()
			)
		case "key":
			return pressKey(g.key)
	}
}

export const makeDeviceProvider = Effect.gen(function* () {
	const fs = yield* FileSystem.FileSystem
	const path = yield* Path.Path
	const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
	/** Runs `effect` with this Mac's file system and process spawner. */
	const onMac = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
		effect.pipe(
			Effect.provideService(FileSystem.FileSystem, fs),
			Effect.provideService(Path.Path, path),
			Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)
		)
	const host = yield* makeHost
	const backends: Record<DeviceConfig["platform"], Backend> = { android: makeAndroid(host), ios: makeIos(host) }

	const cleanupOrphans = Effect.forEach(Object.values(backends), (b) => b.cleanupOrphans).pipe(
		Effect.map((counts) => counts.reduce((a, b) => a + b, 0)),
		Effect.withSpan("DeviceComputerProvider.cleanupOrphans")
	)

	const create = Effect.fn("DeviceComputerProvider.create")(function* (spec: ComputerSpec, config: DeviceConfig) {
		const agentDevice = yield* loadAgentDevice(`witness-${spec.runId}`)
		const artifacts = resolve(spec.artifactsDir)
		const workDir = join(tmpdir(), `witness-${spec.runId}`)
		const app = join(workDir, "app")
		yield* Effect.tryPromise({
			catch: failWith("workDir"),
			try: async () => {
				await mkdir(artifacts, { recursive: true })
				await mkdir(app, { recursive: true })
				await stat(config.app)
			},
		})
		// What the run leaves on this Mac (the device, the copy of the commit) goes when this
		// scope closes; a kept run's scope never does.
		const lifetime = spec.keep ? yield* Scope.make() : yield* Effect.scope
		yield* Scope.addFinalizer(
			lifetime,
			Effect.promise(() => rm(workDir, { force: true, recursive: true }))
		)

		// 1. A fresh device with the app on it.
		const device = yield* backends[config.platform]
			.create(spec.runId, config, agentDevice)
			.pipe(Scope.provide(lifetime))
		const udid = device.id
		// agent-device's session for the run, bound to the device; every call after this runs in it.
		yield* agentDevice.call("open", (c) =>
			c.apps.open({ platform: config.platform, ...(config.platform === "ios" ? { udid } : { serial: udid }) })
		)
		yield* Effect.addFinalizer(() => agentDevice.call("close", (c) => c.sessions.close()).pipe(Effect.ignore))
		if (spec.keep) {
			yield* Effect.logInfo("device kept", { cleanup: `${device.cleanup}; rm -rf ${workDir}`, id: udid })
		}

		// 2. The app's commands (setup, its dev server) run on this Mac, as in the computer: logs
		// under the artifacts, no witness credentials, and stopped with the run unless it is kept.
		// Each run's dev server gets its own port, so runs on this Mac can go at the same time.
		const appEnv = { WITNESS_DEVICE_ID: udid, WITNESS_PORT: String(yield* freePort) }
		const files = yield* makeArtifacts(artifacts).pipe(onMac)
		const commands = yield* makeExec({
			cwd: app,
			env: { ...hostEnv(), ...appEnv },
			keepSpawned: spec.keep === true,
			shell: ["sh", "-c"],
		}).pipe(Effect.provideService(Artifacts, files), onMac)

		// The live view: every GET answers with the screen as it is now; the page asks again once a frame shows.
		const liveView = spec.enableVnc
			? yield* Effect.acquireRelease(
					Effect.sync(() =>
						createServer((_req, res) => {
							execFile("sh", ["-c", device.frame.cmd], FRAME_EXEC, (err, image) => {
								if (err) {
									res.writeHead(503).end()
									return
								}
								res.writeHead(200, { "cache-control": "no-store", "content-type": device.frame.type }).end(image)
							})
						})
					),
					(server) => Effect.sync(() => server.close())
				).pipe(
					Effect.flatMap((server) =>
						Effect.callback<string>((resume) => {
							server.listen(0, "127.0.0.1", () => {
								const { port } = server.address() as AddressInfo
								resume(Effect.succeed(`http://127.0.0.1:${port}/`))
							})
						})
					)
				)
			: undefined

		const control = (endpoint: string) => (e: unknown) => new ControlError({ endpoint, message: messageOf(e) })

		/** Takes a screenshot (`scale` of the screen's size) and reads it; the file goes once read. */
		let shots = 0
		const shotFile = () => {
			shots += 1
			return join(workDir, `shot-${shots}.png`)
		}
		const capture = (scale = 1) => {
			const file = shotFile()
			return agentDevice
				.call("screenshot", (c) =>
					c.capture.screenshot({
						path: file,
						// shortcut: 3x suits current iPhones; read the simulator's scale if a 2x device ever matters.
						...(config.platform === "ios" ? { pixelDensity: 3 } : {}),
						...(scale < 1 ? { scale } : {}),
					})
				)
				.pipe(
					// A busy emulator's screencap now and then comes back without an image.
					Effect.retry({ schedule: Schedule.spaced("500 millis"), times: 2 }),
					Effect.flatMap((r) =>
						Effect.tryPromise({ catch: failWith("screenshot"), try: () => readFile(r.path) }).pipe(
							Effect.ensuring(Effect.promise(() => rm(r.path, { force: true })))
						)
					)
				)
		}

		const screen = pngSize(yield* capture())
		/**
		 * The screenshot's area in the device's units, which gestures and the accessibility tree use:
		 * pixels on Android, so the screenshot itself; points on iOS, so the app's frame in the
		 * last snapshot that had one.
		 */
		let frame: Rect | undefined = config.platform === "android" ? { x: 0, y: 0, ...screen } : undefined
		const snapshot = agentDevice
			.call("snapshot", (c) => c.capture.snapshot())
			.pipe(
				Effect.tap(({ nodes }) =>
					Effect.sync(() => {
						if (config.platform === "ios") {
							frame = appFrame(nodes) ?? frame
						}
					})
				)
			)
		const noFrame = new DeviceError({ message: "no app window on screen to place touches in", operation: "snapshot" })
		const deviceFrame = Effect.suspend(() => (frame ? Effect.void : snapshot)).pipe(
			Effect.flatMap(() => (frame ? Effect.succeed(frame) : Effect.fail(noFrame)))
		)
		/** Waits until the screen has not changed for 2 s, or 2 minutes pass. */
		const settle = Effect.gen(function* () {
			let last: { data: Uint8Array; since: number } | undefined
			yield* waitUntil(
				capture(400 / Math.max(screen.width, screen.height)).pipe(
					Effect.map((data) => {
						const now = Date.now()
						if (!(last && Buffer.from(data).equals(last.data))) {
							last = { data, since: now }
						}
						return now - last.since >= 2000
					}),
					Effect.orElseSucceed(() => false)
				),
				"500 millis",
				"120 seconds"
			)
		})
		let cursor = { x: screen.width / 2, y: screen.height / 2 }
		let lastUrl = ""

		const shoot = (options: ShotOptions = {}) =>
			Effect.gen(function* () {
				const at = Date.now()
				const scale = options.width ? Math.min(1, options.width / screen.width) : 1
				let data: Uint8Array = yield* capture(scale)
				const size = pngSize(data)
				let mime: Screenshot["mime"] = "image/png"
				if (options.format === "jpeg") {
					const png = shotFile()
					const jpg = `${png}.jpg`
					yield* Effect.tryPromise({ catch: failWith("jpeg"), try: () => writeFile(png, data) })
					yield* host.run(
						"jpeg",
						`sips -s format jpeg -s formatOptions ${options.quality ?? 80} ${q(png)} --out ${q(jpg)}`
					)
					data = yield* Effect.tryPromise({ catch: failWith("jpeg"), try: () => readFile(jpg) }).pipe(
						Effect.ensuring(Effect.promise(() => Promise.all([rm(png, { force: true }), rm(jpg, { force: true })])))
					)
					mime = "image/jpeg"
				}
				return { actionAt: undefined, at, cursor, data, mime, ...size } satisfies Screenshot
			})

		let recording: Option.Option<Recording & { readonly file: string }> = Option.none()
		const stopRecording = Effect.gen(function* () {
			if (Option.isNone(recording)) {
				return yield* new DeviceError({ message: "not recording", operation: "stopRecording" })
			}
			const { file, startedAt, stop } = recording.value
			recording = Option.none()
			const stoppedAt = Date.now()
			yield* stop
			// Simulators write a frame only when the screen changes and stop at the last change;
			// a constant 30 fps that holds the last frame until the real stop keeps step times true.
			const duration = (stoppedAt - startedAt) / 1000
			const mp4 = join(artifacts, "raw.mp4")
			yield* host.run(
				"remux",
				`ffmpeg -hide_banner -loglevel error -y -i ${q(file)} -an -vf ${q(`fps=30,tpad=stop_mode=clone:stop_duration=${duration}`)} -t ${duration} -c:v libx264 -preset ultrafast -crf 18 -pix_fmt yuv420p -movflags +faststart ${q(mp4)}`,
				600_000
			)
			return { duration, mkv: file, mp4, t0: startedAt } satisfies RecordingResult
		})
		yield* Effect.addFinalizer(() => (Option.isSome(recording) ? Effect.ignore(stopRecording) : Effect.void))

		const computer: Computer = {
			act: ({ action, settle_ms, shot }) =>
				Effect.gen(function* () {
					const actionAt = Date.now()
					if (action.type === "wait") {
						yield* Effect.sleep(`${action.ms} millis`)
					} else {
						const g = gestureFor(action, screen, yield* deviceFrame)
						if (g && "unsupported" in g) {
							return yield* new DeviceError({ message: g.unsupported, operation: action.type })
						}
						if (g) {
							yield* perform(agentDevice, device.pressKey, g)
						}
						if ("x" in action && action.x !== undefined && action.y !== undefined) {
							cursor = action.type === "drag" ? { x: action.to_x, y: action.to_y } : { x: action.x, y: action.y }
						}
					}
					yield* Effect.sleep(`${settle_ms ?? 300} millis`)
					return { ...(yield* shoot(shot)), actionAt }
				}).pipe(Effect.mapError(control("act"))),
			consoleMessages: Effect.succeed([]),
			env: appEnv,
			evaluate: () =>
				Effect.fail(new ControlError({ endpoint: "evaluate", message: "eval is not available on a device app" })),
			exec: (r) => commands.run(r).pipe(Effect.mapError(control("exec"))),
			health: Effect.sync((): Health => ({ browser: true, recording: Option.isSome(recording) })),
			id: udid,
			kind: "phone",
			liveView,
			logs: (file, tail = 200) =>
				files.tail(file, tail).pipe(
					Effect.catchTag("ArtifactNotFoundError", () => Effect.succeed("")),
					Effect.mapError(control("logs"))
				),
			navigate: (url) =>
				Effect.gen(function* () {
					const at = Date.now()
					lastUrl = url
					const opened = yield* device.openLink(url).pipe(Effect.result)
					if (opened._tag === "Failure") {
						return { at, error: opened.failure.message, status: null, url }
					}
					// Let the app load what the link opens (a dev build downloads its JS bundle) before anyone looks.
					yield* settle
					return { at, status: null, url }
				}).pipe(Effect.mapError(control("navigate"))),
			network: "host",
			networkEvents: Effect.succeed([]),
			pageSnapshot: (maxText) =>
				snapshot.pipe(
					Effect.flatMap(({ nodes }) => (frame ? Effect.succeed({ at: frame, nodes }) : Effect.fail(noFrame))),
					Effect.map(({ at, nodes }) => ({
						...parseScreenTree(nodes, at, screen, maxText),
						title: "",
						url: lastUrl,
						viewport: { h: screen.height, w: screen.width, x: 0, y: 0 },
					})),
					Effect.mapError(control("snapshot"))
				),
			paths: { app, artifacts },
			putArchive: (tar, destDir) => {
				const file = join(workDir, "upload.tar")
				return Effect.tryPromise({
					catch: failWith("putArchive"),
					try: () => mkdir(destDir, { recursive: true }).then(() => writeFile(file, tar)),
				}).pipe(Effect.andThen(host.run("putArchive", `tar -x -f ${q(file)} -C ${q(destDir)}`, 300_000)), Effect.asVoid)
			},
			runId: spec.runId,
			screen,
			screenshot: (options) => shoot(options).pipe(Effect.mapError(control("screenshot"))),
			spawn: (r) => commands.spawn(r).pipe(Effect.mapError(control("spawn"))),
			startRecording: Effect.gen(function* () {
				if (Option.isSome(recording)) {
					return yield* new DeviceError({ message: "already recording", operation: "startRecording" })
				}
				const file = join(artifacts, `raw.device.${device.videoExt}`)
				const started = yield* device.record(file)
				recording = Option.some({ ...started, file })
				return { mkv: file, startedAt: started.startedAt }
			}).pipe(Effect.mapError(control("startRecording"))),
			startService: (name) =>
				Effect.fail(
					new DeviceError({ message: `services are not supported on a device app (${name})`, operation: "service" })
				),
			stopRecording: stopRecording.pipe(Effect.mapError(control("stopRecording"))),
		}
		return computer
	})

	return { cleanupOrphans, create }
})
