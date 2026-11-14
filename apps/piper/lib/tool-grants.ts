// 会话内「记住授权」（allowAlways）：批准工具待批时可勾选记住，同 bot
// 同工具在本 bot 的对话内后续 ask 直接放行。deny 规则永远优先——授权只
// 把 ask 升级为 allow，不可能翻案 deny（升级发生在 PolicyEngine 裁决
// 之后，见 kernel gateHooks）。量上限防「总是允许」退化成静默的全局
// 放行（对齐 LibreChat allowAlwaysMaxTools 口径）。内存态：进程重启即
// 失效，与登录会话同一生命周期；不做跨进程持久——持久化授权等于把
// 审批闸改成了配置，那是批次三「工具管理」的领地。
const grantsByBot = new Map<string, Set<string>>();

export const TOOL_GRANT_MAX = 64;

// 放行判定：该 bot 的对话内是否已记住该工具的授权。
export function hasToolGrant(botId: string, toolName: string): boolean {
	return grantsByBot.get(botId)?.has(toolName) ?? false;
}

// 记住授权。同一键重复记住幂等；该 bot 已记满 TOOL_GRANT_MAX 个工具时
// 返回 false 且不改动现状（既有授权不撤销）。
export function grantTool(botId: string, toolName: string): boolean {
	let set = grantsByBot.get(botId);
	if (!set) {
		set = new Set();
		grantsByBot.set(botId, set);
	}
	if (set.has(toolName)) return true;
	if (set.size >= TOOL_GRANT_MAX) return false;
	set.add(toolName);
	return true;
}

// 撤销某 bot 的全部记住授权（工具管理页的「重置授权」入口用）。
export function clearToolGrants(botId: string): void {
	grantsByBot.delete(botId);
}

// 该 bot 当前已记住授权的工具名列表（页签展示与重置确认用）。
export function listToolGrants(botId: string): string[] {
	return [...(grantsByBot.get(botId) ?? [])].sort();
}
