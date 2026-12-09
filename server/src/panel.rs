//! PanelService: what the Chrome side panel calls.

use std::sync::Arc;
use std::time::Duration;

use connectrpc::{ConnectError, RequestContext, Response, ServiceRequest, ServiceResult, ServiceStream};

use crate::hub::Hub;
use crate::proto::annotator::v1::{
    Command, CompleteRequest, CompleteResponse, OpenSessionRequest, OpenSessionResponse, PanelService,
    PutSnipsRequest, PutSnipsResponse, RotateLinkRequest, RotateLinkResponse, SubscribeRequest, SubscribeResponse,
    command::Action,
};
use crate::token;

/// Below common proxy idle timeouts, so a quiet stream stays open.
const KEEPALIVE_EVERY: Duration = Duration::from_secs(20);

pub struct PanelApi {
    pub hub: Arc<Hub>,
    pub base_url: String,
}

impl PanelApi {
    fn link_url(&self, link: &str) -> String {
        format!("{}/s/{link}", self.base_url)
    }
}

impl PanelService for PanelApi {
    async fn open_session(
        &self,
        _ctx: RequestContext,
        _request: ServiceRequest<'_, OpenSessionRequest>,
    ) -> ServiceResult<OpenSessionResponse> {
        let (panel_secret, link) = self.hub.open_session()?;
        Response::ok(OpenSessionResponse { panel_secret, link: self.link_url(&link), ..Default::default() })
    }

    async fn subscribe(
        &self,
        ctx: RequestContext,
        _request: ServiceRequest<'_, SubscribeRequest>,
    ) -> ServiceResult<ServiceStream<SubscribeResponse>> {
        let secret = token::bearer(ctx.headers())?;
        let (commands, guard) = self.hub.subscribe(secret)?;
        let mut tick = tokio::time::interval(KEEPALIVE_EVERY);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

        // Ends when the hub drops the sender (a newer stream replaced this one);
        // the guard detaches the panel when the client goes away.
        let stream = futures::stream::unfold((commands, tick, guard), |(mut commands, mut tick, guard)| async move {
            let command = tokio::select! {
                command = commands.recv() => command?,
                _ = tick.tick() => Command {
                    action: Some(Action::Keepalive(Box::default())),
                    ..Default::default()
                },
            };
            let response = SubscribeResponse { command: command.into(), ..Default::default() };
            Some((Ok::<_, ConnectError>(response), (commands, tick, guard)))
        });
        let stream: ServiceStream<SubscribeResponse> = Box::pin(stream);
        Response::ok(stream)
    }

    async fn complete(
        &self,
        ctx: RequestContext,
        request: ServiceRequest<'_, CompleteRequest>,
    ) -> ServiceResult<CompleteResponse> {
        let secret = token::bearer(ctx.headers())?;
        let request = request.to_owned_message();
        let outcome = request.result.ok_or_else(|| ConnectError::invalid_argument("result is required"))?;
        self.hub.complete(secret, &request.command_id, outcome)?;
        Response::ok(CompleteResponse::default())
    }

    async fn put_snips(
        &self,
        ctx: RequestContext,
        request: ServiceRequest<'_, PutSnipsRequest>,
    ) -> ServiceResult<PutSnipsResponse> {
        let secret = token::bearer(ctx.headers())?;
        self.hub.put_snips(secret, request.to_owned_message().snips)?;
        Response::ok(PutSnipsResponse::default())
    }

    async fn rotate_link(
        &self,
        ctx: RequestContext,
        _request: ServiceRequest<'_, RotateLinkRequest>,
    ) -> ServiceResult<RotateLinkResponse> {
        let secret = token::bearer(ctx.headers())?;
        let link = self.hub.rotate_link(secret)?;
        Response::ok(RotateLinkResponse { link: self.link_url(&link), ..Default::default() })
    }
}
