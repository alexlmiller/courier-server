import { execFileSync } from "node:child_process";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

execFileSync(process.execPath, ["scripts/build-webmail.mjs"], { stdio: "inherit" });

// Tests run inside workerd via Miniflare, with the bindings from wrangler.jsonc.
const family = process.env.COURIER_HOUSEHOLD_TEST === "1";
export default defineConfig({
	test: {
		include: family ? ["test/household*.test.ts"] : ["test/**/*.test.ts"],
		exclude: family ? [] : ["test/household*.test.ts"],
		setupFiles: ["./test/setup.ts"],
	},
	plugins: [
		cloudflareTest({
			remoteBindings: false,
			wrangler: { configPath: "./wrangler.jsonc" },
			miniflare: {
				email: { send_email: [{ name: "EMAIL" }] },
				bindings: {
					OPERATING_MODE: "test",
					PRIMARY_DOMAIN: "household.test",
					ACCOUNT_ID: "alex",
					ALLOWED_SENDERS: "alex@household.test,alex@second.test",
					JMAP_TOKEN: "test-token",
					SEND_ENABLED: "true",
					SEMANTIC_AI_ENABLED: "false",
					PUBLIC_ORIGIN: "https://mail.test",
					TRACKING_HMAC_KEY: "test-tracking-key",
					FEED_URL_KEY: "test-feed-key",
					MAIL_SMTP_KEY: "test-smtp-key",
					ACCESS_TEAM_DOMAIN: "test.cloudflareaccess.com",
					ACCESS_AUD: "test-aud",
					ACCESS_ROOT_AUD: "",
					ACCESS_MCP_AUD: "",
					CF_ACCESS_DEVICE_POLICY_ID: "",
					CF_ACCESS_AGENT_POLICY_ID: "",
					CF_ACCESS_MCP_APP_ID: "",
					...(family
						? {
								OPERATING_MODE: "household",
								INSTANCE_ID: "fixture",
								ACCOUNT_ID: "sam",
								ALLOWED_SENDERS: "sam@household.test",
								INSTALL_OWNER: "sam@example.org",
								INSTALL_KEY: "YWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWE=",
								BACKUP_HMAC_KEY: "fixture-signing-key",
								ACCESS_ROOT_AUD: "root",
								CLIENT_ORIGIN: "https://client.test",
							}
						: {}),
				},
			},
		}),
	],
});
