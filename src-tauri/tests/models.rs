use cachekeeper_lib::models;
use serde_json::{json, Value};
use std::fs;
#[test]
fn only_applied_claude_models_leave_the_config_reader() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(
        dir.path().join("_meta.json"),
        json!({"appliedId":"active"}).to_string(),
    )
    .unwrap();
    fs::write(
        dir.path().join("inactive.json"),
        json!({"inferenceModels":["unselected"]}).to_string(),
    )
    .unwrap();
    for as_text in [false, true] {
        let entries = json!([{"name":"model-a","labelOverride":"模型 A","apiKey":"synthetic-secret"},{"name":"model-a"},"model-b",{"name":"bad name"}]);
        let list = if as_text {
            Value::String(entries.to_string())
        } else {
            entries
        };
        fs::write(dir.path().join("active.json"),json!({"inferenceModels":list,"apiKey":"synthetic-secret","baseUrl":"https://invalid.example"}).to_string()).unwrap();
        assert_eq!(
            models::read(dir.path()),
            json!({"source":"desktop-config","models":[{"id":"model-a","label":"模型 A"},{"id":"model-b","label":"model-b"}]})
        );
    }
}
#[test]
fn malformed_missing_and_traversal_config_have_a_safe_fallback() {
    let dir = tempfile::tempdir().unwrap();
    let empty = json!({"source":"unavailable","models":[]});
    assert_eq!(models::read(dir.path()), empty);
    for meta in [
        json!({"appliedId":"../outside"}),
        json!({"appliedId":"missing"}),
        json!({}),
    ] {
        fs::write(dir.path().join("_meta.json"), meta.to_string()).unwrap();
        assert_eq!(models::read(dir.path()), empty);
    }
    fs::write(dir.path().join("_meta.json"), "{").unwrap();
    assert_eq!(models::read(dir.path()), empty);
}
