use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{Connection, OptionalExtension, Row, params, params_from_iter, types::Value};
use serde::{Deserialize, Serialize};

use crate::config::Config;
use crate::types::{
    CoreError, ExplainMode, ExplainPayload, HunkLedger, ReviewNote, ReviewNoteDraft, ReviewPlan,
};

const SQL_PARAM_CHUNK: usize = 500;
const UPSERT_HUNK_REVIEW_SQL: &str =
    "INSERT INTO hunk_reviews (session_id, content_hash, repo_id, file_path, reviewed, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6)
     ON CONFLICT(session_id, content_hash) DO UPDATE SET
         repo_id = excluded.repo_id,
         file_path = excluded.file_path,
         reviewed = excluded.reviewed,
         updated_at = excluded.updated_at";

static NOTE_COUNTER: AtomicU64 = AtomicU64::new(1);

/// Review notes loaded for an active ledger, partitioned into live-attached and changed-since-last-run notes.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct LoadedNotes {
    pub attached: Vec<ReviewNote>,
    pub changed_notes: Vec<ReviewNote>,
}

/// One saved repository group.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GroupRow {
    pub id: String,
    pub name: String,
    pub repos_json: String,
    pub last_options_json: Option<String>,
}

/// One linked verification parent or child review.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerificationLinkRow {
    pub id: String,
    pub title: Option<String>,
    pub selection_json: String,
}

/// One review that can be resumed: it has a saved selection.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecentReviewRow {
    pub id: String,
    pub title: Option<String>,
    pub selection_json: String,
    pub last_opened_at: Option<i64>,
    pub progress_reviewed: Option<i64>,
    pub progress_total: Option<i64>,
    pub open_notes: Option<i64>,
}

/// Thread-safe SQLite persistence store for review sessions, global hunk review flags,
/// stream-scoped review notes, and AI analysis/explain caches.
pub struct StateStore {
    conn: Mutex<Connection>,
}

impl StateStore {
    /// Opens (or initializes) a SQLite database at `db_path` with WAL mode and foreign keys enabled.
    pub fn open(db_path: &Path) -> Result<Self, CoreError> {
        let is_memory = db_path == Path::new(":memory:");
        if !is_memory
            && let Some(parent) = db_path.parent()
            && !parent.as_os_str().is_empty()
        {
            let parent_existed = parent.exists();
            fs::create_dir_all(parent)?;
            #[cfg(unix)]
            if !parent_existed || parent.file_name().is_some_and(|n| n == "hunkweave") {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
            }
        }

        let conn = Connection::open(db_path).map_err(storage_err)?;
        init_connection(&conn)?;

        #[cfg(unix)]
        if !is_memory {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(db_path, fs::Permissions::from_mode(0o600));
            for suffix in ["-wal", "-shm"] {
                let mut sidecar = db_path.as_os_str().to_os_string();
                sidecar.push(suffix);
                let sidecar_path = Path::new(&sidecar);
                if sidecar_path.exists() {
                    let _ = fs::set_permissions(sidecar_path, fs::Permissions::from_mode(0o600));
                }
            }
        }

        let store = Self {
            conn: Mutex::new(conn),
        };
        let _ = store.prune_caches();
        Ok(store)
    }

    /// Opens the default SQLite store at `$XDG_DATA_HOME/hunkweave/state.db` (or `~/.local/share/hunkweave/state.db`).
    pub fn open_default() -> Result<Self, CoreError> {
        let data_dir = Config::default_data_dir().ok_or_else(|| {
            CoreError::Storage(
                "cannot determine default data directory (none of XDG_DATA_HOME, LOCALAPPDATA, HOME, or USERPROFILE is set)"
                    .to_string(),
            )
        })?;
        Self::open(&data_dir.join("state.db"))
    }

    /// Inserts or updates a row in `review_sessions`.
    pub fn upsert_session(
        &self,
        session_id: &str,
        session_key: &str,
        targets_json: &str,
        spec_hashes_json: &str,
    ) -> Result<(), CoreError> {
        let conn = self.lock_conn()?;
        let now = now_unix_secs();
        conn.execute(
            "INSERT INTO review_sessions (id, session_key, targets_json, spec_hashes_json, last_opened_at)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(id) DO UPDATE SET
                 session_key = excluded.session_key,
                 targets_json = excluded.targets_json,
                 spec_hashes_json = excluded.spec_hashes_json,
                 last_opened_at = excluded.last_opened_at",
            params![session_id, session_key, targets_json, spec_hashes_json, now],
        )
        .map_err(storage_err)?;
        Ok(())
    }

