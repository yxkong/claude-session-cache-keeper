use cachekeeper_lib::{
    bridge::{atomic_json, BridgeRepository},
    history::{valid_event, HistoryRepository},
    pricing::{self, Usage},
};
use serde_json::{json, Value};
use std::{fs, path::Path};

fn directory() -> tempfile::TempDir {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../.tmp");
    fs::create_dir_all(&root).unwrap();
    tempfile::tempdir_in(root).unwrap()
}
fn profile() -> Value {
    json!({"model":"test-model","currency":"USD","rates":{"input":2.0,"output":10.0,"cacheRead":0.2,"cacheWrite":2.5},"tiers":[],"multiplier":1.0})
}
fn book() -> Value {
    json!({"schema":1,"profiles":[profile()]})
}
fn event(n: u64, kind: &str, seconds: u64) -> Value {
    json!({"schema":1,"id":format!("C1_{n}"),"connectionId":"C1","sequence":n,"sessionId":"S1","project":"/synthetic/project","title":"Synthetic session","model":"test-model","configuredModel":"alias","kind":kind,"at":1_000_000+seconds*1000})
}
fn request(n: u64, seconds: u64) -> Value {
    let mut v = event(n, "request", seconds);
    v["usage"] = json!({"input":10,"read":100_000,"write":0,"output":5});
    v
}
fn renew_start(n: u64, seconds: u64) -> Value {
    let mut v = event(n, "keepalive-start", seconds);
    v["requestId"] = v["id"].clone();
    v
}
fn renew(n: u64, seconds: u64, request: &str) -> Value {
    let mut v = event(n, "keepalive-result", seconds);
    v["requestId"] = json!(request);
    v["status"] = json!("hit");
    v["eligible"] = json!(true);
    v["usage"] = json!({"input":2,"read":100_000,"write":0,"output":1});
    v
}
fn put(root: &Path, e: &Value) {
    let id = e["id"].as_str().unwrap();
    atomic_json(&root.join("history").join(format!("{id}.json")), e).unwrap();
    atomic_json(
        &root.join("history").join(format!("{id}.commit")),
        &json!({"id":id}),
    )
    .unwrap();
}
fn summary(events: &[Value], prices: &Value) -> Value {
    cachekeeper_lib::history::summarize(events, prices, false).0
}
fn approx(actual: &Value, want: f64) {
    assert!(
        (actual.as_f64().unwrap() - want).abs() < 1e-10,
        "{actual} != {want}"
    );
}

#[test]
fn only_a_later_real_request_can_credit_retained_cache_and_only_once() {
    let mut events = vec![
        event(1, "start", 0),
        request(2, 0),
        renew_start(3, 270),
        renew(4, 270, "C1_3"),
    ];
    let no_reuse = summary(&events, &book());
    approx(&no_reuse["costEstimate"], 0.020014);
    approx(&no_reuse["netSavingsEstimate"], -0.020014);
    events.push(request(5, 310));
    events.push(request(6, 330));
    let s = summary(&events, &book());
    approx(&s["avoidedCostEstimate"], 0.23);
    approx(&s["netSavingsEstimate"], 0.209986);
    let mut natural = events.clone();
    natural[4] = request(5, 290);
    approx(&summary(&natural, &book())["avoidedCostEstimate"], 0.0);
    let mut reset = events[..4].to_vec();
    reset.push(event(5, "cache-reset", 290));
    reset.push(request(6, 310));
    approx(&summary(&reset, &book())["avoidedCostEstimate"], 0.0);
    let mut changed = events[..4].to_vec();
    let mut other = request(5, 310);
    other["model"] = json!("other");
    changed.push(other);
    approx(&summary(&changed, &book())["avoidedCostEstimate"], 0.0);
}

#[test]
fn unknown_results_missing_rates_free_rates_and_duplicate_results_are_distinct() {
    let mut e = vec![event(1, "start", 0), request(2, 0), renew_start(3, 270)];
    let pending = summary(&e, &book());
    assert_eq!(pending["unknown"], 1);
    assert!(pending["netSavingsEstimate"].is_null());
    e.push(renew(4, 270, "C1_3"));
    let missing = summary(&e, &json!({"profiles":[]}));
    assert!(missing["costEstimate"].is_null());
    let mut free = book();
    free["profiles"][0]["rates"] = json!({"input":0,"output":0,"cacheRead":0,"cacheWrite":0});
    approx(&summary(&e, &free)["netSavingsEstimate"], 0.0);
    let mut uncertain = e.clone();
    uncertain[3]["status"] = json!("unknown");
    assert!(summary(&uncertain, &book())["netSavingsEstimate"].is_null());
    let mut duplicate = renew(5, 270, "C1_3");
    e.push(duplicate.clone());
    approx(&summary(&e, &book())["costEstimate"], 0.020014);
    duplicate["usage"]["read"] = json!(200_000);
    e.push(duplicate);
    assert!(summary(&e, &book())["netSavingsEstimate"].is_null());
}

