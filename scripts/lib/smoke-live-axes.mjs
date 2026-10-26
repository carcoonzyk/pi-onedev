/**
 * `smoke-live` 的**轴集合**（pi-onedev#114）：一条轴 = 一个可机器判定的能力契约。
 *
 * 纪律：
 *   - 每条轴独立收集（`axis()` 把异常落成该轴 FAIL），一条轴炸掉不影响其余轴；
 *   - 期望值全部**从数据推导**或取**代码常量**，没有一条外盘硬编码（`#44` 的教训）；
 *   - 写操作只有「建探针票 + 立即删除」，`try/finally` 保证失败也清理，且**只删自己建的 id**
 *     （按标题前缀删除的事故见文件末尾 `probeAxes()` 上方的事故记录）。
 */

import {
	PROBE_PREFIX,
	axis,
	deriveLinkSubject,
	errorText,
	pickCommentSubject,
	probeResidue,
} from "./smoke-live-support.mjs";

/** 能力轴（9 条，只读；顺序即报告顺序）。探测票轴见下方 `probeAxes()`。 */
async function capabilityAxes(ctx) {
	const { dist, cli, report, project, map, stateConfig, counter } = ctx;
	const qv = dist.qv;
	const closedStates = stateConfig.closedStates;
	const counted = async (fn) => {
		counter.calls = 0;
		const out = await fn();
		return { out, calls: counter.calls };
	};

	// A1 拓扑真递归：与同票的 sub_issues_summary 互证（两条独立代码路径，同一份服务端真相）。
	await axis(
		report,
		"read: get_sub_issues depth=all 与 sub_issues_summary 互证",
		async (record) => {
			const tree = JSON.parse(
				await dist.issueRead(cli, {
					ref: map.ref,
					method: "get_sub_issues",
					depth: "all",
					closedStates,
				})
			);
			record(
				tree.truncated === false &&
					tree.returned === tree.subIssues.length &&
					tree.returned === map.total &&
					tree.returned > 0 &&
					tree.cycles === 0,
				{
					ref: map.ref,
					returned: tree.returned,
					subIssues: tree.subIssues.length,
					summaryTotal: map.total,
					truncated: tree.truncated,
					maxDepthReached: tree.maxDepthReached,
					cycles: tree.cycles,
				}
			);
		}
	);

	// A2 读面裁剪：键集 = MINIMAL_KEYS ∪ {description}（白名单投影，wire 内部字段不可能漏出）。
	await axis(
		report,
		"read: include=[description] 键集恰为 MINIMAL_KEYS ∪ {description}",
		async (record) => {
			const wire = JSON.parse(
				await dist.issueRead(cli, {
					ref: map.ref,
					method: "get",
					include: ["description"],
					closedStates,
				})
			);
			const keys = Object.keys(wire);
			const extra = keys.filter((k) => k !== "description" && !dist.MINIMAL_KEYS.includes(k));
			const missing = dist.MINIMAL_KEYS.filter((k) => !(k in wire));
			const descLen = typeof wire.description === "string" ? wire.description.length : 0;
			record(extra.length === 0 && missing.length === 0 && descLen > 1000 && !("uuid" in wire), {
				ref: map.ref,
				descLen,
				extra,
				missing,
				hasUuid: "uuid" in wire,
			});
		}
	);

	// A3 图归属前沿：mapRef 恒 1 次 GET /issues（靠计数证明，不靠读代码）。
	await axis(report, "ready: mapRef 恒 1 次 GET /issues", async (record) => {
		const { out, calls } = await counted(() =>
			dist.readyIssues(cli, { mapRef: map.ref, limit: 50, closedStates })
		);
		record(calls === 1 && out.checked >= out.readyCount && out.blockingLinkNames.length > 0, {
			mapRef: map.ref,
			httpCalls: calls,
			checked: out.checked,
			readyCount: out.readyCount,
			blockingLinkNames: out.blockingLinkNames,
		});
	});

	// A4 项目级前沿：同样恒 1 次请求（无 mapRef 时不得退化成 per-issue 跟单）。
	await axis(report, "ready: project 级前沿恒 1 次 GET /issues", async (record) => {
		const { out, calls } = await counted(() =>
			dist.readyIssues(cli, { project, limit: 50, closedStates })
		);
		record(calls === 1 && out.checked >= out.readyCount, {
			httpCalls: calls,
			checked: out.checked,
			readyCount: out.readyCount,
		});
	});

	// A5/A6 依赖方向：两侧视角各自只出自己那侧的方向，且 peerState 是**实时**读到的。
	const linkAxis = (name, linkName, view, direction) =>
		axis(report, name, async (record) => {
			const ref = await deriveLinkSubject(dist, cli, project, linkName, `view=${view} 需要入/出边`);
			const rows = await dist.listLinks(cli, { ref, view });
			const all = await dist.listLinks(cli, { ref, view: "all" });
			record(
				rows.length > 0 &&
					rows.every((l) => l.direction === direction) &&
					rows.every((l) => l.peerState !== "Unknown" && !l.peerRef.startsWith("id:")) &&
					all.length >= rows.length,
				{
					ref,
					view,
					edges: rows.length,
					allEdges: all.length,
					directions: [...new Set(rows.map((l) => l.direction))],
					peerStates: rows.slice(0, 3).map((l) => l.peerState),
					peerRefs: rows.slice(0, 3).map((l) => l.peerRef),
				}
			);
		});
	await linkAxis(
		"links: view=blocked_by 全 incoming 且 peerState 实时",
		"Blocked By",
		"blocked_by",
		"incoming"
	);
	await linkAxis(
		"links: view=blocking 全 outgoing 且 peerState 实时",
		"Blocks",
		"blocking",
		"outgoing"
	);

	// A7 评论尾部窗口：首条 id == 全量列表最大 id（不写死任何评论 id）。
	await axis(report, "comments: order=desc 首条 == 全量最大 id", async (record) => {
		const subject = await pickCommentSubject(dist, cli, project);
		const desc = await dist.listComments(cli, { ref: subject.ref, order: "desc", limit: 3 });
		const tail = await dist.listComments(cli, {
			ref: subject.ref,
			order: "asc",
			offset: Math.max(0, desc.totalCount - 1),
			limit: 1,
		});
		const ids = desc.comments.map((c) => c.id);
		record(
			desc.totalCount >= 2 &&
				ids.length >= 2 &&
				ids[0] === tail.comments[0]?.id &&
				ids.every((id, i) => i === 0 || ids[i - 1] > id) &&
				desc.truncated === desc.returned < desc.totalCount,
			{
				ref: subject.ref,
				totalCount: desc.totalCount,
				firstId: ids[0],
				lastAscId: tail.comments[0]?.id,
				windowIds: ids,
				returned: desc.returned,
				truncated: desc.truncated,
				nextOffset: desc.nextOffset,
			}
		);
	});

	// A8/A9 列表完整性契约（#112）：小窗口必截断且 nextOffset 前进；大 limit 必证明取尽。
	const WINDOW = 10;
	await axis(
		report,
		`list: limit=${WINDOW} ⇒ returned==limit / truncated / nextOffset 前进`,
		async (record) => {
			const out = await dist.listIssuesDetailed(cli, { project, limit: WINDOW });
			record(out.returned === WINDOW && out.truncated === true && out.nextOffset === WINDOW, {
				returned: out.returned,
				truncated: out.truncated,
				nextOffset: out.nextOffset,
				issues: out.issues.length,
			});
		}
	);
	const BIG = 500;
	await axis(
		report,
		`list: limit=${BIG} ⇒ truncated=false / nextOffset=null（证明取尽）`,
		async (record) => {
			const out = await dist.listIssuesDetailed(cli, { project, limit: BIG });
			record(
				out.truncated === false &&
					out.nextOffset === null &&
					out.returned > WINDOW &&
					out.returned < BIG,
				{
					returned: out.returned,
					truncated: out.truncated,
					nextOffset: out.nextOffset,
				}
			);
		}
	);
}