    /// Saves everything needed to rebuild a review from its id.
    pub fn save_review_selection(
        &self,
        id: &str,
        title: &str,
        selection_json: &str,
    ) -> Result<(), CoreError> {
        let verification_parent_id = extract_verification_parent_id(selection_json);
        let conn = self.lock_conn()?;
        let now = now_unix_secs();
        conn.execute(
            "INSERT INTO review_sessions (id, session_key, selection_json, title, verification_parent_id, last_opened_at)
             VALUES (?1, ?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(id) DO UPDATE SET
                 selection_json = excluded.selection_json,
                 title = excluded.title,
                 verification_parent_id = excluded.verification_parent_id,
                 last_opened_at = excluded.last_opened_at",
            params![id, selection_json, title, verification_parent_id, now],
        )
        .map_err(storage_err)?;
        Ok(())
    }

    /// Returns the saved selection JSON, or `None` for an unknown or pre-selection row.
    pub fn load_review_selection(&self, id: &str) -> Result<Option<String>, CoreError> {
        let conn = self.lock_conn()?;
        conn.query_row(
            "SELECT selection_json FROM review_sessions WHERE id = ?1",
            params![id],
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()
        .map(Option::flatten)
        .map_err(storage_err)
    }

    pub fn load_review_title(&self, id: &str) -> Result<Option<String>, CoreError> {
        let conn = self.lock_conn()?;
        conn.query_row(
            "SELECT title FROM review_sessions WHERE id = ?1",
            params![id],
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()
        .map(Option::flatten)
        .map_err(storage_err)
    }

    /// Reads one note without modifying it.
    pub fn get_note(&self, note_id: &str) -> Result<Option<ReviewNote>, CoreError> {
        let conn = self.lock_conn()?;
        conn.query_row(
            "SELECT id, session_id, repo_stream_key, content_hash, chapter_id, hunk_id,
                    repo_id, file_path, line_start, line_end, body, severity, resolved, created_at,
                    origin_note_id
             FROM review_notes WHERE id = ?1",
            params![note_id],
            row_to_review_note,
        )
        .optional()
        .map_err(storage_err)
    }

    /// Remembers a repository path; adding it again keeps its first position.
    pub fn remember_repo(&self, path: &str) -> Result<(), CoreError> {
        let conn = self.lock_conn()?;
        conn.execute(
            "INSERT OR IGNORE INTO remembered_repos (path, added_at) VALUES (?1, ?2)",
            params![path, now_unix_secs()],
        )
        .map_err(storage_err)?;
        Ok(())
    }

    /// Forgets a repository and drops it from every group.
    pub fn forget_repo(&self, path: &str) -> Result<bool, CoreError> {
        let mut conn = self.lock_conn()?;
        let tx = conn.transaction().map_err(storage_err)?;
        let removed = tx
            .execute(
                "DELETE FROM remembered_repos WHERE path = ?1",
                params![path],
            )
            .map_err(storage_err)?;
        let groups: Vec<(String, String)> = {
            let mut stmt = tx
                .prepare("SELECT id, repos_json FROM repo_groups")
                .map_err(storage_err)?;
            stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
                .map_err(storage_err)?
                .collect::<Result<_, _>>()
                .map_err(storage_err)?
        };
        for (id, repos_json) in groups {
            let mut paths: Vec<String> = serde_json::from_str(&repos_json).unwrap_or_default();
            let before = paths.len();
            paths.retain(|p| p != path);
            if paths.len() != before {
                tx.execute(
                    "UPDATE repo_groups SET repos_json = ?1, updated_at = ?2 WHERE id = ?3",
                    params![serde_json::to_string(&paths)?, now_unix_secs(), id],
                )
                .map_err(storage_err)?;
            }
        }
        tx.commit().map_err(storage_err)?;
        Ok(removed > 0)
    }

    pub fn list_remembered_repos(&self) -> Result<Vec<String>, CoreError> {
        let conn = self.lock_conn()?;
        let mut stmt = conn
            // rowid, not added_at: whole seconds tie for repos added together.
            .prepare("SELECT path FROM remembered_repos ORDER BY rowid ASC")
            .map_err(storage_err)?;
        stmt.query_map([], |row| row.get(0))
            .map_err(storage_err)?
            .collect::<Result<_, _>>()
            .map_err(storage_err)
    }

    pub fn create_group(&self, id: &str, name: &str, repos_json: &str) -> Result<(), CoreError> {
        let conn = self.lock_conn()?;
        conn.execute(
            "INSERT INTO repo_groups (id, name, repos_json, updated_at) VALUES (?1, ?2, ?3, ?4)",
            params![id, name, repos_json, now_unix_secs()],
        )
        .map_err(storage_err)?;
        Ok(())
    }

    pub fn update_group(&self, id: &str, name: &str, repos_json: &str) -> Result<bool, CoreError> {
        let conn = self.lock_conn()?;
        let changed = conn
            .execute(
                "UPDATE repo_groups SET name = ?1, repos_json = ?2, updated_at = ?3 WHERE id = ?4",
                params![name, repos_json, now_unix_secs(), id],
            )
            .map_err(storage_err)?;
        Ok(changed > 0)
    }

    pub fn set_group_last_options(&self, id: &str, options_json: &str) -> Result<(), CoreError> {
        let conn = self.lock_conn()?;
        conn.execute(
            "UPDATE repo_groups SET last_options_json = ?1 WHERE id = ?2",
            params![options_json, id],
        )
        .map_err(storage_err)?;
        Ok(())
    }

    pub fn delete_group(&self, id: &str) -> Result<bool, CoreError> {
        let conn = self.lock_conn()?;
        let removed = conn
            .execute("DELETE FROM repo_groups WHERE id = ?1", params![id])
            .map_err(storage_err)?;
        Ok(removed > 0)
    }

    pub fn list_groups(&self) -> Result<Vec<GroupRow>, CoreError> {
        let conn = self.lock_conn()?;
        let mut stmt = conn
            .prepare(
                "SELECT id, name, repos_json, last_options_json FROM repo_groups
                 ORDER BY name COLLATE NOCASE ASC, id ASC",
            )
            .map_err(storage_err)?;
        stmt.query_map([], |row| {
            Ok(GroupRow {
                id: row.get(0)?,
                name: row.get(1)?,
                repos_json: row.get(2)?,
                last_options_json: row.get(3)?,
            })
        })
        .map_err(storage_err)?
        .collect::<Result<_, _>>()
        .map_err(storage_err)
    }

    pub fn get_setting(&self, key: &str) -> Result<Option<String>, CoreError> {
        let conn = self.lock_conn()?;
        conn.query_row(
            "SELECT value FROM app_settings WHERE key = ?1",
            params![key],
            |row| row.get(0),
        )
        .optional()
        .map_err(storage_err)
    }

    pub fn set_setting(&self, key: &str, value: &str) -> Result<(), CoreError> {
        let conn = self.lock_conn()?;
        conn.execute(
            "INSERT INTO app_settings (key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![key, value],
        )
        .map_err(storage_err)?;
        Ok(())
    }

    /// Snapshot shown by Recent reviews; refreshed whenever the review is used.
    pub fn save_review_progress(
        &self,
        id: &str,
        reviewed: i64,
        total: i64,
        open_notes: i64,
    ) -> Result<(), CoreError> {
        let conn = self.lock_conn()?;
        conn.execute(
            "UPDATE review_sessions SET progress_reviewed = ?1, progress_total = ?2, open_notes = ?3
             WHERE id = ?4",
            params![reviewed, total, open_notes, id],
        )
        .map_err(storage_err)?;
        Ok(())
    }

    pub fn list_recent_reviews(&self, limit: usize) -> Result<Vec<RecentReviewRow>, CoreError> {
        let conn = self.lock_conn()?;
        let mut stmt = conn
            .prepare(
                "SELECT id, title, selection_json, last_opened_at, progress_reviewed,
                        progress_total, open_notes
                 FROM review_sessions
                 WHERE selection_json IS NOT NULL
                 ORDER BY last_opened_at DESC, id ASC LIMIT ?1",
            )
            .map_err(storage_err)?;
        stmt.query_map(params![limit.min(i64::MAX as usize) as i64], row_to_recent_review)
            .map_err(storage_err)?
            .collect::<Result<_, _>>()
            .map_err(storage_err)
    }

    /// Searches saved reviews by title, id, or structured selection metadata (repos, PRs, specs, context names, strategy).
    pub fn search_recent_reviews(
        &self,
        query: &str,
        limit: usize,
    ) -> Result<Vec<RecentReviewRow>, CoreError> {
        let needle = query.trim().to_lowercase();
        if needle.is_empty() || limit == 0 {
            return self.list_recent_reviews(limit);
        }
        let like_pattern = format!("%{}%", escape_like_pattern(&needle));
        let conn = self.lock_conn()?;
        let mut stmt = conn
            .prepare(
                "SELECT id, title, selection_json, last_opened_at, progress_reviewed,
                        progress_total, open_notes
                 FROM review_sessions
                 WHERE selection_json IS NOT NULL
                   AND (LOWER(COALESCE(title, '')) LIKE ?1 ESCAPE '\\'
                        OR LOWER(id) LIKE ?1 ESCAPE '\\'
                        OR LOWER(selection_json) LIKE ?1 ESCAPE '\\')
                 ORDER BY last_opened_at DESC, id ASC",
            )
            .map_err(storage_err)?;
        let rows = stmt
            .query_map(params![like_pattern], row_to_recent_review)
            .map_err(storage_err)?;
        let mut matches = Vec::new();
        for row in rows {
            let row = row.map_err(storage_err)?;
            if recent_review_matches(&row, &needle) {
                matches.push(row);
                if matches.len() >= limit {
                    break;
                }
            }
        }
        Ok(matches)
    }

    /// Loads the optional verification parent and chronologically ordered verification children
    /// for `review_id` using the indexed `verification_parent_id` column.
    pub fn load_verification_links(
        &self,
        review_id: &str,
        parent_id: Option<&str>,
    ) -> Result<(Option<VerificationLinkRow>, Vec<VerificationLinkRow>), CoreError> {
        let conn = self.lock_conn()?;
        let parent = match parent_id {
            Some(pid) => conn
                .query_row(
                    "SELECT id, title, selection_json
                     FROM review_sessions
                     WHERE id = ?1 AND selection_json IS NOT NULL",
                    params![pid],
                    |row| {
                        Ok(VerificationLinkRow {
                            id: row.get(0)?,
                            title: row.get(1)?,
                            selection_json: row.get(2)?,
                        })
                    },
                )
                .optional()
                .map_err(storage_err)?,
            None => None,
        };
        let mut stmt = conn
            .prepare(
                "SELECT id, title, selection_json
                 FROM review_sessions
                 WHERE verification_parent_id = ?1 AND selection_json IS NOT NULL
                 ORDER BY last_opened_at ASC, id ASC",
            )
            .map_err(storage_err)?;
        let children = stmt
            .query_map(params![review_id], |row| {
                Ok(VerificationLinkRow {
                    id: row.get(0)?,
                    title: row.get(1)?,
                    selection_json: row.get(2)?,
                })
            })
            .map_err(storage_err)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(storage_err)?;
        Ok((parent, children))
    }

    pub fn rename_recent_review(&self, id: &str, title: &str) -> Result<bool, CoreError> {
        let conn = self.lock_conn()?;
        let changed = conn
            .execute(
                "UPDATE review_sessions SET title = ?1
                 WHERE id = ?2 AND selection_json IS NOT NULL",
                params![title, id],
            )
            .map_err(storage_err)?;
        Ok(changed > 0)
    }

    pub fn delete_recent_review(&self, id: &str) -> Result<bool, CoreError> {
        let mut conn = self.lock_conn()?;
        let tx = conn.transaction().map_err(storage_err)?;
        let deleted = tx
            .execute(
                "DELETE FROM review_sessions WHERE id = ?1 AND selection_json IS NOT NULL",
                params![id],
            )
            .map_err(storage_err)?;
        if deleted > 0 {
            tx.execute(
                "DELETE FROM hunk_reviews WHERE session_id = ?1",
                params![id],
            )
            .map_err(storage_err)?;
        }
        tx.commit().map_err(storage_err)?;
        Ok(deleted > 0)
    }

    /// Persists the reviewed flag for a single hunk scoped to `session_id`.
    pub fn set_hunk_reviewed_for_session(
        &self,
        session_id: &str,
        content_hash: &str,
        repo_id: &str,
        file_path: &str,
        reviewed: bool,
    ) -> Result<(), CoreError> {
        let conn = self.lock_conn()?;
        let now = now_unix_secs();
        let reviewed_int: i64 = i64::from(reviewed);
        conn.execute(
            UPSERT_HUNK_REVIEW_SQL,
            params![session_id, content_hash, repo_id, file_path, reviewed_int, now],
        )
        .map_err(storage_err)?;
        Ok(())
    }

    /// Persists the reviewed flag for a single hunk in the legacy unscoped (`""`) namespace.
    pub fn set_hunk_reviewed(
        &self,
        content_hash: &str,
        repo_id: &str,
        file_path: &str,
        reviewed: bool,
    ) -> Result<(), CoreError> {
        self.set_hunk_reviewed_for_session("", content_hash, repo_id, file_path, reviewed)
    }

    /// Atomically updates reviewed status for `(content_hash, repo_id, file_path)` tuples scoped to `session_id`.
    pub fn bulk_set_reviewed_for_session(
        &self,
        session_id: &str,
        items: &[(&str, &str, &str)],
        reviewed: bool,
    ) -> Result<(), CoreError> {
        if items.is_empty() {
            return Ok(());
        }

        let mut conn = self.lock_conn()?;
        let tx = conn.transaction().map_err(storage_err)?;
        let now = now_unix_secs();
        let reviewed_int: i64 = i64::from(reviewed);

        {
            let mut stmt = tx.prepare(UPSERT_HUNK_REVIEW_SQL).map_err(storage_err)?;

            for (content_hash, repo_id, file_path) in items {
                stmt.execute(params![
                    session_id,
                    content_hash,
                    repo_id,
                    file_path,
                    reviewed_int,
                    now
                ])
                .map_err(storage_err)?;
            }
        }

        tx.commit().map_err(storage_err)?;
        Ok(())
    }

    /// Atomically updates reviewed status in the legacy unscoped (`""`) namespace.
    pub fn bulk_set_reviewed(
        &self,
        items: &[(&str, &str, &str)],
        reviewed: bool,
    ) -> Result<(), CoreError> {
        self.bulk_set_reviewed_for_session("", items, reviewed)
    }

    /// Loads the subset of `content_hashes` currently marked `reviewed = 1` for `session_id`.
    pub fn load_reviewed_hashes_for_session(
        &self,
        session_id: &str,
        content_hashes: &[String],
    ) -> Result<HashSet<String>, CoreError> {
        if content_hashes.is_empty() {
            return Ok(HashSet::new());
        }

        let conn = self.lock_conn()?;
        let mut reviewed = HashSet::new();

        for chunk in content_hashes.chunks(SQL_PARAM_CHUNK) {
            let placeholders = (0..chunk.len())
                .map(|i| format!("?{}", i + 2))
                .collect::<Vec<_>>()
                .join(", ");
            let sql = format!(
                "SELECT content_hash FROM hunk_reviews WHERE session_id = ?1 AND reviewed = 1 AND content_hash IN ({placeholders})"
            );
            let mut stmt = conn.prepare(&sql).map_err(storage_err)?;
            let mut params = Vec::with_capacity(chunk.len() + 1);
            params.push(Value::Text(session_id.to_string()));
            params.extend(chunk.iter().map(|s| Value::Text(s.clone())));
            let rows = stmt
                .query_map(params_from_iter(params), |row| row.get::<_, String>(0))
                .map_err(storage_err)?;
            for row in rows {
                reviewed.insert(row.map_err(storage_err)?);
            }
        }

        Ok(reviewed)
    }

    /// Loads the subset of `content_hashes` currently marked `reviewed = 1` in the legacy unscoped (`""`) namespace.
    pub fn load_reviewed_hashes(
        &self,
        content_hashes: &[String],
    ) -> Result<HashSet<String>, CoreError> {
        self.load_reviewed_hashes_for_session("", content_hashes)
    }

    /// Clears all persisted reviewed flags for `session_id`, returning the number of rows deleted.
    pub fn reset_reviewed_for_session(&self, session_id: &str) -> Result<usize, CoreError> {
        let conn = self.lock_conn()?;
        let deleted = conn
            .execute(
                "DELETE FROM hunk_reviews WHERE session_id = ?1",
                params![session_id],
            )
            .map_err(storage_err)?;
        Ok(deleted)
    }

    /// Copies reviewed hunk flags from `from_session_id` into `to_session_id` without overwriting existing entries.
    pub fn clone_reviewed_to_session(
        &self,
        from_session_id: &str,
        to_session_id: &str,
    ) -> Result<usize, CoreError> {
        let conn = self.lock_conn()?;
        let inserted = conn
            .execute(
                "INSERT OR IGNORE INTO hunk_reviews (session_id, content_hash, repo_id, file_path, reviewed, updated_at)
                 SELECT ?2, content_hash, repo_id, file_path, reviewed, updated_at
                 FROM hunk_reviews
                 WHERE session_id = ?1 AND reviewed = 1",
                params![from_session_id, to_session_id],
            )
            .map_err(storage_err)?;
        Ok(inserted)
    }

    /// Creates a new unresolved review note scoped to `repo_stream_key`.
    pub fn create_note(
        &self,
        session_id: &str,
        repo_stream_key: &str,
        draft: &ReviewNoteDraft,
    ) -> Result<ReviewNote, CoreError> {
        let conn = self.lock_conn()?;
        let id = next_note_id();
        let created_at = now_unix_secs();
        let line_start = draft
            .line_start
            .map(|v| i64::try_from(v).map_err(|_| CoreError::Storage("line_start overflow".into())))
            .transpose()?;
        let line_end = draft
            .line_end
            .map(|v| i64::try_from(v).map_err(|_| CoreError::Storage("line_end overflow".into())))
            .transpose()?;

        conn.execute(
            "INSERT INTO review_notes (
                 id, session_id, repo_stream_key, content_hash, chapter_id, hunk_id,
                 repo_id, file_path, line_start, line_end, body, severity, resolved, created_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, 0, ?13)",
            params![
                id,
                session_id,
                repo_stream_key,
                draft.content_hash,
                draft.chapter_id,
                draft.hunk_id,
                draft.repo_id,
                draft.file_path,
                line_start,
                line_end,
                draft.body,
                draft.severity,
                created_at,
            ],
        )
        .map_err(storage_err)?;

        Ok(ReviewNote {
            id,
            session_id: session_id.to_string(),
            repo_stream_key: repo_stream_key.to_string(),
            origin_note_id: None,
            chapter_id: draft.chapter_id.clone(),
            hunk_id: draft.hunk_id.clone(),
            content_hash: draft.content_hash.clone(),
            repo_id: draft.repo_id.clone(),
            file_path: draft.file_path.clone(),
            line_start: draft.line_start,
            line_end: draft.line_end,
            body: draft.body.clone(),
            severity: draft.severity.clone(),
            resolved: false,
            created_at,
        })
    }

    /// Updates a note's `body` and/or `resolved` state, returning the updated note.
    pub fn update_note(
        &self,
        note_id: &str,
        body: Option<&str>,
        resolved: Option<bool>,
    ) -> Result<ReviewNote, CoreError> {
        let mut conn = self.lock_conn()?;
        let tx = conn.transaction().map_err(storage_err)?;

        let existing = tx
            .query_row(
                "SELECT id, session_id, repo_stream_key, content_hash, chapter_id, hunk_id,
                        repo_id, file_path, line_start, line_end, body, severity, resolved, created_at,
                        origin_note_id
                 FROM review_notes WHERE id = ?1",
                params![note_id],
                row_to_review_note,
            )
            .optional()
            .map_err(storage_err)?
            .ok_or_else(|| CoreError::NotFound(format!("review note not found: {note_id}")))?;

        let next_body = body.unwrap_or(&existing.body).to_string();
        let next_resolved = resolved.unwrap_or(existing.resolved);

        tx.execute(
            "UPDATE review_notes SET body = ?1, resolved = ?2 WHERE id = ?3",
            params![next_body, i64::from(next_resolved), note_id],
        )
        .map_err(storage_err)?;

        tx.commit().map_err(storage_err)?;

        Ok(ReviewNote {
            body: next_body,
            resolved: next_resolved,
            ..existing
        })
    }

    /// Deletes a review note by ID, returning `CoreError::NotFound` if no matching row existed.
    pub fn delete_note(&self, note_id: &str) -> Result<(), CoreError> {
        let conn = self.lock_conn()?;
        let affected = conn
            .execute("DELETE FROM review_notes WHERE id = ?1", params![note_id])
            .map_err(storage_err)?;
        if affected == 0 {
            return Err(CoreError::NotFound(format!(
                "review note not found: {note_id}"
            )));
        }
        Ok(())
    }

    /// Loads all unresolved notes belonging to `session_id` and partitions them into
    /// `attached` vs `changed_notes` against `ledger`.
    pub fn load_notes_for_session(
        &self,
        session_id: &str,
        ledger: &HunkLedger,
    ) -> Result<LoadedNotes, CoreError> {
        let conn = self.lock_conn()?;
        let mut stmt = conn
            .prepare(
                "SELECT id, session_id, repo_stream_key, content_hash, chapter_id, hunk_id,
                        repo_id, file_path, line_start, line_end, body, severity, resolved, created_at,
                        origin_note_id
                 FROM review_notes
                 WHERE resolved = 0 AND session_id = ?1
                 ORDER BY created_at ASC, id ASC",
            )
            .map_err(storage_err)?;
        let rows = stmt
            .query_map(params![session_id], row_to_review_note)
            .map_err(storage_err)?;
        let mut notes = Vec::new();
        for row in rows {
            notes.push(row.map_err(storage_err)?);
        }
        Ok(partition_notes_for_ledger(notes, ledger))
    }

    /// Marks all unresolved notes belonging to `session_id` as resolved, returning the count updated.
    pub fn resolve_all_notes_for_session(&self, session_id: &str) -> Result<usize, CoreError> {
        let conn = self.lock_conn()?;
        let affected = conn
            .execute(
                "UPDATE review_notes SET resolved = 1 WHERE resolved = 0 AND session_id = ?1",
                params![session_id],
            )
            .map_err(storage_err)?;
        Ok(affected)
    }

    /// Copies all notes from `from_session_id` into `to_session_id` preserving `origin_note_id`
    /// lineage so forked verification/context reviews start with parent notes while leaving the
    /// parent snapshot immutable. Idempotent when `to_session_id` already contains notes.
    pub fn clone_notes_to_session(
        &self,
        from_session_id: &str,
        to_session_id: &str,
    ) -> Result<usize, CoreError> {
        if from_session_id == to_session_id {
            return Ok(0);
        }
        let mut conn = self.lock_conn()?;
        let tx = conn.transaction().map_err(storage_err)?;
        let existing_count: i64 = tx
            .query_row(
                "SELECT COUNT(*) FROM review_notes WHERE session_id = ?1",
                params![to_session_id],
                |row| row.get(0),
            )
            .map_err(storage_err)?;
        if existing_count > 0 {
            return Ok(0);
        }

        let source_notes: Vec<ReviewNote> = {
            let mut stmt = tx
                .prepare(
                    "SELECT id, session_id, repo_stream_key, content_hash, chapter_id, hunk_id,
                            repo_id, file_path, line_start, line_end, body, severity, resolved, created_at,
                            origin_note_id
                     FROM review_notes
                     WHERE session_id = ?1
                     ORDER BY created_at ASC, id ASC",
                )
                .map_err(storage_err)?;
            let rows = stmt
                .query_map(params![from_session_id], row_to_review_note)
                .map_err(storage_err)?;
            let mut list = Vec::new();
            for row in rows {
                list.push(row.map_err(storage_err)?);
            }
            list
        };

        let mut cloned = 0usize;
        for note in source_notes {
            let new_id = next_note_id();
            let origin_id = note.origin_note_id.as_deref().unwrap_or(&note.id);
            let line_start = note.line_start.and_then(|v| i64::try_from(v).ok());
            let line_end = note.line_end.and_then(|v| i64::try_from(v).ok());
            tx.execute(
                "INSERT INTO review_notes (
                     id, session_id, repo_stream_key, content_hash, chapter_id, hunk_id,
                     repo_id, file_path, line_start, line_end, body, severity, resolved, created_at,
                     origin_note_id
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)",
                params![
                    new_id,
                    to_session_id,
                    note.repo_stream_key,
                    note.content_hash,
                    note.chapter_id,
                    note.hunk_id,
                    note.repo_id,
                    note.file_path,
                    line_start,
                    line_end,
                    note.body,
                    note.severity,
                    i64::from(note.resolved),
                    note.created_at,
                    origin_id,
                ],
            )
            .map_err(storage_err)?;
            cloned += 1;
        }
        tx.commit().map_err(storage_err)?;
        Ok(cloned)
    }

    /// Loads all unresolved notes matching any active `repo_stream_key` and partitions them into:
    /// - `attached`: notes without a `content_hash` or whose `content_hash` still exists in `ledger`
    /// - `changed_notes`: notes whose `content_hash` disappeared because lines changed since the last run
    pub fn load_notes_for_ledger(
        &self,
        stream_keys: &[String],
        ledger: &HunkLedger,
    ) -> Result<LoadedNotes, CoreError> {
        let stream_keys = dedupe_keys(stream_keys);
        if stream_keys.is_empty() {
            return Ok(LoadedNotes::default());
        }

        let conn = self.lock_conn()?;
        let mut notes = Vec::new();

        for chunk in stream_keys.chunks(SQL_PARAM_CHUNK) {
            let placeholders = sql_placeholders(chunk.len());
            let sql = format!(
                "SELECT id, session_id, repo_stream_key, content_hash, chapter_id, hunk_id,
                        repo_id, file_path, line_start, line_end, body, severity, resolved, created_at,
                        origin_note_id
                 FROM review_notes
                 WHERE resolved = 0 AND repo_stream_key IN ({placeholders})
                 ORDER BY created_at ASC, id ASC"
            );
            let mut stmt = conn.prepare(&sql).map_err(storage_err)?;
            let params = chunk
                .iter()
                .map(|s| Value::Text(s.clone()))
                .collect::<Vec<_>>();
            let rows = stmt
                .query_map(params_from_iter(params), row_to_review_note)
                .map_err(storage_err)?;
            for row in rows {
                notes.push(row.map_err(storage_err)?);
            }
        }

        if stream_keys.len() > SQL_PARAM_CHUNK {
            notes.sort_by(|a, b| {
                a.created_at
                    .cmp(&b.created_at)
                    .then_with(|| a.id.cmp(&b.id))
            });
        }

        Ok(partition_notes_for_ledger(notes, ledger))
    }

    /// Marks all unresolved notes for the given `stream_keys` as resolved, returning the count updated.
    pub fn resolve_all_notes(&self, stream_keys: &[String]) -> Result<usize, CoreError> {
        let stream_keys = dedupe_keys(stream_keys);
        if stream_keys.is_empty() {
            return Ok(0);
        }

        let mut conn = self.lock_conn()?;
        let tx = conn.transaction().map_err(storage_err)?;
        let mut total_resolved = 0usize;

        for chunk in stream_keys.chunks(SQL_PARAM_CHUNK) {
            let placeholders = sql_placeholders(chunk.len());
            let sql = format!(
                "UPDATE review_notes SET resolved = 1 WHERE resolved = 0 AND repo_stream_key IN ({placeholders})"
            );
            let params = chunk
                .iter()
                .map(|s| Value::Text(s.clone()))
                .collect::<Vec<_>>();
            let affected = tx
                .execute(&sql, params_from_iter(params))
                .map_err(storage_err)?;
            total_resolved += affected;
        }

        tx.commit().map_err(storage_err)?;
        Ok(total_resolved)
    }

    /// Retrieves a cached `(ReviewPlan, Option<metrics_json>)` entry from `analysis_cache`.
    pub fn get_cached_analysis(
        &self,
        cache_key: &str,
    ) -> Result<Option<(ReviewPlan, Option<String>)>, CoreError> {
        let conn = self.lock_conn()?;
        let row: Option<(String, Option<String>)> = conn
            .query_row(
                "SELECT plan_json, metrics_json FROM analysis_cache WHERE cache_key = ?1",
                params![cache_key],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(storage_err)?;

        match row {
            Some((plan_json, metrics_json)) => {
                let plan: ReviewPlan = serde_json::from_str(&plan_json)?;
                Ok(Some((plan, metrics_json)))
            }
            None => Ok(None),
        }
    }

    /// Stores or updates a `ReviewPlan` and optional metrics JSON in `analysis_cache`.
    pub fn put_cached_analysis(
        &self,
        cache_key: &str,
        strategy: &str,
        provider: &str,
        model: &str,
        plan: &ReviewPlan,
        metrics_json: Option<&str>,
    ) -> Result<(), CoreError> {
        let plan_json = serde_json::to_string(plan)?;
        let now = now_unix_secs();
        let conn = self.lock_conn()?;
        conn.execute(
            "INSERT INTO analysis_cache (cache_key, strategy, provider, model, plan_json, metrics_json, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(cache_key) DO UPDATE SET
                 strategy = excluded.strategy,
                 provider = excluded.provider,
                 model = excluded.model,
                 plan_json = excluded.plan_json,
                 metrics_json = excluded.metrics_json,
                 created_at = excluded.created_at",
            params![
                cache_key,
                strategy,
                provider,
                model,
                plan_json,
                metrics_json,
                now,
            ],
        )
        .map_err(storage_err)?;
        Ok(())
    }

    /// Retrieves a cached `ExplainPayload` from `explain_cache`.
    pub fn get_cached_explain(&self, cache_key: &str) -> Result<Option<ExplainPayload>, CoreError> {
        let conn = self.lock_conn()?;
        let payload_json: Option<String> = conn
            .query_row(
                "SELECT payload_json FROM explain_cache WHERE cache_key = ?1",
                params![cache_key],
                |row| row.get(0),
            )
            .optional()
            .map_err(storage_err)?;

        match payload_json {
            Some(raw) => Ok(Some(serde_json::from_str(&raw)?)),
            None => Ok(None),
        }
    }

    /// Stores or updates an `ExplainPayload` in `explain_cache`.
    pub fn put_cached_explain(
        &self,
        cache_key: &str,
        payload: &ExplainPayload,
    ) -> Result<(), CoreError> {
        let payload_json = serde_json::to_string(payload)?;
        let format = explain_mode_label(payload.format);
        let now = now_unix_secs();
        let conn = self.lock_conn()?;
        conn.execute(
            "INSERT INTO explain_cache (cache_key, format, payload_json, created_at)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(cache_key) DO UPDATE SET
                 format = excluded.format,
                 payload_json = excluded.payload_json,
                 created_at = excluded.created_at",
            params![cache_key, format, payload_json, now],
        )
        .map_err(storage_err)?;
        Ok(())
    }

    /// Prunes expired (>30d) and excess rows from `analysis_cache` (max 500) and `explain_cache` (max 1000).
    pub fn prune_caches(&self) -> Result<(), CoreError> {
        let cutoff = now_unix_secs().saturating_sub(30 * 86_400);
        let conn = self.lock_conn()?;
        conn.execute(
            "DELETE FROM analysis_cache WHERE created_at IS NOT NULL AND created_at < ?1",
            params![cutoff],
        )
        .map_err(storage_err)?;
        conn.execute(
            "DELETE FROM analysis_cache WHERE cache_key NOT IN (
                 SELECT cache_key FROM analysis_cache ORDER BY created_at DESC LIMIT 500
             )",
            [],
        )
        .map_err(storage_err)?;
        conn.execute(
            "DELETE FROM explain_cache WHERE created_at IS NOT NULL AND created_at < ?1",
            params![cutoff],
        )
        .map_err(storage_err)?;
        conn.execute(
            "DELETE FROM explain_cache WHERE cache_key NOT IN (
                 SELECT cache_key FROM explain_cache ORDER BY created_at DESC LIMIT 1000
             )",
            [],
        )
        .map_err(storage_err)?;
        Ok(())
    }

