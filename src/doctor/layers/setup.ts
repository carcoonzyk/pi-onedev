/**
 * 第 1–2 层：扩展与注册面 + 配置（pi-onedev#176 / 决议 #170 §1）。
 *
 * 两条口径值得单独说明：
 *  - **注册面判据复用 `tool-surface.ts` 的唯一名单**（EXPECTED_ONEDEV_TOOLS），不在这里
 *    再写一份"四个工具"字面量：名单漂移时 doctor 必须和工具面守卫同时红。
 *    只看 `onedev_` 名字（宿主里还有别的扩展的工具，全量比对会把它们误判成"多注册"）。
 *  - **配置病因读 `cause.code`**（CONFIG_INVALID），不从 "cannot parse config file" 这类
 *    文案里做 substring 判别：文案是给人看的，行动路线（改配置 vs 查网络）必须由码决定。
 */
import { diffToolSurface } from "../../tool-surface.js";
import type { RawItem } from "../types.js";

export interface SurfaceFacts {
	version: string;
	/** 当前已加载的扩展模块路径（非秘密；诊断"到底加载了哪一份产物"）。 */
	modulePath: string;
	/** 宿主提供的工具名（null = 宿主没有 getAllTools，doctor 无法自证注册面）。 */
	toolNames: readonly string[] | null;
}

export function surfaceItems(facts: SurfaceFacts): RawItem[] {
	const surface: RawItem = {
		id: "extension.surface",
		status: facts.modulePath === "" ? "FAIL" : "PASS",
		detail:
			facts.modulePath === ""
				? "无法确定已加载的扩展模块"
				: `pi-onedev ${facts.version === "" ? "<未知版本>" : facts.version} · 模块 ${facts.modulePath}`,
		hint: facts.modulePath === "" ? "重装扩展并确认 package.json 的 pi.extensions 指向 dist" : "",
	};
	if (facts.toolNames === null)
		return [
			surface,
			{
				id: "extension.tools",
				status: "FAIL",
				detail: "宿主未提供 getAllTools()，无法自证四工具注册面",
				hint: "确认 Pi 版本支持 api.getAllTools；doctor 不猜注册面",
			},
		];
	const actual = facts.toolNames.filter((name) => name.startsWith("onedev_"));
	const diff = diffToolSurface(actual);
	const ok = diff.missing.length === 0 && diff.unexpected.length === 0;
	return [
		surface,
		{
			id: "extension.tools",
			status: ok ? "PASS" : "FAIL",
			detail: ok
				? `${String(actual.length)}/${String(actual.length)} 已注册：${[...actual].sort().join(", ")}`
				: `注册面与名单不一致：缺 [${diff.missing.join(", ")}] · 多 [${diff.unexpected.join(", ")}]`,
			hint: ok
				? ""
				: "四工具面是契约（决议 #165 §4）；doctor 不新增第五个 Agent 工具，也不会自动重载扩展",
		},
	];
}

export interface ConfigFacts {
	configPath: string;
	exists: boolean;
	/** 权限位（0o777；null = 无法 stat）。 */
	mode: number | null;
	size: number | null;
	/** 配置读取/解析失败的结构化病因（`code` 来自 OneDevError.cause）。 */
	loadError: { code: string | undefined; message: string } | null;
	accounts: string[];
	defaultAccount: string | null;
	resolved: {
		name: string;
		server: string;
		login: string;
		credentialKind: "token" | "vaultKey";
		selection: string;
	} | null;
	resolveError: { code: string | undefined; message: string } | null;
}

function causeText(error: { code: string | undefined; message: string }): string {
	return `病因 ${error.code ?? "<无结构化病因码>"}：${error.message}`;
}

export function configItems(facts: ConfigFacts): RawItem[] {
	const modeText = facts.mode === null ? "<未知>" : `0o${(facts.mode & 0o777).toString(8)}`;
	let file: RawItem;
	if (!facts.exists) {
		file =
			facts.loadError === null
				? {
						id: "config.file",
						status: "PASS",
						detail: `无配置文件（${facts.configPath}）：当前身份由环境账号提供`,
						hint: "",
					}
				: {
						id: "config.file",
						status: "FAIL",
						detail: `配置文件缺失且无环境账号：${facts.configPath} · ${causeText(facts.loadError)}`,
						hint: "创建 0600 配置文件，或导出 PI_ONEDEV_TOKEN",
					};
	} else if (facts.loadError !== null) {
		// 文件在、读不了/解析不了：权限之外还有内容问题 —— 病因码才是行动依据。
		file = {
			id: "config.file",
			status: "FAIL",
			detail: `${facts.configPath}（${modeText}）· ${causeText(facts.loadError)}`,
			hint:
				facts.loadError.code === "CONFIG_INVALID"
					? "配置写坏了：按上面点名的字段改 JSON 形状（doctor 不会自动修/重载）"
					: "检查文件权限与 JSON 语法（期望 0600、顶层对象）",
		};
	} else if (facts.mode !== null && (facts.mode & 0o077) !== 0) {
		file = {
			id: "config.file",
			status: "FAIL",
			detail: `${facts.configPath} 权限 ${modeText}，组/其他可读（应为 0600）`,
			hint: `chmod 600 ${facts.configPath}`,
		};
	} else {
		file = {
			id: "config.file",
			status: "PASS",
			detail: `${facts.configPath}（${modeText}，${String(facts.size ?? 0)} 字节）`,
			hint: "",
		};
	}

	let parse: RawItem;
	if (facts.loadError !== null) {
		parse = {
			id: "config.parse",
			status: "FAIL",
			detail: `配置解析失败 · ${causeText(facts.loadError)}`,
			hint: "doctor 读取的是 err.cause.code（不是文案）；按病因码决定改配置还是查环境",
		};
	} else if (facts.resolveError !== null) {
		parse = {
			id: "config.parse",
			status: "FAIL",
			detail: `账号解析失败 · ${causeText(facts.resolveError)}`,
			hint: "检查 defaultAccount / accounts[name] / PI_ONEDEV_TOKEN 的优先级",
		};
	} else if (facts.resolved === null) {
		parse = {
			id: "config.parse",
			status: "NOT_RUN",
			detail: "未解析账号（配置层已失败）",
			hint: "先修 config.file / config.parse",
		};
	} else {
		const others = facts.accounts.filter((name) => name !== facts.resolved?.name);
		parse = {
			id: "config.parse",
			status: "PASS",
			detail: [
				`${String(facts.accounts.length)} 个账号`,
				`default=${facts.defaultAccount ?? "<未设置>"}`,
				`解析=${facts.resolved.name}（${facts.resolved.selection}）`,
				`server=${facts.resolved.server}`,
				`凭证来源=${facts.resolved.credentialKind}`,
				others.length > 0 ? `其它=${others.join(", ")}` : "",
			]
				.filter((part) => part !== "")
				.join(" · "),
			hint: "",
		};
	}
	return [file, parse];
}
