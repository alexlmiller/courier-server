// SPDX-License-Identifier: AGPL-3.0-only
// Model protocol clients using only HTTP after the directory issues an app password.
// Access claims, where enabled, stand in for the authenticated Cloudflare edge.
import { createExecutionContext, env, reset, waitOnExecutionContext } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { parseXml } from "../src/dav/xml";
import { type Action, directory, type Protocol } from "../src/household/model";
import worker from "../src/index";
import { accessHeaders } from "./helpers";

const origin = "https://client.test";
const core = "urn:ietf:params:jmap:core";
const mail = "urn:ietf:params:jmap:mail";
type HeadersMap = Record<string, string>;

async function client(service: Protocol, managed: boolean) {
	const d = directory(env);
	async function apply(action: Action) {
		const member = await d.human("sam@example.org", "subject-sam");
		if (!member) throw Error("Fixture member unavailable");
		const plan = await d.plan(member, action, member.version);
		return d.apply(member.principal, plan.id);
	}
	await apply({ op: "clients", protocols: ["jmap", "caldav", "carddav"] });
	const { password } = await apply({
		op: "password",
		name: "Synthetic client",
		protocols: [service],
	});
	if (!password) throw Error("Fixture password unavailable");
	const peer = managed ? { ...env, CLIENT_ACCESS_AUD: "client-aud" } : env;
	const edge = managed
		? await accessHeaders({ email: "sam@example.org", sub: "subject-sam", aud: ["client-aud"] })
		: {};
	const basic = `Basic ${btoa(`sam@household.test:${password}`)}`;
	const bearer = `Bearer ${password}`;
	async function request(
		method: string,
		path: string,
		body = "",
		headers: HeadersMap = {},
		authorization = basic,
		identity = edge,
	) {
		const url = new URL(path, origin);
		expect(url.origin).toBe(origin);
		const ctx = createExecutionContext();
		const response = await worker.fetch(
			new Request<unknown, IncomingRequestCfProperties<unknown>>(url.href, {
				method,
				redirect: "manual",
				headers: { ...identity, ...(authorization ? { authorization } : {}), ...headers },
				...(body ? { body } : {}),
			}),
			peer,
			ctx,
		);
		await waitOnExecutionContext(ctx);
		return response;
	}
	const discovery = `/.well-known/${service}`;
	const unauth = await request("GET", discovery, "", {}, "");
	expect(unauth.status).toBe(401);
	expect(unauth.headers.get("www-authenticate")).toContain("Basic");
	if (managed) expect((await request("GET", discovery, "", {}, basic, {})).status).toBe(403);
	for (const disabled of ["jmap", "caldav", "carddav"])
		if (disabled !== service) {
			expect((await request("GET", `/.well-known/${disabled}`)).status).toBe(401);
		}
	await apply({ op: "alias", account: "sam", address: "alias@household.test", sendAs: false });
	const as = (address: string) =>
		request("GET", discovery, "", {}, "Basic " + btoa(address + ":" + password));
	expect((await as("alias@household.test")).status).toBeLessThan(400);
	expect((await as("somebody@household.test")).status).toBe(401);
	const session = await d.authenticate(password, true);
	const id = session?.app?.id;
	if (!id) throw Error("No app session");
	return { request, basic, bearer, discovery, revoke: () => apply({ op: "revoke", key: id }) };
}
function capture(value: string, pattern: RegExp) {
	const text = pattern.exec(value)?.[1];
	if (!text) throw Error(`Missing ${String(pattern)} in ${value.slice(0, 600)}`);
	return text;
}

