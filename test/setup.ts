// The first request in each test file starts the Worker cold (about 2 s here, more on a loaded
// machine). Pay it once before any test, so it never counts against a test's 5 s timeout.
import { exports } from "cloudflare:workers";
import { beforeAll } from "vitest";

beforeAll(async () => {
	await exports.default.fetch(new Request("https://mail.test/dav/"));
}, 30_000);
