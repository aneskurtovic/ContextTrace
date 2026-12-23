//! Durable filesystem implementation of the notification store.
//!
//! Notification state lives below the already-disclosed ContextTrace archive
//! root. One atomically replaced JSON document keeps settings, per-session
//! cursors and feed records consistent across a crash; all access is serialized
//! through the store because the desktop poller and IPC commands run on
//! different threads.

use ct_domain::ports::{NotificationStore, PortError, PortResult};
use ct_domain::{
    AgentKind, NotificationCandidate, NotificationRecord, NotificationSettings, OsDeliveryStatus,
    SessionId, SessionNotificationCheckpoint,
};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};

const STATE_FILE: &str = "state.json";
const RETENTION_MS: u64 = 30 * 24 * 60 * 60 * 1_000;
const MAX_VISIBLE_RECORDS: usize = 2_000;

/// Presenter-only preferences that do not weaken the rule engine's typed
/// settings. They share the same durable transaction as the domain settings.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationUiPreferences {
    pub onboarding_complete: bool,
    pub subagent_os_notifications: bool,
    /// Internal cursor policy: false until the first enabled discovery sweep
    /// baselines sessions that predate notifications.
    pub baseline_complete: bool,
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredNotifications {
    #[serde(default)]
    settings: NotificationSettings,
    #[serde(default)]
    ui: NotificationUiPreferences,
    #[serde(default)]
    checkpoints: Vec<SessionNotificationCheckpoint>,
    #[serde(default)]
    records: Vec<NotificationRecord>,
    #[serde(default)]
    dedupe_keys: Vec<String>,
    #[serde(default)]
    next_id: u64,
}

/// The file's size, modification time and identity, or `None` while there is no
/// file.
type FileStamp = Option<(u64, SystemTime, u64)>;

/// The state as last read or written, and the file it was read from or
/// written to.
struct Held {
    stamp: FileStamp,
    state: StoredNotifications,
}

/// JSON-backed notification state beneath the ContextTrace-owned data root.
///
/// The parsed state is kept between calls, because the monitor asks for every
/// session's checkpoint every few seconds. Another instance of the app may
/// write the same file, so each call first checks that it is still the one
/// this state came from.
#[derive(Clone)]
pub struct FileNotificationStore {
    root: PathBuf,
    held: Arc<Mutex<Option<Held>>>,
}

impl FileNotificationStore {
    pub fn at(root: impl Into<PathBuf>) -> Self {
        Self {
            root: root.into(),
            held: Arc::new(Mutex::new(None)),
        }
    }

    fn state_path(&self) -> PathBuf {
        self.root.join(STATE_FILE)
    }