    // -----------------------------------------------------------------------
    // Incremental codebase index (NR-016 Phase 2)
    // -----------------------------------------------------------------------

    /// Loads cached `(rel_path -> blake3_hash)` entries for `repo_root`.
    pub fn load_indexed_file_hashes(
        &self,
        repo_root: &str,
    ) -> Result<HashMap<String, String>, CoreError> {
        let conn = self.lock_conn()?;
        let mut stmt = conn
            .prepare("SELECT rel_path, blake3_hash FROM indexed_files WHERE repo_root = ?1")
            .map_err(storage_err)?;
        let rows = stmt
            .query_map(params![repo_root], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(storage_err)?;
        let mut out = HashMap::new();
        for row in rows {
            let (path, hash) = row.map_err(storage_err)?;
            out.insert(path, hash);
        }
        Ok(out)
    }

    /// Replaces all index records for a single file inside one transaction.
    pub fn replace_indexed_file(
        &self,
        repo_root: &str,
        file: &IndexedFileInput,
    ) -> Result<(), CoreError> {
        let now = now_unix_secs();
        let mut conn = self.lock_conn()?;
        let tx = conn.transaction().map_err(storage_err)?;
        tx.execute(
            "INSERT INTO indexed_files (repo_root, rel_path, blake3_hash, lang, size_bytes, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(repo_root, rel_path) DO UPDATE SET
                 blake3_hash = excluded.blake3_hash,
                 lang = excluded.lang,
                 size_bytes = excluded.size_bytes,
                 updated_at = excluded.updated_at",
            params![
                repo_root,
                file.rel_path,
                file.blake3_hash,
                file.lang,
                file.size_bytes as i64,
                now,
            ],
        )
        .map_err(storage_err)?;

        tx.execute(
            "DELETE FROM symbol_defs WHERE repo_root = ?1 AND rel_path = ?2",
            params![repo_root, file.rel_path],
        )
        .map_err(storage_err)?;
        tx.execute(
            "DELETE FROM symbol_refs WHERE repo_root = ?1 AND rel_path = ?2",
            params![repo_root, file.rel_path],
        )
        .map_err(storage_err)?;
        tx.execute(
            "DELETE FROM file_imports WHERE repo_root = ?1 AND from_path = ?2",
            params![repo_root, file.rel_path],
        )
        .map_err(storage_err)?;
        tx.execute(
            "DELETE FROM fts_code WHERE repo_root = ?1 AND rel_path = ?2",
            params![repo_root, file.rel_path],
        )
        .map_err(storage_err)?;

        {
            let mut stmt = tx
                .prepare(
                    "INSERT INTO symbol_defs (repo_root, rel_path, name, kind, start_line, end_line, snippet)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                )
                .map_err(storage_err)?;
            for def in &file.defs {
                stmt.execute(params![
                    repo_root,
                    file.rel_path,
                    def.name,
                    def.kind,
                    def.start_line as i64,
                    def.end_line as i64,
                    def.snippet,
                ])
                .map_err(storage_err)?;
            }
        }
        {
            let mut stmt = tx
                .prepare(
                    "INSERT INTO symbol_refs (repo_root, rel_path, line, symbol, snippet)
                     VALUES (?1, ?2, ?3, ?4, ?5)",
                )
                .map_err(storage_err)?;
            for r in &file.refs {
                stmt.execute(params![
                    repo_root,
                    file.rel_path,
                    r.line as i64,
                    r.symbol,
                    r.snippet,
                ])
                .map_err(storage_err)?;
            }
        }
        {
            let mut stmt = tx
                .prepare(
                    "INSERT INTO file_imports (repo_root, from_path, to_spec)
                     VALUES (?1, ?2, ?3)",
                )
                .map_err(storage_err)?;
            for imp in &file.imports {
                stmt.execute(params![repo_root, file.rel_path, imp])
                    .map_err(storage_err)?;
            }
        }
        let symbol_blob = file
            .defs
            .iter()
            .map(|d| d.name.as_str())
            .collect::<Vec<_>>()
            .join(" ");
        tx.execute(
            "INSERT INTO fts_code (repo_root, rel_path, symbols, content)
             VALUES (?1, ?2, ?3, ?4)",
            params![repo_root, file.rel_path, symbol_blob, file.fts_content],
        )
        .map_err(storage_err)?;

        tx.commit().map_err(storage_err)?;
        Ok(())
    }

    /// Removes deleted/excluded files from all index tables for `repo_root`.
    pub fn remove_indexed_files(
        &self,
        repo_root: &str,
        rel_paths: &[String],
    ) -> Result<(), CoreError> {
        if rel_paths.is_empty() {
            return Ok(());
        }
        let mut conn = self.lock_conn()?;
        let tx = conn.transaction().map_err(storage_err)?;
        for rel in rel_paths {
            tx.execute(
                "DELETE FROM indexed_files WHERE repo_root = ?1 AND rel_path = ?2",
                params![repo_root, rel],
            )
            .map_err(storage_err)?;
            tx.execute(
                "DELETE FROM symbol_defs WHERE repo_root = ?1 AND rel_path = ?2",
                params![repo_root, rel],
            )
            .map_err(storage_err)?;
            tx.execute(
                "DELETE FROM symbol_refs WHERE repo_root = ?1 AND rel_path = ?2",
                params![repo_root, rel],
            )
            .map_err(storage_err)?;
            tx.execute(
                "DELETE FROM file_imports WHERE repo_root = ?1 AND from_path = ?2",
                params![repo_root, rel],
            )
            .map_err(storage_err)?;
            tx.execute(
                "DELETE FROM fts_code WHERE repo_root = ?1 AND rel_path = ?2",
                params![repo_root, rel],
            )
            .map_err(storage_err)?;
        }
        tx.commit().map_err(storage_err)?;
        Ok(())
    }

    /// Returns aggregate index statistics for `repo_root`.
    pub fn repo_index_stats(&self, repo_root: &str) -> Result<RepoIndexStats, CoreError> {
        let conn = self.lock_conn()?;
        let total_files: usize = conn
            .query_row(
                "SELECT COUNT(*) FROM indexed_files WHERE repo_root = ?1",
                params![repo_root],
                |row| row.get::<_, i64>(0),
            )
            .map_err(storage_err)?
            .max(0) as usize;
        let total_defs: usize = conn
            .query_row(
                "SELECT COUNT(*) FROM symbol_defs WHERE repo_root = ?1",
                params![repo_root],
                |row| row.get::<_, i64>(0),
            )
            .map_err(storage_err)?
            .max(0) as usize;
        let total_refs: usize = conn
            .query_row(
                "SELECT COUNT(*) FROM symbol_refs WHERE repo_root = ?1",
                params![repo_root],
                |row| row.get::<_, i64>(0),
            )
            .map_err(storage_err)?
            .max(0) as usize;
        let mut stmt = conn
            .prepare("SELECT DISTINCT lang FROM indexed_files WHERE repo_root = ?1 ORDER BY lang")
            .map_err(storage_err)?;
        let languages = stmt
            .query_map(params![repo_root], |row| row.get::<_, String>(0))
            .map_err(storage_err)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(storage_err)?;
        Ok(RepoIndexStats {
            total_files,
            total_defs,
            total_refs,
            languages,
        })
    }

    /// Returns true if `name` is defined anywhere in the indexed files for `repo_root`.
    pub fn has_indexed_symbol(&self, repo_root: &str, name: &str) -> Result<bool, CoreError> {
        let conn = self.lock_conn()?;
        let exists: Option<i64> = conn
            .query_row(
                "SELECT 1 FROM symbol_defs WHERE repo_root = ?1 AND name = ?2 LIMIT 1",
                params![repo_root, name],
                |row| row.get(0),
            )
            .optional()
            .map_err(storage_err)?;
        Ok(exists.is_some())
    }

    /// Returns true if `rel_path` exists in the indexed files for `repo_root`.
    pub fn has_indexed_file(&self, repo_root: &str, rel_path: &str) -> Result<bool, CoreError> {
        let conn = self.lock_conn()?;
        let exists: Option<i64> = conn
            .query_row(
                "SELECT 1 FROM indexed_files WHERE repo_root = ?1 AND rel_path = ?2 LIMIT 1",
                params![repo_root, rel_path],
                |row| row.get(0),
            )
            .optional()
            .map_err(storage_err)?;
        Ok(exists.is_some())
    }

    /// Lists all indexed `(rel_path, lang)` pairs for `repo_root` sorted by path.
    pub fn list_indexed_files(&self, repo_root: &str) -> Result<Vec<(String, String)>, CoreError> {
        let conn = self.lock_conn()?;
        let mut stmt = conn
            .prepare(
                "SELECT rel_path, lang FROM indexed_files WHERE repo_root = ?1 ORDER BY rel_path",
            )
            .map_err(storage_err)?;
        let rows = stmt
            .query_map(params![repo_root], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(storage_err)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(storage_err)
    }

    /// Lists symbol call/reference sites recorded for a single indexed file.
    pub fn load_file_symbol_refs(
        &self,
        repo_root: &str,
        rel_path: &str,
        limit: usize,
    ) -> Result<Vec<IndexedSymbolRef>, CoreError> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        let conn = self.lock_conn()?;
        let mut stmt = conn
            .prepare(
                "SELECT rel_path, line, symbol, snippet
                 FROM symbol_refs
                 WHERE repo_root = ?1 AND rel_path = ?2
                 ORDER BY line
                 LIMIT ?3",
            )
            .map_err(storage_err)?;
        let rows = stmt
            .query_map(params![repo_root, rel_path, limit as i64], |row| {
                Ok(IndexedSymbolRef {
                    rel_path: row.get(0)?,
                    line: row.get::<_, i64>(1)?.max(1) as usize,
                    symbol: row.get(2)?,
                    snippet: row.get(3)?,
                })
            })
            .map_err(storage_err)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(storage_err)
    }

    /// Finds `(rel_path, start_line, end_line, kind)` definitions matching `name`.
    pub fn find_symbol_def_locations(
        &self,
        repo_root: &str,
        name: &str,
        limit: usize,
    ) -> Result<Vec<(String, usize, usize, String)>, CoreError> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        let conn = self.lock_conn()?;
        let mut stmt = conn
            .prepare(
                "SELECT rel_path, start_line, end_line, kind
                 FROM symbol_defs
                 WHERE repo_root = ?1 AND name = ?2
                 ORDER BY rel_path, start_line
                 LIMIT ?3",
            )
            .map_err(storage_err)?;
        let rows = stmt
            .query_map(params![repo_root, name, limit as i64], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i64>(1)?.max(1) as usize,
                    row.get::<_, i64>(2)?.max(1) as usize,
                    row.get::<_, String>(3)?,
                ))
            })
            .map_err(storage_err)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(storage_err)
    }

    /// Finds symbol call/reference sites in files outside `exclude_files`.
    pub fn find_external_callers(
        &self,
        repo_root: &str,
        symbols: &[String],
        exclude_files: &HashSet<String>,
        limit: usize,
    ) -> Result<Vec<IndexedSymbolRef>, CoreError> {
        if symbols.is_empty() || limit == 0 {
            return Ok(Vec::new());
        }
        let conn = self.lock_conn()?;
        let mut stmt = conn
            .prepare(
                "SELECT rel_path, line, symbol, snippet
                 FROM symbol_refs
                 WHERE repo_root = ?1 AND symbol = ?2
                 ORDER BY rel_path, line",
            )
            .map_err(storage_err)?;
        let mut out = Vec::new();
        let mut seen = HashSet::new();
        for sym in symbols {
            if out.len() >= limit {
                break;
            }
            let rows = stmt
                .query_map(params![repo_root, sym], |row| {
                    Ok(IndexedSymbolRef {
                        rel_path: row.get(0)?,
                        line: row.get::<_, i64>(1)?.max(1) as usize,
                        symbol: row.get(2)?,
                        snippet: row.get(3)?,
                    })
                })
                .map_err(storage_err)?;
            for row in rows {
                let r = row.map_err(storage_err)?;
                if exclude_files.contains(&r.rel_path) {
                    continue;
                }
                if seen.insert((r.rel_path.clone(), r.line, r.symbol.clone())) {
                    out.push(r);
                    if out.len() >= limit {
                        break;
                    }
                }
            }
        }
        Ok(out)
    }

    /// Searches the SQLite FTS5 index for matching `(rel_path, symbols)` entries.
    pub fn search_indexed_code_fts(
        &self,
        repo_root: &str,
        query: &str,
        limit: usize,
    ) -> Result<Vec<(String, String)>, CoreError> {
        let trimmed = query.trim();
        if trimmed.is_empty() || limit == 0 {
            return Ok(Vec::new());
        }
        // Escape as a quoted FTS5 phrase so arbitrary punctuation never errors.
        let safe_query = format!("\"{}\"", trimmed.replace('"', "\"\""));
        let conn = self.lock_conn()?;
        let mut stmt = conn
            .prepare(
                "SELECT rel_path, symbols
                 FROM fts_code
                 WHERE repo_root = ?1 AND fts_code MATCH ?2
                 LIMIT ?3",
            )
            .map_err(storage_err)?;
        let rows = stmt
            .query_map(params![repo_root, safe_query, limit as i64], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(storage_err)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(storage_err)
    }

    fn lock_conn(&self) -> Result<MutexGuard<'_, Connection>, CoreError> {
        self.conn
            .lock()
            .map_err(|_| CoreError::Storage("database mutex poisoned".to_string()))
    }
}

