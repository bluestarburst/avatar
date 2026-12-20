//! Deterministic spine decomposition.
//!
//! The caller supplies accepted nodes with their resolved reply and run registers.
//! Storage and signature verification precede this pure projection.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::replica_log::{write_canonical, LogError};

/// One admitted turn, keyed by its node id in the projection input.
pub struct SpineTurn {
    pub parents: Vec<String>,
    pub authored_clock: (u64, u16, String),
    /// The turn message, followed by its winning reply when present.
    pub messages: Vec<Value>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum ProjectionError {
    InvalidParents,
    InvalidMessage,
    InvalidDigest,
}

struct Graph<'a> {
    genesis: &'a str,
    turns: &'a BTreeMap<String, SpineTurn>,
    children: HashMap<&'a str, Vec<&'a str>>,
    order: Vec<&'a str>,
    orphans: Vec<&'a str>,
    first_ordinals: HashMap<&'a str, usize>,
}

impl<'a> Graph<'a> {
    fn key(&self, id: &'a str) -> (&'a (u64, u16, String), &'a str) {
        (&self.turns[id].authored_clock, id)
    }

    fn build(
        genesis: &'a str,
        turns: &'a BTreeMap<String, SpineTurn>,
    ) -> Result<Self, ProjectionError> {
        let mut graph = Self {
            genesis,
            turns,
            children: HashMap::new(),
            order: Vec::new(),
            orphans: Vec::new(),
            first_ordinals: HashMap::new(),
        };
        let mut remaining = HashMap::new();
        for (id, turn) in turns {
            let parents: HashSet<_> = turn.parents.iter().map(String::as_str).collect();
            if id == genesis || parents.is_empty() || parents.len() != turn.parents.len() {
                return Err(ProjectionError::InvalidParents);
            }
            let mut unsatisfied = 0;
            for parent in parents {
                graph.children.entry(parent).or_default().push(id);
                unsatisfied += usize::from(turns.contains_key(parent));
            }
            remaining.insert(id.as_str(), unsatisfied);
        }
        let mut ready = BTreeSet::new();
        for (&node, &count) in &remaining {
            if count == 0 {
                ready.insert(graph.key(node));
            }
        }
        let mut missing_ancestry = HashSet::new();
        // Positions follow this one walk, so unrooted turns are numbered by when
        // they were written rather than after the rooted history.
        let mut next_ordinal = 1;
        while let Some((_, node)) = ready.pop_first() {
            if !graph.is_antichain(&graph.turns[node].parents) {
                // A late parent can expose an invalid join in already-signed history.
                // Keep that turn and its descendants out of the projection without
                // rejecting the missing parent or the rest of the signed stream.
                continue;
            }
            if graph.turns[node].parents.iter().any(|parent| {
                parent != genesis
                    && (!turns.contains_key(parent) || missing_ancestry.contains(parent.as_str()))
            }) {
                missing_ancestry.insert(node);
                graph.orphans.push(node);
            } else {
                graph.order.push(node);
            }
            graph.first_ordinals.insert(node, next_ordinal);
            next_ordinal += turns[node].messages.len();
            for &child in graph.children.get(node).into_iter().flatten() {
                let count = remaining
                    .get_mut(child)
                    .expect("all children have a parent count");
                *count -= 1;
                if *count == 0 {
                    ready.insert(graph.key(child));
                }
            }
        }
        Ok(graph)
    }

    fn is_antichain(&self, parents: &[String]) -> bool {
        if parents.len() == 1 {
            return true;
        }
        let roots: HashSet<_> = parents.iter().map(String::as_str).collect();
        let mut seen = HashSet::new();
        let mut stack: Vec<_> = parents
            .iter()
            .filter_map(|id| self.turns.get(id))
            .flat_map(|turn| turn.parents.iter().map(String::as_str))
            .collect();
        while let Some(id) = stack.pop() {
            if roots.contains(id) {
                return false;
            }
            if seen.insert(id) {
                if let Some(turn) = self.turns.get(id) {
                    stack.extend(turn.parents.iter().map(String::as_str));
                }
            }
        }
        true
    }

