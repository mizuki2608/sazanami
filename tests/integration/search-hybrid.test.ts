import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { ulid } from 'ulid';
import { db } from '$lib/server/db';
import { notes, user } from '$lib/server/db/schema';
import { eq } from 'drizzle-orm';
import type { RequestEvent } from '@sveltejs/kit';

import { load as loadSearch } from '../../src/routes/(app)/home/search/+page.server';

// auth モック（load は getSessionCached 経由で createAuth() をロード時に呼ぶ）
const { mockAuth, mockEmbeddings } = vi.hoisted(() => ({
	mockAuth: { api: { getSession: vi.fn() } },
	mockEmbeddings: { semanticSearch: vi.fn() }
}));

vi.mock('$lib/server/auth', () => ({
	createAuth: vi.fn(() => mockAuth)
}));

// 意味検索は Workers AI が要るので差し替える（順位統合だけを実DBで検証する）
vi.mock('$lib/server/embeddings', async (importOriginal) => {
	const actual = await importOriginal<typeof import('$lib/server/embeddings')>();
	return { ...actual, semanticSearch: mockEmbeddings.semanticSearch };
});

const userId = 'testUserHybridSearch';

const mockSession = {
	user: {
		id: userId,
		email: 'hybrid@example.com',
		name: 'Hybrid User',
		emailVerified: false,
		twoFactorEnabled: false,
		createdAt: new Date(),
		updatedAt: new Date()
	},
	session: {
		id: ulid(),
		userId,
		expiresAt: new Date(Date.now() + 1000 * 60 * 60),
		createdAt: new Date(),
		updatedAt: new Date(),
		token: 'dummy-token'
	}
};

/** 検索ページの load を呼ぶ。withEmbeddings=false は「埋め込みが無い環境」 */
const callLoad = async (query: string, withEmbeddings: boolean) => {
	// 埋め込みの有効判定は OpenRouter キーの有無（platform.env 優先・無ければ process.env）
	if (withEmbeddings) process.env.OPENROUTER_API_KEY = 'test-key';
	else delete process.env.OPENROUTER_API_KEY;
	const url = `http://localhost/home/search?${query}`;
	const request = new Request(url, { method: 'GET' });
	const event = {
		request,
		url: new URL(request.url),
		params: {},
		cookies: { get: vi.fn(), set: vi.fn(), delete: vi.fn(), serialize: vi.fn(), getAll: vi.fn() },
		fetch: vi.fn(),
		getClientAddress: vi.fn(() => '127.0.0.1'),
		locals: { user: mockSession.user, session: mockSession.session, auth: mockAuth.api },
		platform: { env: { DB: {} } },
		route: { id: '/home/search' },
		setHeaders: vi.fn(),
		isDataRequest: false,
		isSubRequest: false
	} as unknown as RequestEvent;

	return (await loadSearch(event as never)) as {
		mode: string;
		notes: Array<{ id: string; title: string; score?: number }>;
		semanticAvailable: boolean;
		pagination: { page: number; total: number; totalPages: number };
	};
};

const QUERY = '検索';

describe('検索ページのハイブリッド検索', () => {
	let titleMatchId: string; // タイトルに "検索" を含む（最も古い）
	let bodyMatchId: string; // 本文にだけ含む（最も新しい）
	let semanticOnlyId: string; // LIKE では拾えず意味検索だけが返す

	beforeAll(async () => {
		await db.insert(user).values({
			id: userId,
			email: 'hybrid@example.com',
			name: 'Hybrid User',
			emailVerified: false,
			createdAt: new Date(),
			updatedAt: new Date()
		});

		const insertNote = async (title: string, content: string, updatedAt: Date) => {
			const id = ulid();
			await db.insert(notes).values({
				id,
				userId,
				title,
				slug: `hybrid-${id}`,
				content,
				status: 'inbox',
				isPublic: false,
				createdAt: updatedAt,
				updatedAt
			});
			return id;
		};

		titleMatchId = await insertNote('検索のメモ', '本文は関係ない話', new Date('2026-01-01'));
		bodyMatchId = await insertNote('その他のメモ', 'ハイブリッド検索の話', new Date('2026-03-01'));
		semanticOnlyId = await insertNote('無関係なメモ', '関係のない内容', new Date('2026-02-01'));

		mockAuth.api.getSession.mockResolvedValue(mockSession);
		mockEmbeddings.semanticSearch.mockResolvedValue([
			{ id: semanticOnlyId, distance: 0.1 },
			{ id: bodyMatchId, distance: 0.2 }
		]);
	});

	afterAll(async () => {
		await db.delete(notes).where(eq(notes.userId, userId));
		await db.delete(user).where(eq(user.id, userId));
	});

	beforeEach(() => {
		mockAuth.api.getSession.mockResolvedValue(mockSession);
		mockEmbeddings.semanticSearch.mockClear();
		mockEmbeddings.semanticSearch.mockResolvedValue([
			{ id: semanticOnlyId, distance: 0.1 },
			{ id: bodyMatchId, distance: 0.2 }
		]);
	});

	it('mode 未指定は hybrid（タイトル一致が先頭・意味検索の結果も残る）', async () => {
		const data = await callLoad(`q=${encodeURIComponent(QUERY)}`, true);

		expect(data.mode).toBe('hybrid');
		expect(data.semanticAvailable).toBe(true);
		expect(mockEmbeddings.semanticSearch).toHaveBeenCalledOnce();

		const ids = data.notes.map((note) => note.id);
		expect(ids[0]).toBe(titleMatchId);
		// LIKE で拾えないノートも意味検索から入る
		expect(ids).toContain(semanticOnlyId);
		expect(ids).toContain(bodyMatchId);
	});

	it('埋め込みが使えない環境でもキーワード順位で動く（意味検索は呼ばない）', async () => {
		const data = await callLoad(`q=${encodeURIComponent(QUERY)}`, false);

		expect(data.semanticAvailable).toBe(false);
		expect(mockEmbeddings.semanticSearch).not.toHaveBeenCalled();

		// スコア順（タイトル一致 > 本文一致）。LIKE で拾えないノートは出ない
		expect(data.notes.map((note) => note.id)).toEqual([titleMatchId, bodyMatchId]);
	});

	it('mode=keyword は従来どおり更新日時の降順', async () => {
		const data = await callLoad(`q=${encodeURIComponent(QUERY)}&mode=keyword`, true);

		expect(data.mode).toBe('keyword');
		expect(mockEmbeddings.semanticSearch).not.toHaveBeenCalled();
		expect(data.notes.map((note) => note.id)).toEqual([bodyMatchId, titleMatchId]);
	});

	it('mode=semantic は意味検索の順位をそのまま使う', async () => {
		const data = await callLoad(`q=${encodeURIComponent(QUERY)}&mode=semantic`, true);

		expect(data.mode).toBe('semantic');
		expect(data.notes.map((note) => note.id)).toEqual([semanticOnlyId, bodyMatchId]);
	});

	it('hybrid はページングせず1ページに固定する', async () => {
		const data = await callLoad(`q=${encodeURIComponent(QUERY)}&page=2`, true);

		expect(data.mode).toBe('hybrid');
		expect(data.pagination.page).toBe(1);
		expect(data.pagination.totalPages).toBe(1);
	});
});
