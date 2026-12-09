import {getCurrentWebview} from '@tauri-apps/api/webview'
import {useCallback, useEffect, useMemo, useRef, useState} from 'react'
import {api, pathBasename, pathJoin} from '../../lib/api'
import {
	isZipPath,
	type BuiltinMenuAction,
	type ContextMenuSettings,
} from '../../lib/contextMenuConfig'
import {
	listenFsChanged,
	pathsEqual,
	unwatchDir,
	watchDir,
} from '../../lib/fsWatch'
import {t, type Locale} from '../../lib/i18n'
import {startNativeFileDrag} from '../../lib/nativeDrag'
import {isHomePath, isRecyclePath, isVirtualPath} from '../../lib/paths'
import {listenSearchHits, type SearchTypeFilter} from '../../lib/search'
import {sortEntries} from '../../lib/sort'
import type {ToolPaths} from '../../lib/store'
import {newTransferJobId} from '../../lib/transfer'
import {
	resolveTransferConflicts,
	type ConflictDecision,
	type ConflictPromptInfo,
} from '../../lib/transferConflicts'
import {pairTransfer, type UndoAction} from '../../lib/undo'
import type {
	Bookmark,
	ClipboardState,
	FileEntry,
	KnownFolder,
	SortKey,
	SortState,
	TagDef,
	TagMap,
	ViewMode,
} from '../../types/fs'
import {AddressBar} from './AddressBar'
import {ColumnsView} from './ColumnsView'
import {ContextMenu, type ContextMenuState} from './ContextMenu'
import {DND_MIME, FileList, type FileListHandle} from './FileList'
import {HomePage} from './HomePage'
import {LocksmithModal} from './LocksmithModal'
import {PropertiesModal} from './PropertiesModal'
import {RecycleBinView} from './RecycleBinView'
import {SearchResultsPanel} from './SearchResultsPanel'
import {StatusBar} from './StatusBar'
import {TransferConflictModal} from './TransferConflictModal'

interface ExplorerPaneProps {
	locale: Locale
	path: string
	viewMode: ViewMode
	clipboard: ClipboardState | null
	searchQuery: string
	active: boolean
	reloadToken: number
	showHidden: boolean
	showFolderSizes: boolean
	showExtensions: boolean
	autoRefreshFolders: boolean
	dualPane: boolean
	drives: FileEntry[]
	known: KnownFolder[]
	bookmarks: Bookmark[]
	recent: string[]
	tagDefs: TagDef[]
	tagMap: TagMap
	tagFilter: string | null
	sort: SortState
	menuSettings: ContextMenuSettings
	onSortChange: (sort: SortState) => void
	onPathChange: (path: string) => void
	onClipboard: (clip: ClipboardState | null) => void
	onFocus: () => void
	onToast: (msg: string) => void
	showPreview?: boolean
	onPreviewEntry: (entry: FileEntry | null) => void
	onAddBookmark: (path: string, label: string) => void
	onOpenNewTab: (path: string) => void
	onOpenOtherPane: (path: string) => void
	onCustomizeMenu: () => void
	onGoUp: () => void
	onTogglePreview: () => void
	onToggleTag: (paths: string[], tagId: string) => void
	onUpdateTag: (tag: TagDef) => void
	onRemapTagPaths?: (pairs: {from: string; to: string}[]) => void
	toolPaths: ToolPaths
	onDropComplete?: () => void
	onClearSearch?: () => void
	onPushUndo?: (action: UndoAction) => void
	onRenameQuickAccess?: (id: string, label: string) => void
	onReorderQuickAccess?: (fromIndex: number, toIndex: number) => void
	onHideQuickAccess?: (id: string) => void
	/** Increment while active to focus the address bar (Ctrl+L). */
	focusAddressNonce?: number
}

function parseDragPaths(e: React.DragEvent): string[] {
	const raw = e.dataTransfer.getData(DND_MIME)
	if (!raw) return []
	try {
		const parsed = JSON.parse(raw) as unknown
		return Array.isArray(parsed)
			? parsed.filter((p): p is string => typeof p === 'string')
			: []
	} catch {
		return []
	}
}

