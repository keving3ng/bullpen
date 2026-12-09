#!/usr/bin/env node
// BULLPEN-108: runs knip (knip.json) and, when it finds dead code, says what to do about it.
// KNIP_DISABLE_RAW_TRANSFER: knip's parser otherwise reserves 6 GiB of virtual memory up front, which a
// memory-limited container (the Docker build, a coordinator under the resource guard) refuses.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const KNIP_FOUND_ISSUES = 1;
const root = fileURLToPath(new URL("..", import.meta.url));
const knipBin = join(root, "node_modules", "knip", "bin", "knip.js");
const result = spawnSync(process.execPath, [knipBin, "--no-progress"], {
	stdio: "inherit",
	env: { ...process.env, KNIP_DISABLE_RAW_TRANSFER: "1" },
});

if (result.status === KNIP_FOUND_ISSUES) {
	console.error(
		"knip: delete the dead code and its tests (AGENTS.md: delete tests with the code they test).",
	);
}
process.exit(result.status ?? 1);
