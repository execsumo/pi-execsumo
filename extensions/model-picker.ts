import { type Api, type Model, modelsAreEqual } from "@earendil-works/pi-ai";
import {
	DynamicBorder,
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
	type KeybindingsManager,
	SettingsManager,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import {
	Container,
	type Focusable,
	fuzzyFilter,
	Input,
	Key,
	Spacer,
	Text,
	type TUI,
} from "@earendil-works/pi-tui";

interface ModelItem {
	provider: string;
	id: string;
	model: Model<Api>;
}

interface DefaultModelReference {
	provider: string;
	id: string;
}

interface PickerSelection {
	model: Model<Api>;
	persist: boolean;
}

const MAX_VISIBLE_MODELS = 10;
const REFRESH_TIMEOUT_MS = 15_000;

function formatKeyList(keys: string[]): string {
	return keys
		.map((key) =>
			key
				.split("+")
				.map((part) => {
					const label = process.platform === "darwin" && part.toLowerCase() === "alt" ? "option" : part;
					return label.charAt(0).toUpperCase() + label.slice(1);
				})
				.join("+"),
		)
		.join("/");
}

function getSearchText(item: ModelItem, isDefault: boolean): string {
	const name = item.model.name ? ` ${item.model.name}` : "";
	const defaultText = isDefault ? " default" : "";
	return `${item.provider} ${item.provider}/${item.id} ${item.provider} ${item.id}${name}${defaultText}`;
}

function isDefaultSearch(query: string): boolean {
	const normalized = query.trim().toLowerCase();
	return normalized.length > 0 && "default".startsWith(normalized);
}

class ModelPickerComponent extends Container implements Focusable {
	readonly capturesViewportInput = true;

	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly keybindings: KeybindingsManager;
	private readonly ctx: ExtensionContext;
	private readonly defaultModel?: DefaultModelReference;
	private readonly onDone: (selection: PickerSelection | null) => void;

	private readonly searchInput: Input;
	private readonly listContainer: Container;
	private readonly scopeText?: Text;
	private readonly scopeHintText?: Text;

	private readonly refreshAbortController = new AbortController();
	private refreshTimeout?: ReturnType<typeof setTimeout>;
	private closed = false;

	private allModels: ModelItem[] = [];
	private scopedModelItems: ModelItem[] = [];
	private activeModels: ModelItem[] = [];
	private filteredModels: ModelItem[] = [];
	private selectedIndex = 0;
	private scope: "all" | "scoped";

	private errorMessage?: string;
	private refreshStatusMessage = "Refreshing model catalogs…";
	private refreshStatusSuccess = false;

	private _focused = false;
	get focused(): boolean {
		return this._focused;
	}
	set focused(value: boolean) {
		this._focused = value;
		this.searchInput.focused = value;
	}

	constructor(
		tui: TUI,
		theme: Theme,
		keybindings: KeybindingsManager,
		ctx: ExtensionContext,
		defaultModel: DefaultModelReference | undefined,
		onDone: (selection: PickerSelection | null) => void,
	) {
		super();
		this.tui = tui;
		this.theme = theme;
		this.keybindings = keybindings;
		this.ctx = ctx;
		this.defaultModel = defaultModel;
		this.onDone = onDone;
		this.scope = ctx.scopedModels.length > 0 ? "scoped" : "all";

		const borderColor = (str: string) => this.theme.fg("border", str);
		this.addChild(new DynamicBorder(borderColor));
		this.addChild(new Spacer(1));

		if (ctx.scopedModels.length > 0) {
			this.scopeText = new Text(this.getScopeText(), 0, 0);
			this.addChild(this.scopeText);
			this.scopeHintText = new Text(this.getScopeHintText(), 0, 0);
			this.addChild(this.scopeHintText);
		} else {
			this.addChild(
				new Text(
					this.theme.fg("warning", "Only showing models from configured providers. Use /login to add providers."),
					0,
					0,
				),
			);
		}

		this.addChild(new Spacer(1));

		this.searchInput = new Input();
		this.searchInput.onSubmit = () => {
			const selected = this.filteredModels[this.selectedIndex];
			if (selected) {
				this.finish({ model: selected.model, persist: false });
			}
		};
		this.addChild(this.searchInput);
		this.addChild(new Spacer(1));

		this.listContainer = new Container();
		this.addChild(this.listContainer);
		this.addChild(new Spacer(1));

		const confirmKey = formatKeyList(this.keybindings.getKeys("tui.select.confirm"));
		const saveKey = formatKeyList(this.keybindings.getKeys("app.models.save"));
		const cancelKey = formatKeyList(this.keybindings.getKeys("tui.select.cancel"));
		this.addChild(
			new Text(
				this.theme.fg("dim", `  ${confirmKey} to select · ${saveKey} to set as default · ${cancelKey} to cancel`),
				0,
				0,
			),
		);

		this.addChild(new DynamicBorder(borderColor));

		this.loadModelsFromRegistry();
		this.updateList();
		this.tui.requestRender();
		void this.refreshModels();
	}

	private isDefaultModel(model: Model<Api>): boolean {
		return this.defaultModel?.provider === model.provider && this.defaultModel.id === model.id;
	}

	private sortModels(models: ModelItem[]): ModelItem[] {
		const sorted = [...models];
		sorted.sort((a, b) => {
			const aIsCurrent = modelsAreEqual(this.ctx.model, a.model);
			const bIsCurrent = modelsAreEqual(this.ctx.model, b.model);
			if (aIsCurrent && !bIsCurrent) return -1;
			if (!aIsCurrent && bIsCurrent) return 1;

			const aIsDefault = this.isDefaultModel(a.model);
			const bIsDefault = this.isDefaultModel(b.model);
			if (aIsDefault && !bIsDefault) return -1;
			if (!aIsDefault && bIsDefault) return 1;

			return a.provider.localeCompare(b.provider);
		});
		return sorted;
	}

	private loadModelsFromRegistry(): void {
		const available = this.ctx.modelRegistry.getAvailable().map((model) => ({
			provider: model.provider,
			id: model.id,
			model,
		}));
		this.allModels = this.sortModels(available);

		this.scopedModelItems = this.ctx.scopedModels.map((scoped) => {
			const refreshed = this.ctx.modelRegistry.find(scoped.model.provider, scoped.model.id);
			const model = refreshed ?? scoped.model;
			return {
				provider: model.provider,
				id: model.id,
				model,
			};
		});

		this.activeModels = this.scope === "scoped" ? this.scopedModelItems : this.allModels;
		this.filteredModels = this.activeModels;

		const currentIndex = this.filteredModels.findIndex((item) => modelsAreEqual(this.ctx.model, item.model));
		this.selectedIndex =
			currentIndex >= 0 ? currentIndex : Math.min(this.selectedIndex, Math.max(0, this.filteredModels.length - 1));
	}

	private async refreshModels(): Promise<void> {
		let timedOut = false;
		this.refreshTimeout = setTimeout(() => {
			timedOut = true;
			this.refreshAbortController.abort();
		}, REFRESH_TIMEOUT_MS);

		try {
			const result = await this.ctx.modelRegistry.refresh({ signal: this.refreshAbortController.signal });
			if (this.closed) return;

			this.refreshStatusMessage = "";
			if (result.aborted && timedOut) {
				this.errorMessage = "Model refresh timed out; showing cached models.";
			} else if (result.errors.size === 1) {
				this.errorMessage = `Could not refresh ${result.errors.keys().next().value}; showing cached models.`;
			} else if (result.errors.size > 1) {
				this.errorMessage = `Could not refresh ${result.errors.size} model catalogs (${[...result.errors.keys()].join(", ")}); showing cached models.`;
			} else {
				this.errorMessage = this.ctx.modelRegistry.getError();
				if (!this.errorMessage) {
					this.refreshStatusMessage = "Model catalogs refreshed.";
					this.refreshStatusSuccess = true;
				}
			}

			this.loadModelsFromRegistry();
			this.filterModels(this.searchInput.getValue());
			this.tui.requestRender();
		} catch (error) {
			if (this.closed) return;
			this.refreshStatusMessage = "";
			this.errorMessage = timedOut
				? "Model refresh timed out; showing cached models."
				: `Could not refresh model catalogs: ${error instanceof Error ? error.message : String(error)}`;
			this.updateList();
			this.tui.requestRender();
		} finally {
			if (this.refreshTimeout) {
				clearTimeout(this.refreshTimeout);
			}
		}
	}

	private getScopeText(): string {
		const allText = this.scope === "all" ? this.theme.fg("accent", "all") : this.theme.fg("muted", "all");
		const scopedText = this.scope === "scoped" ? this.theme.fg("accent", "scoped") : this.theme.fg("muted", "scoped");
		return `${this.theme.fg("muted", "Scope: ")}${allText}${this.theme.fg("muted", " | ")}${scopedText}`;
	}

	private getScopeHintText(): string {
		const tabKey = formatKeyList(this.keybindings.getKeys("tui.input.tab"));
		return `${this.theme.fg("dim", tabKey)}${this.theme.fg("muted", " scope (all/scoped)")}`;
	}

	private setScope(scope: "all" | "scoped"): void {
		if (this.scope === scope) return;
		this.scope = scope;
		this.activeModels = this.scope === "scoped" ? this.scopedModelItems : this.allModels;
		const currentIndex = this.activeModels.findIndex((item) => modelsAreEqual(this.ctx.model, item.model));
		this.selectedIndex = currentIndex >= 0 ? currentIndex : 0;
		this.filterModels(this.searchInput.getValue());
		this.scopeText?.setText(this.getScopeText());
	}

	private filterModels(query: string): void {
		if (query) {
			const filtered = fuzzyFilter(this.activeModels, query, (item) =>
				getSearchText(item, this.isDefaultModel(item.model)),
			);
			if (isDefaultSearch(query)) {
				const defaultItems = this.activeModels.filter((item) => this.isDefaultModel(item.model));
				const defaultKeys = new Set(defaultItems.map((item) => `${item.provider}\0${item.id}`));
				this.filteredModels = [
					...defaultItems,
					...filtered.filter((item) => !defaultKeys.has(`${item.provider}\0${item.id}`)),
				];
			} else {
				this.filteredModels = filtered;
			}
		} else {
			this.filteredModels = this.activeModels;
		}

		this.selectedIndex = query ? 0 : Math.min(this.selectedIndex, Math.max(0, this.filteredModels.length - 1));
		this.updateList();
	}

	private updateList(): void {
		this.listContainer.clear();

		const startIndex = Math.max(
			0,
			Math.min(this.selectedIndex - Math.floor(MAX_VISIBLE_MODELS / 2), this.filteredModels.length - MAX_VISIBLE_MODELS),
		);
		const endIndex = Math.min(startIndex + MAX_VISIBLE_MODELS, this.filteredModels.length);

		for (let i = startIndex; i < endIndex; i++) {
			const item = this.filteredModels[i];
			if (!item) continue;
			const isSelected = i === this.selectedIndex;
			const isCurrent = modelsAreEqual(this.ctx.model, item.model);
			const isDefault = this.isDefaultModel(item.model);

			const defaultBadge = isDefault ? this.theme.fg("muted", " · default") : "";
			const cursor = isSelected ? this.theme.fg("accent", "→ ") : "  ";
			const currentMarker = isCurrent ? this.theme.fg("accent", "✓ ") : "  ";
			const modelText = isSelected ? this.theme.fg("accent", item.id) : item.id;
			const providerBadge = this.theme.fg("muted", `[${item.provider}]`);
			this.listContainer.addChild(new Text(`${cursor}${currentMarker}${modelText} ${providerBadge}${defaultBadge}`, 0, 0));
		}

		if (startIndex > 0 || endIndex < this.filteredModels.length) {
			this.listContainer.addChild(
				new Text(this.theme.fg("muted", `  (${this.selectedIndex + 1}/${this.filteredModels.length})`), 0, 0),
			);
		}

		if (this.errorMessage) {
			for (const line of this.errorMessage.split("\n")) {
				this.listContainer.addChild(new Text(this.theme.fg("error", line), 0, 0));
			}
		} else if (this.filteredModels.length === 0) {
			this.listContainer.addChild(new Text(this.theme.fg("muted", "  No matching models"), 0, 0));
		} else {
			const selected = this.filteredModels[this.selectedIndex];
			this.listContainer.addChild(new Spacer(1));
			this.listContainer.addChild(new Text(this.theme.fg("muted", `  Model Name: ${selected.model.name}`), 0, 0));
		}

		if (this.refreshStatusMessage) {
			this.listContainer.addChild(new Spacer(1));
			this.listContainer.addChild(
				new Text(
					this.theme.fg(this.refreshStatusSuccess ? "success" : "muted", `  ${this.refreshStatusMessage}`),
					0,
					0,
				),
			);
		}
	}

	private finish(selection: PickerSelection | null): void {
		this.dispose();
		this.onDone(selection);
	}

	dispose(): void {
		if (this.closed) return;
		this.closed = true;
		if (this.refreshTimeout) {
			clearTimeout(this.refreshTimeout);
		}
		this.refreshAbortController.abort();
	}

	handleInput(keyData: string): void {
		if (this.keybindings.matches(keyData, "tui.input.tab")) {
			if (this.scopedModelItems.length > 0) {
				const nextScope = this.scope === "all" ? "scoped" : "all";
				this.setScope(nextScope);
				this.scopeHintText?.setText(this.getScopeHintText());
			}
			return;
		}

		if (this.keybindings.matches(keyData, "tui.select.up")) {
			if (this.filteredModels.length === 0) return;
			this.selectedIndex = this.selectedIndex === 0 ? this.filteredModels.length - 1 : this.selectedIndex - 1;
			this.updateList();
			return;
		}

		if (this.keybindings.matches(keyData, "tui.select.down")) {
			if (this.filteredModels.length === 0) return;
			this.selectedIndex = this.selectedIndex === this.filteredModels.length - 1 ? 0 : this.selectedIndex + 1;
			this.updateList();
			return;
		}

		if (this.keybindings.matches(keyData, "tui.select.pageUp")) {
			if (this.filteredModels.length === 0) return;
			this.selectedIndex = Math.max(0, this.selectedIndex - MAX_VISIBLE_MODELS);
			this.updateList();
			return;
		}

		if (this.keybindings.matches(keyData, "tui.select.pageDown")) {
			if (this.filteredModels.length === 0) return;
			this.selectedIndex = Math.min(this.filteredModels.length - 1, this.selectedIndex + MAX_VISIBLE_MODELS);
			this.updateList();
			return;
		}

		if (this.keybindings.matches(keyData, "tui.select.confirm")) {
			const selected = this.filteredModels[this.selectedIndex];
			if (selected) {
				this.finish({ model: selected.model, persist: false });
			}
			return;
		}

		if (this.keybindings.matches(keyData, "tui.select.cancel")) {
			this.finish(null);
			return;
		}

		if (this.keybindings.matches(keyData, "app.models.save")) {
			const selected = this.filteredModels[this.selectedIndex];
			if (selected) {
				this.finish({ model: selected.model, persist: true });
			}
			return;
		}

		this.searchInput.handleInput(keyData);
		this.filterModels(this.searchInput.getValue());
	}
}

function readDefaultModel(ctx: ExtensionContext): DefaultModelReference | undefined {
	try {
		const settings = SettingsManager.create(ctx.cwd, getAgentDir(), {
			projectTrusted: ctx.isProjectTrusted(),
		});
		const provider = settings.getDefaultProvider();
		const id = settings.getDefaultModel();
		return provider && id ? { provider, id } : undefined;
	} catch {
		return undefined;
	}
}

async function persistDefaultModel(ctx: ExtensionContext, model: Model<Api>): Promise<void> {
	const settings = SettingsManager.create(ctx.cwd, getAgentDir(), {
		projectTrusted: ctx.isProjectTrusted(),
	});
	settings.setDefaultModelAndProvider(model.provider, model.id);

	const enabledModels = settings.getEnabledModels();
	if (enabledModels?.length) {
		const modelReference = `${model.provider}/${model.id}`;
		if (!enabledModels.some((pattern) => pattern.toLowerCase() === modelReference.toLowerCase())) {
			settings.setEnabledModels([...enabledModels, modelReference]);
		}
	}

	await settings.flush();
	const errors = settings.drainErrors();
	if (errors.length > 0) {
		ctx.ui.notify(`Could not save default model: ${errors[0].error.message}`, "warning");
	}
}

/**
 * Bind Option+P (Alt+P on Windows/Linux) to open the interactive model picker,
 * matching Claude Code's model-switcher shortcut.
 */
export default function modelPicker(pi: ExtensionAPI) {
	let isOpen = false;

	pi.registerShortcut(Key.alt("p"), {
		description: "Open model selector",
		handler: async (ctx) => {
			if (ctx.mode !== "tui") {
				ctx.ui.notify("Model selector requires interactive TUI mode", "error");
				return;
			}
			if (isOpen) return;

			isOpen = true;
			try {
				const defaultModel = readDefaultModel(ctx);
				const selection = await ctx.ui.custom<PickerSelection | null>((tui, theme, keybindings, done) => {
					const component = new ModelPickerComponent(tui, theme, keybindings, ctx, defaultModel, done);
					return {
						capturesViewportInput: component.capturesViewportInput,
						get focused() {
							return component.focused;
						},
						set focused(value: boolean) {
							component.focused = value;
						},
						render(width: number) {
							return component.render(width);
						},
						invalidate() {
							component.invalidate();
						},
						handleInput(data: string) {
							component.handleInput(data);
							tui.requestRender();
						},
						dispose() {
							component.dispose();
						},
					};
				});

				if (!selection) return;

				const success = await pi.setModel(selection.model);
				if (!success) {
					ctx.ui.notify(`No API key for ${selection.model.provider}/${selection.model.id}`, "error");
					return;
				}

				if (selection.persist) {
					await persistDefaultModel(ctx, selection.model);
					ctx.ui.notify(`Default model: ${selection.model.provider}/${selection.model.id}`, "info");
				} else {
					ctx.ui.notify(`Model: ${selection.model.id}`, "info");
				}
			} finally {
				isOpen = false;
			}
		},
	});
}