export function ExplorerPane({
	locale,
	path,
	viewMode,
	clipboard,
	searchQuery,
	active,
	reloadToken,
	showHidden,
	showFolderSizes,
	showExtensions,
	autoRefreshFolders,
	dualPane,
	drives,
	known,
	bookmarks,
	recent,
	tagDefs,
	tagMap,
	tagFilter,
	sort,
	menuSettings,
	onSortChange,
	onPathChange,
	onClipboard,
	onFocus,
	onToast,
	showPreview = false,
	onPreviewEntry,
	onAddBookmark,
	onOpenNewTab,
	onOpenOtherPane,
	onCustomizeMenu,
	onGoUp,
	onTogglePreview,
	onToggleTag,
	onUpdateTag,
	onRemapTagPaths,
	toolPaths,
	onDropComplete,
	onClearSearch,
	onPushUndo,
	onRenameQuickAccess,
	onReorderQuickAccess,
	onHideQuickAccess,
	focusAddressNonce = 0,
}: ExplorerPaneProps) {
	const typeaheadRef = useRef({buffer: '', timer: 0 as number})
	const searchJobRef = useRef<string | null>(null)
	const pendingSelectRef = useRef<string | null>(null)
	const [entries, setEntries] = useState<FileEntry[]>([])
	const [selected, setSelected] = useState<Set<string>>(new Set())
	const [anchor, setAnchor] = useState<string | null>(null)
	const [menu, setMenu] = useState<ContextMenuState | null>(null)
	const [locksmithPaths, setLocksmithPaths] = useState<string[] | null>(null)
	const [renaming, setRenaming] = useState<string | null>(null)
	const [renameValue, setRenameValue] = useState('')
	const [quickFilter, setQuickFilter] = useState('')
	const [quickFilterOpen, setQuickFilterOpen] = useState(false)
	const quickFilterRef = useRef<HTMLInputElement>(null)
	const [searchEntries, setSearchEntries] = useState<FileEntry[] | null>(null)
	const [truncated, setTruncated] = useState(false)
	const [searching, setSearching] = useState(false)
	const [searchCancelled, setSearchCancelled] = useState(false)
	const [searchTypeFilter, setSearchTypeFilter] =
		useState<SearchTypeFilter>('all')
	const [loading, setLoading] = useState(false)
	const [loadError, setLoadError] = useState<string | null>(null)
	const [dropTarget, setDropTarget] = useState<string | null>(null)
	const [propsEntry, setPropsEntry] = useState<FileEntry | null>(null)
	const [conflictPrompt, setConflictPrompt] =
		useState<ConflictPromptInfo | null>(null)
	const conflictResolveRef = useRef<
		((decision: ConflictDecision | null) => void) | null
	>(null)
	const [folderSizes, setFolderSizes] = useState<Record<string, number | null>>(
		{},
	)
	const folderSizeCacheRef = useRef(new Map<string, number>())
	const loadGenRef = useRef(0)
	const fileListRef = useRef<FileListHandle>(null)
	const [lastWatchUpdate, setLastWatchUpdate] = useState<number | null>(null)

	const askConflict = useCallback((info: ConflictPromptInfo) => {
		return new Promise<ConflictDecision | null>(resolve => {
			// Another transfer is already prompting — do not orphan its resolver.
			if (conflictResolveRef.current) {
				resolve(null)
				return
			}
			conflictResolveRef.current = resolve
			setConflictPrompt(info)
		})
	}, [])
	const atHome = isHomePath(path)
	const atRecycle = isRecyclePath(path)
	const atVirtual = isVirtualPath(path)

	const toggleSort = (key: SortKey) => {
		onSortChange(
			sort.key === key
				? {key, dir: sort.dir === 'asc' ? 'desc' : 'asc'}
				: {key, dir: key === 'name' ? 'asc' : 'desc'},
		)
	}

	const applyListing = useCallback((res: FileEntry[]) => {
		setEntries(res)
		setSelected(prev => {
			const alive = new Set(res.map(e => e.path))
			return new Set([...prev].filter(x => alive.has(x)))
		})
		setAnchor(a => (a && res.some(e => e.path === a) ? a : null))
		setFolderSizes(prev => {
			const next: Record<string, number | null> = {}
			for (const e of res) {
				if (!e.isDir) continue
				const cached = folderSizeCacheRef.current.get(e.path)
				if (cached !== undefined) next[e.path] = cached
				else if (e.path in prev) next[e.path] = prev[e.path]
			}
			return next
		})
	}, [])

	const load = useCallback(
		async (p: string) => {
			if (isVirtualPath(p)) {
				loadGenRef.current += 1
				setEntries([])
				setSelected(new Set())
				setSearchEntries(null)
				setTruncated(false)
				setFolderSizes({})
				setLoadError(null)
				setLoading(false)
				return
			}
			const gen = ++loadGenRef.current
			setLoading(true)
			setLoadError(null)
			try {
				const res = await api.readDir(p)
				if (gen !== loadGenRef.current) return
				applyListing(res)
				setSearchEntries(null)
				setTruncated(false)
			} catch (e) {
				if (gen !== loadGenRef.current) return
				const msg = String(e)
				setEntries([])
				setLoadError(msg)
				onToast(msg)
			} finally {
				if (gen === loadGenRef.current) setLoading(false)
			}
		},
		[onToast, applyListing],
	)

	const softLoad = useCallback(
		async (p: string) => {
			if (isVirtualPath(p)) return
			const gen = loadGenRef.current
			try {
				const res = await api.readDir(p)
				if (gen !== loadGenRef.current) return
				applyListing(res)
				setLastWatchUpdate(Date.now())
			} catch {
				/* transient — e.g. folder deleted mid-watch */
			}
		},
		[applyListing],
	)

	useEffect(() => {
		void load(path)
	}, [path, load, reloadToken])

	useEffect(() => {
		if (!autoRefreshFolders || atVirtual) return
		const watched = path
		let cancelled = false
		let unlisten: (() => void) | undefined
		void (async () => {
			try {
				await watchDir(watched)
				if (cancelled) {
					await unwatchDir(watched).catch(() => undefined)
					return
				}
				unlisten = await listenFsChanged(changed => {
					if (!pathsEqual(changed, watched)) return
					void softLoad(watched)
				})
			} catch {
				/* watch unavailable on this path */
			}
		})()
		return () => {
			cancelled = true
			unlisten?.()
			void unwatchDir(watched).catch(() => undefined)
		}
	}, [path, autoRefreshFolders, atVirtual, softLoad])

	useEffect(() => {
		if (!quickFilterOpen) return
		quickFilterRef.current?.focus()
		quickFilterRef.current?.select()
	}, [quickFilterOpen])

	useEffect(() => {
		if (!atVirtual) return
		setQuickFilter('')
		setQuickFilterOpen(false)
	}, [atVirtual])

	const searchActive = !atVirtual && !!searchQuery.trim()

	useEffect(() => {
		if (!searchActive) return
		let unlisten: (() => void) | undefined
		let cancelled = false
		void listenSearchHits(batch => {
			if (searchJobRef.current !== batch.jobId) return
			setSearchEntries(prev => [...(prev ?? []), ...batch.entries])
		}).then(fn => {
			if (cancelled) fn()
			else unlisten = fn
		})
		return () => {
			cancelled = true
			unlisten?.()
		}
	}, [searchActive])

	useEffect(() => {
		if (!searchActive) {
			if (searchJobRef.current) {
				void api.cancelSearch(searchJobRef.current).catch(() => undefined)
				searchJobRef.current = null
			}
			setSearchEntries(null)
			setTruncated(false)
			setSearching(false)
			setSearchCancelled(false)
			return
		}
		const q = searchQuery.trim()
		const root = path
		const filter = searchTypeFilter
		const handle = window.setTimeout(() => {
			const jobId = crypto.randomUUID()
			searchJobRef.current = jobId
			setSearching(true)
			setSearchCancelled(false)
			setSearchEntries([])
			setTruncated(false)
			void api
				.searchByName(root, q, undefined, jobId, filter)
				.then(res => {
					if (searchJobRef.current !== jobId) return
					// Clear job before applying final list so late hit events cannot append duplicates.
					searchJobRef.current = null
					setSearchEntries(res.entries)
					setTruncated(res.truncated)
					setSearchCancelled(!!res.cancelled)
					setSearching(false)
				})
				.catch(e => {
					if (searchJobRef.current !== jobId) return
					searchJobRef.current = null
					setSearching(false)
					onToast(String(e))
				})
		}, 250)
		return () => {
			window.clearTimeout(handle)
			const jobId = searchJobRef.current
			if (jobId) {
				void api.cancelSearch(jobId).catch(() => undefined)
			}
		}
	}, [searchQuery, path, onToast, searchActive, searchTypeFilter])

	useEffect(() => {
		const pending = pendingSelectRef.current
		if (!pending || loading || searchActive) return
		if (entries.some(e => e.path === pending)) {
			setSelected(new Set([pending]))
			setAnchor(pending)
			requestAnimationFrame(() => {
				const el = document.querySelector(
					`[data-path="${CSS.escape(pending)}"]`,
				)
				el?.scrollIntoView({block: 'nearest'})
			})
		}
		pendingSelectRef.current = null
	}, [entries, loading, searchActive, path])

	const visible = useMemo(() => {
		const base = searchActive ? (searchEntries ?? []) : entries
		let filtered = showHidden ? base : base.filter(e => !e.hidden)
		if (tagFilter && !searchActive) {
			filtered = filtered.filter(e =>
				(tagMap[e.path] ?? []).includes(tagFilter),
			)
		}
		if (!searchActive && quickFilter.trim()) {
			const q = quickFilter.trim().toLowerCase()
			filtered = filtered.filter(e => e.name.toLowerCase().includes(q))
		}
		return searchActive ? filtered : sortEntries(filtered, sort)
	}, [
		searchActive,
		searchEntries,
		entries,
		sort,
		showHidden,
		tagFilter,
		tagMap,
		quickFilter,
	])

	const selectedEntries = useMemo(
		() => visible.filter(e => selected.has(e.path)),
		[visible, selected],
	)

	const folderDirKey = useMemo(
		() =>
			visible
				.filter(e => e.isDir)
				.map(e => e.path)
				.sort()
				.join('\0'),
		[visible],
	)

	useEffect(() => {
		if (
			!showFolderSizes ||
			atVirtual ||
			searchActive ||
			viewMode !== 'details'
		) {
			return
		}
		const dirs = folderDirKey ? folderDirKey.split('\0') : []
		if (dirs.length === 0) return
		let cancelled = false
		const toFetch = dirs.filter(p => !folderSizeCacheRef.current.has(p))
		setFolderSizes(prev => {
			const next = {...prev}
			for (const p of dirs) {
				const cached = folderSizeCacheRef.current.get(p)
				if (cached !== undefined) next[p] = cached
				else if (!(p in next)) next[p] = null
			}
			return next
		})
		if (toFetch.length === 0) return

		const concurrency = 3
		void (async () => {
			let cursor = 0
			const workers = Array.from(
				{length: Math.min(concurrency, toFetch.length)},
				async () => {
					while (!cancelled) {
						const i = cursor++
						if (i >= toFetch.length) return
						const dirPath = toFetch[i]
						try {
							const size = await api.getFolderSize(dirPath)
							if (cancelled) return
							folderSizeCacheRef.current.set(dirPath, size)
							setFolderSizes(prev => ({...prev, [dirPath]: size}))
						} catch {
							if (!cancelled) {
								folderSizeCacheRef.current.set(dirPath, 0)
								setFolderSizes(prev => ({...prev, [dirPath]: 0}))
							}
						}
					}
				},
			)
			await Promise.all(workers)
		})()
		return () => {
			cancelled = true
		}
	}, [showFolderSizes, path, viewMode, folderDirKey, atVirtual, searchActive])

	useEffect(() => {
		if (!active || !showPreview) return
		onPreviewEntry(selectedEntries[0] ?? null)
	}, [selectedEntries, active, showPreview, onPreviewEntry])

	const navigate = (next: string) => {
		onPathChange(next)
	}

	const openEntry = async (entry: FileEntry) => {
		if (entry.isDir) {
			onClearSearch?.()
			navigate(entry.path)
		} else {
			try {
				await api.openPath(entry.path)
			} catch (e) {
				onToast(String(e))
			}
		}
	}

	const openContaining = async (entry: FileEntry) => {
		try {
			const parent = await api.parentPath(entry.path)
			if (!parent) return
			pendingSelectRef.current = entry.path
			onClearSearch?.()
			navigate(parent)
		} catch (e) {
			onToast(String(e))
		}
	}

	const cancelActiveSearch = () => {
		const jobId = searchJobRef.current
		if (jobId) void api.cancelSearch(jobId).catch(() => undefined)
	}

	const scrollPathIntoView = (entryPath: string) => {
		if (fileListRef.current?.scrollToPath(entryPath)) return
		requestAnimationFrame(() => {
			const el = document.querySelector(
				`[data-path="${CSS.escape(entryPath)}"]`,
			)
			el?.scrollIntoView({block: 'nearest'})
		})
	}

	const focusIndex = () => {
		if (visible.length === 0) return -1
		if (anchor) {
			const ai = visible.findIndex(x => x.path === anchor)
			if (ai >= 0 && selected.has(anchor)) return ai
		}
		for (let i = 0; i < visible.length; i++) {
			if (selected.has(visible[i].path)) return i
		}
		return -1
	}

	const selectByIndex = (idx: number, extend: boolean) => {
		if (visible.length === 0) return
		const i = Math.max(0, Math.min(visible.length - 1, idx))
		const entry = visible[i]
		if (extend) {
			const startPath = anchor ?? entry.path
			const start = visible.findIndex(x => x.path === startPath)
			const from = start >= 0 ? start : i
			const [a, b] = from < i ? [from, i] : [i, from]
			const next = new Set<string>()
			for (let n = a; n <= b; n++) next.add(visible[n].path)
			setSelected(next)
			if (!anchor) setAnchor(entry.path)
		} else {
			setSelected(new Set([entry.path]))
			setAnchor(entry.path)
		}
		scrollPathIntoView(entry.path)
	}

	const onClick = (entry: FileEntry, e: React.MouseEvent) => {
		onFocus()
		if (e.ctrlKey || e.metaKey) {
			setSelected(prev => {
				const next = new Set(prev)
				if (next.has(entry.path)) next.delete(entry.path)
				else next.add(entry.path)
				return next
			})
			setAnchor(entry.path)
			return
		}
		if (e.shiftKey) {
			const startPath = anchor ?? entry.path
			const start = visible.findIndex(x => x.path === startPath)
			const end = visible.findIndex(x => x.path === entry.path)
			if (start >= 0 && end >= 0) {
				const [a, b] = start < end ? [start, end] : [end, start]
				const next = new Set<string>()
				for (let i = a; i <= b; i++) next.add(visible[i].path)
				setSelected(next)
			}
			return
		}
		setSelected(new Set([entry.path]))
		setAnchor(entry.path)
	}

	const doDelete = async () => {
		const paths = [...selected]
		if (paths.length === 0) return
		if (!window.confirm(t('confirmDelete', locale))) return
		try {
			await api.deleteEntries(paths)
			onPushUndo?.({type: 'delete', paths})
			await load(path)
		} catch (e) {
			onToast(String(e))
		}
	}

	const doDeletePermanent = async () => {
		const paths = [...selected]
		if (paths.length === 0) return
		if (!window.confirm(t('confirmDeletePermanent', locale))) return
		try {
			await api.deleteEntriesPermanent(paths)
			setSelected(new Set())
			await load(path)
		} catch (e) {
			onToast(String(e))
		}
	}

	const setClip = (mode: 'copy' | 'cut', paths: string[]) => {
		if (paths.length === 0) return
		onClipboard({mode, paths})
		void api.clipboardSetFiles(paths, mode).catch(() => undefined)
	}

	const doPaste = async () => {
		if (atVirtual) return
		let sources: string[] = []
		let mode: 'copy' | 'cut' = 'copy'
		let fromOs = false
		try {
			const os = await api.clipboardGetFiles()
			if (os.paths.length > 0) {
				sources = os.paths
				mode = os.mode === 'cut' ? 'cut' : 'copy'
				fromOs = true
			}
		} catch {
			/* fall through to in-app clipboard */
		}
		if (sources.length === 0) {
			if (!clipboard || clipboard.paths.length === 0) return
			sources = [...clipboard.paths]
			mode = clipboard.mode
		}
		const isMove = mode === 'cut'
		const conflicts = await resolveTransferConflicts(
			sources,
			path,
			askConflict,
			isMove,
		)
		if (conflicts === null) return
		const toTransfer = sources.filter(s => conflicts[s] !== 'skip')
		const skipped = sources.filter(s => conflicts[s] === 'skip')
		if (toTransfer.length === 0) return
		const replacedDests = toTransfer
			.filter(s => conflicts[s] === 'replace')
			.map(s => pathJoin(path, pathBasename(s)))
		const jobId = newTransferJobId()
		try {
			if (mode === 'copy') {
				if (replacedDests.length > 0) {
					onRemapTagPaths?.(replacedDests.map(p => ({from: p, to: ''})))
				}
				const created = await api.copyEntries(
					toTransfer,
					path,
					jobId,
					conflicts,
				)
				// Replace is not undoable (old contents are gone). Only track new copies.
				const undoCreated = created
					.map(e => e.path)
					.filter(p => {
						const src = toTransfer.find(
							s =>
								pathBasename(s).toLowerCase() === pathBasename(p).toLowerCase(),
						)
						return src ? conflicts[src] !== 'replace' : true
					})
					.filter(
						p =>
							!toTransfer.some(
								s => s.replace(/[\\/]+$/, '').toLowerCase() === p.toLowerCase(),
							),
					)
				if (undoCreated.length > 0) {
					onPushUndo?.({
						type: 'copy',
						sources: toTransfer,
						destDir: path,
						created: undoCreated,
					})
				}
			} else {
				if (replacedDests.length > 0) {
					onRemapTagPaths?.(replacedDests.map(p => ({from: p, to: ''})))
				}
				const results = await api.moveEntries(
					toTransfer,
					path,
					jobId,
					conflicts,
				)
				const pairs = pairTransfer(toTransfer, results)
				onRemapTagPaths?.(pairs)
				onPushUndo?.({
					type: 'move',
					pairs,
				})
				if (skipped.length > 0) {
					onClipboard({mode: 'cut', paths: skipped})
					void api.clipboardSetFiles(skipped, 'cut').catch(() => undefined)
				} else {
					onClipboard(null)
					if (fromOs) {
						void api.clipboardClear().catch(() => undefined)
					}
				}
			}
			await load(path)
		} catch (e) {
			const msg = String(e)
			if (!msg.toLowerCase().includes('cancelled')) onToast(msg)
			else await load(path)
		}
	}

	const doNewFolder = async () => {
		if (atVirtual) return
		const name = window.prompt('Folder name', 'New folder')
		if (!name) return
		try {
			await api.createDir(pathJoin(path, name))
			await load(path)
		} catch (e) {
			onToast(String(e))
		}
	}

	const doExtract = async (destPrompt: boolean) => {
		const zip =
			menu?.path && isZipPath(menu.path)
				? menu.path
				: selectedEntries.find(e => isZipPath(e.path))?.path
		if (!zip) return
		let dest: string | null = null
		if (destPrompt) {
			const suggested = path.replace(/[\\/]+$/, '')
			const input = window.prompt('Extract to folder', suggested)
			if (!input) return
			dest = input
		}
		try {
			const out = await api.extractArchive(zip, dest)
			onToast(`${t('extracted', locale)}: ${out}`)
			await load(path)
		} catch (e) {
			onToast(String(e))
		}
	}

	const doCompress = async () => {
		if (atVirtual) return
		const paths =
			selected.size > 0 ? [...selected] : menu?.path ? [menu.path] : []
		if (paths.length === 0) return
		const baseName =
			paths.length === 1
				? pathBasename(paths[0]).replace(/\.zip$/i, '') || 'archive'
				: 'archive'
		const suggested = pathJoin(path, `${baseName}.zip`)
		const dest = window.prompt('Zip file path', suggested)
		if (!dest) return
		try {
			const out = await api.compressEntries(paths, dest)
			onToast(`${t('compressed', locale)}: ${out}`)
			await load(path)
		} catch (e) {
			onToast(String(e))
		}
	}

	const doNewFile = async () => {
		if (atVirtual) return
		const name = window.prompt('File name', 'New file.txt')
		if (!name) return
		try {
			await api.createFile(pathJoin(path, name))
			await load(path)
		} catch (e) {
			onToast(String(e))
		}
	}

	const startRename = () => {
		const entry = selectedEntries[0]
		if (!entry) return
		setRenaming(entry.path)
		setRenameValue(entry.name)
		setMenu(null)
	}

	const commitRename = async () => {
		if (!renaming) return
		const parent = renaming.replace(/[\\/][^\\/]+$/, '') || path
		const next = pathJoin(parent, renameValue)
		try {
			if (next !== renaming) {
				await api.renameEntry(renaming, next)
				onRemapTagPaths?.([{from: renaming, to: next}])
				onPushUndo?.({type: 'rename', from: renaming, to: next})
			}
			setRenaming(null)
			await load(path)
		} catch (e) {
			onToast(String(e))
			setRenaming(null)
		}
	}

	const transferTo = async (
		sources: string[],
		destDir: string,
		copy: boolean,
	) => {
		const filtered = sources.filter(s => {
			const destNorm = destDir.replace(/[\\/]+$/, '').toLowerCase()
			const srcNorm = s.replace(/[\\/]+$/, '').toLowerCase()
			return srcNorm !== destNorm && !destNorm.startsWith(srcNorm + '\\')
		})
		if (filtered.length === 0) return
		const conflicts = await resolveTransferConflicts(
			filtered,
			destDir,
			askConflict,
			!copy,
		)
		if (conflicts === null) return
		const toTransfer = filtered.filter(s => conflicts[s] !== 'skip')
		if (toTransfer.length === 0) return
		const replacedDests = toTransfer
			.filter(s => conflicts[s] === 'replace')
			.map(s => pathJoin(destDir, pathBasename(s)))
		const jobId = newTransferJobId()
		try {
			if (replacedDests.length > 0) {
				onRemapTagPaths?.(replacedDests.map(p => ({from: p, to: ''})))
			}
			if (copy) {
				const created = await api.copyEntries(
					toTransfer,
					destDir,
					jobId,
					conflicts,
				)
				const undoCreated = created
					.map(e => e.path)
					.filter(p => {
						const src = toTransfer.find(
							s =>
								pathBasename(s).toLowerCase() === pathBasename(p).toLowerCase(),
						)
						return src ? conflicts[src] !== 'replace' : true
					})
					.filter(
						p =>
							!toTransfer.some(
								s => s.replace(/[\\/]+$/, '').toLowerCase() === p.toLowerCase(),
							),
					)
				if (undoCreated.length > 0) {
					onPushUndo?.({
						type: 'copy',
						sources: toTransfer,
						destDir,
						created: undoCreated,
					})
				}
			} else {
				const results = await api.moveEntries(
					toTransfer,
					destDir,
					jobId,
					conflicts,
				)
				const pairs = pairTransfer(toTransfer, results)
				onRemapTagPaths?.(pairs)
				onPushUndo?.({
					type: 'move',
					pairs,
				})
			}
			await load(path)
			onDropComplete?.()
		} catch (e) {
			const msg = String(e)
			if (!msg.toLowerCase().includes('cancelled')) onToast(msg)
			else {
				await load(path)
				onDropComplete?.()
			}
		}
	}

	const onDragStart = (entry: FileEntry, e: React.DragEvent) => {
		const paths = selected.has(entry.path) ? [...selected] : [entry.path]
		// Replace WebView HTML5 drag with OLE so Explorer/Desktop accept drops.
		// In-window drops land via onDragDropEvent (same path as Explorer → x-xp).
		e.preventDefault()
		const mode = e.ctrlKey || e.altKey ? 'copy' : 'move'
		void startNativeFileDrag(paths, mode).catch(() => undefined)
	}

	const onDragOverEntry = (entry: FileEntry, e: React.DragEvent) => {
		if (!entry.isDir) return
		e.preventDefault()
		e.dataTransfer.dropEffect = e.ctrlKey || e.altKey ? 'copy' : 'move'
		setDropTarget(entry.path)
	}

	const onDragLeaveEntry = (entry: FileEntry) => {
		setDropTarget(prev => (prev === entry.path ? null : prev))
	}

	const onDropOnEntry = (entry: FileEntry, e: React.DragEvent) => {
		e.preventDefault()
		e.stopPropagation()
		setDropTarget(null)
		if (!entry.isDir) return
		const sources = parseDragPaths(e)
		if (sources.length === 0) return
		void transferTo(sources, entry.path, e.ctrlKey || e.altKey)
	}

	const onDragOverPane = (e: React.DragEvent) => {
		if (atVirtual) return
		e.preventDefault()
		e.dataTransfer.dropEffect = e.ctrlKey || e.altKey ? 'copy' : 'move'
		setDropTarget(path)
	}

	const onDropOnPane = (e: React.DragEvent) => {
		e.preventDefault()
		setDropTarget(null)
		if (atVirtual) return
		const sources = parseDragPaths(e)
		if (sources.length === 0) return
		void transferTo(sources, path, e.ctrlKey || e.altKey)
	}

	/** Explorer / Desktop file drops via Tauri webview (CF_HDROP → paths). */
	useEffect(() => {
		if (!active || atVirtual) return
		let cancelled = false
		let unlisten: (() => void) | undefined
		const destAt = (pos?: {x: number; y: number} | null) => {
			let dest = path
			if (pos) {
				const el = document.elementFromPoint(pos.x, pos.y)
				const hit = el?.closest('[data-path]') as HTMLElement | null
				if (hit?.dataset.path && hit.dataset.isdir === '1') {
					dest = hit.dataset.path
				}
			}
			return dest
		}
		void getCurrentWebview()
			.onDragDropEvent(event => {
				if (cancelled) return
				const kind = event.payload.type
				if (kind === 'leave') {
					setDropTarget(null)
					return
				}
				if (kind === 'enter' || kind === 'over') {
					setDropTarget(destAt(event.payload.position))
					return
				}
				if (kind !== 'drop') return
				const dropped = event.payload.paths
				setDropTarget(null)
				if (!dropped.length) return
				const dest = destAt(event.payload.position)
				void (async () => {
					let copy = true
					try {
						const mods = await api.keyboardModifiers()
						if (mods.shift) copy = false
						else if (mods.ctrl) copy = true
					} catch {
						/* default copy */
					}
					await transferTo(dropped, dest, copy)
				})()
			})
			.then(fn => {
				if (cancelled) fn()
				else unlisten = fn
			})
			.catch(() => undefined)
		return () => {
			cancelled = true
			unlisten?.()
		}
	}, [active, atVirtual, path])

	useEffect(() => {
		if (!active) return
		const onKey = (e: KeyboardEvent) => {
			const el = e.target as HTMLElement | null
			if (el?.closest('input, textarea, select, [contenteditable="true"]')) {
				return
			}
			const btn = el?.closest('button')
			if (btn && !btn.hasAttribute('data-path')) return
			if (atHome || atRecycle) return

			if (e.key === 'Escape' && searchActive) {
				e.preventDefault()
				onClearSearch?.()
				return
			}
			if (e.key === 'F5') {
				e.preventDefault()
				void load(path)
			}
			if (e.key === 'Delete' && !atVirtual) {
				e.preventDefault()
				void (e.shiftKey ? doDeletePermanent() : doDelete())
			}
			if (e.key === 'F2' && !atVirtual) {
				e.preventDefault()
				startRename()
			}
			if (
				e.ctrlKey &&
				e.shiftKey &&
				e.key.toLowerCase() === 'f' &&
				!atVirtual
			) {
				e.preventDefault()
				setQuickFilterOpen(open => {
					if (open) {
						setQuickFilter('')
						return false
					}
					return true
				})
				return
			}
			if (e.ctrlKey && e.key.toLowerCase() === 'a' && !atVirtual) {
				e.preventDefault()
				setSelected(new Set(visible.map(x => x.path)))
			}
			if (
				e.ctrlKey &&
				!e.shiftKey &&
				!e.altKey &&
				e.key.toLowerCase() === 'i' &&
				!atVirtual
			) {
				e.preventDefault()
				setSelected(prev => {
					const next = new Set<string>()
					for (const x of visible) if (!prev.has(x.path)) next.add(x.path)
					return next
				})
			}
			if (e.ctrlKey && e.key.toLowerCase() === 'c' && !atVirtual) {
				e.preventDefault()
				setClip('copy', [...selected])
			}
			if (e.ctrlKey && e.key.toLowerCase() === 'x' && !atVirtual) {
				e.preventDefault()
				setClip('cut', [...selected])
			}
			if (e.ctrlKey && e.key.toLowerCase() === 'v' && !atVirtual) {
				e.preventDefault()
				void doPaste()
			}
			if (
				e.ctrlKey &&
				e.shiftKey &&
				e.key.toLowerCase() === 'c' &&
				!atVirtual
			) {
				const p =
					selectedEntries[0]?.path ??
					(selected.size === 1 ? [...selected][0] : null)
				if (p) {
					e.preventDefault()
					void navigator.clipboard.writeText(p).then(
						() => onToast(t('pathCopied', locale)),
						err => onToast(String(err)),
					)
				}
			}
			if (e.key === 'Enter' && selectedEntries[0]) {
				e.preventDefault()
				void openEntry(selectedEntries[0])
			}
			if (e.key === 'Backspace' && e.altKey) {
				e.preventDefault()
				onGoUp()
			}
			if (e.key === ' ' && e.ctrlKey && !e.altKey && !e.metaKey) {
				e.preventDefault()
				const target =
					selectedEntries.find(x => !x.isDir) ??
					visible.find(x => selected.has(x.path) && !x.isDir) ??
					null
				if (!target) return
				void api
					.openPeek(target.path, toolPaths.peek || null)
					.catch(() => onToast(t('peekUnavailable', locale)))
				return
			}
			if (e.key === ' ' && !e.ctrlKey && !e.altKey && !e.metaKey) {
				e.preventDefault()
				if (selected.size === 0 && visible[0]) {
					setSelected(new Set([visible[0].path]))
					setAnchor(visible[0].path)
				}
				onTogglePreview()
				return
			}

			const page = 10
			const cur = focusIndex()
			const extend = e.shiftKey
			if (e.key === 'ArrowDown' && !e.altKey && !e.ctrlKey && !e.metaKey) {
				e.preventDefault()
				selectByIndex(cur < 0 ? 0 : cur + 1, extend)
				return
			}
			if (e.key === 'ArrowUp' && !e.altKey && !e.ctrlKey && !e.metaKey) {
				e.preventDefault()
				selectByIndex(cur < 0 ? 0 : cur - 1, extend)
				return
			}
			if (e.key === 'Home' && !e.altKey && !e.ctrlKey && !e.metaKey) {
				e.preventDefault()
				selectByIndex(0, extend)
				return
			}
			if (e.key === 'End' && !e.altKey && !e.ctrlKey && !e.metaKey) {
				e.preventDefault()
				selectByIndex(visible.length - 1, extend)
				return
			}
			if (e.key === 'PageDown' && !e.altKey && !e.ctrlKey && !e.metaKey) {
				e.preventDefault()
				selectByIndex(cur < 0 ? 0 : cur + page, extend)
				return
			}
			if (e.key === 'PageUp' && !e.altKey && !e.ctrlKey && !e.metaKey) {
				e.preventDefault()
				selectByIndex(cur < 0 ? 0 : cur - page, extend)
				return
			}

			// Type-ahead: printable character without modifiers
			if (
				!e.ctrlKey &&
				!e.altKey &&
				!e.metaKey &&
				e.key.length === 1 &&
				!e.isComposing
			) {
				const ch = e.key
				if (ch === ' ') return
				e.preventDefault()
				const state = typeaheadRef.current
				window.clearTimeout(state.timer)
				state.buffer += ch.toLowerCase()
				state.timer = window.setTimeout(() => {
					state.buffer = ''
				}, 700)
				const q = state.buffer
				const from = Math.max(0, cur)
				const order = [
					...visible.slice(from + 1),
					...visible.slice(0, from + 1),
				]
				const match = order.find(entry =>
					entry.name.toLowerCase().startsWith(q),
				)
				if (match) {
					const idx = visible.findIndex(x => x.path === match.path)
					if (idx >= 0) selectByIndex(idx, false)
				}
			}
		}
		window.addEventListener('keydown', onKey)
		return () => window.removeEventListener('keydown', onKey)
	})

	return (
		<div
			className={`flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden ${active ? '' : 'opacity-80'} ${dropTarget === path ? 'ring-1 ring-inset ring-[var(--xp-fg)]' : ''}`}
			onClick={onFocus}
			onContextMenu={e => {
				if (atVirtual) return
				if ((e.target as HTMLElement).closest('li,button')) return
				e.preventDefault()
				setMenu({x: e.clientX, y: e.clientY, path: null, isDir: false})
			}}
			onDragOver={onDragOverPane}
			onDrop={onDropOnPane}
		>
			<AddressBar
				locale={locale}
				path={path}
				onNavigate={onPathChange}
				focusNonce={active ? focusAddressNonce : 0}
			/>
			{quickFilterOpen && !atVirtual && (
				<div className="flex items-center gap-2 border-b border-[var(--xp-border)] px-3 py-1">
					<input
						ref={quickFilterRef}
						className="flex-1 rounded border border-[var(--xp-border)] bg-[var(--xp-bg)] px-2 py-1 text-xs outline-none"
						value={quickFilter}
						onChange={e => setQuickFilter(e.target.value)}
						placeholder={t('quickFilter', locale)}
						onKeyDown={e => {
							if (e.key === 'Escape') {
								e.preventDefault()
								setQuickFilter('')
								setQuickFilterOpen(false)
							}
						}}
					/>
					<button
						type="button"
						className="text-xs opacity-60 hover:opacity-100"
						onClick={() => {
							setQuickFilter('')
							setQuickFilterOpen(false)
						}}
					>
						×
					</button>
				</div>
			)}
			{loading && <div className="px-3 py-1 text-xs opacity-50">Loading…</div>}
			{loadError && !loading ? (
				<div className="mx-3 my-2 rounded border border-red-500/40 bg-red-500/10 px-3 py-2 text-sm">
					<p className="opacity-90">{loadError}</p>
					<button
						type="button"
						className="mt-2 rounded border border-[var(--xp-border)] px-2 py-1 text-xs hover:bg-[var(--xp-hover)]"
						onClick={() => void load(path)}
					>
						{t('refresh', locale)}
					</button>
				</div>
			) : null}
			{atHome ? (
				<HomePage
					locale={locale}
					drives={drives}
					known={known}
					bookmarks={bookmarks}
					recent={recent}
					menuSettings={menuSettings}
					onNavigate={navigate}
					onRenameQuickAccess={(id, label) => onRenameQuickAccess?.(id, label)}
					onReorderQuickAccess={(from, to) => onReorderQuickAccess?.(from, to)}
					onHideQuickAccess={id => onHideQuickAccess?.(id)}
					onOpenNewTab={onOpenNewTab}
					onOpenOtherPane={onOpenOtherPane}
					onAddBookmark={onAddBookmark}
					onCustomizeMenu={onCustomizeMenu}
					onToast={onToast}
				/>
			) : atRecycle ? (
				<RecycleBinView
					locale={locale}
					reloadToken={reloadToken}
					onToast={onToast}
				/>
			) : searchActive ? (
				<SearchResultsPanel
					locale={locale}
					query={searchQuery.trim()}
					rootPath={path}
					entries={visible}
					selected={selected}
					showExtensions={showExtensions}
					searching={searching}
					truncated={truncated}
					cancelled={searchCancelled}
					typeFilter={searchTypeFilter}
					onTypeFilterChange={setSearchTypeFilter}
					onSelect={onClick}
					onOpen={entry => void openEntry(entry)}
					onOpenContaining={entry => void openContaining(entry)}
					onCancelSearch={cancelActiveSearch}
					onClearSearch={() => onClearSearch?.()}
					onContextMenu={(entry, e) => {
						e.preventDefault()
						if (!selected.has(entry.path)) setSelected(new Set([entry.path]))
						setMenu({
							x: e.clientX,
							y: e.clientY,
							path: entry.path,
							isDir: entry.isDir,
						})
					}}
				/>
			) : viewMode === 'columns' ? (
				<ColumnsView
					locale={locale}
					rootPath={path}
					showHidden={showHidden}
					showExtensions={showExtensions}
					selected={selected}
					tagDefs={tagDefs}
					tagMap={tagMap}
					reloadToken={reloadToken}
					sort={sort}
					onSelect={onClick}
					onOpenFile={entry => void openEntry(entry)}
					onNavigateRoot={navigate}
					onContextMenu={(entry, e) => {
						e.preventDefault()
						if (!selected.has(entry.path)) setSelected(new Set([entry.path]))
						setMenu({
							x: e.clientX,
							y: e.clientY,
							path: entry.path,
							isDir: entry.isDir,
						})
					}}
				/>
			) : (
				<FileList
					ref={fileListRef}
					locale={locale}
					entries={visible}
					selected={selected}
					viewMode={viewMode}
					sort={sort}
					renaming={renaming}
					renameValue={renameValue}
					dropTarget={dropTarget}
					tagDefs={tagDefs}
					tagMap={tagMap}
					folderSizes={folderSizes}
					showFolderSizes={showFolderSizes}
					showExtensions={showExtensions}
					onSort={toggleSort}
					onRenameValue={setRenameValue}
					onCommitRename={() => void commitRename()}
					onCancelRename={() => setRenaming(null)}
					onClick={onClick}
					onDoubleClick={entry => void openEntry(entry)}
					onContextMenu={(entry, e) => {
						e.preventDefault()
						if (!selected.has(entry.path)) setSelected(new Set([entry.path]))
						setMenu({
							x: e.clientX,
							y: e.clientY,
							path: entry.path,
							isDir: entry.isDir,
						})
					}}
					onDragStart={onDragStart}
					onDragOverEntry={onDragOverEntry}
					onDragLeaveEntry={onDragLeaveEntry}
					onDropOnEntry={onDropOnEntry}
					onDragOverPane={onDragOverPane}
					onDropOnPane={onDropOnPane}
				/>
			)}
			<StatusBar
				locale={locale}
				itemCount={atVirtual ? 0 : visible.length}
				selectedCount={selected.size}
				path={path}
				searchActive={searchActive}
				truncated={truncated}
				lastWatchUpdate={lastWatchUpdate}
			/>
			<ContextMenu
				locale={locale}
				menu={menu}
				canPaste={!atVirtual}
				dualPane={dualPane}
				hasSelection={selected.size > 0 || (!!menu?.path && !atVirtual)}
				isArchive={isZipPath(menu?.path ?? null)}
				tagDefs={tagDefs}
				activeTagIds={menu?.path ? (tagMap[menu.path] ?? []) : []}
				menuSettings={menuSettings}
				onClose={() => setMenu(null)}
				onOpenWith={app => {
					if (!menu?.path) return
					if (app.id === 'involvex-term' && menu.isDir) {
						void api
							.openTerminal(menu.path, toolPaths.terminal || null)
							.catch(e => onToast(String(e)))
					} else {
						void api
							.openWith(menu.path, app.program, app.args)
							.catch(e => onToast(String(e)))
					}
					setMenu(null)
				}}
				onToggleTag={tagId => {
					const paths =
						selected.size > 0 ? [...selected] : menu?.path ? [menu.path] : []
					if (paths.length > 0) onToggleTag(paths, tagId)
				}}
				onUpdateTag={onUpdateTag}
				onAction={(action: BuiltinMenuAction) => {
					const entry =
						visible.find(x => x.path === menu?.path) ??
						entries.find(x => x.path === menu?.path)
					switch (action) {
						case 'open':
							if (entry) void openEntry(entry)
							else if (menu?.path && menu.isDir) navigate(menu.path)
							break
						case 'openSystem':
							if (menu?.path)
								void api.openPath(menu.path).catch(e => onToast(String(e)))
							break
						case 'openNewTab':
							if (menu?.path && menu.isDir) onOpenNewTab(menu.path)
							break
						case 'openNewWindow':
							if (menu?.path)
								void api
									.openInNewWindow(menu.path)
									.catch(e => onToast(String(e)))
							break
						case 'openOtherPane':
							if (menu?.path && menu.isDir) onOpenOtherPane(menu.path)
							break
						case 'openTerminal': {
							const dir =
								menu?.path && menu.isDir ? menu.path : !atVirtual ? path : null
							if (dir) {
								void api
									.openTerminal(dir, toolPaths.terminal || null)
									.catch(e => {
										const msg = String(e)
										onToast(
											/not found|No terminal/i.test(msg)
												? t('terminalMissing', locale)
												: msg,
										)
									})
							}
							break
						}
						case 'peek':
							if (menu?.path && !menu.isDir) {
								void api
									.openPeek(menu.path, toolPaths.peek || null)
									.catch(() => onToast(t('peekUnavailable', locale)))
							}
							break
						case 'whoIsLocking': {
							const paths =
								selected.size > 0
									? [...selected]
									: menu?.path
										? [menu.path]
										: []
							if (paths.length > 0) setLocksmithPaths(paths)
							break
						}
						case 'hideQuickAccess':
						case 'removeBookmark':
							break
						case 'addBookmark':
							if (menu?.path && menu.isDir) {
								onAddBookmark(menu.path, pathBasename(menu.path) || menu.path)
							}
							break
						case 'copyPath':
							if (menu?.path) {
								void navigator.clipboard.writeText(menu.path).then(
									() => onToast(t('pathCopied', locale)),
									e => onToast(String(e)),
								)
							}
							break
						case 'copy':
							setClip('copy', [...selected])
							break
						case 'cut':
							setClip('cut', [...selected])
							break
						case 'paste':
							void doPaste()
							break
						case 'newFolder':
							void doNewFolder()
							break
						case 'newFile':
							void doNewFile()
							break
						case 'rename':
							startRename()
							setMenu(null)
							return
						case 'delete':
							void doDelete()
							break
						case 'deletePermanent':
							void doDeletePermanent()
							break
						case 'selectAll':
							setSelected(new Set(visible.map(x => x.path)))
							break
						case 'invertSelection':
							setSelected(prev => {
								const next = new Set<string>()
								for (const x of visible) if (!prev.has(x.path)) next.add(x.path)
								return next
							})
							break
						case 'properties':
							if (entry) setPropsEntry(entry)
							break
						case 'extractHere':
							void doExtract(false)
							break
						case 'extractTo':
							void doExtract(true)
							break
						case 'compressZip':
							void doCompress()
							break
						case 'customizeMenu':
							onCustomizeMenu()
							break
						default:
							break
					}
					setMenu(null)
				}}
			/>
			{propsEntry && (
				<PropertiesModal
					locale={locale}
					entry={propsEntry}
					onClose={() => setPropsEntry(null)}
				/>
			)}
			{locksmithPaths && (
				<LocksmithModal
					locale={locale}
					paths={locksmithPaths}
					exe={toolPaths.fileLocksmith || undefined}
					onClose={() => setLocksmithPaths(null)}
					onToast={onToast}
				/>
			)}
			{conflictPrompt && (
				<TransferConflictModal
					locale={locale}
					info={conflictPrompt}
					onDecide={decision => {
						const resolve = conflictResolveRef.current
						conflictResolveRef.current = null
						setConflictPrompt(null)
						resolve?.(decision)
					}}
				/>
			)}
		</div>
	)
}
