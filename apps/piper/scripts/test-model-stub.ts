// R9 模型链路离线回归：本地 OpenAI 兼容 stub 打通 L0-2 验收 3/4 的链路，全程不打活网。
// 用法（在 apps/piper 下）：node dist/scripts/test-model-stub.js（或 npm run test:model-stub）
// 覆盖：
//   - 保存 stub 配置后 GET 读回只有掩码、响应不含 Key 全文；
//   - 测试连接走 stub 返回 ok（completeSimple 非流式路径）；
//   - 一次对话 SSE 中 delta ≥ 2 且拼合等于 stub 回复全文，会话 JSONL 落了助手文本且不含 Key；
//   - 失败分类可区分：端点不通 → SSE error code 为 MODEL_ERROR（不是 BASE_NOT_BUILT、
//     也不是 MODEL_NOT_CONFIGURED），测试连接的 error 文本不含「基座未构建」；
//   - 清除 Key 后对话回 MODEL_NOT_CONFIGURED；
//   - 发给模型的 system 含 bot 自我事实（凭据红线 + 扫描取证边界，失败可恢复切片）；
//   - R13 草案链路：意图调用（非流式，system 带判定指令）回可编排的 draftResponse
//     —— create=false 落回普通对话、垃圾名字出澄清不出卡、合格名字出 source=model
//     草案卡、无 JSON 契约违例给 DRAFT_ERROR（不静默回落规则兜底）。
// 隔离：server 子进程带 PIPER_DATA_DIR 临时目录、PIPER_GITHUB_API_BASE 本地桩，
// 与用户真实 data/ 无关；结束清理临时目录。
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APP_DIR } from "./app-dir.ts";

const PORT = Number(process.env.MODEL_STUB_PORT || 4397);
const BASE = `http://127.0.0.1:${PORT}`;
const TOKEN = "piper-dev";
const FAKE_KEY = "sk-r9-stub-1234567890qwer";
const STUB_TEXT_PARTS = ["你好", "，这里是本地", " stub 的回复。"];
const STUB_TEXT = STUB_TEXT_PARTS.join("");

const TMP_ROOT = mkdtempSync(join(tmpdir(), "piper-model-stub-"));
const TMP_DATA = join(TMP_ROOT, "data");

const results: { seq: number; name: string; ok: boolean }[] = [];
let seq = 0;
function check(name: string, ok: boolean, detail = "") {
	seq += 1;
	results.push({ seq, name, ok });
	console.log(`${ok ? "PASS" : "FAIL"} ${String(seq).padStart(2, "0")} ${name}${ok ? "" : ` — ${detail}`}`);
}

// ---- 本地 GitHub 桩（安静数据：扫描就算被调度触发也不开 Finding、不打活网） ----
const ghStub = createServer((reqHttp, resHttp) => {
	const u = new URL(reqHttp.url ?? "/", "http://stub.invalid");
	resHttp.setHeader("Content-Type", "application/json");
	let payload;
	if (u.pathname.includes("/actions/runs")) payload = { workflow_runs: [] };
	else if (/\/(commits|pulls|issues)$/.test(u.pathname) || u.pathname.includes("/reviews")) payload = [];
	else if (/^\/repos\/[^/]+\/[^/]+$/.test(u.pathname))
		payload = { stargazers_count: 1, forks_count: 0, default_branch: "main", pushed_at: "2026-11-10T00:00:00Z" };
	else {
		resHttp.statusCode = 404;
		payload = { message: "Not Found" };
	}
	resHttp.end(JSON.stringify(payload));
});
await new Promise<void>((r) => {
	ghStub.listen(0, "127.0.0.1", () => r());
});
const GH_BASE = `http://127.0.0.1:${(ghStub.address() as AddressInfo).port}`;

