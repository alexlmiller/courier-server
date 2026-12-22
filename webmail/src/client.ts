// SPDX-License-Identifier: AGPL-3.0-only
export interface Client {
	accountId: string;
	readOnly?: boolean;
	senderAccess?: boolean;
	sharedDraftKey?: boolean;
	draftEdits?: boolean;
	has: (suffix: string) => boolean;
	call: <T>(name: string, args?: Record<string, unknown>) => Promise<T>;
	upload: (file: File) => Promise<{ blobId: string; size: number; type: string }>;
	download: (blobId: string, name: string) => Promise<void>;
	blobUrl?: (blobId: string, type?: string) => Promise<string>;
	watch?: (onChange: (changed: Record<string, Record<string, string>>) => void) => () => void;
}
