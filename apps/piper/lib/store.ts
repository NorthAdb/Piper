// Piper 数据层：文件优先存储。
// 布局（apps/piper/data/，运行时生成，已被 .gitignore 排除）：
//   bots.json                 bot 元数据（规格四：SQLite 只存元数据——雏形先用 JSON 文件，接口不变）
//   about-me.md               账号级「关于我」：全 bot 可读、仅主 bot 可写（写入在服务端按 canManageBots 校验）
//   workspaces/<botId>/       每 bot 隔离工作区；memory.md 为该 bot 的记忆（雏形只读展示）
//   sessions/<botId>.jsonl    每 bot 独立会话流水（一行一条）
//   artifacts/<id>.md         产物（Markdown），文件头注释里带结构化元数据
//   routines.json             routine 定义 + 上次运行结果
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync, readdirSync, renameSync, rmSync, lstatSync, readlinkSync, statSync } from "node:fs";
import type { Stats, WriteFileOptions } from "node:fs";
import { join, dirname, resolve, sep, parse, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { redact } from "./redact.ts";

// ---------- 共享数据形状（落盘 JSON 的属主口径，其他模块一律引用这里） ----------

export interface Bot {
	id: string;
	name: string;
	systemPrompt: string;
	tools: string[];
	memoryScope: string;
	repos: string[];
	routines: string[];
	isMain: boolean;
	canManageBots: boolean;
	createdAt: string;
	// P2-2：除自身工作区根外，额外允许文件工具访问的根（绝对路径，或相对
	// DATA_DIR 解析）。缺省 []；旧 bots.json 没有该字段时按 [] 读（listBots 归一）。
	workspaceAllowedRoots?: string[];
	// 工具用户配置（P3，工具真管理）：按模型侧工具名逐个覆盖——enabled=false
	// 停用（不物化、页签如实标注），policy 在 allow↔ask 间互调（deny 是策略
	// 底线，不可配置也不可翻案）。缺省 {}；旧数据没有该字段时按 {} 读。
	toolConfig?: Record<string, ToolConfigEntry>;
}

export interface ToolConfigEntry {
	enabled?: boolean;
	policy?: "allow" | "ask";
}

// 建 bot 入参：来自请求体（wire 输入），字段在 createBot 内逐个收窄，
// 这里只钉住「可能出现哪些键」。
export interface BotInput {
	id?: string;
	name?: unknown;
	systemPrompt?: unknown;
	tools?: unknown;
	memoryScope?: unknown;
	repos?: unknown;
	routines?: unknown;
	canManageBots?: unknown;
	workspaceAllowedRoots?: unknown;
	toolConfig?: unknown;
}

export interface BotPatch {
	name?: string;
	systemPrompt?: string;
	tools?: string[];
	memoryScope?: string;
	repos?: string[];
	routines?: string[];
	canManageBots?: boolean;
	workspaceAllowedRoots?: string[];
	toolConfig?: Record<string, ToolConfigEntry>;
}

export interface Routine {
	id: string;
	botId: string;
	name: string;
	description: string;
	schedule: string;
	scheduleText: string;
	lastRunAt: string | null;
	lastArtifactId: string | null;
	lastStatus: string | null;
	[key: string]: unknown;
}

// 会话流水条目：一行一条 JSON。已知字段逐个钉住，其余（system 条目的
// 结构化载荷等）经索引签名保留，与 appendSession 的透传语义一致。
export interface SessionEntry {
	role: string;
	text?: string;
	kind?: string;
	code?: string;
	sessionId?: string;
	draft?: unknown;
	toolCallId?: string;
	name?: string;
	args?: unknown;
	result?: unknown;
	status?: string;
	seq?: number;
	startedAt?: number;
	endedAt?: number;
	durationMs?: number;
	level?: string;
	truncated?: boolean;
	ts?: string;
	[key: string]: unknown;
}

export interface ArtifactMeta {
	id: string;
	botId: string | null;
	kind: string;
	title: string;
	createdAt: string | null;
}

export interface ArtifactDetail {
	id: string;
	body: string;
	botId?: string | null;
	kind?: string;
	title?: string;
	createdAt?: string | null;
}

// 应用根目录（apps/piper）：本文件在源码布局下位于 lib/、构建后位于 dist/lib/，
// 两处到应用根的层数不同，固定层数推导必然有一处错位——改为从本文件目录向上
// 逐级找 package.json 所在目录（apps/piper/package.json 先于仓库根命中）。
function findAppDir(): string {
	let dir = dirname(fileURLToPath(import.meta.url));
	for (;;) {
		if (existsSync(join(dir, "package.json"))) return dir;
		const parent = dirname(dir);
		if (parent === dir) throw new Error("无法定位 Piper 应用根目录（向上未找到 package.json）");
		dir = parent;
	}
}
export const APP_DIR = findAppDir();
// 数据目录：缺省 apps/piper/data；可用 PIPER_DATA_DIR 覆盖（相对路径按进程 cwd 解析）。
// R4 起所有测试/回归脚本都经它指向临时目录，与用户真实 data/ 完全隔离。
export const DATA_DIR = process.env.PIPER_DATA_DIR ? resolve(process.env.PIPER_DATA_DIR) : join(APP_DIR, "data");
const BOTS_FILE = join(DATA_DIR, "bots.json");
const ROUTINES_FILE = join(DATA_DIR, "routines.json");
const ABOUT_ME_FILE = join(DATA_DIR, "about-me.md");

const SEED_BOTS: Bot[] = [
	{
		id: "piper-main",
		name: "Piper",
		systemPrompt:
			"你是 Piper，用户的总管家 bot。你负责统筹所有 bot：理解用户需求、把活分派给合适的 bot、汇总结果；用户想新建 bot 时，你替他把 Bot 草案卡填好请他确认（未确认不落库）。回答简洁、直接。",
		tools: ["bots.draft", "bots.manage", "about-me.write"],
		memoryScope: "self+about-me",
		repos: [],
		routines: [],
		isMain: true,
		canManageBots: true,
		createdAt: "2026-11-10T00:00:00.000Z",
	},
	{
		id: "repo-keeper",
		name: "仓库管家",
		systemPrompt:
			"你是仓库管家，一个面向开发者运维的 bot，负责盯住绑定的 GitHub 仓库：CI 红绿、待处理 PR 与 issue、最近提交。你只做只读巡检与汇报，不擅自改代码或合并 PR；发现异常先汇报并给出证据链接。",
		tools: ["github.read", "github_comment"],
		memoryScope: "self+about-me",
		repos: ["NorthAdb/LinkForge", "NorthAdb/Loom"],
		routines: ["morning-scan"],
		isMain: false,
		canManageBots: false,
		createdAt: "2026-11-10T00:00:00.000Z",
	},
];

// 预置 bot 按 id 查（P2-9 试用后修复）：工具页签据此算「预置声明缺口」
// ——旧版本种子建的预置 bot 不会随升级自动获得后来新增的工具声明
//（如仓库管家的 github_comment），缺口只报给界面、由用户一键补齐，
// 本函数只读种子、不动用户数据。
export function presetBotById(id: string): Bot | null {
	return SEED_BOTS.find((b) => b.id === id) ?? null;
}

const SEED_ROUTINES: Routine[] = [
	{
		id: "morning-scan",
		botId: "repo-keeper",
		name: "晨间仓库扫描",
		description: "只读扫描绑定仓库的 commits / PR / issue / CI 概况，生成 Markdown 日报存入产物。",
		schedule: "08:00",
		scheduleText: "每日 08:00（Asia/Hong_Kong，进程内定时）",
		lastRunAt: null,
		lastArtifactId: null,
		lastStatus: null,
	},
];

const SEED_ABOUT_ME = `# 关于我

- 身份：研二硕士（网络空间安全），开发者。
- GitHub：NorthAdb；主力仓库 LinkForge（已冻结 3.0.0）、Loom（自托管个人 Agent）。
- 偏好：证据优先——结论要有实测或来源支撑；汇报先给结论与证据，再讲过程。
- 作息：待补充。
`;

function ensureDir(p: string): void {
	mkdirSync(p, { recursive: true });
}

function readJson<T>(file: string, fallback: T): T {
	if (!existsSync(file)) return fallback;
	try {
		// 落盘 JSON 是本进程自己写的属主数据，形状由调用方给出的 T 断言。
		return JSON.parse(readFileSync(file, "utf8")) as T;
	} catch {
		return fallback;
	}
}

function writeJson(file: string, data: unknown): void {
	writeFileSync(file, JSON.stringify(data, null, 2) + "\n", "utf8");
}

// 整表重写走临时文件 + rename（R10）：写一半进程崩溃不会留下截断的文件，读者要么
// 看到旧内容、要么看到新内容（rename 在同一文件系统内是原子替换）。tmp 名带 pid，
// 避免并发写者踩同一个临时文件。设置文件与 findings.jsonl 的整表重写都经这里。
export function writeFileAtomicSync(file: string, content: string, options?: WriteFileOptions): void {
	const tmp = `${file}.tmp-${process.pid}`;
	writeFileSync(tmp, content, options);
	renameSync(tmp, file);
}

// ---------- 数据目录进程锁（R10） ----------
// 同一数据目录只允许一个 Piper 服务进程：两个进程同时整表重写 findings /
// notifications 等文件会互相踩踏（后写者覆盖先写者的更新）。锁文件 data/piper.lock
// 只存持有者 pid；启动时若已有存活进程持有则拒绝启动，pid 不存在则视为陈旧锁接管。
const LOCK_FILE = join(DATA_DIR, "piper.lock");

function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException | undefined)?.code === "EPERM";
	}
}