fn escape_like_pattern(needle: &str) -> String {
    let mut out = String::with_capacity(needle.len());
    for ch in needle.chars() {
        if matches!(ch, '\\' | '%' | '_') {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

fn dedupe_keys(keys: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    keys.iter()
        .filter(|key| seen.insert(key.as_str()))
        .cloned()
        .collect()
}

fn init_connection(conn: &Connection) -> Result<(), CoreError> {
    conn.execute_batch(
        "PRAGMA busy_timeout = 5000;
         PRAGMA journal_mode = WAL;
         PRAGMA foreign_keys = ON;

         CREATE TABLE IF NOT EXISTS review_sessions (
             id TEXT PRIMARY KEY,
             session_key TEXT NOT NULL,
             targets_json TEXT,
             spec_hashes_json TEXT,
             last_opened_at INTEGER
         );

         CREATE TABLE IF NOT EXISTS hunk_reviews (
             session_id TEXT NOT NULL,
             content_hash TEXT NOT NULL,
             repo_id TEXT,
             file_path TEXT,
             reviewed INTEGER NOT NULL,
             updated_at INTEGER,
             PRIMARY KEY (session_id, content_hash)
         );

         CREATE TABLE IF NOT EXISTS review_notes (
             id TEXT PRIMARY KEY,
             session_id TEXT,
             repo_stream_key TEXT NOT NULL,
             content_hash TEXT,
             chapter_id TEXT,
             hunk_id TEXT,
             repo_id TEXT,
             file_path TEXT,
             line_start INTEGER,
             line_end INTEGER,
             body TEXT NOT NULL,
             severity TEXT,
             resolved INTEGER NOT NULL DEFAULT 0,
             created_at INTEGER
         );

         CREATE INDEX IF NOT EXISTS idx_review_notes_stream_resolved
             ON review_notes (repo_stream_key, resolved);

         CREATE TABLE IF NOT EXISTS analysis_cache (
             cache_key TEXT PRIMARY KEY,
             strategy TEXT,
             provider TEXT,
             model TEXT,
             plan_json TEXT NOT NULL,
             metrics_json TEXT,
             created_at INTEGER
         );

         CREATE TABLE IF NOT EXISTS explain_cache (
             cache_key TEXT PRIMARY KEY,
             format TEXT,
             payload_json TEXT NOT NULL,
             created_at INTEGER
         );

         CREATE TABLE IF NOT EXISTS remembered_repos (
             path TEXT PRIMARY KEY,
             added_at INTEGER
         );

         CREATE TABLE IF NOT EXISTS repo_groups (
             id TEXT PRIMARY KEY,
             name TEXT NOT NULL,
             repos_json TEXT NOT NULL,
             last_options_json TEXT,
             updated_at INTEGER
         );

         CREATE TABLE IF NOT EXISTS app_settings (
             key TEXT PRIMARY KEY,
             value TEXT NOT NULL
         );

         CREATE TABLE IF NOT EXISTS indexed_files (
             repo_root TEXT NOT NULL,
             rel_path TEXT NOT NULL,
             blake3_hash TEXT NOT NULL,
             lang TEXT NOT NULL,
             size_bytes INTEGER NOT NULL,
             updated_at INTEGER NOT NULL,
             PRIMARY KEY (repo_root, rel_path)
         );

         CREATE TABLE IF NOT EXISTS symbol_defs (
             repo_root TEXT NOT NULL,
             rel_path TEXT NOT NULL,
             name TEXT NOT NULL,
             kind TEXT NOT NULL,
             start_line INTEGER NOT NULL,
             end_line INTEGER NOT NULL,
             snippet TEXT NOT NULL
         );

         CREATE INDEX IF NOT EXISTS idx_symbol_defs_repo_name
             ON symbol_defs (repo_root, name);
         CREATE INDEX IF NOT EXISTS idx_symbol_defs_repo_path
             ON symbol_defs (repo_root, rel_path);

         CREATE TABLE IF NOT EXISTS symbol_refs (
             repo_root TEXT NOT NULL,
             rel_path TEXT NOT NULL,
             line INTEGER NOT NULL,
             symbol TEXT NOT NULL,
             snippet TEXT NOT NULL
         );

         CREATE INDEX IF NOT EXISTS idx_symbol_refs_repo_sym
             ON symbol_refs (repo_root, symbol);
         CREATE INDEX IF NOT EXISTS idx_symbol_refs_repo_path
             ON symbol_refs (repo_root, rel_path);

         CREATE TABLE IF NOT EXISTS file_imports (
             repo_root TEXT NOT NULL,
             from_path TEXT NOT NULL,
             to_spec TEXT NOT NULL
         );

         CREATE INDEX IF NOT EXISTS idx_file_imports_repo_from
             ON file_imports (repo_root, from_path);

         CREATE VIRTUAL TABLE IF NOT EXISTS fts_code USING fts5(
             repo_root UNINDEXED,
             rel_path UNINDEXED,
             symbols,
             content
         );",
    )
    .map_err(storage_err)?;

    migrate_hunk_reviews_session_id(conn)?;
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_hunk_reviews_session_reviewed
         ON hunk_reviews (session_id, reviewed)",
        [],
    )
    .map_err(storage_err)?;

    // Idempotently upgrade older review_notes schemas that lacked hunk_id, severity, or origin_note_id.
    ensure_column(conn, "review_notes", "hunk_id", "TEXT")?;
    ensure_column(conn, "review_notes", "severity", "TEXT")?;
    ensure_column(conn, "review_notes", "origin_note_id", "TEXT")?;
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_review_notes_session_resolved
         ON review_notes (session_id, resolved)",
        [],
    )
    .map_err(storage_err)?;
    ensure_column(conn, "review_sessions", "selection_json", "TEXT")?;
    ensure_column(conn, "review_sessions", "title", "TEXT")?;
    ensure_column(conn, "review_sessions", "progress_reviewed", "INTEGER")?;
    ensure_column(conn, "review_sessions", "progress_total", "INTEGER")?;
    ensure_column(conn, "review_sessions", "open_notes", "INTEGER")?;
    ensure_column(conn, "review_sessions", "verification_parent_id", "TEXT")?;
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_review_sessions_verification_parent
         ON review_sessions(verification_parent_id)",
        [],
    )
    .map_err(storage_err)?;
    backfill_verification_parent_ids(conn)?;

    Ok(())
}

