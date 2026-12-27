//! The names of the file tools, shared by the app and the `avatar` command.
pub const TOOLS: &str = "avatar.files.";
pub const FIND_TOOL: &str = "avatar.files.find";
/// Each change is a tool of its own, so a Fabric policy can allow one and refuse another.
pub const ACTIONS: [&str; 5] = ["copy", "move", "rename", "delete", "send"];
