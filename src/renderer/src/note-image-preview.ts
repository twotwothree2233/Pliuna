import { translate } from './i18n'
import { fadeDialog } from './dialog-motion'

export function previewImage(source: HTMLImageElement, restore?: () => void) {
  if (!source.naturalWidth) return
  const dialog = document.createElement('dialog')
  dialog.className = 'note-lightbox'
  dialog.setAttribute('role', 'dialog')
  dialog.setAttribute('aria-label', translate('图片预览'))
  const stage = document.createElement('div')
  stage.className = 'note-lightbox-stage'
  const image = new Image()
  image.src = source.src
  image.alt = source.alt
  image.draggable = false
  stage.append(image)
  const tools = document.createElement('div')
  tools.className = 'note-lightbox-tools'
  dialog.append(stage, tools)
  let scale = 1, fitted = true
  const fit = () => Math.min(stage.clientWidth / source.naturalWidth, stage.clientHeight / source.naturalHeight)
  const min = () => Math.min(0.1, fit())
  const max = () => Math.max(8, fit())
  function zoom(next: number, centerX = stage.clientWidth / 2, centerY = stage.clientHeight / 2, fitting = false) {
    const bounds = image.getBoundingClientRect()
    const area = stage.getBoundingClientRect()
    const posX = (centerX + area.left - bounds.left) / scale
    const posY = (centerY + area.top - bounds.top) / scale
    fitted = fitting
    scale = Math.max(min(), Math.min(max(), next))
    image.style.width = `${source.naturalWidth * scale}px`
    image.style.height = `${source.naturalHeight * scale}px`
    stage.scrollLeft = posX * scale - centerX
    stage.scrollTop = posY * scale - centerY
    stage.dataset.pan = String(scale > fit() + 0.001)
    percent.textContent = `${Math.round(scale * 100)}%`
    smaller.disabled = scale <= min()
    larger.disabled = scale >= max()
  }
  function control(label: string, text: string, run: () => void) {
    const button = document.createElement('button')
    button.type = 'button'
    button.title = translate(label)
    button.setAttribute('aria-label', button.title)
    button.textContent = text
    button.onclick = run
    tools.append(button)
    return button
  }
  const smaller = control('缩小', '−', () => zoom(scale / 1.25))
  const percent = control('原始大小', '100%', () => zoom(1))
  const larger = control('放大', '+', () => zoom(scale * 1.25))
  const reset = () => zoom(fit(), undefined, undefined, true)
  control('适应窗口', translate('适应窗口'), reset)
  function dismiss() {
    if (dialog.inert) return
    fadeDialog(dialog, () => dialog.close())
  }
  dialog.oncancel = event => { event.preventDefault(); dismiss() }
  control('关闭预览', '×', dismiss)
  dialog.onkeydown = event => {
    event.stopPropagation()
    if (event.key === '+' || event.key === '=') zoom(scale * 1.25)
    else if (event.key === '-') zoom(scale / 1.25)
    else if (event.key === '0') reset()
    else return
    event.preventDefault()
  }
  dialog.onclick = event => { if (event.target === dialog || event.target === stage) dismiss() }
  image.ondblclick = () => fitted ? zoom(Math.max(1, scale * 2)) : reset()
  stage.addEventListener('wheel', event => {
    event.preventDefault()
    const bounds = stage.getBoundingClientRect()
    zoom(scale * Math.exp(-Math.max(-100, Math.min(100, event.deltaY)) * 0.0025), event.clientX - bounds.left, event.clientY - bounds.top)
  }, { passive: false })
  image.onpointerdown = event => {
    if (event.button !== 0 || stage.dataset.pan !== 'true') return
    image.setPointerCapture(event.pointerId)
    const left = stage.scrollLeft + event.clientX, top = stage.scrollTop + event.clientY
    image.onpointermove = move => {
      stage.scrollLeft = left - move.clientX
      stage.scrollTop = top - move.clientY
    }
    image.onlostpointercapture = () => { image.onpointermove = null }
  }
  const resize = () => fitted ? reset() : zoom(scale)
  window.addEventListener('resize', resize)
  dialog.onclose = () => { window.removeEventListener('resize', resize); dialog.remove(); restore?.() }
  document.body.append(dialog)
  dialog.showModal()
  reset()
}