#[test]
fn ledger_survives_restart_end_reconnect_and_keeps_projects_isolated() {
    let dir = directory();
    let root = dir.path();
    atomic_json(&root.join("prices.json"), &book()).unwrap();
    for e in [
        event(1, "start", 0),
        request(2, 0),
        renew_start(3, 270),
        renew(4, 270, "C1_3"),
        event(5, "end", 280),
    ] {
        put(root, &e);
    }
    let mut resumed_start = event(1, "start", 300);
    resumed_start["connectionId"] = json!("C2");
    resumed_start["id"] = json!("C2_1");
    put(root, &resumed_start);
    let mut resumed = request(2, 310);
    resumed["connectionId"] = json!("C2");
    resumed["id"] = json!("C2_2");
    put(root, &resumed);
    let mut foreign_start = event(1, "start", 300);
    foreign_start["project"] = json!("/synthetic/other");
    foreign_start["connectionId"] = json!("C3");
    foreign_start["id"] = json!("C3_1");
    put(root, &foreign_start);
    let mut foreign = request(2, 500);
    foreign["project"] = json!("/synthetic/other");
    foreign["connectionId"] = json!("C3");
    foreign["id"] = json!("C3_2");
    put(root, &foreign);
    for _ in 0..2 {
        let mut repo = BridgeRepository::new(vec![root.into()], root.join("transcripts"));
        let rows = repo.refresh(2_000_000).unwrap();
        assert_eq!(rows.len(), 2);
        let row = rows
            .iter()
            .find(|r| r["project"] == "/synthetic/project")
            .unwrap();
        assert_eq!(row["online"], false);
        assert_eq!(row["history"]["attempts"], 1);
        approx(&row["history"]["netSavingsEstimate"], 0.209986);
        assert_eq!(
            repo.history_page("/synthetic/project", "S1", None).unwrap()["events"]
                .as_array()
                .unwrap()
                .len(),
            7
        );
        assert!(repo
            .history_page("/synthetic/project", "../escape", None)
            .is_err());
    }
}

#[test]
fn uncommitted_corrupt_and_temporary_events_never_become_completed_zero_cost_attempts() {
    let dir = directory();
    let root = dir.path();
    let mut repo = HistoryRepository::default();
    put(root, &event(1, "start", 0));
    put(root, &renew_start(2, 270));
    let result = renew(3, 270, "C1_2");
    atomic_json(&root.join("history/C1_3.json"), &result).unwrap();
    repo.refresh(&[root.into()]);
    assert!(repo.incomplete);
    let page = repo
        .page("/synthetic/project", "S1", None, &book())
        .unwrap();
    assert_eq!(page["summary"]["unknown"], 1);
    assert!(page["summary"]["netSavingsEstimate"].is_null());
    atomic_json(&root.join("history/C1_3.commit"), &json!({"id":"C1_3"})).unwrap();
    repo.refresh(&[root.into()]);
    assert!(!repo.incomplete);
    approx(
        &repo
            .page("/synthetic/project", "S1", None, &book())
            .unwrap()["summary"]["costEstimate"],
        0.020014,
    );
    fs::write(root.join("history/C1_3.json"), "{").unwrap();
    repo.refresh(&[root.into()]);
    assert!(repo.incomplete);
    let mut bad = event(4, "request", 1);
    bad["usage"] = json!({"input":-1,"read":0,"write":0,"output":0});
    assert!(!valid_event(&bad, "C1_4"));
}

#[test]
fn stable_cursor_pages_all_records_without_losing_older_events() {
    let dir = directory();
    for n in 1..=125 {
        put(dir.path(), &event(n, "start", n));
    }
    let mut repo = HistoryRepository::default();
    repo.refresh(&[dir.path().into()]);
    let mut cursor = None;
    let mut ids = std::collections::HashSet::new();
    loop {
        let page = repo
            .page("/synthetic/project", "S1", cursor.as_deref(), &book())
            .unwrap();
        for e in page["events"].as_array().unwrap() {
            assert!(ids.insert(e["id"].as_str().unwrap().to_owned()));
        }
        cursor = page["nextCursor"].as_str().map(str::to_owned);
        if cursor.is_none() {
            break;
        }
    }
    assert_eq!(ids.len(), 125);
}

#[test]
fn pricing_uses_million_token_units_context_tiers_one_hour_writes_and_unknown_fields() {
    let mut p = profile();
    let u = Usage {
        input: 1_000_000,
        output: 1_000_000,
        read: 1_000_000,
        write: 1_000_000,
        ..Usage::default()
    };
    assert_eq!(pricing::cost(&p, &u), Some(14.7));
    p["tiers"] = json!([{"aboveTokens":200_000,"rates":{"input":4,"output":20,"cacheRead":0.4,"cacheWrite":5}}]);
    assert_eq!(pricing::cost(&p, &u), Some(29.4));
    let hourly = Usage {
        write: 10,
        write_1h: Some(10),
        ..Usage::default()
    };
    assert_eq!(pricing::cost(&p, &hourly), None);
    p["rates"]["cacheWrite1h"] = json!(4);
    assert_eq!(pricing::cost(&p, &hourly), Some(0.00004));
    p["multiplier"] = json!(0);
    assert_eq!(pricing::cost(&p, &u), Some(0.0));
    p["tiers"][0]["rates"]["cacheWrite"] = Value::Null;
    assert_eq!(pricing::avoided_cost(&p, &u, 100_000), Some(0.0));
}

