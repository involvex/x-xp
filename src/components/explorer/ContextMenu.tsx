import {useEffect, useMemo, useState} from 'react'
import {
	actionLabelKey,
	matchesTarget,
	SIDEBAR_MENU_ACTIONS,
	type BuiltinMenuAction,
	type ContextMenuItemConfig,
	type ContextMenuSettings,
	type OpenWithApp,
} from '../../lib/contextMenuConfig'
import {t, type Locale, type MessageKey} from '../../lib/i18n'
import type {TagDef} from '../../types/fs'

export type SidebarMenuKind =
	'home' | 'quick' | 'drive' | 'recycle' | 'bookmark'

export interface ContextMenuState {
	x: number
	y: number
	path: string | null
	isDir: boolean
	/** When set, menu is filtered for sidebar / home shortcut items. */
	sidebar?: {
		kind: SidebarMenuKind
		id?: string
	}
}

interface ContextMenuProps {
	locale: Locale
	menu: ContextMenuState | null
	canPaste: boolean
	dualPane: boolean
	hasSelection: boolean
	isArchive: boolean
	tagDefs: TagDef[]
	activeTagIds: string[]
	menuSettings: ContextMenuSettings
	onAction: (action: BuiltinMenuAction) => void
	onOpenWith: (app: OpenWithApp) => void
	onToggleTag: (tagId: string) => void
	onUpdateTag?: (tag: TagDef) => void
	onClose: () => void
}

type FlyoutId = 'openWith' | 'tags' | null

function buildSidebarRows(
	visibleItems: ContextMenuItemConfig[],
	kind: SidebarMenuKind,
): ContextMenuItemConfig[] {
	const base = visibleItems.filter(i => {
		if (i.action === 'separator') return true
		if (i.action.startsWith('ow:')) return true
		return SIDEBAR_MENU_ACTIONS.has(i.action as BuiltinMenuAction)
	})
	const extras: ContextMenuItemConfig[] = []
	if (kind === 'quick') {
		extras.push(
			{id: 'sb-rename', action: 'rename', enabled: true, when: 'dir'},
			{
				id: 'sb-hide-qa',
				action: 'hideQuickAccess',
				enabled: true,
				when: 'dir',
			},
		)
	} else if (kind === 'bookmark') {
		extras.push(
			{id: 'sb-rename', action: 'rename', enabled: true, when: 'dir'},
			{
				id: 'sb-remove-bm',
				action: 'removeBookmark',
				enabled: true,
				when: 'dir',
			},
		)
	}
	if (extras.length === 0) return base
	const withoutDup = base.filter(
		i =>
			i.action !== 'rename' &&
			i.action !== 'hideQuickAccess' &&
			i.action !== 'removeBookmark',
	)
	const customizeIdx = withoutDup.findIndex(i => i.action === 'customizeMenu')
	const sep: ContextMenuItemConfig = {
		id: 'sb-sep-extra',
		action: 'separator',
		enabled: true,
		when: 'any',
	}
	if (customizeIdx >= 0) {
		return [
			...withoutDup.slice(0, customizeIdx),
			sep,
			...extras,
			...withoutDup.slice(customizeIdx),
		]
	}
	return [...withoutDup, sep, ...extras]
}