// ---- 本地 OpenAI 兼容 stub：stream 走 SSE 分片，非 stream 回整段 JSON ----
const seenAuth: string[] = [];
const seenSystems: string[] = [];
// 每次模型请求里 role=user 的消息数（本轮 user 消息重复进上下文的回归断言用）
const seenUserCounts: number[] = [];
// 最近一次模型请求的完整消息数组（跨轮工具结果重建断言用）
let lastRequestMessages: Array<{ role?: string; content?: unknown; reasoning_content?: unknown; tool_calls?: Array<{ id?: string; function?: { name?: string } }>; tool_call_id?: string }> = [];
// R13 意图调用的可编排回复（按 system 里的判定指令识别该类请求）与命中计数
let draftResponse = "";
let intentCalls = 0;
// 最近一次请求的 tools 数量（长会话窗口裁剪后 system+tools 存活断言用）
let lastRequestTools = -1;
const modelStub = createServer((reqHttp, resHttp) => {
	if (!reqHttp.url?.startsWith("/v1/chat/completions")) {
		resHttp.statusCode = 404;
		resHttp.end(JSON.stringify({ error: { message: "not found" } }));
		return;
	}
	seenAuth.push(reqHttp.headers.authorization ?? "");
	let raw = "";
	reqHttp.on("data", (c) => (raw += c));
	reqHttp.on("end", () => {
		let body: { model?: string; stream?: unknown; messages?: { role?: string; content?: unknown }[]; tools?: unknown[] } = {};
		try {
			body = JSON.parse(raw || "{}");
		} catch {
			/* 忽略 */
		}
		seenUserCounts.push((body.messages ?? []).filter((m) => m.role === "user").length);
		lastRequestMessages = (body.messages ?? []) as typeof lastRequestMessages;
		lastRequestTools = (body.tools ?? []).length;
		// 抓下发给模型的 system 内容（bot 自我事实断言用）：pi-ai 按模型 compat 把
		// 指令消息发成 role=system 或 role=developer，两者都收。string 直取，
		// parts 数组取各 text 段拼合。
		for (const m of body.messages ?? []) {
			if (m.role !== "system" && m.role !== "developer") continue;
			if (typeof m.content === "string") seenSystems.push(m.content);
			else if (Array.isArray(m.content)) {
				seenSystems.push(
					m.content
						.map((p) => (p && typeof p === "object" && "text" in p ? String((p as { text?: unknown }).text ?? "") : ""))
						.join(""),
				);
			}
		}
		const model = body.model || "stub-model";
		const chunk = (delta: Record<string, unknown>, finishReason: string | null = null) =>
			`data: ${JSON.stringify({
				id: "chatcmpl-stub",
				object: "chat.completion.chunk",
				created: 1762732800,
				model,
				choices: [{ index: 0, delta, finish_reason: finishReason }],
			})}\n\n`;
		// R13 意图调用（system 带判定指令）：回 draftResponse。pi-ai 的
		// completeSimple 线上同样走 SSE 流式（buildParams 硬编码 stream:true），
		// 所以不能按 stream 字段区分，按 system 内容识别；测试连接的 ping
		// system 不含指令，不落入此支。
		const intentSystem = (body.messages ?? [])
			.filter((m) => m.role === "system" || m.role === "developer")
			.map((m) => (typeof m.content === "string" ? m.content : Array.isArray(m.content) ? m.content.map((p) => (p && typeof p === "object" && "text" in p ? String((p as { text?: unknown }).text ?? "") : "")).join("") : ""))
			.join("\n");
		if (intentSystem.includes("新建 bot」请求")) {
			intentCalls += 1;
			resHttp.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
			resHttp.write(chunk({ role: "assistant", content: draftResponse }));
			resHttp.write(chunk({}, "stop"));
			resHttp.end("data: [DONE]\n\n");
			return;
		}
		if (body.stream) {
			resHttp.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
			resHttp.write(chunk({ role: "assistant" }));
			for (const part of STUB_TEXT_PARTS) resHttp.write(chunk({ content: part }));
			resHttp.write(chunk({}, "stop"));
			resHttp.end("data: [DONE]\n\n");
		} else {
			resHttp.writeHead(200, { "Content-Type": "application/json" });
			resHttp.end(
				JSON.stringify({
					id: "chatcmpl-stub",
					object: "chat.completion",
					created: 1762732800,
					model,
					choices: [
						{ index: 0, message: { role: "assistant", content: STUB_TEXT }, finish_reason: "stop" },
					],
					usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
				}),
			);
		}
	});
});
await new Promise<void>((r) => {
	modelStub.listen(0, "127.0.0.1", () => r());
});
const MODEL_BASE = `http://127.0.0.1:${(modelStub.address() as AddressInfo).port}/v1`;

