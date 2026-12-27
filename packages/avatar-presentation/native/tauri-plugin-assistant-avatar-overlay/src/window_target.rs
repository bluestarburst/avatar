//! Fixed independent avatar frontend boundary. Never target the chatbot `main` window.
pub(crate) const AVATAR_WINDOW_LABEL: &str = "avatar";

pub(crate) fn caller_label(label: &str) -> Result<(), String> {
    if label != AVATAR_WINDOW_LABEL {
        return Err("Overlay commands require the avatar WebView.".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_only_the_fixed_avatar_caller() {
        assert!(caller_label("avatar").is_ok());
        for label in ["main", "", "Avatar", "avatar-child", "avatar/main", "*", "avatar*", " avatar", "avatar "] {
            assert!(caller_label(label).is_err(), "unexpected allowed caller: {label:?}");
        }
    }

    #[test]
    fn caller_and_tray_use_the_same_fixed_target() {
        assert_eq!(AVATAR_WINDOW_LABEL, "avatar");
        assert!(caller_label(AVATAR_WINDOW_LABEL).is_ok());
        assert_ne!(AVATAR_WINDOW_LABEL, "main");
    }
}
