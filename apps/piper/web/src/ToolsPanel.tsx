// 桌面「工具」页签（P2-5 注册表核对 + P3 工具真管理）。回答并管住四件事：
// 这个 bot 有哪些工具、参数是什么、会不会先问人、模型能不能真正调用。
// 管理（P3）：implemented 项可停用/启用、allow↔ask 策略覆写（deny 是
// 策略底线，页签不出现该选项）；记住授权（allowAlways）列表与一键重置；
// 预置声明缺口补齐。页签上的每个值与实际裁决同源（tool-registry +
// PolicyEngine 读同一份 bot.toolConfig），不假装能管页签外的东西。
import { ChevronDownIcon, KeyRoundIcon, WrenchIcon } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { backfillPresetTools, clearToolGrants, listBotTools, setToolConfig as apiSetToolConfig, UnauthorizedError } from "./api";
import type { ToolConfigEntry } from "./api";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { ToolRegistryItem } from "./model";

const POLICY_TEXT: Record<string, string> = {
	allow: "自动执行",
	ask: "须批准",
	deny: "不可用",
};

const EXPOSURE_TEXT: Record<ToolRegistryItem["modelExposure"], string> = {
	offered: "已提供给模型",
	deferred: "未启用 / 未配置，未提供给模型",
	hidden: "未提供给模型",
};

type ParamField = { name: string; type: string; required: boolean; description: string };

// 从 JSON Schema 里取出可展示的字段行：只认 object 形状的 properties；
// 其余形状回 null，界面回落为整段 JSON 展示，不假装解析过。
function paramFields(parameters: unknown): ParamField[] | null {
	if (!parameters || typeof parameters !== "object" || Array.isArray(parameters)) return null;
	const schema = parameters as { properties?: Record<string, unknown>; required?: unknown };
	if (!schema.properties || typeof schema.properties !== "object") return null;
	const required = new Set(Array.isArray(schema.required) ? schema.required.map(String) : []);
	return Object.entries(schema.properties).map(([name, raw]) => {
		const p = raw && typeof raw === "object" ? (raw as { type?: unknown; description?: unknown; enum?: unknown }) : {};
		const type = Array.isArray(p.enum) ? p.enum.map(String).join(" | ") : typeof p.type === "string" ? p.type : "unknown";
		return { name, type, required: required.has(name), description: typeof p.description === "string" ? p.description : "" };
	});
}

