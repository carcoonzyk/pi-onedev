/**
 * Issue **读·单条** 面：`resolveIssue` + custom fields + 统一 op brief（pi-onedev#45 从 `src/issues.ts` 拆出）。
 *
 * 引用解析在 ./ref.ts；列表面在 ./query.ts。
 */

import type { OneDevClient } from "../client.js";
import { buildOpBrief } from "../format.js";
import type { Issue, IssueFields, OpBrief } from "../types.js";
import { type ResolvedIssue, pathOfProjectId, resolveIssue } from "./ref.js";

export interface IssueWithFields extends ResolvedIssue {
	fields: IssueFields;
}

export async function getIssueFields(cli: OneDevClient, internalId: number): Promise<IssueFields> {
	return cli.get<IssueFields>(`/issues/${internalId}/fields`);
}

export async function getIssue(
	cli: OneDevClient,
	ref: string,
	defaultProject?: string
): Promise<IssueWithFields> {
	const wire = await resolveIssue(cli, ref, defaultProject);
	const fields = await getIssueFields(cli, wire.id);
	return { ...wire, fields };
}

/**
 * #5 unified brief builder: resolve the project path for a wire issue and
 * shape the standard single-op brief (ref/number/id/state/title/urlHint/
 * webUrl/oneLiner). Falls back to `#N` + webUrl:null when the path cannot be
 * resolved — never throws.
 */
export async function issueOpBrief(
	cli: OneDevClient,
	wire: Pick<Issue, "number"> & {
		id: number;
		title?: string;
		state?: string;
		projectId?: number;
		project?: number;
	},
	opts: { projectPath?: string | null; fromState?: string | null } = {}
): Promise<OpBrief> {
	const pid = wire.projectId ?? wire.project;
	const path =
		opts.projectPath ?? (pid !== undefined ? await pathOfProjectId(cli, Number(pid)) : undefined);
	return buildOpBrief({
		server: cli.server,
		projectPath: path,
		number: wire.number,
		id: wire.id,
		title: wire.title,
		state: wire.state,
		fromState: opts.fromState,
	});
}
