type Mode = "hide-all" | "normal";
type Fallback = "normal" | "none";
type Backend = "jev";

type SkillRouterConfig = {
	backend: Backend;
	mode: Mode;
	fallback: Fallback;
	maxSkillsPerTurn: number;
};

type UI = {
	notify(message: string, level?: "info" | "error" | "warning" | string): void;
	setStatus?(id: string, value: string | undefined): void;
	custom?(factory: (...args: any[]) => any): Promise<unknown>;
};

type SkillLike = {
	name: string;
	description?: string;
	filePath?: string;
	baseDir?: string;
	disableModelInvocation?: boolean;
};

type ExtensionContextLike = {
	mode: string;
	hasUI: boolean;
	ui: UI;
	sessionManager: {
		getBranch(): unknown[];
	};
};

type BeforeAgentStartEvent = {
	prompt?: string;
	systemPromptOptions?: {
		skills?: SkillLike[];
		sections?: Record<string, string | undefined>;
	};
};

type ExtensionAPI = {
	on(event: string, handler: (event: any, ctx: ExtensionContextLike) => unknown): void;
	registerCommand(name: string, command: { description: string; handler: (args: string, ctx: ExtensionContextLike) => unknown }): void;
	appendEntry<T>(customType: string, data: T): void;
};

type SettingItem = {
	id: string;
	label: string;
	description?: string;
	currentValue: string;
	values: string[];
};

type TypeSafeModule = {
	evaluateAll: (judge: unknown, request: unknown, options?: { signal?: AbortSignal }) => Promise<{
		ok: boolean;
		answers: Record<string, unknown>;
	}>;
	createTypeSafe: (options?: Record<string, unknown>) => unknown;
	noul: (instructions: string, criteria?: unknown) => unknown;
	authState: () => { usable: boolean; keyName?: string; verified?: boolean; lastFailure?: { message?: string } };
	describeAuth: (state?: unknown) => { level: "ok" | "warning" | "error"; text: string };
};

const DEFAULT_CONFIG: SkillRouterConfig = {
	backend: "jev",
	mode: "hide-all",
	fallback: "normal",
	maxSkillsPerTurn: 2,
};

const STATE_TYPE = "skill-router-config";
const STATUS_ID = "skill-router";
const ROUTING_TIMEOUT_MS = 5_000;

let config: SkillRouterConfig = { ...DEFAULT_CONFIG };
let lastSkills: SkillLike[] = [];
let lastSelected: SkillLike[] = [];
let lastAuthText = "not checked";
let lastAuthLevel: "ok" | "warning" | "error" = "warning";
let lastBehaviour = "normal skill discovery";
let warnedThisSession = false;
let typesafeClient: unknown;
let typesafeModulePromise: Promise<TypeSafeModule | undefined> | undefined;
let typesafeLoadFailure: string | undefined;

async function loadTypeSafe(): Promise<TypeSafeModule | undefined> {
	if (!typesafeModulePromise) {
		typesafeModulePromise = importEsm("pi-typesafe")
			.then((mod: Partial<TypeSafeModule>) => {
				if (!mod.evaluateAll || !mod.createTypeSafe || !mod.noul || !mod.authState || !mod.describeAuth) {
					typesafeLoadFailure = "pi-typesafe loaded, but its API is not compatible with Skill Router";
					return undefined;
				}
				typesafeLoadFailure = undefined;
				return mod as TypeSafeModule;
			})
			.catch((error: unknown) => {
				typesafeLoadFailure = error instanceof Error ? error.message : String(error);
				return undefined;
			});
	}
	return typesafeModulePromise;
}

function importEsm(specifier: string): Promise<any> {
	return import(specifier);
}

function normaliseMode(value: string | undefined): Mode | undefined {
	return value === "hide-all" || value === "normal" ? value : undefined;
}

function normaliseFallback(value: string | undefined): Fallback | undefined {
	return value === "normal" || value === "none" ? value : undefined;
}

function normaliseConfig(value: any): SkillRouterConfig | undefined {
	const mode = normaliseMode(value?.mode);
	const fallback = normaliseFallback(value?.fallback);
	const maxSkillsPerTurn = Number(value?.maxSkillsPerTurn);
	if (!mode || !fallback || !Number.isSafeInteger(maxSkillsPerTurn) || maxSkillsPerTurn < 0 || maxSkillsPerTurn > 8) return undefined;
	return { backend: "jev", mode, fallback, maxSkillsPerTurn };
}