// ---------------------------------------------------------------------------
// 探针票（本脚本**唯一**的写面）：一律 **id 追踪**，禁止任何按标题前缀的删除
// ---------------------------------------------------------------------------
//
// 🔴 事故（2026-10-26，本脚本首版，已修复）：首版把 `"Title" contains "PROBE-"` 的项目级
// 扫描结果直接拿来删，于是在 13:50 删掉了一个**并行验收会话**的探针票
// `pi-onedev#117 / "PROBE-W84 dual tags (auto-deleted)"`（对方 13:48 建、13:49 close、
// 13:50 整体消失；对方工具面没有 delete 能力，唯一可能就是我）。两重伤害：
//   ① **广播删除**：任何标题带 `PROBE-` 的票——别人的验收票、人类手建的探针——都会被扫掉；
//   ② **影子绑定**：对方的「零残留」断言之所以最终绿，是因为**我替它删了**——它若没察觉，
//      就会把「自己没做完的清理」记成 PASS，一次假绿就此诞生。
// 故此后只有 `ctx.created` 里的 id 可删；前缀检索只允许用于**报告**（`SMOKE NOTE`），
// 且残留轴只统计**本轮 token**（别人的残留不该让我们红，更不该被我们碰）。

/**
 * 建一张探针票并把 id 登记进 `ctx.created`（`ctx.created` 是**唯一**的删除白名单）。
 */
