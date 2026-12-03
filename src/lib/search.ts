import {listen, type UnlistenFn} from '@tauri-apps/api/event'
import type {FileEntry} from '../types/fs'

export type SearchTypeFilter =
	'all' | 'folders' | 'files' | 'images' | 'documents' | 'archives' | 'code'

export const SEARCH_TYPE_FILTERS: SearchTypeFilter[] = [
	'all',
	'folders',
	'files',
	'images',
	'documents',
	'archives',
	'code',
]

export interface SearchHitsBatch {
	jobId: string
	entries: FileEntry[]
}

export function listenSearchHits(
	handler: (batch: SearchHitsBatch) => void,
): Promise<UnlistenFn> {
	return listen<SearchHitsBatch>('search-hits', event => {
		handler(event.payload)
	})
}