async function restoreFromBranch(ctx: ExtensionContextLike) {
	let restored: SkillRouterConfig | undefined;
	for (const entry of ctx.sessionManager.getBranch() as Array<any>) {
		if (entry?.type === "custom" && entry.customType === STATE_TYPE && entry.data) restored = normaliseConfig(entry.data) ?? restored;
	}
	config = restored ?? { ...DEFAULT_CONFIG };
	lastSelected = [];
	await updateAuthStatus(ctx, false);
	updateStatus(ctx);
}

function persist(pi: ExtensionAPI) {
	pi.appendEntry<SkillRouterConfig>(STATE_TYPE, config);
}

async function updateAuthStatus(ctx: ExtensionContextLike, notify: boolean) {
	const mod = await loadTypeSafe();
	if (!mod) {
		lastAuthLevel = "error";
		lastAuthText = typesafeLoadFailure ? `cannot load pi-typesafe API: ${typesafeLoadFailure}` : "cannot load pi-typesafe API";
		if (notify && !warnedThisSession && ctx.hasUI) {
			ctx.ui.notify(`Skill Router: cannot load the pi-typesafe API from this extension context; using normal skill discovery. ${lastAuthText}`, "warning");
			warnedThisSession = true;
		}
		return;
	}
	const state = mod.authState();
	const report = mod.describeAuth(state);
	lastAuthLevel = report.level;
	lastAuthText = report.text;
	if ((!state.usable || report.level === "error") && notify && !warnedThisSession && ctx.hasUI) {
		ctx.ui.notify(`Skill Router: TypeSafe is not configured; using normal skill discovery. Fix: run /typesafe login with a TypeSafe API key, then /skill-router status. ${report.text}`, "warning");
		warnedThisSession = true;
	}
}

function statusText(): string {
	const selected = lastSelected.length ? lastSelected.map((skill) => skill.name).join(", ") : "none";
	return [
		"Skill Router: enabled",
		`Mode: ${config.mode}`,
		"Backend: pi-typesafe / Jev",
		`TypeSafe auth: ${lastAuthText}`,
		`Fallback: ${config.fallback}`,
		`Max skills per turn: ${config.maxSkillsPerTurn}`,
		`Known skills: ${lastSkills.length}`,
		`Selected this turn: ${selected}`,
		`Current behaviour: ${lastBehaviour}`,
	].join("\n");
}

function statusLine(): string {
	if (config.mode === "normal") return "skill router: normal";
	if (lastAuthLevel === "error") return "skill router: fallback";
	return lastSelected.length ? `skill router: ${lastSelected.map((skill) => skill.name).join(", ")}` : "skill router: none";
}

function updateStatus(ctx: ExtensionContextLike) {
	ctx.ui.setStatus?.(STATUS_ID, statusLine());
}

function fallbackSkills(event: BeforeAgentStartEvent, originalSkills: SkillLike[]) {
	lastSelected = [];
	if (config.fallback === "normal") {
		lastBehaviour = "normal skill discovery";
		event.systemPromptOptions!.skills = originalSkills;
	} else {
		lastBehaviour = "skills hidden by fallback=none";
		event.systemPromptOptions!.skills = [];
	}
}

function probabilityOf(answer: any): number {
	if (typeof answer?.probability === "number") return answer.probability;
	if (typeof answer?.noul === "number") return answer.noul;
	if (typeof answer?.p === "number") return answer.p;
	if (typeof answer?.answer === "number") return answer.answer;
	if (typeof answer?.value === "number") return answer.value;
	return 0;
}

async function evaluateWithDeadline(mod: TypeSafeModule, client: unknown, request: unknown) {
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(() => {
			reject(new Error("TypeSafe routing timed out."));
			controller.abort();
		}, ROUTING_TIMEOUT_MS);
	});
	try {
		return await Promise.race([mod.evaluateAll(client, request, { signal: controller.signal }), deadline]);
	} finally {
		clearTimeout(timer);
	}
}

