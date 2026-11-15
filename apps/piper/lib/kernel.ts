// Piper 对话内核：源码级接入 Pi 基座（不是 SDK 嵌入、不是子进程 CLI）。
//
// 接入点（实测对应基座 v1.5.1 源码）：
//   @earendil-works/pi-agent-core  -> Agent 类（packages/agent/src/agent.ts）
//     new Agent({ initialState: { systemPrompt, model, messages }, streamFn })
//     agent.subscribe(listener) 收 AgentEvent（message_update / tool_execution_* / agent_end）
//     agent.prompt(text) 驱动一轮
//   @earendil-works/pi-ai          -> createModels / createProvider / envApiKeyAuth / openAICompletionsApi
//     （packages/ai/src/models.ts、auth/helpers.ts、api/openai-completions.lazy.ts）
//     Models.streamSimple(model, context, options) 正好是 Agent 需要的 StreamFn 形状
//     （packages/agent/src/types.ts 注释原文：`Models.streamSimple` satisfies this shape）
//
// 模型配置（规格四：只接一个 OpenAI 兼容端点）：
//   第一来源是设置文件 data/settings-model.json（L0-2，设置页保存、热生效）；
//   文件缺失的字段回退环境变量 PIPER_MODEL_API_KEY（或 OPENAI_API_KEY）、
//   PIPER_MODEL_BASE_URL（默认 https://api.openai.com/v1）、PIPER_MODEL_ID（默认 gpt-4o-mini）。
//   环境变量里的秘密不会被自动写进设置文件。无 Key 时 configured=false，
//   调用方发「未配置模型」事件，不崩溃。modelConfig() 每次现读文件，保存后下一次 prompt 即生效。
//   思考挡位（thinkingLevel）也在设置文件里：词表与 pi-ai 的 ThinkingLevel 一致
//   （off/minimal/low/medium/high/xhigh/max），缺省 off；生效值在
//   buildModelsAndModel 里按 pi-ai 目录模型的支持集吸附（clampThinkingLevel）。
//
// 说明：这里用动态 import 懒加载基座 dist——基座未构建时 app 的其余 API（bot CRUD/例程/产物）
// 仍须可用，所以不能在模块顶层静态 import 一个可能不存在的 dist；失败原因会原样上报。
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isThinkingLevel, readModelSettingsFile, readProfileSettings } from "./settings.ts";
import type { ThinkingLevel } from "./settings.ts";
import { getCatalogModel, resolveModelProviderId } from "./model-providers.ts";
import { redact } from "./redact.ts";
import { APP_DIR, appendSession, getBot, readAboutMe, readSession } from "./store.ts";
import type { Bot, SessionEntry } from "./store.ts";
import { PolicyEngine } from "./policy.ts";
import { hasToolGrant } from "./tool-grants.ts";
import { createToolApproval, findToolApprovalByToolCall, snapshotConflictReason, updateToolApproval } from "./tool-approvals.ts";
import { GITHUB_COMMENT_TOOL_NAME } from "./github-comment.ts";
import { agentToolsForBot } from "./tool-registry.ts";
import { COMPACTION_RESERVE_TOKENS, ContextAssembler, dropLeadingOrphanToolResults, estimateMessageTokens, estimateTextTokens, HISTORY_WINDOW_MESSAGES } from "./context-assembler.ts";
import { BUDGET_LIMIT_LABELS, BudgetTracker, readBudgetPolicy, withBudgetGate } from "./budget.ts";
import { appendAudit } from "./audit.ts";
import type { Api, ApiKeyAuth, AssistantMessage, CreateProviderOptions, Message, Model, ModelThinkingLevel, MutableModels, Provider, ProviderStreams, StopReason, ThinkingContent, ToolCall, Usage } from "@earendil-works/pi-ai";
import type { Agent, AgentMessage, AgentTool, AgentToolResult, ThinkingLevel as AgentThinkingLevel } from "@earendil-works/pi-agent-core";

const REPO_ROOT = join(APP_DIR, "..", "..");

export interface ModelConfig {
	configured: boolean;
	apiKey: string;
	baseUrl: string;
	modelId: string;
	thinkingLevel: ThinkingLevel;
}

// 流式对话的结构化事件（server.ts 的 SSE 与落盘口径都以此为准）。
// system 是内核侧的系统提示（如上下文超窗预告），server 转发为 SSE
// system 事件并落盘。
export type ChatEvent =
	| { type: "delta"; text: string }
	| { type: "thinking"; text: string; level: string }
	| { type: "tool"; phase: "call" | "pending" | "start" | "end"; name: string; toolCallId: string; detail: unknown }
	| { type: "system"; kind: string; text: string };

export interface BotDraft {
	name: string;
	systemPrompt: string;
	tools: string[];
	repos: string[];
	memoryScope: string;
	source: string;
}

// 模型判意图 + 抽草案的一体结果（R13）：
//   - create=false：模型判定不是建 bot 请求（提问、闲聊、只是打听能不能建）
//     ——调用方把回合落回普通对话，不再像旧版那样一弹正则就劫持出卡；
//   - draft 非空：意图明确且字段过了名字质量闸门，出草案卡；
//   - draft 为空：意图明确但草案不合格（名字语义空泛/缺职责描述）——调用方
//     发澄清消息，不出垃圾卡。
// extractDraftWithModel 返回 null 仍只有一种情形：模型未配置——规则兜底
// 只留给该路径（无模型也能建 bot 是既有契约，回归 13/14 钉住）。
export type DraftIntentResult = { create: false } | { create: true; draft: BotDraft } | { create: true; draft: null };

export function modelConfig(): ModelConfig {
	const saved = readModelSettingsFile();
	const apiKey = saved.apiKey || process.env.PIPER_MODEL_API_KEY || process.env.OPENAI_API_KEY || "";
	return {
		configured: Boolean(apiKey),
		apiKey,
		baseUrl: saved.baseUrl || process.env.PIPER_MODEL_BASE_URL || "https://api.openai.com/v1",
		modelId: saved.modelId || process.env.PIPER_MODEL_ID || "gpt-4o-mini",
		// 思考挡位只来自设置文件（无 env 兜底）；文件里的值不在七挡词表内
		// （手改文件写错）按 off 读，不把坏值传给 Agent。
		thinkingLevel: isThinkingLevel(saved.thinkingLevel) ? saved.thinkingLevel : "off",
	};
}

// 动态 import 的是基座 dist 文件路径，编译期无法按路径解析模块类型（运行时
// 加载方式不变，仍是 pathToFileURL 动态 import）；下面按实际用到的成员标注
// 最小面，成员签名锚 pi-ai / pi-agent-core 的真实 .d.ts（createModels /
// createProvider / clampThinkingLevel / Agent 构造）。
interface PiAiRuntime {
	createModels(): MutableModels;
	createProvider(input: CreateProviderOptions<"openai-completions">): Provider<"openai-completions">;
	clampThinkingLevel(model: Model<Api>, level: ModelThinkingLevel): ModelThinkingLevel;
}

interface PiRuntime {
	ai: PiAiRuntime;
	agentCore: { Agent: typeof Agent };
	openAICompletionsApi: () => ProviderStreams;
}

let runtimePromise: Promise<PiRuntime> | null = null;

