//! Sessions and the command round trip between agents and side panels.
//!
//! A session is owned by one side panel (its `secret`) and reachable by agents
//! through its `link` token. An agent call becomes a `Command` pushed onto the
//! panel's Subscribe stream; the panel's `Complete` resolves it.

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use bytes::Bytes;
use connectrpc::ConnectError;
use tokio::sync::{mpsc, oneshot};

use crate::proto::annotator::v1::{Command, Snip, command::Action, complete_request::Result as Outcome};
use crate::token;

/// How long an agent waits for the panel to answer one command.
const COMMAND_TIMEOUT: Duration = Duration::from_secs(60);
/// How long a session survives without a panel stream (reloads, network blips).
const DETACHED_GRACE: Duration = Duration::from_secs(60);
const MAX_SESSIONS: usize = 1000;
/// Screenshots kept per session; older ones stop resolving.
const MAX_SHOTS: usize = 50;
/// Screenshot bytes kept across all sessions; the oldest go first. Bounds RAM
/// on a public server where anyone can open sessions.
const MAX_SHOT_BYTES: usize = 512 * 1024 * 1024;

#[derive(Default)]
pub struct Hub {
    state: Mutex<State>,
}

#[derive(Default)]
struct State {
    /// By panel secret.
    sessions: HashMap<String, Session>,
    /// Link token -> panel secret.
    links: HashMap<String, String>,
    next_generation: u64,
    /// Every stored screenshot, oldest first, as (panel secret, shot id).
    shot_order: VecDeque<(String, String)>,
    shot_bytes: usize,
}

impl State {
    /// Drops one screenshot everywhere it is tracked.
    fn drop_shot(&mut self, secret: &str, id: &str) {
        self.shot_order.retain(|(owner, shot_id)| !(owner == secret && shot_id == id));
        let Some(session) = self.sessions.get_mut(secret) else { return };
        if let Some(index) = session.shots.iter().position(|(shot_id, _)| shot_id == id)
            && let Some((_, png)) = session.shots.remove(index)
        {
            self.shot_bytes -= png.len();
        }
    }

    fn drop_session(&mut self, secret: &str) {
        if let Some(session) = self.sessions.remove(secret) {
            self.links.remove(&session.link);
            self.shot_bytes -= session.shots.iter().map(|(_, png)| png.len()).sum::<usize>();
            self.shot_order.retain(|(owner, _)| owner != secret);
        }
    }
}

struct Session {
    link: String,
    snips: Vec<Snip>,
    panel: Option<Panel>,
    /// Set while no panel stream is attached; the reaper drops the session past the grace.
    detached_since: Option<Instant>,
    pending: HashMap<String, oneshot::Sender<Outcome>>,
    shots: VecDeque<(String, Bytes)>,
    next_id: u64,
}

struct Panel {
    generation: u64,
    commands: mpsc::Sender<Command>,
}

/// Detaches the panel when its Subscribe stream is dropped, unless a newer
/// stream has replaced it.
pub struct PanelGuard {
    hub: Arc<Hub>,
    secret: String,
    generation: u64,
}

impl Drop for PanelGuard {
    fn drop(&mut self) {
        let Ok(mut state) = self.hub.state.lock() else { return };
        let Some(session) = state.sessions.get_mut(&self.secret) else { return };
        if session.panel.as_ref().is_some_and(|p| p.generation == self.generation) {
            session.panel = None;
            session.detached_since = Some(Instant::now());
            // Dropping the senders fails every waiting agent call with `unavailable`.
            session.pending.clear();
        }
    }
}

pub struct SessionView {
    pub panel_connected: bool,
    pub snips: Vec<Snip>,
}