#[test]
fn explicit_catalogue_selection_persists_and_aliases_are_never_automatically_matched() {
    let dir = directory();
    let catalog = pricing::catalog(dir.path());
    assert!(catalog["models"].as_array().unwrap().len() > 1000);
    let candidate = catalog["models"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["key"] == "anthropic/claude-sonnet-5-5")
        .unwrap();
    let selection = json!({"model":"local-alias","key":candidate["key"],"rates":candidate["rates"],"tiers":candidate["tiers"],"multiplier":1});
    pricing::save(dir.path(), &selection).unwrap();
    let saved = pricing::book(dir.path()).unwrap();
    assert_eq!(saved["profiles"].as_array().unwrap().len(), 1);
    assert!(pricing::profile(&saved, "test-model", "alias").is_none());
    assert!(pricing::profile(&saved, "actual-model", "local-alias").is_some());
    let mut bad = selection.clone();
    bad["rates"]["input"] = json!(-1);
    assert!(pricing::save(dir.path(), &bad).is_err());
    bad = selection.clone();
    bad["key"] = json!("missing/model");
    assert!(pricing::save(dir.path(), &bad).is_err());
    fs::write(dir.path().join("price-catalog.json"), "{").unwrap();
    assert_eq!(pricing::catalog(dir.path())["origin"], "bundled");
    assert!(pricing::catalog(dir.path())["warning"].is_string());
    let raw = json!({"p":{"name":"Provider","models":{"free":{"name":"Free","cost":{"input":0,"output":0}},"bad":{"cost":{"input":-1,"output":1}}}}});
    let normalized = pricing::normalize_catalog(&raw).unwrap();
    assert_eq!(normalized["models"].as_array().unwrap().len(), 1);
    assert!(normalized["models"][0]["rates"]["cacheRead"].is_null());
}

#[test]
fn one_hour_cache_cannot_claim_savings_against_a_five_minute_baseline() {
    let mut initial = request(2, 0);
    initial["usage"] = json!({"input":10,"read":0,"write":100_000,"write1h":100_000,"output":5});
    let events = vec![
        event(1, "start", 0),
        initial,
        renew_start(3, 270),
        renew(4, 270, "C1_3"),
        request(5, 310),
    ];
    let result = summary(&events, &book());
    assert!(result["avoidedCostEstimate"].is_null());
    assert!(result["netSavingsEstimate"].is_null());
    assert!(result["attributionWarning"]
        .as_str()
        .unwrap()
        .contains("一小时"));
}
#[test]
fn missing_sequence_and_changed_commit_markers_keep_totals_incomplete_after_restart() {
    let dir = directory();
    put(dir.path(), &event(1, "start", 0));
    put(dir.path(), &renew_start(3, 270));
    let mut repo = HistoryRepository::default();
    repo.refresh(&[dir.path().into()]);
    assert!(repo.incomplete);
    put(dir.path(), &request(2, 0));
    repo.refresh(&[dir.path().into()]);
    assert!(!repo.incomplete);
    fs::write(dir.path().join("history/C1_2.commit"), "{").unwrap();
    repo.refresh(&[dir.path().into()]);
    assert!(repo.incomplete);
    let mut restarted = HistoryRepository::default();
    restarted.refresh(&[dir.path().into()]);
    assert!(restarted.incomplete);
}
#[test]
fn explicit_import_preserves_a_corrupt_pricebook_before_rebuilding_it() {
    let dir = directory();
    fs::write(dir.path().join("prices.json"), "{broken").unwrap();
    let candidate = pricing::catalog(dir.path())["models"][0].clone();
    let input = json!({"model":"test","key":candidate["key"],"rates":candidate["rates"],"tiers":candidate["tiers"],"multiplier":1});
    assert!(pricing::book(dir.path()).is_err());
    let saved = pricing::save(dir.path(), &input).unwrap();
    assert_eq!(saved["recovered"], true);
    let backups: Vec<_> = fs::read_dir(dir.path())
        .unwrap()
        .flatten()
        .filter(|e| {
            e.file_name()
                .to_string_lossy()
                .starts_with("prices-invalid-")
        })
        .collect();
    assert_eq!(backups.len(), 1);
    assert_eq!(fs::read_to_string(backups[0].path()).unwrap(), "{broken");
    assert_eq!(
        pricing::book(dir.path()).unwrap()["profiles"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
}