async function loadRuntime(): Promise<PiRuntime> {
	if (!runtimePromise) {
		runtimePromise = (async (): Promise<PiRuntime> => {
			const aiDist = join(REPO_ROOT, "packages", "ai", "dist", "index.js");
			const agentDist = join(REPO_ROOT, "packages", "agent", "dist", "index.js");
			for (const p of [aiDist, agentDist]) {
				if (!existsSync(p)) {
					throw Object.assign(
						new Error(`Pi 基座未构建：缺少 ${p}。先在仓库根目录执行 npm install 并构建 packages/ai、packages/agent。`),
						{ code: "BASE_NOT_BUILT" },
					);
				}
			}
			const ai = await import(pathToFileURL(aiDist).href);
			const agentCore = await import(pathToFileURL(agentDist).href);
			// openAICompletionsApi 不在 pi-ai 主入口导出，位于 api 子路径（package exports 的 "./api/*"）
			const completions = await import(pathToFileURL(join(REPO_ROOT, "packages", "ai", "dist", "api", "openai-completions.lazy.js")).href);
			return { ai, agentCore, openAICompletionsApi: completions.openAICompletionsApi } as PiRuntime;
		})();
	}
	return runtimePromise;
}

async function buildModelsAndModel(cfg: ModelConfig): Promise<{ models: MutableModels; model: Model<"openai-completions">; thinkingLevel: AgentThinkingLevel }> {
	const { ai, openAICompletionsApi } = await loadRuntime();
	// 思考挡位的依据必须落在构造出的 Model 上：pi-ai 的 openai-completions 在
	// 发请求前会拿这个 Model 做 clampThinkingLevel 并按 thinkingLevelMap 翻译
	// 厂商参数，reasoning 为假时则完全不发思考参数。所以命中 pi-ai 目录的
	// 模型要把目录 Model 的 reasoning 与 thinkingLevelMap 原样带过来，并先用
	// clampThinkingLevel 把已存挡位吸附到该模型的支持集，得到的生效挡位才
	// 传给 Agent；目录里查不到的自定义模型无元数据可依，按支持 reasoning
	// 处理（无 thinkingLevelMap）、挡位原样传 Agent，服务商不认时其错误走
	// modelErrorMessage 的脱敏出口。
	const saved = readModelSettingsFile();
	const providerId = await resolveModelProviderId(saved);
	const catalogModel = await getCatalogModel(providerId, cfg.modelId);
	const model: Model<"openai-completions"> = {
		id: cfg.modelId,
		name: cfg.modelId,
		api: "openai-completions",
		provider: "piper",
		baseUrl: cfg.baseUrl,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		reasoning: catalogModel ? Boolean(catalogModel.reasoning) : true,
		...(catalogModel?.thinkingLevelMap ? { thinkingLevelMap: catalogModel.thinkingLevelMap } : {}),
		contextWindow: 128000,
		maxTokens: 8192,
	};
	const thinkingLevel: AgentThinkingLevel = catalogModel ? ai.clampThinkingLevel(catalogModel, cfg.thinkingLevel) : cfg.thinkingLevel;
	// 自定义 ApiKeyAuth：直接解析 modelConfig() 已合并好的 Key（设置文件优先、环境变量兜底），
	// 不再走 envApiKeyAuth——否则设置页保存的 Key 喂不进 provider。
	const keyAuth: ApiKeyAuth = {
		name: "Piper model",
		resolve: async () => (cfg.apiKey ? { auth: { apiKey: cfg.apiKey }, source: "piper model config" } : undefined),
	};
	const provider = ai.createProvider({
		id: "piper",
		name: "Piper (OpenAI-compatible)",
		baseUrl: cfg.baseUrl,
		auth: { apiKey: keyAuth },
		models: [model],
		api: openAICompletionsApi(),
	});
	const models = ai.createModels();
	models.setProvider(provider);
	return { models, model, thinkingLevel };
}

