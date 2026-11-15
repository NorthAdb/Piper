// 会话内存缓存回归（R12）：store 的 readSession 首次全量读后驻内存、
// appendSession 落盘即同步缓存——内存与磁盘严格一致。
// 口径：数据目录进程锁保证单进程写，缓存的生命周期即进程生命周期；
// 手改 JSONL 需重启才可见（接受的成本，见 store.ts 缓存注释）。
// 用法（在 apps/piper 下）：node dist/scripts/test-session-cache.js
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const results: { seq: number; name: string; ok: boolean }[] = [];
let seq = 0;
function check(name: string, ok: boolean, detail = ""): void {
	seq += 1;
	results.push({ seq, name, ok });
	console.log(`${ok ? "PASS" : "FAIL"} ${String(seq).padStart(2, "0")} ${name}${ok ? "" : ` — ${detail}`}`);
}

const tmp = mkdtempSync(join(tmpdir(), "piper-sesscache-"));
const dataDir = join(tmp, "data");
process.env.PIPER_DATA_DIR = dataDir;

const store = await import("../lib/store.ts");
store.ensureData();

const sessionFile = join(dataDir, "sessions", "piper-main.jsonl");
const diskLines = (): string[] => (existsSync(sessionFile) ? readFileSync(sessionFile, "utf8").split("\n").filter(Boolean) : []);

// 1) 首读（文件尚不存在）：空数组，缓存建立
const cold = store.readSession("piper-main");
check("A1 会话文件不存在时首读得空数组", Array.isArray(cold) && cold.length === 0, JSON.stringify(cold.length));

// 2) 缓存为空数组后追加：立即读回（缓存空数组也要能被推入）
store.appendSession("piper-main", { role: "user", text: "第一条", sessionId: "s-1", seq: 1 });
const afterFirst = store.readSession("piper-main");
check(
	"A2 缓存建立后追加立即读回（空缓存数组推入）",
	afterFirst.length === 1 && afterFirst[0]?.text === "第一条" && afterFirst[0]?.role === "user",
	JSON.stringify(afterFirst),
);

// 3) 追加 3 条，顺序与磁盘严格一致；缓存长度 === 磁盘行数
for (let i = 0; i < 3; i += 1) {
	store.appendSession("piper-main", { role: "assistant", text: `回复 ${i}`, sessionId: "s-1", seq: 2 + i });
}
const warm = store.readSession("piper-main");
const disk = diskLines();
check(
	"A3 多条追加后缓存与磁盘行数一致",
	warm.length === 4 && disk.length === 4 && warm.length === disk.length,
	`cache=${warm.length} disk=${disk.length}`,
);
check(
	"A4 追加顺序保持（text 顺序匹配）",
	warm.map((e) => e.text).join("|") === "第一条|回复 0|回复 1|回复 2",
	warm.map((e) => e.text).join("|"),
);

// 4) 脱敏在缓存路径同样生效（text 经 appendSession 统一 redact）
store.appendSession("piper-main", { role: "assistant", text: "带 Key 的输出 sk-abcdef1234567890abcdef", sessionId: "s-1", seq: 10 });
const withSecret = store.readSession("piper-main").at(-1);
check(
	"A5 缓存路径的 text 脱敏与磁盘同源",
	typeof withSecret?.text === "string" && !withSecret.text.includes("sk-abcdef") && withSecret.text.includes("[REDACTED]"),
	JSON.stringify(withSecret?.text),
);
check("A6 磁盘行同样脱敏", !diskLines().at(-1)?.includes("sk-abcdef"), diskLines().at(-1) ?? "");

// 5) 首次 read 前的追加（缓存未加载）：全量读路径包含它们
store.appendSession("piper-main", { role: "user", text: "缓存加载前的新回合", sessionId: "s-2", seq: 20 });
const reloaded = store.readSession("piper-main");
check(
	"A7 缓存加载前的追加不被漏项",
	reloaded.length === 6 && reloaded.at(-1)?.text === "缓存加载前的新回合",
	`len=${reloaded.length} last=${JSON.stringify(reloaded.at(-1)?.text)}`,
);

