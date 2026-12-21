import { describe, expect, it } from "vitest"
import { combineReports, END, embedVideos, placeSection, referencedMedia, START, sharedFolder } from "../src/publish.ts"

describe("placeSection", () => {
	it("inserts above a bot footer", () => {
		const out = placeSection("Body\n\n🤖 Generated with [Claude Code](x)\n", "## Manual verification\nok")
		expect(out).toBe(`Body\n\n${START}\n## Manual verification\nok\n${END}\n\n🤖 Generated with [Claude Code](x)\n`)
	})
	it("replaces the previous section on re-runs and keeps the rest", () => {
		const first = placeSection("Body", "v1")
		const second = placeSection(`${first}\n<!-- codesmith:footer -->\nx`, "v2 $& $1")
		expect(second).toContain(`${START}\nv2 $& $1\n${END}`)
		expect(second).not.toContain("v1")
		expect(second).toContain("<!-- codesmith:footer -->")
	})
	it("appends when there is no footer", () => {
		expect(placeSection("Body", "s")).toBe(`Body\n\n${START}\ns\n${END}\n`)
	})
})

describe("referencedMedia", () => {
	it("finds ./media references once, in order", () => {
		expect(
			referencedMedia("![a](./stills/01-a.png) x ./polished.mp4\n![b](./stills/01-a.png) ./b.jpg ./notes.md")
		).toEqual(["./stills/01-a.png", "./polished.mp4", "./b.jpg"])
	})
})

describe("embedVideos", () => {
	it("embeds a video alone on its line and leaves other references", () => {
		expect(embedVideos("Walkthrough:\n\n./polished.mp4\n\nsee ./polished.mp4 here\n![a](./b.png)")).toBe(
			"Walkthrough:\n\n![Walkthrough](./polished.mp4)\n\nsee ./polished.mp4 here\n![a](./b.png)"
		)
	})
})

describe("combineReports", () => {
	it("puts each phone's report under its own heading, with media from its folder", () => {
		const ios = "## Manual verification\n\n![C1 pass](./before/c1-pass.png)\n\n![C1 pass](./c1-pass.png)\n"
		const android = "## Manual verification\n\n![C1 pass](./c1-pass.png)\n"
		expect(
			combineReports([
				{ folder: "ios", markdown: ios },
				{ folder: "android", markdown: android },
			])
		).toBe(
			"## Manual verification\n\n### iOS\n\n![C1 pass](./ios/before/c1-pass.png)\n\n![C1 pass](./ios/c1-pass.png)\n\n### Android\n\n![C1 pass](./android/c1-pass.png)"
		)
	})
})

describe("sharedFolder", () => {
	it("finds the folder holding every report", () => {
		expect(sharedFolder(["/runs/r1/ios", "/runs/r1/android"])).toBe("/runs/r1")
		expect(sharedFolder(["/runs/r1/ios"])).toBe("/runs/r1/ios")
		expect(sharedFolder(["/a/x", "/b/x"])).toBe("/")
	})
})
