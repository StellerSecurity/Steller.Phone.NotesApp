type SyncFolder = { id?: string | null; name?: string; deleted?: boolean; last_modified?: number };

export function resolveFolderReference(id: unknown, name: unknown, folders: SyncFolder[]): { folder_id: string | null; folder: string } {
  return folderResolver(folders)(id, name);
}

/** Build one lookup per snapshot, including deletions and ambiguous names. */
export function folderResolver(folders: Iterable<SyncFolder>) {
  const latest = new Map<string, SyncFolder>();
  for (const folder of folders) {
    if (!folder.id) continue;
    const previous = latest.get(folder.id);
    if (!previous || Number(folder.last_modified || 0) > Number(previous.last_modified || 0)
      || (Number(folder.last_modified || 0) === Number(previous.last_modified || 0) && folder.deleted)) latest.set(folder.id, folder);
  }
  const byName = new Map<string, SyncFolder | null>();
  for (const folder of latest.values()) {
    const key = folder.name?.trim().toLowerCase();
    if (folder.deleted || !key) continue;
    byName.set(key, byName.has(key) ? null : folder);
  }
  return (id: unknown, name: unknown) => {
    const folderId = typeof id === 'string' && id.trim() ? id.trim() : null;
    const folderName = typeof name === 'string' ? name.trim() : '';
    const referenced = folderId ? latest.get(folderId) : undefined;
    if (referenced && !referenced.deleted && referenced.name?.trim()) return { folder_id: folderId, folder: referenced.name.trim() };
    const match = byName.get(folderName.toLowerCase());
    if (match) return { folder_id: match.id!, folder: match.name!.trim() };
    if (referenced?.deleted) return { folder_id: null, folder: '' };
    return { folder_id: folderId, folder: folderName };
  };
}
