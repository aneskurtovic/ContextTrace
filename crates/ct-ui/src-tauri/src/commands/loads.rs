//! Which sessions are being loaded, and which changed since a load began.

use super::SessionKey;
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

/// One session's load state.
///
/// Opening a session asks for its details and its context at the same moment.
/// Without a gate both parse and calibrate it, which doubles the slowest part
/// of the command.
#[derive(Default)]
pub(super) struct SessionLoad {
    plain: Mutex<()>,
    analyzed: Mutex<()>,
    revision: AtomicU64,
}

impl SessionLoad {
    /// Wait for a load of the same depth already under way.
    ///
    /// The depths have separate gates because content analysis is many times
    /// slower: opening a session must not wait for the notification monitor
    /// to finish analysing it.
    pub(super) fn gate(&self, analyzed: bool) -> MutexGuard<'_, ()> {
        let gate = if analyzed {
            &self.analyzed
        } else {
            &self.plain
        };
        gate.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Changes whenever the session's cached results stop being current.
    /// Read before loading, and compared before the result is remembered.
    pub(super) fn revision(&self) -> u64 {
        self.revision.load(Ordering::Acquire)
    }
}

/// Entries are a few words each and are kept for the life of the process, so
/// a load always meets the same entry its invalidation will.
#[derive(Default)]
pub(super) struct SessionLoads(Mutex<HashMap<SessionKey, Arc<SessionLoad>>>);

impl SessionLoads {
    fn entries(&self) -> MutexGuard<'_, HashMap<SessionKey, Arc<SessionLoad>>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub(super) fn of(&self, key: &SessionKey) -> Arc<SessionLoad> {
        Arc::clone(self.entries().entry(key.clone()).or_default())
    }

    /// Call before removing the cached results: a load that finishes in
    /// between is then either refused or removed, never left behind.
    pub(super) fn invalidate(&self, key: &SessionKey) {
        if let Some(load) = self.entries().get(key) {
            load.revision.fetch_add(1, Ordering::AcqRel);
        }
    }

    pub(super) fn invalidate_all(&self) {
        for load in self.entries().values() {
            load.revision.fetch_add(1, Ordering::AcqRel);
        }
    }
}
