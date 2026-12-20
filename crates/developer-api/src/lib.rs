//! Optional HTTP access to existing host runtimes. This crate never starts a
//! model, Hermes, a tool, a scheduler or an OpenRTC connection.
mod agents;
mod gateway;
mod store;
pub use gateway::{AgentTarget, EnrolledProxyResponse, Gateway, Running, RuntimeTargets};
pub use store::{ClientKey, IssueKey, IssuedKey, Settings, Snapshot};

pub type Result<T> = std::result::Result<T, String>;
