const api = 'https://api.github.com/repos/tian827193936/InterAI/releases/latest'

export function releaseChecker(request = fetch) {
  let refreshAfter = 0
  let pending: Promise<string | null> | undefined

  async function load() {
    try {
      // No device identifiers, project details, cookies or tokens leave InterAI.
      const res = await request(api, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'InterAI' },
        redirect: 'error', signal: AbortSignal.timeout(6000)
      })
      if (!res.ok) return null
      const release = await res.json()
      const version = /^v(\d+\.\d+\.\d+)$/.exec(release.tag_name)?.[1]
      if (!version || release.draft || release.prerelease ||
          !release.assets?.some((asset: { name: string }) => asset.name === 'InterAI-' + version + '.apk')) return null
      refreshAfter = Date.now() + 6 * 3600_000
      return version
    } catch { return null }
  }
  return () => {
    if (!pending || Date.now() >= refreshAfter) {
      refreshAfter = Date.now() + 60_000
      pending = load()
    }
    return pending
  }
}

export const latestRelease = releaseChecker()
