import {api, pathBasename, pathJoin} from './api'

export type ConflictAction = 'replace' | 'skip' | 'keepBoth'

export type ConflictDecision = {
	action: ConflictAction
	applyToRemaining: boolean
}

export type ConflictPromptInfo = {
	name: string
	source: string
	destPath: string
	remaining: number
}

function pathsEqual(a: string, b: string): boolean {
	return (
		a.replace(/[\\/]+$/, '').toLowerCase() ===
		b.replace(/[\\/]+$/, '').toLowerCase()
	)
}

async function pathExists(path: string): Promise<boolean> {
	try {
		await api.resolvePath(path)
		return true
	} catch {
		return false
	}
}

/** Collect colliding sources that need a user choice before copy/move. */
export async function findTransferConflicts(
	sources: string[],
	destDir: string,
): Promise<{source: string; name: string; destPath: string}[]> {
	const conflicts: {source: string; name: string; destPath: string}[] = []
	for (const source of sources) {
		const name = pathBasename(source)
		if (!name) continue
		const destPath = pathJoin(destDir, name)
		// Same-folder move onto itself is a no-op, not a conflict.
		if (pathsEqual(source, destPath)) continue
		if (await pathExists(destPath)) {
			conflicts.push({source, name, destPath})
		}
	}
	return conflicts
}

/**
 * Ask for each conflict. Returns a map of source → action, or null if cancelled.
 * Non-colliding sources are omitted (backend defaults to keepBoth / no-op rename).
 */
export async function resolveTransferConflicts(
	sources: string[],
	destDir: string,
	prompt: (info: ConflictPromptInfo) => Promise<ConflictDecision | null>,
): Promise<Record<string, ConflictAction> | null> {
	const conflicts = await findTransferConflicts(sources, destDir)
	if (conflicts.length === 0) return {}

	const decisions: Record<string, ConflictAction> = {}
	let applyRest: ConflictAction | null = null

	for (let i = 0; i < conflicts.length; i++) {
		const item = conflicts[i]
		if (applyRest) {
			decisions[item.source] = applyRest
			continue
		}
		const remaining = conflicts.length - i - 1
		const decision = await prompt({
			name: item.name,
			source: item.source,
			destPath: item.destPath,
			remaining,
		})
		if (!decision) return null
		decisions[item.source] = decision.action
		if (decision.applyToRemaining && remaining > 0) {
			applyRest = decision.action
		}
	}
	return decisions
}