fn migrate_hunk_reviews_session_id(conn: &Connection) -> Result<(), CoreError> {
    let mut stmt = conn
        .prepare("PRAGMA table_info(hunk_reviews)")
        .map_err(storage_err)?;
    let existing = stmt
        .query_map([], |row| row.get::<_, String>(1))
        .map_err(storage_err)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(storage_err)?;
    drop(stmt);

    if existing.iter().any(|name| name == "session_id") {
        return Ok(());
    }

    conn.execute_batch(
        "CREATE TABLE hunk_reviews_v2 (
             session_id TEXT NOT NULL,
             content_hash TEXT NOT NULL,
             repo_id TEXT,
             file_path TEXT,
             reviewed INTEGER NOT NULL,
             updated_at INTEGER,
             PRIMARY KEY (session_id, content_hash)
         );
         INSERT INTO hunk_reviews_v2 (session_id, content_hash, repo_id, file_path, reviewed, updated_at)
         SELECT '', content_hash, repo_id, file_path, reviewed, updated_at
         FROM hunk_reviews;
         DROP TABLE hunk_reviews;
         ALTER TABLE hunk_reviews_v2 RENAME TO hunk_reviews;",
    )
    .map_err(storage_err)?;
    Ok(())
}

fn ensure_column(
    conn: &Connection,
    table: &str,
    column: &str,
    col_type: &str,
) -> Result<(), CoreError> {
    let pragma = format!("PRAGMA table_info({table})");
    let mut stmt = conn.prepare(&pragma).map_err(storage_err)?;
    let existing = stmt
        .query_map([], |row| row.get::<_, String>(1))
        .map_err(storage_err)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(storage_err)?;

    if !existing.iter().any(|name| name == column) {
        let alter = format!("ALTER TABLE {table} ADD COLUMN {column} {col_type}");
        conn.execute(&alter, []).map_err(storage_err)?;
    }
    Ok(())
}

