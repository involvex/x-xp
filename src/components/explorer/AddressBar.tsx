import {useEffect, useRef, useState} from 'react'
import {t, type Locale} from '../../lib/i18n'
import {
	HOME_PATH,
	isHomePath,
	isRecyclePath,
	isVirtualPath,
	RECYCLE_PATH,
} from '../../lib/paths'

interface AddressBarProps {
	locale: Locale
	path: string
	onNavigate: (path: string) => void
	/** Increment to enter edit mode and focus the path input (Ctrl+L / Alt+D). */
	focusNonce?: number
}

function splitPath(p: string): string[] {
	if (!p) return []
	// Handle Windows paths
	if (p.includes('\\')) {
		const parts = p.split('\\').filter(Boolean)
		// If starts with drive letter like C:
		if (parts.length > 0 && /^[A-Za-z]:$/.test(parts[0])) {
			return parts
		}
		return parts
	}
	if (p === '/') return ['/']
	const parts = p.split('/').filter(Boolean)
	if (p.startsWith('/')) return ['/', ...parts]
	return parts
}

function joinPath(parts: string[], index: number): string {
	if (parts.length === 0) return parts[0] || ''
	// Windows style
	if (parts[0] && /^[A-Za-z]:$/.test(parts[0])) {
		if (index === 0) return parts[0] + '\\'
		return parts.slice(0, index + 1).join('\\')
	}
	if (parts[0] === '/') {
		if (index === 0) return '/'
		return '/' + parts.slice(1, index + 1).join('/')
	}
	return parts.slice(0, index + 1).join('/')
}

function normalizeTypedPath(raw: string): string | null {
	const trimmed = raw.trim()
	if (!trimmed) return null
	const lower = trimmed.toLowerCase()
	if (lower === 'home' || lower === 'home:' || lower === HOME_PATH) {
		return HOME_PATH
	}
	if (
		lower === 'recycle' ||
		lower === 'recycle:' ||
		lower === 'recycle bin' ||
		lower === RECYCLE_PATH
	) {
		return RECYCLE_PATH
	}
	if (isVirtualPath(trimmed)) return null
	return trimmed
}

export function AddressBar({
	locale,
	path,
	onNavigate,
	focusNonce = 0,
}: AddressBarProps) {
	const [editing, setEditing] = useState(false)
	const [value, setValue] = useState(path)
	const inputRef = useRef<HTMLInputElement>(null)
	const lastFocusNonce = useRef(0)
	const L = (key: Parameters<typeof t>[0]) => t(key, locale)
	const virtual = isVirtualPath(path)

	useEffect(() => {
		if (!editing) {
			setValue(virtual ? '' : path)
		}
	}, [path, editing, virtual])

	useEffect(() => {
		if (editing) {
			inputRef.current?.focus()
			inputRef.current?.select()
		}
	}, [editing])

	useEffect(() => {
		if (!focusNonce || focusNonce === lastFocusNonce.current) return
		lastFocusNonce.current = focusNonce
		setValue(virtual ? '' : path)
		setEditing(true)
	}, [focusNonce, path, virtual])

	const parts = virtual ? [] : splitPath(path)
	const virtualLabel = isHomePath(path)
		? L('home')
		: isRecyclePath(path)
			? L('recycleBin')
			: path

	const commit = () => {
		const next = normalizeTypedPath(value)
		if (next) {
			onNavigate(next)
		} else {
			setValue(virtual ? '' : path)
		}
		setEditing(false)
	}

	if (editing) {
		return (
			<div className="flex items-center gap-2 border-b border-[var(--xp-border)] px-3 py-1.5">
				<input
					ref={inputRef}
					className="flex-1 rounded border border-[var(--xp-border)] bg-[var(--xp-bg)] px-2 py-1 text-sm outline-none focus:border-[var(--xp-fg)]"
					value={value}
					placeholder={L('editPath')}
					onChange={e => setValue(e.target.value)}
					onBlur={commit}
					onKeyDown={e => {
						if (e.key === 'Enter') {
							e.preventDefault()
							commit()
						}
						if (e.key === 'Escape') {
							e.preventDefault()
							setValue(virtual ? '' : path)
							setEditing(false)
						}
					}}
				/>
			</div>
		)
	}

	return (
		<div className="flex items-center gap-1 border-b border-[var(--xp-border)] px-3 py-1.5 text-sm overflow-x-auto">
			{virtual ? (
				<span className="rounded px-1.5 py-0.5 opacity-90">{virtualLabel}</span>
			) : (
				parts.map((part, idx) => (
					<div
						key={idx}
						className="flex items-center gap-1"
					>
						<button
							type="button"
							className="rounded px-1.5 py-0.5 hover:bg-[var(--xp-hover)]"
							onClick={() => onNavigate(joinPath(parts, idx))}
						>
							{part === '/' ? '/' : part}
						</button>
						{idx < parts.length - 1 && <span className="opacity-40">›</span>}
					</div>
				))
			)}
			<button
				type="button"
				className="ml-auto rounded px-1.5 py-0.5 opacity-60 hover:bg-[var(--xp-hover)] hover:opacity-100"
				onClick={() => setEditing(true)}
				title={L('editPath')}
			>
				✎
			</button>
		</div>
	)
}
