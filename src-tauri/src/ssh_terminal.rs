use base64::{engine::general_purpose::STANDARD, Engine as _};
use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    fs,
    io::{Read, Write},
    path::Path,
    sync::{Arc, Mutex},
};
use tauri::{AppHandle, Emitter, State};
use uuid::Uuid;

pub const MAX_SSH_SESSIONS: usize = 4;
pub const MAX_SSH_WRITE_BYTES: usize = 65_536;
const MIN_COLS: u16 = 2;
const MAX_COLS: u16 = 500;
const MIN_ROWS: u16 = 1;
const MAX_ROWS: u16 = 200;

struct SshSession {
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    child: Box<dyn Child + Send + Sync>,
}

impl Drop for SshSession {
    fn drop(&mut self) {
        let _ = self.child.kill();
    }
}

#[derive(Default)]
pub struct SshTerminalManager {
    sessions: Arc<Mutex<HashMap<String, SshSession>>>,
}

impl Drop for SshTerminalManager {
    fn drop(&mut self) {
        if let Ok(mut sessions) = self.sessions.lock() {
            sessions.clear();
        }
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SshTerminalOutput {
    session_id: String,
    data: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SshTerminalClosed {
    session_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshTerminalOpenRequest {
    pub host: String,
    pub port: u16,
    pub user: String,
    #[serde(default)]
    pub identity_file: Option<String>,
    #[serde(default)]
    pub jump_host: Option<String>,
    pub cols: u16,
    pub rows: u16,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ValidatedSshConfig {
    pub host: String,
    pub port: u16,
    pub user: String,
    pub identity_file: Option<String>,
    pub jump_host: Option<String>,
    pub cols: u16,
    pub rows: u16,
}

pub fn validate_dimensions(cols: u16, rows: u16) -> Result<PtySize, String> {
    if !(MIN_COLS..=MAX_COLS).contains(&cols) || !(MIN_ROWS..=MAX_ROWS).contains(&rows) {
        return Err(format!(
            "Dimensi terminal di luar batas (cols {MIN_COLS}-{MAX_COLS}, rows {MIN_ROWS}-{MAX_ROWS})"
        ));
    }
    Ok(PtySize {
        cols,
        rows,
        pixel_width: 0,
        pixel_height: 0,
    })
}

pub fn validate_host(raw: &str) -> Result<String, String> {
    if raw.is_empty() {
        return Err("Host SSH wajib diisi".to_string());
    }
    if raw.len() > 253 {
        return Err("Host SSH terlalu panjang (maksimal 253 karakter)".to_string());
    }
    if raw.starts_with('-') {
        return Err("Host SSH tidak boleh diawali hyphen (-)".to_string());
    }
    if raw.contains(':') || raw.contains('[') || raw.contains(']') {
        return Err("Alamat IPv6 dengan titik dua atau kurung siku belum didukung di v1".to_string());
    }
    if raw.bytes().any(|byte| byte.is_ascii_whitespace() || byte.is_ascii_control()) {
        return Err("Host SSH tidak boleh mengandung spasi atau karakter kontrol".to_string());
    }
    if raw.starts_with('.') || raw.ends_with('.') || raw.ends_with('-') || raw.contains("..") {
        return Err("Format host SSH tidak valid".to_string());
    }
    if !raw
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || byte == b'.' || byte == b'-')
    {
        return Err("Host SSH hanya boleh berisi huruf ASCII, angka, titik, dan hyphen".to_string());
    }
    for label in raw.split('.') {
        if label.is_empty() || label.len() > 63 || label.starts_with('-') || label.ends_with('-') {
            return Err("Label hostname SSH tidak valid".to_string());
        }
    }
    Ok(raw.to_string())
}

pub fn validate_user(raw: &str) -> Result<String, String> {
    if raw.is_empty() {
        return Err("User SSH wajib diisi".to_string());
    }
    if raw.len() > 64 {
        return Err("User SSH terlalu panjang (maksimal 64 karakter)".to_string());
    }
    if raw.starts_with('-') {
        return Err("User SSH tidak boleh diawali hyphen (-)".to_string());
    }
    if raw.bytes().any(|byte| byte.is_ascii_whitespace() || byte.is_ascii_control()) {
        return Err("User SSH tidak boleh mengandung spasi atau karakter kontrol".to_string());
    }
    if !raw
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-'))
    {
        return Err("User SSH hanya boleh berisi huruf ASCII, angka, underscore, titik, dan hyphen".to_string());
    }
    Ok(raw.to_string())
}

pub fn validate_port(port: u16) -> Result<u16, String> {
    if port == 0 {
        return Err("Port SSH harus di antara 1 sampai 65535".to_string());
    }
    Ok(port)
}

pub fn validate_jump_host(raw: &str) -> Result<String, String> {
    if raw.is_empty() {
        return Err("Jump host tidak boleh kosong".to_string());
    }
    if raw.starts_with('-') {
        return Err("Jump host tidak boleh diawali hyphen (-)".to_string());
    }
    if raw.bytes().any(|byte| byte.is_ascii_whitespace() || byte.is_ascii_control()) {
        return Err("Jump host tidak boleh mengandung spasi atau karakter kontrol".to_string());
    }
    if let Some((user_part, host_part)) = raw.split_once('@') {
        let user = validate_user(user_part).map_err(|error| format!("Jump host user tidak valid: {error}"))?;
        let host = validate_host(host_part).map_err(|error| format!("Jump host tidak valid: {error}"))?;
        Ok(format!("{user}@{host}"))
    } else {
        validate_host(raw).map_err(|error| format!("Jump host tidak valid: {error}"))
    }
}

pub fn validate_identity_file(raw: &str) -> Result<String, String> {
    if raw.is_empty() {
        return Err("Path identity file tidak boleh kosong".to_string());
    }
    if raw.starts_with('-') {
        return Err("Path identity file tidak boleh diawali hyphen (-)".to_string());
    }
    if raw.bytes().any(|byte| byte == 0 || byte.is_ascii_control()) {
        return Err("Path identity file mengandung karakter kontrol yang tidak valid".to_string());
    }
    let path = Path::new(raw);
    let metadata = fs::metadata(path)
        .map_err(|_| format!("Identity file tidak ditemukan atau tidak dapat dibaca: {raw}"))?;
    if !metadata.is_file() {
        return Err(format!("Identity file harus berupa berkas biasa, bukan folder: {raw}"));
    }
    Ok(raw.to_string())
}

pub fn validate_open_request(request: &SshTerminalOpenRequest) -> Result<ValidatedSshConfig, String> {
    let host = validate_host(&request.host)?;
    let port = validate_port(request.port)?;
    let user = validate_user(&request.user)?;
    validate_dimensions(request.cols, request.rows)?;

    let identity_file = match request.identity_file.as_deref() {
        None | Some("") => None,
        Some(value) => Some(validate_identity_file(value)?),
    };

    let jump_host = match request.jump_host.as_deref() {
        None | Some("") => None,
        Some(value) => Some(validate_jump_host(value)?),
    };

    Ok(ValidatedSshConfig {
        host,
        port,
        user,
        identity_file,
        jump_host,
        cols: request.cols,
        rows: request.rows,
    })
}

pub fn build_ssh_args(config: &ValidatedSshConfig) -> Vec<String> {
    let mut args = Vec::with_capacity(9);
    args.push("-p".to_string());
    args.push(config.port.to_string());
    if let Some(identity_file) = &config.identity_file {
        args.push("-i".to_string());
        args.push(identity_file.clone());
    }
    if let Some(jump_host) = &config.jump_host {
        args.push("-J".to_string());
        args.push(jump_host.clone());
    }
    args.push("-o".to_string());
    args.push("StrictHostKeyChecking=ask".to_string());
    args.push(format!("{}@{}", config.user, config.host));
    args
}

fn ssh_executable() -> &'static str {
    if cfg!(windows) {
        "ssh.exe"
    } else {
        "ssh"
    }
}

#[tauri::command]
pub async fn ssh_terminal_open(
    app: AppHandle,
    state: State<'_, SshTerminalManager>,
    request: SshTerminalOpenRequest,
) -> Result<String, String> {
    let config = validate_open_request(&request)?;
    let initial_size = validate_dimensions(config.cols, config.rows)?;

    {
        let sessions = state
            .sessions
            .lock()
            .map_err(|_| "Manajer sesi SSH sedang tidak tersedia".to_string())?;
        if sessions.len() >= MAX_SSH_SESSIONS {
            return Err(format!(
                "Batas sesi SSH tercapai (maksimal {MAX_SSH_SESSIONS} sesi aktif)"
            ));
        }
    }

    let args = build_ssh_args(&config);
    let pair = native_pty_system()
        .openpty(initial_size)
        .map_err(|error| format!("Gagal membuka PTY untuk SSH: {error}"))?;

    let mut command = CommandBuilder::new(ssh_executable());
    for arg in &args {
        command.arg(arg);
    }
    command.env("TERM", "xterm-256color");

    let mut child = pair
        .slave
        .spawn_command(command)
        .map_err(|error| format!("Gagal menjalankan ssh.exe: {error}"))?;
    let mut reader = pair.master.try_clone_reader().map_err(|error| {
        let _ = child.kill();
        format!("Gagal membaca output PTY SSH: {error}")
    })?;
    let writer = pair.master.take_writer().map_err(|error| {
        let _ = child.kill();
        format!("Gagal membuka input PTY SSH: {error}")
    })?;

    let session_id = Uuid::new_v4().to_string();
    {
        let mut sessions = state
            .sessions
            .lock()
            .map_err(|_| "Manajer sesi SSH sedang tidak tersedia".to_string())?;
        if sessions.len() >= MAX_SSH_SESSIONS {
            let _ = child.kill();
            return Err(format!(
                "Batas sesi SSH tercapai (maksimal {MAX_SSH_SESSIONS} sesi aktif)"
            ));
        }
        sessions.insert(
            session_id.clone(),
            SshSession {
                master: pair.master,
                writer,
                child,
            },
        );
    }

    let sessions = Arc::clone(&state.sessions);
    let output_id = session_id.clone();
    std::thread::spawn(move || {
        let mut buffer = [0u8; 16 * 1024];
        loop {
            match reader.read(&mut buffer) {
                Ok(0) | Err(_) => break,
                Ok(count) => {
                    let _ = app.emit(
                        "ssh-terminal-output",
                        SshTerminalOutput {
                            session_id: output_id.clone(),
                            data: STANDARD.encode(&buffer[..count]),
                        },
                    );
                }
            }
        }
        if let Ok(mut sessions) = sessions.lock() {
            sessions.remove(&output_id);
        }
        let _ = app.emit(
            "ssh-terminal-closed",
            SshTerminalClosed {
                session_id: output_id,
            },
        );
    });

    Ok(session_id)
}

#[tauri::command]
pub fn ssh_terminal_write(
    state: State<'_, SshTerminalManager>,
    session_id: String,
    data: String,
) -> Result<(), String> {
    if data.len() > MAX_SSH_WRITE_BYTES {
        return Err("Input terminal SSH terlalu besar (batas 64 KiB)".to_string());
    }
    let mut sessions = state
        .sessions
        .lock()
        .map_err(|_| "Manajer sesi SSH sedang tidak tersedia".to_string())?;
    let session = sessions
        .get_mut(&session_id)
        .ok_or_else(|| "Sesi SSH sudah berakhir".to_string())?;
    session
        .writer
        .write_all(data.as_bytes())
        .map_err(|error| format!("Gagal mengirim input ke sesi SSH: {error}"))?;
    let _ = session.writer.flush();
    Ok(())
}

#[tauri::command]
pub fn ssh_terminal_resize(
    state: State<'_, SshTerminalManager>,
    session_id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    let new_size = validate_dimensions(cols, rows)?;
    let mut sessions = state
        .sessions
        .lock()
        .map_err(|_| "Manajer sesi SSH sedang tidak tersedia".to_string())?;
    let session = sessions
        .get_mut(&session_id)
        .ok_or_else(|| "Sesi SSH sudah berakhir".to_string())?;
    session
        .master
        .resize(new_size)
        .map_err(|error| format!("Gagal mengubah ukuran terminal SSH: {error}"))
}

#[tauri::command]
pub fn ssh_terminal_close(
    state: State<'_, SshTerminalManager>,
    session_id: String,
) -> Result<(), String> {
    let mut sessions = state
        .sessions
        .lock()
        .map_err(|_| "Manajer sesi SSH sedang tidak tersedia".to_string())?;
    sessions.remove(&session_id);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use tempfile::{tempdir, NamedTempFile};

    fn sample_request() -> SshTerminalOpenRequest {
        SshTerminalOpenRequest {
            host: "100.64.0.10".to_string(),
            port: 22,
            user: "muse".to_string(),
            identity_file: None,
            jump_host: None,
            cols: 100,
            rows: 30,
        }
    }

    #[test]
    fn builds_minimal_structured_argv() {
        let validated = validate_open_request(&sample_request()).expect("valid request");
        let args = build_ssh_args(&validated);
        assert_eq!(
            args,
            vec![
                "-p",
                "22",
                "-o",
                "StrictHostKeyChecking=ask",
                "muse@100.64.0.10"
            ]
        );
    }

    #[test]
    fn builds_full_structured_argv_with_identity_and_jump_host() {
        let mut key_file = NamedTempFile::new().expect("create temp key");
        writeln!(key_file, "dummy-test-key").expect("write temp key");
        let key_path = key_file.path().to_string_lossy().to_string();

        let mut req = sample_request();
        req.host = "app-node-1.example.com".to_string();
        req.port = 2222;
        req.user = "deploy_user".to_string();
        req.identity_file = Some(key_path.clone());
        req.jump_host = Some("bastion@jump.example.com".to_string());

        let validated = validate_open_request(&req).expect("valid full request");
        let args = build_ssh_args(&validated);
        assert_eq!(
            args,
            vec![
                "-p",
                "2222",
                "-i",
                key_path.as_str(),
                "-J",
                "bastion@jump.example.com",
                "-o",
                "StrictHostKeyChecking=ask",
                "deploy_user@app-node-1.example.com"
            ]
        );
    }

    #[test]
    fn rejects_leading_hyphen_values() {
        let mut req = sample_request();
        req.host = "-oProxyCommand=calc".to_string();
        assert!(validate_open_request(&req).is_err());

        let mut req = sample_request();
        req.user = "-root".to_string();
        assert!(validate_open_request(&req).is_err());

        let mut req = sample_request();
        req.jump_host = Some("-oProxyCommand=calc".to_string());
        assert!(validate_open_request(&req).is_err());

        let mut req = sample_request();
        req.jump_host = Some("ops@-badhost".to_string());
        assert!(validate_open_request(&req).is_err());

        let mut req = sample_request();
        req.identity_file = Some("-i/tmp/id_rsa".to_string());
        assert!(validate_open_request(&req).is_err());
    }

    #[test]
    fn rejects_ipv6_brackets_colons_and_shell_metacharacters() {
        for bad_host in [
            "[::1]",
            "2001:db8::1",
            "host:2222",
            "host;whoami",
            "host && dir",
            "host$(id)",
            "host|cat",
            "bad..host",
            ".leadingdot",
            "trailingdot.",
            "",
        ] {
            assert!(
                validate_host(bad_host).is_err(),
                "expected host to be rejected: {bad_host}"
            );
        }
    }

    #[test]
    fn rejects_invalid_user_port_jump_and_identity() {
        assert!(validate_user("").is_err());
        assert!(validate_user("user name").is_err());
        assert!(validate_user("user@host").is_err());
        assert!(validate_user("user;id").is_err());
        assert!(validate_port(0).is_err());
        assert!(validate_port(65535).is_ok());

        assert!(validate_jump_host("bastion.local").is_ok());
        assert!(validate_jump_host("a@b@c").is_err());
        assert!(validate_jump_host("@bastion").is_err());
        assert!(validate_jump_host("user@").is_err());
        assert!(validate_jump_host("user@[::1]").is_err());
        assert!(validate_jump_host("host1,host2").is_err());

        assert!(validate_identity_file("D:\\definitely-does-not-exist-ssh-key-file").is_err());
        let dir = tempdir().expect("create temp dir");
        assert!(validate_identity_file(&dir.path().to_string_lossy()).is_err());
    }

    #[test]
    fn validates_terminal_dimensions() {
        assert!(validate_dimensions(80, 24).is_ok());
        assert!(validate_dimensions(1, 24).is_err());
        assert!(validate_dimensions(501, 24).is_err());
        assert!(validate_dimensions(80, 0).is_err());
        assert!(validate_dimensions(80, 201).is_err());
    }
}
