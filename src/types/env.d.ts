// Secrets are not in wrangler.jsonc, so `wrangler types` can't see them. Merges into the
// generated base interface that both Env and Cloudflare.Env extend.
interface __BaseEnv_Env {
	JMAP_TOKEN: string;
	EMAIL: SendEmail;
	TRIAGE_AI: Fetcher;
	INSTALL_KEY?: string;
	BASE_ENV?: Env;
	HOUSEHOLD?: import("../household/model").Session;
	ALLOWED_ACCOUNT?: string;
	/** Installer --app-id values for self-signed apps. The official callback stays available. */
	COURIER_CALLBACK_SCHEMES?: string;

	/** APNs token auth. Alerts are off until all three are set. */
	APNS_KEY?: string;
	APNS_KEY_ID?: string;
	APNS_TEAM_ID?: string;
	/** Household relay endpoint and token, stored and replaced as one server credential. */
	PUSH_RELAY?: string;
	PUSH_RELAY_URL?: string;
	PUSH_RELAY_TOKEN?: string;
	/** Publisher only. Comma-separated SHA-256 digests of individual installation tokens. */
	PUSH_RELAY_KEYS?: string;
	/** Fine-grained token with Issues read/write on FEEDBACK_REPO. */
	FEEDBACK_GITHUB_TOKEN?: string;
	/** Operator alerts from the watchdog. Logged only when unset. */
	ALERT_WEBHOOK_URL?: string;
	ALERT_WEBHOOK_TOKEN?: string;
	/** Open tracking (docs/extensions/tracking.md). The capability is off until it is set. */
	TRACKING_HMAC_KEY?: string;
	/** Seals subscribed feed URLs. Feeds are off until it is set. */
	FEED_URL_KEY?: string;
	/** Signs backups; restore and replay refuse unsigned data once set (docs/run.md). */
	BACKUP_HMAC_KEY?: string;
	/** Workers AI binding for marketing digest summaries and contextual split classification (ZDR). */
	AI?: Ai;
	/** Optional override for the Workers AI model used by contextual split classification. */
	TRIAGE_AI_MODEL?: string;
	/** Narrow Cloudflare API token (Access: Service Tokens + Policies Write) for /enroll & revocation. */
	CF_ACCESS_PROVISION_TOKEN?: string;
	/** Optional Cloudflare Access audience for read-only GET /monitoring/health probes. */
	ACCESS_MONITOR_AUD?: string;
	/** JSON `{ clientId, clientSecret, refreshToken }` for Google Calendar import & two-way sync. */
	GOOGLE_CALENDAR_OAUTH?: string;
	/**
	 * JSON `{ clientId, clientSecret }` of the Google OAuth client that the admin page connects
	 * accounts with (docs/google.md). Falls back to the client in GOOGLE_CALENDAR_OAUTH.
	 */
	GOOGLE_OAUTH_CLIENT?: string;
	/** Seals the refresh tokens of connected Google accounts. Connecting is off until it is set. */
	GOOGLE_TOKEN_KEY?: string;
	/** Seals passwords of admin-managed SMTP servers. Adding servers in admin is off until set. */
	MAIL_SMTP_KEY?: string;
}