    fn lock(&self) -> MutexGuard<'_, Option<Held>> {
        self.held
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// The current state, read from disk only if the file is not the one the
    /// held state belongs to.
    fn current<'a>(&self, held: &'a mut Option<Held>) -> PortResult<&'a Held> {
        // Taken before reading: if the file is replaced in between, the state
        // is held under the older stamp and read again next time.
        let stamp = file_stamp(&self.state_path())?;
        let kept = held.take().filter(|held| held.stamp == stamp);
        let current = match kept {
            Some(current) => current,
            None => Held {
                stamp,
                state: self.read_unlocked()?,
            },
        };
        Ok(held.insert(current))
    }

    fn read_unlocked(&self) -> PortResult<StoredNotifications> {
        let path = self.state_path();
        let bytes = match fs::read(&path) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Ok(StoredNotifications::default());
            }
            Err(error) => return Err(io_error(&path, error)),
        };
        let mut state: StoredNotifications =
            serde_json::from_slice(&bytes).map_err(|error| PortError::Malformed {
                path: path.display().to_string(),
                detail: error.to_string(),
            })?;
        // Old feed records retain the provenance needed to migrate their keys.
        // Keep old tombstones too, but never use an unqualified key to suppress
        // another agent/session. Existing checkpoints still govern replay.
        let mut keys: HashSet<_> = state.dedupe_keys.iter().cloned().collect();
        for record in &mut state.records {
            let key = record.candidate.qualified_dedupe_key();
            record.candidate.dedupe_key = key.clone();
            if keys.insert(key.clone()) {
                state.dedupe_keys.push(key);
            }
        }
        state.next_id = state.next_id.max(
            state
                .records
                .iter()
                .map(|record| record.id)
                .max()
                .unwrap_or(0),
        );
        Ok(state)
    }

    fn write_unlocked(&self, state: &StoredNotifications) -> PortResult<FileStamp> {
        fs::create_dir_all(&self.root).map_err(|error| io_error(&self.root, error))?;
        let bytes = serde_json::to_vec_pretty(state)
            .map_err(|error| PortError::Io(format!("serialising notification state: {error}")))?;
        // Unique per process and per call. The gate above is a process-local
        // mutex, so a second instance of the app shares this directory with no
        // mutual exclusion at all; when both used one fixed temp filename, each
        // one's write truncated the file the other was about to rename, and the
        // rename published the truncation over good state.
        let temporary = self.root.join(format!(
            "state.json.{}.{}.tmp",
            std::process::id(),
            now_ms(),
        ));
        fs::write(&temporary, bytes).map_err(|error| io_error(&temporary, error))?;
        // Read before the rename, which keeps it. Afterwards the file at the
        // final path could already be another instance's.
        let stamp = file_stamp(&temporary)?;
        fs::rename(&temporary, self.state_path()).map_err(|error| io_error(&temporary, error))?;
        Ok(stamp)
    }

    fn mutate<T>(
        &self,
        operation: impl FnOnce(&mut StoredNotifications) -> PortResult<T>,
    ) -> PortResult<T> {
        self.mutate_held(&mut self.lock(), operation)
    }

    fn mutate_held<T>(
        &self,
        held: &mut Option<Held>,
        operation: impl FnOnce(&mut StoredNotifications) -> PortResult<T>,
    ) -> PortResult<T> {
        self.current(held)?;
        // Taken out while it changes: a failure leaves nothing held, so the
        // next call reads what is really on disk.
        let mut state = held.take().map(|held| held.state).unwrap_or_default();
        prune_records(&mut state, now_ms());
        let result = operation(&mut state)?;
        prune_records(&mut state, now_ms());
        let stamp = self.write_unlocked(&state)?;
        *held = Some(Held { stamp, state });
        Ok(result)
    }

    pub fn ui_preferences(&self) -> PortResult<NotificationUiPreferences> {
        Ok(self.current(&mut self.lock())?.state.ui)
    }

    pub fn save_ui_preferences(&self, preferences: NotificationUiPreferences) -> PortResult<()> {
        self.mutate(|state| {
            state.ui = preferences;
            Ok(())
        })
    }

    /// Remove feed history while retaining settings, UI preferences and
    /// checkpoints so clearing the list cannot replay old session events.
    pub fn clear_history(&self) -> PortResult<()> {
        <Self as NotificationStore>::clear(self)
    }
}

impl NotificationStore for FileNotificationStore {
    fn root(&self) -> String {
        self.root.display().to_string()
    }

    fn settings(&self) -> PortResult<NotificationSettings> {
        Ok(self.current(&mut self.lock())?.state.settings.clone())
    }

    fn save_settings(&self, settings: &NotificationSettings) -> PortResult<()> {
        self.mutate(|state| {
            state.settings = settings.clone();
            Ok(())
        })
    }

    fn checkpoint(
        &self,
        agent: AgentKind,
        session_id: &SessionId,
    ) -> PortResult<Option<SessionNotificationCheckpoint>> {
        Ok(self
            .current(&mut self.lock())?
            .state
            .checkpoints
            .iter()
            .find(|checkpoint| checkpoint.agent == agent && checkpoint.session_id == *session_id)
            .cloned())
    }

    fn save_checkpoint(&self, checkpoint: &SessionNotificationCheckpoint) -> PortResult<()> {
        self.mutate(|state| {
            if let Some(existing) = state.checkpoints.iter_mut().find(|existing| {
                existing.agent == checkpoint.agent && existing.session_id == checkpoint.session_id
            }) {
                *existing = checkpoint.clone();
            } else {
                state.checkpoints.push(checkpoint.clone());
            }
            Ok(())
        })
    }

