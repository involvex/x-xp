use chrono::{DateTime, Local};
use fs_extra::dir::{
	copy_with_progress as copy_dir_with_progress, CopyOptions as DirCopyOptions,
	TransitProcessResult,
};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Instant, SystemTime};
use tauri::{AppHandle, Emitter, State};
use walkdir::WalkDir;

use super::transfer::{emit_progress, TransferProgress, TransferState};

/// Per-source copy/move collision choice. Missing entries default to KeepBoth
/// (auto-rename with `name (1)`), matching prior behavior for undo/redo.
#[derive(Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ConflictAction {
	Replace,
	Skip,
	KeepBoth,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
	pub name: String,
	pub path: String,
	pub is_dir: bool,
	pub size: u64,
	pub extension: String,
	pub modified: Option<i64>,
	pub readonly: bool,
	pub hidden: bool,
	/// Free bytes when this entry is a volume root; omitted for normal files.
	#[serde(skip_serializing_if = "Option::is_none")]
	pub free_space: Option<u64>,
}

fn system_time_to_millis(time: SystemTime) -> Option<i64> {
	time.duration_since(SystemTime::UNIX_EPOCH)
		.ok()
		.map(|d| d.as_millis() as i64)
}

fn is_hidden(name: &str, metadata: &fs::Metadata) -> bool {
	if name.starts_with('.') {
		return true;
	}
	#[cfg(windows)]
	{
		use std::os::windows::fs::MetadataExt;
		const FILE_ATTRIBUTE_HIDDEN: u32 = 0x2;
		return metadata.file_attributes() & FILE_ATTRIBUTE_HIDDEN != 0;
	}
	#[cfg(not(windows))]
	{
		let _ = metadata;
		false
	}
}

fn entry_from_path(path: &Path) -> Result<FileEntry, String> {
	let metadata = fs::metadata(path).map_err(|e| e.to_string())?;
	let name = path
		.file_name()
		.map(|n| n.to_string_lossy().into_owned())
		.unwrap_or_else(|| path.to_string_lossy().into_owned());
	let extension = path
		.extension()
		.map(|e| e.to_string_lossy().into_owned())
		.unwrap_or_default();
	let modified = metadata.modified().ok().and_then(system_time_to_millis);
	let readonly = metadata.permissions().readonly();
	let hidden = is_hidden(&name, &metadata);
	Ok(FileEntry {
		name,
		path: path.to_string_lossy().into_owned(),
		is_dir: metadata.is_dir(),
		size: if metadata.is_dir() {
			0
		} else {
			metadata.len()
		},
		extension,
		modified,
		readonly,
		hidden,
		free_space: None,
	})
}

fn read_dir_sync(path: String) -> Result<Vec<FileEntry>, String> {
	let target_path = if path.is_empty() {
		dirs::home_dir().ok_or_else(|| "Home directory not found".to_string())?
	} else {
		PathBuf::from(&path)
	};

	if !target_path.exists() {
		return Err(format!("Path does not exist: {}", target_path.display()));
	}
	if !target_path.is_dir() {
		return Err(format!("Not a directory: {}", target_path.display()));
	}

	let entries = fs::read_dir(&target_path).map_err(|e| e.to_string())?;
	let mut files = Vec::new();

	for entry in entries.flatten() {
		if let Ok(file) = entry_from_path(&entry.path()) {
			files.push(file);
		}
	}

	files.sort_by(|a, b| {
		b.is_dir
			.cmp(&a.is_dir)
			.then(a.name.to_lowercase().cmp(&b.name.to_lowercase()))
	});

	Ok(files)
}

#[tauri::command]
pub async fn read_dir(path: String) -> Result<Vec<FileEntry>, String> {
	tauri::async_runtime::spawn_blocking(move || read_dir_sync(path))
		.await
		.map_err(|e| e.to_string())?
}

#[cfg(windows)]
fn wide_null(s: &str) -> Vec<u16> {
	s.encode_utf16().chain(std::iter::once(0)).collect()
}