fn row_to_review_note(row: &Row<'_>) -> rusqlite::Result<ReviewNote> {
    let line_start = row
        .get::<_, Option<i64>>(8)?
        .and_then(|v| usize::try_from(v).ok());
    let line_end = row
        .get::<_, Option<i64>>(9)?
        .and_then(|v| usize::try_from(v).ok());
    let resolved_int: i64 = row.get(12)?;

    Ok(ReviewNote {
        id: row.get(0)?,
        session_id: row.get::<_, Option<String>>(1)?.unwrap_or_default(),
        repo_stream_key: row.get(2)?,
        origin_note_id: row.get(14)?,
        content_hash: row.get(3)?,
        chapter_id: row.get(4)?,
        hunk_id: row.get(5)?,
        repo_id: row.get(6)?,
        file_path: row.get(7)?,
        line_start,
        line_end,
        body: row.get(10)?,
        severity: row.get(11)?,
        resolved: resolved_int != 0,
        created_at: row.get::<_, Option<i64>>(13)?.unwrap_or(0),
    })
}

fn partition_notes_for_ledger(notes: Vec<ReviewNote>, ledger: &HunkLedger) -> LoadedNotes {
    let ledger_hashes: HashSet<&str> = ledger
        .files
        .iter()
        .flat_map(|file| file.hunks.iter())
        .map(|hunk| hunk.content_hash.as_str())
        .collect();

    let mut loaded = LoadedNotes::default();
    for note in notes {
        match note.content_hash.as_deref() {
            Some(hash) if !ledger_hashes.contains(hash) => loaded.changed_notes.push(note),
            _ => loaded.attached.push(note),
        }
    }
    loaded
}

