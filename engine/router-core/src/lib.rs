//! Core Rust routing engine for London Commute Map.
//!
//! Provides zero-`unsafe` canonical binary snapshot codecs, a search for the
//! shortest journeys to work and home, seeded Monte Carlo P50/P90 reliability
//! simulation, single-pass H3 hex projection, dual-pin overlap, and journey
//! explainability.

#![forbid(unsafe_code)]

pub mod fixtures;
pub mod frequency;
pub mod monte_carlo;
pub mod raptor;
pub mod snapshot;
