use crate::bridge::{atomic_json, now, read_json, valid_model_id, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{path::Path, sync::OnceLock, time::Duration};

pub const FIELDS: [&str; 5] = ["input", "output", "cacheRead", "cacheWrite", "cacheWrite1h"];
const MAX_CATALOG: u64 = 32 * 1024 * 1024;

fn number(v: &Value) -> Option<f64> {
    v.as_f64().filter(|n| n.is_finite() && *n >= 0.0)
}
fn rates_valid(v: &Value) -> bool {
    v.is_object()
        && v.as_object()
            .unwrap()
            .keys()
            .all(|k| FIELDS.contains(&k.as_str()))
        && FIELDS
            .iter()
            .all(|k| v.get(*k).is_none_or(|n| n.is_null() || number(n).is_some()))
        && FIELDS.iter().any(|k| number(&v[*k]).is_some())
}
fn tiers_valid(v: &Value) -> bool {
    v.as_array().is_some_and(|tiers| {
        let mut previous = None;
        tiers.len() <= 32
            && tiers.iter().all(|tier| {
                let n = tier["aboveTokens"].as_u64();
                let valid = n
                    .is_some_and(|n| n <= 9_007_199_254_740_991 && previous.is_none_or(|p| n > p))
                    && rates_valid(&tier["rates"])
                    && tier.as_object().is_some_and(|v| {
                        v.keys()
                            .all(|k| ["aboveTokens", "rates"].contains(&k.as_str()))
                    });
                previous = n;
                valid
            })
    })
}
fn text(v: &Value, key: &str, limit: usize) -> bool {
    v[key]
        .as_str()
        .is_some_and(|s| !s.is_empty() && s.len() <= limit && !s.chars().any(char::is_control))
}
fn candidate_valid(v: &Value) -> bool {
    ["key", "providerId", "providerName", "modelId", "name"]
        .iter()
        .all(|k| text(v, k, 512))
        && rates_valid(&v["rates"])
        && tiers_valid(&v["tiers"])
}

pub fn normalize_catalog(value: &Value) -> Result<Value> {
    let mut rows = vec![];
    if value["schema"] == 1 && value["models"].is_array() {
        for row in value["models"].as_array().unwrap() {
            if candidate_valid(row) {
                rows.push(json!({"key":row["key"],"providerId":row["providerId"],"providerName":row["providerName"],"modelId":row["modelId"],"name":row["name"],"rates":row["rates"],"tiers":row["tiers"],"conditional":row["conditional"]==true}));
            }
        }
    } else if let Some(providers) = value.as_object() {
        for (provider_id, provider) in providers {
            let Some(models) = provider["models"].as_object() else {
                continue;
            };
            for (id, model) in models {
                let cost = &model["cost"];
                if !cost.is_object() {
                    continue;
                }
                let rates = json!({"input":cost["input"],"output":cost["output"],"cacheRead":cost["cache_read"],"cacheWrite":cost["cache_write"]});
                let mut tiers = cost["tiers"].as_array().map(|tiers| tiers.iter().map(|t| json!({"aboveTokens":t["tier"]["size"],"rates":{"input":t["input"],"output":t["output"],"cacheRead":t["cache_read"],"cacheWrite":t["cache_write"]}})).collect::<Vec<_>>()).unwrap_or_default();
                if tiers.is_empty() && cost["context_over_200k"].is_object() {
                    let t = &cost["context_over_200k"];
                    tiers.push(json!({"aboveTokens":200_000,"rates":{"input":t["input"],"output":t["output"],"cacheRead":t["cache_read"],"cacheWrite":t["cache_write"]}}));
                }
                let row = json!({"key":format!("{provider_id}/{id}"),"providerId":provider_id,"providerName":provider["name"].as_str().unwrap_or(provider_id),"modelId":id,"name":model["name"].as_str().unwrap_or(id),"rates":rates,"tiers":tiers,"conditional":false});
                if candidate_valid(&row) {
                    rows.push(row);
                }
            }
        }
    }
    if rows.is_empty() || rows.len() > 100_000 {
        return Err("models.dev 未提供可用的文本 token 价格。".into());
    }
    rows.sort_by(|a, b| a["key"].as_str().cmp(&b["key"].as_str()));
    rows.dedup_by(|a, b| a["key"] == b["key"]);
    Ok(
        json!({"schema":1,"source":"models.dev","revision":value["revision"].as_str().unwrap_or("live"),"models":rows}),
    )
}
fn embedded() -> &'static Value {
    static CATALOG: OnceLock<Value> = OnceLock::new();
    CATALOG.get_or_init(|| {
        normalize_catalog(
            &serde_json::from_str::<Value>(include_str!("../../app/core/model-prices.json"))
                .expect("bundled pricing JSON"),
        )
        .expect("bundled pricing schema")
    })
}
pub fn catalog(root: &Path) -> Value {
    let file = root.join("price-catalog.json");
    if file.exists() {
        if let Ok(raw) = read_json(&file, MAX_CATALOG) {
            if let Ok(mut value) = normalize_catalog(&raw) {
                value["origin"] = json!("cached");
                value["fetchedAt"] = raw["fetchedAt"].clone();
                return value;
            }
        }
    }
    let mut value = embedded().clone();
    value["origin"] = json!("bundled");
    if file.exists() {
        value["warning"] = json!("本机目录缓存损坏，已使用内置快照。");
    }
    value
}
pub async fn refresh(root: &Path) -> Result<()> {
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(20))
        .user_agent("CacheKeeper pricing import")
        .build()
        .map_err(|e| e.to_string())?;
    let mut response = client
        .get("https://models.dev/api.json")
        .send()
        .await
        .map_err(|e| format!("models.dev 刷新失败：{e}"))?;
    if !response.status().is_success() {
        return Err(format!(
            "models.dev 返回 HTTP {}，保留现有目录。",
            response.status().as_u16()
        ));
    }
    if response.content_length().is_some_and(|n| n > MAX_CATALOG) {
        return Err("价格目录超过大小限制。".into());
    }
    let mut bytes = vec![];
    while let Some(chunk) = response.chunk().await.map_err(|e| e.to_string())? {
        if bytes.len() + chunk.len() > MAX_CATALOG as usize {
            return Err("价格目录超过大小限制。".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    let mut value = normalize_catalog(
        &serde_json::from_slice::<Value>(&bytes).map_err(|_| "价格目录不是有效 JSON。")?,
    )?;
    value["fetchedAt"] = json!(now());
    atomic_json(&root.join("price-catalog.json"), &value)
}
pub fn book(root: &Path) -> Result<Value> {
    let file = root.join("prices.json");
    if !file.exists() {
        return Ok(json!({"schema":1,"profiles":[]}));
    }
    let value = read_json(&file, 2 * 1024 * 1024)?;
    if value["schema"] != 1
        || !value["profiles"]
            .as_array()
            .is_some_and(|p| p.len() <= 1000 && p.iter().all(profile_valid))
    {
        return Err("模型价格配置损坏，请重新导入；原文件已保留。".into());
    }
    Ok(value)
}
fn profile_valid(v: &Value) -> bool {
    valid_model_id(&v["model"])
        && rates_valid(&v["rates"])
        && tiers_valid(&v["tiers"])
        && number(&v["multiplier"]).is_some()
        && v["currency"] == "USD"
}
pub fn save(root: &Path, input: &Value) -> Result<Value> {
    if input.to_string().len() > 64_000
        || !valid_model_id(&input["model"])
        || !rates_valid(&input["rates"])
        || !tiers_valid(&input["tiers"])
        || number(&input["multiplier"]).is_none()
    {
        return Err("模型 ID 或单价无效；单价须为非负有限数字，留空表示未知。".into());
    }
    let directory = catalog(root);
    let candidate = directory["models"]
        .as_array()
        .unwrap()
        .iter()
        .find(|v| v["key"] == input["key"])
        .ok_or("请从价格目录选择提供商和模型。")?;
    let (mut value, recovered) = match book(root) {
        Ok(value) => (value, false),
        Err(_) => {
            let file = root.join("prices.json");
            if std::fs::metadata(&file).map_err(|e| e.to_string())?.len() > 2 * 1024 * 1024 {
                return Err("价格配置过大，原文件已保留，请先检查文件。".into());
            }
            let data = std::fs::read(&file).map_err(|e| e.to_string())?;
            crate::bridge::private_write(
                &root.join(format!("prices-invalid-{}.json", uuid::Uuid::new_v4())),
                &data,
            )?;
            (json!({"schema":1,"profiles":[]}), true)
        }
    };
    let overridden = FIELDS
        .iter()
        .any(|k| number(&input["rates"][*k]) != number(&candidate["rates"][*k]))
        || input["tiers"] != candidate["tiers"]
        || number(&input["multiplier"]) != Some(1.0);
    let row = json!({"id":uuid::Uuid::new_v4().to_string(),"model":input["model"],"key":candidate["key"],"providerId":candidate["providerId"],"providerName":candidate["providerName"],"modelName":candidate["name"],"source":"models.dev","overridden":overridden,"revision":directory["revision"],"importedAt":now(),"currency":"USD","rates":input["rates"],"tiers":input["tiers"],"multiplier":input["multiplier"],"recovered":recovered});
    let profiles = value["profiles"].as_array_mut().unwrap();
    profiles.retain(|v| v["model"] != input["model"]);
    if profiles.len() >= 1000 {
        return Err("已达到模型价格配置数量限制。".into());
    }
    profiles.push(row.clone());
    atomic_json(&root.join("prices.json"), &value)?;
    Ok(row)
}
pub fn profile<'a>(book: &'a Value, model: &str, configured: &str) -> Option<&'a Value> {
    let rows = book["profiles"].as_array()?;
    rows.iter()
        .find(|p| p["model"] == model)
        .or_else(|| rows.iter().find(|p| p["model"] == configured))
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    pub input: u64,
    pub read: u64,
    pub write: u64,
    pub output: u64,
    #[serde(default)]
    pub write_5m: Option<u64>,
    #[serde(default)]
    pub write_1h: Option<u64>,
}
impl Usage {
    pub fn context(&self) -> u64 {
        self.input
            .saturating_add(self.read)
            .saturating_add(self.write)
    }
}
pub fn rates<'a>(profile: &'a Value, usage: &Usage) -> &'a Value {
    profile["tiers"]
        .as_array()
        .into_iter()
        .flatten()
        .rev()
        .find(|t| {
            t["aboveTokens"]
                .as_u64()
                .is_some_and(|n| usage.context() > n)
        })
        .map(|t| &t["rates"])
        .unwrap_or(&profile["rates"])
}
pub fn cost(profile: &Value, usage: &Usage) -> Option<f64> {
    if number(&profile["multiplier"])? == 0.0 {
        return Some(0.0);
    }
    let r = rates(profile, usage);
    let one_hour = usage.write_1h.unwrap_or(0);
    let five_minute = usage.write.checked_sub(one_hour)?;
    let mut total = 0.0;
    for (count, key) in [
        (usage.input, "input"),
        (usage.read, "cacheRead"),
        (five_minute, "cacheWrite"),
        (one_hour, "cacheWrite1h"),
        (usage.output, "output"),
    ] {
        if count > 0 {
            total += count as f64 * number(&r[key])? / 1_000_000.0;
        }
    }
    total *= number(&profile["multiplier"])?;
    total.is_finite().then_some(total)
}
pub fn avoided_cost(profile: &Value, usage: &Usage, tokens: u64) -> Option<f64> {
    if tokens == 0 || number(&profile["multiplier"])? == 0.0 {
        return Some(0.0);
    }
    let r = rates(profile, usage);
    let value = tokens as f64
        * (number(&r["cacheWrite"])? - number(&r["cacheRead"])?)
        * number(&profile["multiplier"])?
        / 1_000_000.0;
    value.is_finite().then_some(value)
}
