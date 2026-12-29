import type { D1Database } from '@cloudflare/workers-types';
import { loadSnapshot } from './site-model';
import { ApiError } from '../errors';

/** 替换类操作前自动保留的导出快照份数（维护者定案：3-5 份，取 5）。 */
export const HISTORY_LIMIT = 5;

// 与发布快照分块一致按字节切分，避免中文等多字节字符撑破单行/单参数上限。
const CHUNK_BYTES = 700_000;

export interface HistoryEntry {
  id: number;
  reason: string;
  revision: number;
  createdAt: string;
}

async function deleteHistoryRow(db: D1Database, id: number): Promise<void> {
  // 分开清理，分片表写入失败时仍要删掉主记录，避免留下无分片的孤立历史。
  try {
    await db.prepare('DELETE FROM history_chunks WHERE history_id = ?').bind(id).run();
  } catch {
    // 分片可能本就未写入。
  }
  try {
    await db.prepare('DELETE FROM content_history WHERE id = ?').bind(id).run();
  } catch {
    // 清理失败时 listHistory 会隐藏无分片的主记录。
  }
}

/**
 * 在整体替换（seed 导入、书签导入）前把当前导出快照存入历史表，
 * 只保留最近 HISTORY_LIMIT 份。历史写入与替换本身不在同一事务：
 * 替换失败时多留一份快照无害；历史写入失败则抛错、阻止替换，
 * 保证「没有备份就不覆盖」。
 */
export async function saveHistorySnapshot(
  db: D1Database,
  reason: string
): Promise<HistoryEntry | null> {
  const snapshot = await loadSnapshot(db);
  if (snapshot.pages.length === 0) return null;
  const data = JSON.stringify(snapshot);
  const createdAt = new Date().toISOString();
  const inserted = await db
    .prepare('INSERT INTO content_history (reason, revision, created_at) VALUES (?, ?, ?)')
    .bind(reason, snapshot.revision, createdAt)
    .run();
  const id = Number(inserted.meta.last_row_id);
  const bytes = new TextEncoder().encode(data);
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += CHUNK_BYTES) {
    const end = Math.min(offset + CHUNK_BYTES, bytes.length);
    chunks.push(decoder.decode(bytes.slice(offset, end), { stream: end < bytes.length }));
  }
  try {
    await db.batch([
      ...chunks.map((chunk, part) =>
        db
          .prepare('INSERT INTO history_chunks (history_id, part, data) VALUES (?, ?, ?)')
          .bind(id, part, chunk)
      ),
      // 只保留最近 HISTORY_LIMIT 份：先删分片，再删主记录。
      db
        .prepare(
          `DELETE FROM history_chunks WHERE history_id IN
            (SELECT id FROM content_history ORDER BY id DESC LIMIT -1 OFFSET ?)`
        )
        .bind(HISTORY_LIMIT),
      db
        .prepare(
          `DELETE FROM content_history WHERE id IN
            (SELECT id FROM content_history ORDER BY id DESC LIMIT -1 OFFSET ?)`
        )
        .bind(HISTORY_LIMIT),
    ]);
  } catch (error) {
    await deleteHistoryRow(db, id);
    throw error;
  }
  return { id, reason, revision: snapshot.revision, createdAt };
}

export async function listHistory(db: D1Database): Promise<HistoryEntry[]> {
  const rows = await db
    .prepare(
      `SELECT id, reason, revision, created_at FROM content_history
        WHERE EXISTS (SELECT 1 FROM history_chunks WHERE history_id = content_history.id)
        ORDER BY id DESC LIMIT ?`
    )
    .bind(HISTORY_LIMIT)
    .all<{ id: number; reason: string; revision: number; created_at: string }>();
  return rows.results.map((row) => ({
    id: row.id,
    reason: row.reason,
    revision: row.revision,
    createdAt: row.created_at,
  }));
}

/** 取回某份历史快照的原始 JSON，可经 seed 导入恢复（恢复作为一次新编辑提交）。 */
export async function loadHistorySnapshot(db: D1Database, id: number): Promise<string> {
  const chunks = await db
    .prepare('SELECT data FROM history_chunks WHERE history_id = ? ORDER BY part')
    .bind(id)
    .all<{ data: string }>();
  if (chunks.results.length === 0) throw new ApiError(404, '历史快照不存在或已被清理');
  return chunks.results.map((row) => row.data).join('');
}
