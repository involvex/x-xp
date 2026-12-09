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

function looksLikeMissingPath(err: unknown): boolean {
	const msg = String(err).toLowerCase()
	return (
		msg.includes('not found') ||
		msg.includes('cannot find') ||
		msg.includes('no such file') ||
		msg.includes('os error 2') ||
		msg.includes('errno 2') ||
		msg.includes('the system cannot find')
	)
}

async function pathExists(path: string): Promise<boolean> {
	try {
		await api.resolvePath(path)
		return true
	} catch (e) {
		if (looksLikeMissingPath(e)) return false
		throw e
	}
}

/** Collect colliding sources that need a user choice before copy/move. */
export async function findTransferConflicts(
	sources: string[],
	destDir: string,
	isMove: boolean,
): Promise<{source: string; name: string; destPath: string}[]> {
	const conflicts: {source: string; name: string; destPath: string}[] = []
	const claimed = new Set<string>()
	for (const source of sources) {
		const name = pathBasename(source)
		if (!name) continue
		const destPath = pathJoin(destDir, name)
		const nameKey = name.toLowerCase()
		// Same-folder move onto itself is a no-op, not a conflict.
		if (isMove && pathsEqual(source, destPath)) continue
		const existsOnDisk = await pathExists(destPath)
		const claimedByEarlier = claimed.has(nameKey)
		if (existsOnDisk || claimedByEarlier) {
			conflicts.push({source, name, destPath})
		}
		// First claim of a free name still occupies the basename for later sources.
		if (!claimedByEarlier) claimed.add(nameKey)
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
	isMove: boolean,
): Promise<Record<string, ConflictAction> | null> {
	const conflicts = await findTransferConflicts(sources, destDir, isMove)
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
