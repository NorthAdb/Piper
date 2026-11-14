// 工具真管理测试（P3）：Bot.toolConfig 的形状收窄、注册表对停用/策略
// 覆写的呈现、物化集合随之排除、PolicyEngine 的 allow↔ask 覆写与 deny
// 底线、配置与授权路由的校验与持久化。刻意不测 symlink 逃逸（本机
// Windows 无符号链接特权，test-tool-registry 已覆盖该口径）。
// A 段（进程内）：registry / policy / store 直读。
// B 段（真实 server）：PUT 校验与持久化、grants 路由。
// 用法（在 apps/piper 下）：node dist/scripts/test-tool-config.js
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const results: { seq: number; name: string; ok: boolean }[] = [];
let seq = 0;
function check(name: string, ok: boolean, detail = ""): void {
	seq += 1;
	results.push({ seq, name, ok });
	console.log(`${ok ? "PASS" : "FAIL"} ${String(seq).padStart(2, "0")} ${name}${ok ? "" : ` — ${detail}`}`);
}
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// ================= A 段：进程内 =================
const tmpA = mkdtempSync(join(tmpdir(), "piper-toolcfg-a-"));
process.env.PIPER_DATA_DIR = join(tmpA, "data");

const store = await import("../lib/store.ts");
store.ensureData();
const registry = await import("../lib/tool-registry.ts");
const policyMod = await import("../lib/policy.ts");

// 主 bot 默认没有 toolConfig：归一为空对象
check("A1 未配置的 bot toolConfig 归一为空对象", Object.keys(store.getBot("piper-main")?.toolConfig ?? {}).length === 0, JSON.stringify(store.getBot("piper-main")?.toolConfig));

// 覆写 workspace_write：ask → allow（记住授权之外的持久策略调整）
store.updateBot("piper-main", { toolConfig: { workspace_write: { policy: "allow" }, workspace_read: { policy: "ask" }, web_fetch: { enabled: false } } });
const mainBot = store.getBot("piper-main");
if (!mainBot) throw new Error("主 bot 缺失");
const items = registry.toolRegistryForBot(mainBot);
const write = items.find((t) => t.name === "workspace_write");
const read = items.find((t) => t.name === "workspace_read");
const fetchItem = items.find((t) => t.name === "web_fetch");
check(
	"A2 注册表呈现策略覆写：workspace_write policy=allow、workspace_read policy=ask、userConfig 回声同源",
	write?.policy === "allow" && read?.policy === "ask" && write?.userConfig?.policy === "allow" && read?.userConfig?.policy === "ask",
	`write=${JSON.stringify(write?.policy)}/${JSON.stringify(write?.userConfig)} read=${JSON.stringify(read?.policy)}`,
);
check(
	"A3 停用的工具 modelExposure 转 hidden 且不进物化集合",
	fetchItem?.modelExposure === "hidden" &&
		!registry.agentToolsForBot(mainBot, "s-test").some((t) => t.name === "web_fetch") &&
		registry.agentToolsForBot(mainBot, "s-test").some((t) => t.name === "workspace_write"),
	`fetch=${JSON.stringify(fetchItem?.modelExposure)} materialized=${JSON.stringify(registry.agentToolsForBot(mainBot, "s-test").map((t) => t.name))}`,
);
check(
	"A4 PolicyEngine 覆写：write ask→allow、read allow→ask",
	policyMod.PolicyEngine.decide({ botId: "piper-main", toolName: "workspace_write", args: { path: "a.txt" } }) === "allow" &&
		policyMod.PolicyEngine.decide({ botId: "piper-main", toolName: "workspace_read", args: { path: "a.txt" } }) === "ask",
	`write=${policyMod.PolicyEngine.decide({ botId: "piper-main", toolName: "workspace_write", args: { path: "a.txt" } })} read=${policyMod.PolicyEngine.decide({ botId: "piper-main", toolName: "workspace_read", args: { path: "a.txt" } })}`,
);
check(
	"A5 deny 底线不可翻案：未知工具恒 deny",
	policyMod.PolicyEngine.decide({ botId: "piper-main", toolName: "totally_unknown", args: {} }) === "deny",
	`actual=${policyMod.PolicyEngine.decide({ botId: "piper-main", toolName: "totally_unknown", args: {} })}`,
);
// 形状收窄：非法条目整条丢弃，deny 词表不进配置
store.updateBot("piper-main", {
	toolConfig: { workspace_write: { policy: "allow" }, bad_entry: { policy: "deny" }, another: "junk" } as unknown as Record<string, { enabled?: boolean; policy?: "allow" | "ask" }>,
});
check(
	"A6 非法配置条目被丢弃（deny 词表与非对象形状不落库）",
	Object.keys(store.getBot("piper-main")?.toolConfig ?? {}).sort().join(",") === "workspace_write",
	`actual=${JSON.stringify(store.getBot("piper-main")?.toolConfig)}`,
);