async function createProbe(ctx, title) {
	const created = await ctx.dist.createIssue(ctx.cli, { projectId: ctx.projectId, title });
	ctx.created.add(created.id);
	return { id: created.id, number: created.number, title, deleted: false };
}

/** 删一张**自己建的**探针票：只按 id，回读 404 才认为删掉（幂等，可重复调用）。 */
async function removeProbe(ctx, probe) {
	if (probe === null || probe.deleted) return { ok: true, detail: "已删除（幂等跳过）" };
	await ctx.cli.del(`/issues/${probe.id}`);
	probe.deleted = true;
	let gone = false;
	try {
		await ctx.cli.get(`/issues/${probe.id}`);
	} catch (err) {
		gone = err?.status === 404 || /404/.test(errorText(err));
	}
	return { ok: gone, detail: gone ? { id: probe.id } : { id: probe.id, 问题: "删除后仍可读到" } };
}

/**
 * 探针轴块：`foreign`（**模拟并行会话**的票，整轮都在场）+ `own`（本轮探针）。
 * 顺序刻意如此：先删 `own`、再断言 `foreign` **仍在**（负控：无广播删除），最后删 `foreign`。
 */
async function probeAxes(ctx) {
	const { dist, cli, report, project, stateConfig, counter, runToken } = ctx;
	const closedStates = stateConfig.closedStates;
	const counted = async (fn) => {
		counter.calls = 0;
		const out = await fn();
		return { out, calls: counter.calls };
	};
	let foreign = null;
	let own = null;
	try {
		// 本轮 token 只出现在 own 标题里；foreign 用独立 rand 后缀，两者互不匹配。
		foreign = await createProbe(
			ctx,
			`PROBE-FOREIGN-guard-${process.pid.toString(36)}${Date.now().toString(36).slice(-4)}`
		);
		await axis(report, "foreign: 建票回读（模拟并行会话的票，全程在场）", async (record) => {
			const wire = await cli.get(`/issues/${foreign.id}`);
			foreign.state0 = wire.state;
			record(wire.title === foreign.title && Number.isInteger(wire.number) && wire.number > 0, {
				id: foreign.id,
				number: wire.number,
				title: wire.title,
				state: wire.state,
			});
		});
		own = await createProbe(ctx, `PROBE-${runToken}-main`);
		await axis(report, "probe: 建票回读（title 逐字往返，含本轮 token）", async (record) => {
			const wire = await cli.get(`/issues/${own.id}`);
			record(wire.title === own.title && Number.isInteger(wire.number) && wire.number > 0, {
				id: own.id,
				number: wire.number,
				title: wire.title,
			});
		});
		await axis(
			report,
			"ready: titlePrefix(本轮 token) 恒 1 次请求且只命中本轮探针",
			async (record) => {
				const { out, calls } = await counted(() =>
					dist.readyIssues(cli, {
						project,
						titlePrefix: `PROBE-${runToken}-`,
						limit: 50,
						closedStates,
					})
				);
				record(
					calls === 1 &&
						out.readyCount === 1 &&
						out.issues[0]?.urlHint === `${project}#${own.number}`,
					{
						httpCalls: calls,
						readyCount: out.readyCount,
						hit: out.issues.map((i) => i.urlHint),
						expected: `${project}#${own.number}`,
						note: "foreign 探针同时在场：token 前缀不得把它算进来",
					}
				);
			}
		);
		// 能力轴在**两张探针都在场**时跑：证明它们不因外来票而假红。
		await capabilityAxes(ctx);
		await axis(report, "probe: 本轮探针删除生效（回读 404）", async (record) => {
			const r = await removeProbe(ctx, own);
			record(r.ok, r.detail);
		});
		await axis(report, "foreign: 整轮运行后外来探针仍在（无广播删除）", async (record) => {
			const wire = await cli.get(`/issues/${foreign.id}`);
			record(wire.title === foreign.title && wire.state === foreign.state0, {
				id: foreign.id,
				number: wire.number,
				title: wire.title,
				state: wire.state,
			});
		});
		await axis(report, "foreign: 外来探针删除生效（按 id，回读 404）", async (record) => {
			const r = await removeProbe(ctx, foreign);
			record(r.ok, r.detail);
		});
	} catch (err) {
		report.record("probe: 生命周期", false, `异常：${errorText(err)}`);
	} finally {
		// fail-closed 兜底：断言炸了也必须清掉**自己建的**这两张票（仍然只按 id）。
		for (const probe of [own, foreign]) {
			if (probe === null || probe.deleted) continue;
			try {
				const r = await removeProbe(ctx, probe);
				if (!r.ok) report.record(`probe: finally 兜底清理（id=${probe.id}）`, false, r.detail);
			} catch (err) {
				report.record(`probe: finally 兜底清理（id=${probe.id}）`, false, errorText(err));
			}
		}
	}
}