// 6) 尾行写一半（进程中断）：首读静默跳过，不毒化缓存
const tornFile = join(dataDir, "sessions", "repo-keeper.jsonl");
mkdirSync(join(dataDir, "sessions"), { recursive: true });
appendFileSync(tornFile, JSON.stringify({ role: "user", text: "完整行", ts: "2026-11-15T00:00:00.000Z" }) + "\n", "utf8");
appendFileSync(tornFile, '{"role":"assistant","text":"被截断的半', "utf8");
const keeper = store.readSession("repo-keeper");
check("A8 半行静默跳过（不进缓存不抛错）", keeper.length === 1 && keeper[0]?.text === "完整行", JSON.stringify(keeper));
store.appendSession("repo-keeper", { role: "assistant", text: "后续正常", seq: 2 });
check(
	"A9 半行之后的追加照常入缓存与磁盘",
	store.readSession("repo-keeper").length === 2 && diskLinesFor(tornFile).length === 2,
	`cache=${store.readSession("repo-keeper").length} disk=${diskLinesFor(tornFile).length}`,
);

// 7) 消费方口径（server nextSeq 模式）：缓存读回能算出最大 seq
const maxSeq = store.readSession("piper-main").reduce((max, e) => Math.max(max, e.seq ?? 0), 0) + 1;
check("A10 nextSeq 消费模式在缓存上正确", maxSeq === 21, `maxSeq=${maxSeq}`);

// 8) 外部写者（手改 JSONL、测试种子直写文件）：大小指纹对不上 → 全量重读
appendFileSync(sessionFile, JSON.stringify({ role: "user", text: "外部直写的一行", sessionId: "s-ext", seq: 30 }) + "\n", "utf8");
const afterExternal = store.readSession("piper-main");
check(
	"A11 外部直写被检出并重读（缓存不让外部行失踪）",
	afterExternal.length === 7 && afterExternal.at(-1)?.text === "外部直写的一行",
	`len=${afterExternal.length} last=${JSON.stringify(afterExternal.at(-1)?.text)}`,
);
// 外部行之后的自有追加照常进缓存与磁盘，且后续读走缓存命中路径
store.appendSession("piper-main", { role: "assistant", text: "外部行后的自有追加", sessionId: "s-ext", seq: 31 });
const afterMixed = store.readSession("piper-main");
check(
	"A12 外部行后的自有追加照常进缓存",
	afterMixed.length === 8 && afterMixed.at(-1)?.text === "外部行后的自有追加" && diskLines().length === 8,
	`cache=${afterMixed.length} disk=${diskLines().length}`,
);
// 外部直写 + 未触发重读前自有追加（appendSession 在外部写之后才跑）：大小指纹
// 落后于实际文件 → 下一次 readSession 必须重读，不能让外部行消失
appendFileSync(sessionFile, JSON.stringify({ role: "user", text: "外部直写第二行", sessionId: "s-ext2", seq: 40 }) + "\n", "utf8");
store.appendSession("piper-main", { role: "assistant", text: "外部第二行后的自有追加", sessionId: "s-ext2", seq: 41 });
const afterMixed2 = store.readSession("piper-main");
check(
	"A13 外部直写先于自有追加时重读不漏行",
	afterMixed2.length === 10 && afterMixed2.some((e) => e.text === "外部直写第二行") && afterMixed2.at(-1)?.text === "外部第二行后的自有追加",
	`len=${afterMixed2.length} texts=${JSON.stringify(afterMixed2.map((e) => e.text))}`,
);

function diskLinesFor(file: string): string[] {
	return readFileSync(file, "utf8").split("\n").filter(Boolean);
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) {
	process.exitCode = 1;
}
rmSync(tmp, { recursive: true, force: true });
