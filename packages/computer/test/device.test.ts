import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { atLeast, retriable } from "../src/device/agent-device.ts"
import { gestureFor } from "../src/device/gestures.ts"
import { isCredential, waitUntil } from "../src/device/host.ts"
import { devClientServer } from "../src/device/ios.ts"
import { appFrame, parseScreenTree } from "../src/device/screen-tree.ts"
import { pickDeviceType, pickImage, pickSimulator } from "../src/device-provider.ts"

const SCREEN = { height: 2000, width: 1000 }

// iOS: rects in points inside the app's 500x1000 frame, half the screenshot's pixels.
const IOS = [
	{ label: "The App", rect: { height: 1000, width: 500, x: 0, y: 0 }, type: "Application" },
	{ label: "card", rect: { height: 1000, width: 500, x: 0, y: 0 }, type: "Other" },
	{ label: "Open in “The App”?", rect: { height: 11.5, width: 323.5, x: 88.5, y: 469 }, type: "StaticText" },
	{
		label: "Vertical scroll bar, 2 pages",
		rect: { height: 53, width: 37.5, x: 408, y: 444 },
		type: "Other",
		value: "0%",
	},
	{ label: "Cancel", rect: { height: 55, width: 174, x: 71, y: 515 }, type: "Button" },
	{ enabled: false, label: 'Say "hi"', rect: { height: 55, width: 174, x: 255, y: 515 }, type: "Button" },
	{ rect: { height: 37, width: 450, x: 20, y: 83 }, type: "TextField", value: "London" },
	{ rect: { height: 37, width: 40, x: 20, y: 200 }, type: "TextField" },
	{ identifier: "house.fill", rect: { height: 32, width: 41.5, x: 122, y: 916 }, type: "Button" },
]

describe("appFrame", () => {
	it("is the app's frame, and none when only a system alert is up", () => {
		assert.deepStrictEqual(appFrame(IOS), { height: 1000, width: 500, x: 0, y: 0 })
		assert.isUndefined(appFrame([{ label: "Open?", rect: { height: 100, width: 200, x: 10, y: 400 }, type: "Alert" }]))
	})
})

describe("parseScreenTree", () => {
	it("turns snapshot nodes into elements in screenshot pixels, without the app card or scroll bars", () => {
		const frame = { height: 1000, width: 500, x: 0, y: 0 }
		const { elements, text } = parseScreenTree(IOS, frame, SCREEN)
		assert.deepStrictEqual(
			elements.map((e) => [e.ref, e.tag, e.role, e.name, e.value, e.disabled]),
			[
				["e1", "StaticText", "statictext", "Open in “The App”?", undefined, undefined],
				["e2", "Button", "button", "Cancel", undefined, undefined],
				["e3", "Button", "button", 'Say "hi"', undefined, true],
				["e4", "TextField", "textfield", "", "London", undefined],
				["e5", "Button", "button", "house.fill", undefined, undefined],
			]
		)
		// Centre of (71, 515, 174, 55) points at 2 pixels a point.
		assert.deepStrictEqual([elements[1]?.x, elements[1]?.y, elements[1]?.w, elements[1]?.h], [316, 1085, 348, 110])
		assert.strictEqual(text, "Open in “The App”?")
	})
	it("reads Android classes, and their text once", () => {
		const { elements, text } = parseScreenTree(
			[
				{ rect: { height: 2000, width: 1000, x: 0, y: 0 }, type: "android.widget.FrameLayout" },
				{ label: "Hi", rect: { height: 42, width: 281, x: 205, y: 166 }, type: "android.widget.TextView", value: "Hi" },
				{ enabled: false, label: "Home", rect: { height: 130, width: 281, x: 39, y: 1818 }, type: "android.view.View" },
			],
			{ height: 2000, width: 1000, x: 0, y: 0 },
			SCREEN
		)
		assert.deepStrictEqual(
			elements.map((e) => [e.role, e.name, e.value, e.disabled]),
			[
				["textview", "Hi", undefined, undefined],
				["view", "Home", undefined, true],
			]
		)
		assert.strictEqual(text, "Hi")
	})
})

describe("gestureFor", () => {
	// iOS: the screenshot is 2 pixels a point.
	const FRAME = { height: 1000, width: 500, x: 0, y: 0 }
	it("taps at the point under the pixel", () => {
		assert.deepStrictEqual(gestureFor({ type: "click", x: 250, y: 500 }, SCREEN, FRAME), {
			at: { x: 125, y: 250 },
			kind: "press",
		})
	})
	it("scrolls down by swiping up, around the pointer, never past the screen", () => {
		assert.deepStrictEqual(gestureFor({ dy: 5, type: "scroll", x: 500, y: 1000 }, SCREEN, FRAME), {
			durationMs: 1000,
			from: { x: 250, y: 700 },
			kind: "swipe",
			to: { x: 250, y: 300 },
		})
		const far = gestureFor({ dy: -50, type: "scroll" }, SCREEN, FRAME)
		assert.deepStrictEqual(far && "from" in far ? [far.from.y, far.to.y] : [], [150, 850])
	})
	it("maps desktop key names and refuses keys a phone lacks", () => {
		assert.deepStrictEqual(gestureFor({ combo: "Return", type: "key" }, SCREEN, FRAME), { key: "enter", kind: "key" })
		assert.deepStrictEqual(gestureFor({ combo: "home", type: "key" }, SCREEN, FRAME), {
			button: "home",
			kind: "button",
		})
		const ctrl = gestureFor({ combo: "ctrl+a", type: "key" }, SCREEN, FRAME)
		assert.isTrue(ctrl !== undefined && "unsupported" in ctrl)
	})
	it("does nothing for a pointer move", () => {
		assert.isUndefined(gestureFor({ type: "move", x: 1, y: 1 }, SCREEN, FRAME))
	})
})

