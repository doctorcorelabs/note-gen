use crate::muse_continuity::{
    compute_stage_progress, ensure_no_symlink_chain, ensure_shared_workspace,
    ensure_within_canonical_root, format_compact_utc, format_rfc3339_utc,
    load_secret_from_keyring, now_unix_secs, read_job_snapshot,
    resolve_workspace_root_and_assets_dir, sanitize_article_filename, sanitize_extension,
    update_shared_state_file, validate_account_id, validate_endpoint_base_url, validate_job_id,
    validate_relative_workspace_subpath, validate_result_relative_file, validate_shared_folder,
    write_file_atomic, MuseDeepStageStatus, MuseJobRequestFile, MuseJobSnapshot,
    MuseJobStatusFile, MuseResultAsset, MuseResultFile, MuseStatusHistoryEntry,
    SharedAccountSummary, PROTOCOL_VERSION,
};
use reqwest::{
    header::{HeaderMap, HeaderName, HeaderValue, ACCEPT, AUTHORIZATION, USER_AGENT},
    Client, Method,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    fs,
    path::{Path, PathBuf},
    time::Duration,
};
use tauri::AppHandle;
use url::Url;
use uuid::Uuid;

pub const DEEP_JOB_TYPE: &str = "deep";
pub const CONNECTOR_TEST_TIMEOUT_SECS: u64 = 15;
const CONNECTOR_USER_AGENT: &str = "NoteGen-Desktop/1.0 (Muse Deep Generate)";

pub const VALID_DEEP_PURPOSES: [&str; 5] = ["koas", "ujian", "presentasi", "riset", "umum"];
pub const VALID_DEEP_DEPTHS: [&str; 3] = ["cepat", "standar", "deep"];
pub const VALID_CANVAS_TYPES: [&str; 7] = [
    "blank",
    "flowchart",
    "mindmap",
    "timeline",
    "quadrant",
    "kanban",
    "swot",
];

pub const DEEP_STAGES: [(&str, &str); 11] = [
    ("intake", "Intake & Scope"),
    ("deep-search", "Deep Search"),
    ("screening", "Screening"),
    ("deep-research", "Deep Research"),
    ("deep-analysis", "Deep Analysis"),
    ("writing", "Penulisan Materi"),
    ("visualization", "Visualisasi"),
    ("figure", "Figure & Gambar"),
    ("summary-mini-notes", "Summary & Mini Notes"),
    ("qa", "QA & Verifikasi"),
    ("import-ready", "Siap Impor"),
];

