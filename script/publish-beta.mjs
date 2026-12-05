import { runRelease } from './publish-release.mjs'

export function nextBetaVersion(current, published) {
  const match = /^(\d+\.\d+\.\d+)-beta\.([1-9]\d*)$/.exec(current)
  if (!match) throw new Error('package.json 的版本必须为 x.y.z-beta.N，且 N 从 1 开始')

  const prefix = `${match[1]}-beta.`
  let next = BigInt(match[2])
  for (const version of published) {
    if (!version.startsWith(prefix)) continue
    const suffix = version.slice(prefix.length)
    if (!/^\d+$/.test(suffix)) continue
    const number = BigInt(suffix)
    if (number >= next) next = number + 1n
  }
  return prefix + next
}

runRelease(import.meta.url, {
  commandName: 'publish-beta',
  tag: 'beta',
  preservedTag: 'latest',
  plan: (current, { versions }) => ({ version: nextBetaVersion(current, Object.keys(versions)) }),
})
