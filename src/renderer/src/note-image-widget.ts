import { isolateHistory } from '@codemirror/commands'
import { EditorView, WidgetType } from '@codemirror/view'
import { noteImageReference, renderInlineContentMarkup } from '../../shared/formatted-content'
import { translate } from './i18n'
import { hydrateImages } from './note-images'

export function imageReference(source: string) {
  return noteImageReference.exec(source.slice(source.lastIndexOf('](') + 2, -1))
}

function setSize(root: HTMLElement, width?: number) {
  const image = root.querySelector('img')!
  if (width) image.width = width
  else image.removeAttribute('width')
  const display = Math.round(image.getBoundingClientRect().width)
  root.querySelector('output')!.textContent = `${display} px`
  root.querySelector('.md-image-grip')!.setAttribute('aria-valuenow', String(display))
}

export class NoteImage extends WidgetType {
  constructor(readonly source: string, readonly task: string, readonly block: boolean) { super() }
  eq(other: NoteImage) { return this.source === other.source && this.task === other.task && this.block === other.block }
  updateDOM(root: HTMLElement) {
    const previous = root.dataset.source
    if (!previous || previous.replace(/#width=\d+\)$/, ')') !== this.source.replace(/#width=\d+\)$/, ')')) return false
    root.dataset.source = this.source
    setSize(root, Number(imageReference(this.source)?.[2]))
    return true
  }
  toDOM(view: EditorView) {
    const root = document.createElement(this.block ? 'div' : 'span')
    root.className = 'md-image'
    root.dataset.source = this.source
    const frame = document.createElement('span')
    frame.className = 'md-image-frame'
    frame.innerHTML = renderInlineContentMarkup(this.source, { noteImages: true })
    root.append(frame)
    const image = frame.querySelector('img')
    if (!image) return root
    const tools = document.createElement('span')
    tools.className = 'md-image-tools'
    const output = document.createElement('output')
    const limit = () => Math.max(1, Math.floor((this.block ? root : view.contentDOM).clientWidth))
    const clamp = (width: number) => Math.min(limit(), Math.max(64, Math.round(width)))
    const commit = (width?: number) => {
      if (view.state.readOnly || !root.isConnected) return
      const source = root.dataset.source!
      const insert = source.replace(/(?:#width=\d+)?\)$/, width ? `#width=${width})` : ')')
      if (source === insert) return
      const from = view.posAtDOM(root)
      view.dispatch({ changes: { from, to: from + source.length, insert }, annotations: isolateHistory.of('full'), userEvent: 'input.resize' })
      view.requestMeasure()
    }
    function button(label: string, text: string, run: () => void) {
      const control = document.createElement('button')
      control.type = 'button'
      control.title = translate(label)
      control.setAttribute('aria-label', control.title)
      control.textContent = text
      control.onmousedown = event => event.preventDefault()
      control.onclick = run
      tools.append(control)
    }
    button('缩小图片', '−', () => commit(clamp(image.width * 0.8)))
    tools.append(output)
    button('放大图片', '+', () => commit(clamp(image.width * 1.25)))
    button('恢复默认大小', '↺', () => commit())
    const grip = document.createElement('span')
    grip.className = 'md-image-grip'
    grip.tabIndex = 0
    grip.setAttribute('role', 'slider')
    grip.title = translate('拖动调整图片大小')
    grip.setAttribute('aria-label', grip.title)
    grip.onkeydown = event => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
      event.preventDefault()
      event.stopPropagation()
      const width = event.key === 'Home' ? 64 : event.key === 'End' ? limit() : image.width + (event.key === 'ArrowLeft' ? -10 : 10)
      commit(clamp(width))
    }
    grip.onpointerdown = event => {
      if (event.button !== 0 || view.state.readOnly || !image.naturalWidth) return
      event.preventDefault()
      const original = Number(image.getAttribute('width'))
      const start = image.width
      grip.setPointerCapture(event.pointerId)
      frame.dataset.resizing = 'true'
      grip.onpointermove = move => {
        if (move.pointerId !== event.pointerId) return
        setSize(root, clamp(start + move.clientX - event.clientX))
        view.requestMeasure()
      }
      grip.onpointerup = end => {
        if (end.pointerId !== event.pointerId) return
        const width = clamp(start + end.clientX - event.clientX)
        if (width !== start) commit(width)
        else setSize(root, original)
        finish()
      }
      function finish() {
        delete frame.dataset.resizing
        grip.onpointermove = grip.onpointerup = grip.onlostpointercapture = null
      }
      grip.onlostpointercapture = () => { setSize(root, original); finish() }
    }
    frame.append(tools, grip)
    image.onmousedown = event => event.preventDefault()
    const measure = () => {
      grip.setAttribute('aria-valuemin', String(clamp(64)))
      grip.setAttribute('aria-valuemax', String(limit()))
      output.textContent = `${image.width} px`
      grip.setAttribute('aria-valuenow', String(image.width))
    }
    frame.onpointerenter = measure
    frame.addEventListener('focusin', measure)
    hydrateImages(frame, this.task, () => { measure(); view.requestMeasure() }, () => {
      if (!root.isConnected || view.state.readOnly) return
      const anchor = view.posAtDOM(root)
      view.focus()
      view.dispatch({ selection: { anchor, head: anchor + root.dataset.source!.length } })
    })
    return root
  }
}