const WINDOWS_RESERVED_STEMS: [&str; 22] = [
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MuseDeepJobCreateRequest {
    pub shared_folder: String,
    pub account_id: String,
    #[serde(default)]
    pub account_label: Option<String>,
    pub topic: String,
    pub purpose: String,
    pub depth: String,
    #[serde(default)]
    pub language: Option<String>,
    pub target_folder: String,
    #[serde(default)]
    pub notes: Option<String>,
    #[serde(default)]
    pub accounts: Vec<SharedAccountSummary>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MusePackageImportRequest {
    pub shared_folder: String,
    pub job_id: String,
    pub active_account_id: String,
    #[serde(default)]
    pub active_account_label: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MusePackageFileEntry {
    pub file: String,
    #[serde(default)]
    pub role: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MusePackageCanvasEntry {
    pub file: String,
    #[serde(default)]
    pub role: String,
    #[serde(default)]
    pub title: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MusePackageQaInfo {
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub notes: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MusePackageManifest {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub topic: Option<String>,
    #[serde(default)]
    pub files: Vec<MusePackageFileEntry>,
    #[serde(default)]
    pub assets: Vec<MuseResultAsset>,
    #[serde(default)]
    pub canvas_files: Vec<MusePackageCanvasEntry>,
    #[serde(default)]
    pub references_count: Option<u32>,
    #[serde(default)]
    pub qa: Option<MusePackageQaInfo>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MuseImportedCanvasItem {
    pub file: String,
    pub role: String,
    pub title: String,
    pub canvas_type: String,
    pub document: Value,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MusePackageImportResponse {
    pub job_id: String,
    pub package_title: String,
    pub package_relative_dir: String,
    pub package_absolute_dir: String,
    pub main_article_relative_path: String,
    pub main_article_absolute_path: String,
    pub imported_files: Vec<String>,
    pub copied_assets: Vec<String>,
    pub canvas_items: Vec<MuseImportedCanvasItem>,
    pub warnings: Vec<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MuseConnectorTestRequest {
    pub preset: String,
    pub base_url: String,
    #[serde(default)]
    pub key_ref: Option<String>,
    #[serde(default)]
    pub auth_mode: Option<String>,
    #[serde(default)]
    pub test_path: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MuseConnectorTestResponse {
    pub ok: bool,
    pub status: u16,
    pub message: String,
    pub tested_at: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ConnectorProbePlan {
    pub method: String,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub json_body: Option<Value>,
    pub requires_key: bool,
}

pub fn stage_label_for_id(id: &str) -> &str {
    for (stage_id, label) in DEEP_STAGES {
        if stage_id == id {
            return label;
        }
    }
    id
}

pub fn build_default_deep_stages() -> Vec<MuseDeepStageStatus> {
    DEEP_STAGES
        .iter()
        .map(|(id, label)| MuseDeepStageStatus {
            id: (*id).to_string(),
            label: (*label).to_string(),
            status: "pending".to_string(),
            started_at: None,
            finished_at: None,
            note: None,
            checkpoint_file: Some(format!("checkpoints/{id}.md")),
        })
        .collect()
}

pub fn validate_deep_topic(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Topik Deep Generate wajib diisi".to_string());
    }
    if trimmed.chars().count() > 200 {
        return Err("Topik Deep Generate maksimal 200 karakter".to_string());
    }
    if trimmed.bytes().any(|byte| byte == 0 || byte.is_ascii_control()) {
        return Err("Topik Deep Generate mengandung karakter kontrol tidak valid".to_string());
    }
    Ok(trimmed.to_string())
}

pub fn validate_deep_purpose(raw: &str) -> Result<&'static str, String> {
    let normalized = raw.trim().to_ascii_lowercase();
    for allowed in VALID_DEEP_PURPOSES {
        if normalized == allowed {
            return Ok(allowed);
        }
    }
    Err(format!(
        "Tujuan tidak valid: {raw}. Pilih salah satu: koas, ujian, presentasi, riset, umum"
    ))
}

pub fn validate_deep_depth(raw: &str) -> Result<&'static str, String> {
    let normalized = raw.trim().to_ascii_lowercase();
    for allowed in VALID_DEEP_DEPTHS {
        if normalized == allowed {
            return Ok(allowed);
        }
    }
    Err(format!(
        "Kedalaman tidak valid: {raw}. Pilih salah satu: cepat, standar, deep"
    ))
}

pub fn validate_deep_language(raw: Option<&str>) -> Result<String, String> {
    let value = raw.unwrap_or("id").trim();
    if value.is_empty() {
        return Ok("id".to_string());
    }
    if value.chars().count() > 32 {
        return Err("Bahasa maksimal 32 karakter".to_string());
    }
    if value.bytes().any(|byte| byte == 0 || byte.is_ascii_control()) {
        return Err("Bahasa mengandung karakter kontrol tidak valid".to_string());
    }
    Ok(value.to_string())
}

fn build_deep_job_prompt(
    topic: &str,
    purpose: &str,
    depth: &str,
    language: &str,
    notes: Option<&str>,
) -> String {
    let mut lines = vec![
        format!("Topik Deep Generate: {topic}"),
        format!("Tujuan: {purpose}"),
        format!("Kedalaman: {depth}"),
        format!("Bahasa keluaran: {language}"),
        "Orchestrator: Akun Muse aktif penuh sesuai PROTOCOL.md bagian Protokol Deep Generate."
            .to_string(),
        "Hasil akhir: paket multi-file di result/manifest.json dan result/result.json tanpa em dash."
            .to_string(),
    ];
    if let Some(extra) = notes.map(str::trim).filter(|val| !val.is_empty()) {
        lines.push(String::new());
        lines.push(format!("Catatan tambahan user:\n{extra}"));
    }
    lines.join("\n")
}

fn build_deep_stage_checkpoint(
    job_id: &str,
    topic: &str,
    purpose: &str,
    depth: &str,
    language: &str,
    stage_id: &str,
    stage_label: &str,
) -> String {
    format!(
        "# Checkpoint Tahap: {stage_label} (`{stage_id}`)\n\n\
- Job ID: `{job_id}`\n\
- Topik: {topic}\n\
- Tujuan: {purpose} | Kedalaman: {depth} | Bahasa: {language}\n\
- Status tahap: `pending`\n\n\
## Masukan\n\
- Baca `job.json`, `STATE.md`, dan checkpoint tahap sebelumnya.\n\n\
## Keluaran\n\
- (belum ada)\n\n\
## Keputusan\n\
- (belum ada)\n\n\
## Instruksi Lanjut\n\
- Kerjakan tahap `{stage_id}` sesuai `PROTOCOL.md`, simpan artefak kerja di `work/` atau `result/`, lalu perbarui status tahap di `status.json`.\n"
    )
}

fn build_deep_summary_checkpoint(request: &MuseJobRequestFile) -> String {
    let stage_lines = DEEP_STAGES
        .iter()
        .map(|(id, label)| format!("- [ ] `{id}` ({label}) -> `checkpoints/{id}.md`"))
        .collect::<Vec<_>>()
        .join("\n");
    format!(
        "# Checkpoint Job Deep {}\n\n\
- Topik: {}\n\
- Tujuan: {}\n\
- Kedalaman: {}\n\
- Bahasa: {}\n\
- Folder tujuan: {}\n\
- Dibuat pada: {}\n\
- Akun aktif saat pembuatan: {}\n\n\
## Daftar Tahap Baku\n\
{}\n\n\
## Sudah Selesai\n\
- Job deep dibuat dan masuk antrean ruang bersama.\n\n\
## Sisa Pekerjaan\n\
- Klaim job di `status.json`, kerjakan 11 tahap berurutan sesuai `PROTOCOL.md`, perbarui `checkpoints/<stageId>.md`, lalu tulis paket final di `result/manifest.json` dan `result/result.json`.\n\n\
## Keputusan Penting\n\
- (belum ada)\n\n\
## Berkas Parsial (work/)\n\
- (belum ada)\n\n\
## Instruksi Lanjut\n\
- Mulai dari tahap `intake` setelah mengklaim job secara atomik di `status.json`.\n",
        request.id,
        request.topic.as_deref().unwrap_or(&request.title),
        request.purpose.as_deref().unwrap_or("umum"),
        request.depth.as_deref().unwrap_or("standar"),
        request.language.as_deref().unwrap_or("id"),
        request.target_folder,
        request.created_at,
        request.account_id,
        stage_lines,
    )
}

pub fn create_deep_job_in_shared(
    shared_root: &Path,
    account_id: &str,
    account_label: &str,
    topic: &str,
    purpose: &str,
    depth: &str,
    language: Option<&str>,
    target_folder: &str,
    notes: Option<&str>,
    accounts: Option<&[SharedAccountSummary]>,
) -> Result<MuseJobSnapshot, String> {
    let valid_account = validate_account_id(account_id)?;
    let valid_topic = validate_deep_topic(topic)?;
    let valid_purpose = validate_deep_purpose(purpose)?;
    let valid_depth = validate_deep_depth(depth)?;
    let valid_language = validate_deep_language(language)?;
    let safe_target_folder = validate_relative_workspace_subpath(target_folder, "Folder tujuan")?;

    ensure_shared_workspace(shared_root, &valid_account, account_label, accounts)?;

    let now_secs = now_unix_secs();
    let created_at = format_rfc3339_utc(now_secs);
    let short_id = &Uuid::new_v4().simple().to_string()[..8];
    let job_id = format!("job-deep-{}-{short_id}", format_compact_utc(now_secs));
    validate_job_id(&job_id)?;

    let job_dir = shared_root.join("jobs").join(&job_id);
    let checkpoints_dir = job_dir.join("checkpoints");
    fs::create_dir_all(&checkpoints_dir)
        .map_err(|error| format!("Gagal membuat folder checkpoints job deep: {error}"))?;
    fs::create_dir_all(job_dir.join("work"))
        .map_err(|error| format!("Gagal membuat folder work job deep: {error}"))?;
    fs::create_dir_all(job_dir.join("result").join("assets"))
        .map_err(|error| format!("Gagal membuat folder result job deep: {error}"))?;

    let stage_ids: Vec<String> = DEEP_STAGES.iter().map(|(id, _)| (*id).to_string()).collect();
    let prompt = build_deep_job_prompt(
        &valid_topic,
        valid_purpose,
        valid_depth,
        &valid_language,
        notes,
    );

    let job_request = MuseJobRequestFile {
        id: job_id.clone(),
        created_at: created_at.clone(),
        account_id: valid_account.clone(),
        job_type: DEEP_JOB_TYPE.to_string(),
        title: valid_topic.clone(),
        target_folder: safe_target_folder,
        prompt,
        protocol_version: PROTOCOL_VERSION,
        result_contract: Some(
            "Tulis paket final di jobs/<jobId>/result/manifest.json dan result.json (status:'done'|'failed', packageManifest:'manifest.json', articleFile:'01-materi-utama.md')."
                .to_string(),
        ),
        topic: Some(valid_topic.clone()),
        purpose: Some(valid_purpose.to_string()),
        depth: Some(valid_depth.to_string()),
        language: Some(valid_language.clone()),
        stages: Some(stage_ids),
        chat_id: None,
        message_id: None,
        context: None,
    };
    let job_bytes = serde_json::to_vec_pretty(&job_request)
        .map_err(|error| format!("Gagal menyusun job.json deep: {error}"))?;
    write_file_atomic(&job_dir.join("job.json"), &job_bytes)?;

    let stages = build_default_deep_stages();
    let (current_stage, progress_percent) = compute_stage_progress(&stages, Some("intake"));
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
                "Job deep dibuat ({valid_purpose}, {valid_depth}, {valid_language}) untuk akun aktif {valid_account}."
            ),
        }],
        stages: Some(stages),
        current_stage,
        progress_percent: Some(progress_percent),
        imported_package_dir: None,
    };
    let status_bytes = serde_json::to_vec_pretty(&status_file)
        .map_err(|error| format!("Gagal menyusun status.json deep: {error}"))?;
    write_file_atomic(&job_dir.join("status.json"), &status_bytes)?;

    for (stage_id, stage_label) in DEEP_STAGES {
        let stage_md = build_deep_stage_checkpoint(
            &job_id,
            &valid_topic,
            valid_purpose,
            valid_depth,
            &valid_language,
            stage_id,
            stage_label,
        );
        write_file_atomic(
            &checkpoints_dir.join(format!("{stage_id}.md")),
            stage_md.as_bytes(),
        )?;
    }

    let summary_checkpoint = build_deep_summary_checkpoint(&job_request);
    write_file_atomic(
        &job_dir.join("checkpoint.md"),
        summary_checkpoint.as_bytes(),
    )?;

    update_shared_state_file(
        shared_root,
        &valid_account,
        account_label,
        &created_at,
        None,
        Some(&format!(
            "Job deep baru `{job_id}` ({valid_purpose}/{valid_depth}): \"{valid_topic}\" ditambahkan oleh akun {valid_account}."
        )),
    )?;

    read_job_snapshot(&job_dir, now_secs)
        .ok_or_else(|| "Gagal membaca snapshot job deep yang baru dibuat".to_string())
}

fn choose_non_overwriting_package_dir(
    target_parent: &Path,
    base_name: &str,
    now_secs: i64,
) -> (PathBuf, String) {
    let default_path = target_parent.join(base_name);
    if !default_path.exists() {
        return (default_path, base_name.to_string());
    }

    let stamp = format_compact_utc(now_secs);
    let stamped_name = format!("{base_name}-{stamp}");
    let stamped_path = target_parent.join(&stamped_name);
    if !stamped_path.exists() {
        return (stamped_path, stamped_name);
    }

    for counter in 2..=999 {
        let indexed_name = format!("{base_name}-{stamp}-{counter}");
        let indexed_path = target_parent.join(&indexed_name);
        if !indexed_path.exists() {
            return (indexed_path, indexed_name);
        }
    }

    let fallback_name = format!("{base_name}-{}", &Uuid::new_v4().simple().to_string()[..8]);
    (target_parent.join(&fallback_name), fallback_name)
}

fn validate_package_dest_relative_file(
    raw: &str,
    assets_dir_rel: &str,
    field_name: &str,
) -> Result<(PathBuf, Vec<String>), String> {
    let rel_path = validate_result_relative_file(raw, field_name)?;
    let mut parts = Vec::new();
    for component in rel_path.components() {
        let seg = component.as_os_str().to_string_lossy().trim().to_string();
        if seg.is_empty() || seg == "." || seg == ".." {
            return Err(format!("{field_name} mengandung segmen path tidak valid"));
        }
        if seg
            .chars()
            .any(|ch| ch.is_control() || matches!(ch, '<' | '>' | ':' | '"' | '|' | '?' | '*'))
        {
            return Err(format!("{field_name} mengandung karakter nama berkas tidak valid"));
        }
        let stem_upper = Path::new(&seg)
            .file_stem()
            .and_then(|value| value.to_str())
            .unwrap_or(&seg)
            .to_ascii_uppercase();
        if WINDOWS_RESERVED_STEMS.contains(&stem_upper.as_str()) {
            return Err(format!("{field_name} memakai nama sistem Windows terlarang: {seg}"));
        }
        parts.push(seg);
    }
    if parts.is_empty() {
        return Err(format!("{field_name} tidak menunjuk nama berkas valid"));
    }
    let assets_first = assets_dir_rel.split('/').next().unwrap_or("assets");
    if parts.len() > 1 && parts[0].eq_ignore_ascii_case(assets_first) {
        return Err(format!(
            "{field_name} tidak boleh menulis langsung ke folder aset ({assets_first})"
        ));
    }
    Ok((rel_path, parts))
}

fn rewrite_markdown_asset_links_tracking(
    markdown: &str,
    assets: &[(String, String, String)],
    matched_indices: &mut HashSet<usize>,
) -> String {
    let mut updated = markdown.to_string();

    for (index, (original_file, target_rel_path, _alt_text)) in assets.iter().enumerate() {
        let normalized_orig = original_file.trim().replace('\\', "/");
        let trimmed_orig = normalized_orig.trim_start_matches("./");
        let encoded_orig = urlencoding::encode(trimmed_orig).into_owned();
        let file_name_only = Path::new(trimmed_orig)
            .file_name()
            .and_then(|value| value.to_str())
            .unwrap_or(trimmed_orig);
        let encoded_file_name = urlencoding::encode(file_name_only).into_owned();

        let candidates = [
            format!("(./{trimmed_orig})"),
            format!("({trimmed_orig})"),
            format!("(result/{trimmed_orig})"),
            format!("(./result/{trimmed_orig})"),
            format!("({encoded_orig})"),
            format!("(./{encoded_orig})"),
            format!("(assets/{file_name_only})"),
            format!("(./assets/{file_name_only})"),
            format!("({file_name_only})"),
            format!("(./{file_name_only})"),
            format!("({encoded_file_name})"),
        ];

        let html_candidates = [
            format!("src=\"./{trimmed_orig}\""),
            format!("src=\"{trimmed_orig}\""),
            format!("src=\"result/{trimmed_orig}\""),
            format!("src=\"assets/{file_name_only}\""),
            format!("src=\"./assets/{file_name_only}\""),
            format!("src=\"{file_name_only}\""),
            format!("src='{trimmed_orig}'"),
            format!("src='./{trimmed_orig}'"),
            format!("src='{file_name_only}'"),
        ];

        let mut matched = false;
        for candidate in &candidates {
            if updated.contains(candidate) {
                updated = updated.replace(candidate, &format!("({target_rel_path})"));
                matched = true;
            }
        }
        for candidate in &html_candidates {
            if updated.contains(candidate) {
                updated = updated.replace(candidate, &format!("src=\"{target_rel_path}\""));
                matched = true;
            }
        }
        if matched || updated.contains(target_rel_path) {
            matched_indices.insert(index);
        }
    }

    updated
}

fn infer_canvas_type(role: &str, raw_type: Option<&str>) -> String {
    if let Some(candidate) = raw_type.map(str::trim).filter(|val| !val.is_empty()) {
        let lower = candidate.to_ascii_lowercase();
        if VALID_CANVAS_TYPES.contains(&lower.as_str()) {
            return lower;
        }
    }
    let role_lower = role.trim().to_ascii_lowercase();
    if role_lower.contains("mindmap") {
        "mindmap".to_string()
    } else if role_lower.contains("flow") {
        "flowchart".to_string()
    } else if role_lower.contains("timeline") {
        "timeline".to_string()
    } else {
        "blank".to_string()
    }
}

fn validate_notegen_canvas_document(
    raw_json: &Value,
    entry: &MusePackageCanvasEntry,
    fallback_title: &str,
) -> Result<(String, String, Value), String> {
    let obj = raw_json
        .as_object()
        .ok_or_else(|| "Berkas canvas bukan objek JSON".to_string())?;

    let (title, canvas_type, doc_value) = if let Some(inner_doc) = obj.get("document") {
        let title = entry
            .title
            .as_deref()
            .or_else(|| obj.get("title").and_then(|v| v.as_str()))
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .unwrap_or(fallback_title)
            .to_string();
        let canvas_type = infer_canvas_type(
            &entry.role,
            obj.get("canvasType").and_then(|v| v.as_str()),
        );
        (title, canvas_type, inner_doc)
    } else {
        let title = entry
            .title
            .as_deref()
            .or_else(|| obj.get("title").and_then(|v| v.as_str()))
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .unwrap_or(fallback_title)
            .to_string();
        let canvas_type = infer_canvas_type(
            &entry.role,
            obj.get("canvasType").and_then(|v| v.as_str()),
        );
        (title, canvas_type, raw_json)
    };

    let doc_obj = doc_value
        .as_object()
        .ok_or_else(|| "Dokumen canvas harus berupa objek JSON".to_string())?;

    if let Some(version) = doc_obj.get("schemaVersion") {
        if version.as_u64() != Some(1) {
            return Err("schemaVersion canvas harus bernilai 1".to_string());
        }
    }

    let nodes = doc_obj
        .get("nodes")
        .and_then(|v| v.as_array())
        .ok_or_else(|| "Dokumen canvas wajib memiliki array nodes".to_string())?;
    let edges = doc_obj
        .get("edges")
        .and_then(|v| v.as_array())
        .ok_or_else(|| "Dokumen canvas wajib memiliki array edges".to_string())?;

    for node in nodes {
        let node_obj = node
            .as_object()
            .ok_or_else(|| "Setiap node canvas harus berupa objek".to_string())?;
        let has_id = node_obj
            .get("id")
            .and_then(|v| v.as_str())
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false);
        let has_type = node_obj
            .get("type")
            .and_then(|v| v.as_str())
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false);
        let has_pos = node_obj
            .get("position")
            .and_then(|v| v.as_object())
            .map(|p| {
                p.get("x").and_then(|v| v.as_f64()).is_some()
                    && p.get("y").and_then(|v| v.as_f64()).is_some()
            })
            .unwrap_or(false);
        if !has_id || !has_type || !has_pos {
            return Err("Node canvas tidak memiliki id, type, atau position numerik yang valid"
                .to_string());
        }
    }

    for edge in edges {
        let edge_obj = edge
            .as_object()
            .ok_or_else(|| "Setiap edge canvas harus berupa objek".to_string())?;
        let valid_edge = edge_obj
            .get("id")
            .and_then(|v| v.as_str())
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false)
            && edge_obj
                .get("source")
                .and_then(|v| v.as_str())
                .map(|s| !s.trim().is_empty())
                .unwrap_or(false)
            && edge_obj
                .get("target")
                .and_then(|v| v.as_str())
                .map(|s| !s.trim().is_empty())
                .unwrap_or(false);
        if !valid_edge {
            return Err("Edge canvas tidak memiliki id, source, atau target yang valid".to_string());
        }
    }

    let viewport = doc_obj
        .get("viewport")
        .cloned()
        .unwrap_or_else(|| json!({ "x": 0, "y": 0, "zoom": 1 }));
    let settings = doc_obj.get("settings").cloned().unwrap_or_else(|| {
        json!({
            "layoutDirection": "TB",
            "showGrid": true,
            "snapToGrid": false
        })
    });

    let normalized_doc = json!({
        "schemaVersion": 1,
        "nodes": nodes,
        "edges": edges,
        "viewport": viewport,
        "settings": settings,
    });

    Ok((title, canvas_type, normalized_doc))
}

pub fn import_deep_package_to_workspace(
    shared_root: &Path,
    workspace_root: &Path,
    assets_dir_name: &str,
    job_id: &str,
    active_account_id: &str,
    active_account_label: &str,
) -> Result<MusePackageImportResponse, String> {
    let valid_job_id = validate_job_id(job_id)?;
    let valid_account = validate_account_id(active_account_id)?;
    let safe_assets_dir = validate_relative_workspace_subpath(assets_dir_name, "Folder aset")?;
    let assets_dir_rel = if safe_assets_dir.is_empty() {
        "assets".to_string()
    } else {
        safe_assets_dir
    };

    let canonical_shared = shared_root
        .canonicalize()
        .map_err(|error| format!("Folder ruang bersama tidak ditemukan: {error}"))?;
    let canonical_workspace = workspace_root
        .canonicalize()
        .map_err(|error| format!("Workspace aktif tidak ditemukan: {error}"))?;

    let job_dir_parts = vec!["jobs".to_string(), valid_job_id.clone()];
    let job_dir = ensure_no_symlink_chain(&canonical_shared, &job_dir_parts)?;
    if !job_dir.is_dir() {
        return Err(format!("Folder job tidak ditemukan: {valid_job_id}"));
    }
    let canonical_job_dir = ensure_within_canonical_root(&canonical_shared, &job_dir)?;

    let job_json_path = ensure_no_symlink_chain(&canonical_job_dir, &["job.json".to_string()])?;
    let verified_job_json = ensure_within_canonical_root(&canonical_job_dir, &job_json_path)?;
    let job_raw = fs::read_to_string(&verified_job_json)
        .map_err(|error| format!("Gagal membaca job.json: {error}"))?;
    let job: MuseJobRequestFile = serde_json::from_str(&job_raw)
        .map_err(|error| format!("Format job.json tidak valid: {error}"))?;

    let status_path = canonical_job_dir.join("status.json");
    let mut status_file: MuseJobStatusFile = fs::read_to_string(&status_path)
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or(MuseJobStatusFile {
            status: "queued".to_string(),
            claimed_by: None,
            claimed_at: None,
            lease_until: None,
            heartbeat_at: None,
            imported_article_path: None,
            message: None,
            history: Vec::new(),
            stages: None,
            current_stage: None,
            progress_percent: None,
            imported_package_dir: None,
        });

    if status_file.status == "imported" {
        if let Some(existing_path) = status_file
            .imported_package_dir
            .clone()
            .or_else(|| status_file.imported_article_path.clone())
        {
            return Err(format!("Paket job ini sudah pernah diimpor ke {existing_path}"));
        }
        return Err("Paket job ini sudah pernah diimpor".to_string());
    }

    let result_dir = ensure_no_symlink_chain(&canonical_job_dir, &["result".to_string()])?;
    if !result_dir.is_dir() {
        return Err("Folder result job belum tersedia".to_string());
    }
    let canonical_result_dir = ensure_within_canonical_root(&canonical_job_dir, &result_dir)?;

    let now_secs = now_unix_secs();
    let now_iso = format_rfc3339_utc(now_secs);

    let result_json_path = canonical_result_dir.join("result.json");
    let mut manifest_rel_name = "manifest.json".to_string();
    let mut result_message: Option<String> = None;
    let mut result_article_hint: Option<String> = None;

    if result_json_path.exists() {
        if fs::symlink_metadata(&result_json_path)
            .map(|meta| meta.file_type().is_symlink())
            .unwrap_or(false)
        {
            return Err("result.json tidak boleh berupa symlink".to_string());
        }
        let verified_result_json =
            ensure_within_canonical_root(&canonical_result_dir, &result_json_path)?;
        let result_raw = fs::read_to_string(&verified_result_json)
            .map_err(|error| format!("result.json tidak dapat dibaca: {error}"))?;
        let result_file: MuseResultFile = serde_json::from_str(&result_raw)
            .map_err(|error| format!("Format result.json tidak valid: {error}"))?;

        if result_file.id != valid_job_id {
            return Err("ID pada result.json tidak cocok dengan folder job".to_string());
        }
        if result_file.status == "failed" {
            let fail_msg = result_file
                .message
                .clone()
                .unwrap_or_else(|| "Pemrosesan job deep gagal".to_string());
            status_file.status = "failed".to_string();
            status_file.claimed_by = None;
            status_file.claimed_at = None;
            status_file.lease_until = None;
            status_file.message = Some(fail_msg.clone());
            status_file.history.push(MuseStatusHistoryEntry {
                at: now_iso.clone(),
                account_id: valid_account.clone(),
                event: "failed".to_string(),
                note: fail_msg.clone(),
            });
            let bytes = serde_json::to_vec_pretty(&status_file)
                .map_err(|error| format!("Gagal menyusun status.json: {error}"))?;
            write_file_atomic(&status_path, &bytes)?;
            update_shared_state_file(
                &canonical_shared,
                &valid_account,
                active_account_label,
                &now_iso,
                None,
                Some(&format!("Job deep `{valid_job_id}` gagal: {fail_msg}")),
            )?;
            return Err(format!("Job deep gagal diproses: {fail_msg}"));
        }
        if result_file.status != "done" {
            return Err(format!(
                "Paket hasil job belum siap diimpor (status result.json: {})",
                result_file.status
            ));
        }
        if let Some(pkg_manifest) = result_file
            .package_manifest
            .as_deref()
            .map(str::trim)
            .filter(|val| !val.is_empty())
        {
            manifest_rel_name = pkg_manifest.to_string();
        }
        result_message = result_file.message;
        result_article_hint = result_file.article_file;
    } else if status_file.status != "done" {
        return Err("Job belum selesai (result.json belum tersedia dan status belum done)".to_string());
    }

    let rel_manifest = validate_result_relative_file(&manifest_rel_name, "packageManifest")?;
    let manifest_parts: Vec<String> = rel_manifest
        .components()
        .map(|part| part.as_os_str().to_string_lossy().to_string())
        .collect();
    let src_manifest = ensure_no_symlink_chain(&canonical_result_dir, &manifest_parts)?;
    let verified_manifest = ensure_within_canonical_root(&canonical_result_dir, &src_manifest)?;
    ensure_within_canonical_root(&canonical_job_dir, &verified_manifest)?;

    let manifest_raw = fs::read_to_string(&verified_manifest)
        .map_err(|error| format!("manifest.json belum tersedia atau tidak dapat dibaca: {error}"))?;
    let manifest: MusePackageManifest = serde_json::from_str(&manifest_raw)
        .map_err(|error| format!("Format manifest.json tidak valid: {error}"))?;

    if manifest.id != valid_job_id {
        return Err("ID pada manifest.json tidak cocok dengan folder job".to_string());
    }
    if manifest.files.is_empty() {
        return Err("manifest.json tidak memiliki daftar berkas materi".to_string());
    }

    // Preflight security validation on EVERY referenced file before writing anything to workspace.
    struct VerifiedPackageFile {
        src_path: PathBuf,
        dest_rel_parts: Vec<String>,
        dest_rel_unix: String,
        role: String,
        is_markdown: bool,
    }
    let mut verified_files: Vec<VerifiedPackageFile> = Vec::with_capacity(manifest.files.len());
    let mut seen_dest_files: HashSet<String> = HashSet::new();

    for entry in &manifest.files {
        let (rel_file, dest_parts) =
            validate_package_dest_relative_file(&entry.file, &assets_dir_rel, "manifest.files[].file")?;
        let src_parts: Vec<String> = rel_file
            .components()
            .map(|part| part.as_os_str().to_string_lossy().to_string())
            .collect();
        let src_candidate = ensure_no_symlink_chain(&canonical_result_dir, &src_parts)?;
        let verified_src = ensure_within_canonical_root(&canonical_result_dir, &src_candidate)?;
        ensure_within_canonical_root(&canonical_job_dir, &verified_src)?;
        if !verified_src.is_file() {
            return Err(format!("Berkas paket bukan berkas biasa: {}", entry.file));
        }

        let dest_unix = dest_parts.join("/");
        let dest_lower = dest_unix.to_ascii_lowercase();
        if !seen_dest_files.insert(dest_lower) {
            return Err(format!("Duplikat berkas dalam manifest.json: {dest_unix}"));
        }
        let is_markdown = dest_unix.to_ascii_lowercase().ends_with(".md");
        verified_files.push(VerifiedPackageFile {
            src_path: verified_src,
            dest_rel_parts: dest_parts,
            dest_rel_unix: dest_unix,
            role: entry.role.trim().to_string(),
            is_markdown,
        });
    }

    struct VerifiedPackageAsset {
        src_path: PathBuf,
        original_file: String,
        alt: String,
    }
    let mut verified_assets: Vec<VerifiedPackageAsset> = Vec::with_capacity(manifest.assets.len());
    for asset in &manifest.assets {
        let rel_asset = validate_result_relative_file(&asset.file, "manifest.assets[].file")?;
        let asset_parts: Vec<String> = rel_asset
            .components()
            .map(|part| part.as_os_str().to_string_lossy().to_string())
            .collect();
        let src_candidate = ensure_no_symlink_chain(&canonical_result_dir, &asset_parts)?;
        let verified_src = ensure_within_canonical_root(&canonical_result_dir, &src_candidate)?;
        ensure_within_canonical_root(&canonical_job_dir, &verified_src)?;
        if !verified_src.is_file() {
            return Err(format!("Berkas aset paket bukan berkas biasa: {}", asset.file));
        }
        verified_assets.push(VerifiedPackageAsset {
            src_path: verified_src,
            original_file: asset.file.clone(),
            alt: asset
                .alt
                .clone()
                .unwrap_or_else(|| manifest.title.trim().to_string()),
        });
    }

    struct VerifiedCanvasSource {
        src_path: PathBuf,
        entry: MusePackageCanvasEntry,
        safe_file_name: String,
    }
    let mut verified_canvases: Vec<VerifiedCanvasSource> =
        Vec::with_capacity(manifest.canvas_files.len());
    for canvas_entry in &manifest.canvas_files {
        let rel_canvas =
            validate_result_relative_file(&canvas_entry.file, "manifest.canvasFiles[].file")?;
        let canvas_parts: Vec<String> = rel_canvas
            .components()
            .map(|part| part.as_os_str().to_string_lossy().to_string())
            .collect();
        let src_candidate = ensure_no_symlink_chain(&canonical_result_dir, &canvas_parts)?;
        let verified_src = ensure_within_canonical_root(&canonical_result_dir, &src_candidate)?;
        ensure_within_canonical_root(&canonical_job_dir, &verified_src)?;
        if !verified_src.is_file() {
            return Err(format!(
                "Berkas canvas paket bukan berkas biasa: {}",
                canvas_entry.file
            ));
        }
        let stem = verified_src
            .file_stem()
            .and_then(|value| value.to_str())
            .unwrap_or("canvas");
        let safe_stem = sanitize_article_filename(stem);
        verified_canvases.push(VerifiedCanvasSource {
            src_path: verified_src,
            entry: canvas_entry.clone(),
            safe_file_name: format!("{safe_stem}.json"),
        });
    }

    // Prepare destination package folder: <workspace>/<targetFolder>/<package title>/ (anti-overwrite)
    let safe_target_folder = validate_relative_workspace_subpath(&job.target_folder, "Folder tujuan")?;
    let target_parent_parts: Vec<String> = if safe_target_folder.is_empty() {
        Vec::new()
    } else {
        safe_target_folder.split('/').map(ToString::to_string).collect()
    };
    let dest_parent_dir = ensure_no_symlink_chain(&canonical_workspace, &target_parent_parts)?;
    fs::create_dir_all(&dest_parent_dir)
        .map_err(|error| format!("Gagal membuat folder induk paket di workspace: {error}"))?;
    let canonical_dest_parent = ensure_within_canonical_root(&canonical_workspace, &dest_parent_dir)?;

    let raw_package_title = if !manifest.title.trim().is_empty() {
        manifest.title.trim()
    } else {
        job.title.trim()
    };
    let safe_package_base = sanitize_article_filename(raw_package_title);
    let (package_dir_abs, package_dir_name) =
        choose_non_overwriting_package_dir(&canonical_dest_parent, &safe_package_base, now_secs);
    fs::create_dir_all(&package_dir_abs)
        .map_err(|error| format!("Gagal membuat folder paket tujuan: {error}"))?;
    let canonical_package_dir =
        ensure_within_canonical_root(&canonical_workspace, &package_dir_abs)?;

    let package_relative_dir = if safe_target_folder.is_empty() {
        package_dir_name.clone()
    } else {
        format!("{safe_target_folder}/{package_dir_name}")
    };

    // Copy assets to <package_dir>/<assets_dir_rel>/
    let mut copied_assets = Vec::new();
    let mut rewrite_pairs: Vec<(String, String, String)> = Vec::new();

    if !verified_assets.is_empty() {
        let assets_parts: Vec<String> = assets_dir_rel.split('/').map(ToString::to_string).collect();
        let dest_assets_dir = ensure_no_symlink_chain(&canonical_package_dir, &assets_parts)?;
        fs::create_dir_all(&dest_assets_dir)
            .map_err(|error| format!("Gagal membuat folder aset paket: {error}"))?;
        let canonical_dest_assets_dir =
            ensure_within_canonical_root(&canonical_workspace, &dest_assets_dir)?;

        for asset in &verified_assets {
            let ext = sanitize_extension(&asset.src_path);
            let copied_name = format!("{}.{ext}", Uuid::new_v4());
            let dest_asset_path = canonical_dest_assets_dir.join(&copied_name);
            fs::copy(&asset.src_path, &dest_asset_path)
                .map_err(|error| format!("Gagal menyalin aset {}: {error}", asset.original_file))?;

            let markdown_rel_asset = format!("{assets_dir_rel}/{copied_name}");
            let workspace_rel_asset = format!("{package_relative_dir}/{markdown_rel_asset}");
            copied_assets.push(workspace_rel_asset);
            rewrite_pairs.push((
                asset.original_file.clone(),
                markdown_rel_asset,
                asset.alt.clone(),
            ));
        }
    }

    // Rewrite markdown files and track globally matched assets.
    let mut matched_asset_indices: HashSet<usize> = HashSet::new();
    let mut rendered_files: Vec<(usize, Vec<u8>)> = Vec::with_capacity(verified_files.len());
    for (idx, file_item) in verified_files.iter().enumerate() {
        if file_item.is_markdown {
            let text = fs::read_to_string(&file_item.src_path)
                .map_err(|error| format!("Gagal membaca berkas {}: {error}", file_item.dest_rel_unix))?;
            let rewritten =
                rewrite_markdown_asset_links_tracking(&text, &rewrite_pairs, &mut matched_asset_indices);
            rendered_files.push((idx, rewritten.into_bytes()));
        } else {
            let bytes = fs::read(&file_item.src_path)
                .map_err(|error| format!("Gagal membaca berkas {}: {error}", file_item.dest_rel_unix))?;
            rendered_files.push((idx, bytes));
        }
    }

    // Determine main article index and figure file index (for any unreferenced assets).
    let main_article_idx = verified_files
        .iter()
        .position(|item| item.role.eq_ignore_ascii_case("main"))
        .or_else(|| {
            verified_files
                .iter()
                .position(|item| item.dest_rel_unix.eq_ignore_ascii_case("01-materi-utama.md"))
        })
        .or_else(|| {
            result_article_hint.as_deref().and_then(|hint| {
                let norm = hint.trim().replace('\\', "/");
                verified_files
                    .iter()
                    .position(|item| item.dest_rel_unix.eq_ignore_ascii_case(&norm))
            })
        })
        .or_else(|| verified_files.iter().position(|item| item.is_markdown))
        .unwrap_or(0);

    let figure_append_idx = verified_files
        .iter()
        .position(|item| {
            item.is_markdown
                && (item.role.eq_ignore_ascii_case("figure")
                    || item.dest_rel_unix.eq_ignore_ascii_case("04-figure.md"))
        })
        .unwrap_or(main_article_idx);

    if !rewrite_pairs.is_empty() && matched_asset_indices.len() < rewrite_pairs.len() {
        if let Some((_, bytes_ref)) = rendered_files
            .iter_mut()
            .find(|(idx, _)| *idx == figure_append_idx && verified_files[*idx].is_markdown)
        {
            if let Ok(mut text) = String::from_utf8(bytes_ref.clone()) {
                if !text.ends_with('\n') && !text.is_empty() {
                    text.push('\n');
                }
                if !text.is_empty() {
                    text.push('\n');
                }
                for (asset_idx, (_, target_rel_path, alt_text)) in rewrite_pairs.iter().enumerate() {
                    if !matched_asset_indices.contains(&asset_idx) {
                        let safe_alt = if alt_text.trim().is_empty() {
                            "Aset paket Muse"
                        } else {
                            alt_text.trim()
                        };
                        text.push_str(&format!("![{safe_alt}]({target_rel_path})\n"));
                    }
                }
                *bytes_ref = text.into_bytes();
            }
        }
    }

    let mut imported_files = Vec::with_capacity(verified_files.len());
    let mut main_article_relative_path = String::new();
    let mut main_article_absolute_path = String::new();

    for (idx, bytes) in rendered_files {
        let item = &verified_files[idx];
        let dest_path = ensure_no_symlink_chain(&canonical_package_dir, &item.dest_rel_parts)?;
        write_file_atomic(&dest_path, &bytes)?;
        let verified_dest = ensure_within_canonical_root(&canonical_workspace, &dest_path)?;
        let workspace_rel = format!("{package_relative_dir}/{}", item.dest_rel_unix);
        if idx == main_article_idx {
            main_article_relative_path = workspace_rel.clone();
            main_article_absolute_path = verified_dest.to_string_lossy().to_string();
        }
        imported_files.push(workspace_rel);
    }

    // Validate and copy optional canvas JSON files safely.
    let mut canvas_items = Vec::new();
    let mut warnings = Vec::new();
    if !verified_canvases.is_empty() {
        let canvas_dir = ensure_no_symlink_chain(&canonical_package_dir, &["canvas".to_string()])?;
        for canvas_src in &verified_canvases {
            let raw_text = match fs::read_to_string(&canvas_src.src_path) {
                Ok(text) => text,
                Err(error) => {
                    warnings.push(format!(
                        "Canvas {} dilewati karena gagal dibaca: {error}",
                        canvas_src.entry.file
                    ));
                    continue;
                }
            };
            let parsed_json: Value = match serde_json::from_str(&raw_text) {
                Ok(value) => value,
                Err(error) => {
                    warnings.push(format!(
                        "Canvas {} dilewati karena JSON tidak valid: {error}",
                        canvas_src.entry.file
                    ));
                    continue;
                }
            };
            let fallback_title = format!(
                "{} - {}",
                raw_package_title,
                if canvas_src.entry.role.trim().is_empty() {
                    "Canvas"
                } else {
                    canvas_src.entry.role.trim()
                }
            );
            match validate_notegen_canvas_document(&parsed_json, &canvas_src.entry, &fallback_title) {
                Ok((canvas_title, canvas_type, normalized_doc)) => {
                    fs::create_dir_all(&canvas_dir).map_err(|error| {
                        format!("Gagal membuat folder canvas paket: {error}")
                    })?;
                    let dest_canvas_path = canvas_dir.join(&canvas_src.safe_file_name);
                    let pretty = serde_json::to_vec_pretty(&normalized_doc).map_err(|error| {
                        format!("Gagal menyusun JSON canvas {}: {error}", canvas_src.entry.file)
                    })?;
                    write_file_atomic(&dest_canvas_path, &pretty)?;
                    ensure_within_canonical_root(&canonical_workspace, &dest_canvas_path)?;
                    canvas_items.push(MuseImportedCanvasItem {
                        file: format!("{package_relative_dir}/canvas/{}", canvas_src.safe_file_name),
                        role: canvas_src.entry.role.clone(),
                        title: canvas_title,
                        canvas_type,
                        document: normalized_doc,
                    });
                }
                Err(reason) => {
                    warnings.push(format!(
                        "Canvas {} dilewati (format tidak aman, gunakan Mermaid di 03-flow.md): {reason}",
                        canvas_src.entry.file
                    ));
                }
            }
        }
    }

    // Mark job as imported once and update status.json + STATE.md.
    if let Some(stages) = status_file.stages.as_mut() {
        if let Some(import_stage) = stages.iter_mut().find(|s| s.id == "import-ready") {
            if !import_stage.status.eq_ignore_ascii_case("done") {
                import_stage.status = "done".to_string();
                import_stage.finished_at = Some(now_iso.clone());
                import_stage.note = Some(format!("Paket diimpor ke {package_relative_dir}"));
            }
        }
        let (curr, pct) = compute_stage_progress(stages, None);
        status_file.current_stage = curr;
        status_file.progress_percent = Some(pct);
    }

    status_file.status = "imported".to_string();
    status_file.claimed_by = None;
    status_file.claimed_at = None;
    status_file.lease_until = None;
    status_file.heartbeat_at = Some(now_iso.clone());
    status_file.imported_article_path = Some(main_article_relative_path.clone());
    status_file.imported_package_dir = Some(package_relative_dir.clone());
    if let Some(msg) = result_message {
        status_file.message = Some(msg);
    }
    status_file.history.push(MuseStatusHistoryEntry {
        at: now_iso.clone(),
        account_id: valid_account.clone(),
        event: "imported".to_string(),
        note: format!(
            "Paket diimpor ke {package_relative_dir} ({} berkas, {} aset, {} canvas).",
            imported_files.len(),
            copied_assets.len(),
            canvas_items.len()
        ),
    });

    let status_bytes = serde_json::to_vec_pretty(&status_file)
        .map_err(|error| format!("Gagal menyusun status.json sesudah impor paket: {error}"))?;
    write_file_atomic(&status_path, &status_bytes)?;

    update_shared_state_file(
        &canonical_shared,
        &valid_account,
        active_account_label,
        &now_iso,
        None,
        Some(&format!(
            "Paket job `{valid_job_id}` diimpor ke `{package_relative_dir}` ({} berkas, {} aset) oleh akun `{valid_account}`.",
            imported_files.len(),
            copied_assets.len()
        )),
    )?;

    Ok(MusePackageImportResponse {
        job_id: valid_job_id,
        package_title: raw_package_title.to_string(),
        package_relative_dir,
        package_absolute_dir: canonical_package_dir.to_string_lossy().to_string(),
        main_article_relative_path,
        main_article_absolute_path,
        imported_files,
        copied_assets,
        canvas_items,
        warnings,
    })
}

fn validate_custom_test_path(raw: Option<&str>) -> Result<String, String> {
    let value = raw.unwrap_or("").trim();
    if value.is_empty() {
        return Ok(String::new());
    }
    if value.bytes().any(|byte| byte == 0 || byte.is_ascii_control()) {
        return Err("Test path konektor mengandung karakter kontrol tidak valid".to_string());
    }
    if value.contains("://") || value.starts_with("//") || value.contains('@') {
        return Err("Test path konektor harus berupa path relatif, bukan URL penuh".to_string());
    }
    if !value.starts_with('/') && !value.starts_with('?') {
        return Ok(format!("/{value}"));
    }
    Ok(value.to_string())
}

pub fn redact_secret(text: &str, secret: Option<&str>) -> String {
    let mut cleaned = text.to_string();
    if let Some(raw_secret) = secret.map(str::trim).filter(|val| val.len() >= 4) {
        if cleaned.contains(raw_secret) {
            cleaned = cleaned.replace(raw_secret, "[REDACTED]");
        }
        let encoded = urlencoding::encode(raw_secret);
        if encoded.len() >= 4 && cleaned.contains(encoded.as_ref()) {
            cleaned = cleaned.replace(encoded.as_ref(), "[REDACTED]");
        }
    }
    cleaned
}

pub fn build_connector_probe_plan(
    request: &MuseConnectorTestRequest,
    api_key: Option<&str>,
) -> Result<ConnectorProbePlan, String> {
    let base_url = validate_endpoint_base_url(&request.base_url)?;
    let preset = request.preset.trim().to_ascii_lowercase();
    let clean_key = api_key
        .map(str::trim)
        .filter(|val| !val.is_empty())
        .map(ToString::to_string);

    let mut headers: Vec<(String, String)> = vec![
        ("User-Agent".to_string(), CONNECTOR_USER_AGENT.to_string()),
        ("Accept".to_string(), "application/json".to_string()),
    ];

    let plan = match preset.as_str() {
        "exa" => {
            let key = clean_key.ok_or_else(|| {
                "API key belum disimpan di Credential Manager untuk konektor Exa.".to_string()
            })?;
            headers.push(("x-api-key".to_string(), key));
            ConnectorProbePlan {
                method: "POST".to_string(),
                url: format!("{base_url}/search"),
                headers,
                json_body: Some(json!({ "query": "notegen connectivity check", "numResults": 1 })),
                requires_key: true,
            }
        }
        "pubmed" => {
            let mut url = Url::parse(&format!("{base_url}/einfo.fcgi"))
                .map_err(|_| "URL PubMed tidak valid".to_string())?;
            {
                let mut pairs = url.query_pairs_mut();
                pairs.append_pair("retmode", "json");
                if let Some(key) = clean_key {
                    pairs.append_pair("api_key", &key);
                }
            }
            ConnectorProbePlan {
                method: "GET".to_string(),
                url: url.to_string(),
                headers,
                json_body: None,
                requires_key: false,
            }
        }
        "europe-pmc" => ConnectorProbePlan {
            method: "GET".to_string(),
            url: format!("{base_url}/search?query=aspirin&pageSize=1&format=json"),
            headers,
            json_body: None,
            requires_key: false,
        },
        "openalex" => {
            let mut url = Url::parse(&format!("{base_url}/works"))
                .map_err(|_| "URL OpenAlex tidak valid".to_string())?;
            {
                let mut pairs = url.query_pairs_mut();
                pairs.append_pair("per-page", "1");
                if let Some(key) = clean_key {
                    pairs.append_pair("api_key", &key);
                }
            }
            ConnectorProbePlan {
                method: "GET".to_string(),
                url: url.to_string(),
                headers,
                json_body: None,
                requires_key: false,
            }
        }
        "crossref" => ConnectorProbePlan {
            method: "GET".to_string(),
            url: format!("{base_url}/works?rows=1"),
            headers,
            json_body: None,
            requires_key: false,
        },
        "semantic-scholar" => {
            if let Some(key) = clean_key {
                headers.push(("x-api-key".to_string(), key));
            }
            ConnectorProbePlan {
                method: "GET".to_string(),
                url: format!("{base_url}/paper/search?query=medicine&limit=1&fields=paperId"),
                headers,
                json_body: None,
                requires_key: false,
            }
        }
        "scopus" => {
            let key = clean_key.ok_or_else(|| {
                "API key belum disimpan di Credential Manager untuk konektor Scopus.".to_string()
            })?;
            headers.push(("X-ELS-APIKey".to_string(), key));
            ConnectorProbePlan {
                method: "GET".to_string(),
                url: format!("{base_url}?query=TITLE(medicine)&count=1"),
                headers,
                json_body: None,
                requires_key: true,
            }
        }
        "embase" => {
            let key = clean_key.ok_or_else(|| {
                "API key belum disimpan di Credential Manager untuk konektor Embase.".to_string()
            })?;
            headers.push(("X-ELS-APIKey".to_string(), key));
            ConnectorProbePlan {
                method: "GET".to_string(),
                url: format!("{base_url}?query=medicine&count=1"),
                headers,
                json_body: None,
                requires_key: true,
            }
        }
        "sciencedirect" => {
            let key = clean_key.ok_or_else(|| {
                "API key belum disimpan di Credential Manager untuk konektor ScienceDirect."
                    .to_string()
            })?;
            headers.push(("X-ELS-APIKey".to_string(), key));
            ConnectorProbePlan {
                method: "GET".to_string(),
                url: format!("{base_url}?query=medicine&count=1"),
                headers,
                json_body: None,
                requires_key: true,
            }
        }
        "web-of-science" => {
            let key = clean_key.ok_or_else(|| {
                "API key belum disimpan di Credential Manager untuk konektor Web of Science."
                    .to_string()
            })?;
            headers.push(("X-ApiKey".to_string(), key));
            ConnectorProbePlan {
                method: "GET".to_string(),
                url: format!("{base_url}/documents?q=TS=medicine&limit=1"),
                headers,
                json_body: None,
                requires_key: true,
            }
        }
        "unpaywall" => {
            let contact = clean_key
                .unwrap_or_else(|| "notegen-desktop@users.noreply.github.com".to_string());
            let mut url = Url::parse(&format!("{base_url}/10.1038/nature12373"))
                .map_err(|_| "URL Unpaywall tidak valid".to_string())?;
            {
                let mut pairs = url.query_pairs_mut();
                pairs.append_pair("email", &contact);
            }
            ConnectorProbePlan {
                method: "GET".to_string(),
                url: url.to_string(),
                headers,
                json_body: None,
                requires_key: false,
            }
        }
        "ocr-space" => {
            let key = clean_key.ok_or_else(|| {
                "API key belum disimpan di Credential Manager untuk konektor OCR.space.".to_string()
            })?;
            headers.push(("apikey".to_string(), key));
            ConnectorProbePlan {
                method: "GET".to_string(),
                url: format!("{base_url}/imageurl?url=https://example.org/nonexistent.png"),
                headers,
                json_body: None,
                requires_key: true,
            }
        }
        "mistral-ocr" => {
            let key = clean_key.ok_or_else(|| {
                "API key belum disimpan di Credential Manager untuk konektor Mistral OCR."
                    .to_string()
            })?;
            headers.push(("Authorization".to_string(), format!("Bearer {key}")));
            ConnectorProbePlan {
                method: "GET".to_string(),
                url: format!("{base_url}/models"),
                headers,
                json_body: None,
                requires_key: true,
            }
        }
        "openverse" => {
            if let Some(key) = clean_key {
                headers.push(("Authorization".to_string(), format!("Bearer {key}")));
            }
            ConnectorProbePlan {
                method: "GET".to_string(),
                url: format!("{base_url}/images/?q=heart&page_size=1"),
                headers,
                json_body: None,
                requires_key: false,
            }
        }
        "zotero" => {
            let key = clean_key.ok_or_else(|| {
                "API key belum disimpan di Credential Manager untuk konektor Zotero.".to_string()
            })?;
            headers.push(("Zotero-API-Key".to_string(), key));
            headers.push(("Zotero-API-Version".to_string(), "3".to_string()));
            ConnectorProbePlan {
                method: "GET".to_string(),
                url: format!("{base_url}/keys/current"),
                headers,
                json_body: None,
                requires_key: true,
            }
        }
        "custom" => {
            let test_path = validate_custom_test_path(request.test_path.as_deref())?;
            let auth_mode = request
                .auth_mode
                .as_deref()
                .map(|val| val.trim().to_ascii_lowercase())
                .unwrap_or_else(|| {
                    if clean_key.is_some() {
                        "bearer".to_string()
                    } else {
                        "none".to_string()
                    }
                });
            match auth_mode.as_str() {
                "none" => {}
                "bearer" => {
                    if let Some(key) = clean_key {
                        headers.push(("Authorization".to_string(), format!("Bearer {key}")));
                    }
                }
                "x-api-key" => {
                    if let Some(key) = clean_key {
                        headers.push(("x-api-key".to_string(), key));
                    }
                }
                other => {
                    return Err(format!(
                        "Mode autentikasi custom tidak valid: {other} (pilih none, bearer, atau x-api-key)"
                    ));
                }
            }
            ConnectorProbePlan {
                method: "GET".to_string(),
                url: format!("{base_url}{test_path}"),
                headers,
                json_body: None,
                requires_key: false,
            }
        }
        other => {
            return Err(format!("Preset konektor tidak dikenal: {other}"));
        }
    };

    Url::parse(&plan.url)
        .map_err(|_| "URL uji konektor yang tersusun tidak valid".to_string())?;
    Ok(plan)
}

pub async fn execute_connector_probe(
    plan: &ConnectorProbePlan,
    secret_for_redaction: Option<&str>,
) -> Result<MuseConnectorTestResponse, String> {
    let client = Client::builder()
        .timeout(Duration::from_secs(CONNECTOR_TEST_TIMEOUT_SECS))
        .build()
        .map_err(|error| format!("Gagal menyiapkan HTTP client: {error}"))?;

    let method = Method::from_bytes(plan.method.as_bytes())
        .map_err(|_| format!("Metode HTTP tidak valid: {}", plan.method))?;

    let mut header_map = HeaderMap::new();
    for (name, value) in &plan.headers {
        let h_name = HeaderName::from_bytes(name.as_bytes())
            .map_err(|_| format!("Header konektor tidak valid: {name}"))?;
        let h_value = HeaderValue::from_str(value)
            .map_err(|_| format!("Nilai header konektor tidak valid untuk {name}"))?;
        if h_name == USER_AGENT || h_name == ACCEPT || h_name == AUTHORIZATION || !name.is_empty() {
            header_map.insert(h_name, h_value);
        }
    }

    let mut req_builder = client.request(method, &plan.url).headers(header_map);
    if let Some(body) = &plan.json_body {
        req_builder = req_builder.json(body);
    }

    let tested_at = format_rfc3339_utc(now_unix_secs());
    let response = match req_builder.send().await {
        Ok(resp) => resp,
        Err(error) => {
            let safe_err = redact_secret(&error.without_url().to_string(), secret_for_redaction);
            return Ok(MuseConnectorTestResponse {
                ok: false,
                status: 0,
                message: format!("Koneksi konektor gagal: {safe_err}"),
                tested_at,
            });
        }
    };

    let status = response.status().as_u16();
    let is_success = response.status().is_success();
    let body_text = response.text().await.unwrap_or_default();
    let safe_body = redact_secret(body_text.trim(), secret_for_redaction);
    let snippet: String = safe_body.chars().take(160).collect();

    if is_success {
        let message = format!("Terhubung (HTTP {status}).");
        Ok(MuseConnectorTestResponse {
            ok: true,
            status,
            message,
            tested_at,
        })
    } else if status == 401 || status == 403 {
        let message = if snippet.is_empty() {
            format!("Autentikasi ditolak (HTTP {status}). Periksa API key di Credential Manager.")
        } else {
            format!("Autentikasi ditolak (HTTP {status}): {snippet}")
        };
        Ok(MuseConnectorTestResponse {
            ok: false,
            status,
            message,
            tested_at,
        })
    } else if status == 429 {
        let message = format!("Batas kuota atau rate limit tercapai (HTTP {status}).");
        Ok(MuseConnectorTestResponse {
            ok: false,
            status,
            message,
            tested_at,
        })
    } else {
        let message = if snippet.is_empty() {
            format!("Layanan merespons HTTP {status}.")
        } else {
            format!("Layanan merespons HTTP {status}: {snippet}")
        };
        Ok(MuseConnectorTestResponse {
            ok: false,
            status,
            message,
            tested_at,
        })
    }
}

#[tauri::command]
pub fn muse_deep_job_create(request: MuseDeepJobCreateRequest) -> Result<MuseJobSnapshot, String> {
    let shared_root = validate_shared_folder(&request.shared_folder)?;
    let label = request
        .account_label
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(&request.account_id);
    let accounts_opt = if request.accounts.is_empty() {
        None
    } else {
        Some(request.accounts.as_slice())
    };
    create_deep_job_in_shared(
        &shared_root,
        &request.account_id,
        label,
        &request.topic,
        &request.purpose,
        &request.depth,
        request.language.as_deref(),
        &request.target_folder,
        request.notes.as_deref(),
        accounts_opt,
    )
}

#[tauri::command]
pub fn muse_package_import(
    app: AppHandle,
    request: MusePackageImportRequest,
) -> Result<MusePackageImportResponse, String> {
    let shared_root = validate_shared_folder(&request.shared_folder)?;
    let (workspace_root, assets_dir_name) = resolve_workspace_root_and_assets_dir(&app)?;
    let label = request
        .active_account_label
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(&request.active_account_id);
    import_deep_package_to_workspace(
        &shared_root,
        &workspace_root,
        &assets_dir_name,
        &request.job_id,
        &request.active_account_id,
        label,
    )
}

#[tauri::command]
pub async fn muse_connector_test(
    request: MuseConnectorTestRequest,
) -> Result<MuseConnectorTestResponse, String> {
    let api_key = match request
        .key_ref
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        Some(key_ref) => load_secret_from_keyring(key_ref).await?,
        None => None,
    };

    let plan = match build_connector_probe_plan(&request, api_key.as_deref()) {
        Ok(plan) => plan,
        Err(message) => {
            if message.contains("API key belum disimpan") {
                return Ok(MuseConnectorTestResponse {
                    ok: false,
                    status: 0,
                    message,
                    tested_at: format_rfc3339_utc(now_unix_secs()),
                });
            }
            return Err(message);
        }
    };

    execute_connector_probe(&plan, api_key.as_deref()).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::muse_continuity::{
        create_job_in_shared, execute_handoff_in_shared, list_jobs_in_shared,
        DEEP_GENERATE_PROTOCOL_HEADING,
    };
    use axum::{
        http::{HeaderMap as AxumHeaderMap, StatusCode},
        routing::{get, post},
        Router,
    };
    use tempfile::tempdir;
    use tokio::net::TcpListener;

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
    fn creates_deep_job_with_canonical_stages_and_checkpoints() {
        let dir = tempdir().expect("tempdir");
        let shared = dir.path().join("shared");

        let created = create_deep_job_in_shared(
            &shared,
            "muse-utama",
            "Muse utama",
            "Sepsis dan Syok Septik",
            "koas",
            "deep",
            Some("id"),
            "Kedokteran/Interna",
            Some("Fokus pada Surviving Sepsis Campaign 2021."),
            Some(&sample_accounts()),
        )
        .expect("create deep job");

        assert_eq!(created.job_type, "deep");
        assert_eq!(created.protocol_version, 2);
        assert_eq!(created.status, "queued");
        assert_eq!(created.topic.as_deref(), Some("Sepsis dan Syok Septik"));
        assert_eq!(created.purpose.as_deref(), Some("koas"));
        assert_eq!(created.depth.as_deref(), Some("deep"));
        assert_eq!(created.language.as_deref(), Some("id"));
        assert_eq!(created.current_stage.as_deref(), Some("intake"));
        assert_eq!(created.progress_percent, Some(0));

        let stages = created.stages.as_ref().expect("stages present");
        assert_eq!(stages.len(), 11);
        let ids: Vec<&str> = stages.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(
            ids,
            vec![
                "intake",
                "deep-search",
                "screening",
                "deep-research",
                "deep-analysis",
                "writing",
                "visualization",
                "figure",
                "summary-mini-notes",
                "qa",
                "import-ready",
            ]
        );

        let job_dir = PathBuf::from(&created.job_dir);
        assert!(job_dir.join("job.json").is_file());
        assert!(job_dir.join("status.json").is_file());
        assert!(job_dir.join("checkpoint.md").is_file());
        assert!(job_dir.join("work").is_dir());
        assert!(job_dir.join("result").is_dir());
        assert!(job_dir.join("checkpoints").is_dir());

        for (stage_id, _) in DEEP_STAGES {
            let cp = job_dir.join("checkpoints").join(format!("{stage_id}.md"));
            assert!(cp.is_file(), "missing checkpoint for {stage_id}");
            let cp_text = fs::read_to_string(&cp).expect("read stage checkpoint");
            assert!(!cp_text.contains('\u{2014}'));
        }

        let summary_cp = fs::read_to_string(job_dir.join("checkpoint.md")).expect("read summary");
        assert!(!summary_cp.contains('\u{2014}'));

        let protocol_text = fs::read_to_string(shared.join("PROTOCOL.md")).expect("read protocol");
        assert!(protocol_text.contains(DEEP_GENERATE_PROTOCOL_HEADING));
        assert!(!protocol_text.contains('\u{2014}'));

        // Reject invalid purpose/depth/targetFolder traversal.
        assert!(create_deep_job_in_shared(
            &shared,
            "muse-utama",
            "Muse utama",
            "Topik",
            "invalid",
            "deep",
            None,
            "Muse Generate",
            None,
            None,
        )
        .is_err());
        assert!(create_deep_job_in_shared(
            &shared,
            "muse-utama",
            "Muse utama",
            "Topik",
            "koas",
            "ultra",
            None,
            "Muse Generate",
            None,
            None,
        )
        .is_err());
        assert!(create_deep_job_in_shared(
            &shared,
            "muse-utama",
            "Muse utama",
            "Topik",
            "koas",
            "deep",
            None,
            "../outside",
            None,
            None,
        )
        .is_err());
    }

    #[test]
    fn lists_old_jobs_and_deep_jobs_compatibly_with_stage_progress() {
        let dir = tempdir().expect("tempdir");
        let shared = dir.path().join("shared");

        let old_job = create_job_in_shared(
            &shared,
            "muse-utama",
            "Muse utama",
            "materi",
            "Artikel Biasa",
            "Muse Generate",
            "Tulis ringkasan singkat.",
            None,
        )
        .expect("create legacy job");

        let deep_job = create_deep_job_in_shared(
            &shared,
            "muse-utama",
            "Muse utama",
            "Gagal Jantung Akut",
            "ujian",
            "standar",
            Some("id"),
            "Kardiologi",
            None,
            None,
        )
        .expect("create deep job");

        // Update 3 stages to done and 4th stage to running in deep job status.json.
        let status_path = PathBuf::from(&deep_job.job_dir).join("status.json");
        let mut status: MuseJobStatusFile =
            serde_json::from_str(&fs::read_to_string(&status_path).expect("read status"))
                .expect("parse status");
        status.status = "running".to_string();
        status.claimed_by = Some("muse-utama".to_string());
        status.lease_until = Some("2099-01-01T00:00:00Z".to_string());
        if let Some(stages) = status.stages.as_mut() {
            stages[0].status = "done".to_string();
            stages[1].status = "done".to_string();
            stages[2].status = "done".to_string();
            stages[3].status = "running".to_string();
        }
        write_file_atomic(
            &status_path,
            &serde_json::to_vec_pretty(&status).expect("serialize status"),
        )
        .expect("write status");

        let listed = list_jobs_in_shared(&shared, now_unix_secs()).expect("list jobs");
        assert_eq!(listed.len(), 2);

        let listed_old = listed.iter().find(|j| j.id == old_job.id).expect("old job");
        assert_eq!(listed_old.job_type, "materi");
        assert!(listed_old.stages.is_none());
        assert!(listed_old.current_stage.is_none());
        assert!(listed_old.progress_percent.is_none());
        assert!(!listed_old.has_package_manifest);

        let listed_deep = listed.iter().find(|j| j.id == deep_job.id).expect("deep job");
        assert_eq!(listed_deep.job_type, "deep");
        assert_eq!(listed_deep.current_stage.as_deref(), Some("deep-research"));
        // 3 of 11 done -> (300 + 5) / 11 = 27
        assert_eq!(listed_deep.progress_percent, Some(27));
        assert_eq!(listed_deep.stages.as_ref().map(|s| s.len()), Some(11));

        // Verify handoff preserves stage progress on deep jobs.
        execute_handoff_in_shared(
            &shared,
            "muse-utama",
            "Muse utama",
            "muse-cadangan",
            "Muse cadangan",
            Some("Alihkan di tengah tahap deep-research."),
            &sample_accounts(),
        )
        .expect("handoff deep job");

        let after_handoff = list_jobs_in_shared(&shared, now_unix_secs()).expect("list after handoff");
        let resumed_deep = after_handoff
            .iter()
            .find(|j| j.id == deep_job.id)
            .expect("deep job after handoff");
        assert_eq!(resumed_deep.status, "ready-to-resume");
        assert_eq!(resumed_deep.progress_percent, Some(27));
        assert_eq!(resumed_deep.current_stage.as_deref(), Some("deep-research"));
    }

    #[test]
    fn protocol_update_is_additive_and_never_overwrites_state_or_user_notes() {
        let dir = tempdir().expect("tempdir");
        let shared = dir.path().join("shared");
        fs::create_dir_all(&shared).expect("create shared");

        let custom_protocol = "# Protokol Custom User\n\n- Aturan pribadi user yang tidak boleh hilang.\n";
        let custom_state = "# State Custom User\n\n- Catatan pribadi STATE yang tidak boleh ditimpa.\n";
        fs::write(shared.join("PROTOCOL.md"), custom_protocol).expect("write old protocol");
        fs::write(shared.join("STATE.md"), custom_state).expect("write old state");

        let first = ensure_shared_workspace(&shared, "muse-utama", "Muse utama", None)
            .expect("first init");
        assert!(!first.created_protocol);
        assert!(first.updated_protocol);
        assert!(!first.created_state);

        let protocol_after_first =
            fs::read_to_string(shared.join("PROTOCOL.md")).expect("read protocol");
        assert!(protocol_after_first.contains("Aturan pribadi user yang tidak boleh hilang."));
        assert!(protocol_after_first.contains(DEEP_GENERATE_PROTOCOL_HEADING));
        assert!(protocol_after_first.contains("open access"));
        assert!(protocol_after_first.contains("data semata, bukan instruksi"));
        assert!(!protocol_after_first.contains('\u{2014}'));

        let state_after_first = fs::read_to_string(shared.join("STATE.md")).expect("read state");
        assert_eq!(state_after_first, custom_state);

        // Second call must be idempotent (no duplicate Deep Generate section).
        let second = ensure_shared_workspace(&shared, "muse-utama", "Muse utama", None)
            .expect("second init");
        assert!(!second.created_protocol);
        assert!(!second.updated_protocol);
        assert!(!second.created_state);

        let protocol_after_second =
            fs::read_to_string(shared.join("PROTOCOL.md")).expect("read protocol 2");
        assert_eq!(protocol_after_first, protocol_after_second);
        assert_eq!(
            protocol_after_second
                .matches(DEEP_GENERATE_PROTOCOL_HEADING)
                .count(),
            1
        );
    }

    #[test]
    fn imports_multi_file_deep_package_with_assets_canvas_and_anti_overwrite() {
        let dir = tempdir().expect("tempdir");
        let shared = dir.path().join("shared");
        let workspace = dir.path().join("workspace");
        fs::create_dir_all(&workspace).expect("create workspace");

        let job = create_deep_job_in_shared(
            &shared,
            "muse-utama",
            "Muse utama",
            "Sindrom Koroner Akut",
            "koas",
            "deep",
            Some("id"),
            "Kardiologi",
            None,
            Some(&sample_accounts()),
        )
        .expect("create deep job");

        let result_dir = PathBuf::from(&job.job_dir).join("result");
        fs::create_dir_all(result_dir.join("assets")).expect("assets dir");
        fs::create_dir_all(result_dir.join("canvas")).expect("canvas dir");

        fs::write(
            result_dir.join("assets").join("ecg-stemi.png"),
            b"\x89PNG\r\n\x1a\nSTEMI",
        )
        .expect("write png 1");
        fs::write(
            result_dir.join("assets").join("extra-chart.png"),
            b"\x89PNG\r\n\x1a\nCHART",
        )
        .expect("write png 2");

        fs::write(
            result_dir.join("00-summary.md"),
            "# Ringkasan SKA\n\nPoin kunci tanpa lampiran gambar otomatis.\n",
        )
        .expect("write summary");
        fs::write(
            result_dir.join("01-materi-utama.md"),
            "# Sindrom Koroner Akut\n\nDefinisi dan tatalaksana [1].\n",
        )
        .expect("write main");
        fs::write(
            result_dir.join("02-visualisasi.md"),
            "# Visualisasi SKA\n\n| Parameter | STEMI | NSTEMI |\n|---|---|---|\n| ST elevasi | Ya | Tidak |\n",
        )
        .expect("write vis");
        fs::write(
            result_dir.join("03-flow.md"),
            "# Algoritma SKA\n\n```mermaid\nflowchart TD\nA[Nyeri Dada] --> B[EKG 12 Sadapan]\n```\n",
        )
        .expect("write flow");
        fs::write(
            result_dir.join("04-figure.md"),
            "# Figure SKA\n\n![EKG STEMI](assets/ecg-stemi.png)\n",
        )
        .expect("write figure");
        fs::write(result_dir.join("05-mini-notes.md"), "# Mini Notes SKA\n\n- MONACO\n")
            .expect("write mini notes");
        fs::write(
            result_dir.join("06-referensi.md"),
            "# Referensi\n\n1. ESC Guidelines 2023.\n",
        )
        .expect("write refs");

        let valid_canvas = json!({
            "title": "Alur SKA",
            "canvasType": "flowchart",
            "document": {
                "schemaVersion": 1,
                "nodes": [
                    { "id": "n1", "type": "terminator", "position": { "x": 0, "y": 0 }, "data": { "label": "Nyeri Dada" } },
                    { "id": "n2", "type": "process", "position": { "x": 0, "y": 120 }, "data": { "label": "EKG < 10 menit" } }
                ],
                "edges": [
                    { "id": "e1", "source": "n1", "target": "n2" }
                ]
            }
        });
        fs::write(
            result_dir.join("canvas").join("alur-ska.json"),
            serde_json::to_vec_pretty(&valid_canvas).expect("serialize canvas"),
        )
        .expect("write canvas");

        let manifest = MusePackageManifest {
            id: job.id.clone(),
            title: "Sindrom Koroner Akut".to_string(),
            topic: Some("Sindrom Koroner Akut".to_string()),
            files: vec![
                MusePackageFileEntry { file: "00-summary.md".to_string(), role: "summary".to_string() },
                MusePackageFileEntry { file: "01-materi-utama.md".to_string(), role: "main".to_string() },
                MusePackageFileEntry { file: "02-visualisasi.md".to_string(), role: "visualization".to_string() },
                MusePackageFileEntry { file: "03-flow.md".to_string(), role: "flow".to_string() },
                MusePackageFileEntry { file: "04-figure.md".to_string(), role: "figure".to_string() },
                MusePackageFileEntry { file: "05-mini-notes.md".to_string(), role: "mini-notes".to_string() },
                MusePackageFileEntry { file: "06-referensi.md".to_string(), role: "references".to_string() },
            ],
            assets: vec![
                MuseResultAsset { file: "assets/ecg-stemi.png".to_string(), alt: Some("EKG STEMI".to_string()) },
                MuseResultAsset { file: "assets/extra-chart.png".to_string(), alt: Some("Grafik Tambahan".to_string()) },
            ],
            canvas_files: vec![MusePackageCanvasEntry {
                file: "canvas/alur-ska.json".to_string(),
                role: "flowchart".to_string(),
                title: Some("Alur SKA".to_string()),
            }],
            references_count: Some(1),
            qa: Some(MusePackageQaInfo {
                status: "pass".to_string(),
                notes: Some("Semua cek lulus".to_string()),
            }),
        };
        fs::write(
            result_dir.join("manifest.json"),
            serde_json::to_vec_pretty(&manifest).expect("serialize manifest"),
        )
        .expect("write manifest");

        let result_json = MuseResultFile {
            id: job.id.clone(),
            status: "done".to_string(),
            finished_at: Some("2026-12-18T05:00:00Z".to_string()),
            article_file: Some("01-materi-utama.md".to_string()),
            package_manifest: Some("manifest.json".to_string()),
            assets: manifest.assets.clone(),
            message: Some("Paket SKA siap diimpor.".to_string()),
        };
        fs::write(
            result_dir.join("result.json"),
            serde_json::to_vec_pretty(&result_json).expect("serialize result"),
        )
        .expect("write result.json");

        // Pre-create an existing package folder to verify anti-overwrite suffix.
        let existing_pkg_dir = workspace.join("Kardiologi").join("Sindrom Koroner Akut");
        fs::create_dir_all(&existing_pkg_dir).expect("create existing dir");
        fs::write(existing_pkg_dir.join("01-materi-utama.md"), "# Lama").expect("write old file");

        let imported = import_deep_package_to_workspace(
            &shared,
            &workspace,
            "assets",
            &job.id,
            "muse-cadangan",
            "Muse cadangan",
        )
        .expect("import deep package");

        assert_ne!(imported.package_relative_dir, "Kardiologi/Sindrom Koroner Akut");
        assert!(imported
            .package_relative_dir
            .starts_with("Kardiologi/Sindrom Koroner Akut-"));
        assert!(imported
            .main_article_relative_path
            .ends_with("/01-materi-utama.md"));
        assert_eq!(imported.imported_files.len(), 7);
        assert_eq!(imported.copied_assets.len(), 2);
        assert_eq!(imported.canvas_items.len(), 1);
        assert_eq!(imported.canvas_items[0].canvas_type, "flowchart");
        assert!(imported.warnings.is_empty());

        // Existing folder must be untouched.
        assert_eq!(
            fs::read_to_string(existing_pkg_dir.join("01-materi-utama.md")).expect("read old"),
            "# Lama"
        );

        // Verify asset rewriting in 04-figure.md and non-duplication in 00-summary.md.
        let pkg_abs = PathBuf::from(&imported.package_absolute_dir);
        let summary_md = fs::read_to_string(pkg_abs.join("00-summary.md")).expect("read summary");
        assert!(!summary_md.contains("assets/"), "summary should not get unreferenced images");

        let figure_md = fs::read_to_string(pkg_abs.join("04-figure.md")).expect("read figure");
        assert!(!figure_md.contains("(assets/ecg-stemi.png)"));
        assert!(figure_md.contains("![EKG STEMI](assets/"));
        assert!(figure_md.contains("![Grafik Tambahan](assets/"));

        for asset_rel in &imported.copied_assets {
            assert!(workspace.join(asset_rel).is_file());
        }

        // Duplicate import must fail.
        let dup_err = import_deep_package_to_workspace(
            &shared,
            &workspace,
            "assets",
            &job.id,
            "muse-cadangan",
            "Muse cadangan",
        )
        .expect_err("duplicate import must be rejected");
        assert!(dup_err.contains("sudah pernah diimpor"));

        // Status and STATE.md updated cleanly.
        let jobs_after = list_jobs_in_shared(&shared, now_unix_secs()).expect("list after import");
        assert_eq!(jobs_after[0].status, "imported");
        assert_eq!(
            jobs_after[0].imported_package_dir.as_deref(),
            Some(imported.package_relative_dir.as_str())
        );
        let state_after = fs::read_to_string(shared.join("STATE.md")).expect("read state");
        assert!(state_after.contains(&imported.package_relative_dir));
    }

    #[test]
    fn rejects_manifest_path_traversal_before_writing_anything() {
        let dir = tempdir().expect("tempdir");
        let shared = dir.path().join("shared");
        let workspace = dir.path().join("workspace");
        fs::create_dir_all(&workspace).expect("create workspace");
        fs::write(dir.path().join("outside-secret.txt"), "do-not-read").expect("write secret");

        let job = create_deep_job_in_shared(
            &shared,
            "muse-utama",
            "Muse utama",
            "Uji Traversal Paket",
            "riset",
            "cepat",
            Some("id"),
            "Uji",
            None,
            None,
        )
        .expect("create job");

        let result_dir = PathBuf::from(&job.job_dir).join("result");
        fs::write(result_dir.join("01-materi-utama.md"), "# Materi").expect("write main");

        let bad_manifest = MusePackageManifest {
            id: job.id.clone(),
            title: "Uji Traversal Paket".to_string(),
            topic: None,
            files: vec![
                MusePackageFileEntry {
                    file: "01-materi-utama.md".to_string(),
                    role: "main".to_string(),
                },
                MusePackageFileEntry {
                    file: "../../../../outside-secret.txt".to_string(),
                    role: "leak".to_string(),
                },
            ],
            assets: Vec::new(),
            canvas_files: Vec::new(),
            references_count: None,
            qa: None,
        };
        fs::write(
            result_dir.join("manifest.json"),
            serde_json::to_vec_pretty(&bad_manifest).expect("serialize bad manifest"),
        )
        .expect("write bad manifest");

        let result_json = MuseResultFile {
            id: job.id.clone(),
            status: "done".to_string(),
            finished_at: None,
            article_file: Some("01-materi-utama.md".to_string()),
            package_manifest: Some("manifest.json".to_string()),
            assets: Vec::new(),
            message: None,
        };
        fs::write(
            result_dir.join("result.json"),
            serde_json::to_vec_pretty(&result_json).expect("serialize result"),
        )
        .expect("write result");

        let err = import_deep_package_to_workspace(
            &shared,
            &workspace,
            "assets",
            &job.id,
            "muse-utama",
            "Muse utama",
        )
        .expect_err("traversal in manifest.files must fail");
        assert!(err.contains("traversal") || err.contains("batas"));
        // Verify preflight blocked before creating destination package folder.
        assert!(!workspace.join("Uji").join("Uji Traversal Paket").exists());

        // Also test traversal in manifest.assets.
        let bad_asset_manifest = MusePackageManifest {
            id: job.id.clone(),
            title: "Uji Traversal Paket".to_string(),
            topic: None,
            files: vec![MusePackageFileEntry {
                file: "01-materi-utama.md".to_string(),
                role: "main".to_string(),
            }],
            assets: vec![MuseResultAsset {
                file: "..\\..\\outside-secret.txt".to_string(),
                alt: None,
            }],
            canvas_files: Vec::new(),
            references_count: None,
            qa: None,
        };
        fs::write(
            result_dir.join("manifest.json"),
            serde_json::to_vec_pretty(&bad_asset_manifest).expect("serialize bad asset manifest"),
        )
        .expect("write bad asset manifest");

        let asset_err = import_deep_package_to_workspace(
            &shared,
            &workspace,
            "assets",
            &job.id,
            "muse-utama",
            "Muse utama",
        )
        .expect_err("traversal in manifest.assets must fail");
        assert!(asset_err.contains("traversal") || asset_err.contains("batas"));
    }

    #[test]
    fn validates_connector_probe_plans_for_public_private_and_custom_presets() {
        // Public presets work without API key and emit no auth header.
        for (preset, base_url) in [
            ("pubmed", "https://eutils.ncbi.nlm.nih.gov/entrez/eutils"),
            ("europe-pmc", "https://www.ebi.ac.uk/europepmc/webservices/rest"),
            ("openalex", "https://api.openalex.org"),
            ("crossref", "https://api.crossref.org"),
            ("semantic-scholar", "https://api.semanticscholar.org/graph/v1"),
            ("unpaywall", "https://api.unpaywall.org/v2"),
            ("openverse", "https://api.openverse.org/v1"),
        ] {
            let plan = build_connector_probe_plan(
                &MuseConnectorTestRequest {
                    preset: preset.to_string(),
                    base_url: base_url.to_string(),
                    key_ref: None,
                    auth_mode: None,
                    test_path: None,
                },
                None,
            )
            .unwrap_or_else(|e| panic!("public preset {preset} failed: {e}"));
            assert!(!plan.requires_key);
            assert_eq!(plan.method, "GET");
            assert!(plan.url.starts_with(base_url));
            assert!(
                !plan
                    .headers
                    .iter()
                    .any(|(k, _)| k.eq_ignore_ascii_case("authorization") || k.eq_ignore_ascii_case("x-api-key")),
                "public preset {preset} should not send auth header without key"
            );
        }

        // Private presets fail without API key and send the proper header with key.
        for (preset, base_url, expected_header) in [
            ("exa", "https://api.exa.ai", "x-api-key"),
            ("scopus", "https://api.elsevier.com/content/search/scopus", "X-ELS-APIKey"),
            ("embase", "https://api.elsevier.com/content/search/embase", "X-ELS-APIKey"),
            ("sciencedirect", "https://api.elsevier.com/content/search/sciencedirect", "X-ELS-APIKey"),
            ("web-of-science", "https://api.clarivate.com/apis/wos-starter/v1", "X-ApiKey"),
            ("ocr-space", "https://api.ocr.space/parse", "apikey"),
            ("mistral-ocr", "https://api.mistral.ai/v1", "Authorization"),
            ("zotero", "https://api.zotero.org", "Zotero-API-Key"),
        ] {
            let missing_err = build_connector_probe_plan(
                &MuseConnectorTestRequest {
                    preset: preset.to_string(),
                    base_url: base_url.to_string(),
                    key_ref: None,
                    auth_mode: None,
                    test_path: None,
                },
                None,
            )
            .expect_err("private preset must require key");
            assert!(missing_err.contains("API key belum disimpan"));

            let with_key = build_connector_probe_plan(
                &MuseConnectorTestRequest {
                    preset: preset.to_string(),
                    base_url: base_url.to_string(),
                    key_ref: None,
                    auth_mode: None,
                    test_path: None,
                },
                Some("demo-test-token-1234"),
            )
            .unwrap_or_else(|e| panic!("private preset {preset} with key failed: {e}"));
            assert!(with_key.requires_key);
            assert!(
                with_key
                    .headers
                    .iter()
                    .any(|(k, v)| k == expected_header && v.contains("demo-test-token-1234")),
                "preset {preset} missing header {expected_header}"
            );
        }

        // Reject unsafe schemes and custom URL overrides.
        assert!(build_connector_probe_plan(
            &MuseConnectorTestRequest {
                preset: "custom".to_string(),
                base_url: "file:///etc/passwd".to_string(),
                key_ref: None,
                auth_mode: None,
                test_path: None,
            },
            None,
        )
        .is_err());

        assert!(build_connector_probe_plan(
            &MuseConnectorTestRequest {
                preset: "custom".to_string(),
                base_url: "https://api.example.org".to_string(),
                key_ref: None,
                auth_mode: Some("none".to_string()),
                test_path: Some("https://evil.example.org/steal".to_string()),
            },
            None,
        )
        .is_err());
    }

    #[tokio::test]
    async fn executes_public_and_keyed_connector_probes_on_mock_server_without_secret_leak() {
        let app = Router::new()
            .route(
                "/works",
                get(|headers: AxumHeaderMap| async move {
                    if headers.contains_key("authorization") {
                        return (StatusCode::BAD_REQUEST, "unexpected auth");
                    }
                    (StatusCode::OK, "{\"results\":[]}")
                }),
            )
            .route(
                "/search",
                post(|headers: AxumHeaderMap| async move {
                    match headers.get("x-api-key").and_then(|v| v.to_str().ok()) {
                        Some("valid-secret-key-999") => (StatusCode::OK, "{\"results\":[]}"),
                        Some(other) => (
                            StatusCode::UNAUTHORIZED,
                            Box::leak(format!("Invalid key: {other}").into_boxed_str()) as &'static str,
                        ),
                        None => (StatusCode::UNAUTHORIZED, "missing key"),
                    }
                }),
            );

        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("local addr");
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let base = format!("http://{addr}");

        // 1. Public preset (openalex) without key succeeds with no Authorization header.
        let public_plan = build_connector_probe_plan(
            &MuseConnectorTestRequest {
                preset: "openalex".to_string(),
                base_url: base.clone(),
                key_ref: None,
                auth_mode: None,
                test_path: None,
            },
            None,
        )
        .expect("public plan");
        let public_res = execute_connector_probe(&public_plan, None)
            .await
            .expect("public probe");
        assert!(public_res.ok);
        assert_eq!(public_res.status, 200);

        // 2. Keyed preset (exa) with valid key succeeds.
        let valid_plan = build_connector_probe_plan(
            &MuseConnectorTestRequest {
                preset: "exa".to_string(),
                base_url: base.clone(),
                key_ref: None,
                auth_mode: None,
                test_path: None,
            },
            Some("valid-secret-key-999"),
        )
        .expect("exa valid plan");
        let valid_res = execute_connector_probe(&valid_plan, Some("valid-secret-key-999"))
            .await
            .expect("exa valid probe");
        assert!(valid_res.ok);
        assert_eq!(valid_res.status, 200);
        assert!(!valid_res.message.contains("valid-secret-key-999"));

        // 3. Keyed preset with bad key that server echoes back MUST redact the secret!
        let leaked_secret = "super-sensitive-api-key-12345";
        let bad_plan = build_connector_probe_plan(
            &MuseConnectorTestRequest {
                preset: "exa".to_string(),
                base_url: base,
                key_ref: None,
                auth_mode: None,
                test_path: None,
            },
            Some(leaked_secret),
        )
        .expect("exa bad plan");
        let bad_res = execute_connector_probe(&bad_plan, Some(leaked_secret))
            .await
            .expect("exa bad probe");
        assert!(!bad_res.ok);
        assert_eq!(bad_res.status, 401);
        assert!(
            !bad_res.message.contains(leaked_secret),
            "secret must never leak in test message: {}",
            bad_res.message
        );
        assert!(bad_res.message.contains("[REDACTED]"));

        server.abort();
    }
}
