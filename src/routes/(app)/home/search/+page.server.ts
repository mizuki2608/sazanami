import { redirect } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { db } from '$lib/server/db';
import { notes, noteTags, tags } from '$lib/server/db/schema';
import { noteListSelect, listTotalCount } from '$lib/server/db/note-list';
import { and, eq, desc, sql, like, or, inArray, type SQL } from 'drizzle-orm';
import { getSessionCached } from '$lib/server/auth-session';
import { isEmbeddingConfigured, semanticSearch } from '$lib/server/embeddings';
import { combineHybridResults, keywordScore } from '$lib/server/hybrid-search';
import { getBroadcastMode, publicNoteCondition } from '$lib/server/broadcast-mode';
export const load: PageServerLoad = async ({ request, url, platform, setHeaders }) => {
	const timings: string[] = [];
	const mark = (name: string, startedAt: number) =>
		timings.push(`${name};dur=${(performance.now() - startedAt).toFixed(1)}`);
	/** 計測値を Server-Timing で返す（実機でボトルネックを特定するため） */
	const flushTimings = () => {
		if (timings.length > 0) setHeaders({ 'server-timing': timings.join(', ') });
	};
	const sessionData = await getSessionCached(request.headers);

	if (!sessionData?.session) {
		throw redirect(302, '/login');
	}

	// 配信モード中は公開ノート（公開かつBox）だけを出す
	const tBroadcast = performance.now();
	const broadcastMode = await getBroadcastMode(sessionData.user.id);
	mark('broadcast', tBroadcast);

	const q = (url.searchParams.get('q') || '').trim();
	const requestedMode = url.searchParams.get('mode');
	const mode: 'keyword' | 'semantic' | 'hybrid' =
		requestedMode === 'keyword' || requestedMode === 'semantic' ? requestedMode : 'hybrid';
	const page = Math.max(1, Number.parseInt(url.searchParams.get('page') || '1', 10));
	const limit = 20;
	const offset = (page - 1) * limit;

	// 意味検索（埋め込みが使える環境のみ）。ページングはせず上位N件を返す。
	const embeddingsAvailable = isEmbeddingConfigured(platform?.env);

	// ハイブリッド（既定）: LIKE で候補を広めに拾い、タイトル一致で並べ替えた上で
	// 意味検索の上位と RRF 統合する。件数固定・ページングなし。
	// 埋め込みが使えない環境ではキーワード順位だけのランキングになる。
	if (q && mode === 'hybrid') {
		const keywordConditions: (SQL | undefined)[] = [
			eq(notes.userId, sessionData.user.id),
			or(like(notes.title, `%${q}%`), like(notes.content, `%${q}%`)),
			...(broadcastMode ? [publicNoteCondition()] : [])
		];

		// LIKE 候補の取得とクエリ埋め込みは互いに独立なので同時に走らせる
		const tHybrid = performance.now();
		let likeMs = 0;
		let embedMs = 0;
		const [candidates, semanticHits] = await Promise.all([
			(async () => {
				const started = performance.now();
				try {
					return await db
						.select({ id: notes.id, title: notes.title, content: notes.content })
						.from(notes)
						.where(and(...keywordConditions))
						.limit(60);
				} finally {
					likeMs = performance.now() - started;
				}
			})(),
			(async () => {
				if (!embeddingsAvailable) return [];
				const started = performance.now();
				try {
					return await semanticSearch(platform?.env, sessionData.user.id, q, 30);
				} finally {
					embedMs = performance.now() - started;
				}
			})()
		]);
		timings.push(`like;dur=${likeMs.toFixed(1)}`, `semantic;dur=${embedMs.toFixed(1)}`);

		// タイトル一致を上位に寄せてから20件に絞る（LIKE だけでは全一致が同点）
		const keywordHits = candidates
			.map((row) => ({
				id: row.id,
				score: keywordScore(row.title ?? '', row.content ?? '', q)
			}))
			.sort((a, b) => b.score - a.score)
			.slice(0, 20);

		const fused = combineHybridResults({ keywordHits, semanticHits, k: 60 }).slice(0, 20);

		if (fused.length === 0) {
			flushTimings();
			return {
				q,
				mode,
				semanticAvailable: embeddingsAvailable,
				notes: [],
				pagination: { page: 1, limit: 20, total: 0, totalPages: 1 }
			};
		}

		// 表示に必要な列（タグ含む）は id 群でまとめて1回だけ引く
		const tRows = performance.now();
		const rows = await db
			.select({ ...noteListSelect })
			.from(notes)
			.leftJoin(noteTags, eq(notes.id, noteTags.noteId))
			.leftJoin(tags, eq(noteTags.tagId, tags.id))
			.where(
				and(
					eq(notes.userId, sessionData.user.id),
					inArray(
						notes.id,
						fused.map((hit) => hit.id)
					),
					...(broadcastMode ? [publicNoteCondition()] : [])
				)
			)
			.groupBy(notes.id);

		mark('rows', tRows);
		mark('hybrid', tHybrid);
		const byId = new Map(rows.map((row) => [row.id, row]));
		const ordered = fused.flatMap(({ id, score }) => {
			const row = byId.get(id);
			if (!row) return [];
			return [
				{
					...row,
					title: row.title ?? '',
					content: row.content ?? '',
					tags: row.tags ? row.tags.split(',') : [],
					score: Number(score.toFixed(4))
				}
			];
		});

		flushTimings();
		return {
			q,
			mode,
			semanticAvailable: embeddingsAvailable,
			notes: ordered,
			pagination: { page: 1, limit: 20, total: ordered.length, totalPages: 1 }
		};
	}

	if (q && mode === 'semantic' && embeddingsAvailable) {
		const hits = await semanticSearch(platform?.env, sessionData.user.id, q, 30);
		if (hits.length === 0) {
			return {
				q,
				mode,
				semanticAvailable: true,
				notes: [],
				pagination: { page: 1, limit: 30, total: 0, totalPages: 1 }
			};
		}

		const rows = await db
			.select({ ...noteListSelect })
			.from(notes)
			.leftJoin(noteTags, eq(notes.id, noteTags.noteId))
			.leftJoin(tags, eq(noteTags.tagId, tags.id))
			.where(
				and(
					eq(notes.userId, sessionData.user.id),
					inArray(
						notes.id,
						hits.map((hit) => hit.id)
					),
					...(broadcastMode ? [publicNoteCondition()] : [])
				)
			)
			.groupBy(notes.id);

		const byId = new Map(rows.map((row) => [row.id, row]));
		const ordered = hits.flatMap((hit) => {
			const row = byId.get(hit.id);
			if (!row) return [];
			return [
				{
					...row,
					title: row.title ?? '',
					content: row.content ?? '',
					tags: row.tags ? row.tags.split(',') : [],
					score: Number((1 - hit.distance).toFixed(3))
				}
			];
		});

		return {
			q,
			mode,
			semanticAvailable: true,
			notes: ordered,
			pagination: { page: 1, limit: 30, total: ordered.length, totalPages: 1 }
		};
	}

	const conditions: (SQL | undefined)[] = [eq(notes.userId, sessionData.user.id)];
	if (q) {
		conditions.push(or(like(notes.title, `%${q}%`), like(notes.content, `%${q}%`)));
	}
	if (broadcastMode) {
		conditions.push(publicNoteCondition());
	}

	// 総件数は COUNT(*) OVER () で一覧クエリに同梱する（別クエリの1往復を削減）。
	const notesResult = await db
		.select({ ...noteListSelect, totalCount: listTotalCount })
		.from(notes)
		.leftJoin(noteTags, eq(notes.id, noteTags.noteId))
		.leftJoin(tags, eq(noteTags.tagId, tags.id))
		.where(and(...conditions))
		.groupBy(notes.id)
		.orderBy(desc(notes.updatedAt))
		.limit(limit)
		.offset(offset);

	// 範囲外のページでは行が返らずウィンドウ関数の値も取れないため、その時だけ件数を引く
	// （通常のページ表示は1往復のまま）。
	let total = Number(notesResult[0]?.totalCount ?? 0);
	if (notesResult.length === 0 && offset > 0) {
		const countResult = await db
			.select({ count: sql<number>`COUNT(*)` })
			.from(notes)
			.where(and(...conditions));
		total = Number(countResult[0]?.count ?? 0);
	}

	const totalPages = Math.max(1, Math.ceil(total / limit));

	const notesWithTags = notesResult.map(({ totalCount: _totalCount, ...note }) => ({
		...note,
		title: note.title ?? '',
		content: note.content ?? '',
		tags: note.tags ? note.tags.split(',') : []
	}));

	return {
		q,
		mode,
		semanticAvailable: isEmbeddingConfigured(platform?.env),
		notes: notesWithTags,
		pagination: {
			page,
			limit,
			total,
			totalPages
		}
	};
};
