use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, State};
use walkdir::WalkDir;

use super::fs::FileEntry;

const DEFAULT_MAX_RESULTS: usize = 2000;
const HIT_BATCH_SIZE: usize = 40;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResult {
	pub entries: Vec<FileEntry>,
	pub truncated: bool,
	pub cancelled: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHitsBatch {
	pub job_id: String,
	pub entries: Vec<FileEntry>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SearchTypeFilter {
	All,
	Folders,
	Files,
	Images,
	Documents,
	Archives,
	Code,
}

impl Default for SearchTypeFilter {
	fn default() -> Self {
		Self::All
	}
}

pub struct SearchState {
	jobs: Mutex<HashMap<String, Arc<AtomicBool>>>,
}

impl Default for SearchState {
	fn default() -> Self {
		Self {
			jobs: Mutex::new(HashMap::new()),
		}
	}
}

impl SearchState {
	fn register(&self, job_id: &str) -> Arc<AtomicBool> {
		let flag = Arc::new(AtomicBool::new(false));
		if let Ok(mut jobs) = self.jobs.lock() {
			jobs.insert(job_id.to_string(), flag.clone());
		}
		flag
	}

	fn unregister(&self, job_id: &str) {
		if let Ok(mut jobs) = self.jobs.lock() {
			jobs.remove(job_id);
		}
	}
}

fn job_id_or_new(job_id: Option<String>) -> String {
	job_id.filter(|s| !s.is_empty()).unwrap_or_else(|| {
		use std::time::{SystemTime, UNIX_EPOCH};
		let nanos = SystemTime::now()
			.duration_since(UNIX_EPOCH)
			.map(|d| d.as_nanos())
			.unwrap_or(0);
		format!("search-{nanos:x}")
	})
}

/// Case-insensitive name match: substring when no wildcards, else `*` / `?` glob.
fn name_matches(name_lower: &str, query_lower: &str) -> bool {
	if query_lower.is_empty() {
		return false;
	}
	if query_lower.contains('*') || query_lower.contains('?') {
		glob_match(name_lower, query_lower)
	} else {
		name_lower.contains(query_lower)
	}
}

fn glob_match(text: &str, pattern: &str) -> bool {
	fn rec(t: &[u8], p: &[u8]) -> bool {
		let mut ti = 0;
		let mut pi = 0;
		let mut star_p: Option<usize> = None;
		let mut star_t: usize = 0;

		while ti < t.len() {
			if pi < p.len() && (p[pi] == b'?' || p[pi] == t[ti]) {
				ti += 1;
				pi += 1;
			} else if pi < p.len() && p[pi] == b'*' {
				star_p = Some(pi);
				star_t = ti;
				pi += 1;
			} else if let Some(sp) = star_p {
				pi = sp + 1;
				star_t += 1;
				ti = star_t;
			} else {
				return false;
			}
		}

		while pi < p.len() && p[pi] == b'*' {
			pi += 1;
		}
		pi == p.len()
	}

	rec(text.as_bytes(), pattern.as_bytes())
}

fn ext_in(ext: &str, list: &[&str]) -> bool {
	list.iter().any(|e| *e == ext)
}

fn matches_type_filter(is_dir: bool, extension: &str, filter: SearchTypeFilter) -> bool {
	let ext = extension.to_lowercase();
	match filter {
		SearchTypeFilter::All => true,
		SearchTypeFilter::Folders => is_dir,
		SearchTypeFilter::Files => !is_dir,
		SearchTypeFilter::Images => {
			!is_dir
				&& ext_in(
					&ext,
					&["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico"],
				)
		}
		SearchTypeFilter::Documents => {
			!is_dir
				&& ext_in(
					&ext,
					&[
						"txt", "md", "log", "csv", "ini", "env", "gitignore", "pdf", "doc",
						"docx", "rtf", "odt", "xls", "xlsx", "ppt", "pptx",
					],
				)
		}
		SearchTypeFilter::Archives => {
			!is_dir && ext_in(&ext, &["zip", "7z", "rar", "tar", "gz", "bz2"])
		}
		SearchTypeFilter::Code => {
			!is_dir
				&& ext_in(
					&ext,
					&[
						"ts", "tsx", "js", "jsx", "rs", "py", "go", "java", "c", "cpp", "h",
						"cs", "json", "toml", "yaml", "yml", "xml", "html", "css", "scss",
					],
				)
		}
	}
}

fn flush_batch(
	app: &AppHandle,
	job_id: &str,
	batch: &mut Vec<FileEntry>,
	all: &mut Vec<FileEntry>,
) {
	if batch.is_empty() {
		return;
	}
	all.extend(batch.iter().cloned());
	let payload = SearchHitsBatch {
		job_id: job_id.to_string(),
		entries: std::mem::take(batch),
	};
	let _ = app.emit("search-hits", payload);
}

fn search_by_name_sync(
	app: AppHandle,
	job_id: String,
	root: String,
	query: String,
	limit: usize,
	type_filter: SearchTypeFilter,
	cancelled: Arc<AtomicBool>,
) -> Result<SearchResult, String> {
	let q = query.to_lowercase();
	if q.is_empty() {
		return Ok(SearchResult {
			entries: vec![],
			truncated: false,
			cancelled: false,
		});
	}

	let root_path = PathBuf::from(&root);
	if !root_path.is_dir() {
		return Err("Search root is not a directory".into());
	}

	let mut entries = Vec::new();
	let mut batch = Vec::with_capacity(HIT_BATCH_SIZE);
	let mut truncated = false;
	let mut was_cancelled = false;

	for entry in WalkDir::new(&root_path)
		.follow_links(false)
		.into_iter()
		.filter_map(|e| e.ok())
	{
		if cancelled.load(Ordering::SeqCst) {
			was_cancelled = true;
			break;
		}
		if entries.len() + batch.len() >= limit {
			truncated = true;
			break;
		}

		let path = entry.path();
		if path == root_path {
			continue;
		}

		let name_owned = entry.file_name().to_string_lossy().into_owned();
		let name_lower = name_owned.to_lowercase();
		if !name_matches(&name_lower, &q) {
			continue;
		}

		let meta = match entry.metadata() {
			Ok(m) => m,
			Err(_) => continue,
		};
		let is_dir = meta.is_dir();
		let extension = path
			.extension()
			.map(|e| e.to_string_lossy().into_owned())
			.unwrap_or_default();

		if !matches_type_filter(is_dir, &extension, type_filter) {
			continue;
		}

		batch.push(FileEntry {
			name: name_owned,
			path: path.to_string_lossy().into_owned(),
			is_dir,
			size: if is_dir { 0 } else { meta.len() },
			extension,
			modified: None,
			readonly: meta.permissions().readonly(),
			hidden: false,
			free_space: None,
		});

		if batch.len() >= HIT_BATCH_SIZE {
			flush_batch(&app, &job_id, &mut batch, &mut entries);
		}
	}

	flush_batch(&app, &job_id, &mut batch, &mut entries);

	Ok(SearchResult {
		entries,
		truncated,
		cancelled: was_cancelled,
	})
}

#[tauri::command]
pub async fn search_by_name(
	app: AppHandle,
	root: String,
	query: String,
	max_results: Option<usize>,
	job_id: Option<String>,
	type_filter: Option<SearchTypeFilter>,
	state: State<'_, SearchState>,
) -> Result<SearchResult, String> {
	let limit = max_results.unwrap_or(DEFAULT_MAX_RESULTS);
	let job_id = job_id_or_new(job_id);
	let filter = type_filter.unwrap_or_default();
	let cancelled = state.register(&job_id);
	let job_id_for_sync = job_id.clone();

	let result = tauri::async_runtime::spawn_blocking(move || {
		search_by_name_sync(
			app,
			job_id_for_sync,
			root,
			query,
			limit,
			filter,
			cancelled,
		)
	})
	.await
	.map_err(|e| e.to_string())?;

	state.unregister(&job_id);
	result
}

#[tauri::command]
pub async fn cancel_search(
	job_id: String,
	state: State<'_, SearchState>,
) -> Result<(), String> {
	if let Ok(jobs) = state.jobs.lock() {
		if let Some(flag) = jobs.get(&job_id) {
			flag.store(true, Ordering::SeqCst);
		}
	}
	Ok(())
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn substring_without_wildcards() {
		assert!(name_matches("report.pdf", "report"));
		assert!(name_matches("my-report.pdf", "report"));
		assert!(!name_matches("readme.md", "report"));
	}

	#[test]
	fn glob_star_and_question() {
		assert!(name_matches("photo.png", "*.png"));
		assert!(name_matches("report-2024.txt", "report*"));
		assert!(name_matches("a.txt", "?.txt"));
		assert!(!name_matches("ab.txt", "?.txt"));
		assert!(!name_matches("photo.jpg", "*.png"));
	}

	#[test]
	fn type_filter_images() {
		assert!(matches_type_filter(false, "PNG", SearchTypeFilter::Images));
		assert!(!matches_type_filter(true, "png", SearchTypeFilter::Images));
		assert!(!matches_type_filter(false, "rs", SearchTypeFilter::Images));
	}
}