impl Hub {
    fn lock(&self) -> Result<MutexGuard<'_, State>, ConnectError> {
        self.state.lock().map_err(|_| ConnectError::internal("hub state poisoned"))
    }

    /// Returns `(panel_secret, link_token)`.
    pub fn open_session(&self) -> Result<(String, String), ConnectError> {
        let secret = token::generate()?;
        let link = token::generate()?;
        let mut state = self.lock()?;
        if state.sessions.len() >= MAX_SESSIONS {
            return Err(ConnectError::resource_exhausted("too many open sessions"));
        }
        state.links.insert(link.clone(), secret.clone());
        state.sessions.insert(
            secret.clone(),
            Session {
                link: link.clone(),
                snips: Vec::new(),
                panel: None,
                detached_since: Some(Instant::now()),
                pending: HashMap::new(),
                shots: VecDeque::new(),
                next_id: 0,
            },
        );
        Ok((secret, link))
    }

    /// Attaches a panel stream, replacing any earlier one for the session.
    pub fn subscribe(self: &Arc<Self>, secret: &str) -> Result<(mpsc::Receiver<Command>, PanelGuard), ConnectError> {
        let (tx, rx) = mpsc::channel(32);
        let mut state = self.lock()?;
        state.next_generation += 1;
        let generation = state.next_generation;
        let session = session_mut(&mut state, secret)?;
        session.panel = Some(Panel { generation, commands: tx });
        session.detached_since = None;
        let guard = PanelGuard { hub: Arc::clone(self), secret: secret.to_owned(), generation };
        Ok((rx, guard))
    }

    pub fn complete(&self, secret: &str, command_id: &str, outcome: Outcome) -> Result<(), ConnectError> {
        let mut state = self.lock()?;
        let waiter = session_mut(&mut state, secret)?
            .pending
            .remove(command_id)
            .ok_or_else(|| ConnectError::not_found("no pending command with that id"))?;
        // The agent may have timed out meanwhile; nothing left to tell it.
        let _ = waiter.send(outcome);
        Ok(())
    }

    pub fn put_snips(&self, secret: &str, snips: Vec<Snip>) -> Result<(), ConnectError> {
        let mut state = self.lock()?;
        session_mut(&mut state, secret)?.snips = snips;
        Ok(())
    }

    /// Replaces the link token; the old link and its screenshot URLs stop working.
    pub fn rotate_link(&self, secret: &str) -> Result<String, ConnectError> {
        let link = token::generate()?;
        let mut state = self.lock()?;
        let session = session_mut(&mut state, secret)?;
        let old = std::mem::replace(&mut session.link, link.clone());
        state.links.remove(&old);
        state.links.insert(link.clone(), secret.to_owned());
        Ok(link)
    }

    pub fn view(&self, link: &str) -> Result<SessionView, ConnectError> {
        let mut state = self.lock()?;
        let session = session_by_link(&mut state, link)?;
        Ok(SessionView { panel_connected: session.panel.is_some(), snips: session.snips.clone() })
    }

    /// Sends one command to the session's panel and waits for its outcome.
    pub async fn dispatch(&self, link: &str, action: Action) -> Result<Outcome, ConnectError> {
        let (command_id, commands, waiter) = {
            let mut state = self.lock()?;
            let session = session_by_link(&mut state, link)?;
            let commands = session
                .panel
                .as_ref()
                .map(|p| p.commands.clone())
                .ok_or_else(|| ConnectError::unavailable("the side panel is closed"))?;
            session.next_id += 1;
            let command_id = format!("c{}", session.next_id);
            let (tx, rx) = oneshot::channel();
            session.pending.insert(command_id.clone(), tx);
            (command_id, commands, rx)
        };

        let command = Command { id: command_id.clone(), action: Some(action), ..Default::default() };
        if commands.send(command).await.is_err() {
            self.forget(link, &command_id);
            return Err(ConnectError::unavailable("the side panel is closed"));
        }

        match tokio::time::timeout(COMMAND_TIMEOUT, waiter).await {
            Err(_) => {
                self.forget(link, &command_id);
                Err(ConnectError::deadline_exceeded("the side panel did not answer in time"))
            }
            Ok(Err(_)) => Err(ConnectError::unavailable("the side panel closed before answering")),
            Ok(Ok(Outcome::Error(message))) => Err(ConnectError::unknown(message)),
            Ok(Ok(outcome)) => Ok(outcome),
        }
    }

    fn forget(&self, link: &str, command_id: &str) {
        if let Ok(mut state) = self.lock()
            && let Ok(session) = session_by_link(&mut state, link)
        {
            session.pending.remove(command_id);
        }
    }

    /// Stores a PNG and returns its id.
    pub fn store_shot(&self, link: &str, png: Bytes) -> Result<String, ConnectError> {
        let id = token::generate()?;
        let mut state = self.lock()?;
        let secret = state
            .links
            .get(link)
            .cloned()
            .ok_or_else(|| ConnectError::unauthenticated("unknown or revoked link"))?;
        let session = session_mut(&mut state, &secret)?;
        let size = png.len();
        session.shots.push_back((id.clone(), png));
        let over_limit = session.shots.len() > MAX_SHOTS;
        let oldest = session.shots.front().map(|(id, _)| id.clone()).filter(|_| over_limit);
        state.shot_bytes += size;
        state.shot_order.push_back((secret.clone(), id.clone()));
        if let Some(oldest) = oldest {
            state.drop_shot(&secret, &oldest);
        }
        while state.shot_bytes > MAX_SHOT_BYTES {
            let Some((owner, shot_id)) = state.shot_order.front().cloned() else { break };
            state.drop_shot(&owner, &shot_id);
        }
        Ok(id)
    }

    pub fn shot(&self, link: &str, id: &str) -> Option<Bytes> {
        let mut state = self.lock().ok()?;
        let session = session_by_link(&mut state, link).ok()?;
        session.shots.iter().find(|(shot_id, _)| shot_id == id).map(|(_, png)| png.clone())
    }

    pub fn has_link(&self, link: &str) -> bool {
        self.lock().is_ok_and(|state| state.links.contains_key(link))
    }

    /// Drops sessions whose panel has been gone longer than the grace.
    pub fn reap(&self) {
        let Ok(mut state) = self.lock() else { return };
        let now = Instant::now();
        let expired: Vec<String> = state
            .sessions
            .iter()
            .filter(|(_, s)| s.detached_since.is_some_and(|t| now.duration_since(t) > DETACHED_GRACE))
            .map(|(secret, _)| secret.clone())
            .collect();
        for secret in expired {
            state.drop_session(&secret);
        }
    }
}

fn session_mut<'a>(state: &'a mut State, secret: &str) -> Result<&'a mut Session, ConnectError> {
    state
        .sessions
        .get_mut(secret)
        .ok_or_else(|| ConnectError::unauthenticated("unknown or expired session"))
}

fn session_by_link<'a>(state: &'a mut State, link: &str) -> Result<&'a mut Session, ConnectError> {
    let secret = state
        .links
        .get(link)
        .ok_or_else(|| ConnectError::unauthenticated("unknown or revoked link"))?;
    state
        .sessions
        .get_mut(secret)
        .ok_or_else(|| ConnectError::unauthenticated("unknown or revoked link"))
}
