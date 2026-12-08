// agent-device drives the simulator or emulator (touch, typing, screenshots, the
// accessibility tree). Witness uses the agent-device install on the user's PATH through
// its JS client, so it needs no copy of its own, and fails with how to install it when missing.
// Coordinates are the device's own: points on iOS, pixels on Android.
import { execFileSync } from "node:child_process"
import { existsSync, readFileSync, realpathSync } from "node:fs"
import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"
import type { DeviceConfig } from "@witness/domain"
import { Effect, Schedule } from "effect"
import { DeviceError } from "../computer.ts"
import { messageOf } from "../message.ts"

export type Rect = { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
type Point = { readonly x: number; readonly y: number }

/** One node of agent-device's snapshot: an iOS XCUIElement type (`Button`) or an Android class (`android.widget.Button`). */
export type ScreenNode = {
	readonly type?: string
	readonly label?: string
	readonly value?: string
	readonly identifier?: string
	readonly rect?: Rect
	readonly enabled?: boolean
}

/** The part of agent-device's client witness uses; every call runs in the run's session. */
export type Client = {
	apps: {
		/**
		 * Binds the session to a device, or opens `app` (an app or a deep link) in it. A deep link
		 * goes in `app`: agent-device's `url` only rides along with an `app`, and alone opens nothing.
		 */
		open: (o: { platform?: DeviceConfig["platform"]; udid?: string; serial?: string; app?: string }) => Promise<unknown>
	}
	sessions: { close: (o?: object) => Promise<unknown> }
	capture: {
		snapshot: (o?: object) => Promise<{ readonly nodes: readonly ScreenNode[] }>
		screenshot: (o?: { path?: string; maxSize?: number }) => Promise<{ readonly path: string }>
	}
	interactions: {
		press: (o: Point & { doubleTap?: boolean }) => Promise<unknown>
		longPress: (o: Point & { durationMs?: number }) => Promise<unknown>
		swipe: (o: { from: Point; to: Point; durationMs?: number }) => Promise<unknown>
		type: (o: { text: string }) => Promise<unknown>
	}
	command: {
		home: (o?: object) => Promise<unknown>
		back: (o?: { mode?: "in-app" | "system" }) => Promise<unknown>
		appSwitcher: (o?: object) => Promise<unknown>
	}
}

export type AgentDevice = {
	/** Runs `f` with the client; `operation` names it in errors and decides whether a dropped device is tried again. */
	call: <T>(operation: string, f: (client: Client) => Promise<T>) => Effect.Effect<T, DeviceError>
}

/** A busy emulator drops off adb for a moment; the next try reaches it. */
const OFFLINE = /device offline|device '.*' not found/
/**
 * Calls that only look, or open a link, so a second try does no harm. A tap, swipe or
 * keystroke may have landed before the connection dropped; repeating it would act twice.
 */
const RETRY_SAFE = new Set(["open", "screenshot", "snapshot"])

/** Whether a failed call is tried again: only a look, after the device dropped off for a moment. */
export const retriable = (operation: string, message: string) => RETRY_SAFE.has(operation) && OFFLINE.test(message)

const PACKAGE = "agent-device"
const INSTALL = "install agent-device (`npm install -g agent-device`), then run the device app again"

/** The agent-device package root behind the `agent-device` command on PATH. */
const packageRoot = (): string => {
	const bin = execFileSync("sh", ["-c", "command -v agent-device"], { encoding: "utf8" }).trim()
	let dir = dirname(realpathSync(bin))
	for (;;) {
		const manifest = join(dir, "package.json")
		if (existsSync(manifest) && JSON.parse(readFileSync(manifest, "utf8")).name === PACKAGE) {
			return dir
		}
		const up = dirname(dir)
		if (up === dir) {
			throw new Error(`${bin} is not part of ${PACKAGE}`)
		}
		dir = up
	}
}

/** agent-device's client for `session`; fails with install instructions when agent-device is not on PATH. */
export const loadAgentDevice = (session: string) =>
	Effect.tryPromise({
		catch: (e) =>
			new DeviceError({ message: `agent-device not found (${messageOf(e)}); ${INSTALL}`, operation: "agent-device" }),
		try: async () => {
			const root = packageRoot()
			const main = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).main as string
			const mod = (await import(pathToFileURL(join(root, main)).href)) as {
				createAgentDeviceClient: (config: { session: string }) => Client
			}
			return mod.createAgentDeviceClient({ session })
		},
	}).pipe(
		Effect.map(
			(client): AgentDevice => ({
				call: (operation, f) =>
					Effect.tryPromise({
						catch: (e) => new DeviceError({ message: messageOf(e), operation }),
						try: () => f(client),
					}).pipe(
						Effect.retry({
							schedule: Schedule.spaced("1 second"),
							times: 3,
							while: (e) => retriable(operation, e.message),
						})
					),
			})
		)
	)
