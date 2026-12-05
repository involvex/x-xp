import type {TagMap} from '../types/fs'

function sepAfter(path: string): string {
	return path.includes('/') ? '/' : '\\'
}

/**
 * Remap tag keys when paths rename/move. Updates the exact path and any
 * descendants (folder moves) using case-insensitive Windows path matching.
 */
export function remapTagPaths(
	map: TagMap,
	pairs: {from: string; to: string}[],
): TagMap {
	if (pairs.length === 0) return map
	let next: TagMap = map
	let changed = false
	for (const {from, to} of pairs) {
		if (!from || !to || from === to) continue
		const fromNorm = from.replace(/[\\/]+$/, '')
		const toNorm = to.replace(/[\\/]+$/, '')
		if (!fromNorm || fromNorm.toLowerCase() === toNorm.toLowerCase()) continue

		const fromLower = fromNorm.toLowerCase()
		const remapped: TagMap = {}
		for (const [path, tags] of Object.entries(next)) {
			const pathLower = path.toLowerCase()
			if (pathLower === fromLower) {
				remapped[toNorm] = tags
				changed = true
				continue
			}
			const childPrefix = fromLower + sepAfter(path)
			if (pathLower.startsWith(childPrefix)) {
				remapped[toNorm + path.slice(fromNorm.length)] = tags
				changed = true
				continue
			}
			remapped[path] = tags
		}
		next = remapped
	}
	return changed ? next : map
}
