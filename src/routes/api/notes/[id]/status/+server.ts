import { json, type RequestHandler } from '@sveltejs/kit';

import { db } from '$lib/server/db';
import { notes, timeline } from '$lib/server/db/schema';
import { eq, and } from 'drizzle-orm';
import { getSessionCached } from '$lib/server/auth-session';
import { resolveNotificationKind, scheduleNoteNotification } from '$lib/server/notify-webhook';
export const POST: RequestHandler = async ({ request, params, platform }) => {
	const session = await getSessionCached(request.headers);
	if (!session) {
		return json({ message: 'Unauthorized' }, { status: 401 });
	}

	const noteId = params.id;
	if (!noteId) {
		return json({ message: 'Note ID is required' }, { status: 400 });
	}

	try {
		const body = await request.json();
		const { status } = body as { status: string };

		const validStatuses = ['inbox', 'box', 'archived', 'trash', 'box-archived', 'box-deleted'];
		if (!status || !validStatuses.includes(status)) {
			return json({ message: 'Invalid status provided' }, { status: 400 });
		}

		// 既存のノートの状態を取得
		const existingNote = await db
			.select({
				status: notes.status,
				title: notes.title,
				content: notes.content,
				isPublic: notes.isPublic
			})
			.from(notes)
			.where(and(eq(notes.id, noteId), eq(notes.userId, session.session.userId)))
			.limit(1);

		if (existingNote.length === 0) {
			return json(
				{ message: 'Note not found or you do not have permission to edit it' },
				{ status: 404 }
			);
		}
		const oldStatus = existingNote[0].status;

		// ステータスが実際に変更された場合のみ更新
		if (oldStatus === status) {
			return json({ success: true, message: `Note is already in ${status}` });
		}

		const now = new Date();

		const result = await db
			.update(notes)
			.set({
				status: status,
				updatedAt: now
			})
			.where(and(eq(notes.id, noteId), eq(notes.userId, session.session.userId)));

		if (result.rowsAffected > 0) {
			// タイムラインイベントを記録
			await db.insert(timeline).values({
				userId: session.session.userId,
				noteId: noteId,
				type: 'note_status_changed',
				createdAt: now,
				metadata: JSON.stringify({ from: oldStatus, to: status })
			});

			// 公開ノートが Box に入って公開ページに出るようになった時に通知する
			const notifyKind = resolveNotificationKind(
				{ isPublic: Boolean(existingNote[0].isPublic), status: oldStatus },
				{ isPublic: Boolean(existingNote[0].isPublic), status }
			);
			if (notifyKind) {
				scheduleNoteNotification(platform, {
					origin: new URL(request.url).origin,
					note: {
						id: noteId,
						title: existingNote[0].title,
						content: existingNote[0].content
					},
					kind: notifyKind
				});
			}
		}

		return json({ success: true, message: `Note moved to ${status}` });
	} catch (error) {
		console.error('Error updating note status:', error);
		// 内部エラーの詳細はクライアントに返さない（情報漏洩対策）。詳細はサーバーログのみ。
		return json({ message: 'Internal Server Error' }, { status: 500 });
	}
};
