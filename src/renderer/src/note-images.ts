import type { HostCapabilities } from '../../shared/types'
import { hostRequest } from './host-request'
import { studyKey, studyWrite } from './study-session'
import { translate } from './i18n'
import { previewImage } from './note-image-preview'

export const imageTypes = 'image/png,image/jpeg,image/webp,image/gif,image/avif'

export async function uploadImages(files: File[], task: string, host: HostCapabilities) {
  const references: string[] = []
  for (const file of files) {
    if (!imageTypes.split(',').includes(file.type)) throw new Error(translate('请选择 PNG、JPEG、WebP、GIF 或 AVIF 图片'))
    const bitmap = await createImageBitmap(file)
    bitmap.close()
    let image_id: string | undefined
    const chunk = 384 * 1024
    for (let offset = 0; offset < file.size; offset += chunk) {
      const data = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onerror = reject
        reader.onload = () => resolve(String(reader.result).split(',')[1]!)
        reader.readAsDataURL(file.slice(offset, offset + chunk))
      })
      const receipt: { image_id: string } = await studyWrite({ type: 'host.learning.note', action: 'image_put', task_id: task,
        ...studyKey(host), ...(image_id ? { image_id } : {}), mime: file.type, part: offset / chunk, data, final: offset + chunk >= file.size })
      image_id = receipt.image_id
    }
    const alt = file.name.replace(/\.[^.]+$/, '').replace(/[\[\]\\|`*<>\r\n]/g, ' ').trim() || translate('图片')
    references.push(`![${alt}](note-image:${image_id})`)
  }
  return references.join('\n')
}

async function loadImage(task: string, image_id: string) {
  const parts: string[] = []
  for (let part = 0; ; part++) {
    const result = await hostRequest<{ data: string; mime: string; final: boolean }>({ type: 'host.learning.note', action: 'image_get', task_id: task, image_id, part })
    parts.push(result.data)
    if (result.final) return `data:${result.mime};base64,${parts.join('')}`
  }
}

export function hydrateImages(element: HTMLElement, task: string, resized?: () => void, restore?: () => void) {
  for (const image of element.querySelectorAll<HTMLImageElement>('img[data-note-image]')) {
    const failed = () => { image.alt = translate('图片加载失败') }
    image.onerror = failed
    image.onload = resized ?? null
    image.tabIndex = 0
    image.setAttribute('role', 'button')
    image.title = translate('图片预览')
    image.onclick = event => {
      event.preventDefault()
      event.stopPropagation()
      previewImage(image, restore)
    }
    image.onkeydown = event => {
      if (event.key !== 'Enter' && event.key !== ' ') return
      event.preventDefault()
      event.stopPropagation()
      previewImage(image, restore)
    }
    void loadImage(task, image.dataset.noteImage!).then(src => { image.src = src }, failed)
  }
}