export function ContextMenu({
	locale,
	menu,
	canPaste,
	hasSelection,
	isArchive,
	tagDefs,
	activeTagIds,
	menuSettings,
	onAction,
	onOpenWith,
	onToggleTag,
	onUpdateTag,
	onClose,
}: ContextMenuProps) {
	const [flyout, setFlyout] = useState<FlyoutId>(null)
	const [editingTagId, setEditingTagId] = useState<string | null>(null)
	const [editName, setEditName] = useState('')
	const [editColor, setEditColor] = useState('#22c55e')
	const L = (key: MessageKey) => t(key, locale)

	const ctx = useMemo(
		() => ({
			hasPath: !!menu?.path,
			isDir: !!menu?.isDir,
			isArchive,
			hasSelection,
		}),
		[menu, isArchive, hasSelection],
	)

	const visibleItems = useMemo(
		() =>
			menuSettings.items.filter(i => i.enabled && matchesTarget(i.when, ctx)),
		[menuSettings.items, ctx],
	)

	const rows = useMemo(() => {
		if (!menu?.sidebar) return visibleItems
		return buildSidebarRows(visibleItems, menu.sidebar.kind)
	}, [menu?.sidebar, visibleItems])

	useEffect(() => {
		setFlyout(null)
		setEditingTagId(null)
	}, [menu?.x, menu?.y, menu?.path])

	useEffect(() => {
		if (!menu) return
		const onKey = (e: KeyboardEvent) => {
			if (e.key !== 'Escape') return
			e.preventDefault()
			e.stopPropagation()
			onClose()
		}
		window.addEventListener('keydown', onKey, true)
		return () => window.removeEventListener('keydown', onKey, true)
	}, [menu, onClose])

	if (!menu) return null

	const item =
		'block w-full px-3 py-1.5 text-left text-sm hover:bg-[var(--xp-hover)] disabled:opacity-40'
	const rowCls = item
	const nestedCls =
		'block w-full px-3 py-1.5 pl-7 text-left text-sm hover:bg-[var(--xp-hover)]'

	const openWithApps = menuSettings.openWith.filter(a => {
		if (!a.enabled) return false
		if (!menu.path) return false
		if (a.targets === 'both') return true
		if (a.targets === 'dir') return menu.isDir
		return !menu.isDir
	})

	const sidebar = menu.sidebar
	const isSidebar = !!sidebar

	const run = (action: BuiltinMenuAction) => {
		if (action === 'paste' && !canPaste) return
		onAction(action)
	}

	const openSection = (id: FlyoutId) => {
		setFlyout(prev => (prev === id ? null : id))
	}

	/** Clamp so the menu stays on-screen. */
	const maxLeft =
		typeof window !== 'undefined' ? window.innerWidth - 240 : menu.x
	const maxTop =
		typeof window !== 'undefined' ? window.innerHeight - 80 : menu.y
	const left = Math.max(8, Math.min(menu.x, maxLeft))
	const top = Math.max(8, Math.min(menu.y, maxTop))

	return (
		<>
			<div
				className="fixed inset-0 z-40"
				onClick={onClose}
				onContextMenu={e => {
					e.preventDefault()
					onClose()
				}}
			/>
			<div
				className="fixed z-50 max-h-[min(80vh,520px)] min-w-[240px] overflow-auto rounded border border-[var(--xp-border)] bg-[var(--xp-panel)] py-1 shadow-xl"
				style={{left, top}}
				role="menu"
			>
				{rows.map((cfg, idx) => {
					if (cfg.action === 'separator') {
						const prev = rows[idx - 1]
						const next = rows[idx + 1]
						if (!prev || !next || prev.action === 'separator') return null
						return (
							<hr
								key={cfg.id}
								className="my-1 border-[var(--xp-border)]"
							/>
						)
					}

					if (cfg.action === 'openWith') {
						if (openWithApps.length === 0) return null
						const open = flyout === 'openWith'
						return (
							<div
								key={cfg.id}
								className="border-b border-transparent"
							>
								<button
									type="button"
									className={`${rowCls} flex items-center justify-between ${open ? 'bg-[var(--xp-hover)]' : ''}`}
									aria-expanded={open}
									onClick={() => openSection('openWith')}
								>
									<span>{L('openWith')}</span>
									<span className="opacity-50">{open ? '▾' : '▸'}</span>
								</button>
								{open && (
									<div
										className="border-y border-[var(--xp-border)] bg-[var(--xp-bg)] py-0.5"
										role="group"
									>
										{openWithApps.map(app => (
											<button
												key={app.id}
												type="button"
												className={nestedCls}
												onClick={() => onOpenWith(app)}
											>
												{app.label}
											</button>
										))}
									</div>
								)}
							</div>
						)
					}

					if (cfg.action === 'tags') {
						if (isSidebar) return null
						const open = flyout === 'tags'
						return (
							<div key={cfg.id}>
								<button
									type="button"
									className={`${rowCls} flex items-center justify-between ${open ? 'bg-[var(--xp-hover)]' : ''}`}
									aria-expanded={open}
									onClick={() => openSection('tags')}
								>
									<span>{L('tags')}</span>
									<span className="opacity-50">{open ? '▾' : '▸'}</span>
								</button>
								{open && (
									<div
										className="border-y border-[var(--xp-border)] bg-[var(--xp-bg)] py-0.5"
										role="group"
									>
										{tagDefs.length === 0 ? (
											<div className="px-3 py-1.5 pl-7 text-xs opacity-40">
												—
											</div>
										) : (
											tagDefs.map(tag => {
												const on = activeTagIds.includes(tag.id)
												if (editingTagId === tag.id) {
													return (
														<div
															key={tag.id}
															className="flex items-center gap-1 px-3 py-1 pl-7"
															onClick={e => e.stopPropagation()}
														>
															<input
																type="color"
																value={editColor}
																onChange={e => setEditColor(e.target.value)}
																className="h-6 w-6 cursor-pointer rounded border-0 bg-transparent"
																title={L('tagColor')}
															/>
															<input
																autoFocus
																value={editName}
																onChange={e => setEditName(e.target.value)}
																onKeyDown={e => {
																	if (e.key === 'Enter') {
																		const name = editName.trim()
																		if (name && onUpdateTag) {
																			onUpdateTag({
																				...tag,
																				name,
																				color: editColor,
																			})
																		}
																		setEditingTagId(null)
																	}
																	if (e.key === 'Escape') setEditingTagId(null)
																}}
																className="min-w-0 flex-1 rounded border border-[var(--xp-border)] bg-[var(--xp-panel)] px-1.5 py-0.5 text-sm"
															/>
															<button
																type="button"
																className="rounded px-1.5 text-xs hover:bg-[var(--xp-hover)]"
																onClick={() => {
																	const name = editName.trim()
																	if (name && onUpdateTag) {
																		onUpdateTag({
																			...tag,
																			name,
																			color: editColor,
																		})
																	}
																	setEditingTagId(null)
																}}
															>
																✓
															</button>
														</div>
													)
												}
												return (
													<div
														key={tag.id}
														className="flex items-center gap-0.5 pr-1"
													>
														<button
															type="button"
															className={`${nestedCls} flex-1`}
															onClick={() => onToggleTag(tag.id)}
														>
															<span
																className="mr-2 inline-block h-2.5 w-2.5 rounded-full"
																style={{background: tag.color}}
															/>
															{on ? '✓ ' : ''}
															{tag.name}
														</button>
														{onUpdateTag ? (
															<button
																type="button"
																className="rounded px-1 text-xs opacity-50 hover:bg-[var(--xp-hover)] hover:opacity-100"
																title={L('editTag')}
																onClick={e => {
																	e.stopPropagation()
																	setEditingTagId(tag.id)
																	setEditName(tag.name)
																	setEditColor(tag.color)
																}}
															>
																✎
															</button>
														) : null}
														{on ? (
															<button
																type="button"
																className="rounded px-1 text-xs opacity-50 hover:bg-[var(--xp-hover)] hover:opacity-100"
																title={L('removeTag')}
																onClick={e => {
																	e.stopPropagation()
																	onToggleTag(tag.id)
																}}
															>
																×
															</button>
														) : null}
													</div>
												)
											})
										)}
									</div>
								)}
							</div>
						)
					}

					if (cfg.action.startsWith('ow:')) {
						const appId = cfg.action.slice(3)
						const app = menuSettings.openWith.find(a => a.id === appId)
						if (!app || !app.enabled) return null
						if (app.targets === 'dir' && !menu.isDir) return null
						if (app.targets === 'file' && menu.isDir) return null
						return (
							<button
								key={cfg.id}
								type="button"
								className={rowCls}
								onClick={() => {
									setFlyout(null)
									onOpenWith(app)
								}}
							>
								{app.label}
							</button>
						)
					}

					const action = cfg.action as BuiltinMenuAction
					if (
						action === 'rename' &&
						isSidebar &&
						sidebar?.kind !== 'quick' &&
						sidebar?.kind !== 'bookmark'
					)
						return null
					if (action === 'hideQuickAccess' && sidebar?.kind !== 'quick')
						return null
					if (action === 'removeBookmark' && sidebar?.kind !== 'bookmark')
						return null
					if (
						action === 'addBookmark' &&
						isSidebar &&
						(sidebar?.kind === 'bookmark' || sidebar?.kind === 'quick')
					)
						return null
					if (
						(action === 'properties' || action === 'openSystem') &&
						isSidebar &&
						(sidebar?.kind === 'home' || sidebar?.kind === 'recycle')
					)
						return null
					const labelKey = actionLabelKey(action)
					if (!labelKey) return null
					const disabled = action === 'paste' && !canPaste

					return (
						<button
							key={cfg.id}
							type="button"
							className={`${rowCls} ${action === 'delete' || action === 'deletePermanent' ? 'text-[var(--xp-danger)]' : ''}`}
							disabled={disabled}
							onClick={() => {
								setFlyout(null)
								run(action)
							}}
						>
							{L(labelKey as MessageKey)}
						</button>
					)
				})}
			</div>
		</>
	)
}
