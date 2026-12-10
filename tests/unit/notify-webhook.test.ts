import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
	buildDiscordPayload,
	buildPublicNoteUrl,
	isAllowedWebhookUrl,
	resolveNotificationKind,
	scheduleNoteNotification,
	type NotificationTarget
} from '$lib/server/notify-webhook';

const WEBHOOK_URL = 'https://discord.com/api/webhooks/1234567890/abcdef';

const target: NotificationTarget = {
	origin: 'https://sazanami.test',
	note: { id: '01JNOTE0000000000000000AB', title: 'テストノート', content: '# 見出し\n本文' },
	kind: 'published'
};

describe('buildDiscordPayload（純粋関数）', () => {
	it('embeds 1件にタイトル・公開URL・ footer=公開 を入れる', () => {
		const payload = buildDiscordPayload(
			{ id: 'n1', title: 'テストノート', content: '本文です' },
			'published',
			'https://sazanami.test/p/n1'
		);

		expect(payload.embeds).toHaveLength(1);
		expect(payload.embeds[0].title).toBe('テストノート');
		expect(payload.embeds[0].url).toBe('https://sazanami.test/p/n1');
		expect(payload.embeds[0].description).toBe('本文です');
		expect(payload.embeds[0].footer.text).toBe('公開');
	});

	it('更新は footer=更新 になる', () => {
		const payload = buildDiscordPayload(
			{ id: 'n1', title: 't', content: 'x' },
			'updated',
			'https://sazanami.test/p/n1'
		);
		expect(payload.embeds[0].footer.text).toBe('更新');
	});

	it('description はMarkdownを落とした本文の先頭200字', () => {
		const content = '# 見出し\n\n**強調**と[リンク](https://example.com)、' + 'あ'.repeat(300);
		const payload = buildDiscordPayload(
			{ id: 'n1', title: 't', content },
			'published',
			'https://sazanami.test/p/n1'
		);

		const description = payload.embeds[0].description;
		expect(description).not.toContain('#');
		expect(description).not.toContain('](');
		expect(description.startsWith('見出し')).toBe(true);
		expect(description.length).toBe(200);
	});

	it('本文が空なら（本文なし）', () => {
		const payload = buildDiscordPayload(
			{ id: 'n1', title: 't', content: null },
			'published',
			'https://sazanami.test/p/n1'
		);
		expect(payload.embeds[0].description).toBe('（本文なし）');
	});
});

describe('buildPublicNoteUrl', () => {
	it('既存の公開ページと同じ /p/<note.id> 形式', () => {
		expect(buildPublicNoteUrl('https://sazanami.test', 'abc')).toBe('https://sazanami.test/p/abc');
		expect(buildPublicNoteUrl('https://sazanami.test/', 'abc')).toBe('https://sazanami.test/p/abc');
	});
});

describe('isAllowedWebhookUrl（SSRF対策）', () => {
	it('DiscordのWebhookホストは許可する', () => {
		for (const host of ['discord.com', 'discordapp.com', 'ptb.discord.com', 'canary.discord.com']) {
			expect(isAllowedWebhookUrl(`https://${host}/api/webhooks/1/x`)).toBe(true);
		}
	});

	it('http・別ホスト・部分一致の偽ホストは拒否する', () => {
		expect(isAllowedWebhookUrl('http://discord.com/api/webhooks/1/x')).toBe(false);
		expect(isAllowedWebhookUrl('https://evil.example.com/api/webhooks/1/x')).toBe(false);
		expect(isAllowedWebhookUrl('https://discord.com.evil.example/api/webhooks/1/x')).toBe(false);
		expect(isAllowedWebhookUrl('https://127.0.0.1/api/webhooks/1/x')).toBe(false);
		expect(isAllowedWebhookUrl('not a url')).toBe(false);
		expect(isAllowedWebhookUrl('')).toBe(false);
	});
});

describe('resolveNotificationKind（発火条件）', () => {
	const vis = (isPublic: boolean, status = 'box') => ({ isPublic, status });

	it('非公開→公開は published・公開のままは updated・非公開化は送らない', () => {
		expect(resolveNotificationKind(vis(false), vis(true))).toBe('published');
		expect(resolveNotificationKind(vis(true), vis(true))).toBe('updated');
		expect(resolveNotificationKind(vis(true), vis(false))).toBeNull();
		expect(resolveNotificationKind(vis(false), vis(false))).toBeNull();
	});

	it('公開ページに出ない status（box以外）では送らない', () => {
		expect(resolveNotificationKind(vis(false, 'inbox'), vis(true, 'inbox'))).toBeNull();
		expect(resolveNotificationKind(vis(true, 'archived'), vis(true, 'archived'))).toBeNull();
		// box に入った時点で「公開」として1回だけ送る
		expect(resolveNotificationKind(vis(true, 'inbox'), vis(true, 'box'))).toBe('published');
	});
});

describe('scheduleNoteNotification', () => {
	let fetchMock: ReturnType<typeof vi.fn>;
	let errorSpy: ReturnType<typeof vi.spyOn>;

	beforeEach(() => {
		delete process.env.DISCORD_WEBHOOK_URL;
		fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
		vi.stubGlobal('fetch', fetchMock);
		errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		errorSpy.mockRestore();
		delete process.env.DISCORD_WEBHOOK_URL;
	});

	it('URL未設定ならfetchしない（例外も投げない）', () => {
		scheduleNoteNotification({ env: {} } as unknown as App.Platform, target);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('許可していないホストなら送らない', () => {
		scheduleNoteNotification(
			{ env: { DISCORD_WEBHOOK_URL: 'https://evil.example.com/hook' } } as unknown as App.Platform,
			target
		);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('waitUntil に載せて POST する', async () => {
		const tasks: Promise<unknown>[] = [];
		const platform = {
			env: { DISCORD_WEBHOOK_URL: WEBHOOK_URL },
			context: { waitUntil: (p: Promise<unknown>) => tasks.push(p) }
		} as unknown as App.Platform;

		scheduleNoteNotification(platform, target);
		expect(tasks).toHaveLength(1);
		await Promise.all(tasks);

		expect(fetchMock).toHaveBeenCalledTimes(1);
		const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
		expect(url).toBe(WEBHOOK_URL);
		expect(init.method).toBe('POST');
		const payload = JSON.parse(String(init.body));
		expect(payload.embeds[0].footer.text).toBe('公開');
		expect(payload.embeds[0].url).toBe('https://sazanami.test/p/01JNOTE0000000000000000AB');
	});

	it('fetch が失敗しても例外を投げない（ノート保存を壊さない）', async () => {
		fetchMock.mockRejectedValueOnce(new Error('network down'));
		const tasks: Promise<unknown>[] = [];
		const platform = {
			env: { DISCORD_WEBHOOK_URL: WEBHOOK_URL },
			context: { waitUntil: (p: Promise<unknown>) => tasks.push(p) }
		} as unknown as App.Platform;

		scheduleNoteNotification(platform, target);
		await expect(Promise.all(tasks)).resolves.toBeDefined();
		expect(errorSpy).toHaveBeenCalled();
	});
});