// 抢锁成功返回释放函数（只删自己持有的锁）；已有存活进程时抛错，调用方拒绝启动。
export function acquireDataLock(): () => void {
	ensureDir(DATA_DIR);
	const writeOwn = () => writeFileSync(LOCK_FILE, `${process.pid}\n`, { flag: "wx" });
	try {
		writeOwn();
	} catch (err) {
		if ((err as NodeJS.ErrnoException | undefined)?.code !== "EEXIST") throw err;
		let holder = NaN;
		try {
			holder = Number(readFileSync(LOCK_FILE, "utf8").trim());
		} catch {
			/* 锁文件读不出内容，按陈旧处理 */
		}
		if (Number.isInteger(holder) && holder > 0 && holder !== process.pid && pidAlive(holder)) {
			throw new Error(`数据目录 ${DATA_DIR} 已被另一个 Piper 进程占用（pid ${holder}），拒绝启动；请先停掉已有进程，或换 PIPER_DATA_DIR。`);
		}
		// 陈旧锁：持有进程已退出或内容无效——删掉重抢（单机单用户，竞态窗口可接受）。
		rmSync(LOCK_FILE, { force: true });
		writeOwn();
	}
	let released = false;
	return function releaseDataLock() {
		if (released) return;
		released = true;
		try {
			if (Number(readFileSync(LOCK_FILE, "utf8").trim()) === process.pid) rmSync(LOCK_FILE, { force: true });
		} catch {
			/* 锁已被接管或删除，无需处理 */
		}
	};
}