    fn last_message_id(&self, node: &str) -> Value {
        self.turns
            .get(node)
            .and_then(|turn| turn.messages.last())
            .map_or(Value::Null, |message| message["messageId"].clone())
    }

    fn emit_turn(&self, node: &str) -> impl Iterator<Item = Value> + '_ {
        let mut items = Vec::new();
        for (index, mut message) in self.turns[node].messages.iter().cloned().enumerate() {
            settle_message(&mut message);
            message["displayOrdinal"] = json!(self.first_ordinals[node] + index);
            items.push(json!({
                "kind": "message",
                "key": format!("msg:{}", message["messageId"].as_str().unwrap_or_default()),
                "message": message,
            }));
        }
        items.into_iter()
    }

    fn linearize(&self, nodes: &[&'a str], entry: &'a str, exit: Option<&'a str>) -> Vec<Value> {
        let region: HashSet<_> = nodes.iter().copied().collect();
        let mut position = HashMap::new();
        for (index, &node) in nodes.iter().enumerate() {
            position.insert(node, index);
        }
        // Post-dominators form a tree rooted at the virtual exit. Each node's
        // immediate post-dominator is the first common ancestor of its children
        // in that tree. Process in reverse topological order.
        let sink = nodes.len();
        let mut immediate = vec![sink; sink + 1];
        for (index, &node) in nodes.iter().enumerate().rev() {
            let children = self
                .children
                .get(node)
                .into_iter()
                .flatten()
                .filter_map(|child| position.get(child).copied());
            immediate[index] = children
                .reduce(|left, right| meet(left, right, &immediate))
                .unwrap_or(sink);
        }
        let mut next = nodes
            .iter()
            .enumerate()
            .filter_map(|(index, node)| {
                self.turns[*node]
                    .parents
                    .iter()
                    .all(|parent| !region.contains(parent.as_str()))
                    .then_some(index)
            })
            .reduce(|left, right| meet(left, right, &immediate))
            .unwrap_or(sink);
        let mut result = Vec::new();
        let mut fork = entry;
        let mut start = 0;
        loop {
            let rejoin = nodes.get(next).copied().or(exit);
            if start < next {
                result.push(self.divergence(&nodes[start..next], fork, rejoin));
            }
            if next == sink {
                break;
            }
            fork = nodes[next];
            result.extend(self.emit_turn(fork));
            start = next + 1;
            next = immediate[next];
        }
        result
    }

    fn divergence(&self, nodes: &[&'a str], fork: &'a str, rejoin: Option<&'a str>) -> Value {
        let region: HashSet<_> = nodes.iter().copied().collect();
        let mut component = HashMap::new();
        let mut count = 0;
        for &node in nodes {
            if component.contains_key(node) {
                continue;
            }
            let mut stack = vec![node];
            while let Some(current) = stack.pop() {
                if !region.contains(current) || component.contains_key(current) {
                    continue;
                }
                component.insert(current, count);
                stack.extend(self.turns[current].parents.iter().map(String::as_str));
                stack.extend(self.children.get(current).into_iter().flatten().copied());
            }
            count += 1;
        }
        let cross_linked = count == 1;
        let mut groups: Vec<Vec<&str>>;
        if cross_linked {
            // Propagate the earliest entrance that reaches a node. The
            // resulting grouping is independent of the order of ingestion.
            let mut owner = HashMap::new();
            let mut by_entrance = BTreeMap::<_, Vec<_>>::new();
            for &node in nodes {
                let entrance = self.turns[node]
                    .parents
                    .iter()
                    .filter_map(|parent| owner.get(parent.as_str()).copied())
                    .min_by_key(|&parent| self.key(parent))
                    .unwrap_or(node);
                owner.insert(node, entrance);
                by_entrance
                    .entry(self.key(entrance))
                    .or_default()
                    .push(node);
            }
            groups = by_entrance.into_values().collect();
        } else {
            groups = vec![Vec::new(); count];
            for &node in nodes {
                groups[component[node]].push(node);
            }
            groups.sort_by_key(|group| group.iter().map(|node| self.key(node)).min());
        }
        let mut branches = Vec::new();
        let mut all_names = Vec::new();
        for group in groups {
            let branch_id = group
                .iter()
                .copied()
                .min_by_key(|&node| self.key(node))
                .unwrap_or(group[0]);
            let items = if cross_linked {
                group.iter().flat_map(|node| self.emit_turn(node)).collect()
            } else {
                self.linearize(&group, fork, rejoin)
            };
            let mut messages = Vec::new();
            collect_messages(&items, &mut messages);
            let mut devices = Vec::new();
            let mut names = Vec::new();
            for message in &messages {
                if let Some(id) = message["authorDeviceId"].as_str() {
                    if !devices.contains(&id) {
                        devices.push(id);
                        names.push(message["authorDeviceName"].as_str().unwrap_or(id));
                    }
                }
            }
            for &name in &names {
                if !all_names.contains(&name.to_owned()) {
                    all_names.push(name.to_owned());
                }
            }
            let label = if names.len() <= 2 {
                names.join(" + ")
            } else {
                format!("{} + {} + {} more", names[0], names[1], names.len() - 2)
            };
            let first = messages[0];
            let last = messages[messages.len() - 1];
            branches.push(json!({
                "branchId": branch_id, "label": label, "deviceIds": devices, "deviceNames": names,
                "range": {
                    "firstMessageId": first["messageId"], "lastMessageId": last["messageId"],
                    "firstAt": first["createdAt"], "lastAt": last["createdAt"],
                    "messageCount": messages.len(),
                },
                "items": items,
            }));
        }
        let first_at = branches
            .iter()
            .map(|branch| branch["range"]["firstAt"].as_str().unwrap_or_default())
            .min();
        let last_at = branches
            .iter()
            .map(|branch| branch["range"]["lastAt"].as_str().unwrap_or_default())
            .max();
        json!({
            "kind": "divergence", "key": format!("div:{fork}"),
            "divergence": {
                "divergenceId": fork, "forkNodeId": fork, "afterMessageId": self.last_message_id(fork),
                "rejoinNodeId": rejoin, "state": if rejoin.is_some() { "rejoined" } else { "open" },
                "crossLinked": cross_linked,
                "notice": {
                    "kind": "history_diverged", "branchCount": branches.len(), "deviceNames": all_names,
                    "firstDivergedAt": first_at, "lastDivergedAt": last_at,
                },
                "branches": branches,
            },
        })
    }
}

fn meet(mut left: usize, mut right: usize, parents: &[usize]) -> usize {
    while left != right {
        if left < right {
            left = parents[left];
        } else {
            right = parents[right];
        }
    }
    left
}

fn collect_messages<'a>(items: &'a [Value], messages: &mut Vec<&'a Value>) {
    for item in items {
        if item["kind"] == "message" {
            messages.push(&item["message"]);
        } else if let Some(branches) = item["divergence"]["branches"].as_array() {
            for branch in branches {
                if let Some(items) = branch["items"].as_array() {
                    collect_messages(items, messages);
                }
            }
        }
    }
}

