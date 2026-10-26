/**
 * Regression Guard: Map Guard 判据 = **字段**（pi-onedev#153）。
 *
 * ---------------------------------------------------------------------------
 * 病史（这条守卫就是那次事故的墓碑）
 * ---------------------------------------------------------------------------
 * 旧判据是标题正则 `/(?:^|\[|\b)wayfinder:\s*map(?:\b|\]|\s|$)/i`，要求标题里有字面量
 * `wayfinder: map`。对现存 5 张真地图（`pi-onedev#84` / `infra#1` /
 * `ai-proxy-sentinel#148` / `LivingMemory#1` / `plinth#1`）逐一实测**全部 MISS** ——
 * 也就是说守护自上线起从未真正生效，而夹具一直在用自造的老式标题自嗨。
 * 真信号在字段里：这 5 张票的 `Tags` 都含 `wayfinder:map`。
 *
 * ---------------------------------------------------------------------------
 * 不变量（每条都配「能编译的破坏」反证，C2：红在点名该机制的那一行）
 * ---------------------------------------------------------------------------
 * 1. **新形态（Type）单独成立**：`Type` 含 `map`、`Tags` 为空 ⇒ **true**。这条是
 *    2026-10-26 设计变更后的**主判据**；把 Type 分支拿掉它就红（不是靠标签兜出来的）。
 * 2. **旧形态（Tags）单独成立**：`Tags` 含 `wayfinder:map`、`Type` 为空 ⇒ **true**。存量
 *    80 张地图还没迁移（迁移属 #152），故旧形态必须同样能判对（双形态共存）。
 * 3. **反向锁**：标题含 `wayfinder: map` 但两个字段都空 ⇒ **false**。这条就是「禁止退回
 *    看标题」的结构性锁 —— 任何 OR 回标题的实现都会让它红。
 * 4. **非地图角色**：`Type=["wayfinder","research"]` / `["Bug"]` ⇒ false（判据是成员 `map`，
 *    不是「含 wayfinder」，也不是「有 Type 就算」）。
 * 5. **实效证据**（不只是判据单测）：父地图被服务端工作流连带关闭后，close 路径真的把它
 *    复活到 Open、并在结果里给出 hint——新旧两种形态各一遍；标题带标记但字段为空的父票
 *    **不得**被复活。
 * 6. **请求预算**：父票仍 Open 时**零**新增 `/fields`；只有「关闭态且不在 close 列表」
 *    的父候选才花那一次 `GET /issues/{id}/fields`（`withFields` 分支已按 #86 作废）。
 */
import http from "node:http";
import { describe, expect, it } from "vitest";

const mapGuardUrl = new URL("../../dist/map-guard.js", import.meta.url).pathname;
const { isWayfinderMap } = await import(mapGuardUrl);
const { closeIssue } = await import(new URL("../../dist/issues.js", import.meta.url).pathname);
const { OneDevClient } = await import(new URL("../../dist/client.js", import.meta.url).pathname);

/** 真实地图标题（`pi-onedev#84`）：正文里**没有** wayfinder 字样。 */
const REAL_MAP_TITLE = "pi-onedev issue 域能力收敛：从「能用」到「无旁路可用」";

interface MockIssue {
	id: number;
	number: number;
	projectId: number;
	title: string;
	state: string;
	/** `GET /issues/{id}/fields` 的真相源（缺字段就是缺，不是空字符串）。 */
	fields: Record<string, unknown>;
}

interface MockLink {
	id: number;
	sourceId: number;
	targetId: number;
	specId: number;
}

interface MockWorld {
	server: http.Server;
	issues: Map<number, MockIssue>;
	links: MockLink[];
	transitions: { issueId: number; state: string }[];
	/** 每次 `GET /issues/{id}/fields` 的票 id（请求预算轴的数据）。 */
	fieldReads: number[];
}

