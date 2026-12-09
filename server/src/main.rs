//! AI Annotator bridge: connects agents to a Chrome side panel over ConnectRPC.
//!
//! Env:
//! - `ANNOTATOR_BRIDGE_ADDR`: listen address (default `127.0.0.1:7319`)
//! - `ANNOTATOR_BRIDGE_PUBLIC_URL`: base URL put in session links (default `http://<addr>`)
#![allow(refining_impl_trait)] // concrete return types in service impls, as connectrpc's own examples write them

mod agent;
mod guide;
mod hub;
mod panel;
mod token;

pub mod proto {
    connectrpc::include_generated!();
}

use std::sync::Arc;
use std::time::Duration;

use axum::extract::{Path, State};
use axum::http::{StatusCode, header};
use axum::response::IntoResponse;
use axum::routing::get;
use connectrpc::{Limits, Router as ConnectRouter};

use crate::agent::AgentApi;
use crate::hub::Hub;
use crate::panel::PanelApi;
use crate::proto::annotator::v1::{PANEL_SERVICE_COMPLETE_SPEC, PANEL_SERVICE_PUT_SNIPS_SPEC};

/// Full-page PNGs travel through Complete.
const MAX_COMPLETE_BYTES: usize = 32 * 1024 * 1024;
const MAX_SNIPS_BYTES: usize = 8 * 1024 * 1024;

#[derive(Clone)]
struct AppState {
    hub: Arc<Hub>,
    base_url: String,
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()),
        )
        .init();

    let addr = std::env::var("ANNOTATOR_BRIDGE_ADDR").unwrap_or_else(|_| "127.0.0.1:7319".into());
    let base_url = std::env::var("ANNOTATOR_BRIDGE_PUBLIC_URL")
        .unwrap_or_else(|_| format!("http://{addr}"))
        .trim_end_matches('/')
        .to_owned();

    let hub = Arc::new(Hub::default());
    let reaper = Arc::clone(&hub);
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_secs(15));
        loop {
            tick.tick().await;
            reaper.reap();
        }
    });

    let limits = |bytes| Limits::default().with_max_message_size(bytes).with_max_request_body_size(bytes);
    let connect = ConnectRouter::new()
        .add_service(Arc::new(PanelApi { hub: Arc::clone(&hub), base_url: base_url.clone() }))
        .add_service(Arc::new(AgentApi { hub: Arc::clone(&hub), base_url: base_url.clone() }))
        .with_route_limits(PANEL_SERVICE_COMPLETE_SPEC.procedure, limits(MAX_COMPLETE_BYTES))
        .with_route_limits(PANEL_SERVICE_PUT_SNIPS_SPEC.procedure, limits(MAX_SNIPS_BYTES));

    let app = axum::Router::new()
        .route("/health", get(|| async { "OK" }))
        .route("/s/{link}", get(guide_page))
        .route("/s/{link}/shots/{file}", get(shot))
        .with_state(AppState { hub, base_url: base_url.clone() })
        .fallback_service(connect.into_axum_service());

    let listener = tokio::net::TcpListener::bind(&addr).await?;
    tracing::info!("annotator bridge on {addr}, links under {base_url}/s/");
    axum::serve(listener, app).await?;
    Ok(())
}

async fn guide_page(State(app): State<AppState>, Path(link): Path<String>) -> impl IntoResponse {
    if !app.hub.has_link(&link) {
        return (StatusCode::NOT_FOUND, "unknown or revoked link").into_response();
    }
    ([(header::CONTENT_TYPE, "text/markdown; charset=utf-8")], guide::render(&app.base_url, &link)).into_response()
}

async fn shot(State(app): State<AppState>, Path((link, file)): Path<(String, String)>) -> impl IntoResponse {
    let png = file.strip_suffix(".png").and_then(|id| app.hub.shot(&link, id));
    match png {
        Some(png) => ([(header::CONTENT_TYPE, "image/png")], png).into_response(),
        None => (StatusCode::NOT_FOUND, "unknown screenshot").into_response(),
    }
}