/**
 * 全程入口：探针块 → 收尾三轴。
 *   - 残留轴**只统计本轮 token**（别人的 `PROBE-` 票不参与判红）；
 *   - 结构性不变量：删除集 ⊆ 创建集（把「按前缀删」这件事从结构上禁掉）；
 *   - 项目级 `PROBE-` 清单**只报告**（`SMOKE NOTE`），不判红、不触发删除。
 */
export async function runAxes(ctx) {
	const { dist, cli, report, project, runToken } = ctx;
	const qv = dist.qv;

	await probeAxes(ctx);

	const own = await probeResidue(dist, cli, project, runToken, qv);
	report.record("probe: 收尾本轮 token 零残留", own.returned === 0 && own.truncated === false, {
		token: runToken,
		returned: own.returned,
		numbers: own.issues.map((i) => i.number),
		nextOffset: own.nextOffset,
	});

	const orphan = [...ctx.deleted].filter((id) => !ctx.created.has(id));
	report.record(
		"probe: 删除集 ⊆ 创建集（结构上禁止按前缀删）",
		ctx.created.size > 0 && orphan.length === 0,
		{
			created: [...ctx.created],
			deleted: [...ctx.deleted],
			orphan,
		}
	);

	// 仅报告：项目里属于**别人**的 PROBE- 票。不是我们的失败，也绝不由我们处置。
	const all = await probeResidue(dist, cli, project, PROBE_PREFIX, qv);
	if (all.returned > 0)
		console.log(
			`SMOKE NOTE 项目内仍有 ${all.returned} 张 PROBE- 票（非本轮 token，**未触碰**）：${JSON.stringify(all.issues.map((i) => i.number))}`
		);
}