fn digest_items(items: &[Value]) -> Vec<Value> {
    items
        .iter()
        .map(|item| {
            if item["kind"] == "message" {
                let message = &item["message"];
                json!([
                    "m",
                    message["messageId"],
                    message["status"],
                    message["runState"]
                ])
            } else {
                let div = &item["divergence"];
                let branches: Vec<_> = div["branches"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|branch| {
                        json!([
                            branch["branchId"],
                            digest_items(branch["items"].as_array().map_or(&[], Vec::as_slice))
                        ])
                    })
                    .collect();
                json!([
                    "d",
                    div["divergenceId"],
                    div["rejoinNodeId"],
                    div["crossLinked"],
                    branches
                ])
            }
        })
        .collect()
}

impl From<LogError> for ProjectionError {
    fn from(_: LogError) -> Self {
        Self::InvalidDigest
    }
}

/// Order of the turns whose ancestry reaches genesis.
pub fn canonical_order(
    genesis: &str,
    turns: &BTreeMap<String, SpineTurn>,
) -> Result<Vec<String>, ProjectionError> {
    Ok(Graph::build(genesis, turns)?.order.into_iter().map(str::to_owned).collect())
}

/// A reply that can no longer change has no part still being written. The
/// executor may have logged its last revision with a part left `streaming`;
/// that is a stale part, not work in progress, so the message's end state
/// (or its run's, when the message was left open) settles every part. Applied
/// whenever the projection is built, so a stored one heals on its next rebuild.
fn settle_message(message: &mut Value) {
    let end = match message["status"].as_str() {
        Some(status @ ("final" | "cancelled" | "error")) => status.to_owned(),
        _ => match message["runState"].as_str() {
            Some("complete") => "final".to_owned(),
            Some("cancelled") => "cancelled".to_owned(),
            Some("error" | "interrupted") => "error".to_owned(),
            _ => return,
        },
    };
    if matches!(message["status"].as_str(), Some("queued" | "streaming")) {
        message["status"] = json!(end);
    }
    if let Some(parts) = message["parts"].as_array_mut() {
        for part in parts {
            if matches!(part["status"].as_str(), Some("streaming" | "pending")) {
                part["status"] = json!(end);
            }
        }
    }
}