// 路径真实解析（工作区硬闸的判定基础，botWorkspace / WorkspaceGuard 共用）：
// 逐分量 lstat，符号链接按 readlink 展开（相对目标按链接所在目录解析），
// 悬挂链接（目标尚不存在）也照样算出最终落点；真正不存在的分量只可能出现在
// 已解析前缀之后（其下不可能再有链接），按字面拼回。
// 不能用 existsSync/realpathSync 做这件事：它们跟随链接，悬挂链接会被误判为
// 「不存在」，其目标就此漏过判定——writeFileSync 随后跟随该链接把文件写到
// 界外（P2-2 审计 BLOCKER 的根因）。
const MAX_SYMLINK_EXPANSIONS = 40;
export function resolveRealPath(absPath: string): string {
	let pending = resolve(absPath);
	let expansions = 0;
	for (;;) {
		const { root } = parse(pending);
		const components = pending.slice(root.length).split(sep).filter((part) => part.length > 0);
		let prefix = root;
		let restarted = false;
		for (let i = 0; i < components.length; i += 1) {
			const candidate = join(prefix, components[i]);
			let stat: Stats;
			try {
				stat = lstatSync(candidate);
			} catch (err) {
				if ((err as { code?: unknown } | null | undefined)?.code === "ENOENT") {
					// 该分量不存在：其后分量不可能是链接，整体按字面拼回
					return join(prefix, ...components.slice(i));
				}
				throw err;
			}
			if (stat.isSymbolicLink()) {
				expansions += 1;
				if (expansions > MAX_SYMLINK_EXPANSIONS) throw new Error(`符号链接展开次数过多: ${absPath}`);
				const target = readlinkSync(candidate);
				const targetAbs = isAbsolute(target) ? target : join(dirname(candidate), target);
				const rest = components.slice(i + 1);
				pending = rest.length ? join(targetAbs, ...rest) : targetAbs;
				restarted = true;
				break;
			}
			prefix = candidate;
		}
		if (!restarted) return prefix;
	}
}

