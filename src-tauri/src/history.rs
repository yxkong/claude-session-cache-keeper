use crate::{
    bridge::{read_json, valid_id, valid_model_id, Result},
    pricing::{self, Usage},
};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::PathBuf,
    time::SystemTime,
};

fn ttl() -> u64 {
    crate::bridge::policy_contract()["ttlMs"]
        .as_u64()
        .expect("generated TTL")
}
type Cached = (u64, Option<SystemTime>, u64, Option<SystemTime>, Value);
#[derive(Default)]
pub struct HistoryRepository {
    files: HashMap<PathBuf, Cached>,
    pub incomplete: bool,
}
pub fn session_key(project: &str, session: &str) -> String {
    json!([project, session]).to_string()
}
fn safe_count(v: &Value) -> bool {
    v.as_u64().is_some_and(|n| n <= 9_007_199_254_740_991)
}
pub fn valid_event(v: &Value, id: &str) -> bool {
    v["schema"] == 1
        && v["id"] == id
        && valid_id(id)
        && v["connectionId"].as_str().is_some_and(valid_id)
        && v["sessionId"].as_str().is_some_and(valid_id)
        && ["project", "title"].iter().all(|k| {
            v[k].as_str()
                .is_some_and(|s| s.len() <= 4096 && !s.chars().any(char::is_control))
        })
        && valid_model_id(&v["model"])
        && valid_model_id(&v["configuredModel"])
        && safe_count(&v["at"])
        && safe_count(&v["sequence"])
        && v["sequence"]
            .as_u64()
            .is_some_and(|n| id == format!("{}_{n}", v["connectionId"].as_str().unwrap_or("")))
        && v["kind"].as_str().is_some_and(|k| {
            [
                "start",
                "end",
                "request",
                "keepalive-start",
                "keepalive-result",
                "cache-reset",
            ]
            .contains(&k)
        })
        && v.get("usage").is_none_or(|u| {
            u.is_null()
                || (["input", "read", "write", "output"]
                    .iter()
                    .all(|k| safe_count(&u[k]))
                    && ["write5m", "write1h"]
                        .iter()
                        .all(|k| u.get(*k).is_none_or(|v| v.is_null() || safe_count(v)))
                    && u["write5m"]
                        .as_u64()
                        .unwrap_or(0)
                        .saturating_add(u["write1h"].as_u64().unwrap_or(0))
                        <= u["write"].as_u64().unwrap_or(0))
        })
        && (!matches!(
            v["kind"].as_str(),
            Some("keepalive-start" | "keepalive-result")
        ) || v["requestId"].as_str().is_some_and(valid_id))
        && (v["kind"] != "keepalive-result"
            || ["hit", "miss", "error", "unknown", "cancelled"]
                .iter()
                .any(|k| v["status"] == *k))
}
impl HistoryRepository {
    pub fn refresh(&mut self, roots: &[PathBuf]) {
        self.incomplete = false;
        let mut seen = HashSet::new();
        for root in roots {
            let directory = root.join("history");
            let entries = match fs::read_dir(&directory) {
                Ok(v) => v,
                Err(e) => {
                    if e.kind() != std::io::ErrorKind::NotFound {
                        self.incomplete = true;
                    }
                    continue;
                }
            };
            for entry in entries.flatten() {
                let path = entry.path();
                if path.extension().and_then(|s| s.to_str()) != Some("json") {
                    continue;
                }
                let Some(id) = path.file_stem().and_then(|s| s.to_str()) else {
                    continue;
                };
                seen.insert(path.clone());
                let Ok(meta) = fs::symlink_metadata(&path) else {
                    self.incomplete = true;
                    continue;
                };
                if !meta.is_file() || meta.len() > 32_000 {
                    self.incomplete = true;
                    self.files.remove(&path);
                    continue;
                }
                let modified = meta.modified().ok();
                let marker = path.with_extension("commit");
                let marker_meta = fs::symlink_metadata(&marker).ok().filter(|m| m.is_file());
                if marker_meta.is_none() {
                    self.incomplete = true;
                    self.files.remove(&path);
                    continue;
                }
                let marker_meta = marker_meta.unwrap();
                let marker_modified = marker_meta.modified().ok();
                if self.files.get(&path).is_some_and(|v| {
                    v.0 == meta.len()
                        && v.1 == modified
                        && v.2 == marker_meta.len()
                        && v.3 == marker_modified
                }) {
                    continue;
                }
                if !read_json(&marker, 512).is_ok_and(|v| v["id"] == id) {
                    self.incomplete = true;
                    self.files.remove(&path);
                    continue;
                }
                match read_json(&path, 32_000) {
                    Ok(value) if valid_event(&value, id) => {
                        self.files.insert(
                            path,
                            (
                                meta.len(),
                                modified,
                                marker_meta.len(),
                                marker_modified,
                                value,
                            ),
                        );
                    }
                    _ => {
                        self.incomplete = true;
                        self.files.remove(&path);
                    }
                }
            }
        }
        self.files.retain(|p, _| seen.contains(p));
        let mut sequences: HashMap<&str, Vec<u64>> = HashMap::new();
        for (_, _, _, _, event) in self.files.values() {
            sequences
                .entry(event["connectionId"].as_str().unwrap())
                .or_default()
                .push(event["sequence"].as_u64().unwrap());
        }
        for sequence in sequences.values_mut() {
            sequence.sort_unstable();
            sequence.dedup();
            if sequence.first() != Some(&1) || sequence.windows(2).any(|w| w[1] != w[0] + 1) {
                self.incomplete = true;
            }
        }
    }
    fn groups(&self) -> HashMap<String, Vec<Value>> {
        let mut groups: HashMap<String, Vec<Value>> = HashMap::new();
        let mut seen = HashSet::new();
        for (_, _, _, _, event) in self.files.values() {
            if !seen.insert(event["id"].as_str().unwrap().to_owned()) {
                continue;
            }
            groups
                .entry(session_key(
                    event["project"].as_str().unwrap(),
                    event["sessionId"].as_str().unwrap(),
                ))
                .or_default()
                .push(event.clone());
        }
        for events in groups.values_mut() {
            events.sort_by(|a, b| {
                a["at"]
                    .as_u64()
                    .cmp(&b["at"].as_u64())
                    .then_with(|| a["connectionId"].as_str().cmp(&b["connectionId"].as_str()))
                    .then_with(|| a["sequence"].as_u64().cmp(&b["sequence"].as_u64()))
            });
        }
        groups
    }
    pub fn summaries(&self, book: &Value) -> HashMap<String, Value> {
        self.groups()
            .into_iter()
            .map(|(key, events)| (key, summarize(&events, book, self.incomplete).0))
            .collect()
    }
    pub fn page(
        &self,
        project: &str,
        session: &str,
        before: Option<&str>,
        book: &Value,
    ) -> Result<Value> {
        if project.len() > 4096 || !valid_id(session) || before.is_some_and(|v| !valid_id(v)) {
            return Err("会话标识无效。".into());
        }
        let groups = self.groups();
        let events = groups
            .get(&session_key(project, session))
            .cloned()
            .unwrap_or_default();
        let (summary, decorated) = summarize(&events, book, self.incomplete);
        let mut descending: Vec<_> = decorated.into_iter().rev().collect();
        if let Some(cursor) = before {
            let index = descending
                .iter()
                .position(|v| v["id"] == cursor)
                .ok_or("历史分页位置已失效，请刷新。")?;
            descending = descending.into_iter().skip(index + 1).collect();
        }
        let more = descending.len() > 50;
        descending.truncate(50);
        let next = if more {
            descending.last().map(|v| v["id"].clone())
        } else {
            None
        };
        Ok(json!({"summary":summary,"events":descending,"nextCursor":next}))
    }
}
fn usage(event: &Value) -> Option<Usage> {
    serde_json::from_value(event["usage"].clone()).ok()
}
fn estimate(event: &Value, book: &Value, u: &Usage) -> Option<f64> {
    if u.context() == 0 && u.output == 0 {
        return Some(0.0);
    }
    pricing::profile(
        book,
        event["model"].as_str()?,
        event["configuredModel"].as_str()?,
    )
    .and_then(|p| pricing::cost(p, u))
}
pub fn summarize(events: &[Value], book: &Value, incomplete: bool) -> (Value, Vec<Value>) {
    let mut complete = !incomplete;
    let (mut hits, mut misses, mut failures, mut unknown, mut normal, mut cancelled) =
        (0u64, 0u64, 0u64, 0u64, 0u64, 0u64);
    let mut starts: HashMap<String, &Value> = HashMap::new();
    let mut results: HashMap<String, &Value> = HashMap::new();
    let mut total = Usage::default();
    let (mut paid, mut avoided) = (0.0, 0.0);
    let (mut cost_known, mut benefit_known) = (true, true);
    let mut main: Option<(u64, u64, String)> = None;
    let mut warm: Option<(u64, u64, String)> = None;
    let mut decorated = Vec::new();
    let mut hourly = false;
    let mut price_sources = HashMap::new();
    for event in events {
        if let Some(profile) = pricing::profile(
            book,
            event["model"].as_str().unwrap(),
            event["configuredModel"].as_str().unwrap(),
        ) {
            price_sources.insert(
                profile["model"].as_str().unwrap().to_owned(),
                profile.clone(),
            );
        }
        let mut row = event.clone();
        let at = event["at"].as_u64().unwrap();
        let model = event["model"].as_str().unwrap();
        match event["kind"].as_str().unwrap() {
            "cache-reset" => {
                main = None;
                warm = None;
            }
            "keepalive-start" => {
                starts
                    .entry(event["requestId"].as_str().unwrap().into())
                    .or_insert(event);
            }
            "keepalive-result" => {
                let request = event["requestId"].as_str().unwrap();
                if let Some(old) = results.insert(request.into(), event) {
                    if old["usage"] != event["usage"] || old["status"] != event["status"] {
                        complete = false;
                        cost_known = false;
                    }
                    continue;
                }
                if !starts.contains_key(request) {
                    complete = false;
                }
                match event["status"].as_str().unwrap() {
                    "hit" => hits += 1,
                    "miss" => misses += 1,
                    "error" => failures += 1,
                    "cancelled" => cancelled += 1,
                    _ => {
                        unknown += 1;
                        complete = false;
                        cost_known = false;
                    }
                }
                if let Some(u) = usage(event) {
                    hourly |= u.write_1h.unwrap_or(0) > 0;
                    total.input = total.input.saturating_add(u.input);
                    total.read = total.read.saturating_add(u.read);
                    total.write = total.write.saturating_add(u.write);
                    total.output = total.output.saturating_add(u.output);
                    let cost = estimate(event, book, &u);
                    row["costEstimate"] = json!(cost);
                    if let Some(c) = cost {
                        paid += c;
                    } else {
                        cost_known = false;
                    }
                    if event["status"] == "hit" && event["eligible"] == true {
                        warm = Some((at, u.read, model.into()));
                    } else {
                        warm = None;
                    }
                } else {
                    cost_known = false;
                    warm = None;
                }
            }
            "request" => {
                normal += 1;
                if let Some(u) = usage(event) {
                    hourly |= u.write_1h.unwrap_or(0) > 0;
                    row["costEstimate"] = json!(estimate(event, book, &u));
                    if let (
                        Some((previous, size, previous_model)),
                        Some((renewed, warm_size, warm_model)),
                    ) = (&main, &warm)
                    {
                        if previous_model == model
                            && warm_model == model
                            && at >= previous.saturating_add(ttl())
                            && at < renewed.saturating_add(ttl())
                            && renewed >= previous
                        {
                            let tokens = (*size).min(*warm_size).min(u.read);
                            if tokens > 0 {
                                let saving = pricing::profile(
                                    book,
                                    model,
                                    event["configuredModel"].as_str().unwrap(),
                                )
                                .and_then(|p| pricing::avoided_cost(p, &u, tokens));
                                row["avoidedTokens"] = json!(tokens);
                                row["avoidedCostEstimate"] = json!(saving);
                                if let Some(v) = saving {
                                    avoided += v;
                                } else {
                                    benefit_known = false;
                                }
                            }
                        }
                    }
                    main = Some((at, u.read.saturating_add(u.write), model.into()));
                    warm = None;
                } else {
                    main = None;
                    warm = None;
                    complete = false;
                }
            }
            _ => {}
        }
        decorated.push(row);
    }
    let pending = starts
        .keys()
        .filter(|key| !results.contains_key(*key))
        .count() as u64;
    unknown += pending;
    if pending > 0 {
        cost_known = false;
        complete = false;
    }
    if hourly && (!starts.is_empty() || !results.is_empty()) {
        benefit_known = false;
    }
    if !paid.is_finite() || !avoided.is_finite() {
        cost_known = false;
        benefit_known = false;
    }
    let known = complete && cost_known && benefit_known;
    let attempts = starts
        .keys()
        .chain(results.keys())
        .collect::<HashSet<_>>()
        .len();
    let mut price_sources: Vec<_> = price_sources.into_values().collect();
    price_sources.sort_by(|a, b| a["model"].as_str().cmp(&b["model"].as_str()));
    let summary = json!({"complete":complete,"events":events.len(),"attempts":attempts,"hits":hits,"misses":misses,"failures":failures,"cancelled":cancelled,"unknown":unknown,"normalRequests":normal,"usage":total,"costEstimate":if cost_known {Some(paid)} else {None},"avoidedCostEstimate":if benefit_known && complete {Some(avoided)} else {None},"netSavingsEstimate":if known {Some(avoided-paid)} else {None},"firstAt":events.first().map(|v|v["at"].clone()),"lastAt":events.last().map(|v|v["at"].clone()),"latest":events.last(),"currency":"USD","priceSources":price_sources,"attributionWarning":if hourly && attempts>0 {"检测到一小时缓存，五分钟基线不适用，暂不估算保活收益。"} else {""}});
    (summary, decorated)
}

pub fn attach(rows: &mut Vec<Value>, summaries: &HashMap<String, Value>) {
    let mut seen = HashSet::new();
    for row in rows.iter_mut() {
        let key = session_key(
            row["project"].as_str().unwrap_or(""),
            row["sessionId"].as_str().unwrap_or(""),
        );
        seen.insert(key.clone());
        row["sessionKey"] = json!(key);
        if let Some(summary) = summaries.get(&key) {
            row["history"] = summary.clone();
            if row["historyError"].as_str().is_some_and(|v| !v.is_empty()) {
                row["history"]["complete"] = json!(false);
                row["history"]["netSavingsEstimate"] = Value::Null;
            }
        }
    }
    for (key, summary) in summaries {
        if seen.contains(key) {
            continue;
        }
        let event = &summary["latest"];
        rows.push(json!({"id":event["connectionId"],"sessionId":event["sessionId"],"sessionKey":key,"project":event["project"],"title":event["title"],"model":event["model"],"configuredModel":event["configuredModel"],"history":summary,"online":false,"current":false,"active":false,"enabled":false,"busy":false,"phase":"off","attempts":0,"policy":crate::bridge::policy_contract()["defaults"]}));
    }
}
