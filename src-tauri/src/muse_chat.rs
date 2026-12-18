use crate::muse_continuity::{
    choose_non_overwriting_article_path, ensure_no_symlink_chain, ensure_shared_workspace,
    ensure_within_canonical_root, format_compact_utc, format_rfc3339_utc, list_jobs_in_shared,
    now_unix_secs, read_job_snapshot, resolve_workspace_root_and_assets_dir,
    sanitize_article_filename, update_shared_state_file, validate_account_id, validate_job_id,
    validate_relative_workspace_subpath, validate_result_relative_file, validate_shared_folder,
    write_file_atomic, MuseChatJobContext, MuseJobRequestFile, MuseJobSnapshot, MuseJobStatusFile,
    MuseResultFile, MuseStatusHistoryEntry, SharedAccountSummary, PROTOCOL_VERSION,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashSet,
    fs::{self, OpenOptions},
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
};
use tauri::AppHandle;
use uuid::Uuid;

pub const CHAT_JOB_TYPE: &str = "chat";
pub const MAX_CHAT_PROMPT_BYTES: usize = 64 * 1024;
pub const MAX_CHAT_SELECTION_BYTES: usize = 32 * 1024;
pub const MAX_CHAT_REPLY_BYTES: usize = 2 * 1024 * 1024;
const MAX_WORKSPACE_FOLDER_BYTES: usize = 512;
const MAX_CHAT_TITLE_CHARS: usize = 160;
const DEFAULT_CHAT_TITLE: &str = "New chat";

