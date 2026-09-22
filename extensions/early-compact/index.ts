type Profile = "aggressive" | "balanced" | "relaxed" | "custom" | "native";

type EarlyCompactConfig = {
	profile: Profile;
	compactAtTokens?: number;
};

type ContextUsage = {
	tokens: number | null;
	contextWindow: number;
	percent: number | null;
};

type ModelLike = {
	provider?: string;
	id?: string;
	contextWindow?: number;
	maxTokens?: number;
};

type UI = {
	notify(message: string, level?: "info" | "error" | "warning" | string): void;
	setStatus?(id: string, value: string | undefined): void;
	custom?(factory: (...args: any[]) => any): Promise<unknown>;
};

type ExtensionContextLike = {
	mode: string;
	hasUI: boolean;
	ui: UI;
	model?: ModelLike;
	getContextUsage(): ContextUsage | undefined;
	compact(options?: {
		customInstructions?: string;
		compression_ratio?: number;
		preserve_recent?: number;
		onComplete?: (result: unknown) => void;
		onError?: (error: Error) => void;
	}): void;
	sessionManager: {
		getBranch(): unknown[];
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

const PRESETS: Record<Exclude<Profile, "custom" | "native">, number> = {
	aggressive: 64_000,
	balanced: 120_000,
	relaxed: 200_000,
};

const DEFAULT_CONFIG: EarlyCompactConfig = { profile: "balanced" };
const STATE_TYPE = "early-compact-config";
const STATUS_ID = "early-compact";
const DEFAULT_RESERVE_TOKENS = 16_384;
const MIN_TRIGGER_TOKENS = 8_000;

let config: EarlyCompactConfig = { ...DEFAULT_CONFIG };
let compactInFlight = false;
let lastTriggeredAtTokens: number | undefined;

function normaliseProfile(value: string | undefined): Profile | undefined {
	if (value === "aggressive" || value === "balanced" || value === "relaxed" || value === "custom" || value === "native") {
		return value;
	}
	return undefined;
}

function requestedThreshold(cfg: EarlyCompactConfig): number | undefined {
	if (cfg.profile === "native") return undefined;
	if (cfg.profile === "custom") return Number.isSafeInteger(cfg.compactAtTokens) && cfg.compactAtTokens! > 0 ? cfg.compactAtTokens : undefined;
	return PRESETS[cfg.profile];
}

function modelContextWindow(ctx: ExtensionContextLike, usage?: ContextUsage): number | undefined {
	const fromUsage = usage?.contextWindow;
	const fromModel = ctx.model?.contextWindow;
	const value = typeof fromUsage === "number" && fromUsage > 0 ? fromUsage : fromModel;
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

function reserveTokens(contextWindow: number, model?: ModelLike): number {
	const outputCap = typeof model?.maxTokens === "number" && model.maxTokens > 0 ? model.maxTokens : 0;
	const proportional = Math.floor(contextWindow * 0.08);
	return Math.min(Math.max(DEFAULT_RESERVE_TOKENS, proportional, outputCap), Math.max(0, contextWindow - MIN_TRIGGER_TOKENS));
}

function effectiveThreshold(ctx: ExtensionContextLike, usage?: ContextUsage): { requested?: number; effective?: number; contextWindow?: number; reserve?: number } {
	const requested = requestedThreshold(config);
	if (requested === undefined) return {};
	const contextWindow = modelContextWindow(ctx, usage);
	if (contextWindow === undefined) return { requested };
	const reserve = reserveTokens(contextWindow, ctx.model);
	const nativeTrigger = Math.max(MIN_TRIGGER_TOKENS, contextWindow - reserve);
	return {
		requested,
		effective: Math.min(requested, nativeTrigger),
		contextWindow,
		reserve,
	};
}

function formatTokens(tokens: number | undefined): string {
	if (tokens === undefined) return "unknown";
	if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(tokens % 1_000_000 === 0 ? 0 : 1)}M`;
	return `${Math.round(tokens / 1_000)}k`;
}

function statusText(ctx: ExtensionContextLike): string {
	if (config.profile === "native") return "early compact: native";
	const threshold = effectiveThreshold(ctx, ctx.getContextUsage());
	const profile = config.profile === "custom" ? `custom ${formatTokens(config.compactAtTokens)}` : config.profile;
	return `early compact: ${profile} @ ${formatTokens(threshold.effective ?? threshold.requested)}`;
}

function updateStatus(ctx: ExtensionContextLike) {
	ctx.ui.setStatus?.(STATUS_ID, statusText(ctx));
}

function restoreFromBranch(ctx: ExtensionContextLike) {
	let restored: EarlyCompactConfig | undefined;
	for (const entry of ctx.sessionManager.getBranch() as Array<any>) {
		if (entry?.type === "custom" && entry.customType === STATE_TYPE && entry.data) {
			const profile = normaliseProfile(entry.data.profile);
			if (profile) restored = { profile, compactAtTokens: entry.data.compactAtTokens };
		}
	}
	config = restored ?? { ...DEFAULT_CONFIG };
	lastTriggeredAtTokens = undefined;
	updateStatus(ctx);
}

function persist(pi: ExtensionAPI) {
	pi.appendEntry<EarlyCompactConfig>(STATE_TYPE, config);
}

function maybeTrigger(ctx: ExtensionContextLike) {
	if (compactInFlight || config.profile === "native") return;
	const usage = ctx.getContextUsage();
	const currentTokens = usage?.tokens;
	if (typeof currentTokens !== "number") return;

	const { effective } = effectiveThreshold(ctx, usage);
	if (effective === undefined) return;
	if (currentTokens < Math.floor(effective * 0.9)) lastTriggeredAtTokens = undefined;
	if (currentTokens < effective) return;
	if (lastTriggeredAtTokens !== undefined && currentTokens <= lastTriggeredAtTokens + 2_000) return;

	compactInFlight = true;
	lastTriggeredAtTokens = currentTokens;
	ctx.compact({
		onComplete: () => {
			compactInFlight = false;
			lastTriggeredAtTokens = undefined;
			updateStatus(ctx);
		},
		onError: (error) => {
			compactInFlight = false;
			if (ctx.hasUI) ctx.ui.notify(`Early Compact failed: ${error.message}`, "error");
			updateStatus(ctx);
		},
	});
}

function loadUiModules(): { Container: any; SettingsList: any; getSettingsListTheme: () => any } | undefined {
	const req = typeof require === "function" ? require : undefined;
	if (!req) return undefined;
	try {
		const tui = req("@earendil-works/pi-tui");
		let getSettingsListTheme: (() => any) | undefined;
		for (const hostPackage of ["@bastani/atomic", "@earendil-works/pi-coding-agent"]) {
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
		ctx.ui.notify(statusText(ctx), "info");
		return;
	}
	const modules = loadUiModules();
	if (!modules) {
		ctx.ui.notify("Early Compact UI is unavailable in this runtime", "error");
		return;
	}
	const { Container, SettingsList, getSettingsListTheme } = modules;
	const items: SettingItem[] = [
		{
			id: "profile",
			label: "Early compaction",
			description: "Absolute working-context ceiling before native compaction",
			currentValue: config.profile,
			values: ["aggressive", "balanced", "relaxed", "custom", "native"],
		},
	];

	await ctx.ui.custom((tui: any, theme: any, _kb: any, done: (value: unknown) => void) => {
		const container = new Container();
		container.addChild({
			render() {
				return [theme.fg("accent", theme.bold("Early Compact")), ""];
			},
			invalidate() {},
		});
		const settingsList = new SettingsList(
			items,
			5,
			getSettingsListTheme(),
			(_id: string, newValue: string) => {
				const profile = normaliseProfile(newValue);
				if (!profile) return;
				config = profile === "custom" && !config.compactAtTokens ? { profile, compactAtTokens: 150_000 } : { ...config, profile };
				persist(pi);
				updateStatus(ctx);
			},
			() => done(undefined),
		);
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

function setFromArgs(pi: ExtensionAPI, args: string, ctx: ExtensionContextLike): boolean {
	const parts = args.trim().split(/\s+/).filter(Boolean);
	if (parts.length === 0) return false;
	if (parts[0] === "status") {
		ctx.ui.notify(statusText(ctx), "info");
		return true;
	}
	const profile = normaliseProfile(parts[0]);
	if (!profile) {
		ctx.ui.notify("Usage: /early-compact [aggressive|balanced|relaxed|native|custom <tokens>|status]", "error");
		return true;
	}
	if (profile === "custom") {
		const compactAtTokens = Number(parts[1]);
		if (!Number.isSafeInteger(compactAtTokens) || compactAtTokens < MIN_TRIGGER_TOKENS) {
			ctx.ui.notify("Custom compactAtTokens must be an integer of at least 8000", "error");
			return true;
		}
		config = { profile, compactAtTokens };
	} else {
		config = { profile };
	}
	persist(pi);
	updateStatus(ctx);
	ctx.ui.notify(statusText(ctx), "info");
	return true;
}

export default function earlyCompact(pi: ExtensionAPI) {
	pi.on("session_start", (_event, ctx) => restoreFromBranch(ctx));
	pi.on("session_tree", (_event, ctx) => restoreFromBranch(ctx));
	pi.on("model_select", (_event, ctx) => updateStatus(ctx));
	pi.on("agent_settled", (_event, ctx) => maybeTrigger(ctx));

	pi.registerCommand("early-compact", {
		description: "Configure absolute-threshold native compaction",
		handler: async (args, ctx) => {
			if (setFromArgs(pi, args, ctx)) return;
			await openSettings(pi, ctx);
		},
	});
}
