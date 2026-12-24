// SPDX-License-Identifier: AGPL-3.0-only
export interface Address {
	name?: string | null;
	email: string;
}
export interface Identity extends Address {
	id: string;
	name: string;
	textSignature?: string;
	htmlSignature?: string;
}
export interface Attachment {
	blobId: string;
	name?: string | null;
	type: string;
	size: number;
	disposition?: string | null;
	cid?: string | null;
}
export interface Mailbox {
	id: string;
	name: string;
	role: string | null;
	parentId?: string | null;
	totalEmails: number;
	unreadThreads: number;
}
export interface Order {
	id: string;
	merchant?: string;
	orderNumber?: string;
	itemCount?: number;
	total?: string;
	status: string;
	orderUrl?: string;
	eta?: string;
	shipments: {
		carrier: string;
		tracking: string;
		status: string;
		eta?: string;
		trackingUrl?: string;
	}[];
	messages: {
		emailId: string;
		threadId: string;
		subject: string;
		receivedAt: string;
		status: string;
	}[];
	truncated?: boolean;
}
export interface Email {
	id: string;
	threadId: string;
	mailboxIds: Record<string, true>;
	keywords: Record<string, true>;
	subject: string;
	preview: string;
	receivedAt: string;
	hasAttachment: boolean;
	from: Address[] | null;
	to: Address[] | null;
	cc?: Address[] | null;
	bcc?: Address[] | null;
	replyTo?: Address[] | null;
	messageId?: string[] | null;
	inReplyTo?: string[] | null;
	references?: string[] | null;
	attachments?: Attachment[];
	textBody?: { partId: string; type: string }[];
	htmlBody?: { partId: string; type: string }[];
	bodyValues?: Record<string, { value: string; isTruncated: boolean; isEncodingProblem: boolean }>;
	duplicateOf?: string | null;
	calendarEvent?: {
		method: string | null;
		applied: boolean;
		detail: string | null;
	} | null;
	"header:List-Unsubscribe:asText"?: string | null;
	"header:List-Unsubscribe-Post:asText"?: string | null;
	triage?: {
		importance: string;
		category: string;
		reason: string;
		keyFacts: { kind: string; value: string; confidence?: string; linkKind?: string }[];
		cards?: { kind: string; purpose?: string; actions?: string[]; fields?: string[] }[];
		order?: Order | null;
		replyAsk: string | null;
	} | null;
}
export interface Snippet {
	emailId: string;
	subject: string | null;
	preview: string | null;
}
export interface CollabNote {
	id: string;
	author: string;
	body: string;
	mentions: string[];
	at: number;
}
export interface CollaborationThread {
	id: string;
	unseenByAnyone: boolean;
	needsYou: boolean;
	latestMentionId: string | null;
	replyBy: string | null;
	draftBy: string | null;
	hasOlderNotes: boolean;
	notes: CollabNote[];
}
