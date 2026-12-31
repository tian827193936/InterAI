import type { Root } from './projects.ts'
import type { WorkspaceAction } from './protocol.ts'
import { listProjectFiles, readProjectFile, workspaceRootAllowed } from './workspace-files.ts'
import { gitDiff, gitStatus } from './workspace-git.ts'
import { WorkspaceError, type WorkspaceResult } from './workspace-types.ts'

// A device only knows project IDs. The actual root and the grant both come
// from the desktop's current snapshot and cannot be supplied by the phone.
export async function readWorkspace(projects: Root[], action: WorkspaceAction): Promise<WorkspaceResult> {
  const root = projects.find(p => p.id === action.projectId)
  if (!root?.files || !workspaceRootAllowed(root.cwd)) {
    throw new WorkspaceError('此项目未开启文件浏览，请在电脑的「管理项目」中授权。')
  }
  const { query } = action
  switch (query.kind) {
    case 'tree': return listProjectFiles(root.cwd, query.path, query.offset)
    case 'file': return readProjectFile(root.cwd, query.path)
    case 'status': return gitStatus(root.cwd)
    case 'diff': return gitDiff(root.cwd, query.path, query.staged)
  }
}
