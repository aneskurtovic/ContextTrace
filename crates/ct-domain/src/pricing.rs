//! Published list prices and the port that resolves their recorded history.

use crate::TokenUsage;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

/// USD per million tokens, expressed in microdollars.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModelRate {
    pub input_per_million: u64,
    pub cache_read_per_million: u64,
    pub cache_write_per_million: u64,
    /// Optional for legacy flat-rate contracts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_write_1h_per_million: Option<u64>,
    pub output_per_million: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PriceQuote {
    pub rate: ModelRate,
    pub version: String,
    pub source: String,
    pub warning: String,
    /// Whether this price is final: it came from a revision list fetched
    /// after the request's day had ended, so no later lookup can change it.
    #[serde(skip)]
    pub settled: bool,
}

/// Why a request could not be priced, and whether that can change.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct QuoteError {
    pub reason: String,
    /// True when asking again cannot price the request: the model is absent
    /// from a final revision, for example. False for network failures, stale
    /// or still-changing revision lists, and requests without a timestamp.
    #[serde(skip)]
    pub settled: bool,
}

impl QuoteError {
    pub fn settled(reason: impl Into<String>) -> Self {
        Self {
            reason: reason.into(),
            settled: true,
        }
    }

    pub fn provisional(reason: impl Into<String>) -> Self {
        Self {
            reason: reason.into(),
            settled: false,
        }
    }
}

impl std::fmt::Display for QuoteError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.reason)
    }
}

impl From<QuoteError> for String {
    fn from(error: QuoteError) -> Self {
        error.reason
    }
}

pub trait PricingProvider: Send + Sync {
    /// `None` requests current prices. A timestamp requests the upstream
    /// revision recorded at or before that instant, never today's substitute.
    fn quote(
        &self,
        model: &str,
        at: Option<DateTime<Utc>>,
        usage: TokenUsage,
    ) -> Result<PriceQuote, QuoteError>;
}

/// Application tests and embedders do not implicitly perform network I/O.
pub struct UnavailablePricing;

impl PricingProvider for UnavailablePricing {
    fn quote(
        &self,
        _model: &str,
        _at: Option<DateTime<Utc>>,
        _usage: TokenUsage,
    ) -> Result<PriceQuote, QuoteError> {
        Err(QuoteError::settled(
            "automatic pricing provider is unavailable",
        ))
    }
}