// 会话流水 → 基座消息（第一轮格式转换）。原生重放（R14）：一轮的工具条目
// 重建为 assistant(toolCall 块) + 逐条 toolResult 消息，与回合内的真实消息
// 形状一致，与 pi coding-agent 的会话重建、ZCode/DeepSeek 官方 harness 同构。
// 思考条目（role:"thinking"）挂回下一条 assistant 消息的 thinking 块（签名
// reasoning_content，适配器据此下发 reasoning_content——DeepSeek 官方规则：
// 带 tools 的请求必须回传全部历史轮的思考内容，缺了 400）。call 与 result
// 由同一处原子产出，不依赖裁剪层保证配对；pi-ai 的 transformMessages 在
// wire 时还会兜底补缺 result。曾经放弃原生重放是因为当时的裸计数裁剪会裁
// 出孤儿 result（DeepSeek 400，实测复现），配对保护（R10）落地且重建器
// 原子配对后，真端点实测良构重放（非流式/流式）均 200 零泄漏。仍待批
// （无终态）的调用如实记「未执行完成」错误结果。args/输出回喂落盘的脱敏
// 版本。messages 与 ids 一一对应：id = 条目在流水数组里的下标 m<index>，
// 工具组 assistant 记首条工具条目的 id，装配器 history 级的 dropped.ids
// 据此回指流水条目。
function convertHistory(history: SessionEntry[], cfg: ModelConfig): { messages: Message[]; ids: string[]; entries: SessionEntry[] } {
	const zeroUsage: Usage = {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	// 每个工具调用认流水里最后一条（pending 先落盘、终态后补一条的
	// 口径，与前端 historyToMessages 一致）；无 toolCallId 的条目不重建。
	const lastToolIndex = new Map<string, number>();
	history.forEach((e, i) => {
		if (e.role === "tool" && e.toolCallId) lastToolIndex.set(String(e.toolCallId), i);
	});
	// 结果文本：完成回 resultText 直传（真实换行），失败回错误原文——OpenAI
	// wire 不携带 isError 标记，失败语义靠文本传达；无终态写明中止。
	const toolResultText = (entry: SessionEntry): string => {
		if (entry.status === "error") {
			const detail = entry.result && typeof entry.result === "object" && !Array.isArray(entry.result) ? (entry.result as { error?: unknown }) : null;
			const err = typeof detail?.error === "string" && detail.error ? detail.error : "未知错误";
			return `执行失败：${err}`;
		}
		if (entry.status !== "complete") return "未执行完成（会话在此中止），未产生效果。";
		const detail = entry.result && typeof entry.result === "object" && !Array.isArray(entry.result) ? (entry.result as { resultText?: unknown }) : null;
		const outputText = typeof detail?.resultText === "string" && detail.resultText.trim() ? detail.resultText : null;
		if (outputText) return outputText;
		const summary = entry.result === null || entry.result === undefined ? "" : JSON.stringify(entry.result);
		return summary || "（无输出）";
	};
	const messages: Message[] = [];
	const ids: string[] = [];
	const kept: Array<{ h: SessionEntry & { text: string }; i: number }> = [];
	let pendingTools: Array<{ name: string; args: unknown; entry: SessionEntry; index: number }> = [];
	let pendingThinking: ThinkingContent[] = [];
	const assistantMessage = (content: AssistantMessage["content"], stopReason: StopReason): AssistantMessage => ({
		role: "assistant",
		content,
		api: "openai-completions",
		provider: "piper",
		model: cfg.modelId,
		usage: zeroUsage,
		stopReason,
		timestamp: Date.now(),
	});
	// 工具组落形：assistant 消息带本组全部 toolCall 块（思考段一并挂上），
	// 随后逐条 toolResult——顺序即 wire 上的 user→assistant(tool_calls)→
	// tool→…，DeepSeek/官方文档要求的形状。
	const flushTools = (): void => {
		if (!pendingTools.length) return;
		const groupIndex = pendingTools[0].index;
		const calls: ToolCall[] = pendingTools.map((t) => ({
			type: "toolCall",
			id: String(t.entry.toolCallId),
			name: t.name,
			arguments: (t.args ?? {}) as ToolCall["arguments"],
		}));
		messages.push(assistantMessage([...pendingThinking, ...calls], "toolUse"));
		ids.push(`m${groupIndex}`);
		for (const t of pendingTools) {
			messages.push({
				role: "toolResult",
				toolCallId: String(t.entry.toolCallId),
				toolName: t.name,
				content: [{ type: "text", text: toolResultText(t.entry) }],
				isError: t.entry.status !== "complete",
				timestamp: Date.now(),
			});
			ids.push(`m${t.index}`);
		}
		pendingTools = [];
		pendingThinking = [];
	};
	history.forEach((e, i) => {
		if (e.role === "thinking" && typeof e.text === "string" && e.text) {
			// 思考段落在结果之后：工具组到此闭合（该组只挂工具前的思考），
			// 本段归属下一条 assistant 消息。签名固定 reasoning_content，
			// transformMessages 按 provider/api/model 同源判定放行。
			if (pendingTools.length) flushTools();
			pendingThinking.push({ type: "thinking", thinking: e.text, thinkingSignature: "reasoning_content" });
		} else if ((e.role === "user" || e.role === "assistant") && typeof e.text === "string" && e.text) {
			flushTools();
			messages.push(
				e.role === "user"
					? { role: "user", content: [{ type: "text", text: e.text }], timestamp: Date.now() }
					: assistantMessage([...pendingThinking, { type: "text", text: e.text }], "stop"),
			);
			pendingThinking = [];
			ids.push(`m${i}`);
			kept.push({ h: e as SessionEntry & { text: string }, i });
		} else if (e.role === "tool" && e.toolCallId && lastToolIndex.get(String(e.toolCallId)) === i) {
			pendingTools.push({ name: String(e.name ?? "tool"), args: e.args ?? null, entry: e, index: i });
		}
	});
	flushTools();
	return { messages, ids, entries: kept.map((x) => x.h) };
}

function toPiMessages(history: SessionEntry[], cfg: ModelConfig): Message[] {
	// 窗口切片的配对守卫见 dropLeadingOrphanToolResults：原生重放后一轮两条，
	// 切片边界可能落在 assistant(toolCall) 与 toolResult 之间。
	return dropLeadingOrphanToolResults(convertHistory(history, cfg).messages.slice(-HISTORY_WINDOW_MESSAGES));
}

// 上一轮装配记录里的模型（P2-6 换模型检测）：入参 history 是本轮开始
// 前读到的全量流水，倒序第一条 context_assembly 即上一轮的装配记录。
function previousAssemblyModelId(history: SessionEntry[]): string | null {
	for (let i = history.length - 1; i >= 0; i--) {
		const e = history[i];
		if (e.kind === "context_assembly") return typeof e.modelId === "string" ? e.modelId : null;
	}
	return null;
}

// 从任意消息形状里掏纯文本（AgentMessage / AssistantMessage 的 content 块）。
function textOf(message: unknown): string {
	const m = message as { content?: unknown } | null | undefined;
	if (!m || !Array.isArray(m.content)) return "";
	return (m.content as Array<{ type?: string; text?: string }>)
		.filter((c) => c.type === "text")
		.map((c) => c.text)
		.join("");
}

// 模型厂商错误的安全出口（R7）：厂商错误文本会回显请求里的 Key（实测 401 响应体
// 原样带 Key），进会话 JSONL / SSE / 接口返回值之前只保留状态码 + 截断 200 字的
// 脱敏文本，绝不把原文抛给上层。
export function modelErrorMessage(raw: unknown): string {
	const text = String(raw ?? "");
	const status = /\b([45]\d\d)\b/.exec(text)?.[1];
	const clean = redact(text).slice(0, 200);
	return status ? `模型调用失败（HTTP ${status}）：${clean}` : `模型调用失败：${clean}`;
}

// ---------- 工具物化（P2-5）：只经 lib/tool-registry.ts ----------
// 网页查询（L0-6）、工作区文件、github_comment 三类工具的实现与登记都在
// 注册表里：streamChat 与 resumeToolApproval 只用 agentToolsForBot 物化
// （implemented 且 offered 的项），本文件不再有第二条工具组装路径。
// 网页工具的注册与否仍由连接器状态 + bot 可用范围决定（注册表内判定）。

// Bot 自我事实（P1-7 试用暴露的问题）：对话里的 bot 不知道自己的绑定仓库与扫描
// 子系统的存在，被问「你能看哪些仓库」时回答「什么都看不见」，还反过来向用户
// 索要 PAT——用户真贴进对话，密钥就进了会话记录。本段由服务端在每轮对话时按
// bot 的当前配置现拼（绑定变更即时生效），钉死三件事实：绑定清单、仓库动态的
// 取证边界、凭据红线。
export function botSelfFacts(bot: Bot, { runsMorningScan = false }: { runsMorningScan?: boolean } = {}): string {
	const repos = bot.repos ?? [];
	// 当前日期与时区（DeepSeek 建-chatbot 指南的用户元信息口径）：模型不知道
	// 今天几号，「最近/明天」这类表述全靠猜——按基础资料的时区现算注入。
	const tz = readProfileSettings().timezone;
	const today = new Intl.DateTimeFormat("zh-CN", { timeZone: tz, dateStyle: "full" }).format(new Date());
	const lines = [
		"## 关于你自己（系统事实，以本段为准）",
		`- 你是 Piper 里的 bot「${bot.name}」。`,
		`- 今天是 ${today}（时区 ${tz}）。涉及「今天/明天/最近几天」等时间表述时以此为准。`,
		repos.length
			? `- 你绑定的 GitHub 仓库是：${repos.join("、")}。被问到你能看哪些仓库时，按这份清单回答。`
			: "- 你当前没有绑定任何 GitHub 仓库。被问到时如实说未绑定，不要编造仓库名。",
		"- 仓库的 PR 待审、CI 失败等动态由晨间扫描子系统取证，结果落在日报产物与「待批收件箱」里；你在对话里没有直接查询 GitHub 的工具，无法实时确认某个 PR 或 CI 的当前状态。被问到这类动态时，说明以最近一轮扫描的日报为准、指引用户去看日报或待批收件箱，不要凭记忆或猜测编造 PR/CI 状态。",
	];
	if (runsMorningScan) {
		lines.push("- 晨间仓库扫描例程挂在你名下：到点（或用户手动触发）时系统自动扫描你绑定的仓库并生成日报，发现需要人拍板的写操作会开成待批事项进收件箱——扫描不是你在对话里手动做的，被问到时按此说明。");
	}
	lines.push(
		"- 凭据红线：GitHub 令牌、模型 API Key 等凭据只能由用户在「设置」页填写。绝不要请用户在对话里把令牌或 Key 发给你；用户主动要在对话里提供时，明确请他改去设置页填写，不要复述、保存或使用他在对话中贴出的任何疑似密钥。",
	);
	return lines.join("\n");
}

// ---------- 循环闸的宿主接线（P2-3）：策略、待批落盘、等待与恢复 ----------
// 每个进行中的会话至多一个活 Agent：批准接口先在 liveAgents 里找原 Agent，
// 找到就 resolveToolCall 在原 run 里放行；找不到（进程重启过）走
// resumeToolApproval 从会话 JSONL 重建 transcript 再 resolve。
// backgroundRuns 给「SSE 已结束但 run 还停在待批」的浮动 promise 续命：
// 没有这层引用，整条 promise 链可能被 GC 掉，批准就再也唤不醒它。
const liveAgents = new Map<string, Agent>();
const backgroundRuns = new Set<Promise<unknown>>();
// 按 bot 索引的活 run（P2-4 中止接口用）：同一 bot 同时至多一轮在跑。
// abort 是可中止句柄——agent run 传基座 abort，草案抽取传 AbortController；
// userAbort 标记该 run 被用户中止时应走「用户中止」结算口径（草案路径
// 自己消费 abort 信号，不打这个标）。
const liveRunsByBot = new Map<string, { sessionId: string; abort: () => void; userAbort?: boolean }>();

export function trackBackgroundRun(promise: Promise<unknown>): void {
	backgroundRuns.add(promise);
	const done = (): void => {
		backgroundRuns.delete(promise);
	};
	promise.then(done, done);
}

export function getLiveAgent(sessionId: string): Agent | null {
	return liveAgents.get(sessionId) ?? null;
}

function registerLiveRun(botId: string, sessionId: string, abort: () => void, { userAbort = true }: { userAbort?: boolean } = {}): void {
	liveRunsByBot.set(botId, { sessionId, abort, userAbort });
}

// 草案抽取（handleChat 的建 bot 短路）不是 agent run，也必须可中止：
// 模型端点卡住时「中止本轮」要有真实效果——此前该路径没有活 run，
// 中止接口回 { aborted: false }，用户面对永不收尾的「正在思考」且出口全无。
// 返回摘除函数：抽取结束（正常/中止/出错）时调用，不覆盖更新的 run。
export function registerCancellableRun(botId: string, sessionId: string, abort: () => void): () => void {
	registerLiveRun(botId, sessionId, abort, { userAbort: false });
	return () => {
		const entry = liveRunsByBot.get(botId);
		if (entry?.sessionId === sessionId) liveRunsByBot.delete(botId);
	};
}

function clearLiveRun(botId: string, sessionId: string): void {
	const entry = liveRunsByBot.get(botId);
	if (entry?.sessionId === sessionId) liveRunsByBot.delete(botId);
}

// 中止某 bot 当前的 run（P2-4）：agent run 的基座 abort 会把停在待批
// 等待上的调用以 deny 结算（循环按「已取消」收尾成错误结果），正在执行
// 的调用跑完当前这一步后其余同批调用不再开始。没有活 run 时回
// { aborted: false }，不抛错。
export function abortLiveRun(botId: string): { aborted: boolean; sessionId?: string } {
	const entry = liveRunsByBot.get(botId);
	if (!entry) return { aborted: false };
	if (entry.userAbort) userAbortedSessions.add(entry.sessionId);
	entry.abort();
	return { aborted: true, sessionId: entry.sessionId };
}

// 用户主动中止的会话标记（P2-9 试用后修复）：abort 时底层流会以
// 「Request was aborted」之类的厂商/运行时错误收尾，若不区分就会被
// 错误出口一律包成 MODEL_ERROR——把用户亲手停的一轮记成模型故障，
// 且已生成的半截文本随错误一起丢掉。abortLiveRun 在真正 abort 前
// 先给该 sessionId 打标；streamChat / resumeToolApproval 的错误出口
// 命中标记时改抛 code RUN_ABORTED 并带上半截文本（partialText），由
// 路由层落一条 interrupted 助手条目 + 中性系统条目，不记失败。
const userAbortedSessions = new Set<string>();

// 命中用户中止标记时消费它并构造 RUN_ABORTED 错误；未命中回 null。
// partialText 口径与正常收尾的 finalText 一致：当前正在流出的段以
// 增量累计（liveText）为准，还没有新段时用上一段定稿（finalText）。
function consumeUserAbort(sessionId: string | undefined, state: { finalText: string; liveText: string }): (Error & { code: string; partialText: string }) | null {
	if (!sessionId || !userAbortedSessions.has(sessionId)) return null;
	userAbortedSessions.delete(sessionId);
	return Object.assign(new Error("本轮已由用户中止"), {
		code: "RUN_ABORTED",
		partialText: state.liveText || state.finalText,
	});
}

// 该 bot 此刻是否有活动 run（含停在待批等待、已批准在途执行）：对话
// 窗格的 run-state 轮询据此保留中止入口（#36 审计 MINOR）。
export function hasLiveRun(botId: string): boolean {
	return liveRunsByBot.has(botId);
}

// 闸的三个钩子（botId 在场时才装）：beforeToolCall 问 PolicyEngine——
// deny 原样返回（本引擎的 deny 没有任何后续钩子能翻案，钩子链里它就是
// 唯一裁决者）；ask 不带改参（本件不支持钩子改参放行，参数以模型原提
// 为快照）；onToolApprovalPending 在等待之前把待批记录落盘（内核 await
// 它之后才发 pending 事件、才进等待）；waitForToolApproval 本身只停泊——
// 决定经 Agent.resolveToolCall 由基座的等待桥交付（agent.ts 内部 race），
// 停泊的 promise 永不自行 settle，abort 时基座按取消处理。
// 预算熔断（P2-8）：一段 run 一个计数器，跳闸当刻写审计并在会话里
// 留一条系统提示（kind budget_trip，用户在历史里能看到为什么停）。
// 计数经两路喂入：finishTurn 按轮累计步数/token；外部工具的
// execute 闸（withBudgetGate）计外部调用。恢复续跑是新的一段、
// 重新计数（人工批准本身就是一道闸，见 lib/budget.ts 文件头）。
// notify（P3 打磨）：熔断当刻的实时提示出口——传了就由调用方经
// onEvent 走 SSE system 事件（宿主侧统一落盘），本函数不再自己
// appendSession，避免同一提示落两份；不传（无产品路径）保持旧口径。
function createRunBudget(botId: string, sessionId: string, notify?: (text: string) => void): BudgetTracker {
	return new BudgetTracker(readBudgetPolicy(), (snap) => {
		const text = `本轮已达预算上限（${BUDGET_LIMIT_LABELS[snap.tripped ?? "steps"]}：步数 ${snap.steps}/${snap.policy.maxSteps}，token ${snap.tokens}/${snap.policy.maxTokens}，外部调用 ${snap.externalCalls}/${snap.policy.maxExternalCalls}），已停止继续执行；已产生的内容保留。`;
		appendAudit({
			botId,
			result: "budget_exceeded",
			reason: snap.tripped,
			sessionId,
			budget: { limit: snap.tripped, steps: snap.steps, tokens: snap.tokens, externalCalls: snap.externalCalls, policy: snap.policy },
		});
		if (notify) {
			notify(text);
			return;
		}
		appendSession(botId, {
			role: "system",
			kind: "budget_trip",
			sessionId,
			text,
			budget: snap,
		});
	});
}

// finishTurn 出口：正常轮把计数喂给跟踪器，已跳闸就回 end 结束
// 本轮（基座在轮次边界收尾，已流出的文本不删、进程不死）；
// error / aborted 轮是硬退出路径，不计也不干预。
function budgetFinishTurn(tracker: BudgetTracker) {
	return (turn: { message: { stopReason?: string; usage?: { totalTokens?: number } } }) => {
		if (turn.message.stopReason === "error" || turn.message.stopReason === "aborted") return undefined;
		tracker.noteTurn(turn.message.usage?.totalTokens ?? 0);
		return tracker.tripped ? { action: "end" as const } : undefined;
	};
}

function gateHooks(botId: string, sessionId: string) {
	return {
		toolExecution: "sequential" as const,
		sessionId,
		beforeToolCall: async (ctx: { toolCall: { name: string }; args: unknown }) => {
			const decision = PolicyEngine.decide({
				botId,
				toolName: ctx.toolCall.name,
				args: ctx.args && typeof ctx.args === "object" ? (ctx.args as Record<string, unknown>) : {},
			});
			if (decision === "deny") return { decision: "deny" as const, reason: `策略拒绝：工具 ${ctx.toolCall.name} 的本次调用不被允许` };
			// 记住授权（allowAlways）：只把 ask 升级为 allow，deny 已在上面
			// 返回——授权不可能翻案策略拒绝。
			if (decision === "ask" && hasToolGrant(botId, ctx.toolCall.name)) return { decision: "allow" as const };
			if (decision === "ask") return { decision: "ask" as const };
			return { decision: "allow" as const };
		},
		onToolApprovalPending: async (ctx: { toolCallId: string; toolName: string; args: unknown }) => {
			createToolApproval({ botId, sessionId, toolCallId: ctx.toolCallId, toolName: ctx.toolName, argsSnapshot: ctx.args ?? null });
		},
		waitForToolApproval: async () => new Promise<never>(() => {}),
	};
}

// 本地工具待批记录的执行定型（P2-5；失败分类经 PR #37 审计 MINOR
// 订正）：github_comment 的记录生命周期归网关管（暂时性失败保持
// approved + error 等重试，见 gateway.ts），本函数跳过它；其余 ask
// 工具（工作区写/编辑）没有第二方定型者——run 的 tool_execution_end
// 就是终点，按结果定型：
// - 成功 → executed；
// - 确定性失败 → failed（终态）：工作区工具的结果 details.reason 已
//   把失败分好类——"escape"（硬闸越界）与 "args"（参数形状不对）用
//   同一份快照永远不会成功，与网关校验级拒绝同口径（见
//   tool-approvals.ts 文件头）；
// - 其余失败（"io" 等暂时性错误）→ 保持 approved、只记 error，与网关
//   暂时性失败同口径：记录留在收件箱活动栏，人工可驳回关闭，bot 也
//   可重新提出新调用。
// 定型失败不挡 run 本身。
function settleLocalToolApproval(
	sessionId: string,
	toolCallId: string,
	isError: boolean,
	errorText: string | null,
	errorReason: string | null,
): void {
	try {
		const rec = findToolApprovalByToolCall(sessionId, toolCallId);
		if (!rec || rec.status !== "approved" || rec.toolName === GITHUB_COMMENT_TOOL_NAME) return;
		if (!isError) {
			updateToolApproval(rec.id, { status: "executed", error: null });
		} else if (errorReason === "escape" || errorReason === "args") {
			updateToolApproval(rec.id, { status: "failed", error: errorText });
		} else {
			updateToolApproval(rec.id, { status: "approved", error: errorText });
		}
	} catch {
		/* 记录定型失败不挡 run 本身 */
	}
}

// Agent 事件 → ChatEvent 的映射（streamChat 与 resumeToolApproval 共用）：
// thinking 带生效挡位；tool 的 pending 来自基座 tool_approval_pending 事件
// （落盘已在此前完成）；end 的 detail 并入工具结果 details，出错再带 error。
function subscribeChatEvents(
	agent: Agent,
	onEvent: (event: ChatEvent) => void,
	thinkingLevel: string,
	state: { finalText: string; liveText: string },
	sessionId?: string,
): () => void {
	return agent.subscribe((event) => {
		if (event.type === "message_update") {
			const ame = event.assistantMessageEvent;
			if (ame?.type === "text_delta" && ame.delta) {
				// liveText 累计当前段的增量：message_end 前被中止时，半截
				// 文本只活在增量里，靠它落 interrupted 条目（见 consumeUserAbort）。
				state.liveText += ame.delta;
				onEvent({ type: "delta", text: ame.delta });
			}
			if (ame?.type === "thinking_delta" && ame.delta) onEvent({ type: "thinking", text: ame.delta, level: thinkingLevel });
			if (ame?.type === "toolcall_end" && ame.toolCall) {
				onEvent({ type: "tool", phase: "call", name: ame.toolCall.name, toolCallId: ame.toolCall.id, detail: ame.toolCall.arguments ?? null });
			}
		} else if (event.type === "tool_approval_pending") {
			onEvent({ type: "tool", phase: "pending", name: event.toolName, toolCallId: event.toolCallId, detail: event.args ?? null });
		} else if (event.type === "tool_execution_start") {
			onEvent({ type: "tool", phase: "start", name: event.toolName, toolCallId: event.toolCallId, detail: event.args ?? null });
		} else if (event.type === "tool_execution_end") {
			const details =
				event.result?.details && typeof event.result.details === "object" && !Array.isArray(event.result.details) ? event.result.details : {};
			// 工具产出的文本裁剪进落盘结果（跨轮回喂用）：details 只是摘要，
			// 模型跨轮要靠这段才记得上一轮拿到了什么。截 4000 字并在源头
			// 脱敏——与会话 JSONL 的秘密禁入面同一道闸。
			const outputText = Array.isArray(event.result?.content)
				? (event.result.content as Array<{ type?: unknown; text?: unknown }>)
						.filter((c) => c?.type === "text" && typeof c.text === "string")
						.map((c) => c.text as string)
						.join("\n")
				: "";
			const clipped = outputText.length > 4000;
			const resultText = outputText.trim() ? redact(clipped ? `${outputText.slice(0, 4000)}…（已截断）` : outputText) : null;
			const detail = { isError: event.isError, ...details, ...(resultText ? { resultText } : {}) };
			if (event.isError && typeof detail.error !== "string") {
				const errText = Array.isArray(event.result?.content)
					? event.result.content.find((c: any) => c?.type === "text" && typeof c.text === "string")?.text
					: undefined;
				if (errText) detail.error = errText.slice(0, 300);
			}
			onEvent({ type: "tool", phase: "end", name: event.toolName, toolCallId: event.toolCallId, detail });
			if (sessionId)
				settleLocalToolApproval(
					sessionId,
					event.toolCallId,
					event.isError,
					typeof detail.error === "string" ? detail.error : null,
					typeof detail.reason === "string" ? detail.reason : null,
				);
		} else if (event.type === "message_end" && event.message?.role === "assistant") {
			state.finalText = textOf(event.message) || state.finalText;
			state.liveText = "";
		}
	});
}

// 流式对话：onEvent 收结构化事件 {type:"delta",text} / {type:"thinking",text,level} /
// {type:"tool",phase,name,toolCallId,detail}。thinking 是思考链增量：pi-ai 的
// openai-completions 已把服务商回的 reasoning_content / reasoning /
// reasoning_text 解析成 thinking 内容，pi-agent-core 以 message_update 的
// thinking_delta 往外送，这里原样转发并带上生效挡位 level（已 clamp 的值，
// 供前端思考区头部与服务端按段落盘标注；挡位为 off 或服务商不回推理时不出现）。
// tool 事件的 call/pending/start/end 四段带同一个 toolCallId（前端按它把一次调用
// 合并成一张卡、服务端按它收集落盘）；end 的 detail 除 isError 外并入工具结果的
// details（web_fetch 的 {url,status,truncated}、web_search 的 {count}），出错时
// 再带 error 文本。botId/sessionId 在场时装上循环闸（见 gateHooks）。
// 返回最终助手文本。失败抛错（err.code 区分 BASE_NOT_BUILT / MODEL_ERROR 等），由路由层转 SSE error 事件。
export async function streamChat({
	systemPrompt,
	aboutMe,
	history = [],
	message,
	onEvent,
	botId,
	sessionId,
}: {
	systemPrompt: string;
	aboutMe?: string;
	history?: SessionEntry[];
	message: string;
	onEvent: (event: ChatEvent) => void;
	botId?: string;
	sessionId?: string;
}): Promise<{ text: string }> {
	const cfg = modelConfig();
	if (!cfg.configured) {
		throw Object.assign(new Error("未配置模型：请在设置中配置模型（端点与 API Key），或设置 PIPER_MODEL_API_KEY 后重试。"), {
			code: "MODEL_NOT_CONFIGURED",
		});
	}
	// 工具只从注册表物化（P2-5）：调用方不再传工具数组，本文件与
	// resumeToolApproval 是仅有的两个物化点，且共用同一函数。
	const tools = botId ? agentToolsForBot(getBot(botId), sessionId ?? "") : [];
	const { agentCore } = await loadRuntime();
	const { models, model, thinkingLevel } = await buildModelsAndModel(cfg);
	// 上下文装配（P2-6）：仅产品路径（botId + sessionId 在场）启用。
	// 装配器接管四件事：systemPrompt 按锁定顺序组装（system 段由调用
	// 方给、about_me 段单独入参、工具说明散文附卷尾）、工具声明按
	// name 排序、Agent 显式设置 sessionId、每个请求前经
	// prepareRequest / transformContext 两钩度量并在钩子里裁剪历史
	// （装配期的顺序与裁剪只走钩子，不在 initialState 上直接动刀——
	// 第一轮格式转换 convertHistory 仍在此处，窗口在钩子里生效）。
	// 本轮 user 条目是 handleChat 在读流水前刚落盘的（条目 sessionId
	// 与本轮相同）：记账上它不算 history（归 turn 级），initialState
	// 也不含它——基座 prompt(message) 会追加本轮消息，留两份会让模型
	// 每轮看到连续两条相同用户消息（实测模型据此误判用户重发）。
	const assembler =
		botId && sessionId
			? new ContextAssembler({
					sessionId,
					modelId: cfg.modelId,
					previousModelId: previousAssemblyModelId(history),
					contextWindow: model.contextWindow,
				})
			: null;
	const orderedTools = assembler ? assembler.orderTools(tools) : tools;
	// 预算（P2-8）：产品路径建计数器，外部工具经 withBudgetGate
	// 计数/拦截；非产品路径（无 botId/sessionId）不设预算。
	const budget = botId && sessionId ? createRunBudget(botId, sessionId, (text) => onEvent({ type: "system", kind: "budget_trip", text })) : null;
	const gatedTools = budget ? withBudgetGate(orderedTools, budget) : orderedTools;
	const toolNote = orderedTools.length
		? `\n\n你可以使用这些工具：${orderedTools.map((t) => t.name).join("、")}。其中写操作工具会先经用户批准才会真正执行；工具被拒绝或失败时，把原因如实告诉用户，不要编造结果。`
		: "";
	const converted = convertHistory(history, cfg);
	let historyCount = converted.messages.length;
	let historyMessages = converted.messages;
	if (assembler) {
		const lastEntry = converted.entries[converted.entries.length - 1];
		if (lastEntry && lastEntry.role === "user" && lastEntry.sessionId === sessionId) {
			historyCount -= 1;
			historyMessages = historyMessages.slice(0, -1);
		}
		assembler.setHistorySource(historyCount, converted.ids);
	}
	const composedSystemPrompt = assembler
		? assembler.composeSystemPrompt({ system: systemPrompt, aboutMe: aboutMe ?? "", trailingNote: toolNote })
		: systemPrompt + (aboutMe ? `\n\n\n${aboutMe}` : "") + toolNote;
	// 超窗预告（P3）：请求前按装配器的估算口径把前缀（system/tools/
	// about_me）与历史加总，超过「窗口 − 预留」就先给用户一条系统提示，
	// 告知最早的历史会被裁剪——别等模型回 400 才知道为什么失败。
	// 具体裁剪发生在装配器 transformContext（条数 + token 双口径）。
	if (assembler && botId && sessionId) {
		const prefixTokens =
			estimateTextTokens(composedSystemPrompt) + historyMessages.reduce((sum, m) => sum + estimateMessageTokens(m), 0);
		const budget = model.contextWindow - COMPACTION_RESERVE_TOKENS;
		if (prefixTokens > budget) {
			onEvent({
				type: "system",
				kind: "context_overflow",
				text: `本次上下文较长（预估约 ${prefixTokens} tokens，模型窗口 ${model.contextWindow}）：最早的历史已按预算裁剪，较早的对话细节可能不再可见。`,
			});
		}
	}
	const agent = new agentCore.Agent({
		initialState: {
			systemPrompt: composedSystemPrompt,
			model,
			messages: assembler ? historyMessages : dropLeadingOrphanToolResults(converted.messages.slice(-HISTORY_WINDOW_MESSAGES)),
			tools: gatedTools,
			thinkingLevel,
		},
		streamFn: (m, context, options) => models.streamSimple(m, context, options),
		...(sessionId ? { sessionId } : {}),
		...(botId ? gateHooks(botId, sessionId ?? "") : {}),
		...(assembler
			? {
					transformContext: (messages: AgentMessage[]) => assembler.transformContext(messages),
					prepareRequest: ({ model: requestModel }: { model?: { id?: string } }) => {
						assembler.notePrepareRequest(requestModel?.id);
						return undefined;
					},
				}
			: {}),
		...(budget ? { finishTurn: budgetFinishTurn(budget) } : {}),
	});
	const state = { finalText: "", liveText: "" };
	const unsubscribe = subscribeChatEvents(agent, onEvent, thinkingLevel, state, sessionId);
	if (sessionId) liveAgents.set(sessionId, agent);
	if (botId && sessionId) registerLiveRun(botId, sessionId, () => agent.abort());
	try {
		await agent.prompt(message);
	} catch (err) {
		throw (
			consumeUserAbort(sessionId, state) ??
			// 模型错误带上已流出的半截文本（R2）：宿主落 interrupted 条目，
			// 直播看到的文本在刷新后不凭空消失——与用户中止同口径。
			Object.assign(new Error(modelErrorMessage((err as { message?: unknown } | null | undefined)?.message ?? err)), {
				code: "MODEL_ERROR",
				partialText: state.liveText || state.finalText,
			})
		);
	} finally {
		unsubscribe();
		// 装配记录落盘（P2-6）：挂在会话流水上（kind: context_assembly），
		// 按 sessionId 经 GET /api/sessions/:sessionId/context 可读；
		// 落盘失败不挡对话本身。
		if (assembler && botId && sessionId && assembler.hasRecords()) {
			try {
				appendSession(botId, {
					role: "system",
					kind: "context_assembly",
					sessionId,
					modelId: cfg.modelId,
					stages: assembler.records(),
					assembledAt: new Date().toISOString(),
					// 预算计数快照（P2-8）：这一段 run 的步数/token/
					// 外部调用与是否跳闸，随装配记录一起可读。
					...(budget ? { budget: budget.snapshot() } : {}),
				});
			} catch {
				/* 装配记录落盘失败不挡对话本身 */
			}
		}
		if (sessionId && liveAgents.get(sessionId) === agent) liveAgents.delete(sessionId);
		if (botId && sessionId) clearLiveRun(botId, sessionId);
	}
	if (agent.state?.errorMessage) {
		throw (
			consumeUserAbort(sessionId, state) ??
			Object.assign(new Error(modelErrorMessage(agent.state.errorMessage)), { code: "MODEL_ERROR", partialText: state.liveText || state.finalText })
		);
	}
	if (sessionId) userAbortedSessions.delete(sessionId);
	return { text: state.finalText };
}

// 待批恢复（进程重启后批准）：从会话 JSONL 重建 transcript——本轮之前的
// 对话按文本历史（toPiMessages 同口径），本轮 = user 条目 + 一条只含待批
// 工具调用的 assistant 消息（待批集合的取法见函数内注释：按 toolCallId
// 取最后一条且仍为 pending、且 ToolApproval 记录未终结，按 seq 排序）；
// 新建 Agent 后走 resolveToolCall（不得用 continue()，
// 基座在 last 为 assistant 时会抛错）。续跑的事件经 onEvent 交回调用方
// 落盘；若续跑中又有同批调用进 ask，本函数返回的 promise 会停泊在那次
// 等待上（调用方应以 trackBackgroundRun 托住、不要直接 await 到底）。
export async function resumeToolApproval({
	botId,
	sessionId,
	toolCallId,
	decision,
	onEvent,
	runsMorningScan,
}: {
	botId: string;
	sessionId: string;
	toolCallId: string;
	decision: "allow" | "deny";
	onEvent: (event: ChatEvent) => void;
	// 该 bot 是否挂晨间扫描（宿主传入，系统段的自我事实用；缺省 false）
	runsMorningScan?: boolean;
}): Promise<{ text: string }> {
	const bot = getBot(botId);
	if (!bot) throw Object.assign(new Error(`bot 不存在: ${botId}`), { code: "BOT_NOT_FOUND" });
	const cfg = modelConfig();
	if (!cfg.configured) {
		throw Object.assign(new Error("未配置模型：请在设置中配置模型（端点与 API Key），或设置 PIPER_MODEL_API_KEY 后重试。"), {
			code: "MODEL_NOT_CONFIGURED",
		});
	}
	const entries = readSession(botId);
	const turn = entries.filter((e) => e.sessionId === sessionId);
	const userEntry = turn.find((e) => e.role === "user");
	// 待批集合的取法（P2-4，#35 审计留项）：同一 toolCallId 在流水里有
	// pending 与终态两条（先落盘 pending、终态后补一条），按 toolCallId 取
	// 最后一条为准——最后一条仍是 pending 才算待批。还要再看 ToolApproval
	// 记录本身：记录已是终态（executed / rejected / cancelled / failed）
	// 的调用绝不重建进 transcript——典型场景是同批第一个调用已在原 run
	// 里执行完、进程停在第二个待批上时被杀：第一个调用的终态条目还没来
	// 得及落盘（回合浮动收尾未跑），只看流水会把它当待批重新批准、重复
	// 发评论。记录为 pending / approved 的才可恢复；无记录（异常）时按
	// 流水口径保留。
	const lastToolByCall = new Map<string, SessionEntry>();
	for (const e of turn) {
		if (e.role === "tool" && e.toolCallId) lastToolByCall.set(String(e.toolCallId), e);
	}
	const pendingTools = [...lastToolByCall.values()]
		.filter((e) => e.status === "pending")
		.filter((e) => {
			const rec = findToolApprovalByToolCall(sessionId, String(e.toolCallId));
			return !rec || rec.status === "pending" || rec.status === "approved";
		})
		.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
	if (!userEntry || !pendingTools.some((t) => t.toolCallId === toolCallId)) {
		throw Object.assign(new Error("会话记录里找不到该待批调用，无法恢复执行"), { code: "RESUME_NOT_FOUND" });
	}
	// 快照回传与冲突拒绝（P2-5，#33 MAJOR-2 宿主契约）：transcript 里的
	// 是模型原始参数，被批准的是落盘记录的 argsSnapshot（正文可能已在
	// pending 时被改过）。恢复放行必须把快照经 resolveToolCall 的
	// arguments 传回；流水参数与快照在 body 之外对不上（落盘被篡改或
	// 写坏）时由 ToolApproval 层判冲突、这里拒绝恢复，绝不执行对不上
	// 的参数。记录缺失（异常）时无快照可传，按流水原参数走基座默认。
	const targetTool = pendingTools.find((t) => t.toolCallId === toolCallId);
	const approvalRecord = findToolApprovalByToolCall(sessionId, toolCallId);
	if (approvalRecord) {
		const conflict = snapshotConflictReason(approvalRecord, targetTool?.args);
		if (conflict) {
			throw Object.assign(new Error(`待批记录与会话流水不一致（${conflict}），已拒绝恢复执行`), { code: "SNAPSHOT_CONFLICT" });
		}
	}
	const { agentCore } = await loadRuntime();
	const { models, model, thinkingLevel } = await buildModelsAndModel(cfg);
	const zeroUsage: Usage = {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	const assistantMessage: AssistantMessage = {
		role: "assistant",
		content: pendingTools.map((t) => ({
			type: "toolCall" as const,
			id: String(t.toolCallId),
			name: String(t.name),
			arguments: (t.args ?? {}) as ToolCall["arguments"],
		})),
		api: "openai-completions",
		provider: "piper",
		model: cfg.modelId,
		usage: zeroUsage,
		stopReason: "toolUse",
		timestamp: Date.now(),
	};
	const tools = agentToolsForBot(bot, sessionId);
	const messages: Message[] = [
		...toPiMessages(entries.filter((e) => e.sessionId !== sessionId), cfg),
		{ role: "user", content: [{ type: "text", text: String(userEntry.text ?? "") }], timestamp: Date.now() },
		assistantMessage,
	];
	// 系统段与主链路同形（R10）：重启续跑的模型不能丢自我事实、凭据
	// 红线、about_me 与工具说明——只给 bot.systemPrompt 的话，续跑段
	// 的行为口径与正常路径不一致。
	const toolNote = tools.length
		? `\n\n你可以使用这些工具：${tools.map((t) => t.name).join("、")}。其中写操作工具会先经用户批准才会真正执行；工具被拒绝或失败时，把原因如实告诉用户，不要编造结果。`
		: "";
	const composedSystemPrompt = `${bot.systemPrompt}\n\n${botSelfFacts(bot, { runsMorningScan: runsMorningScan ?? false })}\n\n\n${readAboutMe()}${toolNote}`;
	// 预算（P2-8）：续跑是新的一段 run，计数器重新起算（人工批准
	// 本身就是一道闸）；外部工具同样经 execute 闸计数/拦截。
	const budget = createRunBudget(botId, sessionId, (text) => onEvent({ type: "system", kind: "budget_trip", text }));
	const gatedTools = withBudgetGate(tools, budget);
	const agent = new agentCore.Agent({
		initialState: {
			systemPrompt: composedSystemPrompt,
			model,
			messages,
			tools: gatedTools,
			thinkingLevel,
		},
		streamFn: (m, context, options) => models.streamSimple(m, context, options),
		...gateHooks(botId, sessionId),
		finishTurn: budgetFinishTurn(budget),
	});
	const state = { finalText: "", liveText: "" };
	const unsubscribe = subscribeChatEvents(agent, onEvent, thinkingLevel, state, sessionId);
	liveAgents.set(sessionId, agent);
	registerLiveRun(botId, sessionId, () => agent.abort());
	try {
		await agent.resolveToolCall(toolCallId, {
			decision,
			...(decision === "allow" && approvalRecord?.argsSnapshot != null ? { arguments: approvalRecord.argsSnapshot } : {}),
		});
	} catch (err) {
		throw (
			consumeUserAbort(sessionId, state) ??
			Object.assign(new Error(modelErrorMessage((err as { message?: unknown } | null | undefined)?.message ?? err)), {
				code: "MODEL_ERROR",
				partialText: state.liveText || state.finalText,
			})
		);
	} finally {
		unsubscribe();
		if (liveAgents.get(sessionId) === agent) liveAgents.delete(sessionId);
		clearLiveRun(botId, sessionId);
	}
	if (agent.state?.errorMessage) {
		throw (
			consumeUserAbort(sessionId, state) ??
			Object.assign(new Error(modelErrorMessage(agent.state.errorMessage)), { code: "MODEL_ERROR", partialText: state.liveText || state.finalText })
		);
	}
	userAbortedSessions.delete(sessionId);
	return { text: state.finalText };
}
// 设置页「测试连接」：用候选配置（overrides 覆盖已生效配置的对应字段）打一次最小请求。
// 只回 {ok} 或 {ok:false, error}，不抛错、不把 Key 写进返回值。15 秒超时，坏端点不会挂死进程。
export async function testModelConfig(overrides: { apiKey?: string; baseUrl?: string; modelId?: string } = {}): Promise<{ ok: boolean; error?: string }> {
	const base = modelConfig();
	const cfg: ModelConfig = {
		configured: false,
		apiKey: overrides.apiKey || base.apiKey,
		baseUrl: overrides.baseUrl || base.baseUrl,
		modelId: overrides.modelId || base.modelId,
		// 测试连接不消费思考挡位（completeSimple 不传挡位），沿用当前生效值占位。
		thinkingLevel: base.thinkingLevel,
	};
	cfg.configured = Boolean(cfg.apiKey);
	if (!cfg.configured) return { ok: false, error: "未配置 API Key" };
	try {
		const { models, model } = await buildModelsAndModel(cfg);
		const res = await models.completeSimple(
			model,
			{ messages: [{ role: "user", content: [{ type: "text", text: "ping" }], timestamp: Date.now() }] },
			{ maxTokens: 8, signal: AbortSignal.timeout(15000) },
		);
		if (res?.stopReason === "error") {
			return { ok: false, error: redact(String(res.errorMessage || "模型返回错误")).slice(0, 300) };
		}
		return { ok: true };
	} catch (err) {
		return { ok: false, error: redact(String((err as { message?: unknown } | null | undefined)?.message || err)).slice(0, 300) };
	}
}

// 用模型判「是否真的要建 bot」并抽取草案字段，一次调用两个作用。带 30 秒
// 硬超时（端点卡住时用户面对永不收尾的「正在思考」）；signal 是用户中止句柄。
// 返回 null 仅一种情形：模型未配置——调用方走规则兜底（无模型也能建 bot 是
// 既有契约，回归 13/14 钉住）。create=false 是模型对意图的否定判定：调用方
// 把回合落回普通对话。超时与端点错误上抛带明确文案给错误卡，不静默回落
// 规则兜底（配置了模型还出「一个」这类语义错乱的草案卡就是倒退）。
export async function extractDraftWithModel(message: string, signal?: AbortSignal): Promise<DraftIntentResult | null> {
	const cfg = modelConfig();
	if (!cfg.configured) return null;
	const timeout = AbortSignal.timeout(30_000);
	try {
		const { models, model } = await buildModelsAndModel(cfg);
		const res = await models.completeSimple(
			model,
			{
				systemPrompt:
					"你负责判断用户这条消息是否为「新建 bot」请求，并抽取草案。只输出一个 JSON 对象，不要输出任何其他文字。不是建 bot 请求（日常提问、闲聊、只是打听能不能建 bot 或询问建 bot 流程）时输出 {\"create\": false}。用户明确要求现在就建一个 bot 时输出 {\"create\": true, \"name\": \"bot 名字\", \"systemPrompt\": \"职责描述（即 system prompt 主体）\", \"tools\": [\"工具名\"], \"repos\": [\"owner/repo\"]}，tools 与 repos 没有就给空数组。",
				messages: [{ role: "user", content: [{ type: "text", text: message }], timestamp: Date.now() }],
			},
			{ signal: signal ? AbortSignal.any([signal, timeout]) : timeout },
		);
		const text = textOf(res);
		const m = text.match(/\{[\s\S]*\}/);
		// 模型没按契约给 JSON：可见错误，不静默当作「无意图」（那会悄悄弄死草案
		// 功能），也不回落规则抽取。JSON.parse 失败同走外层 catch 的 DRAFT_ERROR。
		if (!m) {
			throw Object.assign(new Error("模型没有按要求输出判定结果（未找到 JSON），请重试。"), { code: "DRAFT_ERROR" });
		}
		// 模型输出是外部数据：JSON 形状在下方逐字段收窄后才组装草案。
		const parsed: any = JSON.parse(m[0]);
		if (parsed.create !== true) return { create: false };
		// 意图明确但字段不可用（名字过不了闸门 / 缺职责描述）→ draft:null，
		// 调用方发澄清消息，不出垃圾卡。
		const name = gateDraftName(parsed.name);
		if (!name || !parsed.systemPrompt) return { create: true, draft: null };
		return {
			create: true,
			draft: {
				name,
				systemPrompt: String(parsed.systemPrompt),
				tools: Array.isArray(parsed.tools) ? parsed.tools.map(String) : [],
				repos: Array.isArray(parsed.repos) ? parsed.repos.map(String) : [],
				memoryScope: "self+about-me",
				source: "model",
			},
		};
	} catch (err) {
		if (signal?.aborted) throw err;
		if (timeout.aborted) {
			throw Object.assign(new Error("草案生成超时（30 秒无响应）。请稍后重试，或直接在 Bot 列表里手动创建。"), { code: "DRAFT_TIMEOUT" });
		}
		throw Object.assign(new Error(`草案生成失败：${modelErrorMessage((err as { message?: unknown } | null | undefined)?.message ?? err)}`), {
			code: "DRAFT_ERROR",
		});
	}
}

// 名字质量闸门（R13）：模型从「创建一个 bot」这类话里真会抽出「一个」「新 Bot」
// 这类语义空泛的名字，直接弹卡就是垃圾卡。剥掉量词前缀再判：「一个监控站」剥成
// 「监控站」算合格；剥完不足 2 字或整名命中停用词表即不合格（返回 null，调用方
// 发澄清消息）。停用词整名匹配，不伤「仓库助手」这类含词合法名。
const DRAFT_NAME_STOP = new Set(["一个", "新 bot", "新bot", "bot", "机器人", "助手"]);

export function gateDraftName(name: unknown): string | null {
	const stripped = String(name ?? "")
		.trim()
		.replace(/^(一个|一种|一台|一位|某个|某|新的?|这个)\s*/, "")
		.trim();
	if (stripped.length < 2) return null;
	if (DRAFT_NAME_STOP.has(stripped.toLowerCase())) return null;
	return stripped.slice(0, 60);
}

// 规则兜底抽取：识别「创建 bot / 创建一个 X bot / 名叫 X」等说法。R13 起只
// 服务于未配置模型路径（配置了模型时 create=false 由模型判定、字段不合格走
// 澄清消息，不再回落到这里出语义错乱的卡）。行为不变，标签明确标 rules。
export function extractDraftByRules(message: unknown): BotDraft {
	const text = String(message);
	let name: string | null = null;
	const patterns = [
		/名叫\s*[「"']?([^\s」"']{1,30})/,
		/名字(?:是|叫)\s*[「"']?([^\s」"']{1,30})/,
		/创建(?:一个|个)?\s*[「"']?([^\s，。,「」"']{1,30})[」"']?\s*(?:bot|机器人|Bot|BOT)/,
		/创建一个\s*[「"']?([^\s，。,「」"']{1,30})/,
	];
	for (const re of patterns) {
		const m = text.match(re);
		if (m) {
			name = m[1].replace(/^(bot|Bot|BOT)$/, "") || null;
			if (name) break;
		}
	}
	const duty = text
		.replace(/.*?(?:负责|用来|用于|帮我|职责是|职责为)\s*/, (s) => (s.includes("负责") || s.includes("职责") ? "" : s))
		.trim();
	return {
		name: name || "新 Bot",
		systemPrompt: duty && duty !== text ? duty : `你是由主 bot 协助创建的 bot。原始需求：${text}`,
		tools: [],
		repos: [...text.matchAll(/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/g)].map((m) => m[1]).filter((r) => !r.includes("..")),
		memoryScope: "self+about-me",
		source: "rules",
	};
}

// 廉价正则预筛（R13 保留）：只负责「这句话值得花一次模型调用去判意图」，
// 宁可放过（正则命中但模型判 create=false 的消息落回普通对话，只多一次轻量
// 调用），判意图的最终裁决权在模型。
export function looksLikeCreateBotIntent(message: unknown): boolean {
	const t = String(message);
	return /(创建|新建|建一?个|加一?个).{0,12}(bot|Bot|BOT|机器人)/.test(t) || /(bot|Bot|BOT|机器人).{0,8}(创建|新建)/.test(t);
}
