import { runRelease } from './publish-release.mjs'

const baseVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-beta\.[1-9]\d*)?$/

function latestIsNewer(latest, target) {
  if (!latest) return false
  const match = /^(\d+)\.(\d+)\.(\d+)(?:$|[-+])/.exec(latest)
  if (!match) throw new Error('无法识别 npm 的 latest 版本')
  const latestParts = match.slice(1)
  const targetParts = target.split('.')
  for (let index = 0; index < targetParts.length; index++) {
    const difference = BigInt(latestParts[index]) - BigInt(targetParts[index])
    if (difference !== 0n) return difference > 0n
  }
  return false
}

export function planProdRelease(current, { versions, tags }) {
  const match = baseVersion.exec(current)
  if (!match) throw new Error('package.json 的版本必须为 x.y.z 或 x.y.z-beta.N，且 N 从 1 开始')
  const version = match.slice(1).join('.')

  if (Object.hasOwn(versions, version)) {
    if (tags.latest === version) return { version, alreadyPublished: true }
    throw new Error(`npm 已存在正式版 ${version}，但 latest 指向其他版本，请核对后再发布`)
  }
  if (latestIsNewer(tags.latest, version)) {
    throw new Error(`npm 的 latest 已指向更高的版本 ${tags.latest}，请先更新 package.json 的版本`)
  }
  return { version, alreadyPublished: false }
}

runRelease(import.meta.url, { commandName: 'publish-prod', tag: 'latest', plan: planProdRelease })