export function isPathWithin(candidate: string, root: string): boolean {
	return candidate === root || candidate.startsWith(root + sep);
}

const BOT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function assertValidBotId(botId: string): void {
	if (typeof botId !== "string" || !BOT_ID_PATTERN.test(botId)) {
		throw new Error(`非法 botId: ${JSON.stringify(botId)}`);
	}
}

export function botWorkspace(botId: string): string {
	assertValidBotId(botId);
	const root = join(DATA_DIR, "workspaces");
	const candidate = join(root, botId);
	// 硬闸（P2-2）：工作区目录本身若被符号链接指到 workspaces/ 之外，
	// realpath 后越界，直接拒绝——不能让一个链接把整间工作区搬走。
	if (!isPathWithin(resolveRealPath(candidate), resolveRealPath(root))) {
		throw new Error(`bot 工作区越界: ${botId}`);
	}
	return candidate;
}

export function ensureData(): void {
	ensureDir(DATA_DIR);
	ensureDir(join(DATA_DIR, "workspaces"));
	ensureDir(join(DATA_DIR, "sessions"));
	ensureDir(join(DATA_DIR, "artifacts"));
	if (!existsSync(BOTS_FILE)) writeJson(BOTS_FILE, { bots: SEED_BOTS });
	if (!existsSync(ROUTINES_FILE)) writeJson(ROUTINES_FILE, { routines: SEED_ROUTINES });
	if (!existsSync(ABOUT_ME_FILE)) writeFileSync(ABOUT_ME_FILE, SEED_ABOUT_ME, "utf8");
	for (const bot of listBots()) ensureDir(botWorkspace(bot.id));
}

// ---------- bots ----------

// 工具用户配置的形状收窄（wire 输入）：只认 string 键 → { enabled?: boolean,
// policy?: "allow" | "ask" } 的对象，其余条目整条丢弃。deny 不在词表里
// （策略底线不可配置），非法值丢弃而不是猜测。
export function sanitizeToolConfig(input: unknown): Record<string, ToolConfigEntry> {
	if (!input || typeof input !== "object" || Array.isArray(input)) return {};
	const out: Record<string, ToolConfigEntry> = {};
	for (const [name, raw] of Object.entries(input as Record<string, unknown>)) {
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
		const entry: ToolConfigEntry = {};
		const r = raw as { enabled?: unknown; policy?: unknown };
		if (typeof r.enabled === "boolean") entry.enabled = r.enabled;
		if (r.policy === "allow" || r.policy === "ask") entry.policy = r.policy;
		if (entry.enabled !== undefined || entry.policy !== undefined) out[name] = entry;
	}
	return out;
}