    fn insert(
        &self,
        candidate: &NotificationCandidate,
        detected_at_ms: u64,
        catch_up: bool,
    ) -> PortResult<Option<NotificationRecord>> {
        let mut candidate = candidate.clone();
        candidate.dedupe_key = candidate.qualified_dedupe_key();
        let mut held = self.lock();
        let known = &self.current(&mut held)?.state.dedupe_keys;
        if known.contains(&candidate.dedupe_key) {
            return Ok(None);
        }
        self.mutate_held(&mut held, |state| {
            let id = state.next_id.saturating_add(1);
            state.next_id = id;
            state.dedupe_keys.push(candidate.dedupe_key.clone());
            let record = NotificationRecord {
                id,
                detected_at_ms,
                catch_up,
                candidate,
                read_at_ms: None,
                dismissed_at_ms: None,
                os_delivery: OsDeliveryStatus::NotRequested,
            };
            state.records.push(record.clone());
            Ok(Some(record))
        })
    }

    fn records(&self, before_id: Option<u64>, limit: usize) -> PortResult<Vec<NotificationRecord>> {
        let mut held = self.lock();
        if needs_pruning(&self.current(&mut held)?.state, now_ms()) {
            self.mutate_held(&mut held, |_| Ok(()))?;
        }
        let mut records: Vec<_> = self
            .current(&mut held)?
            .state
            .records
            .iter()
            .filter(|record| before_id.is_none_or(|before| record.id < before))
            .collect();
        records.sort_by_key(|record| std::cmp::Reverse(record.id));
        Ok(records.into_iter().take(limit).cloned().collect())
    }

    fn mark_read(&self, ids: Option<&[u64]>, read_at_ms: u64) -> PortResult<()> {
        self.mutate(|state| {
            for record in &mut state.records {
                if ids.is_none_or(|ids| ids.contains(&record.id)) {
                    record.read_at_ms.get_or_insert(read_at_ms);
                }
            }
            Ok(())
        })
    }

    fn dismiss(&self, id: u64, dismissed_at_ms: u64) -> PortResult<()> {
        self.mutate(|state| {
            let record = state
                .records
                .iter_mut()
                .find(|record| record.id == id)
                .ok_or_else(|| PortError::NotFound(format!("notification {id}")))?;
            record.dismissed_at_ms.get_or_insert(dismissed_at_ms);
            Ok(())
        })
    }

    fn clear(&self) -> PortResult<()> {
        self.mutate(|state| {
            state.records.clear();
            Ok(())
        })
    }

    fn set_os_delivery(&self, id: u64, status: OsDeliveryStatus) -> PortResult<()> {
        self.mutate(|state| {
            let record = state
                .records
                .iter_mut()
                .find(|record| record.id == id)
                .ok_or_else(|| PortError::NotFound(format!("notification {id}")))?;
            record.os_delivery = status;
            Ok(())
        })
    }
}

fn io_error(path: &Path, error: std::io::Error) -> PortError {
    PortError::Io(format!("{}: {error}", path.display()))
}

/// Every write replaces the file, so a new inode shows a change that the size
/// and time miss: some Linux filesystems stamp all writes within one clock tick
/// alike. Windows times are fine enough on their own.
#[cfg(unix)]
fn file_identity(metadata: &fs::Metadata) -> u64 {
    std::os::unix::fs::MetadataExt::ino(metadata)
}

#[cfg(not(unix))]
fn file_identity(_: &fs::Metadata) -> u64 {
    0
}