fn sql_placeholders(count: usize) -> String {
    std::iter::repeat_n("?", count)
        .collect::<Vec<_>>()
        .join(", ")
}

fn explain_mode_label(mode: ExplainMode) -> &'static str {
    match mode {
        ExplainMode::Auto => "auto",
        ExplainMode::Example => "example",
        ExplainMode::Diagram => "diagram",
        ExplainMode::InteractiveHtml => "interactive_html",
        ExplainMode::Ask => "ask",
    }
}

fn now_unix_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| i64::try_from(d.as_secs()).unwrap_or(i64::MAX))
        .unwrap_or(0)
}

fn next_note_id() -> String {
    let seq = NOTE_COUNTER.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let mut hasher = blake3::Hasher::new();
    hasher.update(&std::process::id().to_le_bytes());
    hasher.update(&nanos.to_le_bytes());
    hasher.update(&seq.to_le_bytes());
    let hex = hasher.finalize().to_hex();
    format!("note-{}", &hex[..16])
}

fn row_to_recent_review(row: &Row<'_>) -> rusqlite::Result<RecentReviewRow> {
    Ok(RecentReviewRow {
        id: row.get(0)?,
        title: row.get(1)?,
        selection_json: row.get(2)?,
        last_opened_at: row.get(3)?,
        progress_reviewed: row.get(4)?,
        progress_total: row.get(5)?,
        open_notes: row.get(6)?,
    })
}

