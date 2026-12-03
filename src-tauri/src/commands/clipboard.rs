//! Windows OS clipboard for file lists (`CF_HDROP`) + Preferred DropEffect.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OsClipboardFiles {
	pub paths: Vec<String>,
	/// `"copy"`, `"cut"`, or `"unknown"` when Preferred DropEffect is missing.
	pub mode: String,
}

#[cfg(windows)]
mod win {
	use super::OsClipboardFiles;
	use clipboard_win::raw::empty as empty_clipboard;
	use clipboard_win::{formats, Clipboard, Getter, Setter};
	use std::ffi::OsStr;
	use std::os::windows::ffi::OsStrExt;
	use windows::core::PCWSTR;
	use windows::Win32::Foundation::{HANDLE, HGLOBAL};
	use windows::Win32::System::DataExchange::{
		GetClipboardData, RegisterClipboardFormatW, SetClipboardData,
	};
	use windows::Win32::System::Memory::{
		GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE,
	};
	use windows::Win32::UI::Input::KeyboardAndMouse::{
		GetAsyncKeyState, VK_CONTROL, VK_SHIFT,
	};

	const DROPEFFECT_COPY: u32 = 1;
	const DROPEFFECT_MOVE: u32 = 2;

	fn preferred_format() -> u32 {
		unsafe {
			RegisterClipboardFormatW(PCWSTR(
				wide("Preferred DropEffect").as_ptr(),
			))
		}
	}

	fn wide(s: &str) -> Vec<u16> {
		OsStr::new(s)
			.encode_wide()
			.chain(std::iter::once(0))
			.collect()
	}

	fn set_preferred_drop_effect(mode: &str) -> Result<(), String> {
		let effect = if mode == "cut" {
			DROPEFFECT_MOVE
		} else {
			DROPEFFECT_COPY
		};
		let fmt = preferred_format();
		if fmt == 0 {
			return Err("RegisterClipboardFormat Preferred DropEffect failed".into());
		}
		unsafe {
			let hmem: HGLOBAL = GlobalAlloc(GMEM_MOVEABLE, std::mem::size_of::<u32>())
				.map_err(|e| e.to_string())?;
			if hmem.0.is_null() {
				return Err("GlobalAlloc failed for Preferred DropEffect".into());
			}
			let ptr = GlobalLock(hmem);
			if ptr.is_null() {
				return Err("GlobalLock failed for Preferred DropEffect".into());
			}
			*(ptr as *mut u32) = effect;
			let _ = GlobalUnlock(hmem);
			if SetClipboardData(fmt, Some(HANDLE(hmem.0))).is_err() {
				return Err("SetClipboardData Preferred DropEffect failed".into());
			}
		}
		Ok(())
	}

	fn read_preferred_drop_effect() -> Option<String> {
		let fmt = preferred_format();
		if fmt == 0 {
			return None;
		}
		unsafe {
			let handle = GetClipboardData(fmt).ok()?;
			if handle.0.is_null() {
				return None;
			}
			let hmem = HGLOBAL(handle.0);
			let ptr = GlobalLock(hmem);
			if ptr.is_null() {
				return None;
			}
			let effect = *(ptr as *const u32);
			let _ = GlobalUnlock(hmem);
			match effect {
				DROPEFFECT_MOVE => Some("cut".into()),
				DROPEFFECT_COPY => Some("copy".into()),
				_ => None,
			}
		}
	}

	pub fn set_files(paths: &[String], mode: &str) -> Result<(), String> {
		if paths.is_empty() {
			return Err("No paths to place on the clipboard".into());
		}
		let _clip = Clipboard::new_attempts(10).map_err(|e| e.to_string())?;
		empty_clipboard().map_err(|e| e.to_string())?;
		formats::FileList
			.write_clipboard(paths)
			.map_err(|e| e.to_string())?;
		set_preferred_drop_effect(mode)?;
		Ok(())
	}

	pub fn get_files() -> Result<OsClipboardFiles, String> {
		let _clip = Clipboard::new_attempts(10).map_err(|e| e.to_string())?;
		let mut paths = Vec::new();
		match formats::FileList.read_clipboard(&mut paths) {
			Ok(0) | Err(_) => {
				return Ok(OsClipboardFiles {
					paths: Vec::new(),
					mode: "unknown".into(),
				});
			}
			Ok(_) => {}
		}
		let mode = read_preferred_drop_effect().unwrap_or_else(|| "copy".into());
		Ok(OsClipboardFiles { paths, mode })
	}

	pub fn clear() -> Result<(), String> {
		let _clip = Clipboard::new_attempts(10).map_err(|e| e.to_string())?;
		empty_clipboard().map_err(|e| e.to_string())?;
		Ok(())
	}

	pub fn modifiers() -> (bool, bool) {
		unsafe {
			let ctrl = GetAsyncKeyState(VK_CONTROL.0 as i32) as u16 & 0x8000 != 0;
			let shift = GetAsyncKeyState(VK_SHIFT.0 as i32) as u16 & 0x8000 != 0;
			(ctrl, shift)
		}
	}
}

#[tauri::command]
pub async fn clipboard_set_files(paths: Vec<String>, mode: String) -> Result<(), String> {
	#[cfg(windows)]
	{
		let mode = mode.clone();
		tauri::async_runtime::spawn_blocking(move || win::set_files(&paths, &mode))
			.await
			.map_err(|e| e.to_string())?
	}
	#[cfg(not(windows))]
	{
		let _ = (paths, mode);
		Err("OS file clipboard is only supported on Windows".into())
	}
}

#[tauri::command]
pub async fn clipboard_get_files() -> Result<OsClipboardFiles, String> {
	#[cfg(windows)]
	{
		tauri::async_runtime::spawn_blocking(win::get_files)
			.await
			.map_err(|e| e.to_string())?
	}
	#[cfg(not(windows))]
	{
		Ok(OsClipboardFiles {
			paths: Vec::new(),
			mode: "unknown".into(),
		})
	}
}

#[tauri::command]
pub async fn clipboard_clear() -> Result<(), String> {
	#[cfg(windows)]
	{
		tauri::async_runtime::spawn_blocking(win::clear)
			.await
			.map_err(|e| e.to_string())?
	}
	#[cfg(not(windows))]
	{
		Ok(())
	}
}

/// Ctrl / Shift state at call time (used for OS file drop copy vs move).
#[tauri::command]
pub async fn keyboard_modifiers() -> Result<KeyboardModifiers, String> {
	#[cfg(windows)]
	{
		let (ctrl, shift) = win::modifiers();
		Ok(KeyboardModifiers { ctrl, shift })
	}
	#[cfg(not(windows))]
	{
		Ok(KeyboardModifiers {
			ctrl: false,
			shift: false,
		})
	}
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyboardModifiers {
	pub ctrl: bool,
	pub shift: bool,
}