#[cfg(windows)]
fn from_wide_buf(buf: &[u16]) -> String {
	let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
	String::from_utf16_lossy(&buf[..len])
}

#[tauri::command]
pub async fn get_drives() -> Result<Vec<FileEntry>, String> {
	tauri::async_runtime::spawn_blocking(|| {
		#[cfg(windows)]
		{
			use windows::core::PCWSTR;
			use windows::Win32::Storage::FileSystem::{
				GetDiskFreeSpaceExW, GetLogicalDrives, GetVolumeInformationW,
			};
			use windows::Win32::System::Diagnostics::Debug::{
				SetErrorMode, SEM_FAILCRITICALERRORS,
			};

			// Avoid "no disk in drive" modal dialogs for empty removable slots.
			let prev = unsafe { SetErrorMode(SEM_FAILCRITICALERRORS) };
			let mask = unsafe { GetLogicalDrives() };
			let mut drives = Vec::new();
			for i in 0..26u32 {
				if mask & (1 << i) == 0 {
					continue;
				}
				let letter = (b'A' + i as u8) as char;
				let root = format!("{letter}:\\");
				let root_wide = wide_null(&root);
				let root_pcw = PCWSTR(root_wide.as_ptr());

				let mut label_buf = [0u16; 261];
				let label = unsafe {
					GetVolumeInformationW(
						root_pcw,
						Some(&mut label_buf),
						None,
						None,
						None,
						None,
					)
				}
				.ok()
				.map(|_| from_wide_buf(&label_buf))
				.unwrap_or_default();

				let mut free_bytes = 0u64;
				let mut total_bytes = 0u64;
				let space_ok = unsafe {
					GetDiskFreeSpaceExW(
						root_pcw,
						Some(&mut free_bytes),
						Some(&mut total_bytes),
						None,
					)
				}
				.is_ok();

				let letter_label = format!("{letter}:");
				let display = if label.is_empty() {
					format!("Local Disk ({letter_label})")
				} else {
					format!("{label} ({letter_label})")
				};

				drives.push(FileEntry {
					name: display,
					path: root,
					is_dir: true,
					size: if space_ok { total_bytes } else { 0 },
					extension: String::new(),
					modified: None,
					readonly: false,
					hidden: false,
					free_space: if space_ok { Some(free_bytes) } else { None },
				});
			}
			unsafe {
				let _ = SetErrorMode(prev);
			}
			return Ok(drives);
		}
		#[cfg(not(windows))]
		{
			Ok(vec![FileEntry {
				name: "/".into(),
				path: "/".into(),
				is_dir: true,
				size: 0,
				extension: String::new(),
				modified: None,
				readonly: false,
				hidden: false,
				free_space: None,
			}])
		}
	})
	.await
	.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn create_dir(path: String) -> Result<FileEntry, String> {
	fs::create_dir_all(&path).map_err(|e| e.to_string())?;
	entry_from_path(Path::new(&path))
}

#[tauri::command]
pub async fn create_file(path: String) -> Result<FileEntry, String> {
	if let Some(parent) = Path::new(&path).parent() {
		fs::create_dir_all(parent).map_err(|e| e.to_string())?;
	}
	fs::File::create(&path).map_err(|e| e.to_string())?;
	entry_from_path(Path::new(&path))
}

#[tauri::command]
pub async fn rename_entry(from: String, to: String) -> Result<FileEntry, String> {
	fs::rename(&from, &to).map_err(|e| e.to_string())?;
	entry_from_path(Path::new(&to))
}

#[tauri::command]
pub async fn delete_entries(paths: Vec<String>) -> Result<(), String> {
	let path_bufs: Vec<PathBuf> = paths.into_iter().map(PathBuf::from).collect();
	trash::delete_all(&path_bufs).map_err(|e| e.to_string())
}

/// Remove the read-only flag so Windows lets us delete the entry.
fn clear_readonly(path: &Path) {
	if let Ok(meta) = fs::metadata(path) {
		let mut perms = meta.permissions();
		if perms.readonly() {
			#[allow(clippy::permissions_set_readonly_false)]
			perms.set_readonly(false);
			let _ = fs::set_permissions(path, perms);
		}
	}
}

fn remove_path_recursive(path: &Path) -> Result<(), String> {
	if !path.exists() {
		return Ok(());
	}
	let meta = fs::symlink_metadata(path).map_err(|e| e.to_string())?;
	if meta.is_dir() {
		clear_readonly(path);
		// Make sure nested read-only files can be removed too.
		for entry in WalkDir::new(path)
			.into_iter()
			.filter_map(|e| e.ok())
		{
			clear_readonly(entry.path());
		}
		fs::remove_dir_all(path).map_err(|e| e.to_string())
	} else {
		clear_readonly(path);
		fs::remove_file(path).map_err(|e| e.to_string())
	}
}

/// Delete paths permanently, bypassing the Recycle Bin.
#[tauri::command]
pub async fn delete_entries_permanent(paths: Vec<String>) -> Result<(), String> {
	tauri::async_runtime::spawn_blocking(move || {
		for p in paths {
			remove_path_recursive(Path::new(&p))?;
		}
		Ok(())
	})
	.await
	.map_err(|e| e.to_string())?
}

fn paths_same(a: &Path, b: &Path) -> bool {
	let na = a.to_string_lossy().trim_end_matches(['\\', '/']).to_lowercase();
	let nb = b.to_string_lossy().trim_end_matches(['\\', '/']).to_lowercase();
	na == nb
}

/// True when paths are the same string or resolve to the same filesystem entry
/// (junctions / symlinks / alternate spellings).
fn paths_same_identity(a: &Path, b: &Path) -> bool {
	if paths_same(a, b) {
		return true;
	}
	match (fs::canonicalize(a), fs::canonicalize(b)) {
		(Ok(ca), Ok(cb)) => paths_same(&ca, &cb),
		_ => false,
	}
}

const UNIQUE_DEST_MAX_ATTEMPTS: u32 = 10_000;

/// Pick a free destination name. When `source` is set (move), a collision that
/// *is* the source itself is a same-folder no-op — return that path unchanged.
fn unique_dest(dest_dir: &Path, name: &str, source: Option<&Path>) -> Result<PathBuf, String> {
	let mut candidate = dest_dir.join(name);
	if !candidate.exists() {
		return Ok(candidate);
	}
	if let Some(src) = source {
		if paths_same_identity(src, &candidate) {
			return Ok(candidate);
		}
	}
	let stem = Path::new(name)
		.file_stem()
		.map(|s| s.to_string_lossy().into_owned())
		.unwrap_or_else(|| name.to_string());
	let ext = Path::new(name)
		.extension()
		.map(|e| format!(".{}", e.to_string_lossy()))
		.unwrap_or_default();
	for i in 1..=UNIQUE_DEST_MAX_ATTEMPTS {
		candidate = dest_dir.join(format!("{stem} ({i}){ext}"));
		if !candidate.exists() {
			return Ok(candidate);
		}
	}
	Err(format!(
		"Could not find a free name for {name} after {UNIQUE_DEST_MAX_ATTEMPTS} attempts"
	))
}

/// Resolve the destination path for one transfer according to the conflict action.
/// Returns `None` when the source should be skipped.
/// For Replace, an existing destination is renamed aside into `backup` until the
/// transfer succeeds; callers must call `finish_replace_backup`.
fn resolve_transfer_target(
	dest: &Path,
	name: &str,
	src_path: &Path,
	action: ConflictAction,
	is_move: bool,
) -> Result<Option<(PathBuf, Option<PathBuf>)>, String> {
	let candidate = dest.join(name);
	let same_as_source = paths_same_identity(src_path, &candidate);
	let source = if is_move { Some(src_path) } else { None };
	match action {
		ConflictAction::Skip => Ok(None),
		ConflictAction::KeepBoth => Ok(Some((unique_dest(dest, name, source)?, None))),
		ConflictAction::Replace => {
			// Never destroy the source itself (copy into same path, or same-folder move).
			if same_as_source {
				return Ok(Some((candidate, None)));
			}
			if candidate.exists() {
				let backup_name = format!(".~x-xp-replace-{}-{}", uuid_lite(), name);
				let backup = unique_dest(dest, &backup_name, None)?;
				fs::rename(&candidate, &backup).map_err(|e| {
					format!("Could not stage replace for {}: {e}", candidate.display())
				})?;
				return Ok(Some((candidate, Some(backup))));
			}
			Ok(Some((candidate, None)))
		}
	}
}

fn finish_replace_backup(
	backup: Option<PathBuf>,
	success: bool,
	target: &Path,
) -> Result<(), String> {
	let Some(backup) = backup else {
		return Ok(());
	};
	if success {
		remove_path_recursive(&backup)
	} else {
		if target.exists() && !paths_same_identity(target, &backup) {
			let _ = remove_path_recursive(target);
		}
		fs::rename(&backup, target).map_err(|e| {
			format!(
				"Transfer failed and could not restore {}: {e}",
				target.display()
			)
		})
	}
}

fn conflict_action_for(
	conflicts: &Option<HashMap<String, ConflictAction>>,
	src: &str,
) -> ConflictAction {
	conflicts
		.as_ref()
		.and_then(|m| m.get(src).copied())
		.unwrap_or(ConflictAction::KeepBoth)
}

fn transfer_job_id(job_id: Option<String>) -> String {
	job_id
		.filter(|s| !s.is_empty())
		.unwrap_or_else(|| format!("job-{}", uuid_lite()))
}

fn uuid_lite() -> String {
	use std::time::{SystemTime, UNIX_EPOCH};
	static SEQ: AtomicU64 = AtomicU64::new(0);
	let nanos = SystemTime::now()
		.duration_since(UNIX_EPOCH)
		.map(|d| d.as_nanos())
		.unwrap_or(0);
	let seq = SEQ.fetch_add(1, Ordering::Relaxed);
	format!("{nanos:x}-{seq:x}")
}

fn check_cancelled(flag: &AtomicBool) -> Result<(), String> {
	if flag.load(Ordering::SeqCst) {
		Err("Transfer cancelled".into())
	} else {
		Ok(())
	}
}

fn should_emit(last: &Mutex<Option<Instant>>) -> bool {
	let Ok(mut guard) = last.lock() else {
		return true;
	};
	let now = Instant::now();
	match *guard {
		Some(prev) if now.duration_since(prev) < std::time::Duration::from_millis(50) => false,
		_ => {
			*guard = Some(now);
			true
		}
	}
}

fn copy_file_cancellable(
	app: &AppHandle,
	job_id: &str,
	mode: &str,
	src_path: &Path,
	target: &Path,
	name: &str,
	index: u64,
	total: u64,
	cancelled: &AtomicBool,
) -> Result<(), String> {
	let meta = fs::metadata(src_path).map_err(|e| e.to_string())?;
	let total_bytes = meta.len();
	let mut reader = fs::File::open(src_path).map_err(|e| e.to_string())?;
	let mut writer = fs::File::create(target).map_err(|e| e.to_string())?;
	let mut buf = vec![0u8; 64 * 1024];
	let mut done: u64 = 0;
	let last = Mutex::new(None::<Instant>);
	loop {
		check_cancelled(cancelled)?;
		let n = reader.read(&mut buf).map_err(|e| e.to_string())?;
		if n == 0 {
			break;
		}
		writer.write_all(&buf[..n]).map_err(|e| e.to_string())?;
		done += n as u64;
		if should_emit(&last) {
			let _ = app.emit(
				"transfer-progress",
				TransferProgress {
					job_id: job_id.to_string(),
					mode: mode.to_string(),
					index,
					total,
					name: name.to_string(),
					bytes_done: done,
					bytes_total: total_bytes,
					phase: "running".into(),
					message: None,
				},
			);
		}
	}
	writer.flush().map_err(|e| e.to_string())?;
	let _ = fs::set_permissions(target, meta.permissions());
	Ok(())
}

fn copy_path_with_progress(
	app: &AppHandle,
	state: &TransferState,
	job_id: &str,
	mode: &str,
	src_path: &Path,
	target: &Path,
	name: &str,
	index: u64,
	total: u64,
	cancelled: &Arc<AtomicBool>,
) -> Result<(), String> {
	check_cancelled(cancelled)?;
	emit_progress(
		app,
		state,
		TransferProgress {
			job_id: job_id.to_string(),
			mode: mode.to_string(),
			index,
			total,
			name: name.to_string(),
			bytes_done: 0,
			bytes_total: 0,
			phase: "running".into(),
			message: None,
		},
	);

	if src_path.is_dir() {
		let mut opts = DirCopyOptions::new();
		opts.copy_inside = true;
		opts.buffer_size = 64 * 1024;
		let app2 = app.clone();
		let job = job_id.to_string();
		let mode_s = mode.to_string();
		let fallback_name = name.to_string();
		let flag = cancelled.clone();
		let last = Mutex::new(None::<Instant>);

		let copy_result = copy_dir_with_progress(src_path, target, &opts, |proc| {
			if flag.load(Ordering::SeqCst) {
				return TransitProcessResult::Abort;
			}
			if should_emit(&last) {
				let file_name = if proc.file_name.is_empty() {
					fallback_name.clone()
				} else {
					proc.file_name.clone()
				};
				let _ = app2.emit(
					"transfer-progress",
					TransferProgress {
						job_id: job.clone(),
						mode: mode_s.clone(),
						index,
						total,
						name: file_name,
						bytes_done: proc.copied_bytes,
						bytes_total: proc.total_bytes,
						phase: "running".into(),
						message: None,
					},
				);
			}
			TransitProcessResult::ContinueOrAbort
		});

		if flag.load(Ordering::SeqCst) {
			let _ = fs::remove_dir_all(target);
			return Err("Transfer cancelled".into());
		}
		copy_result.map_err(|e| e.to_string())?;
	} else if let Err(e) = copy_file_cancellable(
		app, job_id, mode, src_path, target, name, index, total, cancelled,
	) {
		let _ = fs::remove_file(target);
		return Err(e);
	}
	check_cancelled(cancelled)
}

fn copy_entries_sync(
	app: &AppHandle,
	state: &TransferState,
	sources: Vec<String>,
	dest_dir: String,
	job_id: String,
	cancelled: Arc<AtomicBool>,
	conflicts: Option<HashMap<String, ConflictAction>>,
) -> Result<Vec<FileEntry>, String> {
	let dest = PathBuf::from(&dest_dir);
	if !dest.is_dir() {
		return Err("Destination is not a directory".into());
	}
	let total = sources.len() as u64;
	let mode = "copy";

	let result: Result<Vec<FileEntry>, String> = (|| {
		let mut results = Vec::new();
		for (i, src) in sources.into_iter().enumerate() {
			check_cancelled(&cancelled)?;
			let src_path = PathBuf::from(&src);
			let name = src_path
				.file_name()
				.ok_or_else(|| format!("Invalid source: {src}"))?
				.to_string_lossy()
				.into_owned();
			let action = conflict_action_for(&conflicts, &src);
			let Some((target, backup)) =
				resolve_transfer_target(&dest, &name, &src_path, action, false)?
			else {
				continue;
			};
			let index = (i as u64) + 1;
			// Same-path copy (e.g. Replace onto self) — do not truncate the source.
			if paths_same_identity(&src_path, &target) {
				finish_replace_backup(backup, true, &target)?;
				continue;
			}
			let copied = copy_path_with_progress(
				app, state, &job_id, mode, &src_path, &target, &name, index, total, &cancelled,
			);
			if let Err(e) = copied {
				let _ = finish_replace_backup(backup, false, &target);
				return Err(e);
			}
			finish_replace_backup(backup, true, &target)?;
			results.push(entry_from_path(&target)?);
		}
		emit_progress(
			app,
			state,
			TransferProgress {
				job_id: job_id.clone(),
				mode: mode.into(),
				index: total,
				total,
				name: String::new(),
				bytes_done: 1,
				bytes_total: 1,
				phase: "done".into(),
				message: None,
			},
		);
		Ok(results)
	})();

	if let Err(ref e) = result {
		let phase = if e.contains("cancelled") {
			"cancelled"
		} else {
			"error"
		};
		emit_progress(
			app,
			state,
			TransferProgress {
				job_id: job_id.clone(),
				mode: mode.into(),
				index: 0,
				total,
				name: String::new(),
				bytes_done: 0,
				bytes_total: 0,
				phase: phase.into(),
				message: Some(e.clone()),
			},
		);
	}
	state.unregister(&job_id);
	result
}

#[tauri::command]
pub async fn copy_entries(
	app: AppHandle,
	sources: Vec<String>,
	dest_dir: String,
	job_id: Option<String>,
	conflicts: Option<HashMap<String, ConflictAction>>,
	state: State<'_, TransferState>,
) -> Result<Vec<FileEntry>, String> {
	let job_id = transfer_job_id(job_id);
	let cancelled = state.register(&job_id);
	let transfer = state.inner().clone();
	tauri::async_runtime::spawn_blocking(move || {
		copy_entries_sync(
			&app, &transfer, sources, dest_dir, job_id, cancelled, conflicts,
		)
	})
	.await
	.map_err(|e| e.to_string())?
}

fn move_entries_sync(
	app: &AppHandle,
	state: &TransferState,
	sources: Vec<String>,
	dest_dir: String,
	job_id: String,
	cancelled: Arc<AtomicBool>,
	conflicts: Option<HashMap<String, ConflictAction>>,
) -> Result<Vec<FileEntry>, String> {
	let dest = PathBuf::from(&dest_dir);
	if !dest.is_dir() {
		return Err("Destination is not a directory".into());
	}
	let total = sources.len() as u64;
	let mode = "move";

	let result: Result<Vec<FileEntry>, String> = (|| {
		let mut results = Vec::new();
		for (i, src) in sources.into_iter().enumerate() {
			check_cancelled(&cancelled)?;
			let src_path = PathBuf::from(&src);
			let name = src_path
				.file_name()
				.ok_or_else(|| format!("Invalid source: {src}"))?
				.to_string_lossy()
				.into_owned();
			let action = conflict_action_for(&conflicts, &src);
			let Some((target, backup)) =
				resolve_transfer_target(&dest, &name, &src_path, action, true)?
			else {
				continue;
			};
			let index = (i as u64) + 1;

			emit_progress(
				app,
				state,
				TransferProgress {
					job_id: job_id.clone(),
					mode: mode.into(),
					index,
					total,
					name: name.clone(),
					bytes_done: 0,
					bytes_total: 0,
					phase: "running".into(),
					message: None,
				},
			);

			// Same-folder move: uniquify returned the source path — nothing to do.
			if paths_same_identity(&src_path, &target) {
				finish_replace_backup(backup, true, &target)?;
				results.push(entry_from_path(&src_path)?);
				continue;
			}

			let moved = (|| -> Result<(), String> {
				let renamed = fs::rename(&src_path, &target).is_ok();
				if !renamed {
					copy_path_with_progress(
						app, state, &job_id, mode, &src_path, &target, &name, index, total,
						&cancelled,
					)?;
					if src_path.is_dir() {
						fs::remove_dir_all(&src_path).map_err(|e| e.to_string())?;
					} else {
						fs::remove_file(&src_path).map_err(|e| e.to_string())?;
					}
				} else {
					emit_progress(
						app,
						state,
						TransferProgress {
							job_id: job_id.clone(),
							mode: mode.into(),
							index,
							total,
							name: name.clone(),
							bytes_done: 1,
							bytes_total: 1,
							phase: "running".into(),
							message: None,
						},
					);
				}
				Ok(())
			})();
			if let Err(e) = moved {
				let _ = finish_replace_backup(backup, false, &target);
				return Err(e);
			}
			finish_replace_backup(backup, true, &target)?;
			results.push(entry_from_path(&target)?);
		}
		emit_progress(
			app,
			state,
			TransferProgress {
				job_id: job_id.clone(),
				mode: mode.into(),
				index: total,
				total,
				name: String::new(),
				bytes_done: 1,
				bytes_total: 1,
				phase: "done".into(),
				message: None,
			},
		);
		Ok(results)
	})();

	if let Err(ref e) = result {
		let phase = if e.contains("cancelled") {
			"cancelled"
		} else {
			"error"
		};
		emit_progress(
			app,
			state,
			TransferProgress {
				job_id: job_id.clone(),
				mode: mode.into(),
				index: 0,
				total,
				name: String::new(),
				bytes_done: 0,
				bytes_total: 0,
				phase: phase.into(),
				message: Some(e.clone()),
			},
		);
	}
	state.unregister(&job_id);
	result
}

#[tauri::command]
pub async fn move_entries(
	app: AppHandle,
	sources: Vec<String>,
	dest_dir: String,
	job_id: Option<String>,
	conflicts: Option<HashMap<String, ConflictAction>>,
	state: State<'_, TransferState>,
) -> Result<Vec<FileEntry>, String> {
	let job_id = transfer_job_id(job_id);
	let cancelled = state.register(&job_id);
	let transfer = state.inner().clone();
	tauri::async_runtime::spawn_blocking(move || {
		move_entries_sync(
			&app, &transfer, sources, dest_dir, job_id, cancelled, conflicts,
		)
	})
	.await
	.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn open_path(path: String) -> Result<(), String> {
	open::that(path).map_err(|e| e.to_string())
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct EntryProperties {
	pub name: String,
	pub path: String,
	pub location: String,
	pub is_dir: bool,
	pub kind: String,
	pub extension: String,
	pub size: u64,
	pub size_on_disk: u64,
	pub file_count: u64,
	pub folder_count: u64,
	pub created: Option<i64>,
	pub modified: Option<i64>,
	pub readonly: bool,
	pub hidden: bool,
}

fn folder_aggregate(path: &Path) -> (u64, u64, u64) {
	let mut size = 0u64;
	let mut files = 0u64;
	let mut folders = 0u64;
	for entry in WalkDir::new(path)
		.follow_links(false)
		.into_iter()
		.filter_map(|e| e.ok())
	{
		let p = entry.path();
		if p == path {
			continue;
		}
		if entry.file_type().is_dir() {
			folders += 1;
		} else if entry.file_type().is_file() {
			files += 1;
			if let Ok(meta) = entry.metadata() {
				size += meta.len();
			}
		}
	}
	(size, files, folders)
}

#[tauri::command]
pub async fn get_entry_properties(path: String) -> Result<EntryProperties, String> {
	tauri::async_runtime::spawn_blocking(move || {
		let p = PathBuf::from(&path);
		if !p.exists() {
			return Err(format!("Path does not exist: {path}"));
		}
		let metadata = fs::metadata(&p).map_err(|e| e.to_string())?;
		let name = p
			.file_name()
			.map(|n| n.to_string_lossy().into_owned())
			.unwrap_or_else(|| p.to_string_lossy().into_owned());
		let location = p
			.parent()
			.map(|parent| parent.to_string_lossy().into_owned())
			.unwrap_or_default();
		let extension = p
			.extension()
			.map(|e| e.to_string_lossy().into_owned())
			.unwrap_or_default();
		let created = metadata.created().ok().and_then(system_time_to_millis);
		let modified = metadata.modified().ok().and_then(system_time_to_millis);
		let readonly = metadata.permissions().readonly();
		let hidden = is_hidden(&name, &metadata);
		let is_dir = metadata.is_dir();

		let (size, size_on_disk, file_count, folder_count, kind) = if is_dir {
			let (s, files, folders) = folder_aggregate(&p);
			(s, s, files, folders, "File folder".to_string())
		} else {
			let len = metadata.len();
			let kind = if extension.is_empty() {
				"File".to_string()
			} else {
				format!("{} File", extension.to_uppercase())
			};
			(len, len, 0, 0, kind)
		};

		Ok(EntryProperties {
			name,
			path: p.to_string_lossy().into_owned(),
			location,
			is_dir,
			kind,
			extension,
			size,
			size_on_disk,
			file_count,
			folder_count,
			created,
			modified,
			readonly,
			hidden,
		})
	})
	.await
	.map_err(|e| e.to_string())?
}

/// Launch `program` with `args`. Use `{path}` placeholder; if missing, path is appended.
#[tauri::command]
pub async fn open_with(path: String, program: String, args: Vec<String>) -> Result<(), String> {
	tauri::async_runtime::spawn_blocking(move || {
		let mut cmd = Command::new(&program);
		let mut replaced = false;
		for a in &args {
			if a.contains("{path}") {
				replaced = true;
				cmd.arg(a.replace("{path}", &path));
			} else {
				cmd.arg(a);
			}
		}
		if !replaced {
			cmd.arg(&path);
		}
		#[cfg(windows)]
		{
			use std::os::windows::process::CommandExt;
			const CREATE_NO_WINDOW: u32 = 0x0800_0000;
			// Keep console apps visible when opening terminals; only hide for GUI-ish launches
			if !program.to_lowercase().contains("cmd")
				&& !program.to_lowercase().contains("powershell")
				&& !program.to_lowercase().contains("wt")
				&& !program.to_lowercase().contains("terminal")
			{
				cmd.creation_flags(CREATE_NO_WINDOW);
			}
		}
		cmd.spawn()
			.map_err(|e| format!("Failed to launch {program}: {e}"))?;
		Ok(())
	})
	.await
	.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn open_in_new_window(path: String) -> Result<(), String> {
	tauri::async_runtime::spawn_blocking(move || {
		let exe = std::env::current_exe().map_err(|e| e.to_string())?;
		Command::new(exe)
			.arg(&path)
			.spawn()
			.map_err(|e| e.to_string())?;
		Ok(())
	})
	.await
	.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn read_text_preview(path: String, max_bytes: Option<usize>) -> Result<String, String> {
	tauri::async_runtime::spawn_blocking(move || {
		let limit = max_bytes.unwrap_or(256 * 1024);
		let mut file = fs::File::open(&path).map_err(|e| e.to_string())?;
		let mut buf = vec![0u8; limit];
		let n = file.read(&mut buf).map_err(|e| e.to_string())?;
		buf.truncate(n);
		Ok(String::from_utf8_lossy(&buf).into_owned())
	})
	.await
	.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn format_modified(ts: Option<i64>) -> Result<String, String> {
	let Some(millis) = ts else {
		return Ok(String::new());
	};
	let secs = millis / 1000;
	let dt = DateTime::from_timestamp(secs, 0)
		.map(|d| d.with_timezone(&Local))
		.ok_or_else(|| "Invalid timestamp".to_string())?;
	Ok(dt.format("%Y-%m-%d %H:%M").to_string())
}

/// Recursively sum file sizes under a folder (or return file length).
#[tauri::command]
pub async fn get_folder_size(path: String) -> Result<u64, String> {
	tauri::async_runtime::spawn_blocking(move || {
		let p = PathBuf::from(&path);
		if !p.exists() {
			return Err(format!("Path does not exist: {path}"));
		}
		let metadata = fs::metadata(&p).map_err(|e| e.to_string())?;
		if metadata.is_file() {
			return Ok(metadata.len());
		}
		if !metadata.is_dir() {
			return Err(format!("Not a directory: {path}"));
		}
		let (size, _, _) = folder_aggregate(&p);
		Ok(size)
	})
	.await
	.map_err(|e| e.to_string())?
}