function startServer(issues: MockIssue[], links: MockLink[]): Promise<MockWorld> {
	const state: MockWorld = {
		server: http.createServer(),
		issues: new Map(issues.map((i) => [i.id, i])),
		links,
		transitions: [],
		fieldReads: [],
	};

	state.server = http.createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://mock");
		const reply = (code: number, body: unknown) => {
			res.writeHead(code, { "content-type": "application/json" });
			res.end(JSON.stringify(body));
		};
		const wireOf = (i: MockIssue) => ({
			id: i.id,
			number: i.number,
			projectId: i.projectId,
			title: i.title,
			state: i.state,
		});

		if (req.method === "GET" && url.pathname === "/~api/users/me")
			return reply(200, { id: 1, name: "guard-user" });
		if (req.method === "GET" && url.pathname === "/~api/projects/7")
			return reply(200, { id: 7, path: "demo/proj", name: "proj" });

		if (req.method === "GET" && url.pathname === "/~api/issues") {
			// close 路径先用 `"Number" is "N"` 解析引用。
			const q = url.searchParams.get("query") ?? "";
			const m = /"Number" is "?(\d+)"?/.exec(q);
			const num = m ? Number(m[1]) : Number.NaN;
			return reply(200, [...state.issues.values()].filter((i) => i.number === num).map(wireOf));
		}

		const fieldsMatch = /^\/~api\/issues\/(\d+)\/fields$/.exec(url.pathname);
		if (req.method === "GET" && fieldsMatch) {
			const id = Number(fieldsMatch[1]);
			state.fieldReads.push(id);
			const hit = state.issues.get(id);
			return hit ? reply(200, hit.fields) : reply(404, {});
		}

		const linksMatch = /^\/~api\/issues\/(\d+)\/links$/.exec(url.pathname);
		if (req.method === "GET" && linksMatch) {
			const id = Number(linksMatch[1]);
			return reply(
				200,
				state.links.filter((l) => l.sourceId === id || l.targetId === id)
			);
		}

		const detail = /^\/~api\/issues\/(\d+)$/.exec(url.pathname);
		if (req.method === "GET" && detail) {
			const hit = state.issues.get(Number(detail[1]));
			return hit ? reply(200, wireOf(hit)) : reply(404, {});
		}

		const trans = /^\/~api\/issues\/(\d+)\/state-transitions$/.exec(url.pathname);
		if (req.method === "POST" && trans) {
			const id = Number(trans[1]);
			let body = "";
			req.on("data", (c: Buffer) => {
				body += c.toString();
			});
			req.on("end", () => {
				const parsed = JSON.parse(body || "{}") as { state?: string };
				if (parsed.state) {
					state.transitions.push({ issueId: id, state: parsed.state });
					const hit = state.issues.get(id);
					if (hit) hit.state = parsed.state;
				}
				reply(200, {});
			});
			return;
		}

		reply(404, { error: "not found" });
	});

	return new Promise((resolve) => {
		state.server.listen(0, "127.0.0.1", () => resolve(state));
	});
}

async function withServer<T>(
	issues: MockIssue[],
	links: MockLink[],
	fn: (cli: InstanceType<typeof OneDevClient>, world: MockWorld) => Promise<T>
): Promise<T> {
	const world = await startServer(issues, links);
	const addr = world.server.address() as { port: number };
	const cli = new OneDevClient({ server: `http://127.0.0.1:${addr.port}`, token: "guard-token" });
	try {
		return await fn(cli, world);
	} finally {
		await new Promise<void>((resolve) => world.server.close(() => resolve()));
	}
}

/** 子票（Open）+ 父票模板；父票的 fields/state 由用例决定。默认父票是**新形态**（Type）。 */
function world(
	parent: Partial<MockIssue>,
	childTitle = "子票"
): { issues: MockIssue[]; links: MockLink[] } {
	return {
		issues: [
			{
				id: 1,
				number: 84,
				projectId: 7,
				title: REAL_MAP_TITLE,
				state: "Closed",
				fields: { Type: ["wayfinder", "map"] },
				...parent,
			},
			{ id: 10, number: 85, projectId: 7, title: childTitle, state: "Open", fields: {} },
		],
		links: [{ id: 99, sourceId: 1, targetId: 10, specId: 1 }],
	};
}

