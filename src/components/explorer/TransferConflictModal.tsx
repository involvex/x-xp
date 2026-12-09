import {useState} from 'react'
import {t, type Locale} from '../../lib/i18n'
import type {
	ConflictAction,
	ConflictPromptInfo,
} from '../../lib/transferConflicts'

interface TransferConflictModalProps {
	locale: Locale
	info: ConflictPromptInfo
	onDecide: (
		decision: {action: ConflictAction; applyToRemaining: boolean} | null,
	) => void
}

export function TransferConflictModal({
	locale,
	info,
	onDecide,
}: TransferConflictModalProps) {
	const L = (key: Parameters<typeof t>[0]) => t(key, locale)
	const [applyToRemaining, setApplyToRemaining] = useState(false)
	const message = L('conflictMessage').replace('{name}', info.name)
	const applyLabel = L('conflictApplyRemaining').replace(
		'{count}',
		String(info.remaining),
	)

	const choose = (action: ConflictAction) => {
		onDecide({
			action,
			applyToRemaining: applyToRemaining && info.remaining > 0,
		})
	}

	return (
		<div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/60 p-4">
			<div
				className="flex w-full max-w-md flex-col rounded border border-[var(--xp-border)] bg-[var(--xp-panel)] shadow-xl"
				role="dialog"
				aria-label={L('conflictTitle')}
			>
				<div className="border-b border-[var(--xp-border)] px-4 py-3">
					<h2 className="text-base font-semibold text-white">
						{L('conflictTitle')}
					</h2>
				</div>
				<div className="flex flex-col gap-3 px-4 py-4 text-sm">
					<p className="text-[var(--xp-fg-dim)]">{message}</p>
					<p
						className="truncate text-xs opacity-50"
						title={info.destPath}
					>
						{info.destPath}
					</p>
					{info.remaining > 0 && (
						<label className="flex items-center gap-2 text-sm opacity-80">
							<input
								type="checkbox"
								checked={applyToRemaining}
								onChange={e => setApplyToRemaining(e.target.checked)}
							/>
							<span>{applyLabel}</span>
						</label>
					)}
				</div>
				<div className="flex flex-wrap justify-end gap-2 border-t border-[var(--xp-border)] px-4 py-3">
					<button
						type="button"
						className="rounded bg-[var(--xp-hover)] px-2.5 py-1.5 text-sm hover:bg-[var(--xp-select)]"
						onClick={() => onDecide(null)}
					>
						{L('cancel')}
					</button>
					<button
						type="button"
						className="rounded bg-[var(--xp-hover)] px-2.5 py-1.5 text-sm hover:bg-[var(--xp-select)]"
						onClick={() => choose('skip')}
					>
						{L('conflictSkip')}
					</button>
					<button
						type="button"
						className="rounded bg-[var(--xp-hover)] px-2.5 py-1.5 text-sm hover:bg-[var(--xp-select)]"
						onClick={() => choose('keepBoth')}
					>
						{L('conflictKeepBoth')}
					</button>
					<button
						type="button"
						className="rounded bg-[var(--xp-hover)] px-2.5 py-1.5 text-sm text-[var(--xp-danger)] hover:bg-[var(--xp-select)]"
						onClick={() => choose('replace')}
					>
						{L('conflictReplace')}
					</button>
				</div>
			</div>
		</div>
	)
}