function ToolCard({
	item,
	config,
	busy,
	onToggleEnabled,
	onSetPolicy,
}: {
	item: ToolRegistryItem;
	config: ToolConfigEntry | undefined;
	busy: boolean;
	onToggleEnabled: (enabled: boolean) => void;
	onSetPolicy: (policy: "allow" | "ask") => void;
}) {
	const [open, setOpen] = useState(false);
	const fields = paramFields(item.parameters);
	const disabled = config?.enabled === false;
	const policy = config?.policy ?? item.policy;
	// 管理控件只给「默认会提供给模型」的 implemented 项：对从未物化的项
	// （非主 bot 的工作区工具、仅声明能力）开关没有语义，如实不给。
	const manageable = item.implemented === true && (item.modelExposure === "offered" || disabled);
	return (
		<div className={cn("rounded-lg border bg-card px-4 py-3.5", disabled && "opacity-80")}>
			<div className="flex items-center gap-2">
				<span className="min-w-0 flex-1 truncate text-sm font-medium">{item.label}</span>
				{manageable ? (
					<span className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
						<span className={cn("size-1.5 rounded-full", disabled ? "bg-zinc-500" : "bg-emerald-400")} />
						{disabled ? "已停用（未提供给模型）" : EXPOSURE_TEXT[item.modelExposure]}
					</span>
				) : (
					<span className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
						<span className={cn("size-1.5 rounded-full", item.modelExposure === "offered" ? "bg-emerald-400" : "bg-muted-foreground/50")} />
						{EXPOSURE_TEXT[item.modelExposure]}
					</span>
				)}
			</div>
			<div className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-1.5 text-xs text-muted-foreground">
				<span className="font-mono">{item.name}</span>
				{!manageable ? (
					<span>
						策略：
						<span className={cn(item.policy === "allow" && "text-emerald-400", item.policy === "ask" && "text-amber-400")}>
							{POLICY_TEXT[item.policy]}
						</span>
					</span>
				) : null}
				<span>
					来源：{item.source.kind} · {item.source.id}
				</span>
				{!item.implemented ? <span>尚未实现为工具</span> : null}
			</div>
			{item.description ? <p className="pt-2 text-[13px] leading-relaxed text-muted-foreground">{item.description}</p> : null}
			{manageable ? (
				<div className="flex flex-wrap items-center gap-x-4 gap-y-2 pt-2.5">
					<label className="flex items-center gap-1.5 text-xs text-muted-foreground">
						<input
							type="checkbox"
							checked={!disabled}
							disabled={busy}
							onChange={(e) => onToggleEnabled(e.target.checked)}
							className="accent-primary"
						/>
						启用
					</label>
					<div className="flex items-center gap-1 rounded-md border p-0.5" role="group" aria-label={`${item.label} 的执行策略`}>
						{(["allow", "ask"] as const).map((p) => (
							<button
								key={p}
								type="button"
								disabled={busy}
								aria-pressed={policy === p}
								onClick={() => onSetPolicy(p)}
								className={cn(
									"rounded px-2 py-0.5 text-xs transition-colors duration-150",
									policy === p ? "bg-primary/15 text-primary" : "text-muted-foreground hover:text-foreground",
								)}
							>
								{POLICY_TEXT[p]}
							</button>
						))}
					</div>
					<span className="text-[11px] text-muted-foreground">策略改动即时生效，deny 底线（越界、参数不对）不受影响</span>
				</div>
			) : null}
			<button
				type="button"
				className="flex items-center gap-1 pt-2.5 text-xs text-muted-foreground transition-colors duration-150 hover:text-foreground"
				onClick={() => setOpen((v) => !v)}
			>
				<ChevronDownIcon className={cn("size-3.5 transition-transform duration-150", open && "rotate-180")} />
				{open ? "收起参数" : "展开参数"}
			</button>
			{open ? (
				<div className="pt-2">
					{fields === null ? (
						<pre className="overflow-x-auto rounded-md border bg-background/50 p-2.5 font-mono text-xs break-words whitespace-pre-wrap">
							{JSON.stringify(item.parameters, null, 2)}
						</pre>
					) : fields.length === 0 ? (
						<p className="text-xs text-muted-foreground">无参数字段。</p>
					) : (
						<div className="flex flex-col gap-1.5">
							{fields.map((f) => (
								<div key={f.name} className="rounded-md border bg-background/50 px-2.5 py-2 text-xs">
									<span className="font-mono">{f.name}</span>
									<span className="text-muted-foreground"> : {f.type}</span>
									{f.required ? <span className="pl-2 text-amber-400">必填</span> : <span className="pl-2 text-muted-foreground">可选</span>}
									{f.description ? <span className="block pt-1 leading-relaxed text-muted-foreground">{f.description}</span> : null}
								</div>
							))}
						</div>
					)}
				</div>
			) : null}
		</div>
	);
}

