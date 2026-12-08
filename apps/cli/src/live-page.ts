// The live view page (served by Live.ts). One column per run: the desktop (noVNC), or
// each phone's screen frame by frame, side by side when iOS and Android run at once. Self-contained: fonts from Google Fonts,
// no other external code. Same tokens as the walkthrough video.
import { PALETTE_CSS } from "@witness/domain"

export const LIVE_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Witness live</title>
<link rel="preconnect" href="https://fonts.googleapis.com" />
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
<link href="https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500&family=IBM+Plex+Sans:wght@400;500;600&display=swap" rel="stylesheet" />
<style>
	:root {
		${PALETTE_CSS}
	}
	* { box-sizing: border-box; }
	html, body { margin: 0; height: 100%; background: var(--ink); color: var(--paper); font: 15px/1.45 var(--sans); }
	header { display: flex; align-items: baseline; gap: 16px; padding: 14px 20px; border-bottom: 1px solid var(--hairline); }
	.brand { font: 500 15px var(--mono); }
	.meta { font: 13px var(--mono); color: var(--muted); }
	.phase { margin-left: auto; font: 13px var(--mono); color: var(--muted); text-align: right; }
	.chip { font: 500 12px var(--mono); letter-spacing: .08em; text-transform: uppercase; padding: 2px 7px; border-radius: 4px; border: 1px solid currentColor; color: var(--muted); }
	.chip.pass { color: var(--pass); } .chip.fail { color: var(--fail); } .chip.blocked { color: var(--blocked); } .chip.checking { color: var(--paper); }
	main { display: grid; grid-template-columns: minmax(0, 1fr) 380px; gap: 20px; padding: 20px; height: calc(100% - 53px); }
	.screens { display: flex; gap: 20px; align-items: flex-start; justify-content: center; min-width: 0; }
	.lane { flex: 1 1 0; min-width: 0; display: flex; flex-direction: column; align-items: center; gap: 8px; }
	.lane-head { align-self: stretch; display: flex; justify-content: space-between; align-items: center; font: 500 12px var(--mono); letter-spacing: .08em; text-transform: uppercase; color: var(--muted); }
	.screen { position: relative; border-radius: 8px; overflow: hidden; background: var(--surface); box-shadow: 0 0 0 1px var(--hairline); aspect-ratio: 16 / 9; align-self: start; width: 100%; }
	/* noVNC lite draws a 25px status bar above the desktop: crop it off. */
	.screen iframe { position: absolute; left: 0; top: -25px; width: 100%; height: calc(100% + 25px); border: 0; }
	/* A phone: its screen refreshed frame by frame, as tall as the window allows. */
	.screen.phone { aspect-ratio: 9 / 19.5; width: auto; height: calc(100vh - 140px); max-width: 100%; }
	.lane:has(.phone) { flex: 0 1 auto; }
	.screen img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain; }
	.screen .empty { position: absolute; inset: 0; display: grid; place-items: center; color: var(--muted); font: 14px var(--mono); padding: 24px; text-align: center; }
	.live { position: absolute; top: 12px; left: 12px; font: 500 12px var(--mono); letter-spacing: .1em; color: var(--paper); background: #0e0f10d9; border: 1px solid var(--hairline); border-radius: 4px; padding: 2px 8px; display: none; }
	.screen.human { box-shadow: 0 0 0 2px var(--blocked); }
	.screen.human .live { color: var(--blocked); border-color: var(--blocked); }
	.takeover { font: 500 12px var(--mono); letter-spacing: .06em; color: var(--paper); background: transparent; border: 1px solid var(--hairline); border-radius: 4px; padding: 3px 10px; cursor: pointer; }
	.takeover:hover { border-color: var(--paper); }
	.takeover:focus-visible { outline: 2px solid var(--paper); outline-offset: 2px; }
	.takeover.human { color: var(--ink); background: var(--blocked); border-color: var(--blocked); }
	.control-note { font: 13px var(--mono); color: var(--blocked); }
	.live::before { content: ""; display: inline-block; width: 7px; height: 7px; border-radius: 50%; background: var(--fail); margin-right: 7px; vertical-align: 1px; }
	aside { display: flex; flex-direction: column; min-height: 0; }
	h2 { font: 500 12px var(--mono); letter-spacing: .12em; color: var(--muted); margin: 0; padding-bottom: 10px; border-bottom: 1px solid var(--hairline); }
	.criteria { list-style: none; margin: 0 0 20px; padding: 0; }
	.criteria li { padding: 12px 0 12px 12px; border-bottom: 1px solid var(--hairline); border-left: 2px solid transparent; margin-left: -14px; }
	.criteria li.checking { border-left-color: var(--paper); }
	.criteria .row { display: flex; justify-content: space-between; align-items: center; margin-bottom: 4px; }
	.criteria .id { font: 14px var(--mono); }
	.criteria .desc { color: var(--muted); }
	.criteria li.checking .desc { color: var(--paper); }
	.criteria li.pending .id, .criteria li.pending .desc { color: var(--faint); }
	.steps { list-style: none; margin: 0; padding: 0; overflow-y: auto; flex: 1; min-height: 120px; }
	.steps li { display: grid; grid-template-columns: 64px 1fr; gap: 10px; padding: 7px 0; border-bottom: 1px solid #1d1f22; }
	.steps .t { font: 13px var(--mono); color: var(--faint); }
	.steps .tool { font: 12px var(--mono); color: var(--faint); }
	.steps .end-pass { color: var(--pass); } .steps .end-fail { color: var(--fail); } .steps .end-blocked { color: var(--blocked); }
	.empty-note { color: var(--faint); font: 13px var(--mono); padding: 10px 0; }
	@media (max-width: 900px) { main { grid-template-columns: 1fr; height: auto; } .screen.phone { height: 70vh; } .steps { max-height: 50vh; } }
	@media (prefers-reduced-motion: reduce) { * { scroll-behavior: auto !important; } }
</style>
</head>
<body>
<header>
	<span class="brand">witness</span>
	<span class="meta" id="meta">waiting for the run…</span>
	<span class="phase" id="phase"></span>
	<span class="control-note" id="control-note" role="status" hidden></span>
	<button type="button" class="takeover" id="takeover" hidden>Take over</button>
	<span class="chip" id="overall">running</span>
</header>
<main>
	<div class="screens" id="screens"></div>
	<aside>
		<h2>CRITERIA</h2>
		<ul class="criteria" id="criteria"><li class="empty-note">Planning…</li></ul>
		<h2>STEPS</h2>
		<ol class="steps" id="steps" aria-live="polite"></ol>
	</aside>
</main>
<script>
	const $ = (id) => document.getElementById(id);
	const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
	let firstAt = null;
	let mode = "";

	// A lane is one run on the page: the only one (key ""), or each phone of an iOS + Android run.
	const lanes = new Map();
	function lane(key) {
		let l = lanes.get(key);
		if (l) return l;
		const el = document.createElement("div");
		el.className = "lane";
		el.innerHTML = '<div class="lane-head"' + (key ? "" : " hidden") + '><span class="lane-name">' + esc(key) + '</span><span class="chip">running</span></div>'
			+ '<section class="screen" aria-label="' + (key ? esc(key) + " screen" : "The computer's screen") + ', live"><span class="live">LIVE</span></section>';
		$("screens").appendChild(el);
		l = { key, screen: el.querySelector(".screen"), name: el.querySelector(".lane-name"), chip: el.querySelector(".lane-head .chip"), live: el.querySelector(".live"), kind: "desktop", runDir: "", side: "", overall: "" };
		lanes.set(key, l);
		setEmpty(l, "Starting the computer…");
		return l;
	}
	const said = (l, text) => (l.key ? l.key + ": " : "") + text;

	/** Replaces the lane's stream with a note. */
	function setEmpty(l, text) {
		l.screen.querySelectorAll("iframe, img").forEach((n) => n.remove());
		l.live.style.display = "none";
		let empty = l.screen.querySelector(".empty");
		if (!empty) { empty = document.createElement("div"); empty.className = "empty"; l.screen.prepend(empty); }
		empty.textContent = text;
		empty.style.whiteSpace = "pre-line";
	}

	const criteria = new Map();
	function renderCriteria() {
		if (!criteria.size) return;
		$("criteria").innerHTML = [...criteria.values()].map((c) => {
			const done = ["pass", "fail", "blocked"].includes(c.state);
			const badge = '<span class="chip ' + (done ? c.state : c.state === "checking" ? "checking" : "") + '">' + c.state + '</span>';
			return '<li class="' + c.state + '"><div class="row"><span class="id">' + esc((c.lane ? c.lane + " · " : "") + c.id) + ' · ' + esc(c.kind) + '</span>' + badge + '</div><div class="desc">' + esc(c.description) + '</div></li>';
		}).join("");
	}
	const ckey = (l, id) => l.key + "\\u0001" + id;
	const declare = (l, c) => { if (!criteria.has(ckey(l, c.id))) criteria.set(ckey(l, c.id), { lane: l.key, id: c.id, kind: c.kind, description: c.description, state: "pending" }); renderCriteria(); };
	const setState = (l, id, state) => { const c = criteria.get(ckey(l, id)); if (c) { c.state = state; renderCriteria(); } };

	function addStep(l, step) {
		if (firstAt === null) firstAt = step.at;
		const t = Math.max(0, (step.at - firstAt) / 1000).toFixed(1);
		let text = step.label || step.tool;
		let cls = "";
		if (step.tool === "end_criterion") cls = "end-" + step.status;
		if (step.tool === "still") return;
		if (!step.label && !["page_snapshot", "console_logs", "network_errors", "app_logs"].includes(step.tool)) return;
		if (!step.label) text = step.tool.replace("_", " ");
		const li = document.createElement("li");
		li.innerHTML = '<span class="t">' + t + 's</span><span class="' + cls + (step.label ? '' : ' tool') + '">' + esc((l.key ? l.key + " · " : "") + text) + '</span>';
		const list = $("steps");
		const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 40;
		list.appendChild(li);
		if (atBottom) list.scrollTop = list.scrollHeight;
	}

	// A phone's live view answers each request with its screen as it is now: ask again once a frame shows.
	function streamPhone(l, url) {
		const img = document.createElement("img");
		img.alt = (l.key || "The phone") + "'s screen";
		let n = 0;
		const next = () => { if (img.isConnected) img.src = url + "?n=" + n++; };
		img.onload = () => { l.screen.style.aspectRatio = img.naturalWidth + " / " + img.naturalHeight; setTimeout(next, 100); };
		img.onerror = () => setTimeout(next, 1000);
		l.screen.prepend(img);
		next();
	}

	/** The header chip: running until every lane has its verdict, then the worst of them. */
	function renderOverall() {
		const all = [...lanes.values()];
		const order = ["pass", "fail", "blocked"];
		const overall = all.every((l) => l.overall) ? all.map((l) => l.overall).sort((a, b) => order.indexOf(b) - order.indexOf(a))[0] : "running";
		$("overall").textContent = overall; $("overall").className = "chip " + (overall === "running" ? "" : overall);
	}

	const PHASES = { "run.start": "resolving the change", "source": "uploading the source", "computer.created": "computer is up", "boot.source": "source in place", "boot.setup": "running setup", "boot.start": "starting the app", "boot.ok": "app is up", "plan.start": "planning", "plan.done": "checking", "execute.done": "reviewing", "verdict": "done" };

	function onEvent(e) {
		const l = lane(e.lane || "");
		if (e.type === "step") {
			const s = e.step;
			if (s.tool === "begin_criterion") setState(l, s.criterion, "checking");
			if (s.tool === "end_criterion") setState(l, s.criterion, s.status);
			return addStep(l, s);
		}
		const d = e.data || {};
		if (PHASES[e.event]) $("phase").textContent = said(l, PHASES[e.event] + (e.event === "boot.setup" && d.cmd ? " · " + d.cmd : ""));
		if (e.event === "run.start") {
			if (d.title) document.title = d.title + " · Witness live";
			if (!mode) { $("meta").textContent = (d.sha || "").slice(0, 7) + " · " + d.mode; mode = d.mode; }
			if (!l.runDir) l.runDir = d.runDir || "";
		}
		// A before/after run checks the base commit, then the change, in two computers.
		if (e.event === "state.start") {
			l.side = d.state;
			const which = l.side === "before" ? "before the change" : "the change";
			if (l.key) l.name.textContent = l.key + " · " + which;
			else $("meta").textContent = (d.sha || "").slice(0, 7) + " · " + mode + " · " + which;
			for (const c of criteria.values()) if (c.lane === l.key) c.state = "pending";
			renderCriteria();
			l.overall = ""; l.chip.textContent = "running"; l.chip.className = "chip";
			renderOverall();
			if (l.kind === "desktop") $("takeover").hidden = true;
			setEmpty(l, "Starting the computer…");
		}
		if (e.event === "computer.created" && d.liveView) {
			l.kind = d.kind || "desktop";
			l.screen.querySelectorAll(".empty").forEach((n) => n.remove());
			l.screen.classList.toggle("phone", l.kind === "phone");
			if (l.kind === "phone") streamPhone(l, d.liveView);
			else {
				liveView = d.liveView;
				const f = document.createElement("iframe");
				f.src = desktopSrc(); f.title = "The computer's desktop";
				l.screen.prepend(f);
				$("takeover").hidden = false;
			}
			l.live.style.display = "inline-block";
		}
		if (e.event === "takeover") { human = !!d.human; paused = !!d.paused; renderControl(); }
		if (e.event === "plan.done" && Array.isArray(d.criteria)) d.criteria.forEach((c) => declare(l, c));
		if (e.event === "criterion.declared") declare(l, d);
		const ended = e.event === "verdict" || e.event === "run.blocked" || e.event === "boot.blocked";
		if (ended && l.side === "before") {
			$("phase").textContent = said(l, "before recorded (" + (d.overall || "blocked") + "); booting the change");
			return;
		}
		if (ended) {
			l.overall = d.overall || "blocked";
			l.chip.textContent = l.overall; l.chip.className = "chip " + l.overall;
			renderOverall();
			if (d.message) $("phase").textContent = said(l, d.message);
			finish(l, e.event === "verdict" ? "Run finished. The computer is gone; the recording and report are in the run folder." : "The run stopped before a verdict.");
		}
	}

	// The desktop opens watching (noVNC view_only); taking over reconnects it with input on.
	// noVNC lite reads any view_only value, even "false", as on: drop the parameter instead.
	let liveView = "";
	let human = false;
	let paused = false;
	const desktopSrc = () => {
		if (!human) return liveView;
		const u = new URL(liveView);
		u.searchParams.delete("view_only");
		return u.href;
	};
	function renderControl() {
		const f = document.querySelector(".screen iframe");
		if (f && f.src !== desktopSrc()) { f.src = desktopSrc(); if (human) f.addEventListener("load", () => f.focus(), { once: true }); }
		const screen = f && f.closest(".screen");
		if (screen) {
			screen.classList.toggle("human", human);
			screen.querySelector(".live").textContent = human ? "YOU HAVE CONTROL" : "LIVE";
		}
		$("takeover").textContent = human ? "Hand back" : "Take over";
		$("takeover").classList.toggle("human", human);
		$("takeover").setAttribute("aria-pressed", String(human));
		$("control-note").hidden = !human;
		$("control-note").textContent = paused ? "the driver waits until you hand back" : "the run keeps acting too";
	}
	$("takeover").onclick = async () => {
		const res = await fetch("/takeover", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ human: !human }) }).catch(() => null);
		if (!res || !res.ok) $("phase").textContent = "could not switch control (is the run still going?)";
	};

	// The computer is torn down after the verdict: show where the evidence is instead of a dead stream.
	function finish(l, text) {
		if (l.kind === "desktop") { $("takeover").hidden = true; $("control-note").hidden = true; }
		l.screen.classList.remove("human");
		setEmpty(l, text + (l.runDir ? "\\n" + l.runDir : ""));
	}

	const source = new EventSource("/events");
	source.onmessage = (m) => onEvent(JSON.parse(m.data));
	source.onerror = () => { $("phase").textContent = "run finished (live view closed)"; for (const l of lanes.values()) l.live.style.display = "none"; $("takeover").hidden = true; source.close(); };
</script>
</body>
</html>
`
