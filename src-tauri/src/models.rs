use crate::bridge::{read_json, valid_model_id};
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
};

pub fn library(home: &Path) -> PathBuf {
    let base = if cfg!(target_os = "macos") {
        home.join("Library/Application Support")
    } else if cfg!(windows) {
        std::env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join("AppData/Local"))
    } else {
        std::env::var_os("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".config"))
    };
    base.join("Claude-3p/configLibrary")
}
pub fn read(directory: &Path) -> Value {
    let unavailable = || json!({"models":[],"source":"unavailable"});
    let result = (|| -> Result<Value, String> {
        let meta = read_json(&directory.join("_meta.json"), 64_000)?;
        let Some(id) = meta["appliedId"].as_str() else {
            return Ok(unavailable());
        };
        if id.is_empty()
            || id.len() > 128
            || !id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        {
            return Err("Invalid active configuration".into());
        }
        // Return only model fields from Claude's applied local configuration.
        // Do not enumerate inactive profiles, export other fields or use credentials.
        let config = read_json(&directory.join(format!("{id}.json")), 1_048_576)?;
        let list = if let Some(text) = config["inferenceModels"].as_str() {
            serde_json::from_str(text).map_err(|_| "Invalid model list")?
        } else {
            config["inferenceModels"].clone()
        };
        if list.is_null() {
            return Ok(unavailable());
        }
        let entries = list
            .as_array()
            .filter(|v| v.len() <= 500)
            .ok_or("Invalid model list")?;
        let mut seen = HashSet::new();
        let mut models = vec![];
        for entry in entries {
            let id = if entry.is_string() {
                entry
            } else {
                &entry["name"]
            };
            if !valid_model_id(id) || !seen.insert(id.as_str().unwrap().to_owned()) {
                continue;
            }
            let label: String = entry["labelOverride"]
                .as_str()
                .unwrap_or(id.as_str().unwrap())
                .chars()
                .map(|c| if c.is_control() { ' ' } else { c })
                .take(256)
                .collect();
            models.push(json!({"id":id,"label":if label.trim().is_empty(){id.as_str().unwrap()}else{label.trim()}}));
        }
        Ok(
            json!({"source":if models.is_empty(){"unavailable"}else{"desktop-config"},"models":models}),
        )
    })();
    result.unwrap_or_else(|_| unavailable())
}