export function listBots(): Bot[] {
	const { bots } = readJson<{ bots: Bot[] }>(BOTS_FILE, { bots: [] });
	// 旧数据兼容（P2-2）：workspaceAllowedRoots 缺失或非数组一律归一为 []，
	// 消费方（WorkspaceGuard 等）不必再各自判空。toolConfig（P3）同口径归一。
	const normalized = bots.map((b) => ({
		...b,
		workspaceAllowedRoots: Array.isArray(b.workspaceAllowedRoots) ? b.workspaceAllowedRoots.map(String) : [],
		toolConfig: sanitizeToolConfig(b.toolConfig),
	}));
	// 主 bot 置顶，其余按创建时间
	return normalized.sort((a, b) => Number(b.isMain) - Number(a.isMain) || String(a.createdAt).localeCompare(String(b.createdAt)));
}

export function getBot(id: string): Bot | null {
	return listBots().find((b) => b.id === id) ?? null;
}

export function createBot(input: BotInput): Bot {
	const bots = listBots();
	const id = input.id || `bot-${Date.now().toString(36)}`;
	// 校验必须在写盘之前（P2-2 审计 MAJOR）：先落盘再在 botWorkspace 处抛错，
	// 会把非法 id 留在 bots.json 里，之后 ensureData 每次启动都会再抛一次。
	assertValidBotId(id);
	if (bots.some((b) => b.id === id)) throw Object.assign(new Error(`bot id 已存在: ${id}`), { status: 409 });
	const bot: Bot = {
		id,
		name: String(input.name ?? "未命名 Bot").slice(0, 60),
		systemPrompt: String(input.systemPrompt ?? ""),
		tools: Array.isArray(input.tools) ? input.tools.map(String) : [],
		memoryScope: String(input.memoryScope ?? "self"),
		repos: Array.isArray(input.repos) ? input.repos.map(String) : [],
		routines: Array.isArray(input.routines) ? input.routines.map(String) : [],
		isMain: false,
		canManageBots: Boolean(input.canManageBots),
		workspaceAllowedRoots: Array.isArray(input.workspaceAllowedRoots) ? input.workspaceAllowedRoots.map(String) : [],
		toolConfig: sanitizeToolConfig(input.toolConfig),
		createdAt: new Date().toISOString(),
	};
	writeJson(BOTS_FILE, { bots: [...bots, bot] });
	ensureDir(botWorkspace(bot.id));
	return bot;
}

export function updateBot(id: string, patch: BotPatch): Bot | null {
	const bots = listBots();
	const idx = bots.findIndex((b) => b.id === id);
	if (idx < 0) return null;
	const cur = bots[idx];
	const next = {
		...cur,
		...(patch.name !== undefined ? { name: String(patch.name).slice(0, 60) } : {}),
		...(patch.systemPrompt !== undefined ? { systemPrompt: String(patch.systemPrompt) } : {}),
		...(patch.tools !== undefined ? { tools: patch.tools.map(String) } : {}),
		...(patch.memoryScope !== undefined ? { memoryScope: String(patch.memoryScope) } : {}),
		...(patch.repos !== undefined ? { repos: patch.repos.map(String) } : {}),
		...(patch.routines !== undefined ? { routines: patch.routines.map(String) } : {}),
		...(patch.workspaceAllowedRoots !== undefined ? { workspaceAllowedRoots: patch.workspaceAllowedRoots.map(String) } : {}),
		...(patch.toolConfig !== undefined ? { toolConfig: sanitizeToolConfig(patch.toolConfig) } : {}),
		// isMain / canManageBots 不允许通过普通编辑摘掉主 bot 的管理权
		isMain: cur.isMain,
		canManageBots: cur.isMain ? true : Boolean(patch.canManageBots ?? cur.canManageBots),
	};
	bots[idx] = next;
	writeJson(BOTS_FILE, { bots });
	return next;
}