describe("pickSimulator", () => {
	const types = [
		{ identifier: "t.ipad", name: "iPad Pro", productFamily: "iPad" },
		{ identifier: "t.16", name: "iPhone 16", productFamily: "iPhone" },
		{ identifier: "t.17", name: "iPhone 17 Pro", productFamily: "iPhone" },
	]
	const runtimes = [
		{
			identifier: "r.26.5",
			isAvailable: true,
			name: "iOS 26.5",
			platform: "iOS",
			supportedDeviceTypes: types,
			version: "26.5",
		},
		{
			identifier: "r.26.10",
			isAvailable: true,
			name: "iOS 26.10",
			platform: "iOS",
			supportedDeviceTypes: types,
			version: "26.10",
		},
		{
			identifier: "r.27",
			isAvailable: false,
			name: "iOS 27.0",
			platform: "iOS",
			supportedDeviceTypes: types,
			version: "27.0",
		},
		{
			identifier: "r.tv",
			isAvailable: true,
			name: "tvOS 26.5",
			platform: "tvOS",
			supportedDeviceTypes: [],
			version: "26.5",
		},
	]
	it("defaults to the newest available iOS and its last iPhone", () => {
		assert.deepStrictEqual(pickSimulator(runtimes, {}), { runtime: "r.26.10", type: "t.17" })
	})
	it("takes a runtime and device type by name", () => {
		assert.deepStrictEqual(pickSimulator(runtimes, { runtime: "iOS 26.5", type: "iPhone 16" }), {
			runtime: "r.26.5",
			type: "t.16",
		})
	})
	it("says what is installed when the wanted runtime is not", () => {
		assert.throws(() => pickSimulator(runtimes, { runtime: "iOS 27.0" }), /installed: iOS 26.5, iOS 26.10/)
	})
})

describe("pickImage", () => {
	const abi = process.arch === "arm64" ? "arm64-v8a" : "x86_64"
	const image = (api: number, tag: string) => ({ abi, api, path: `system-images;android-${api};${tag};${abi}`, tag })
	const images = [
		image(34, "google_apis"),
		image(35, "google_apis_playstore"),
		image(35, "google_apis"),
		image(36, "android-tv"),
	]
	it("defaults to the newest phone image, Google APIs before Google Play", () => {
		assert.strictEqual(pickImage(images, undefined), `system-images;android-35;google_apis;${abi}`)
	})
	it("takes an API level, or a level and a tag", () => {
		assert.strictEqual(pickImage(images, "android-34"), `system-images;android-34;google_apis;${abi}`)
		assert.strictEqual(
			pickImage(images, "android-35;google_apis_playstore"),
			`system-images;android-35;google_apis_playstore;${abi}`
		)
	})
	it("says what is installed when nothing matches", () => {
		assert.throws(() => pickImage(images, "android-30"), /installed: system-images;android-34/)
	})
})

describe("pickDeviceType", () => {
	it("takes the newest numbered Pixel", () => {
		assert.strictEqual(pickDeviceType(["pixel_6a", "pixel_9", "pixel_10", "pixel_9_pro", "Nexus 5"]), "pixel_10")
	})
})

describe("isCredential", () => {
	it("keeps keys and tokens from the app's commands, and the rest of the environment in", () => {
		for (const name of [
			"ANTHROPIC_API_KEY",
			"GH_TOKEN",
			"AWS_SECRET_ACCESS_KEY",
			"npm_config_password",
			"GOOGLE_CREDENTIALS",
		]) {
			assert.isTrue(isCredential(name), name)
		}
		for (const name of ["PATH", "HOME", "ANDROID_HOME", "KEYCHAIN_PATH", "TOKENIZERS_PARALLELISM"]) {
			assert.isFalse(isCredential(name), name)
		}
	})
})

describe("atLeast", () => {
	it("compares agent-device versions part by part", () => {
		assert.isTrue(atLeast("0.22.7", "0.22.0"))
		assert.isTrue(atLeast("1.0.0", "0.22.0"))
		assert.isTrue(atLeast("0.22.0", "0.22.0"))
		assert.isFalse(atLeast("0.21.41", "0.22.0"))
		assert.isFalse(atLeast("0.14.7", "0.22.0"))
	})
})

describe("retriable", () => {
	it("tries a look again after the device dropped off, never a tap or keystroke", () => {
		assert.isTrue(retriable("snapshot", "error: device offline"))
		assert.isTrue(retriable("screenshot", "device 'emulator-5560' not found"))
		assert.isFalse(retriable("press", "error: device offline"))
		assert.isFalse(retriable("type", "error: device offline"))
		assert.isFalse(retriable("snapshot", "no such element"))
	})
})

describe("waitUntil", () => {
	it.live("checks until the condition holds", () =>
		Effect.gen(function* () {
			let checks = 0
			const ok = yield* waitUntil(
				Effect.sync(() => {
					checks += 1
					return checks === 3
				}),
				"1 millis",
				"1 second"
			)
			assert.deepStrictEqual([ok, checks], [true, 3])
		})
	)
	it.live("gives up once the time is over", () =>
		Effect.gen(function* () {
			assert.isFalse(yield* waitUntil(Effect.succeed(false), "5 millis", "30 millis"))
		})
	)
})

describe("devClientServer", () => {
	it("reads the dev server out of an Expo dev client link", () => {
		assert.strictEqual(
			devClientServer("myapp-dev://expo-development-client/?url=http%3A%2F%2F127.0.0.1%3A8099"),
			"http://127.0.0.1:8099"
		)
	})
	it("leaves other deep links alone", () => {
		assert.strictEqual(devClientServer("myapp://masjid/42"), undefined)
	})
})
