/**
 * onedev_build 质量报告读面（pi-onedev#266 / 决策 #255）：
 *   - problems → GET /tod/get-build-code-problems
 *   - tests    → GET /tod/get-build-unit-test-report
 *
 * 从 `src/builds.ts` 抽出的同级模块：合并 wait/cancel/rebuild 与 trigger 后 builds.ts
 * 已逼近 500 行硬线，质量报告逻辑独立成文件保持两处都健康。
 */
import type { OneDevClient } from "./client.js";
import { OneDevError } from "./runtime/error.js";
import type { Build, Project } from "./types.js";

/**
 * 代码缺陷报告的严重级门槛（pi-onedev#255 / #266）。服务端按
 * `problem.getSeverity().ordinal() <= severityLevel.ordinal()` 过滤 —— 枚举顺序即
 * 严重度从高到低；`LOW` 是默认值（= 全量），`HIGH` 得到 `CRITICAL` + `HIGH`。
 */
export const CODE_PROBLEM_SEVERITIES = ["CRITICAL", "HIGH", "MEDIUM", "LOW"] as const;
export type CodeProblemSeverity = (typeof CODE_PROBLEM_SEVERITIES)[number];
export const DEFAULT_CODE_PROBLEM_SEVERITY: CodeProblemSeverity = "LOW";

/** `severityLevel` 合法性唯一判据（工具层与 ops 共用）。 */
export function isCodeProblemSeverity(value: string): value is CodeProblemSeverity {
	return (CODE_PROBLEM_SEVERITIES as readonly string[]).includes(value);
}

/** `/tod` 是 tod CLI 网关非稳定契约：路由缺失（OneDev 升级移除）时给同一条行动提示。 */
export const TOD_ROUTE_MISSING_HINT = "/tod 端点不可用（OneDev 可能升级移除）";

/**
 * 区分「/tod 路由不存在」与业务 404：真实 OneDev 对未知路径回裸 `HTTP 404 Not Found`
 * （纯文本，无业务消息）；业务 404 带 `Build not found: …` / `Code problem report not found: …`。
 * 受控匹配：只认纯文本裸 404/Not Found，HTML 404 响应体不误判为路由缺失。
 * 405 只可能是方法/路由不匹配。
 */
function isMissingTodRoute(err: OneDevError): boolean {
	if (err.status === 405) return true;
	if (err.status !== 404) return false;
	const raw = err.message.replace(/^HTTP 404:\s*/i, "").trim();
	return /^(HTTP\s+)?404\s+Not\s+Found$/i.test(raw) || /^Not\s+Found$/i.test(raw);
}

/** `/tod` 失败原样抛出（状态码 / 消息不改写），仅路由缺失时附 hint。 */
async function todRequest<T>(run: () => Promise<T>): Promise<T> {
	try {
		return await run();
	} catch (err) {
		if (err instanceof OneDevError && isMissingTodRoute(err)) {
			err.hint = TOD_ROUTE_MISSING_HINT;
		}
		throw err;
	}
}

/** `/tod` GET（JSON 报告面）。 */
function todGet<T>(cli: OneDevClient, path: string, query: Record<string, string>): Promise<T> {
	return todRequest(() => cli.get<T>(path, query));
}

/**
 * `/tod` GET 文本附件面：artifactPath 分支服务端返回 StreamingOutput 附件（任意 MIME），
 * 不是 JSON 报告。用 binary 请求拿原始字节后按 UTF-8 解码，保留首尾空白与原文，
 * 避免文本响应被 `cli.get` 的 trim/JSON.parse 改写；二进制附件会因 UTF-8 解码出现
 * 替换字符（已知限制，见 getBuildUnitTestReport 文档）。
 */
function todGetText(
	cli: OneDevClient,
	path: string,
	query: Record<string, string>
): Promise<string> {
	return todRequest(async () => {
		const buf = (await cli.request("GET", path, { query, binary: true })) as ArrayBuffer;
		return new TextDecoder("utf-8", { fatal: false }).decode(buf);
	});
}

/** `/tod` 两端点只收 `buildId`：由 build 推导 currentProject（项目 path）与 reference（path#number）。 */
async function resolveBuildReference(
	cli: OneDevClient,
	buildId: number
): Promise<{ currentProject: string; reference: string }> {
	const build = await cli.get<Build>(`/builds/${buildId}`);
	if (typeof build.number !== "number" || typeof build.projectId !== "number") {
		throw new OneDevError(
			`build ${buildId} 缺少 number/projectId，无法推导 /tod currentProject + reference`,
			undefined,
			false,
			{ code: "UPSTREAM" }
		);
	}
	const project = await cli.get<Project>(`/projects/${build.projectId}`);
	if (typeof project.path !== "string" || project.path.length === 0) {
		throw new OneDevError(
			`project ${build.projectId} 缺少 path，无法推导 /tod currentProject`,
			undefined,
			false,
			{
				code: "UPSTREAM",
			}
		);
	}
	return { currentProject: project.path, reference: `${project.path}#${build.number}` };
}

export interface BuildCodeProblemsParams {
	buildId: number;
	reportName: string;
	severityLevel?: CodeProblemSeverity;
}

/**
 * 质量-缺陷读面（pi-onedev#266）：GET /tod/get-build-code-problems。
 * 服务端结构（问题对象数组）原样返回，不裁剪字段、不加摘要。
 */
export async function getBuildCodeProblems(
	cli: OneDevClient,
	params: BuildCodeProblemsParams
): Promise<unknown> {
	const { currentProject, reference } = await resolveBuildReference(cli, params.buildId);
	return todGet(cli, "/tod/get-build-code-problems", {
		currentProject,
		reference,
		reportName: params.reportName,
		severityLevel: params.severityLevel ?? DEFAULT_CODE_PROBLEM_SEVERITY,
	});
}

export interface BuildUnitTestReportParams {
	buildId: number;
	reportName: string;
	artifactPath?: string;
}

/**
 * 质量-单测读面（pi-onedev#266）：GET /tod/get-build-unit-test-report。
 *
 * - 不传 `artifactPath`：服务端回 JSON 报告结构 `{hasTestCaseDuration, testSuites, testCases}`，原样返回。
 * - 传 `artifactPath`：服务端（TodResource.java `getBuildUnitTestReport`）回 StreamingOutput
 *   附件（Content-Disposition: attachment，MIME 由 `Files.probeContentType` 探测），**不是** JSON 报告。
 *   本读面按 UTF-8 文本解码并原样返回字符串（工具层 JSON 编码），仅支持文本附件
 *   （如 JUnit XML / JSON / 纯文本）；二进制附件（zip / 图片等）不在支持范围，字节会被
 *   UTF-8 解码替换字符破坏，需二进制请走专用落盘下载面。
 *   `artifactPath` 原样作为查询参数透传（服务端要求以 `artifacts/` 开头且不含 `..`）。
 */
export async function getBuildUnitTestReport(
	cli: OneDevClient,
	params: BuildUnitTestReportParams
): Promise<unknown> {
	const { currentProject, reference } = await resolveBuildReference(cli, params.buildId);
	const query: Record<string, string> = {
		currentProject,
		reference,
		reportName: params.reportName,
	};
	if (params.artifactPath !== undefined) {
		return todGetText(cli, "/tod/get-build-unit-test-report", {
			...query,
			artifactPath: params.artifactPath,
		});
	}
	return todGet(cli, "/tod/get-build-unit-test-report", query);
}
