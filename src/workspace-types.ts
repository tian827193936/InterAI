// Paths use forward slashes and are always relative to a single authorized project.
export type WorkspaceQuery =
  | { kind: 'tree'; path: string; offset?: number }
  | { kind: 'file'; path: string }
  | { kind: 'status' }
  | { kind: 'diff'; path: string; staged: boolean }

export type FileEntry = { name: string; directory: boolean; size?: number }
export type FileTree = { kind: 'tree'; path: string; entries: FileEntry[]; next?: number; partial?: boolean }
export type FileView = { kind: 'file'; path: string; text: string; size: number; truncated: boolean }
// index and worktree are porcelain XY codes. A space denotes no change.
export type GitChange = { path: string; index: string; worktree: string; from?: string }
export type GitStatus = { kind: 'status'; branch: string; changes: GitChange[]; partial: boolean }
export type GitDiff = { kind: 'diff'; path: string; staged: boolean; text: string; truncated: boolean }
export type WorkspaceResult = FileTree | FileView | GitStatus | GitDiff

// Only explicit user-facing failures may cross the transport boundary.
export class WorkspaceError extends Error {}