async function routeSkills(event: BeforeAgentStartEvent, ctx: ExtensionContextLike) {
	const options = event.systemPromptOptions;
	if (!options) return;
	const originalSkills = Array.isArray(options.skills) ? options.skills : [];
	lastSkills = originalSkills;

	if (config.mode === "normal") {
		lastSelected = [];
		lastBehaviour = "normal skill discovery";
		updateStatus(ctx);
		return;
	}

	const mod = await loadTypeSafe();
	if (!mod || !mod.authState().usable) {
		await updateAuthStatus(ctx, true);
		fallbackSkills(event, originalSkills);
		updateStatus(ctx);
		return;
	}

	const prompt = event.prompt ?? "";
	const candidates = originalSkills.filter((skill) => !skill.disableModelInvocation);
	if (!candidates.length || config.maxSkillsPerTurn === 0) {
		lastSelected = [];
		lastBehaviour = "skills hidden; no candidates";
		options.skills = [];
		updateStatus(ctx);
		return;
	}

	try {
		if (!typesafeClient) typesafeClient = mod.createTypeSafe({ maxRequests: 20 });
		const questions: Record<string, unknown> = {};
		for (const [index, skill] of candidates.entries()) {
			questions[`skill_${index}`] = mod.noul(`Should the agent use the skill named ${JSON.stringify(skill.name)} for this user turn? Criteria for true: the user's request would benefit from this skill's instructions or workflow. Criteria for false: the skill is unrelated, merely adjacent, or unnecessary.`);
		}
		const answer = await evaluateWithDeadline(mod, typesafeClient, {
			state: {
				userTurn: prompt,
				skills: candidates.map((skill, index) => ({ id: `skill_${index}`, name: skill.name, description: skill.description ?? "" })),
			},
			questions,
		});

		if (!answer.ok) {
			await updateAuthStatus(ctx, true);
			fallbackSkills(event, originalSkills);
			updateStatus(ctx);
			return;
		}

		const ranked = candidates
			.map((skill, index) => ({ skill, p: probabilityOf(answer.answers?.[`skill_${index}`]) }))
			.filter((item) => item.p >= 0.5)
			.sort((a, b) => b.p - a.p || a.skill.name.localeCompare(b.skill.name));
		lastSelected = ranked.slice(0, config.maxSkillsPerTurn).map((item) => item.skill);
		options.skills = lastSelected;
		lastBehaviour = lastSelected.length ? "routed skills only" : "skills hidden; Jev selected none";
	} catch (error) {
		await updateAuthStatus(ctx, true);
		fallbackSkills(event, originalSkills);
		const message = error instanceof Error ? error.message : String(error);
		if (ctx.hasUI) ctx.ui.notify(`Skill Router: Jev routing failed; using ${config.fallback} fallback. Fix: run /typesafe status to check authentication and budget, then /skill-router status. ${message}`, "warning");
	} finally {
		updateStatus(ctx);
	}
}

function listText(): string {
	if (!lastSkills.length) return "Skill Router has not seen any skills in this session yet.";
	return lastSkills.map((skill) => `- ${skill.name}: ${skill.description ?? ""}`).join("\n");
}

function selectedText(): string {
	if (!lastSelected.length) return "No skills selected for the last turn.";
	return lastSelected.map((skill) => `- ${skill.name}: ${skill.description ?? ""}`).join("\n");
}

async function setFromArgs(pi: ExtensionAPI, args: string, ctx: ExtensionContextLike): Promise<boolean> {
	const parts = args.trim().split(/\s+/).filter(Boolean);
	if (parts.length === 0) return false;
	const [command, value] = parts;
	if (command === "status") {
		await updateAuthStatus(ctx, false);
		ctx.ui.notify(statusText(), lastAuthLevel === "error" ? "warning" : "info");
		return true;
	}
	if (command === "list") {
		ctx.ui.notify(listText(), "info");
		return true;
	}
	if (command === "selected") {
		ctx.ui.notify(selectedText(), "info");
		return true;
	}
	if (command === "mode") {
		const mode = normaliseMode(value);
		if (!mode) {
			ctx.ui.notify("Usage: /skill-router mode [hide-all|normal]", "error");
			return true;
		}
		config = { ...config, mode };
		persist(pi);
		updateStatus(ctx);
		ctx.ui.notify(`Skill Router mode: ${mode}`, "info");
		return true;
	}
	if (command === "fallback") {
		const fallback = normaliseFallback(value);
		if (!fallback) {
			ctx.ui.notify("Usage: /skill-router fallback [normal|none]", "error");
			return true;
		}
		config = { ...config, fallback };
		persist(pi);
		ctx.ui.notify(`Skill Router fallback: ${fallback}`, "info");
		return true;
	}
	if (command === "max") {
		const maxSkillsPerTurn = Number(value);
		if (!Number.isSafeInteger(maxSkillsPerTurn) || maxSkillsPerTurn < 0 || maxSkillsPerTurn > 8) {
			ctx.ui.notify("Usage: /skill-router max <0-8>", "error");
			return true;
		}
		config = { ...config, maxSkillsPerTurn };
		persist(pi);
		ctx.ui.notify(`Skill Router max skills per turn: ${maxSkillsPerTurn}`, "info");
		return true;
	}
	if (command === "rescan") {
		lastSkills = [];
		lastSelected = [];
		ctx.ui.notify("Skill Router will use the host skill list on the next turn.", "info");
		return true;
	}
	ctx.ui.notify("Usage: /skill-router [status|list|selected|mode hide-all|normal|fallback normal|none|max <0-8>|rescan]", "error");
	return true;
}

