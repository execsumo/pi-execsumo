import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * Load Claude Code skills from the user's ~/.claude/skills and the project's
 * .claude/skills. Project skills follow project trust, like .pi and .agents/skills.
 */
export default function claudeSkills(pi: ExtensionAPI) {
	pi.on("resources_discover", (event, ctx) => {
		const skillPaths: string[] = [];

		const userSkills = resolve(join(homedir(), ".claude", "skills"));
		if (existsSync(userSkills)) {
			skillPaths.push(userSkills);
		}

		const projectSkills = resolve(join(event.cwd, ".claude", "skills"));
		if (projectSkills !== userSkills && existsSync(projectSkills) && ctx.isProjectTrusted()) {
			skillPaths.push(projectSkills);
		}

		return { skillPaths };
	});
}
