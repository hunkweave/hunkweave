export interface FileLeafNode<T> {
  kind: "file";
  id: string;
  name: string;
  repoId: string;
  relPath: string;
  item: T;
}

export interface FolderNode<T> {
  kind: "folder";
  id: string;
  name: string;
  repoId: string;
  dirPath: string;
  isRepoRoot: boolean;
  children: Array<FileTreeNode<T>>;
  files: T[];
}

export type FileTreeNode<T> = FolderNode<T> | FileLeafNode<T>;

interface MutableFolder<T> {
  id: string;
  name: string;
  repoId: string;
  dirPath: string;
  isRepoRoot: boolean;
  folders: Map<string, MutableFolder<T>>;
  leaves: Array<FileLeafNode<T>>;
}

function makeFolder<T>(
  id: string,
  name: string,
  repoId: string,
  dirPath: string,
  isRepoRoot = false
): MutableFolder<T> {
  return { id, name, repoId, dirPath, isRepoRoot, folders: new Map(), leaves: [] };
}

function finalizeFolder<T>(mutable: MutableFolder<T>): FolderNode<T> {
  const folderChildren: Array<FolderNode<T>> = [];
  for (const child of mutable.folders.values()) {
    folderChildren.push(finalizeFolder(child));
  }
  folderChildren.sort((a, b) => a.name.localeCompare(b.name));
  const leafChildren = [...mutable.leaves].sort((a, b) => a.name.localeCompare(b.name));

  let node: FolderNode<T> = {
    kind: "folder",
    id: mutable.id,
    name: mutable.name,
    repoId: mutable.repoId,
    dirPath: mutable.dirPath,
    isRepoRoot: mutable.isRepoRoot,
    children: [...folderChildren, ...leafChildren],
    files: [
      ...folderChildren.flatMap((c) => c.files),
      ...leafChildren.map((l) => l.item),
    ],
  };

  // Compact single-child directory chains (VS Code compactFolders), stopping at repo roots.
  while (
    !node.isRepoRoot &&
    node.children.length === 1 &&
    node.children[0].kind === "folder"
  ) {
    const only = node.children[0];
    node = {
      ...only,
      name: `${node.name}/${only.name}`,
    };
  }
  return node;
}

/**
 * Builds an IDE-style Explorer tree from a flat file list, compacting single-child directories.
 */
export function buildFileTree<T>(
  items: T[],
  getRepoId: (item: T) => string,
  getRelPath: (item: T) => string,
  multiRepo: boolean
): Array<FileTreeNode<T>> {
  const virtualRoot = makeFolder<T>("__root__", "", "", "", true);

  for (const item of items) {
    const repoId = getRepoId(item);
    const relPath = getRelPath(item);
    const parts = relPath.split("/").filter(Boolean);
    const fileName = parts.pop() ?? relPath;

    let cursor = virtualRoot;
    if (multiRepo) {
      let repoFolder = cursor.folders.get(repoId);
      if (!repoFolder) {
        repoFolder = makeFolder<T>(`repo:${repoId}`, repoId, repoId, "", true);
        cursor.folders.set(repoId, repoFolder);
      }
      cursor = repoFolder;
    }

    let runningDir = "";
    for (const seg of parts) {
      runningDir = runningDir ? `${runningDir}/${seg}` : seg;
      let next = cursor.folders.get(seg);
      if (!next) {
        next = makeFolder<T>(`dir:${repoId}:${runningDir}`, seg, repoId, runningDir, false);
        cursor.folders.set(seg, next);
      }
      cursor = next;
    }

    cursor.leaves.push({
      kind: "file",
      id: `file:${repoId}:${relPath}`,
      name: fileName,
      repoId,
      relPath,
      item,
    });
  }

  return finalizeFolder(virtualRoot).children;
}
