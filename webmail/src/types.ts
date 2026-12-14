// SPDX-License-Identifier: AGPL-3.0-only
export interface Address {
	name?: string | null;
	email: string;
}
export interface Identity extends Address {
	id: string;
	name: string;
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
	triage?: {
		importance: string;
		category: string;
		reason: string;
		keyFacts: { kind: string; value: string }[];
		replyAsk: string | null;
	} | null;
}
