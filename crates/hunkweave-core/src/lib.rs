//! Deterministic core domain types, config, diff ledger, storage, and verification for hunkweave.

pub mod collect;
pub mod config;
pub mod context;
pub mod discover;
pub mod export;
pub mod git;
pub mod ledger;
pub mod noise;
pub mod pr;
pub mod sanitize;
pub mod selection;
pub mod store;
pub mod types;
pub mod verifier;

pub use config::{Config, IgnoreMatcher};
pub use store::StateStore;
pub use types::CoreError;