fn file_stamp(path: &Path) -> PortResult<FileStamp> {
    match fs::metadata(path) {
        Ok(metadata) => {
            let modified = metadata.modified().map_err(|error| io_error(path, error))?;
            Ok(Some((metadata.len(), modified, file_identity(&metadata))))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(io_error(path, error)),
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .min(u128::from(u64::MAX)) as u64
}

fn needs_pruning(state: &StoredNotifications, now_ms: u64) -> bool {
    let cutoff = now_ms.saturating_sub(RETENTION_MS);
    state.records.len() > MAX_VISIBLE_RECORDS
        || state
            .records
            .iter()
            .any(|record| record.detected_at_ms < cutoff)
}

fn prune_records(state: &mut StoredNotifications, now_ms: u64) {
    let cutoff = now_ms.saturating_sub(RETENTION_MS);
    state
        .records
        .retain(|record| record.detected_at_ms >= cutoff);
    if state.records.len() > MAX_VISIBLE_RECORDS {
        state.records.sort_by_key(|record| record.id);
        let remove = state.records.len() - MAX_VISIBLE_RECORDS;
        state.records.drain(..remove);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ct_domain::{
        NotificationDelivery, NotificationEvidence, NotificationLocation, NotificationRuleId,
        NotificationSeverity,
    };
    use std::time::{SystemTime, UNIX_EPOCH};

    struct Scratch(PathBuf);

    impl Scratch {
        fn new() -> Self {
            let nonce = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .expect("clock after epoch")
                .as_nanos();
            Self(std::env::temp_dir().join(format!("ct-notifications-{nonce}")))
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn candidate(key: &str) -> NotificationCandidate {
        NotificationCandidate {
            dedupe_key: key.into(),
            rule: NotificationRuleId::Compaction,
            severity: NotificationSeverity::Info,
            delivery: NotificationDelivery::FeedOnly,
            title: "Context compacted".into(),
            body: "Compaction reclaimed prompt space.".into(),
            occurred_at_ms: Some(40),
            location: NotificationLocation {
                agent: AgentKind::Codex,
                session_id: SessionId::new("session").expect("valid id"),
                project: Some("C:\\work".into()),
                turn: None,
                line: Some(8),
            },
            evidence: NotificationEvidence::Compaction {
                trigger: Some("auto".into()),
                tokens_before: Some(80_000),
                tokens_after: Some(20_000),
                reclaimed: Some(60_000),
            },
        }
    }

    #[test]
    fn state_survives_a_new_store_instance_and_insert_is_idempotent() {
        let scratch = Scratch::new();
        let store = FileNotificationStore::at(&scratch.0);
        let detected = now_ms();
        let first = store
            .insert(&candidate("same-event"), detected, false)
            .unwrap()
            .unwrap();
        assert_eq!(first.id, 1);
        assert!(store
            .insert(&candidate("same-event"), detected.saturating_add(1), false)
            .unwrap()
            .is_none());

        let reopened = FileNotificationStore::at(&scratch.0);
        assert_eq!(reopened.records(None, 10).unwrap(), vec![first]);
    }

    #[test]
    fn compound_identity_survives_restart_and_clear_with_identical_rule_keys() {
        let scratch = Scratch::new();
        let store = FileNotificationStore::at(&scratch.0);
        let now = now_ms();
        let codex = candidate("compaction:session:8");
        let mut claude = codex.clone();
        claude.location.agent = AgentKind::ClaudeCode;
        let mut other_session = codex.clone();
        other_session.location.session_id = SessionId::new("other").unwrap();
        for item in [&codex, &claude, &other_session] {
            assert!(store.insert(item, now, false).unwrap().is_some());
        }
        let reopened = FileNotificationStore::at(&scratch.0);
        assert_eq!(reopened.records(None, 10).unwrap().len(), 3);
        reopened.clear_history().unwrap();
        let reopened = FileNotificationStore::at(&scratch.0);
        for item in [&codex, &claude, &other_session] {
            assert!(reopened.insert(item, now, false).unwrap().is_none());
        }
    }

    #[test]
    fn legacy_record_migrates_without_suppressing_same_id_in_other_agent() {
        let scratch = Scratch::new();
        let store = FileNotificationStore::at(&scratch.0);
        let now = now_ms();
        let codex = candidate("compaction:session:8");
        store.insert(&codex, now, false).unwrap().unwrap();
        // Stage the old on-disk representation without modifying user history.
        store
            .mutate(|state| {
                state.records[0].candidate.dedupe_key = codex.dedupe_key.clone();
                state.dedupe_keys = vec![codex.dedupe_key.clone()];
                Ok(())
            })
            .unwrap();
        let reopened = FileNotificationStore::at(&scratch.0);
        assert!(reopened.insert(&codex, now, true).unwrap().is_none());
        let mut claude = codex.clone();
        claude.location.agent = AgentKind::ClaudeCode;
        assert!(reopened.insert(&claude, now, true).unwrap().is_some());
        reopened.clear_history().unwrap();
        assert!(FileNotificationStore::at(&scratch.0)
            .insert(&codex, now, true)
            .unwrap()
            .is_none());
    }

    #[test]
    fn a_legacy_contributor_record_suppresses_alerts_for_the_same_item_on_later_turns() {
        use ct_domain::TurnNumber;

        let scratch = Scratch::new();
        let store = FileNotificationStore::at(&scratch.0);
        let now = now_ms();
        let old_key = "contributor:session:1:item-8";
        let mut contributor = candidate(old_key);
        contributor.rule = NotificationRuleId::LargeContributor;
        contributor.location.turn = Some(TurnNumber::new(1).unwrap());
        contributor.evidence = NotificationEvidence::LargeContributor {
            item_id: "item-8".into(),
            label: "Context item".into(),
            tokens: 20_000,
            share: 0.3,
        };
        store.insert(&contributor, now, false).unwrap().unwrap();
        store
            .mutate(|state| {
                state.records[0].candidate.dedupe_key = old_key.into();
                state.dedupe_keys = vec![old_key.into()];
                Ok(())
            })
            .unwrap();

        let reopened = FileNotificationStore::at(&scratch.0);
        contributor.location.turn = Some(TurnNumber::new(2).unwrap());
        contributor.dedupe_key = "item-8".into();
        assert!(reopened.insert(&contributor, now, false).unwrap().is_none());
        assert_eq!(reopened.records(None, 10).unwrap().len(), 1);

        reopened.clear_history().unwrap();
        let reopened = FileNotificationStore::at(&scratch.0);
        assert!(reopened.insert(&contributor, now, false).unwrap().is_none());
        contributor.location.session_id = SessionId::new("other").unwrap();
        assert!(reopened.insert(&contributor, now, false).unwrap().is_some());
    }

    #[test]
    fn clearing_history_preserves_preferences_and_checkpoints() {
        let scratch = Scratch::new();
        let store = FileNotificationStore::at(&scratch.0);
        let preferences = NotificationUiPreferences {
            onboarding_complete: true,
            subagent_os_notifications: true,
            baseline_complete: true,
        };
        store.save_ui_preferences(preferences).unwrap();
        let detected = now_ms();
        let checkpoint = SessionNotificationCheckpoint::baseline(
            AgentKind::Codex,
            SessionId::new("session").unwrap(),
        );
        store.save_checkpoint(&checkpoint).unwrap();
        store.insert(&candidate("event"), detected, false).unwrap();

        store.clear_history().unwrap();

        assert!(store.records(None, 10).unwrap().is_empty());
        assert_eq!(store.ui_preferences().unwrap(), preferences);
        assert_eq!(
            store
                .checkpoint(AgentKind::Codex, &checkpoint.session_id)
                .unwrap(),
            Some(checkpoint)
        );
        assert!(store
            .insert(&candidate("event"), detected.saturating_add(1), true)
            .unwrap()
            .is_none());
        let next = store
            .insert(&candidate("new-event"), detected.saturating_add(2), false)
            .unwrap()
            .unwrap();
        assert_eq!(next.id, 2, "clearing history does not reuse durable ids");
    }

    /// Two processes share this directory, and both used to write the same
    /// `state.json.tmp` before renaming it. One writer's `fs::write` then
    /// truncated the file the other was about to rename over good state --
    /// which is how a 1162-record store became a 2-record store. Same-process
    /// stand-in for that race: a temp file left behind by another writer must
    /// not be the one this writer renames.
    #[test]
    fn a_write_does_not_reuse_another_writers_temp_file() {
        let scratch = Scratch::new();
        let store = FileNotificationStore::at(scratch.0.clone());
        store
            .save_settings(&NotificationSettings::default())
            .expect("first write");

        let stale = scratch.0.join("state.json.tmp");
        fs::write(&stale, b"{ truncated").expect("plant a stale temp file");

        store
            .insert(&candidate("key"), 100, false)
            .expect("second write");

        let settings = store.settings().expect("state is still readable");
        assert_eq!(settings, NotificationSettings::default());
        assert!(
            fs::read(&stale).is_ok_and(|bytes| bytes == b"{ truncated"),
            "the stale temp file was reused instead of being left alone"
        );
    }

    #[test]
    fn two_stores_on_one_folder_see_each_others_changes() {
        let scratch = Scratch::new();
        let ours = FileNotificationStore::at(&scratch.0);
        let theirs = FileNotificationStore::at(&scratch.0);
        let now = now_ms();
        assert!(ours.records(None, 10).unwrap().is_empty());
        for round in 0..5 {
            let mine = candidate(&format!("ours-{round}"));
            let other = candidate(&format!("theirs-{round}"));
            assert!(ours.insert(&mine, now, false).unwrap().is_some());
            assert!(theirs.insert(&mine, now, false).unwrap().is_none());
            assert!(theirs.insert(&other, now, false).unwrap().is_some());
            assert!(ours.insert(&other, now, false).unwrap().is_none());
        }
        assert_eq!(ours.records(None, 20).unwrap().len(), 10);
        fs::remove_file(ours.state_path()).unwrap();
        assert!(ours.records(None, 20).unwrap().is_empty());
    }

    #[test]
    fn reading_neither_parses_an_unchanged_file_again_nor_writes_it() {
        let scratch = Scratch::new();
        let store = FileNotificationStore::at(&scratch.0);
        let expired = now_ms() - RETENTION_MS - 60_000;
        store
            .insert(&candidate("event"), now_ms(), false)
            .unwrap()
            .unwrap();

        // Unreadable contents under the same size and time: only a store that
        // still trusts what it holds can answer, and it must not write either.
        let path = store.state_path();
        let modified = fs::metadata(&path).unwrap().modified().unwrap();
        let good = fs::read(&path).unwrap();
        let replace = |bytes: &[u8], time| {
            fs::write(&path, bytes).unwrap();
            let file = fs::OpenOptions::new().write(true).open(&path).unwrap();
            file.set_modified(time).unwrap();
        };
        replace(&vec![b'!'; good.len()], modified);
        assert_eq!(store.records(None, 10).unwrap().len(), 1);
        assert!(!store.settings().unwrap().enabled);
        assert_eq!(fs::read(&path).unwrap(), vec![b'!'; good.len()]);
        assert!(FileNotificationStore::at(&scratch.0).settings().is_err());

        // Expired records are still removed from disk by a listing.
        replace(&good, modified + std::time::Duration::from_secs(1));
        store
            .mutate(|state| {
                state.records[0].detected_at_ms = now_ms();
                Ok(())
            })
            .unwrap();
        let mut state = store.read_unlocked().unwrap();
        state.records[0].detected_at_ms = expired;
        store.write_unlocked(&state).unwrap();
        assert!(store.records(None, 10).unwrap().is_empty());
        assert!(store.read_unlocked().unwrap().records.is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn a_replacement_of_the_same_size_and_time_is_noticed() {
        let scratch = Scratch::new();
        let ours = FileNotificationStore::at(&scratch.0);
        ours.insert(&candidate("event"), now_ms(), false).unwrap();
        let path = ours.state_path();
        let before = fs::metadata(&path).unwrap();

        let mut state = ours.read_unlocked().unwrap();
        state.records[0].candidate.title = "Context COMPACTED".into();
        ours.write_unlocked(&state).unwrap();
        fs::OpenOptions::new()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(before.modified().unwrap())
            .unwrap();
        assert_eq!(fs::metadata(&path).unwrap().len(), before.len());

        let seen = ours.records(None, 10).unwrap();
        assert_eq!(seen[0].candidate.title, "Context COMPACTED");
    }

    #[test]
    fn a_failed_change_leaves_nothing_behind() {
        let scratch = Scratch::new();
        let store = FileNotificationStore::at(&scratch.0);
        store.insert(&candidate("event"), now_ms(), false).unwrap();
        let failed: PortResult<()> = store.mutate(|state| {
            state.records.clear();
            Err(PortError::NotFound("nothing".into()))
        });
        assert!(failed.is_err());
        assert_eq!(store.records(None, 10).unwrap().len(), 1);
    }

    #[test]
    fn pruning_keeps_only_thirty_days_and_the_latest_two_thousand_records() {
        let mut state = StoredNotifications {
            records: (1..=2_010)
                .map(|id| NotificationRecord {
                    id,
                    detected_at_ms: if id == 1 { 1 } else { RETENTION_MS + id },
                    catch_up: false,
                    candidate: candidate(&format!("event-{id}")),
                    read_at_ms: None,
                    dismissed_at_ms: None,
                    os_delivery: OsDeliveryStatus::NotRequested,
                })
                .collect(),
            ..StoredNotifications::default()
        };

        prune_records(&mut state, RETENTION_MS * 2);

        assert_eq!(state.records.len(), MAX_VISIBLE_RECORDS);
        assert_eq!(state.records.first().map(|record| record.id), Some(11));
        assert_eq!(state.records.last().map(|record| record.id), Some(2_010));
    }
}
