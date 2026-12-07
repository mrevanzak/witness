// A device screen as the tester reads it: agent-device's snapshot nodes (rects in the
// device's units, inside `frame`; iOS types like `Button`, Android classes like
// `android.widget.Button`) turned into page elements in screenshot pixels, the same
// shape the desktop's page snapshot has.
import type { PageElement, PageSnapshot } from "../protocol.ts"
import type { Rect, ScreenNode } from "./agent-device.ts"

/** Scroll indicators: on every scrollable screen, never something to act on. */
const NOISE = /scroll bar/i

/** Roles a person reads rather than taps. */
const TEXT_ROLES = new Set(["statictext", "heading", "textview"])

const hasArea = (r: Rect | undefined): r is Rect => r !== undefined && r.width > 0 && r.height > 0

/**
 * The app's frame on iOS, in points: its largest Application or Window node. Undefined when
 * only a system alert shows (agent-device then snapshots just the alert).
 */
export const appFrame = (nodes: readonly ScreenNode[]): Rect | undefined =>
	nodes
		.filter((n) => /application|window/i.test(n.type ?? ""))
		.map((n) => n.rect)
		.filter(hasArea)
		.sort((a, b) => b.width * b.height - a.width * a.height)[0]

/** Turns snapshot nodes into elements (centres and sizes in screenshot pixels) and the screen's text. */
export const parseScreenTree = (
	nodes: readonly ScreenNode[],
	frame: Rect,
	screen: { readonly width: number; readonly height: number },
	maxText = 8000
): Pick<PageSnapshot, "elements" | "text"> => {
	const sx = screen.width / frame.width
	const sy = screen.height / frame.height
	const elements: PageElement[] = []
	const text: string[] = []
	for (const node of nodes) {
		const { rect } = node
		const name = node.label ?? ""
		// The full-screen app card and empty frames are not elements.
		if (
			!hasArea(rect) ||
			(rect.width >= frame.width * 0.99 && rect.height >= frame.height * 0.99) ||
			NOISE.test(name)
		) {
			continue
		}
		const tag = node.type ?? ""
		const role = (tag.split(".").at(-1) ?? "").toLowerCase()
		if (TEXT_ROLES.has(role) && name) {
			text.push(name)
		}
		if (!(name || node.value || node.identifier)) {
			continue
		}
		elements.push({
			h: Math.round(rect.height * sy),
			name: name || node.identifier || "",
			ref: `e${elements.length + 1}`,
			role,
			tag,
			w: Math.round(rect.width * sx),
			x: Math.round((rect.x - frame.x + rect.width / 2) * sx),
			y: Math.round((rect.y - frame.y + rect.height / 2) * sy),
			// Android sends a view's text as both label and value.
			...(node.value && node.value !== name ? { value: node.value } : {}),
			...(node.enabled === false ? { disabled: true } : {}),
		})
	}
	return { elements, text: text.join("\n").slice(0, maxText) }
}