export function deleteBot(id: string): boolean {
	const bots = listBots();
	const bot = bots.find((b) => b.id === id);
	if (!bot) return false;
	if (bot.isMain) throw Object.assign(new Error("主 bot 不可删除"), { status: 400 });
	writeJson(BOTS_FILE, { bots: bots.filter((b) => b.id !== id) });
	rmSync(botWorkspace(id), { recursive: true, force: true });
	return true;
}

// ---------- about-me ----------

// 「关于我」会注入每一轮对话的 system prompt，体积必须有上限（L0-3）。
export const ABOUT_ME_MAX_CHARS = 20000;

export function readAboutMe(): string {
	return existsSync(ABOUT_ME_FILE) ? readFileSync(ABOUT_ME_FILE, "utf8") : "";
}

// 写入唯一的 about-me.md（设置页、右栏记忆、对话注入三处同源，只此一份）。
// 超限在落盘前拒绝，原文件不动；落盘走临时文件 + rename，避免写一半损坏。
export function writeAboutMe(markdown: unknown): string {
	const text = String(markdown ?? "");
	if (text.length > ABOUT_ME_MAX_CHARS) {
		throw Object.assign(new Error(`「关于我」超过 ${ABOUT_ME_MAX_CHARS} 字符上限（当前 ${text.length}）`), { status: 413 });
	}
	ensureDir(DATA_DIR);
	const tmp = `${ABOUT_ME_FILE}.tmp`;
	writeFileSync(tmp, text, "utf8");
	renameSync(tmp, ABOUT_ME_FILE);
	return text;
}

// ---------- sessions ----------

function sessionFile(botId: string): string {
	return join(DATA_DIR, "sessions", `${botId}.jsonl`);
}

// 会话内存缓存（R12）：磁盘只做追加，读取驻内存——成熟 harness 的同款架构
//（pi coding-agent 的 session-manager、chat-demo 的会话存储）。缓存带期望文件
// 大小作指纹：readSession 先 stat，大小对得上才走缓存（全量解析省掉），对不上
// 即有外部写者（手改 JSONL、测试种子直写文件），全量重读并刷新指纹。自己的
// 追加按写入字节数推进期望值，缓存不因自己的写而失效。会话流水只追加、无截断
// 路径，大小指纹对「同尺寸改写」的病理性手改检不出（接受：数据目录进程锁保证
// 单进程写，正常情况没有并发写者）。缓存的条目是落盘对象本身：readSession 返回
// 的数组由消费方只读使用（filter/slice/序列化），不做原地修改——推入的对象一经
// 缓存即视为不可变。文件不存在记 size 0，首次创建（自己的或外部的）都会触发重读。
const sessionCache = new Map<string, { entries: SessionEntry[]; size: number }>();

export function appendSession(botId: string, entry: SessionEntry): void {
	ensureDir(join(DATA_DIR, "sessions"));
	// 会话 JSONL 是秘密禁入面（切片共同约束）：text 落盘前统一脱敏（R7），厂商错误
	// 回显 Key、用户误粘贴的令牌都不进流水。draft 等结构化字段不走文本脱敏。
	const safe = typeof entry?.text === "string" ? { ...entry, text: redact(entry.text) } : entry;
	const stamped: SessionEntry = { ts: new Date().toISOString(), ...safe };
	const line = JSON.stringify(stamped) + "\n";
	appendFileSync(sessionFile(botId), line, "utf8");
	// 缓存未加载时留给首次 readSession 全量读（含这条），两条路径不交叉漏项。
	const cached = sessionCache.get(botId);
	if (cached) {
		cached.entries.push(stamped);
		cached.size += Buffer.byteLength(line, "utf8");
	}
}

