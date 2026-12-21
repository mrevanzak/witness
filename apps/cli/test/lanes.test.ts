import { parseWitnessConfig } from "@witness/domain"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { laneProblem } from "../src/lanes.ts"

const device = (platform: string, port: number | string) =>
	Effect.runSync(
		parseWitnessConfig(`device: { platform: ${platform}, app: /tmp/App }
start: npx expo start --dev-client --port ${port}
health: http://127.0.0.1:${port}/status
url: exp+my-app://expo-development-client/?url=http%3A%2F%2F127.0.0.1%3A${port}
`)
	)
const web = Effect.runSync(parseWitnessConfig("start: npm start\nurl: http://localhost:3000\n"))

describe("lanes", () => {
	it("runs an iOS and an Android config with their own dev servers side by side", () => {
		expect(laneProblem(device("ios", 8099), device("android", 8098))).toBeUndefined()
	})
	it("needs a device app in both configs", () => {
		expect(laneProblem(device("ios", 8099), web)).toMatch(/both configs need a `device`/)
	})
	it("refuses two configs for the same platform", () => {
		expect(laneProblem(device("ios", 8099), device("ios", 8098))).toMatch(/both configs are for ios/)
	})
	it("refuses two dev servers on one port, since they start at once", () => {
		expect(laneProblem(device("ios", 8099), device("android", 8099))).toMatch(/its own port/)
	})
	it("runs two configs on $WITNESS_PORT, as each run gets its own", () => {
		expect(laneProblem(device("ios", "$WITNESS_PORT"), device("android", "$WITNESS_PORT"))).toBeUndefined()
	})
})
