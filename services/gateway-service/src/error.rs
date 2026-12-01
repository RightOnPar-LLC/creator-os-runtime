//! API errors: one shape for every gateway failure.
//!
//! The gateway never leaks upstream detail to the caller beyond the error
//! code; the detail goes to stderr on the VM.

use axum::Json;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use serde_json::json;

#[derive(Debug, Clone)]
pub enum ApiError {
    Unauthorized,
    Forbidden,
    NotFound,
    BadRequest(String),
    RateLimited,
    Upstream(String),
}

impl ApiError {
    fn status_and_code(&self) -> (StatusCode, &'static str) {
        match self {
            ApiError::Unauthorized => (StatusCode::UNAUTHORIZED, "unauthorized"),
            ApiError::Forbidden => (StatusCode::FORBIDDEN, "forbidden"),
            ApiError::NotFound => (StatusCode::NOT_FOUND, "not_found"),
            ApiError::BadRequest(_) => (StatusCode::BAD_REQUEST, "bad_request"),
            ApiError::RateLimited => (StatusCode::TOO_MANY_REQUESTS, "rate_limited"),
            ApiError::Upstream(_) => (StatusCode::BAD_GATEWAY, "upstream_error"),
        }
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let (status, code) = self.status_and_code();
        if let ApiError::BadRequest(d) = &self {
            eprintln!("[gateway] bad_request: {d}");
        }
        if let ApiError::Upstream(d) = &self {
            eprintln!("[gateway] upstream error: {d}");
        }
        let mut resp = (
            status,
            Json(json!({ "ok": false, "error": code })),
        )
            .into_response();
        if matches!(self, ApiError::RateLimited) {
            resp.headers_mut().insert(
                "retry-after",
                "1".parse().expect("static header value"),
            );
        }
        resp
    }
}

impl From<tokio_postgres::Error> for ApiError {
    fn from(e: tokio_postgres::Error) -> Self {
        ApiError::Upstream(format!("postgres: {e}"))
    }
}