fn default_chat_protocol_version() -> u32 {
    PROTOCOL_VERSION
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MuseChatLastContext {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub article_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_folder: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MuseChatMeta {
    pub id: String,
    pub title: String,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default = "default_chat_protocol_version")]
    pub protocol_version: u32,
    #[serde(default)]
    pub message_count: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_job_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_context: Option<MuseChatLastContext>,
    #[serde(default)]
    pub archived: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MuseChatMessageContextSummary {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub article_path: Option<String>,
    #[serde(default)]
    pub has_selection: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MuseChatMessage {
    pub seq: u64,
    pub message_id: String,
    pub role: String,
    pub at: String,
    pub job_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub in_reply_to: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    pub content_markdown: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context: Option<MuseChatMessageContextSummary>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MuseChatListRequest {
    pub shared_folder: String,
    #[serde(default)]
    pub active_account_id: String,
    #[serde(default)]
    pub active_account_label: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MuseChatCreateRequest {
    pub shared_folder: String,
    pub active_account_id: String,
    #[serde(default)]
    pub active_account_label: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub accounts: Vec<SharedAccountSummary>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MuseChatSendRequest {
    pub shared_folder: String,
    pub active_account_id: String,
    #[serde(default)]
    pub active_account_label: String,
    pub chat_id: String,
    pub prompt: String,
    #[serde(default)]
    pub context: Option<MuseChatJobContext>,
    #[serde(default)]
    pub accounts: Vec<SharedAccountSummary>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MuseChatPollRequest {
    pub shared_folder: String,
    pub active_account_id: String,
    #[serde(default)]
    pub active_account_label: String,
    pub chat_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MuseChatDeleteRequest {
    pub shared_folder: String,
    pub active_account_id: String,
    #[serde(default)]
    pub active_account_label: String,
    pub chat_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MuseChatSaveArticleRequest {
    #[serde(default)]
    pub shared_folder: String,
    #[serde(default)]
    pub active_account_id: String,
    #[serde(default)]
    pub active_account_label: String,
    pub title: String,
    pub markdown: String,
    #[serde(default)]
    pub target_folder: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MuseChatSendResponse {
    pub chat: MuseChatMeta,
    pub message: MuseChatMessage,
    pub job: MuseJobSnapshot,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MuseChatPollResponse {
    pub chat: MuseChatMeta,
    pub messages: Vec<MuseChatMessage>,
    pub jobs: Vec<MuseJobSnapshot>,
    pub imported_message_ids: Vec<String>,
    pub import_errors: Vec<String>,
    pub pending_chat_jobs_count: usize,
    pub active_chat_jobs_count: usize,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MuseChatDeleteResponse {
    pub chat_id: String,
    pub trashed_path: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MuseChatSaveArticleResponse {
    pub article_relative_path: String,
    pub article_absolute_path: String,
}

fn resolve_account_label<'a>(label: &'a str, fallback_id: &'a str) -> &'a str {
    let trimmed = label.trim();
    if trimmed.is_empty() {
        fallback_id
    } else {
        trimmed
    }
}

fn sanitize_chat_title(raw: Option<&str>) -> String {
    let cleaned = raw
        .unwrap_or("")
        .chars()
        .map(|ch| if ch.is_control() { ' ' } else { ch })
        .collect::<String>();
    let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    let clipped: String = collapsed.chars().take(MAX_CHAT_TITLE_CHARS).collect();
    let final_title = clipped.trim();
    if final_title.is_empty() {
        DEFAULT_CHAT_TITLE.to_string()
    } else {
        final_title.to_string()
    }
}

fn derive_title_from_prompt(prompt: &str) -> String {
    for line in prompt.lines() {
        let stripped = line.trim().trim_start_matches('#').trim();
        if stripped.is_empty() {
            continue;
        }
        let cleaned = stripped
            .chars()
            .map(|ch| if ch.is_control() { ' ' } else { ch })
            .collect::<String>();
        let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
        let clipped: String = collapsed.chars().take(64).collect();
        let trimmed = clipped.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    DEFAULT_CHAT_TITLE.to_string()
}

fn is_default_chat_title(title: &str) -> bool {
    let trimmed = title.trim();
    trimmed.is_empty()
        || trimmed.eq_ignore_ascii_case(DEFAULT_CHAT_TITLE)
        || trimmed.eq_ignore_ascii_case("Chat baru")
}

pub fn validate_chat_prompt(raw: &str) -> Result<String, String> {
    if raw.bytes().any(|byte| byte == 0) {
        return Err("Pesan chat mengandung karakter NUL yang tidak valid".to_string());
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Pesan chat wajib diisi".to_string());
    }
    if trimmed.len() > MAX_CHAT_PROMPT_BYTES {
        return Err(format!(
            "Pesan chat melebihi batas maksimal {} KiB",
            MAX_CHAT_PROMPT_BYTES / 1024
        ));
    }
    Ok(trimmed.to_string())
}

fn validate_workspace_folder_context(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    if trimmed.len() > MAX_WORKSPACE_FOLDER_BYTES {
        return Err("Path folder workspace konteks terlalu panjang".to_string());
    }
    if trimmed
        .bytes()
        .any(|byte| byte == 0 || byte.is_ascii_control())
    {
        return Err("Folder workspace konteks mengandung karakter kontrol tidak valid".to_string());
    }
    if trimmed.starts_with(r"\\?\") || trimmed.starts_with(r"\\.\") {
        return Err("Path perangkat Windows tidak diizinkan untuk folder workspace".to_string());
    }
    if trimmed
        .replace('\\', "/")
        .split('/')
        .any(|segment| segment.trim() == "..")
    {
        return Err("Folder workspace konteks tidak boleh mengandung traversal (..)".to_string());
    }
    Ok(trimmed.to_string())
}

pub fn validate_chat_context(
    raw: Option<MuseChatJobContext>,
) -> Result<Option<MuseChatJobContext>, String> {
    let Some(ctx) = raw else {
        return Ok(None);
    };

    let article_path = match ctx.article_path.as_deref().map(str::trim) {
        Some(value) if !value.is_empty() => {
            let safe = validate_relative_workspace_subpath(value, "Path artikel konteks")?;
            if safe.is_empty() {
                None
            } else {
                Some(safe)
            }
        }
        _ => None,
    };

    let selection_text = match ctx.selection_text.as_deref() {
        Some(value) if !value.trim().is_empty() => {
            if value.bytes().any(|byte| byte == 0) {
                return Err(
                    "Teks seleksi konteks mengandung karakter NUL yang tidak valid".to_string(),
                );
            }
            if value.len() > MAX_CHAT_SELECTION_BYTES {
                return Err(format!(
                    "Teks seleksi konteks melebihi batas maksimal {} KiB",
                    MAX_CHAT_SELECTION_BYTES / 1024
                ));
            }
            Some(value.to_string())
        }
        _ => None,
    };

    let workspace_folder = match ctx.workspace_folder.as_deref().map(str::trim) {
        Some(value) if !value.is_empty() => {
            let safe = validate_workspace_folder_context(value)?;
            if safe.is_empty() {
                None
            } else {
                Some(safe)
            }
        }
        _ => None,
    };

    if article_path.is_none() && selection_text.is_none() && workspace_folder.is_none() {
        Ok(None)
    } else {
        Ok(Some(MuseChatJobContext {
            article_path,
            selection_text,
            workspace_folder,
        }))
    }
}

fn build_initial_chat_checkpoint(meta: &MuseChatMeta, account_id: &str) -> String {
    format!(
        "# Checkpoint Percakapan: {}\n\n\
- Chat ID: `{}`\n\
- Dibuat pada: `{}`\n\
- Akun aktif awal: `{}`\n\n\
## Ringkasan Konteks\n\
- Percakapan baru dimulai. Bagian ini diperbarui oleh akun Muse pemroses setiap selesai menjawab.\n\n\
## Keputusan dan Gaya\n\
- (belum ada)\n\n\
## Status Terakhir\n\
- Menunggu pesan pertama.\n",
        meta.title, meta.id, meta.created_at, account_id
    )
}

fn build_chat_job_checkpoint(
    job_id: &str,
    chat_id: &str,
    chat_title: &str,
    message_id: &str,
    account_id: &str,
    created_at: &str,
) -> String {
    format!(
        "# Checkpoint Job Chat {job_id}\n\n\
- Chat ID: `{chat_id}` ({chat_title})\n\
- Message ID: `{message_id}`\n\
- Dibuat pada: `{created_at}`\n\
- Akun aktif saat pengiriman: `{account_id}`\n\n\
## Acuan Konteks\n\
- Riwayat percakapan: `chats\\{chat_id}\\messages.jsonl` (hanya baca, jangan tulis langsung)\n\
- Checkpoint percakapan: `chats\\{chat_id}\\checkpoint.md`\n\n\
## Sudah Selesai\n\
- Pesan user tercatat di `messages.jsonl` dan job chat masuk antrean bersama.\n\n\
## Sisa Pekerjaan\n\
- Klaim job di `status.json`, baca riwayat dan checkpoint chat, tulis balasan ke `result\\reply.md` dan `result\\result.json`, lalu perbarui `chats\\{chat_id}\\checkpoint.md` dan `STATE.md`.\n"
    )
}

fn verify_chat_dir(shared_root: &Path, chat_id: &str) -> Result<(PathBuf, PathBuf), String> {
    let valid_chat_id = validate_job_id(chat_id)?;
    let canonical_shared = shared_root
        .canonicalize()
        .map_err(|error| format!("Folder ruang bersama tidak ditemukan: {error}"))?;
    let chats_root = ensure_no_symlink_chain(&canonical_shared, &["chats".to_string()])?;
    if !chats_root.is_dir() {
        return Err("Folder chats belum tersedia di ruang bersama".to_string());
    }
    let canonical_chats = ensure_within_canonical_root(&canonical_shared, &chats_root)?;
    let chat_dir = ensure_no_symlink_chain(&canonical_chats, &[valid_chat_id.clone()])?;
    if !chat_dir.is_dir() {
        return Err(format!("Folder chat tidak ditemukan: {valid_chat_id}"));
    }
    let canonical_chat_dir = ensure_within_canonical_root(&canonical_chats, &chat_dir)?;
    Ok((canonical_shared, canonical_chat_dir))
}

fn read_chat_meta(chat_dir: &Path) -> Result<MuseChatMeta, String> {
    let meta_path = ensure_no_symlink_chain(chat_dir, &["chat.json".to_string()])?;
    let verified = ensure_within_canonical_root(chat_dir, &meta_path)?;
    let raw = fs::read_to_string(&verified)
        .map_err(|error| format!("Gagal membaca chat.json: {error}"))?;
    let meta: MuseChatMeta = serde_json::from_str(&raw)
        .map_err(|error| format!("Format chat.json tidak valid: {error}"))?;
    validate_job_id(&meta.id)?;
    Ok(meta)
}

fn read_chat_messages(chat_dir: &Path) -> Result<Vec<MuseChatMessage>, String> {
    let messages_path = ensure_no_symlink_chain(chat_dir, &["messages.jsonl".to_string()])?;
    if !messages_path.exists() {
        return Ok(Vec::new());
    }
    let verified = ensure_within_canonical_root(chat_dir, &messages_path)?;
    let raw = fs::read_to_string(&verified)
        .map_err(|error| format!("Gagal membaca messages.jsonl: {error}"))?;
    let mut messages = Vec::new();
    let mut seen_ids = HashSet::new();
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(msg) = serde_json::from_str::<MuseChatMessage>(trimmed) else {
            continue;
        };
        if validate_job_id(&msg.message_id).is_err() || validate_job_id(&msg.job_id).is_err() {
            continue;
        }
        if msg.role != "user" && msg.role != "muse" {
            continue;
        }
        if seen_ids.insert(msg.message_id.clone()) {
            messages.push(msg);
        }
    }
    messages.sort_by(|a, b| a.seq.cmp(&b.seq).then_with(|| a.at.cmp(&b.at)));
    Ok(messages)
}

fn append_chat_message_jsonl(chat_dir: &Path, message: &MuseChatMessage) -> Result<(), String> {
    let messages_path = ensure_no_symlink_chain(chat_dir, &["messages.jsonl".to_string()])?;
    if messages_path.exists() {
        ensure_within_canonical_root(chat_dir, &messages_path)?;
    }

    let serialized = serde_json::to_string(message)
        .map_err(|error| format!("Gagal menyusun baris messages.jsonl: {error}"))?;

    let mut file = OpenOptions::new()
        .create(true)
        .read(true)
        .append(true)
        .open(&messages_path)
        .map_err(|error| format!("Gagal membuka messages.jsonl: {error}"))?;

    let file_len = file
        .metadata()
        .map_err(|error| format!("Gagal membaca metadata messages.jsonl: {error}"))?
        .len();

    let mut needs_leading_newline = false;
    if file_len > 0 {
        file.seek(SeekFrom::End(-1))
            .map_err(|error| format!("Gagal membaca akhir messages.jsonl: {error}"))?;
        let mut last_byte = [0u8; 1];
        file.read_exact(&mut last_byte)
            .map_err(|error| format!("Gagal memeriksa newline akhir messages.jsonl: {error}"))?;
        if last_byte[0] != b'\n' {
            needs_leading_newline = true;
        }
    }

    if needs_leading_newline {
        file.write_all(b"\n")
            .map_err(|error| format!("Gagal menulis pemisah baris messages.jsonl: {error}"))?;
    }
    file.write_all(serialized.as_bytes())
        .and_then(|_| file.write_all(b"\n"))
        .and_then(|_| file.sync_all())
        .map_err(|error| format!("Gagal menambah baris ke messages.jsonl: {error}"))?;

    Ok(())
}

fn write_chat_meta_atomic(chat_dir: &Path, meta: &MuseChatMeta) -> Result<(), String> {
    let meta_path = ensure_no_symlink_chain(chat_dir, &["chat.json".to_string()])?;
    let bytes = serde_json::to_vec_pretty(meta)
        .map_err(|error| format!("Gagal menyusun chat.json: {error}"))?;
    write_file_atomic(&meta_path, &bytes)
}

pub fn list_chats_in_shared(shared_root: &Path) -> Result<Vec<MuseChatMeta>, String> {
    if !shared_root.exists() {
        return Ok(Vec::new());
    }
    let canonical_shared = shared_root
        .canonicalize()
        .map_err(|error| format!("Folder ruang bersama tidak dapat diakses: {error}"))?;
    let chats_dir = ensure_no_symlink_chain(&canonical_shared, &["chats".to_string()])?;
    if !chats_dir.is_dir() {
        return Ok(Vec::new());
    }
    let canonical_chats = ensure_within_canonical_root(&canonical_shared, &chats_dir)?;
    let entries = fs::read_dir(&canonical_chats)
        .map_err(|error| format!("Gagal membaca folder chats: {error}"))?;

    let mut chats = Vec::new();
    for entry in entries.flatten() {
        let name_os = entry.file_name();
        let Some(name) = name_os.to_str() else {
            continue;
        };
        if name.starts_with('.') || validate_job_id(name).is_err() {
            continue;
        }
        let Ok(candidate) = ensure_no_symlink_chain(&canonical_chats, &[name.to_string()]) else {
            continue;
        };
        if !candidate.is_dir() {
            continue;
        }
        let Ok(verified_dir) = ensure_within_canonical_root(&canonical_chats, &candidate) else {
            continue;
        };
        let Ok(meta) = read_chat_meta(&verified_dir) else {
            continue;
        };
        if meta.id != name {
            continue;
        }
        chats.push(meta);
    }

    chats.sort_by(|a, b| {
        b.updated_at
            .cmp(&a.updated_at)
            .then_with(|| b.id.cmp(&a.id))
    });
    Ok(chats)
}

pub fn create_chat_in_shared(
    shared_root: &Path,
    active_account_id: &str,
    active_account_label: &str,
    title: Option<&str>,
    accounts: Option<&[SharedAccountSummary]>,
) -> Result<MuseChatMeta, String> {
    let valid_account = validate_account_id(active_account_id)?;
    let label = resolve_account_label(active_account_label, &valid_account);
    ensure_shared_workspace(shared_root, &valid_account, label, accounts)?;

    let canonical_shared = shared_root
        .canonicalize()
        .map_err(|error| format!("Folder ruang bersama tidak ditemukan: {error}"))?;
    let chats_dir = ensure_no_symlink_chain(&canonical_shared, &["chats".to_string()])?;
    let canonical_chats = ensure_within_canonical_root(&canonical_shared, &chats_dir)?;

    let now_secs = now_unix_secs();
    let now_iso = format_rfc3339_utc(now_secs);
    let short_id = &Uuid::new_v4().simple().to_string()[..8];
    let chat_id = format!("chat-{}-{short_id}", format_compact_utc(now_secs));
    validate_job_id(&chat_id)?;

    let chat_dir = ensure_no_symlink_chain(&canonical_chats, &[chat_id.clone()])?;
    fs::create_dir_all(&chat_dir)
        .map_err(|error| format!("Gagal membuat folder chat: {error}"))?;
    let canonical_chat_dir = ensure_within_canonical_root(&canonical_chats, &chat_dir)?;

    let meta = MuseChatMeta {
        id: chat_id,
        title: sanitize_chat_title(title),
        created_at: now_iso.clone(),
        updated_at: now_iso,
        protocol_version: PROTOCOL_VERSION,
        message_count: 0,
        last_job_id: None,
        last_context: None,
        archived: false,
    };

    write_chat_meta_atomic(&canonical_chat_dir, &meta)?;
    write_file_atomic(&canonical_chat_dir.join("messages.jsonl"), b"")?;

    let checkpoint_md = build_initial_chat_checkpoint(&meta, &valid_account);
    write_file_atomic(
        &canonical_chat_dir.join("checkpoint.md"),
        checkpoint_md.as_bytes(),
    )?;

    Ok(meta)
}

pub fn send_chat_message_in_shared(
    shared_root: &Path,
    active_account_id: &str,
    active_account_label: &str,
    chat_id: &str,
    prompt: &str,
    context: Option<MuseChatJobContext>,
    accounts: Option<&[SharedAccountSummary]>,
) -> Result<MuseChatSendResponse, String> {
    let valid_account = validate_account_id(active_account_id)?;
    let label = resolve_account_label(active_account_label, &valid_account);
    let valid_chat_id = validate_job_id(chat_id)?;
    let valid_prompt = validate_chat_prompt(prompt)?;
    let valid_context = validate_chat_context(context)?;

    ensure_shared_workspace(shared_root, &valid_account, label, accounts)?;
    let (canonical_shared, canonical_chat_dir) = verify_chat_dir(shared_root, &valid_chat_id)?;

    let mut meta = read_chat_meta(&canonical_chat_dir)?;
    if meta.id != valid_chat_id {
        return Err("ID chat pada chat.json tidak cocok dengan folder chat".to_string());
    }

    let existing_messages = read_chat_messages(&canonical_chat_dir)?;
    let next_seq = existing_messages
        .iter()
        .map(|msg| msg.seq)
        .max()
        .unwrap_or(0)
        + 1;

    let now_secs = now_unix_secs();
    let created_at = format_rfc3339_utc(now_secs);
    let compact_ts = format_compact_utc(now_secs);
    let msg_short = &Uuid::new_v4().simple().to_string()[..8];
    let job_short = &Uuid::new_v4().simple().to_string()[..8];

    let message_id = format!("msg-{compact_ts}-{msg_short}");
    let job_id = format!("job-chat-{compact_ts}-{job_short}");
    validate_job_id(&message_id)?;
    validate_job_id(&job_id)?;

    if existing_messages.is_empty() && is_default_chat_title(&meta.title) {
        meta.title = derive_title_from_prompt(&valid_prompt);
    }

    let job_dir = ensure_no_symlink_chain(
        &canonical_shared,
        &["jobs".to_string(), job_id.clone()],
    )?;
    fs::create_dir_all(job_dir.join("work"))
        .map_err(|error| format!("Gagal membuat folder work job chat: {error}"))?;
    fs::create_dir_all(job_dir.join("result"))
        .map_err(|error| format!("Gagal membuat folder result job chat: {error}"))?;
    let canonical_job_dir = ensure_within_canonical_root(&canonical_shared, &job_dir)?;

    let job_request = MuseJobRequestFile {
        id: job_id.clone(),
        created_at: created_at.clone(),
        account_id: valid_account.clone(),
        job_type: CHAT_JOB_TYPE.to_string(),
        title: meta.title.clone(),
        target_folder: String::new(),
        prompt: valid_prompt.clone(),
        protocol_version: PROTOCOL_VERSION,
        result_contract: Some(
            "Tulis balasan di jobs/<jobId>/result/reply.md dan result.json (status:'done'|'failed', articleFile:'reply.md', message). Perbarui chats/<chatId>/checkpoint.md dan STATE.md."
                .to_string(),
        ),
        topic: None,
        purpose: None,
        depth: None,
        language: None,
        stages: None,
        chat_id: Some(valid_chat_id.clone()),
        message_id: Some(message_id.clone()),
        context: valid_context.clone(),
    };
    let job_bytes = serde_json::to_vec_pretty(&job_request)
        .map_err(|error| format!("Gagal menyusun job.json chat: {error}"))?;
    write_file_atomic(&canonical_job_dir.join("job.json"), &job_bytes)?;

    let status_file = MuseJobStatusFile {
        status: "queued".to_string(),
        claimed_by: None,
        claimed_at: None,
        lease_until: None,
        heartbeat_at: None,
        imported_article_path: None,
        message: None,
        history: vec![MuseStatusHistoryEntry {
            at: created_at.clone(),
            account_id: valid_account.clone(),
            event: "created".to_string(),
            note: format!(
                "Job chat dibuat untuk percakapan {valid_chat_id} (pesan {message_id})."
            ),
        }],
        stages: None,
        current_stage: None,
        progress_percent: None,
        imported_package_dir: None,
    };
    let status_bytes = serde_json::to_vec_pretty(&status_file)
        .map_err(|error| format!("Gagal menyusun status.json chat: {error}"))?;
    write_file_atomic(&canonical_job_dir.join("status.json"), &status_bytes)?;

    let job_checkpoint = build_chat_job_checkpoint(
        &job_id,
        &valid_chat_id,
        &meta.title,
        &message_id,
        &valid_account,
        &created_at,
    );
    write_file_atomic(
        &canonical_job_dir.join("checkpoint.md"),
        job_checkpoint.as_bytes(),
    )?;

    let msg_context_summary = valid_context.as_ref().and_then(|ctx| {
        let has_selection = ctx
            .selection_text
            .as_deref()
            .map(|text| !text.trim().is_empty())
            .unwrap_or(false);
        if ctx.article_path.is_some() || has_selection {
            Some(MuseChatMessageContextSummary {
                article_path: ctx.article_path.clone(),
                has_selection,
            })
        } else {
            None
        }
    });

    let user_message = MuseChatMessage {
        seq: next_seq,
        message_id: message_id.clone(),
        role: "user".to_string(),
        at: created_at.clone(),
        job_id: job_id.clone(),
        in_reply_to: None,
        account_id: Some(valid_account.clone()),
        content_markdown: valid_prompt,
        context: msg_context_summary,
    };
    append_chat_message_jsonl(&canonical_chat_dir, &user_message)?;

    meta.updated_at = created_at.clone();
    meta.message_count = (existing_messages.len() as u64) + 1;
    meta.last_job_id = Some(job_id.clone());
    if let Some(ctx) = &valid_context {
        if ctx.article_path.is_some() || ctx.workspace_folder.is_some() {
            meta.last_context = Some(MuseChatLastContext {
                article_path: ctx.article_path.clone(),
                workspace_folder: ctx.workspace_folder.clone(),
            });
        }
    }
    write_chat_meta_atomic(&canonical_chat_dir, &meta)?;

    update_shared_state_file(
        &canonical_shared,
        &valid_account,
        label,
        &created_at,
        None,
        Some(&format!(
            "Job chat baru `{job_id}` untuk percakapan `{valid_chat_id}` ({}) ditambahkan oleh akun `{valid_account}`.",
            meta.title
        )),
    )?;

    let snapshot = read_job_snapshot(&canonical_job_dir, now_secs)
        .ok_or_else(|| "Gagal membaca snapshot job chat yang baru dibuat".to_string())?;

    Ok(MuseChatSendResponse {
        chat: meta,
        message: user_message,
        job: snapshot,
    })
}

fn read_bounded_reply_markdown(
    canonical_result_dir: &Path,
    article_file: &str,
) -> Result<String, String> {
    let rel_reply = validate_result_relative_file(article_file, "articleFile")?;
    let rel_parts: Vec<String> = rel_reply
        .components()
        .map(|part| part.as_os_str().to_string_lossy().to_string())
        .collect();
    let candidate = ensure_no_symlink_chain(canonical_result_dir, &rel_parts)?;
    let verified = ensure_within_canonical_root(canonical_result_dir, &candidate)?;
    if !verified.is_file() {
        return Err(format!(
            "Berkas balasan chat tidak ditemukan atau bukan berkas biasa: {article_file}"
        ));
    }

    let meta = fs::metadata(&verified)
        .map_err(|error| format!("Gagal memeriksa ukuran berkas balasan: {error}"))?;
    if meta.len() > MAX_CHAT_REPLY_BYTES as u64 {
        return Err(format!(
            "Berkas balasan melebihi batas maksimal {} MiB",
            MAX_CHAT_REPLY_BYTES / (1024 * 1024)
        ));
    }

    let bytes = fs::read(&verified)
        .map_err(|error| format!("Gagal membaca berkas balasan chat: {error}"))?;
    if bytes.len() > MAX_CHAT_REPLY_BYTES {
        return Err(format!(
            "Berkas balasan melebihi batas maksimal {} MiB",
            MAX_CHAT_REPLY_BYTES / (1024 * 1024)
        ));
    }
    if bytes.contains(&0) {
        return Err("Berkas balasan mengandung byte NUL yang tidak valid".to_string());
    }

    String::from_utf8(bytes)
        .map_err(|error| format!("Berkas balasan bukan teks UTF-8 valid: {error}"))
}

fn resolve_responder_account(
    status_file: &MuseJobStatusFile,
    fallback_account_id: &str,
) -> Option<String> {
    if let Some(claimed) = status_file
        .claimed_by
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        return Some(claimed.to_string());
    }
    for entry in status_file.history.iter().rev() {
        if matches!(
            entry.event.as_str(),
            "completed" | "done" | "running" | "claimed"
        ) && !entry.account_id.trim().is_empty()
        {
            return Some(entry.account_id.trim().to_string());
        }
    }
    Some(fallback_account_id.to_string())
}

fn sync_chat_job_result(
    canonical_shared: &Path,
    canonical_chat_dir: &Path,
    valid_chat_id: &str,
    valid_account: &str,
    account_label: &str,
    job: &MuseJobSnapshot,
    meta: &mut MuseChatMeta,
    messages: &mut Vec<MuseChatMessage>,
    existing_message_ids: &mut HashSet<String>,
    max_seq: &mut u64,
) -> Result<Option<String>, String> {
    let valid_job_id = validate_job_id(&job.id)?;
    let job_dir = ensure_no_symlink_chain(
        canonical_shared,
        &["jobs".to_string(), valid_job_id.clone()],
    )?;
    if !job_dir.is_dir() {
        return Ok(None);
    }
    let canonical_job_dir = ensure_within_canonical_root(canonical_shared, &job_dir)?;

    let status_path = ensure_no_symlink_chain(&canonical_job_dir, &["status.json".to_string()])?;
    let mut status_file: MuseJobStatusFile = fs::read_to_string(&status_path)
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or(MuseJobStatusFile {
            status: job.status.clone(),
            claimed_by: job.claimed_by.clone(),
            claimed_at: job.claimed_at.clone(),
            lease_until: job.lease_until.clone(),
            heartbeat_at: job.heartbeat_at.clone(),
            imported_article_path: job.imported_article_path.clone(),
            message: job.message.clone(),
            history: job.history.clone(),
            stages: job.stages.clone(),
            current_stage: job.current_stage.clone(),
            progress_percent: job.progress_percent,
            imported_package_dir: job.imported_package_dir.clone(),
        });

    if status_file.status == "imported" {
        return Ok(None);
    }

    let result_dir = ensure_no_symlink_chain(&canonical_job_dir, &["result".to_string()])?;
    if !result_dir.is_dir() {
        return Ok(None);
    }
    let canonical_result_dir = ensure_within_canonical_root(&canonical_job_dir, &result_dir)?;

    let result_json_path =
        ensure_no_symlink_chain(&canonical_result_dir, &["result.json".to_string()])?;
    if !result_json_path.is_file() {
        return Ok(None);
    }
    let verified_result_json =
        ensure_within_canonical_root(&canonical_result_dir, &result_json_path)?;
    let result_raw = fs::read_to_string(&verified_result_json)
        .map_err(|error| format!("Gagal membaca result.json untuk {valid_job_id}: {error}"))?;
    let result_file: MuseResultFile = serde_json::from_str(&result_raw)
        .map_err(|error| format!("Format result.json tidak valid untuk {valid_job_id}: {error}"))?;

    if result_file.id != valid_job_id {
        return Err(format!(
            "ID pada result.json tidak cocok dengan job {valid_job_id}"
        ));
    }

    let now_iso = format_rfc3339_utc(now_unix_secs());

    if result_file.status == "failed" {
        let fail_msg = result_file
            .message
            .clone()
            .unwrap_or_else(|| "Pemrosesan job chat gagal".to_string());
        if status_file.status != "failed" || status_file.message.as_deref() != Some(&fail_msg) {
            status_file.status = "failed".to_string();
            status_file.claimed_by = None;
            status_file.claimed_at = None;
            status_file.lease_until = None;
            status_file.heartbeat_at = Some(now_iso.clone());
            status_file.message = Some(fail_msg.clone());
            status_file.history.push(MuseStatusHistoryEntry {
                at: now_iso.clone(),
                account_id: valid_account.to_string(),
                event: "failed".to_string(),
                note: fail_msg.clone(),
            });
            let bytes = serde_json::to_vec_pretty(&status_file)
                .map_err(|error| format!("Gagal menyusun status.json gagal: {error}"))?;
            write_file_atomic(&status_path, &bytes)?;
            update_shared_state_file(
                canonical_shared,
                valid_account,
                account_label,
                &now_iso,
                None,
                Some(&format!("Job chat `{valid_job_id}` gagal: {fail_msg}")),
            )?;
        }
        return Ok(None);
    }

    if result_file.status != "done" {
        return Ok(None);
    }

    let reply_id = format!("reply-{valid_job_id}");
    validate_job_id(&reply_id)?;

    let mut newly_imported_id = None;
    if !existing_message_ids.contains(&reply_id) {
        let reply_file_name = result_file
            .article_file
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .unwrap_or("reply.md");
        let reply_markdown = read_bounded_reply_markdown(&canonical_result_dir, reply_file_name)?;

        *max_seq += 1;
        let reply_at = result_file
            .finished_at
            .clone()
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| now_iso.clone());
        let responder = resolve_responder_account(&status_file, valid_account);

        let reply_msg = MuseChatMessage {
            seq: *max_seq,
            message_id: reply_id.clone(),
            role: "muse".to_string(),
            at: reply_at,
            job_id: valid_job_id.clone(),
            in_reply_to: job.message_id.clone(),
            account_id: responder,
            content_markdown: reply_markdown,
            context: None,
        };

        append_chat_message_jsonl(canonical_chat_dir, &reply_msg)?;
        existing_message_ids.insert(reply_id.clone());
        messages.push(reply_msg);
        newly_imported_id = Some(reply_id.clone());

        meta.updated_at = now_iso.clone();
        meta.message_count = messages.len() as u64;
        meta.last_job_id = Some(valid_job_id.clone());
        write_chat_meta_atomic(canonical_chat_dir, meta)?;
    }

    status_file.status = "imported".to_string();
    status_file.claimed_by = None;
    status_file.claimed_at = None;
    status_file.lease_until = None;
    status_file.heartbeat_at = Some(now_iso.clone());
    status_file.message = result_file.message.clone();
    status_file.history.push(MuseStatusHistoryEntry {
        at: now_iso.clone(),
        account_id: valid_account.to_string(),
        event: "imported".to_string(),
        note: format!("Balasan diimpor ke chat {valid_chat_id} sebagai {reply_id}."),
    });
    let status_bytes = serde_json::to_vec_pretty(&status_file)
        .map_err(|error| format!("Gagal menyusun status.json sesudah impor chat: {error}"))?;
    write_file_atomic(&status_path, &status_bytes)?;

    update_shared_state_file(
        canonical_shared,
        valid_account,
        account_label,
        &now_iso,
        None,
        Some(&format!(
            "Balasan job chat `{valid_job_id}` diimpor ke percakapan `{valid_chat_id}` ({reply_id})."
        )),
    )?;

    Ok(newly_imported_id)
}

pub fn poll_chat_in_shared(
    shared_root: &Path,
    active_account_id: &str,
    active_account_label: &str,
    chat_id: &str,
) -> Result<MuseChatPollResponse, String> {
    let valid_account = validate_account_id(active_account_id)?;
    let label = resolve_account_label(active_account_label, &valid_account);
    let valid_chat_id = validate_job_id(chat_id)?;
    let (canonical_shared, canonical_chat_dir) = verify_chat_dir(shared_root, &valid_chat_id)?;

    let mut meta = read_chat_meta(&canonical_chat_dir)?;
    let mut messages = read_chat_messages(&canonical_chat_dir)?;
    let mut existing_message_ids: HashSet<String> = messages
        .iter()
        .map(|msg| msg.message_id.clone())
        .collect();
    let mut max_seq = messages.iter().map(|msg| msg.seq).max().unwrap_or(0);

    let now_secs = now_unix_secs();
    let all_jobs = list_jobs_in_shared(&canonical_shared, now_secs)?;
    let mut chat_jobs: Vec<MuseJobSnapshot> = all_jobs
        .iter()
        .filter(|job| {
            job.job_type == CHAT_JOB_TYPE && job.chat_id.as_deref() == Some(valid_chat_id.as_str())
        })
        .cloned()
        .collect();
    chat_jobs.sort_by(|a, b| a.created_at.cmp(&b.created_at).then_with(|| a.id.cmp(&b.id)));

    let mut imported_message_ids = Vec::new();
    let mut import_errors = Vec::new();

    for job in &chat_jobs {
        if job.status == "imported" {
            continue;
        }
        let should_sync = job.status == "done"
            || job.status == "failed"
            || (job.has_result
                && matches!(job.result_status.as_deref(), Some("done") | Some("failed")));
        if !should_sync {
            continue;
        }
        match sync_chat_job_result(
            &canonical_shared,
            &canonical_chat_dir,
            &valid_chat_id,
            &valid_account,
            label,
            job,
            &mut meta,
            &mut messages,
            &mut existing_message_ids,
            &mut max_seq,
        ) {
            Ok(Some(imported_id)) => imported_message_ids.push(imported_id),
            Ok(None) => {}
            Err(err) => import_errors.push(err),
        }
    }

    let refreshed_all_jobs = list_jobs_in_shared(&canonical_shared, now_unix_secs())?;
    let mut refreshed_chat_jobs: Vec<MuseJobSnapshot> = refreshed_all_jobs
        .iter()
        .filter(|job| {
            job.job_type == CHAT_JOB_TYPE && job.chat_id.as_deref() == Some(valid_chat_id.as_str())
        })
        .cloned()
        .collect();
    refreshed_chat_jobs.sort_by(|a, b| a.created_at.cmp(&b.created_at).then_with(|| a.id.cmp(&b.id)));

    let pending_chat_jobs_count = refreshed_all_jobs
        .iter()
        .filter(|job| {
            job.job_type == CHAT_JOB_TYPE
                && matches!(
                    job.status.as_str(),
                    "queued" | "claimed" | "running" | "ready-to-resume" | "done"
                )
        })
        .count();

    let active_chat_jobs_count = refreshed_all_jobs
        .iter()
        .filter(|job| {
            job.job_type == CHAT_JOB_TYPE && matches!(job.status.as_str(), "claimed" | "running")
        })
        .count();

    Ok(MuseChatPollResponse {
        chat: meta,
        messages,
        jobs: refreshed_chat_jobs,
        imported_message_ids,
        import_errors,
        pending_chat_jobs_count,
        active_chat_jobs_count,
    })
}

pub fn delete_chat_in_shared(
    shared_root: &Path,
    active_account_id: &str,
    active_account_label: &str,
    chat_id: &str,
) -> Result<MuseChatDeleteResponse, String> {
    let valid_account = validate_account_id(active_account_id)?;
    let label = resolve_account_label(active_account_label, &valid_account);
    let valid_chat_id = validate_job_id(chat_id)?;
    let (canonical_shared, canonical_chat_dir) = verify_chat_dir(shared_root, &valid_chat_id)?;

    let now_secs = now_unix_secs();
    let jobs = list_jobs_in_shared(&canonical_shared, now_secs)?;
    for job in &jobs {
        if job.job_type == CHAT_JOB_TYPE
            && job.chat_id.as_deref() == Some(valid_chat_id.as_str())
            && matches!(job.status.as_str(), "claimed" | "running")
            && !job.lease_expired
        {
            let owner = job.claimed_by.as_deref().unwrap_or("Muse");
            return Err(format!(
                "Chat tidak dapat dihapus karena job {} masih dikerjakan oleh {} dengan lease aktif.",
                job.id, owner
            ));
        }
    }

    let chats_dir = ensure_no_symlink_chain(&canonical_shared, &["chats".to_string()])?;
    let canonical_chats = ensure_within_canonical_root(&canonical_shared, &chats_dir)?;
    let trash_dir = ensure_no_symlink_chain(&canonical_chats, &[".trash".to_string()])?;
    fs::create_dir_all(&trash_dir)
        .map_err(|error| format!("Gagal membuat folder chats/.trash: {error}"))?;
    let canonical_trash = ensure_within_canonical_root(&canonical_chats, &trash_dir)?;

    let stamp = format_compact_utc(now_secs);
    let mut dest_name = format!("{valid_chat_id}-{stamp}");
    let mut dest_path = canonical_trash.join(&dest_name);
    if dest_path.exists() {
        for counter in 2..=999 {
            let candidate_name = format!("{valid_chat_id}-{stamp}-{counter}");
            let candidate_path = canonical_trash.join(&candidate_name);
            if !candidate_path.exists() {
                dest_name = candidate_name;
                dest_path = candidate_path;
                break;
            }
        }
    }
    if dest_path.exists() {
        dest_name = format!(
            "{valid_chat_id}-{stamp}-{}",
            &Uuid::new_v4().simple().to_string()[..8]
        );
        dest_path = canonical_trash.join(&dest_name);
    }

    fs::rename(&canonical_chat_dir, &dest_path)
        .map_err(|error| format!("Gagal memindahkan chat ke trash: {error}"))?;
    let verified_trashed = ensure_within_canonical_root(&canonical_trash, &dest_path)?;

    let now_iso = format_rfc3339_utc(now_secs);
    let _ = update_shared_state_file(
        &canonical_shared,
        &valid_account,
        label,
        &now_iso,
        None,
        Some(&format!(
            "Percakapan `{valid_chat_id}` dipindahkan ke `chats\\.trash\\{dest_name}` oleh akun `{valid_account}`."
        )),
    );

    Ok(MuseChatDeleteResponse {
        chat_id: valid_chat_id,
        trashed_path: verified_trashed.to_string_lossy().to_string(),
    })
}

pub fn save_chat_article_to_workspace(
    workspace_root: &Path,
    title: &str,
    markdown: &str,
    target_folder: &str,
) -> Result<MuseChatSaveArticleResponse, String> {
    if markdown.bytes().any(|byte| byte == 0) {
        return Err("Isi artikel mengandung byte NUL yang tidak valid".to_string());
    }
    if markdown.trim().is_empty() {
        return Err("Isi artikel tidak boleh kosong".to_string());
    }
    if markdown.len() > MAX_CHAT_REPLY_BYTES {
        return Err(format!(
            "Isi artikel melebihi batas maksimal {} MiB",
            MAX_CHAT_REPLY_BYTES / (1024 * 1024)
        ));
    }

    let safe_target_folder = validate_relative_workspace_subpath(target_folder, "Folder tujuan")?;
    let canonical_workspace = workspace_root
        .canonicalize()
        .map_err(|error| format!("Workspace aktif tidak ditemukan: {error}"))?;
    if !canonical_workspace.is_dir() {
        return Err("Path workspace aktif bukan folder".to_string());
    }

    let target_parts: Vec<String> = if safe_target_folder.is_empty() {
        Vec::new()
    } else {
        safe_target_folder
            .split('/')
            .map(ToString::to_string)
            .collect()
    };
    let dest_dir = ensure_no_symlink_chain(&canonical_workspace, &target_parts)?;
    fs::create_dir_all(&dest_dir)
        .map_err(|error| format!("Gagal membuat folder tujuan di workspace: {error}"))?;
    let canonical_dest_dir = ensure_within_canonical_root(&canonical_workspace, &dest_dir)?;

    let safe_base = sanitize_article_filename(title);
    let now_secs = now_unix_secs();
    let (article_abs_path, final_file_name) =
        choose_non_overwriting_article_path(&canonical_dest_dir, &safe_base, now_secs);

    write_file_atomic(&article_abs_path, markdown.as_bytes())?;
    let verified_written = ensure_within_canonical_root(&canonical_workspace, &article_abs_path)?;

    let article_relative_path = if safe_target_folder.is_empty() {
        final_file_name
    } else {
        format!("{safe_target_folder}/{final_file_name}")
    };

    Ok(MuseChatSaveArticleResponse {
        article_relative_path,
        article_absolute_path: verified_written.to_string_lossy().to_string(),
    })
}

#[tauri::command]
pub fn muse_chat_list(request: MuseChatListRequest) -> Result<Vec<MuseChatMeta>, String> {
    let shared_root = validate_shared_folder(&request.shared_folder)?;
    if !request.active_account_id.trim().is_empty() {
        let _ = validate_account_id(&request.active_account_id)?;
    }
    let _ = &request.active_account_label;
    list_chats_in_shared(&shared_root)
}

#[tauri::command]
pub fn muse_chat_create(request: MuseChatCreateRequest) -> Result<MuseChatMeta, String> {
    let shared_root = validate_shared_folder(&request.shared_folder)?;
    let accounts_opt = if request.accounts.is_empty() {
        None
    } else {
        Some(request.accounts.as_slice())
    };
    create_chat_in_shared(
        &shared_root,
        &request.active_account_id,
        &request.active_account_label,
        request.title.as_deref(),
        accounts_opt,
    )
}

#[tauri::command]
pub fn muse_chat_send(request: MuseChatSendRequest) -> Result<MuseChatSendResponse, String> {
    let shared_root = validate_shared_folder(&request.shared_folder)?;
    let accounts_opt = if request.accounts.is_empty() {
        None
    } else {
        Some(request.accounts.as_slice())
    };
    send_chat_message_in_shared(
        &shared_root,
        &request.active_account_id,
        &request.active_account_label,
        &request.chat_id,
        &request.prompt,
        request.context,
        accounts_opt,
    )
}

#[tauri::command]
pub fn muse_chat_poll(request: MuseChatPollRequest) -> Result<MuseChatPollResponse, String> {
    let shared_root = validate_shared_folder(&request.shared_folder)?;
    poll_chat_in_shared(
        &shared_root,
        &request.active_account_id,
        &request.active_account_label,
        &request.chat_id,
    )
}

#[tauri::command]
pub fn muse_chat_delete(request: MuseChatDeleteRequest) -> Result<MuseChatDeleteResponse, String> {
    let shared_root = validate_shared_folder(&request.shared_folder)?;
    delete_chat_in_shared(
        &shared_root,
        &request.active_account_id,
        &request.active_account_label,
        &request.chat_id,
    )
}

#[tauri::command]
pub fn muse_chat_save_article(
    app: AppHandle,
    request: MuseChatSaveArticleRequest,
) -> Result<MuseChatSaveArticleResponse, String> {
    if !request.shared_folder.trim().is_empty() {
        let _ = validate_shared_folder(&request.shared_folder)?;
    }
    if !request.active_account_id.trim().is_empty() {
        let _ = validate_account_id(&request.active_account_id)?;
    }
    let _ = &request.active_account_label;
    let (workspace_root, _assets_dir) = resolve_workspace_root_and_assets_dir(&app)?;
    save_chat_article_to_workspace(
        &workspace_root,
        &request.title,
        &request.markdown,
        &request.target_folder,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::muse_continuity::{
        execute_handoff_in_shared, validate_job_type, CHAT_PROTOCOL_HEADING,
        DEEP_GENERATE_PROTOCOL_HEADING,
    };
    use tempfile::tempdir;

    fn sample_accounts() -> Vec<SharedAccountSummary> {
        vec![
            SharedAccountSummary {
                id: "muse-utama".to_string(),
                label: "Muse utama".to_string(),
                access_note: "SSH A".to_string(),
                local_mcp_label: None,
                ready: true,
                last_seen_at: None,
                has_endpoint: false,
                endpoint_model: None,
            },
            SharedAccountSummary {
                id: "muse-cadangan".to_string(),
                label: "Muse cadangan".to_string(),
                access_note: "SSH B".to_string(),
                local_mcp_label: None,
                ready: true,
                last_seen_at: None,
                has_endpoint: false,
                endpoint_model: None,
            },
        ]
    }

    #[test]
    fn creates_chat_and_sends_message_creating_chat_job() {
        let dir = tempdir().expect("tempdir");
        let shared = dir.path().join("shared");

        // Confirm chat is NOT added to legacy VALID_JOB_TYPES.
        assert!(validate_job_type(CHAT_JOB_TYPE).is_err());

        let created = create_chat_in_shared(
            &shared,
            "muse-utama",
            "Muse utama",
            None,
            Some(&sample_accounts()),
        )
        .expect("create chat");
        assert_eq!(created.protocol_version, 2);
        assert_eq!(created.message_count, 0);
        assert!(!created.archived);
        assert!(shared.join("chats").join(&created.id).join("chat.json").is_file());
        assert!(shared
            .join("chats")
            .join(&created.id)
            .join("messages.jsonl")
            .is_file());
        let checkpoint = fs::read_to_string(
            shared.join("chats").join(&created.id).join("checkpoint.md"),
        )
        .expect("read chat checkpoint");
        assert!(checkpoint.contains(&created.id));
        assert!(!checkpoint.contains('\u{2014}'));

        let sent = send_chat_message_in_shared(
            &shared,
            "muse-utama",
            "Muse utama",
            &created.id,
            "Ringkas patofisiologi sepsis untuk catatan koas.",
            Some(MuseChatJobContext {
                article_path: Some("Kedokteran/Sepsis.md".to_string()),
                selection_text: Some("Sepsis adalah disfungsi organ mengancam nyawa.".to_string()),
                workspace_folder: Some("D:\\Notes".to_string()),
            }),
            Some(&sample_accounts()),
        )
        .expect("send chat message");

        assert_eq!(sent.message.seq, 1);
        assert_eq!(sent.message.role, "user");
        assert_eq!(sent.message.job_id, sent.job.id);
        assert_eq!(sent.job.job_type, CHAT_JOB_TYPE);
        assert_eq!(sent.job.target_folder, "");
        assert_eq!(sent.job.chat_id.as_deref(), Some(created.id.as_str()));
        assert_eq!(
            sent.job.message_id.as_deref(),
            Some(sent.message.message_id.as_str())
        );
        assert_eq!(
            sent.job
                .context
                .as_ref()
                .and_then(|c| c.article_path.as_deref()),
            Some("Kedokteran/Sepsis.md")
        );
        assert_eq!(sent.chat.message_count, 1);
        assert_eq!(sent.chat.last_job_id.as_deref(), Some(sent.job.id.as_str()));
        assert_eq!(
            sent.chat.title,
            "Ringkas patofisiologi sepsis untuk catatan koas."
        );

        let listed = list_chats_in_shared(&shared).expect("list chats");
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, created.id);
        assert_eq!(listed[0].message_count, 1);
    }

    #[test]
    fn imports_reply_exactly_once_and_skips_failed_job() {
        let dir = tempdir().expect("tempdir");
        let shared = dir.path().join("shared");

        let chat = create_chat_in_shared(
            &shared,
            "muse-utama",
            "Muse utama",
            Some("Diskusi Sepsis"),
            Some(&sample_accounts()),
        )
        .expect("create chat");

        let first = send_chat_message_in_shared(
            &shared,
            "muse-utama",
            "Muse utama",
            &chat.id,
            "Jelaskan kriteria qSOFA.",
            None,
            None,
        )
        .expect("send first message");

        // Simulate Muse claiming, finishing, and writing reply.md + result.json.
        let job_dir = shared.join("jobs").join(&first.job.id);
        let status_path = job_dir.join("status.json");
        let mut status: MuseJobStatusFile =
            serde_json::from_str(&fs::read_to_string(&status_path).expect("read status"))
                .expect("parse status");
        status.status = "done".to_string();
        status.claimed_by = Some("muse-cadangan".to_string());
        write_file_atomic(
            &status_path,
            &serde_json::to_vec_pretty(&status).expect("serialize status"),
        )
        .expect("write done status");

        let result_dir = job_dir.join("result");
        fs::write(
            result_dir.join("reply.md"),
            "## Kriteria qSOFA\n\n- RR >= 22/menit\n- Penurunan kesadaran\n- TDS <= 100 mmHg\n",
        )
        .expect("write reply.md");
        let result_json = MuseResultFile {
            id: first.job.id.clone(),
            status: "done".to_string(),
            finished_at: Some("2026-12-18T06:00:00Z".to_string()),
            article_file: Some("reply.md".to_string()),
            package_manifest: None,
            assets: Vec::new(),
            message: Some("Balasan qSOFA selesai.".to_string()),
        };
        write_file_atomic(
            &result_dir.join("result.json"),
            &serde_json::to_vec_pretty(&result_json).expect("serialize result"),
        )
        .expect("write result.json");

        let expected_reply_id = format!("reply-{}", first.job.id);

        // First poll imports exactly once and marks status imported.
        let poll1 = poll_chat_in_shared(&shared, "muse-utama", "Muse utama", &chat.id)
            .expect("poll 1");
        assert_eq!(poll1.imported_message_ids, vec![expected_reply_id.clone()]);
        assert!(poll1.import_errors.is_empty());
        assert_eq!(poll1.messages.len(), 2);
        assert_eq!(poll1.messages[1].message_id, expected_reply_id);
        assert_eq!(poll1.messages[1].role, "muse");
        assert_eq!(
            poll1.messages[1].in_reply_to.as_deref(),
            Some(first.message.message_id.as_str())
        );
        assert_eq!(
            poll1.messages[1].account_id.as_deref(),
            Some("muse-cadangan")
        );
        assert_eq!(poll1.jobs[0].status, "imported");

        // Second poll does not duplicate.
        let poll2 = poll_chat_in_shared(&shared, "muse-utama", "Muse utama", &chat.id)
            .expect("poll 2");
        assert!(poll2.imported_message_ids.is_empty());
        assert_eq!(poll2.messages.len(), 2);

        // Simulate crash between append and status flip: revert status.json to done.
        status.status = "done".to_string();
        write_file_atomic(
            &status_path,
            &serde_json::to_vec_pretty(&status).expect("serialize status"),
        )
        .expect("revert status to done");

        let poll3 = poll_chat_in_shared(&shared, "muse-utama", "Muse utama", &chat.id)
            .expect("poll 3 recovery");
        assert!(poll3.imported_message_ids.is_empty());
        assert_eq!(poll3.messages.len(), 2);
        assert_eq!(poll3.jobs[0].status, "imported");

        // Send a second message and mark its result failed -> must NOT import into messages.jsonl.
        let second = send_chat_message_in_shared(
            &shared,
            "muse-utama",
            "Muse utama",
            &chat.id,
            "Uji kegagalan",
            None,
            None,
        )
        .expect("send second message");

        let fail_result = MuseResultFile {
            id: second.job.id.clone(),
            status: "failed".to_string(),
            finished_at: Some("2026-12-18T06:05:00Z".to_string()),
            article_file: None,
            package_manifest: None,
            assets: Vec::new(),
            message: Some("Sumber eksternal tidak dapat diakses.".to_string()),
        };
        write_file_atomic(
            &shared
                .join("jobs")
                .join(&second.job.id)
                .join("result")
                .join("result.json"),
            &serde_json::to_vec_pretty(&fail_result).expect("serialize fail result"),
        )
        .expect("write failed result");

        let poll4 = poll_chat_in_shared(&shared, "muse-utama", "Muse utama", &chat.id)
            .expect("poll 4 failed");
        assert!(poll4.imported_message_ids.is_empty());
        // Still only 3 messages (user 1, muse 1, user 2), NO muse reply for failed job.
        assert_eq!(poll4.messages.len(), 3);
        let failed_job = poll4
            .jobs
            .iter()
            .find(|j| j.id == second.job.id)
            .expect("failed job present");
        assert_eq!(failed_job.status, "failed");
        assert_eq!(
            failed_job.message.as_deref(),
            Some("Sumber eksternal tidak dapat diakses.")
        );
    }

    #[test]
    fn rejects_traversal_chat_id_and_oversized_inputs() {
        let dir = tempdir().expect("tempdir");
        let shared = dir.path().join("shared");

        let chat = create_chat_in_shared(&shared, "muse-utama", "Muse utama", Some("Aman"), None)
            .expect("create chat");

        // Reject traversal in chatId on send, poll, and delete.
        assert!(send_chat_message_in_shared(
            &shared,
            "muse-utama",
            "Muse utama",
            "../escape",
            "Halo",
            None,
            None,
        )
        .is_err());
        assert!(poll_chat_in_shared(&shared, "muse-utama", "Muse utama", "..\\evil").is_err());
        assert!(delete_chat_in_shared(&shared, "muse-utama", "Muse utama", "chat/../../x").is_err());

        // Reject prompt > 64 KiB and selection > 32 KiB.
        let huge_prompt = "a".repeat(MAX_CHAT_PROMPT_BYTES + 1);
        assert!(send_chat_message_in_shared(
            &shared,
            "muse-utama",
            "Muse utama",
            &chat.id,
            &huge_prompt,
            None,
            None,
        )
        .is_err());

        let huge_selection = "b".repeat(MAX_CHAT_SELECTION_BYTES + 1);
        assert!(send_chat_message_in_shared(
            &shared,
            "muse-utama",
            "Muse utama",
            &chat.id,
            "Pertanyaan valid",
            Some(MuseChatJobContext {
                article_path: Some("note.md".to_string()),
                selection_text: Some(huge_selection),
                workspace_folder: None,
            }),
            None,
        )
        .is_err());

        // Reject traversal in context.articlePath.
        assert!(send_chat_message_in_shared(
            &shared,
            "muse-utama",
            "Muse utama",
            &chat.id,
            "Pertanyaan valid",
            Some(MuseChatJobContext {
                article_path: Some("../../secret.md".to_string()),
                selection_text: None,
                workspace_folder: None,
            }),
            None,
        )
        .is_err());

        // Reject traversal in result.json articleFile during poll.
        let sent = send_chat_message_in_shared(
            &shared,
            "muse-utama",
            "Muse utama",
            &chat.id,
            "Uji traversal reply",
            None,
            None,
        )
        .expect("send valid");
        fs::write(dir.path().join("outside.md"), "rahasia").expect("write outside");
        let evil_result = MuseResultFile {
            id: sent.job.id.clone(),
            status: "done".to_string(),
            finished_at: None,
            article_file: Some("../../../../outside.md".to_string()),
            package_manifest: None,
            assets: Vec::new(),
            message: None,
        };
        write_file_atomic(
            &shared
                .join("jobs")
                .join(&sent.job.id)
                .join("result")
                .join("result.json"),
            &serde_json::to_vec_pretty(&evil_result).expect("serialize evil result"),
        )
        .expect("write evil result");

        let poll = poll_chat_in_shared(&shared, "muse-utama", "Muse utama", &chat.id)
            .expect("poll handles error safely");
        assert!(poll.imported_message_ids.is_empty());
        assert_eq!(poll.messages.len(), 1);
        assert!(!poll.import_errors.is_empty());
    }

    #[test]
    fn deletes_chat_to_trash_and_rejects_active_live_lease() {
        let dir = tempdir().expect("tempdir");
        let shared = dir.path().join("shared");

        let chat = create_chat_in_shared(
            &shared,
            "muse-utama",
            "Muse utama",
            Some("Hapus Uji"),
            Some(&sample_accounts()),
        )
        .expect("create chat");
        let sent = send_chat_message_in_shared(
            &shared,
            "muse-utama",
            "Muse utama",
            &chat.id,
            "Sedang diproses",
            None,
            None,
        )
        .expect("send message");

        // Mark job running with an active live lease far in the future.
        let status_path = shared.join("jobs").join(&sent.job.id).join("status.json");
        let mut status: MuseJobStatusFile =
            serde_json::from_str(&fs::read_to_string(&status_path).expect("read status"))
                .expect("parse status");
        status.status = "running".to_string();
        status.claimed_by = Some("muse-utama".to_string());
        status.lease_until = Some("2099-01-01T00:00:00Z".to_string());
        write_file_atomic(
            &status_path,
            &serde_json::to_vec_pretty(&status).expect("serialize status"),
        )
        .expect("write running status");

        // Deleting while live lease exists must be rejected.
        let blocked = delete_chat_in_shared(&shared, "muse-utama", "Muse utama", &chat.id);
        assert!(blocked.is_err());
        assert!(shared.join("chats").join(&chat.id).is_dir());

        // Expire the lease -> delete moves chat into chats/.trash/<chatId>-<timestamp>.
        status.lease_until = Some("2020-01-01T00:00:00Z".to_string());
        write_file_atomic(
            &status_path,
            &serde_json::to_vec_pretty(&status).expect("serialize expired status"),
        )
        .expect("write expired status");

        let deleted = delete_chat_in_shared(&shared, "muse-utama", "Muse utama", &chat.id)
            .expect("delete after lease expired");
        assert_eq!(deleted.chat_id, chat.id);
        assert!(!shared.join("chats").join(&chat.id).exists());
        assert!(Path::new(&deleted.trashed_path).is_dir());
        assert!(deleted.trashed_path.contains(".trash"));

        let listed = list_chats_in_shared(&shared).expect("list after delete");
        assert!(listed.is_empty());
    }

    #[test]
    fn protocol_chat_section_is_additive_idempotent_and_has_no_em_dash() {
        let dir = tempdir().expect("tempdir");
        let shared = dir.path().join("shared");
        fs::create_dir_all(&shared).expect("create shared");

        // Simulate existing PROTOCOL.md that already has custom text and Deep Generate,
        // but does NOT yet have the Chat section.
        let existing_protocol = format!(
            "# Protokol Lama\n\n- Catatan user wajib terjaga.\n\n{DEEP_GENERATE_PROTOCOL_HEADING}\n\n- Bagian deep lama.\n"
        );
        let existing_state = "# State Lama\n\n- Jangan timpa state.\n";
        fs::write(shared.join("PROTOCOL.md"), &existing_protocol).expect("write old protocol");
        fs::write(shared.join("STATE.md"), existing_state).expect("write old state");

        let first = ensure_shared_workspace(&shared, "muse-utama", "Muse utama", None)
            .expect("first init");
        assert!(!first.created_protocol);
        assert!(first.updated_protocol);
        assert!(!first.created_state);
        assert!(shared.join("chats").is_dir());

        let protocol_after =
            fs::read_to_string(shared.join("PROTOCOL.md")).expect("read protocol");
        assert!(protocol_after.contains("Catatan user wajib terjaga."));
        assert!(protocol_after.contains(DEEP_GENERATE_PROTOCOL_HEADING));
        assert!(protocol_after.contains(CHAT_PROTOCOL_HEADING));
        assert!(protocol_after.contains("reply.md"));
        assert!(protocol_after.contains("tanpa HTML mentah"));
        assert!(!protocol_after.contains('\u{2014}'));

        let state_after = fs::read_to_string(shared.join("STATE.md")).expect("read state");
        assert_eq!(state_after, existing_state);

        // Second init must be idempotent.
        let second = ensure_shared_workspace(&shared, "muse-utama", "Muse utama", None)
            .expect("second init");
        assert!(!second.updated_protocol);
        let protocol_second =
            fs::read_to_string(shared.join("PROTOCOL.md")).expect("read protocol 2");
        assert_eq!(protocol_after, protocol_second);
        assert_eq!(protocol_second.matches(CHAT_PROTOCOL_HEADING).count(), 1);
    }

    #[test]
    fn saves_chat_article_without_overwriting_existing_files() {
        let dir = tempdir().expect("tempdir");
        let workspace = dir.path().join("workspace");
        fs::create_dir_all(&workspace).expect("create workspace");

        let first = save_chat_article_to_workspace(
            &workspace,
            "Ringkasan: Sepsis / ICU?",
            "# Ringkasan Sepsis\n\nKonten pertama.\n",
            "Muse Generate/Chat",
        )
        .expect("save first article");
        assert_eq!(
            first.article_relative_path,
            "Muse Generate/Chat/Ringkasan Sepsis ICU.md"
        );
        assert!(Path::new(&first.article_absolute_path).is_file());

        let second = save_chat_article_to_workspace(
            &workspace,
            "Ringkasan: Sepsis / ICU?",
            "# Ringkasan Sepsis\n\nKonten kedua.\n",
            "Muse Generate/Chat",
        )
        .expect("save second article");
        assert_ne!(second.article_relative_path, first.article_relative_path);
        assert!(second
            .article_relative_path
            .starts_with("Muse Generate/Chat/Ringkasan Sepsis ICU-"));
        assert!(second.article_relative_path.ends_with(".md"));

        let first_content =
            fs::read_to_string(&first.article_absolute_path).expect("read first");
        assert!(first_content.contains("Konten pertama."));

        // Reject path traversal in targetFolder.
        assert!(save_chat_article_to_workspace(
            &workspace,
            "Jahat",
            "# Isi",
            "../outside",
        )
        .is_err());
    }

    #[test]
    fn supports_cross_account_handoff_within_same_chat() {
        let dir = tempdir().expect("tempdir");
        let shared = dir.path().join("shared");
        let accounts = sample_accounts();

        let chat = create_chat_in_shared(
            &shared,
            "muse-utama",
            "Muse utama",
            Some("Kontinuitas Chat"),
            Some(&accounts),
        )
        .expect("create chat");

        let sent = send_chat_message_in_shared(
            &shared,
            "muse-utama",
            "Muse utama",
            &chat.id,
            "Bantu susun ringkasan topik A.",
            None,
            Some(&accounts),
        )
        .expect("send under account A");

        // Account A claims the job, then user performs handoff to Account B.
        let status_path = shared.join("jobs").join(&sent.job.id).join("status.json");
        let mut status: MuseJobStatusFile =
            serde_json::from_str(&fs::read_to_string(&status_path).expect("read status"))
                .expect("parse status");
        status.status = "running".to_string();
        status.claimed_by = Some("muse-utama".to_string());
        status.lease_until = Some("2099-01-01T00:00:00Z".to_string());
        write_file_atomic(
            &status_path,
            &serde_json::to_vec_pretty(&status).expect("serialize status"),
        )
        .expect("write running");

        let handoff = execute_handoff_in_shared(
            &shared,
            "muse-utama",
            "Muse utama",
            "muse-cadangan",
            "Muse cadangan",
            Some("Lanjutkan chat di akun cadangan."),
            &accounts,
        )
        .expect("handoff to B");
        assert_eq!(handoff.released_job_ids, vec![sent.job.id.clone()]);

        // Account B finishes the chat job.
        let mut status_b: MuseJobStatusFile =
            serde_json::from_str(&fs::read_to_string(&status_path).expect("read status B"))
                .expect("parse status B");
        status_b.status = "done".to_string();
        status_b.claimed_by = Some("muse-cadangan".to_string());
        write_file_atomic(
            &status_path,
            &serde_json::to_vec_pretty(&status_b).expect("serialize status B"),
        )
        .expect("write done B");

        let result_dir = shared.join("jobs").join(&sent.job.id).join("result");
        fs::write(
            result_dir.join("reply.md"),
            "Ringkasan topik A dilanjutkan oleh akun cadangan.",
        )
        .expect("write reply B");
        let result_b = MuseResultFile {
            id: sent.job.id.clone(),
            status: "done".to_string(),
            finished_at: Some("2026-12-18T06:20:00Z".to_string()),
            article_file: Some("reply.md".to_string()),
            package_manifest: None,
            assets: Vec::new(),
            message: Some("Selesai oleh muse-cadangan".to_string()),
        };
        write_file_atomic(
            &result_dir.join("result.json"),
            &serde_json::to_vec_pretty(&result_b).expect("serialize result B"),
        )
        .expect("write result B");

        let polled = poll_chat_in_shared(&shared, "muse-cadangan", "Muse cadangan", &chat.id)
            .expect("poll under account B");
        assert_eq!(polled.messages.len(), 2);
        assert_eq!(
            polled.messages[1].account_id.as_deref(),
            Some("muse-cadangan")
        );
        assert_eq!(polled.jobs[0].status, "imported");
    }
}