// ---- 起被测 server（隔离环境） ----
const env: NodeJS.ProcessEnv = { ...process.env, PORT: String(PORT), PIPER_DATA_DIR: TMP_DATA, PIPER_GITHUB_API_BASE: GH_BASE };
delete env.PIPER_TOKEN;
delete env.PIPER_HOST;
for (const k of ["PIPER_MODEL_API_KEY", "OPENAI_API_KEY", "PIPER_MODEL_BASE_URL", "PIPER_MODEL_ID", "GITHUB_TOKEN"]) delete env[k];
const proc = spawn("node", ["dist/server.js"], { cwd: APP_DIR, env, stdio: ["ignore", "pipe", "pipe"] });
let serverLog = "";
proc.stdout.on("data", (d) => (serverLog += d));
proc.stderr.on("data", (d) => (serverLog += d));

let cookie = "";
// json/data 都是 HTTP/SSE 响应边界（外部数据，逐字段取用），与产品侧 readBody 同口径用 any。
async function req(path: string, init: RequestInit = {}): Promise<{ status: number; json: any; text: string }> {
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
	return { status: res.status, json, text };
}

async function chatEvents(message: string) {
	const res = await fetch(`${BASE}/api/chat`, {
		method: "POST",
		headers: { "Content-Type": "application/json", Cookie: cookie },
		body: JSON.stringify({ botId: "piper-main", message }),
		signal: AbortSignal.timeout(60000),
	});
	const raw = await res.text();
	const events: { event: string; data: any }[] = [];
	for (const block of raw.split("\n\n")) {
		const ev = /event: (.*)/.exec(block)?.[1];
		const data = /data: (.*)/s.exec(block)?.[1];
		if (ev && data) events.push({ event: ev, data: JSON.parse(data) });
	}
	return events;
}

async function waitReady() {
	for (let i = 0; i < 60; i++) {
		if (proc.exitCode !== null) return false;
		try {
			const res = await fetch(`${BASE}/api/bots`);
			if (res.status === 401) return true;
		} catch {
			/* 还没起来 */
		}
		await new Promise((r) => setTimeout(r, 250));
	}
	return false;
}