export function ToolsPanel({
	botId,
	onUnauthorized,
	onBotUpdated,
}: {
	botId: string | null;
	onUnauthorized: () => void;
	onBotUpdated?: () => void;
}) {
	const [items, setItems] = useState<ToolRegistryItem[]>([]);
	const [presetGaps, setPresetGaps] = useState<string[]>([]);
	const [toolConfig, setToolConfig] = useState<Record<string, ToolConfigEntry>>({});
	const [rememberedGrants, setRememberedGrants] = useState<string[]>([]);
	const [backfilling, setBackfilling] = useState(false);
	const [busyTool, setBusyTool] = useState<string | null>(null);
	const [err, setErr] = useState("");

	const load = useCallback(() => {
		if (!botId) {
			setItems([]);
			setPresetGaps([]);
			setToolConfig({});
			setRememberedGrants([]);
			return;
		}
		listBotTools(botId)
			.then(({ tools, presetGaps: gaps, toolConfig: cfg, rememberedGrants: grants }) => {
				setItems(tools);
				setPresetGaps(gaps);
				setToolConfig(cfg);
				setRememberedGrants(grants);
			})
			.catch((e: unknown) => {
				if (e instanceof UnauthorizedError) onUnauthorized();
				else setErr(e instanceof Error ? e.message : String(e));
			});
	}, [botId, onUnauthorized]);

	// 预置声明补齐（P2-9 试用后修复）：只加不删，补完刷新本页签并通知
	// 外层重拉 bot 列表（编辑表单里的工具集随之更新）。
	const onBackfill = () => {
		if (!botId || backfilling) return;
		setBackfilling(true);
		backfillPresetTools(botId)
			.then(({ tools, presetGaps: gaps }) => {
				setItems(tools);
				setPresetGaps(gaps);
				onBotUpdated?.();
			})
			.catch((e: unknown) => {
				if (e instanceof UnauthorizedError) onUnauthorized();
				else setErr(e instanceof Error ? e.message : String(e));
			})
			.finally(() => setBackfilling(false));
	};

	// 工具配置改动（P3）：立即 PUT，成功后以服务端回的注册表与配置为准
	// 重绘；失败把错误放进本卡的操作行，不整页报错。
	const updateConfig = (toolName: string, patch: { enabled?: boolean; policy?: "allow" | "ask" }) => {
		if (!botId || busyTool) return;
		setBusyTool(toolName);
		setErr("");
		apiSetToolConfig(botId, toolName, patch)
			.then(({ toolConfig: cfg, tools }) => {
				setToolConfig(cfg);
				setItems(tools);
			})
			.catch((e: unknown) => {
				if (e instanceof UnauthorizedError) onUnauthorized();
				else setErr(e instanceof Error ? e.message : String(e));
			})
			.finally(() => setBusyTool(null));
	};

	const onResetGrants = () => {
		if (!botId) return;
		clearToolGrants(botId)
			.then(({ tools }) => setRememberedGrants(tools))
			.catch((e: unknown) => {
				if (e instanceof UnauthorizedError) onUnauthorized();
				else setErr(e instanceof Error ? e.message : String(e));
			});
	};

	useEffect(() => {
		setErr("");
		load();
	}, [load]);

	if (!botId) return null;
	if (err) {
		return (
			<div className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm">
				<span>{err}</span>
				<Button type="button" size="sm" variant="ghost" className="ml-2" onClick={load}>
					重试
				</Button>
			</div>
		);
	}
	if (items.length === 0) {
		return (
			<div className="flex flex-col items-center gap-2.5 px-4 py-10 text-center">
				<span className="flex size-9 items-center justify-center rounded-full border bg-background/50 text-muted-foreground">
					<WrenchIcon className="size-4" />
				</span>
				<p className="text-sm text-muted-foreground">该 bot 暂无登记工具</p>
			</div>
		);
	}
	return (
		<div className="flex flex-col gap-3">
			{presetGaps.length > 0 ? (
				<div className="rounded-lg border border-amber-400/40 bg-amber-400/10 px-4 py-3.5">
					<p className="text-sm font-medium">这个预置 bot 缺少后续版本新增的工具声明</p>
					<p className="pt-1 text-[13px] leading-relaxed text-muted-foreground">
						缺失：<span className="font-mono">{presetGaps.join(", ")}</span>
						。它是旧版本创建的，升级不会自动改已有 bot 的工具集。补齐只会新增这些声明，不动其他设置。
					</p>
					<Button type="button" size="sm" className="mt-2.5" disabled={backfilling} onClick={onBackfill}>
						{backfilling ? "补齐中…" : "补齐声明"}
					</Button>
				</div>
			) : null}
			{rememberedGrants.length > 0 ? (
				<div className="rounded-lg border border-border bg-muted/40 px-4 py-3">
					<p className="flex items-center gap-2 text-sm font-medium">
						<KeyRoundIcon className="size-4 text-muted-foreground" />
						已记住授权（本会话内不再询问）
					</p>
					<p className="pt-1 text-[13px] leading-relaxed text-muted-foreground">
						<span className="font-mono">{rememberedGrants.join(", ")}</span>
						。重启 Piper 或重置后恢复逐次询问；策略底线（越界、参数不对）不受授权影响。
					</p>
					<Button type="button" size="sm" variant="ghost" className="mt-2" onClick={onResetGrants}>
						重置授权
					</Button>
				</div>
			) : null}
			{items.map((item) => (
				<ToolCard
					key={item.name}
					item={item}
					config={toolConfig[item.name]}
					busy={busyTool === item.name}
					onToggleEnabled={(enabled) => updateConfig(item.name, { enabled })}
					onSetPolicy={(policy) => updateConfig(item.name, { policy })}
				/>
			))}
		</div>
	);
}
