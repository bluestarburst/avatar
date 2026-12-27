//! What is never listed, searched, opened or sent, even inside a chosen folder:
//! hidden items, app data, password stores and keys.
use std::path::{Component, Path};

const EXCLUDED_DIRS: &[&str] = &[
    "$recycle.bin", "system volume information", "appdata", "application data", "application support",
    "programdata", "program files", "program files (x86)", "windows", "library", "system",
    "node_modules", "__pycache__", "venv", "site-packages", "keychains", "gnupg",
];
/// A folder the system shows as one item: an app, or an app's own library.
const PACKAGE_SUFFIXES: &[&str] = &[
    ".app", ".bundle", ".framework", ".photoslibrary", ".musiclibrary", ".tvlibrary", ".imovielibrary",
    ".agilekeychain", ".opvault", ".keychain", ".sparsebundle",
];
const SECRET_EXTENSIONS: &[&str] = &[
    "kdbx", "kdb", "1pif", "1pux", "opvault", "agilekeychain", "psafe3", "enpassdb", "enex-key",
    "keychain", "keychain-db", "pem", "key", "pfx", "p12", "p8", "jks", "keystore", "ppk", "gpg", "pgp",
    "asc", "ovpn", "mobileprovision", "env", "wallet", "rdp", "kwallet", "keytab",
];
const SECRET_NAMES: &[&str] = &[
    "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519", "wallet.dat", "credentials", "credentials.json", "credentials.csv",
    "accesskeys.csv", "logins.json", "key4.db", "login data", "cookies", "htpasswd", "netrc", "known_hosts",
    "authorized_keys", "secrets.json", "secrets.yaml", "secrets.yml", "secrets.toml", "ntuser.dat",
];
/// Words in a name that mark an exported password list or recovery sheet.
const SECRET_PHRASES: &[&str] = &[
    "password", "passwords", "passwort", "passcode", "passcodes", "passphrase", "recovery code", "recovery codes", "recovery key",
    "recovery phrase", "backup codes", "seed phrase", "private key", "secret key", "api key", "api keys", "service account",
];

fn words(name: &str) -> String {
    let mut out = String::with_capacity(name.len() + 2);
    out.push(' ');
    for c in name.chars() {
        out.push(if c.is_alphanumeric() { c.to_ascii_lowercase() } else { ' ' });
    }
    out.push(' ');
    out.split_whitespace().fold(String::from(" "), |all, word| all + word + " ")
}

/// Whether one file or folder name is off limits, whatever holds it.
pub fn name_excluded(name: &str, is_dir: bool) -> bool {
    let lower = name.to_lowercase();
    if lower.is_empty() || lower.starts_with('.') || lower.starts_with("~$") {
        return true;
    }
    if PACKAGE_SUFFIXES.iter().any(|suffix| lower.ends_with(suffix)) {
        return true;
    }
    if is_dir {
        return EXCLUDED_DIRS.contains(&lower.as_str());
    }
    let extension = lower.rsplit_once('.').map(|(_, ext)| ext).unwrap_or_default();
    let stem = lower.split('.').next().unwrap_or_default();
    if SECRET_EXTENSIONS.contains(&extension) || SECRET_NAMES.contains(&lower.as_str()) || SECRET_NAMES.contains(&stem) {
        return true;
    }
    let words = words(name);
    SECRET_PHRASES.iter().any(|phrase| words.contains(&format!(" {phrase} ")))
}

/// Whether anything between a chosen folder and the item is off limits.
pub fn relative_excluded(relative: &Path) -> bool {
    let parts: Vec<_> = relative.components().collect();
    parts.iter().enumerate().any(|(index, part)| match part {
        Component::Normal(name) => name.to_str().is_none_or(|name| name_excluded(name, index + 1 < parts.len())),
        _ => true,
    })
}

/// Text that is a private key, whatever its file is called.
pub fn text_is_secret(text: &str) -> bool {
    text.contains("-----BEGIN ") && text.contains("PRIVATE KEY")
}

/// Marked hidden or system by the operating system.
pub fn hidden(metadata: &std::fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const HIDDEN_OR_SYSTEM: u32 = 0x2 | 0x4;
        metadata.file_attributes() & HIDDEN_OR_SYSTEM != 0
    }
    #[cfg(target_os = "macos")]
    {
        use std::os::macos::fs::MetadataExt;
        metadata.st_flags() & libc::UF_HIDDEN != 0
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = metadata;
        false
    }
}

/// Kept in the cloud only. Reading it would download it, so only its name is used.
pub fn cloud_only(metadata: &std::fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const OFFLINE_OR_RECALL: u32 = 0x1000 | 0x4_0000 | 0x40_0000;
        metadata.file_attributes() & OFFLINE_OR_RECALL != 0
    }
    #[cfg(target_os = "macos")]
    {
        use std::os::macos::fs::MetadataExt;
        const SF_DATALESS: u32 = 0x4000_0000;
        metadata.st_flags() & SF_DATALESS != 0
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = metadata;
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn secrets_app_data_and_hidden_items_stay_out() {
        for name in [".env", ".ssh", "vault.kdbx", "server.pem", "id_rsa", "id_ed25519.pub", "My Passwords.xlsx", "github-recovery-codes.txt",
            "service_account.json", "prod.env", "wallet.dat", "~$report.docx", "Login Data"] {
            assert!(name_excluded(name, false), "{name}");
        }
        for name in ["AppData", "Library", "node_modules", "Photos.photoslibrary", "Chrome.app", ".git"] {
            assert!(name_excluded(name, true), "{name}");
        }
    }

    #[test]
    fn ordinary_files_stay_in() {
        for name in ["Keynote speech.pdf", "monkey.jpg", "passport scan.jpg", "Library card.pdf", "keys to success.docx", "environment.md"] {
            assert!(!name_excluded(name, false), "{name}");
        }
    }

    #[test]
    fn an_excluded_parent_or_a_way_out_excludes_the_file() {
        assert!(relative_excluded(Path::new("project/.git/config.txt")));
        assert!(relative_excluded(Path::new("backup/AppData/notes.txt")));
        assert!(relative_excluded(Path::new("../elsewhere.txt")));
        assert!(!relative_excluded(Path::new("Taxes/2025/return.pdf")));
    }
}
