/**
 * Discord Webhook 通知（ノートの公開・公開ノートの更新）。
 *
 * - 送信先は環境変数 `DISCORD_WEBHOOK_URL`（Workers では secret、ローカルは .env）。
 *   未設定なら完全な no-op（fetch も例外も投げない）。
 * - 送信はノート保存のレスポンスを遅らせない: Cloudflare では
 *   `platform.context.waitUntil`（または `platform.ctx.waitUntil`）に載せる。
 *   waitUntil が無い環境（ローカル dev）では await せず投げっぱなしにするが、
 *   fetch 自体に3秒のタイムアウトを付けてあるので宙に浮き続けない。
 * - 失敗は console.error のみ。ノート保存を絶対に失敗させない。
 * - SSRF 対策: https のみ・ホストは Discord のWebhookホストに限定。
 *
 * 公開ノートの URL は既存の公開ページ `src/routes/p/[id]/+page.server.ts` と同じ
 * `/p/<note.id>`（slug ではなく note.id を params.id として照合している）。
 */

import { env as privateEnv } from '$env/dynamic/private';
import { markdownToPlainText } from '$lib/utils/ogp';

/** 通知の種類。footer の文言になる。 */
export type NotificationKind = 'published' | 'updated';

/** 通知に必要なノートの最小情報。 */
export interface NotifiableNote {
	id: string;
	title: string;
	content?: string | null;
}

export interface DiscordEmbed {
	title: string;
	url: string;
	description: string;
	color: number;
	footer: { text: string };
}

export interface DiscordPayload {
	embeds: DiscordEmbed[];
}

export interface NotificationTarget {
	origin: string;
	note: NotifiableNote;
	kind: NotificationKind;
}

/** Webhook の送信を許可するホスト（https のみ）。 */
export const ALLOWED_WEBHOOK_HOSTS = new Set([
	'discord.com',
	'discordapp.com',
	'ptb.discord.com',
	'canary.discord.com'
]);

/** description に載せる本文の文字数。 */
export const DESCRIPTION_MAX_LENGTH = 200;

/** Discord の embed title 上限。 */
const TITLE_MAX_LENGTH = 256;

/** 送信のタイムアウト（ミリ秒）。レスポンスを待たせないための上限。 */
const FETCH_TIMEOUT_MS = 3000;

const FOOTER_TEXT: Record<NotificationKind, string> = {
	published: '公開',
	updated: '更新'
};

const EMBED_COLOR: Record<NotificationKind, number> = {
	published: 0x81d5ce,
	updated: 0x304962
};

/**
 * 公開ノートの URL。`/p/[id]` は note.id で引くので slug は使わない。
 */
export function buildPublicNoteUrl(origin: string, noteId: string): string {
	const base = origin.replace(/\/+$/, '');
	return `${base}/p/${noteId}`;
}

/**
 * Webhook URL として送信してよいか（SSRF 対策）。
 * https かつホストが Discord のWebhookホストのみ許可する。
 */
export function isAllowedWebhookUrl(raw: string | null | undefined): boolean {
	if (!raw) return false;
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return false;
	}
	if (url.protocol !== 'https:') return false;
	return ALLOWED_WEBHOOK_HOSTS.has(url.hostname);
}

/** 公開ページが出る条件（`src/routes/p/[id]/+page.server.ts` と同じ）。 */
export interface NoteVisibility {
	isPublic: boolean;
	status: string;
}

/**
 * 公開ページに実際に出る状態か。`is_public` だけでは足りず status='box' が要る
 * （box 以外を公開にしても `/p/<id>` は404になるので通知しない）。
 */
export function isPubliclyVisible(state: NoteVisibility): boolean {
	return state.isPublic && state.status === 'box';
}

/**
 * 保存前後の公開状態から通知種別を決める（純粋関数）。
 * - 保存後に公開ページに出ない（非公開 / box以外）→ null
 * - 保存前は出ていなかった → 'published'
 * - 保存前から出ていた → 'updated'
 */
export function resolveNotificationKind(
	before: NoteVisibility,
	after: NoteVisibility
): NotificationKind | null {
	if (!isPubliclyVisible(after)) return null;
	return isPubliclyVisible(before) ? 'updated' : 'published';
}

/**
 * Discord Webhook の JSON ペイロードを組み立てる（純粋関数・テスト対象）。
 * embeds 1件: title=ノートタイトル / url=公開ノートのURL /
 * description=本文先頭200字のプレーンテキスト / footer=「公開」or「更新」。
 */
export function buildDiscordPayload(
	note: NotifiableNote,
	kind: NotificationKind,
	publicUrl: string
): DiscordPayload {
	const plainTitle = (note.title ?? '').trim();
	const title = (plainTitle || '（無題）').slice(0, TITLE_MAX_LENGTH);
	const description =
		markdownToPlainText(note.content ?? '').slice(0, DESCRIPTION_MAX_LENGTH) || '（本文なし）';

	return {
		embeds: [
			{
				title,
				url: publicUrl,
				description,
				color: EMBED_COLOR[kind],
				footer: { text: FOOTER_TEXT[kind] }
			}
		]
	};
}

/** platform.env 優先、無ければ $env/dynamic/private（ローカル .env）。 */
export function resolveWebhookUrl(platform: App.Platform | undefined): string {
	const platformEnv = platform?.env as unknown as Record<string, string | undefined> | undefined;
	const fromPlatform = platformEnv?.DISCORD_WEBHOOK_URL;
	if (typeof fromPlatform === 'string' && fromPlatform.trim() !== '') {
		return fromPlatform.trim();
	}
	const fromPrivate = privateEnv.DISCORD_WEBHOOK_URL;
	if (typeof fromPrivate === 'string' && fromPrivate.trim() !== '') {
		return fromPrivate.trim();
	}
	return '';
}

/**
 * 実際に送る。失敗しても例外を投げない（ノート保存を壊さない）。
 */
export async function sendNoteNotification(
	webhookUrl: string,
	target: NotificationTarget
): Promise<void> {
	try {
		const publicUrl = buildPublicNoteUrl(target.origin, target.note.id);
		const payload = buildDiscordPayload(target.note, target.kind, publicUrl);
		const response = await fetch(webhookUrl, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(payload),
			signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
		});
		if (!response.ok) {
			console.error('Discord webhook responded with status:', response.status);
		}
	} catch (error) {
		console.error('Failed to send Discord webhook:', error);
	}
}

/**
 * レスポンスを待たせずに通知を送る。
 * waitUntil が使える環境ではそこに載せ、無ければ投げっぱなしにする
 * （fetch には3秒のタイムアウトがある）。URL未設定なら何もしない。
 */
export function scheduleNoteNotification(
	platform: App.Platform | undefined,
	target: NotificationTarget
): void {
	const webhookUrl = resolveWebhookUrl(platform);
	if (!webhookUrl) return;

	if (!isAllowedWebhookUrl(webhookUrl)) {
		console.error('Refusing to send note notification: webhook URL is not an allowed Discord host');
		return;
	}

	const task = sendNoteNotification(webhookUrl, target);

	const ctx = platform as
		| {
				context?: { waitUntil?: (p: Promise<unknown>) => void };
				ctx?: { waitUntil?: (p: Promise<unknown>) => void };
		  }
		| undefined;
	if (ctx?.context?.waitUntil) {
		ctx.context.waitUntil(task);
	} else if (ctx?.ctx?.waitUntil) {
		ctx.ctx.waitUntil(task);
	}
}