try {
	check("被测 server 在隔离目录启动成功", await waitReady(), serverLog.slice(-400));

	const login = await fetch(`${BASE}/api/login`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ token: TOKEN }),
	});
	cookie = (login.headers.get("set-cookie") || "").split(";")[0];
	check("登录成功拿到会话 cookie", login.status === 200 && Boolean(cookie), `实际 ${login.status}`);

	// 保存 stub 配置：读回只有掩码、响应不含 Key 全文
	await req("/api/settings/model", {
		method: "PUT",
		body: JSON.stringify({ baseUrl: MODEL_BASE, modelId: "stub-model", apiKey: FAKE_KEY }),
	});
	const view = await req("/api/settings/model");
	check(
		"保存 stub 配置后 GET configured=true、apiKeyHint 只回末四位掩码且响应不含 Key 全文",
		view.json?.configured === true &&
			String(view.json?.apiKeyHint ?? "").endsWith("qwer") &&
			!JSON.stringify(view.json).includes(FAKE_KEY),
		`实际 ${JSON.stringify(view.json)}`,
	);

	// 测试连接走已保存配置（请求体不带 baseUrl，不触发 R7 的外送守卫）
	const test = await req("/api/settings/model/test", { method: "POST", body: "{}" });
	check("POST /api/settings/model/test 用已保存 stub 配置返回 ok:true", test.json?.ok === true, `实际 ${JSON.stringify(test.json)}`);

	// 流式对话：delta ≥2、拼合等于 stub 全文、无 error、末尾 done；且 stub 收到的是保存的 Key
	const ev = await chatEvents("你好，请回一句话");
	const deltas = ev.filter((e) => e.event === "delta");
	const joined = deltas.map((e) => e.data?.text ?? "").join("");
	const errEv = ev.find((e) => e.event === "error");
	check(
		"对话 SSE 的 delta ≥ 2 且拼合等于 stub 回复全文、无 error 事件",
		deltas.length >= 2 && joined === STUB_TEXT && !errEv,
		`delta=${deltas.length} 拼合=${JSON.stringify(joined)} err=${JSON.stringify(errEv?.data ?? null)}`,
	);
	check(
		"stub 收到的 Authorization 是保存的 Key（链路真的用了设置里的 Key）",
		seenAuth.length > 0 && seenAuth.every((a) => a === `Bearer ${FAKE_KEY}`),
		`请求数=${seenAuth.length}`,
	);
	// 本轮 user 消息只进一次上下文：initialState 不含本轮条目，由 prompt() 追加，
	// 模型不再看到连续两条相同用户消息（此前每轮必现双份，模型会误以为用户重发）。
	check(
		"第一轮模型请求恰好收到一条 user 消息（本轮消息不重复进上下文）",
		seenUserCounts.at(-1) === 1,
		`实际 ${seenUserCounts.at(-1)}（历史 ${JSON.stringify(seenUserCounts)}）`,
	);

	// 第二轮：历史应含上一轮的 user+assistant 各一条，本轮 user 一条——
	// 每轮恰好贡献一条 user 消息，不随轮数翻倍。
	const ev2 = await chatEvents("再来一句");
	const errEv2 = ev2.find((e) => e.event === "error");
	check("第二轮对话正常收尾（无 error 事件）", !errEv2, `err=${JSON.stringify(errEv2?.data ?? null)}`);
	check(
		"第二轮模型请求收到两条 user 消息（历史一轮 + 本轮一条，无重复）",
		seenUserCounts.at(-1) === 2,
		`实际 ${seenUserCounts.at(-1)}（历史 ${JSON.stringify(seenUserCounts)}）`,
	);

	// 跨轮工具结果重建：往会话流水追加一轮带工具调用的历史（workspace_read
	// 对主 bot 恒物化），下一轮请求应包含 assistant 的 tool_calls 与
	// role=tool 的结果消息——模型下一轮才知道上一轮工具拿到了什么。
	appendFileSync(
		join(TMP_DATA, "sessions", "piper-main.jsonl"),
		[
			JSON.stringify({ ts: new Date().toISOString(), role: "user", text: "看一下 notes.txt 里写了什么", sessionId: "s-seedtool" }),
			JSON.stringify({ ts: new Date().toISOString(), role: "thinking", text: "用户让我读 notes.txt，先读后答。", level: "low", seq: 0, sessionId: "s-seedtool" }),
			JSON.stringify({
				ts: new Date().toISOString(),
				role: "tool",
				toolCallId: "call_seed_1",
				name: "workspace_read",
				args: { path: "notes.txt" },
				status: "complete",
				result: { isError: false, path: "notes.txt", chars: 42, resultText: "第一行：暗号 blue-whale-42\n第二行：收工" },
				seq: 1,
				sessionId: "s-seedtool",
			}),
			JSON.stringify({
				ts: new Date().toISOString(),
				role: "assistant",
				text: "notes.txt 的内容已经读到，共 42 个字符。",
				sessionId: "s-seedtool",
			}),
			"",
		].join("\n"),
		"utf8",
	);
	const ev3 = await chatEvents("结合刚才读到的内容说一句");
	const errEv3 = ev3.find((e) => e.event === "error");
	// 原生重放（R14）：assistant 消息带真实 tool_calls，结果走 role:"tool"
	// 消息（tool_call_id 配对）——与回合内形状一致，叙述模板文本不再存在。
	const toolCallMsg = lastRequestMessages.find(
		(m) => m.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.some((tc) => tc.function?.name === "workspace_read"),
	);
	const toolResultMsg = lastRequestMessages.find((m) => m.role === "tool" && m.tool_call_id === "call_seed_1");
	check("带工具历史的下一轮对话正常收尾（无 error 事件）", !errEv3, `err=${JSON.stringify(errEv3?.data ?? null)}`);
	check(
		"下一轮请求原生重放工具调用（assistant tool_calls + role:tool 配对）",
		Boolean(toolCallMsg) && Boolean(toolResultMsg),
		`call=${JSON.stringify(toolCallMsg?.tool_calls ?? null).slice(0, 160)} result=${JSON.stringify(toolResultMsg?.content ?? null).slice(0, 120)}`,
	);
	check(
		"重放的 tool 结果直传 resultText 全文（真实换行保留）",
		Boolean(toolResultMsg) && JSON.stringify(toolResultMsg?.content ?? "").includes("blue-whale-42\\n第二行：收工"),
		`result=${JSON.stringify(toolResultMsg?.content ?? null).slice(0, 200)}`,
	);
	check(
		"请求不再包含叙述模板文本（工具调用记录）",
		lastRequestMessages.every((m) => !JSON.stringify(m.content ?? "").includes("工具调用记录")),
		JSON.stringify(lastRequestMessages.map((m) => m.role)),
	);
	check(
		"思考条目挂回 assistant 消息（wire reasoning_content 回传，DeepSeek 带 tools 的硬性要求）",
		typeof toolCallMsg?.reasoning_content === "string" && String(toolCallMsg.reasoning_content).includes("先读后答"),
		`reasoning=${JSON.stringify(toolCallMsg?.reasoning_content ?? null).slice(0, 120)}`,
	);
	// bot 自我事实（失败可恢复切片）：真正发给模型的 system 里必须带凭据红线与
	// 扫描取证边界——bot 再也不会在对话里向用户索要令牌，或声称能实时查 PR 状态。
	const allSystems = seenSystems.join("\n");
	check(
		"发给模型的 system 含 bot 自我事实：凭据红线（只走设置页、拒绝在对话里接收）与扫描取证边界",
		allSystems.includes("只能由用户在「设置」页填写") &&
			allSystems.includes("绝不要请用户在对话里把令牌或 Key 发给你") &&
			allSystems.includes("没有直接查询 GitHub 的工具"),
		`system 段数=${seenSystems.length}`,
	);
	check(
		"发给模型的 system 含当前日期与用户时区（用户元信息口径，「今天/明天」不再靠猜）",
		allSystems.includes("今天是") && allSystems.includes("时区 Asia/"),
		`system 段数=${seenSystems.length}`,
	);

	// 会话 JSONL：落了助手文本、不含 Key 全文
	const sessionFile = join(TMP_DATA, "sessions", "piper-main.jsonl");
	const sessionText = existsSync(sessionFile) ? readFileSync(sessionFile, "utf8") : "";
	check(
		"会话 JSONL 含助手回复全文且不含 Key 全文",
		sessionText.includes(STUB_TEXT) && !sessionText.includes(FAKE_KEY),
		`文件存在=${existsSync(sessionFile)} 含回复=${sessionText.includes(STUB_TEXT)} 含Key=${sessionText.includes(FAKE_KEY)}`,
	);

	// ---- 长会话窗口回归（R14 根因）：历史超过 20 条窗口后，Agent 前置的
	// system 消息（persona+tools 声明）曾被装配器当最旧历史裁掉——system
	// 一丢，DeepSeek 的 wire tools 随之蒸发，模型只能照历史形状伪造调用。
	// 种子 25 轮纯文本历史触发窗口裁剪，断言 wire 上 system 与 tools 都在。
	{
		const seedLines: string[] = [];
		for (let i = 0; i < 25; i += 1) {
			seedLines.push(JSON.stringify({ ts: new Date().toISOString(), role: "user", text: `填充轮 ${i}` }));
			seedLines.push(JSON.stringify({ ts: new Date().toISOString(), role: "assistant", text: `收到 ${i}` }));
		}
		seedLines.push("");
		appendFileSync(join(TMP_DATA, "sessions", "piper-main.jsonl"), seedLines.join("\n"), "utf8");
		const evWin = await chatEvents("窗口已超长，请只回一个字");
		const firstWire = lastRequestMessages[0];
		check(
			"长会话窗口裁剪后 wire 首条仍是 system（persona 未被当历史裁掉；stub 模型 compat 映射为 developer 角色）",
			(firstWire?.role === "system" || firstWire?.role === "developer") && JSON.stringify(firstWire.content).includes("总管家"),
			`first=${firstWire?.role} tools=${lastRequestTools} msgs=${lastRequestMessages.length}`,
		);
		check(
			"长会话窗口裁剪后 tools 声明仍在请求里",
			lastRequestTools > 0,
			`tools=${lastRequestTools} msgs=${lastRequestMessages.length}`,
		);
		check(
			"窗口数学成立（system 1 + 历史 20 + 本轮 user 1）",
			lastRequestMessages.length === 22,
			`msgs=${lastRequestMessages.length}`,
		);
		check("长会话下对话正常收尾（无 error 事件）", !evWin.some((e) => e.event === "error"), JSON.stringify(evWin.find((e) => e.event === "error")?.data ?? null));
	}

	// ---- R13 草案链路：正则预筛命中才付模型调用；模型判意图，闸门管名字 ----

	// 问句：命中正则预筛、意图调用发生，但模型判 create=false → 落回普通对话
	//（正常流式回复），不再像旧版那样劫持整轮弹卡。
	draftResponse = JSON.stringify({ create: false });
	const evQ = await chatEvents("我想创建一个bot，可以吗？");
	const draftQ = evQ.find((e) => e.event === "draft");
	const errQ = evQ.find((e) => e.event === "error");
	const deltasQ = evQ.filter((e) => e.event === "delta");
	const joinedQ = deltasQ.map((e) => e.data?.text ?? "").join("");
	check(
		"R13 问句模型判 create=false：意图调用发生、无 draft/error、回合有正常流式回复",
		intentCalls >= 1 && !draftQ && !errQ && deltasQ.length >= 2 && joinedQ === STUB_TEXT,
		`intentCalls=${intentCalls} draft=${JSON.stringify(draftQ?.data)} err=${JSON.stringify(errQ?.data)} deltas=${deltasQ.length}`,
	);

	// 垃圾名字：模型判 create=true 但名字语义空泛（「一个」）→ 澄清消息，不出卡
	draftResponse = JSON.stringify({ create: true, name: "一个", systemPrompt: "帮用户打理日常", tools: [], repos: [] });
	const evG = await chatEvents("帮我创建一个bot");
	const sysG = evG.find((e) => e.event === "system" && e.data?.kind === "draft_clarify");
	const draftG = evG.find((e) => e.event === "draft");
	const errG = evG.find((e) => e.event === "error");
	check(
		"R13 垃圾名字（一个）出 draft_clarify 澄清消息、不出草案卡",
		Boolean(sysG) && !draftG && !errG && String(sysG?.data?.text ?? "").includes("名字"),
		`sys=${JSON.stringify(sysG?.data)} draft=${JSON.stringify(draftG?.data)} err=${JSON.stringify(errG?.data)}`,
	);

	// 合格名字：意图明确且名字过闸 → 草案卡 source=model
	draftResponse = JSON.stringify({ create: true, name: "监控站", systemPrompt: "盯住绑定的仓库并汇报异常", tools: [], repos: [] });
	const evD = await chatEvents("帮我创建叫监控站的bot");
	const draftD = evD.find((e) => e.event === "draft");
	const errD = evD.find((e) => e.event === "error");
	check(
		"R13 合格名字出草案卡 name=监控站 source=model",
		draftD?.data?.draft?.name === "监控站" && draftD?.data?.draft?.source === "model" && !errD,
		`draft=${JSON.stringify(draftD?.data)} err=${JSON.stringify(errD?.data)}`,
	);

	// 契约违例：模型没按判定指令输出 JSON → DRAFT_ERROR 错误卡（不静默当作
	// 无意图——那会悄悄弄死草案功能，也不回落规则兜底）。
	draftResponse = "这不是 JSON。";
	const evBad = await chatEvents("创建bot");
	const errBad = evBad.find((e) => e.event === "error");
	check(
		"R13 模型输出无 JSON 给 DRAFT_ERROR 错误卡（不静默回落规则兜底）",
		errBad?.data?.code === "DRAFT_ERROR",
		`err=${JSON.stringify(errBad?.data)}`,
	);

	// 失败分类一：端点不通（死端口）→ 测试连接 error 不含「基座未构建」，对话 error code 为 MODEL_ERROR
	const DEAD_BASE = "http://127.0.0.1:9/v1";
	const deadTest = await req("/api/settings/model/test", {
		method: "POST",
		body: JSON.stringify({ baseUrl: DEAD_BASE, apiKey: FAKE_KEY }),
	});
	check(
		"死端点测试连接 ok:false 且 error 不含「基座未构建」（端点不通类，与基座未构建可区分）",
		deadTest.json?.ok === false &&
			typeof deadTest.json?.error === "string" &&
			deadTest.json.error.length > 0 &&
			!deadTest.json.error.includes("基座未构建"),
		`实际 ${JSON.stringify(deadTest.json)}`,
	);
	await req("/api/settings/model", { method: "PUT", body: JSON.stringify({ baseUrl: DEAD_BASE }) });
	const deadEv = await chatEvents("你好");
	const deadErr = deadEv.find((e) => e.event === "error");
	check(
		"死端点对话 SSE error code 为 MODEL_ERROR（端点不通；不是 BASE_NOT_BUILT / MODEL_NOT_CONFIGURED）",
		deadErr?.data?.code === "MODEL_ERROR",
		`实际 ${JSON.stringify(deadErr?.data ?? null)}`,
	);

	// 失败分类二：清除 Key → 回到未配置
	const clear = await req("/api/settings/model", { method: "PUT", body: JSON.stringify({ apiKey: "" }) });
	const clearEv = await chatEvents("你好");
	const clearErr = clearEv.find((e) => e.event === "error");
	check(
		"清除 Key 后 configured=false 且对话再回 MODEL_NOT_CONFIGURED",
		clear.json?.configured === false && clearErr?.data?.code === "MODEL_NOT_CONFIGURED",
		`clear=${JSON.stringify(clear.json)} err=${JSON.stringify(clearErr?.data ?? null)}`,
	);
} finally {
	proc.kill("SIGTERM");
	ghStub.close();
	modelStub.close();
	rmSync(TMP_ROOT, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n结果：${results.length - failed.length}/${results.length} 通过`);
if (failed.length) {
	console.log(`server 输出（节选）：\n${serverLog.slice(-800)}`);
	process.exit(1);
}