/// Clear the run state of queued messages that can never run, so that no reader
/// counts them as active work.
pub fn settle_queued(items: &mut [Value], never_runs: &dyn Fn(&Value) -> bool) {
    for item in items {
        if item["kind"] == "message" {
            let message = &mut item["message"];
            if message["runState"] == "queued" && never_runs(message) {
                message["runState"] = Value::Null;
            }
        } else if let Some(branches) = item["divergence"]["branches"].as_array_mut() {
            for branch in branches {
                if let Some(items) = branch["items"].as_array_mut() {
                    settle_queued(items, never_runs);
                }
            }
        }
    }
}

/// The last position an item covers.
fn last_ordinal(item: &Value) -> u64 {
    let mut messages = Vec::new();
    collect_messages(std::slice::from_ref(item), &mut messages);
    messages.iter().filter_map(|message| message["displayOrdinal"].as_u64()).max().unwrap_or(0)
}

/// Project a spine and resolved messages into the shared transcript shape.
/// Turns with missing ancestry are shown on their own among the rooted history,
/// in time order, without inferring branches or execution lineage from the
/// missing edges. One written while a divergence was growing precedes it.
pub fn project(
    workspace: &str,
    conversation: &str,
    turns: &BTreeMap<String, SpineTurn>,
) -> Result<Value, ProjectionError> {
    project_removing(workspace, conversation, turns, &BTreeSet::new())
}

/// [`project`], leaving out the messages a `message_removed` named. The turns
/// stay in the spine, so later turns keep their parents; only what is shown changes.
pub fn project_removing(
    workspace: &str,
    conversation: &str,
    turns: &BTreeMap<String, SpineTurn>,
    removed: &BTreeSet<String>,
) -> Result<Value, ProjectionError> {
    let genesis = format!("genesis:{conversation}");
    let graph = Graph::build(&genesis, turns)?;
    for turn in turns.values() {
        if turn.messages.is_empty()
            || turn.messages.iter().any(|message| {
                message["messageId"].as_str().is_none() || message["createdAt"].as_str().is_none()
            })
        {
            return Err(ProjectionError::InvalidMessage);
        }
    }
    let pending = turns.len() - graph.order.len();
    let mut items = graph.linearize(&graph.order, graph.genesis, None);
    let mut orphans: Vec<_> = graph.orphans.iter().flat_map(|node| graph.emit_turn(node)).collect();
    // Without that history they cannot be admitted, so none is waiting to run.
    settle_queued(&mut orphans, &|_| true);
    items.extend(orphans);
    items.sort_by_key(last_ordinal);
    if !removed.is_empty() {
        items = without_removed(items, removed);
    }
    let mut canonical = String::new();
    write_canonical(
        &json!({"c": conversation, "w": workspace, "i": digest_items(&items)}),
        &mut canonical,
    )?;
    let mut transcript = json!({
        "contract": "assistant.replicated-transcript/1",
        "conversationId": conversation, "accountWorkspaceId": workspace,
        "projectionDigest": format!("{:x}", Sha256::digest(canonical.as_bytes())),
        "completeness": if pending == 0 { "complete" } else { "incomplete" },
        "pendingParentCount": pending, "items": items,
    });
    if !removed.is_empty() {
        transcript["removedMessageIds"] = json!(removed);
    }
    Ok(transcript)
}

