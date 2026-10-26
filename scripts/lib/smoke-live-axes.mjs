/**
 * `smoke-live` 的**轴集合**（pi-onedev#114）：一条轴 = 一个可机器判定的能力契约。
 *
 * 纪律：
 *   - 每条轴独立收集（`axis()` 把异常落成该轴 FAIL），一条轴炸掉不影响其余轴；
 *   - 期望值全部**从数据推导**或取**代码常量**，没有一条外盘硬编码（`#44` 的教训）；
 *   - 写操作只有「建探针票 + 立即删除」，`try/finally` 保证失败也清理。
 */

import {
	PROBE_PREFIX,
	axis,
	deriveLinkSubject,
	errorText,
	pickCommentSubject,
	probeResidue,
} from "./smoke-live-support.mjs";

/** 轴集合（顺序即报告顺序；每条都对应票面/地图判据）。 */
export async function runAxes(ctx) {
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

	// P0 前置残留：上一轮崩在 finally 之前留下的探针票必须**先被看见**，而不是被当成本轮的。
	const pre = await probeResidue(dist, cli, project, qv);
	const preOk = report.record(
		"probe: 开工前 PROBE- 零残留",
		pre.returned === 0 && pre.truncated === false,
		{
			returned: pre.returned,
			numbers: pre.issues.map((i) => i.number),
		}
	);
	if (!preOk) {
		for (const name of [
			"probe: 建票回读（title 逐字往返）",
			"ready: titlePrefix 恒 1 次请求且恰好命中探针",
			"probe: 删除生效（回读 404）",
			"probe: 收尾 PROBE- 零残留",
		])
			report.record(name, false, "前置残留未清理，拒绝再建探针（先手工处置上方点名的票）");
		return;
	}

	// P1/P2 探针生命周期：**唯一**的写操作，`try/finally` 保证失败也清理。
	let probe = null;
	try {
		const title = `${PROBE_PREFIX}smoke-live-${Date.now().toString(36)}-${process.pid}`;
		const created = await dist.createIssue(cli, { projectId: ctx.projectId, title });
		probe = { id: created.id, number: created.number, title };
		await axis(report, "probe: 建票回读（title 逐字往返）", async (record) => {
			const wire = await cli.get(`/issues/${probe.id}`);
			record(wire.title === title && Number.isInteger(wire.number) && wire.number > 0, {
				id: probe.id,
				number: wire.number,
				title: wire.title,
			});
		});
		await axis(report, "ready: titlePrefix 恒 1 次请求且恰好命中探针", async (record) => {
			const { out, calls } = await counted(() =>
				dist.readyIssues(cli, { project, titlePrefix: PROBE_PREFIX, limit: 50, closedStates })
			);
			record(
				calls === 1 &&
					out.readyCount === 1 &&
					out.issues[0]?.urlHint === `${project}#${probe.number}`,
				{
					httpCalls: calls,
					readyCount: out.readyCount,
					hit: out.issues.map((i) => i.urlHint),
					expected: `${project}#${probe.number}`,
				}
			);
		});
	} catch (err) {
		report.record("probe: 建票回读（title 逐字往返）", false, `异常：${errorText(err)}`);
	} finally {
		if (probe !== null) {
			let deleted = false;
			let detail = "";
			try {
				await cli.del(`/issues/${probe.id}`);
				try {
					await cli.get(`/issues/${probe.id}`);
					detail = `删除后仍可读到 id=${probe.id}`;
				} catch (err) {
					deleted = err?.status === 404 || /404/.test(errorText(err));
					if (!deleted) detail = `删除后回读异常：${errorText(err)}`;
				}
			} catch (err) {
				detail = `DELETE 失败：${errorText(err)}`;
			}
			report.record("probe: 删除生效（回读 404）", deleted, detail || { id: probe.id });
		}
	}

	// P3 收尾零残留：探针必须**一条不剩**（这是「可重放」的最低条件）。
	const post = await probeResidue(dist, cli, project, qv);
	report.record("probe: 收尾 PROBE- 零残留", post.returned === 0 && post.truncated === false, {
		returned: post.returned,
		numbers: post.issues.map((i) => i.number),
		nextOffset: post.nextOffset,
	});
}
