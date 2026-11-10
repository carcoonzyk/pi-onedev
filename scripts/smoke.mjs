/**
 * Live smoke test (SPEC 验收 2): context whoami / projects.list / issues.list / ready
 * against a real OneDev instance.
 *
 * Usage:
 *   ONEDEV_URL=https://host ONEDEV_TOKEN=<pat> node scripts/smoke.mjs [projectPath]
 * Credentials are read from the environment only — never logged.
 */
import { DirectOneDevClient } from "../dist/client.js";
import { resolveAccount } from "../dist/config.js";
import { whoami } from "../dist/context.js";
import { listIssues } from "../dist/issues.js";
import { listProjects } from "../dist/projects.js";
import { readyIssues } from "../dist/ready.js";

const project = process.argv[2];
const acc = resolveAccount(undefined, {
	env: {
		PI_ONEDEV_TOKEN: process.env.ONEDEV_TOKEN,
		PI_ONEDEV_SERVER: process.env.ONEDEV_URL,
	},
});

const cli = new DirectOneDevClient(acc);
const out = {};

out.whoami = await whoami(cli);
console.log("1) context.whoami  ->", JSON.stringify(out.whoami));

const projects = await listProjects(cli, { limit: 20 });
console.log(`2) projects.list   -> ${projects.length} projects`);
console.log("   ", JSON.stringify(projects.slice(0, 3)));

const scope = project ?? projects[0]?.path;
if (!scope) throw new Error("no project available for issue smoke");
const issues = await listIssues(cli, { project: scope, limit: 10 });
console.log(`3) issues.list     -> ${issues.length} issues in "${scope}"`);
console.log(
	"   ",
	JSON.stringify(issues.map((i) => ({ number: i.number, title: i.title, state: i.state })))
);

const ready = await readyIssues(cli, { project: scope, limit: 10 });
console.log(`4) ready           -> checked=${ready.checked} ready=${ready.readyCount}`);
console.log("   ", JSON.stringify(ready.issues.map((i) => ({ number: i.number, title: i.title }))));
console.log("SMOKE OK");
