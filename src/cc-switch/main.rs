// Local stdio host. Conversion and Desktop rules come from the pinned upstream files.
use bytes::Bytes;
use futures::StreamExt;
use serde_json::Value;
use std::io::{Read, Write};
use tokio::io::AsyncReadExt;

#[path = "upstream/sse.rs"]
pub(crate) mod sse;
mod proxy { pub(crate) use crate::sse; }
#[path = "upstream/streaming.rs"]
mod streaming;
#[path = "upstream/system.rs"]
mod system;
#[path = "upstream/web_search.rs"]
mod web_search;
mod desktop {
    include!("upstream/desktop.rs");

    pub fn profile(input: &Value) -> Result<Value, String> {
        if !input["models"].is_null() && !input["models"].is_array() {
            return Err("Invalid Desktop model list / 模型列表无效".into());
        }
        let specs = input["models"].as_array().map(|models| {
            models.iter().map(|model| {
                let name = model.as_str().or_else(|| model["name"].as_str()).unwrap_or("").trim();
                if !is_claude_safe_model_id(name) { return Err("Invalid Desktop model ID / 模型 ID 无效".into()); }
                Ok(InferenceModelSpec {
                    name: name.into(),
                    label_override: model["labelOverride"].as_str().map(str::to_string),
                    supports_1m: model["supports1m"].as_bool().unwrap_or(false),
                })
            }).collect::<Result<Vec<_>, String>>()
        }).transpose()?;
        let base = input["baseUrl"].as_str().ok_or("Missing base URL")?;
        let key = input["apiKey"].as_str().ok_or("Missing key")?;
        Ok(build_gateway_profile(base, key, specs.as_deref().filter(|s| !s.is_empty())))
    }

    pub fn catalog(input: &Value) -> Result<Value, String> {
        let models = input.as_array().ok_or("Expected model array")?;
        let reserved = models.iter().filter_map(|m| m["model_id"].as_str())
            .filter(|id| is_claude_safe_model_id(id)).map(str::to_string).collect();
        let mut routes = Vec::new();
        let mut result = Vec::new();
        for model in models {
            let id = model["model_id"].as_str().ok_or("Missing model ID")?;
            let route = if is_claude_safe_model_id(id) { id.to_string() }
                else { next_catalog_safe_route_id(&routes, &reserved) };
            let name = model["model_name"].as_str().unwrap_or(id);
            let supports_1m = model["context_window_tokens"].as_u64().unwrap_or(0) >= 1_000_000;
            let label = name.to_string();
            let spec = InferenceModelSpec { name: route.clone(), label_override: Some(label.clone()), supports_1m };
            result.push(json!({"id": route, "kiroId": id, "display_name": label,
                "inferenceModel": inference_model_json(&spec)}));
            routes.push(ResolvedModelRoute { route_id: route, upstream_model: id.into(),
                label_override: Some(label), supports_1m });
        }
        Ok(Value::Array(result))
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    match std::env::args().nth(1).as_deref() {
        Some("stream") => {
            let input = async_stream::stream! {
                let mut stdin = tokio::io::stdin();
                let mut buffer = vec![0; 32768];
                loop {
                    match stdin.read(&mut buffer).await {
                        Ok(0) => break,
                        Ok(n) => yield Ok::<_, std::io::Error>(Bytes::copy_from_slice(&buffer[..n])),
                        Err(error) => { yield Err(error); break; }
                    }
                }
            };
            let output = streaming::create_anthropic_sse_stream(input);
            futures::pin_mut!(output);
            let mut stdout = std::io::stdout().lock();
            while let Some(chunk) = output.next().await { stdout.write_all(&chunk?)?; stdout.flush()?; }
        }
        Some(command @ ("profile" | "catalog" | "system" | "search-results")) => {
            let mut raw = String::new(); std::io::stdin().read_to_string(&mut raw)?;
            let input: Value = serde_json::from_str(&raw)?;
            let result = match command {
                "profile" => desktop::profile(&input),
                "catalog" => desktop::catalog(&input),
                "search-results" => Ok(Value::Array(web_search::web_search_results_from_action(&input))),
                _ => {
                    let parts: Vec<&str> = if let Some(text) = input.as_str() { vec![text] }
                        else { input.as_array().map(|parts| parts.iter().filter_map(|p| p["text"].as_str()).collect()).unwrap_or_default() };
                    Ok(Value::String(parts.into_iter().map(system::strip_leading_anthropic_billing_header).filter(|s| !s.is_empty()).collect::<Vec<_>>().join("\n")))
                }
            };
            match result { Ok(value) => println!("{value}"), Err(error) => { eprintln!("{error}"); std::process::exit(1); } }
        }
        _ => return Err("Expected stream, profile or catalog".into()),
    }
    Ok(())
}