describe("guard: Map Guard 判据锚在字段，新旧双形态（pi-onedev#153）", () => {
	it("1. 新形态：Type 含 map 且 Tags 为空 ⇒ true（Type 分支能单独站住）", () => {
		expect(REAL_MAP_TITLE.toLowerCase()).not.toContain("wayfinder");
		expect(isWayfinderMap({ title: REAL_MAP_TITLE, fields: { Type: ["wayfinder", "map"] } })).toBe(
			true
		);
		// 多值里的其它类型不影响判定（实测可写：Bug + wayfinder + research）。
		expect(
			isWayfinderMap({ title: REAL_MAP_TITLE, fields: { Type: ["Bug", "wayfinder", "map"] } })
		).toBe(true);
		// 负控的另一方面：Tags 显式为**空数组**（不是缺字段）也必须靠 Type 站住。
		expect(
			isWayfinderMap({ title: REAL_MAP_TITLE, fields: { Tags: [], Type: ["wayfinder", "map"] } })
		).toBe(true);
	});

	it("2. 旧形态：Tags 含 wayfinder:map 且 Type 为空 ⇒ true（存量地图尚未迁移）", () => {
		expect(isWayfinderMap({ title: REAL_MAP_TITLE, fields: { Tags: ["wayfinder:map"] } })).toBe(
			true
		);
		expect(
			isWayfinderMap({ title: REAL_MAP_TITLE, fields: { Type: [], Tags: ["wayfinder:map"] } })
		).toBe(true);
		// 多值里的其它标签不影响判定。
		expect(
			isWayfinderMap({
				title: REAL_MAP_TITLE,
				fields: { Tags: ["wayfinder:task", "wayfinder:map"] },
			})
		).toBe(true);
	});

	it("3. 反向锁：标题写 wayfinder: map 但两个字段都空 ⇒ false（禁止退回看标题）", () => {
		expect(isWayfinderMap({ title: "wayfinder: map — 老式标题", fields: { Tags: [] } })).toBe(
			false
		);
		expect(isWayfinderMap({ title: "[wayfinder:map] Roadmap", fields: {} })).toBe(false);
		expect(isWayfinderMap({ title: "wayfinder:map", fields: null })).toBe(false);
		expect(isWayfinderMap({ title: "wayfinder: map" })).toBe(false);
		expect(
			isWayfinderMap({ title: "[wayfinder:map] Roadmap", fields: { Type: [], Tags: [] } })
		).toBe(false);
	});

	it("4. 非地图角色 ⇒ false（判据是成员 `map`，不是「含 wayfinder」也不是「有 Type」）", () => {
		expect(
			isWayfinderMap({ title: REAL_MAP_TITLE, fields: { Type: ["wayfinder", "research"] } })
		).toBe(false);
		expect(isWayfinderMap({ title: REAL_MAP_TITLE, fields: { Type: ["Bug"] } })).toBe(false);
		// `Wayfinder Role` 字段已从实例删除：裸 `wayfinder` 标签不再抬升为地图（死代码已清）。
		expect(
			isWayfinderMap({
				title: REAL_MAP_TITLE,
				fields: { Tags: ["wayfinder"], "Wayfinder Role": "map" },
			})
		).toBe(false);
	});

	it("5. 实效：父地图（新形态 Type）被工作流连带关闭后，close 路径真的把它复活到 Open", async () => {
		const w0 = world({});
		await withServer(w0.issues, w0.links, async (cli, w) => {
			const res = await closeIssue(cli, ["demo/proj#85"]);
			expect(res.succeeded).toBe(1);
			expect(res.failed).toBe(0);
			expect(res.hint).toBe(
				"[Map Guard] 检测到父级地图 demo/proj#84 被服务端工作流自动关闭，已触发守护自动复活维持 Open 状态"
			);
			// 真实效判据：服务端状态真的回到 Open（不只是 hint 文本）。
			expect(w.issues.get(1)?.state).toBe("Open");
			expect(w.transitions).toContainEqual({ issueId: 1, state: "Open" });
		});
	});

	it("5b. 实效：父地图（旧形态 Tags）同样被复活（双形态端到端）", async () => {
		const w0 = world({ fields: { Tags: ["wayfinder:map"] } });
		await withServer(w0.issues, w0.links, async (cli, w) => {
			const res = await closeIssue(cli, ["demo/proj#85"]);
			expect(res.succeeded).toBe(1);
			expect(res.hint).toBe(
				"[Map Guard] 检测到父级地图 demo/proj#84 被服务端工作流自动关闭，已触发守护自动复活维持 Open 状态"
			);
			expect(w.issues.get(1)?.state).toBe("Open");
			expect(w.transitions).toContainEqual({ issueId: 1, state: "Open" });
		});
	});

	it("5c. 同形状但两字段都空 ⇒ 不复活、无 hint（标题不参与判定，端到端）", async () => {
		const w0 = world({ title: "[wayfinder:map] 老式标题", fields: {} });
		await withServer(w0.issues, w0.links, async (cli, w) => {
			const res = await closeIssue(cli, ["demo/proj#85"]);
			expect(res.succeeded).toBe(1);
			expect(res.hint).toBeUndefined();
			expect(w.issues.get(1)?.state).toBe("Closed");
			expect(w.transitions.filter((t) => t.issueId === 1)).toEqual([]);
		});
	});

	it("6. 请求预算：父票仍 Open ⇒ 零新增 /fields；关闭态父候选 ⇒ 恰好一次 /fields", async () => {
		// 父票仍 Open：close 子票不触发复活，也就不该读父票字段。
		const openParent = world({ state: "Open" });
		await withServer(openParent.issues, openParent.links, async (cli, w) => {
			const res = await closeIssue(cli, ["demo/proj#85"]);
			expect(res.hint).toBeUndefined();
			expect(w.fieldReads).toEqual([]);
		});
		// 关闭态父候选：只有它才花那一次读取。
		const closedParent = world({});
		await withServer(closedParent.issues, closedParent.links, async (cli, w) => {
			const res = await closeIssue(cli, ["demo/proj#85"]);
			expect(res.hint).toBeDefined();
			expect(w.fieldReads).toEqual([1]);
		});
	});
});