beforeEach(async () => {
	await reset();
});
for (const managed of [false, true])
	describe(
		managed ? "App password and simulated Access identity" : "App password on protocol-only origin",
		() => {
			it("discovers JMAP and follows advertised URLs through import, query references, changes and raw download", async () => {
				const { request, bearer, discovery, revoke } = await client("jmap", managed);
				const discoveryResponse = await request("GET", discovery);
				expect(discoveryResponse.status).toBe(200);
				const session = await discoveryResponse.json<{
					capabilities: Record<string, unknown>;
					accounts: Record<string, { accountCapabilities: Record<string, unknown> }>;
					primaryAccounts: Record<string, string>;
					apiUrl: string;
					uploadUrl: string;
					downloadUrl: string;
				}>();
				expect(session.capabilities[mail]).toBeDefined();
				expect(session.capabilities["urn:ietf:params:jmap:websocket"]).toBeUndefined();
				const accountId = session.primaryAccounts[mail];
				if (!accountId) throw Error("Missing primary mail account");
				for (const name of ["settings", "tracking", "calendar", "apns", "triage"]) {
					const cap = "https://alexmiller.net/jmap/" + name;
					expect(session.capabilities[cap]).toBeUndefined();
					expect(session.primaryAccounts[cap]).toBeUndefined();
					expect(session.accounts[accountId]?.accountCapabilities[cap]).toBeUndefined();
				}
				expect(
					session.accounts[accountId]?.accountCapabilities["https://alexmiller.net/jmap/outbound"],
				).toMatchObject({ senderAccess: true });
				const call = async (...methodCalls: unknown[]) => {
					const result = await request(
						"POST",
						session.apiUrl,
						JSON.stringify({ using: [core, mail], methodCalls }),
						{ "content-type": "application/json" },
						bearer,
					);
					expect(result.status).toBe(200);
					return (
						await result.json<{ methodResponses: [string, Record<string, unknown>, string][] }>()
					).methodResponses;
				};
				const [boxes] = await call([
					"Mailbox/query",
					{ accountId, filter: { role: "inbox" } },
					"inbox",
				]);
				const inbox = (boxes?.[1].ids as string[])?.[0];
				if (!inbox) throw Error("No inbox");
				const mime = [
					"From: Riley <riley@example.test>",
					"To: sam@household.test",
					"Subject: Itinerary",
					"Message-ID: <itinerary@example.test>",
					"Date: Wed, 02 Dec 2026 12:00:00 +0000",
					"Content-Type: text/plain; charset=utf-8",
					"",
					"Morning flight",
					"",
				].join("\r\n");
				const upload = await request(
					"POST",
					session.uploadUrl.replace("{accountId}", accountId),
					mime,
					{ "content-type": "message/rfc822" },
				);
				expect(upload.status).toBe(201);
				const { blobId } = await upload.json<{ blobId: string }>();
				const [insert] = await call([
					"Email/import",
					{ accountId, emails: { one: { blobId, mailboxIds: { [inbox]: true } } } },
					"import",
				]);
				expect(insert?.[0]).toBe("Email/import");
				const id = (insert?.[1].created as { one?: { id: string } })?.one?.id;
				if (!id) throw Error(`Import failed: ${JSON.stringify(insert)}`);
				const [query, get] = await call(
					["Email/query", { accountId, filter: { inMailbox: inbox } }, "q"],
					[
						"Email/get",
						{
							accountId,
							"#ids": { resultOf: "q", name: "Email/query", path: "/ids" },
							properties: ["id", "subject", "blobId", "keywords"],
						},
						"g",
					],
				);
				expect(query?.[1].ids).toEqual([id]);
				expect(get?.[1].list).toMatchObject([{ id, subject: "Itinerary", blobId }]);
				const state = get?.[1].state;
				const [update, delta] = await call(
					[
						"Email/set",
						{ accountId, ifInState: state, update: { [id]: { "keywords/$seen": true } } },
						"s",
					],
					["Email/changes", { accountId, sinceState: state }, "c"],
				);
				expect(update?.[1].updated).toHaveProperty(id);
				expect(delta?.[1].updated).toEqual([id]);
				const path = session.downloadUrl
					.replace("{accountId}", accountId)
					.replace("{blobId}", blobId)
					.replace("{name}", "trip.eml")
					.replace("{type}", encodeURIComponent("message/rfc822"));
				const file = await request("GET", path);
				expect(file.status).toBe(200);
				expect(file.headers.get("content-type")).toBe("message/rfc822");
				expect(new Uint8Array(await file.arrayBuffer())).toEqual(new TextEncoder().encode(mime));
				await revoke();
				expect((await request("GET", discovery)).status).toBe(401);
			}, 15000);

			for (const service of ["caldav", "carddav"] as const)
				it(`${service} discovers its collection, edits with ETags and syncs a deletion`, async () => {
					const { request, discovery, revoke } = await client(service, managed);
					const calendar = service === "caldav";
					const xmlHeaders = { "content-type": "application/xml; charset=utf-8", depth: "0" };
					const namespaces =
						'xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:card="urn:ietf:params:xml:ns:carddav"';
					const properties = (names: string) =>
						`<d:propfind ${namespaces}><d:prop>${names}</d:prop></d:propfind>`;
					async function xml(method: string, path: string, body: string, depth = "0") {
						const response = await request(method, path, body, { ...xmlHeaders, depth });
						expect(response.status).toBe(207);
						const text = await response.text();
						expect(parseXml(text).name).toBe("multistatus");
						return text;
					}
					const identify = properties("<d:current-user-principal/>");
					const redirect = await request("PROPFIND", discovery, identify, xmlHeaders);
					expect(redirect.status).toBe(308);
					const root = redirect.headers.get("location");
					if (!root) throw Error("Missing DAV root");
					for (const initial of ["/", "/dav"]) {
						const response = await request("PROPFIND", initial, identify, xmlHeaders);
						expect(response.status).toBe(308);
						expect(new URL(response.headers.get("location") ?? "").pathname).toBe("/dav/");
						expect((await request("PROPFIND", initial, identify, xmlHeaders, "")).status).toBe(401);
						expect((await request("GET", initial)).status).toBe(404);
					}
					const options = await request("OPTIONS", root);
					expect(options.headers.get("dav")).toContain(
						calendar ? "calendar-access" : "addressbook",
					);
					const principal = capture(
						await xml("PROPFIND", root, identify),
						/<d:current-user-principal><d:href>([^<]+)/,
					);
					const homes = await xml(
						"PROPFIND",
						principal,
						properties("<c:calendar-home-set/><card:addressbook-home-set/>"),
					);
					const deniedHome = calendar ? "card:addressbook-home-set" : "c:calendar-home-set";
					expect(homes).not.toContain("<" + deniedHome + "><d:href>");
					expect(homes).toContain(
						"<d:prop><" + deniedHome + "/></d:prop><d:status>HTTP/1.1 404 Not Found",
					);
					expect(homes).not.toContain("<d:prop></d:prop>");
					const home = capture(
						homes,
						calendar
							? /<c:calendar-home-set><d:href>([^<]+)/
							: /<card:addressbook-home-set><d:href>([^<]+)/,
					);
					expect(home).toContain("/sam/");
					const listing = await xml(
						"PROPFIND",
						home,
						properties("<d:displayname/><d:resourcetype/><d:supported-report-set/>"),
						"1",
					);
					expect(listing).toContain(calendar ? "<c:calendar/>" : "<card:addressbook/>");
					const collection = capture(listing, /<d:href>([^<]+\/default\/)<\/d:href>/);
					const sync = (token: string) =>
						xml(
							"REPORT",
							collection,
							`<d:sync-collection xmlns:d="DAV:"><d:sync-token>${token}</d:sync-token><d:sync-level>1</d:sync-level><d:prop><d:getetag/></d:prop></d:sync-collection>`,
							"1",
						);
					const token = (body: string) => capture(body, /<d:sync-token>([^<]+)<\/d:sync-token>/);
					const start = token(await sync(""));
					const href = collection + (calendar ? "meeting.ics" : "name.vcf");
					const type = calendar ? "text/calendar" : "text/vcard";
					const data = (name: string) =>
						(calendar
							? [
									"BEGIN:VCALENDAR",
									"VERSION:2.0",
									"PRODID:-//Fixture//EN",
									"BEGIN:VEVENT",
									"UID:week-1",
									"DTSTAMP:20261001T120000Z",
									"DTSTART;TZID=America/Denver:20261029T090000",
									"DTEND;TZID=America/Denver:20261029T100000",
									"RRULE:FREQ=WEEKLY;COUNT=3",
									`SUMMARY:${name}`,
									"END:VEVENT",
									"END:VCALENDAR",
									"",
								]
							: [
									"BEGIN:VCARD",
									"VERSION:3.0",
									"UID:person-1",
									`FN:${name}`,
									"N:Example;Renée;;;",
									"EMAIL:renee@example.test",
									"END:VCARD",
									"",
								]
						).join("\r\n");
					const create = await request("PUT", href, data("Renée Example"), {
						"content-type": type,
						"if-none-match": "*",
					});
					expect(create.status).toBe(201);
					const etag = create.headers.get("etag");
					if (!etag) throw Error("No object etag");
					const delta = await sync(start);
					expect(delta).toContain(href);
					const read = await request("GET", href);
					expect(read.headers.get("etag")).toBe(etag);
					const initial = await read.text();
					expect(initial).toContain("Renée Example");
					if (calendar) expect(initial).toContain("RRULE:FREQ=WEEKLY");
					const edit = await request("PUT", href, data("Renée Updated"), {
						"content-type": type,
						"if-match": etag,
					});
					expect(edit.status).toBe(204);
					const updated = edit.headers.get("etag");
					if (!updated) throw Error("No replacement etag");
					expect(updated).not.toBe(etag);
					expect(
						(await request("PUT", href, data("Stale"), { "content-type": type, "if-match": etag }))
							.status,
					).toBe(412);
					const multi = calendar ? "c:calendar-multiget" : "card:addressbook-multiget";
					const projection = calendar ? "<c:calendar-data/>" : "<card:address-data/>";
					const multiRead = await xml(
						"REPORT",
						collection,
						`<${multi} ${namespaces}><d:prop><d:getetag/>${projection}</d:prop><d:href>${href}</d:href></${multi}>`,
						"1",
					);
					expect(multiRead).toContain("Renée Updated");
					const revision = token(await sync(token(delta)));
					expect((await request("DELETE", href, "", { "if-match": updated })).status).toBe(204);
					const gone = await sync(revision);
					expect(gone).toContain(href);
					expect(gone).toContain("404 Not Found");
					await revoke();
					expect((await request("PROPFIND", home, identify, xmlHeaders)).status).toBe(401);
				}, 15000);
		},
	);