fn without_removed(items: Vec<Value>, removed: &BTreeSet<String>) -> Vec<Value> {
    items
        .into_iter()
        .filter_map(|mut item| {
            if item["kind"] == "message" {
                let id = item["message"]["messageId"].as_str().unwrap_or_default();
                return (!removed.contains(id)).then_some(item);
            }
            let branches = item["divergence"]["branches"].as_array_mut()?;
            for branch in branches.iter_mut() {
                let kept = without_removed(
                    branch["items"].as_array_mut().map(std::mem::take).unwrap_or_default(),
                    removed,
                );
                branch["items"] = Value::Array(kept);
            }
            branches.retain(|branch| branch["items"].as_array().is_some_and(|items| !items.is_empty()));
            (!branches.is_empty()).then_some(item)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read_turns(
        items: &[Value],
        mut parent: String,
        turns: &mut BTreeMap<String, SpineTurn>,
    ) -> String {
        let mut heads = Vec::new();
        for item in items {
            if item["kind"] == "divergence" {
                for branch in item["divergence"]["branches"].as_array().unwrap() {
                    heads.push(read_turns(
                        branch["items"].as_array().unwrap(),
                        parent.clone(),
                        turns,
                    ));
                }
                continue;
            }
            let message = &item["message"];
            let id = message["nodeId"].as_str().unwrap();
            if message["role"] == "assistant" {
                turns.get_mut(id).unwrap().messages.push(message.clone());
                continue;
            }
            let timestamp =
                chrono::DateTime::parse_from_rfc3339(message["createdAt"].as_str().unwrap())
                    .unwrap()
                    .timestamp_millis() as u64;
            turns.insert(
                id.to_owned(),
                SpineTurn {
                    parents: if heads.is_empty() {
                        vec![parent.clone()]
                    } else {
                        std::mem::take(&mut heads)
                    },
                    authored_clock: (
                        timestamp,
                        0,
                        message["authorDeviceId"].as_str().unwrap().into(),
                    ),
                    messages: vec![message.clone()],
                },
            );
            parent = id.to_owned();
        }
        parent
    }

    #[test]
    fn projection_matches_all_accepted_fixtures() {
        for fixture in [
            include_str!("../../../packages/core/tests/fixtures/replicated-transcript/single.json"),
            include_str!("../../../packages/core/tests/fixtures/replicated-transcript/diverged.json"),
            include_str!("../../../packages/core/tests/fixtures/replicated-transcript/converged.json"),
        ] {
            let expected: Value = serde_json::from_str(fixture).unwrap();
            let workspace = expected["accountWorkspaceId"].as_str().unwrap();
            let conversation = expected["conversationId"].as_str().unwrap();
            let mut turns = BTreeMap::new();
            read_turns(
                expected["items"].as_array().unwrap(),
                format!("genesis:{conversation}"),
                &mut turns,
            );
            assert_eq!(project(workspace, conversation, &turns).unwrap(), expected);
        }
    }

    #[test]
    fn cross_linked_child_has_a_later_ordinal_than_both_parents() {
        let mut turns = BTreeMap::new();
        for (id, parents, wall_ms) in [
            ("a", vec!["genesis:chat"], 1),
            ("b", vec!["genesis:chat"], 2),
            ("merged", vec!["a", "b"], 0),
            ("other", vec!["b"], 3),
        ] {
            turns.insert(
                id.into(),
                SpineTurn {
                    parents: parents.into_iter().map(str::to_owned).collect(),
                    authored_clock: (wall_ms, 0, id.into()),
                    messages: vec![json!({
                        "messageId": id,
                        "createdAt": "1970-01-01T00:00:00.000Z",
                    })],
                },
            );
        }

        let projection = project("workspace", "chat", &turns).unwrap();
        let items = projection["items"].as_array().unwrap();
        assert_eq!(items[0]["divergence"]["crossLinked"], true);
        let mut messages = Vec::new();
        collect_messages(items, &mut messages);
        messages.sort_by_key(|message| message["displayOrdinal"].as_u64().unwrap());
        let ids: Vec<_> = messages
            .iter()
            .map(|message| message["messageId"].as_str().unwrap())
            .collect();
        assert_eq!(ids, ["a", "b", "merged", "other"]);
    }

    #[test]
    fn turns_with_missing_ancestry_sit_in_time_order_among_the_rest() {
        let mut turns = BTreeMap::new();
        let mut add = |id: &str, parent: &str, wall_ms: u64, replies: usize| {
            let message = |id: String| json!({"messageId": id, "createdAt": "1970-01-01T00:00:00.000Z"});
            let mut messages = vec![message(id.into())];
            messages.extend((0..replies).map(|_| message(format!("{id}:reply"))));
            turns.insert(
                id.to_owned(),
                SpineTurn { parents: vec![parent.into()], authored_clock: (wall_ms, 0, id.into()), messages },
            );
        };
        add("first", "genesis:chat", 1, 1);
        add("old-orphan", "missing", 2, 0);
        add("second", "first", 3, 1);
        // An open divergence: two continuations of "second", with an orphan written between them.
        add("left", "second", 4, 0);
        add("mid-orphan", "missing", 5, 0);
        add("right", "second", 6, 0);
        add("new-orphan", "missing", 7, 0);

        let projection = project("workspace", "chat", &turns).unwrap();
        let items = projection["items"].as_array().unwrap();
        let shown: Vec<_> = items
            .iter()
            .map(|item| item["message"]["messageId"].as_str().unwrap_or("divergence"))
            .collect();
        assert_eq!(
            shown,
            ["first", "first:reply", "old-orphan", "second", "second:reply", "mid-orphan", "divergence", "new-orphan"]
        );
        assert_eq!(items[2]["message"]["displayOrdinal"], 3);
        assert_eq!(items[3]["message"]["displayOrdinal"], 4);
        assert_eq!(projection["pendingParentCount"], 3);
    }

    #[test]
    fn late_parent_projects_even_when_it_exposes_an_invalid_join() {
        let mut turns = BTreeMap::new();
        let make_turn = |id: &str, parents: Vec<String>| SpineTurn {
            parents,
            authored_clock: (0, 0, "device".into()),
            messages: vec![json!({"messageId": id, "createdAt": "1970-01-01T00:00:00.000Z"})],
        };
        turns.insert(
            "child".into(),
            make_turn("child", vec!["parent".into(), "genesis:chat".into()]),
        );
        let waiting = project("workspace", "chat", &turns).unwrap();
        assert_eq!(waiting["pendingParentCount"], 1);
        assert_eq!(waiting["items"][0]["message"]["messageId"], "child");
        turns.insert(
            "parent".into(),
            make_turn("parent", vec!["genesis:chat".into()]),
        );
        turns.insert("descendant".into(), make_turn("descendant", vec!["child".into()]));
        let incomplete = project("workspace", "chat", &turns).unwrap();
        assert_eq!(incomplete["pendingParentCount"], 2);
        let mut messages = Vec::new();
        collect_messages(incomplete["items"].as_array().unwrap(), &mut messages);
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0]["messageId"], "parent");
    }
}