// ================= B 段：真实 server =================
const PORT = 4391;
const BASE = `http://127.0.0.1:${PORT}`;
const tmpB = mkdtempSync(join(tmpdir(), "piper-toolcfg-b-"));
const env: NodeJS.ProcessEnv = { ...process.env, PORT: String(PORT), PIPER_DATA_DIR: join(tmpB, "data") };
delete env.PIPER_TOKEN;
delete env.PIPER_HOST;
for (const k of ["PIPER_MODEL_API_KEY", "OPENAI_API_KEY", "PIPER_MODEL_BASE_URL", "PIPER_MODEL_ID", "GITHUB_TOKEN"]) delete env[k];
const proc = spawn("node", ["dist/server.js"], { cwd: process.cwd(), env, stdio: ["ignore", "pipe", "pipe"] });
let serverLog = "";
proc.stdout.on("data", (d) => (serverLog += d));
proc.stderr.on("data", (d) => (serverLog += d));

let cookie = "";
async function req(path: string, init: RequestInit = {}): Promise<{ status: number; json: any }> {
	const res = await fetch(BASE + path, {
		...init,
		headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}), ...(init.headers || {}) },
	});
	const text = await res.text();
	let json: any = null;
	try {
		json = JSON.parse(text);
	} catch {
		/* 非 JSON */
	}
	return { status: res.status, json };
}

try {
	let ready = false;
	for (let i = 0; i < 60 && !ready; i++) {
		if (proc.exitCode !== null) break;
		try {
			const res = await fetch(`${BASE}/api/bots`);
			ready = res.status === 401;
		} catch {
			/* 还没起来 */
		}
		if (!ready) await sleep(250);
	}
	check("B1 server 在隔离目录启动成功", ready, serverLog.slice(-300));
	const login = await fetch(`${BASE}/api/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: "piper-dev" }) });
	cookie = (login.headers.get("set-cookie") || "").split(";")[0];

	const badDeny = await req("/api/bots/piper-main/tools/config", { method: "PUT", body: JSON.stringify({ toolName: "workspace_write", policy: "deny" }) });
	check("B2 policy=deny 被 400 拒绝（策略底线不可配置）", badDeny.status === 400, `实际 ${badDeny.status} ${JSON.stringify(badDeny.json)}`);
	const badTool = await req("/api/bots/piper-main/tools/config", { method: "PUT", body: JSON.stringify({ toolName: "bots.draft", policy: "ask" }) });
	check("B3 未实现工具（bots.draft）配置被 400 拒绝", badTool.status === 400, `实际 ${badTool.status} ${JSON.stringify(badTool.json)}`);
	const badEnabled = await req("/api/bots/piper-main/tools/config", { method: "PUT", body: JSON.stringify({ toolName: "workspace_write", enabled: "yes" }) });
	check("B4 非布尔 enabled 被 400 拒绝", badEnabled.status === 400, `实际 ${badEnabled.status}`);
	const okPut = await req("/api/bots/piper-main/tools/config", { method: "PUT", body: JSON.stringify({ toolName: "workspace_write", policy: "allow" }) });
	const toolsView = await req("/api/bots/piper-main/tools");
	check(
		"B5 PUT 持久化策略覆写并回注册表全文（GET tools 与 bot 配置同源）",
		okPut.status === 200 && toolsView.json?.tools?.find((t: { name: string }) => t.name === "workspace_write")?.policy === "allow" && toolsView.json?.toolConfig?.workspace_write?.policy === "allow",
		`put=${JSON.stringify(okPut.json?.toolConfig)} view=${JSON.stringify(toolsView.json?.toolConfig)}`,
	);
	const botsView = await req("/api/bots");
	check(
		"B6 GET /api/bots 的 bot 带持久化的 toolConfig",
		botsView.json?.bots?.find((b: { id: string }) => b.id === "piper-main")?.toolConfig?.workspace_write?.policy === "allow",
		JSON.stringify(botsView.json?.bots?.find((b: { id: string }) => b.id === "piper-main")?.toolConfig),
	);
	const grantsGet = await req("/api/bots/piper-main/grants");
	const grantsDel = await req("/api/bots/piper-main/grants", { method: "DELETE", body: "{}" });
	check(
		"B7 grants 路由可读可清（无授权时为空数组）",
		grantsGet.status === 200 && Array.isArray(grantsGet.json?.tools) && grantsDel.status === 200 && grantsDel.json?.tools?.length === 0,
		`get=${JSON.stringify(grantsGet.json)} del=${JSON.stringify(grantsDel.json)}`,
	);
} finally {
	proc.kill("SIGTERM");
	rmSync(tmpA, { recursive: true, force: true });
	rmSync(tmpB, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n结果：${results.length - failed.length}/${results.length} 通过`);
if (failed.length) {
	console.log(`server 输出（节选）：\n${serverLog.slice(-500)}`);
	process.exit(1);
}