function loadUiModules(): { Container: any; SettingsList: any; getSettingsListTheme: () => any } | undefined {
	const req = typeof require === "function" ? require : undefined;
	if (!req) return undefined;
	try {
		const tui = req("@earendil-works/pi-tui");
		let getSettingsListTheme: (() => any) | undefined;
		for (const hostPackage of ["@bastani/atomic", "@earendil-works/pi-coding-agent", "@oh-my-pi/pi-coding-agent"]) {
			try {
				getSettingsListTheme = req(hostPackage).getSettingsListTheme;
				if (getSettingsListTheme) break;
			} catch {}
		}
		if (!tui.Container || !tui.SettingsList || !getSettingsListTheme) return undefined;
		return { Container: tui.Container, SettingsList: tui.SettingsList, getSettingsListTheme };
	} catch {
		return undefined;
	}
}

async function openSettings(pi: ExtensionAPI, ctx: ExtensionContextLike) {
	if (ctx.mode !== "tui" || !ctx.ui.custom) {
		ctx.ui.notify(statusText(), "info");
		return;
	}
	const modules = loadUiModules();
	if (!modules) {
		ctx.ui.notify("Skill Router UI is unavailable in this runtime", "error");
		return;
	}
	const { Container, SettingsList, getSettingsListTheme } = modules;
	const items: SettingItem[] = [
		{ id: "mode", label: "Skill routing", description: "Hide skills unless Jev selects them", currentValue: config.mode, values: ["hide-all", "normal"] },
		{ id: "fallback", label: "Fallback", description: "Behaviour when TypeSafe is unavailable", currentValue: config.fallback, values: ["normal", "none"] },
		{ id: "max", label: "Max skills per turn", description: "Upper bound injected after routing", currentValue: String(config.maxSkillsPerTurn), values: ["0", "1", "2", "3", "4", "5", "6", "7", "8"] },
	];
	await ctx.ui.custom((tui: any, theme: any, _kb: any, done: (value: unknown) => void) => {
		const container = new Container();
		container.addChild({
			render() {
				return [theme.fg("accent", theme.bold("Skill Router")), `TypeSafe auth: ${lastAuthText}`, ""];
			},
			invalidate() {},
		});
		const settingsList = new SettingsList(items, 6, getSettingsListTheme(), (id: string, newValue: string) => {
			if (id === "mode") config = { ...config, mode: normaliseMode(newValue) ?? config.mode };
			if (id === "fallback") config = { ...config, fallback: normaliseFallback(newValue) ?? config.fallback };
			if (id === "max") config = { ...config, maxSkillsPerTurn: Number(newValue) };
			persist(pi);
			updateStatus(ctx);
		}, () => done(undefined));
		container.addChild(settingsList);
		return {
			render: (width: number) => container.render(width),
			invalidate: () => container.invalidate(),
			handleInput: (data: string) => {
				settingsList.handleInput?.(data);
				tui.requestRender();
			},
		};
	});
}

export default function skillRouter(pi: ExtensionAPI) {
	pi.on("session_start", async (_event, ctx) => {
		warnedThisSession = false;
		await restoreFromBranch(ctx);
		await updateAuthStatus(ctx, true);
		updateStatus(ctx);
	});
	pi.on("session_tree", (_event, ctx) => restoreFromBranch(ctx));
	pi.on("before_agent_start", routeSkills);

	pi.registerCommand("skill-router", {
		description: "Route visible skills with pi-typesafe/Jev",
		handler: async (args, ctx) => {
			if (await setFromArgs(pi, args, ctx)) return;
			await openSettings(pi, ctx);
		},
	});
}
