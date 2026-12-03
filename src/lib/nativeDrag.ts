import {startDrag} from '@crabnebula/tauri-plugin-drag'
import {invoke} from '@tauri-apps/api/core'

let cachedIcon: string | null = null
let inflight: Promise<void> | null = null

async function dragIconPath(): Promise<string> {
	if (cachedIcon) return cachedIcon
	cachedIcon = await invoke<string>('drag_icon_path')
	return cachedIcon
}

/**
 * Start a Windows/macOS native file drag so Explorer/Desktop can accept drops.
 * Call from HTML5 dragstart after preventDefault (webview drag is replaced).
 */
export async function startNativeFileDrag(
	paths: string[],
	mode: 'copy' | 'move' = 'copy',
): Promise<void> {
	if (paths.length === 0) return
	if (inflight) return
	const run = (async () => {
		const icon = await dragIconPath()
		await startDrag({item: paths, icon, mode})
	})()
	inflight = run.finally(() => {
		inflight = null
	})
	await inflight
}