fn extract_verification_parent_id(selection_json: &str) -> Option<String> {
    #[derive(serde::Deserialize)]
    struct ParentOnly {
        verification_parent_id: Option<String>,
    }
    serde_json::from_str::<ParentOnly>(selection_json)
        .ok()
        .and_then(|v| v.verification_parent_id)
        .filter(|s| !s.is_empty())
}

fn backfill_verification_parent_ids(conn: &Connection) -> Result<(), CoreError> {
    let mut stmt = conn
        .prepare(
            "SELECT id, selection_json FROM review_sessions
             WHERE verification_parent_id IS NULL
               AND selection_json IS NOT NULL
               AND instr(selection_json, 'verification_parent_id') > 0",
        )
        .map_err(storage_err)?;
    let updates: Vec<(String, String)> = stmt
        .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))
        .map_err(storage_err)?
        .filter_map(|res| res.ok())
        .filter_map(|(id, json)| extract_verification_parent_id(&json).map(|pid| (id, pid)))
        .collect();
    for (id, parent_id) in updates {
        conn.execute(
            "UPDATE review_sessions SET verification_parent_id = ?1 WHERE id = ?2",
            params![parent_id, id],
        )
        .map_err(storage_err)?;
    }
    Ok(())
}

fn recent_review_matches(row: &RecentReviewRow, needle: &str) -> bool {
    if row.id.to_lowercase().contains(needle) {
        return true;
    }
    if row
        .title
        .as_deref()
        .is_some_and(|title| title.to_lowercase().contains(needle))
    {
        return true;
    }
    let Ok(selection) = serde_json::from_str::<crate::selection::ReviewSelection>(&row.selection_json)
    else {
        return false;
    };
    if selection.strategy.to_lowercase().contains(needle) {
        return true;
    }
    if selection
        .title()
        .to_lowercase()
        .contains(needle)
    {
        return true;
    }
    if selection.repos.iter().any(|repo| {
        repo.root.to_string_lossy().to_lowercase().contains(needle)
            || repo
                .pr_url
                .as_deref()
                .is_some_and(|url| url.to_lowercase().contains(needle))
    }) {
        return true;
    }
    if selection
        .spec_paths
        .iter()
        .any(|p| p.to_string_lossy().to_lowercase().contains(needle))
    {
        return true;
    }
    selection
        .context_items
        .iter()
        .any(|item| item.name.to_lowercase().contains(needle))
}

/// One symbol definition stored in the incremental SQLite index.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct IndexedSymbolDef {
    pub name: String,
    pub kind: String,
    pub start_line: usize,
    pub end_line: usize,
    pub snippet: String,
}

/// One symbol call/reference stored in the incremental SQLite index.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct IndexedSymbolRef {
    pub rel_path: String,
    pub line: usize,
    pub symbol: String,
    pub snippet: String,
}

/// Full per-file index payload persisted in one transaction.
#[derive(Debug, Clone)]
pub struct IndexedFileInput {
    pub rel_path: String,
    pub blake3_hash: String,
    pub lang: String,
    pub size_bytes: u64,
    pub defs: Vec<IndexedSymbolDef>,
    pub refs: Vec<IndexedSymbolRef>,
    pub imports: Vec<String>,
    pub fts_content: String,
}

/// Aggregate counters for a repository's persistent SQLite index.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct RepoIndexStats {
    pub total_files: usize,
    pub total_defs: usize,
    pub total_refs: usize,
    pub languages: Vec<String>,
}

/// Returns the hex-encoded BLAKE3 digest of `bytes`.
pub fn blake3_hex(bytes: &[u8]) -> String {
    blake3::hash(bytes).to_hex().to_string()
}

fn storage_err(err: rusqlite::Error) -> CoreError {
    CoreError::Storage(err.to_string())
}

#[cfg(test)]
mod index_tests {
    use super::*;

    #[test]
    fn incremental_index_upsert_fts_external_callers_and_prune() {
        let dir = tempfile::tempdir().expect("tempdir");
        let store = StateStore::open(&dir.path().join("state.db")).expect("open store");
        let repo = "/tmp/demo-repo";

        store
            .replace_indexed_file(
                repo,
                &IndexedFileInput {
                    rel_path: "src/auth.rs".to_string(),
                    blake3_hash: blake3_hex(b"fn rotate_token() {}"),
                    lang: "rust".to_string(),
                    size_bytes: 20,
                    defs: vec![IndexedSymbolDef {
                        name: "rotate_token".to_string(),
                        kind: "fn".to_string(),
                        start_line: 1,
                        end_line: 1,
                        snippet: "pub fn rotate_token() {}".to_string(),
                    }],
                    refs: Vec::new(),
                    imports: vec!["crate::store".to_string()],
                    fts_content: "pub fn rotate_token() {}".to_string(),
                },
            )
            .expect("insert auth");
        store
            .replace_indexed_file(
                repo,
                &IndexedFileInput {
                    rel_path: "src/worker.rs".to_string(),
                    blake3_hash: blake3_hex(b"rotate_token()"),
                    lang: "rust".to_string(),
                    size_bytes: 14,
                    defs: Vec::new(),
                    refs: vec![IndexedSymbolRef {
                        rel_path: "src/worker.rs".to_string(),
                        line: 12,
                        symbol: "rotate_token".to_string(),
                        snippet: "auth::rotate_token();".to_string(),
                    }],
                    imports: Vec::new(),
                    fts_content: "auth::rotate_token();".to_string(),
                },
            )
            .expect("insert worker");

        assert!(store.has_indexed_symbol(repo, "rotate_token").unwrap());
        assert!(!store.has_indexed_symbol(repo, "nonexistent").unwrap());
        assert!(store.has_indexed_file(repo, "src/auth.rs").unwrap());

        let hashes = store.load_indexed_file_hashes(repo).unwrap();
        assert_eq!(hashes.len(), 2);

        let mut exclude = HashSet::new();
        exclude.insert("src/auth.rs".to_string());
        let callers = store
            .find_external_callers(repo, &["rotate_token".to_string()], &exclude, 20)
            .unwrap();
        assert_eq!(callers.len(), 1);
        assert_eq!(callers[0].rel_path, "src/worker.rs");

        let hits = store.search_indexed_code_fts(repo, "rotate_token", 10).unwrap();
        assert!(!hits.is_empty());

        let stats = store.repo_index_stats(repo).unwrap();
        assert_eq!(stats.total_files, 2);
        assert_eq!(stats.total_defs, 1);
        assert_eq!(stats.total_refs, 1);

        store
            .remove_indexed_files(repo, &["src/worker.rs".to_string()])
            .unwrap();
        assert_eq!(store.repo_index_stats(repo).unwrap().total_files, 1);
        assert!(
            store
                .find_external_callers(repo, &["rotate_token".to_string()], &exclude, 20)
                .unwrap()
                .is_empty()
        );
    }
}
