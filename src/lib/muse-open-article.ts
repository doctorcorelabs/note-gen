import { getCurrentFolder, normalizeRelativePath } from '@/lib/path'
import useArticleStore from '@/stores/article'
import { useSidebarStore } from '@/stores/sidebar'

export async function openImportedMuseArticle(relativePath: string): Promise<void> {
  const normalized = normalizeRelativePath(relativePath)
  if (!normalized) return

  const articleStore = useArticleStore.getState()
  const segments = normalized.split('/').filter(Boolean)

  await articleStore.loadFileTree({ skipRemoteSync: true })

  let folder = ''
  for (let index = 0; index < segments.length - 1; index += 1) {
    folder = folder ? `${folder}/${segments[index]}` : segments[index]
    await useArticleStore.getState().loadCollapsibleFiles(folder, {
      skipRemoteSync: true,
      force: true,
    })
  }

  const inTree = getCurrentFolder(normalized, useArticleStore.getState().fileTree)
  if (inTree) {
    await useArticleStore.getState().ensurePathExpanded(normalized)
  }

  await useArticleStore.getState().setActiveFilePath(normalized, false, {
    createIfMissing: false,
    tabOpenMode: 'regular',
  })
  await useSidebarStore.getState().showCenterPanel()
}
