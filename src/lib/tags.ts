import type {TagMap} from '../types/fs'

function sepAfter(path: string): string {
	return path.includes('/') ? '/' : '\\'
}

/**
 * Remap tag keys when paths rename/move. Updates the exact path and any
 * descendants (folder moves) using case-insensitive Windows path matching.
 * Pass an empty `to` to clear tags for that path (and descendants).
 */
export function remapTagPaths(
	map: TagMap,
	pairs: {from: string; to: string}[],
): TagMap {
	if (pairs.length === 0) return map
	let next: TagMap = map
	let changed = false
	for (const {from, to} of pairs) {
		if (!from || from === to) continue
		const fromNorm = from.replace(/[\\/]+$/, '')
		if (!fromNorm) continue
		const toNorm = to.replace(/[\\/]+$/, '')
		const clear = !toNorm
		if (!clear && fromNorm.toLowerCase() === toNorm.toLowerCase()) continue

		const fromLower = fromNorm.toLowerCase()
		const remapped: TagMap = {}
		for (const [path, tags] of Object.entries(next)) {
			const pathLower = path.toLowerCase()
			if (pathLower === fromLower) {
				if (!clear) remapped[toNorm] = tags
				changed = true
				continue
			}
			const childPrefix = fromLower + sepAfter(path)
			if (pathLower.startsWith(childPrefix)) {
				if (!clear) remapped[toNorm + path.slice(fromNorm.length)] = tags
				changed = true
				continue
			}
			remapped[path] = tags
		}
		next = remapped
	}
	return changed ? next : map
}
