import { isAbsolute, normalize, parse, sep } from 'node:path'

export function projectKey(cwd: string) {
  let path = normalize(cwd)
  if (path.endsWith(sep) && path !== parse(path).root) path = path.slice(0, -1)
  // Linux directories accessed through WSL may differ only in case.
  return process.platform === 'win32' && !path.startsWith('\\\\') ? path.toLowerCase() : path
}

export function sameRoot(root: { cwd: string }, cwd: string) {
  return !!cwd && isAbsolute(cwd) && projectKey(root.cwd) === projectKey(cwd)
}