export function readSession(botId: string): SessionEntry[] {
	const file = sessionFile(botId);
	let size = 0;
	try {
		size = statSync(file).size;
	} catch {
		/* 文件不存在：按 0 与缓存指纹比对 */
	}
	const cached = sessionCache.get(botId);
	if (cached && cached.size === size) return cached.entries;
	const entries: SessionEntry[] =
		size > 0
			? (readFileSync(file, "utf8")
				.split("\n")
				.filter(Boolean)
				.map((line) => {
					try {
						return JSON.parse(line) as SessionEntry;
					} catch {
						// 尾行写一半（进程中断）不完整：静默跳过，与磁盘口径一致
						return null;
					}
				})
				.filter((e): e is SessionEntry => Boolean(e)))
			: [];
	sessionCache.set(botId, { entries, size });
	return entries;
}

// ---------- routines ----------

export function listRoutines(): Routine[] {
	return readJson<{ routines: Routine[] }>(ROUTINES_FILE, { routines: [] }).routines;
}

export function updateRoutine(id: string, patch: Partial<Routine>): Routine | null {
	const routines = listRoutines();
	const idx = routines.findIndex((r) => r.id === id);
	if (idx < 0) return null;
	routines[idx] = { ...routines[idx], ...patch };
	writeJson(ROUTINES_FILE, { routines });
	return routines[idx];
}

// ---------- artifacts ----------

export function saveArtifact({ botId, kind, title, body }: { botId: string; kind: string; title?: unknown; body?: unknown }): ArtifactMeta {
	ensureDir(join(DATA_DIR, "artifacts"));
	const ts = new Date();
	// id 的时间戳部分只有毫秒精度：同 kind 在同一毫秒连写会同 id 互相覆盖（第二轮
	// F11；实测紧循环连写 300 条只剩 21 条）。尾部加 6 位十六进制随机后缀保唯一，
	// 日期与 kind 前缀不变，按 id 读取/引用的既有路径不受影响。
	const id = `${ts.toISOString().slice(0, 10)}-${kind}-${ts.getTime().toString(36)}-${randomBytes(3).toString("hex")}`;
	// 产物正文拼外部数据（GitHub 响应、错误原文等），落盘前统一脱敏（R7）。
	const meta: ArtifactMeta = { id, botId, kind, title: redact(String(title ?? "")), createdAt: ts.toISOString() };
	writeFileSync(join(DATA_DIR, "artifacts", `${id}.md`), `<!-- piper-artifact ${JSON.stringify(meta)} -->\n${redact(String(body ?? ""))}`, "utf8");
	return meta;
}

export function listArtifacts(): ArtifactMeta[] {
	const dir = join(DATA_DIR, "artifacts");
	if (!existsSync(dir)) return [];
	return readdirSync(dir)
		.filter((f) => f.endsWith(".md"))
		.map((f) => {
			const raw = readFileSync(join(dir, f), "utf8");
			const m = raw.match(/^<!-- piper-artifact (.*) -->/);
			if (m) {
				try {
					return JSON.parse(m[1]);
				} catch {
					/* fall through */
				}
			}
			return { id: f.replace(/\.md$/, ""), botId: null, kind: "file", title: f, createdAt: null };
		})
		.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

export function readArtifact(id: string): ArtifactDetail | null {
	if (!/^[\w.-]+$/.test(id)) return null;
	const file = join(DATA_DIR, "artifacts", `${id}.md`);
	if (!existsSync(file)) return null;
	const raw = readFileSync(file, "utf8");
	const meta = listArtifacts().find((a) => a.id === id) ?? { id };
	return { ...meta, body: raw.replace(/^<!-- piper-artifact .* -->\n/, "") };
}

// ---------- memory ----------

export function readBotMemory(botId: string): string {
	const file = join(botWorkspace(botId), "memory.md");
	return existsSync(file) ? readFileSync(file, "utf8") : "";
}
