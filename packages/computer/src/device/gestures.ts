// The desktop's mouse-and-keyboard actions as touch gestures on a phone: a click
// is a tap, a right click a long press, a drag a slow swipe, a wheel scroll a
// swipe the other way. Coordinates arrive in screenshot pixels and leave in the
// device's units (`frame`: points on iOS, pixels on Android), as agent-device takes them.
import type { Action } from "../protocol.ts"
import type { Rect } from "./agent-device.ts"

/** Keys a phone's keyboard has besides text; each platform presses them its own way. */
export type Key =
	| "backspace"
	| "enter"
	| "escape"
	| "space"
	| "tab"
	| "arrow-up"
	| "arrow-down"
	| "arrow-left"
	| "arrow-right"

type Point = { readonly x: number; readonly y: number }

/** One thing to do on the device. */
export type Gesture =
	| { readonly kind: "press"; readonly at: Point; readonly doubleTap?: true }
	| { readonly kind: "longPress"; readonly at: Point; readonly durationMs: number }
	| { readonly kind: "swipe"; readonly from: Point; readonly to: Point; readonly durationMs: number }
	| { readonly kind: "type"; readonly text: string }
	| { readonly kind: "button"; readonly button: "home" | "back" | "appSwitch" }
	| { readonly kind: "key"; readonly key: Key }

/** xdotool key names the desktop tester uses, as phone keys. */
const KEYS: Record<string, Key> = {
	backspace: "backspace",
	down: "arrow-down",
	enter: "enter",
	escape: "escape",
	kp_enter: "enter",
	left: "arrow-left",
	return: "enter",
	right: "arrow-right",
	space: "space",
	tab: "tab",
	up: "arrow-up",
}
/** Hardware buttons, pressed with `key home` and the like. */
const BUTTONS = new Set(["home", "back", "appSwitch"] as const)
const isButton = (s: string): s is "home" | "back" | "appSwitch" => BUTTONS.has(s as "home")

/** Screen share one wheel click scrolls; a swipe never travels more than SWIPE_MAX of the screen. */
const WHEEL_STEP = 0.08
const SWIPE_MAX = 0.7

const clamp01 = (v: number) => Math.max(0, Math.min(1, v))

/** The gesture for `action` on a screenshot of `screen` pixels showing `frame`, or a reason it has no touch equivalent. */
export const gestureFor = (
	action: Exclude<Action, { type: "wait" }>,
	screen: { readonly width: number; readonly height: number },
	frame: Rect
): Gesture | { readonly unsupported: string } | undefined => {
	/** A point given as fractions of the screen, in device units. */
	const at = (x: number, y: number): Point => ({
		x: Math.round(frame.x + clamp01(x) * frame.width),
		y: Math.round(frame.y + clamp01(y) * frame.height),
	})
	const fx = (v: number) => v / screen.width
	const fy = (v: number) => v / screen.height
	switch (action.type) {
		case "move":
			return undefined
		case "click":
			return { at: at(fx(action.x), fy(action.y)), kind: "press" }
		case "double_click":
			return { at: at(fx(action.x), fy(action.y)), doubleTap: true, kind: "press" }
		case "right_click":
			return { at: at(fx(action.x), fy(action.y)), durationMs: 800, kind: "longPress" }
		case "drag":
			return {
				durationMs: 800,
				from: at(fx(action.x), fy(action.y)),
				kind: "swipe",
				to: at(fx(action.to_x), fy(action.to_y)),
			}
		case "scroll": {
			const x = action.x === undefined ? 0.5 : fx(action.x)
			const y = action.y === undefined ? 0.5 : fy(action.y)
			const dy = action.dy ?? 0
			const dx = action.dx ?? 0
			if (!(dy || dx)) {
				return undefined
			}
			// Content moves with the finger, so scrolling down is a swipe up.
			const travel = (n: number) => Math.sign(n) * Math.min(SWIPE_MAX, Math.abs(n) * WHEEL_STEP)
			const tx = travel(dx)
			const ty = travel(dy)
			// A faster swipe is dropped by an Android emulator short on memory.
			return {
				durationMs: 1000,
				from: at(x + tx / 2, y + ty / 2),
				kind: "swipe",
				to: at(x - tx / 2, y - ty / 2),
			}
		}
		case "type":
			return { kind: "type", text: action.text }
		case "key": {
			const combo = action.combo.trim()
			if (isButton(combo)) {
				return { button: combo, kind: "button" }
			}
			const key = KEYS[combo.toLowerCase()]
			return key
				? { key, kind: "key" }
				: {
						unsupported: `the phone has no key ${JSON.stringify(combo)}; use one of ${[...new Set(Object.values(KEYS)), ...BUTTONS].join(", ")}`,
					}
		}
	}
}
