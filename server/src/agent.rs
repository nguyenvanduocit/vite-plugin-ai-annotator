//! AgentService: what agents holding a session link call. Every call except
//! GetSession is forwarded to the side panel.

use std::sync::Arc;

use bytes::Bytes;
use connectrpc::{ConnectError, RequestContext, Response, ServiceRequest, ServiceResult};

use crate::hub::Hub;
use crate::proto::annotator::v1::{
    AgentService, CdpRequest, CdpResponse, GetSessionRequest, GetSessionResponse, ListTabsRequest, ListTabsResponse,
    OpenTabRequest, OpenTabResponse, ScreenshotRequest, ScreenshotResponse, command::Action,
    complete_request::Result as Outcome,
};
use crate::token;

pub struct AgentApi {
    pub hub: Arc<Hub>,
    pub base_url: String,
}

fn wrong_outcome() -> ConnectError {
    ConnectError::internal("the side panel answered with a result for a different command")
}

impl AgentService for AgentApi {
    async fn get_session(
        &self,
        ctx: RequestContext,
        _request: ServiceRequest<'_, GetSessionRequest>,
    ) -> ServiceResult<GetSessionResponse> {
        let view = self.hub.view(token::bearer(ctx.headers())?)?;
        Response::ok(GetSessionResponse { panel_connected: view.panel_connected, snips: view.snips, ..Default::default() })
    }

    async fn list_tabs(
        &self,
        ctx: RequestContext,
        request: ServiceRequest<'_, ListTabsRequest>,
    ) -> ServiceResult<ListTabsResponse> {
        let link = token::bearer(ctx.headers())?;
        let action = Action::ListTabs(Box::new(request.to_owned_message()));
        match self.hub.dispatch(link, action).await? {
            Outcome::ListTabs(tabs) => Response::ok(*tabs),
            _ => Err(wrong_outcome()),
        }
    }

    async fn open_tab(
        &self,
        ctx: RequestContext,
        request: ServiceRequest<'_, OpenTabRequest>,
    ) -> ServiceResult<OpenTabResponse> {
        let link = token::bearer(ctx.headers())?;
        let action = Action::OpenTab(Box::new(request.to_owned_message()));
        match self.hub.dispatch(link, action).await? {
            Outcome::OpenTab(tab) => Response::ok(*tab),
            _ => Err(wrong_outcome()),
        }
    }

    async fn cdp(&self, ctx: RequestContext, request: ServiceRequest<'_, CdpRequest>) -> ServiceResult<CdpResponse> {
        let link = token::bearer(ctx.headers())?;
        let request = request.to_owned_message();
        if request.method.is_empty() {
            return Err(ConnectError::invalid_argument("method is required, e.g. Runtime.evaluate"));
        }
        if !request.params_json.is_empty()
            && serde_json::from_str::<serde_json::Map<String, serde_json::Value>>(&request.params_json).is_err()
        {
            return Err(ConnectError::invalid_argument("paramsJson must be a JSON object encoded as a string"));
        }
        match self.hub.dispatch(link, Action::Cdp(Box::new(request))).await? {
            Outcome::Cdp(result) => Response::ok(*result),
            _ => Err(wrong_outcome()),
        }
    }

    async fn screenshot(
        &self,
        ctx: RequestContext,
        request: ServiceRequest<'_, ScreenshotRequest>,
    ) -> ServiceResult<ScreenshotResponse> {
        let link = token::bearer(ctx.headers())?;
        let action = Action::Screenshot(Box::new(request.to_owned_message()));
        let Outcome::Screenshot(capture) = self.hub.dispatch(link, action).await? else {
            return Err(wrong_outcome());
        };
        let id = self.hub.store_shot(link, Bytes::from(capture.png))?;
        Response::ok(ScreenshotResponse {
            url: format!("{}/s/{link}/shots/{id}.png", self.base_url),
            width: capture.width,
            height: capture.height,
            ..Default::default()
        })
    }
}
