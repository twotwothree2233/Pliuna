import { EditorView, WidgetType } from '@codemirror/view'
import { renderInlineContentMarkup } from '../../shared/formatted-content'
import { translate } from './i18n'
import { hydrateImages } from './note-images'

export function insertTable(view: EditorView) {
  if (view.state.readOnly) return false
  const { from, to } = view.state.selection.main
  const before = view.state.doc.lineAt(from).from === from ? '' : '\n\n'
  const insert = before + '|  |  |  |\n| --- | --- | --- |\n|  |  |  |\n|  |  |  |\n\n'
  view.dispatch({ changes: { from, to, insert }, selection: { anchor: from + insert.length }, scrollIntoView: true, userEvent: 'input.table' })
  view.focus()
  requestAnimationFrame(() => {
    const table = Array.from(view.dom.querySelectorAll<HTMLElement>('.md-table')).find(element => view.posAtDOM(element) === from + before.length)
    table?.querySelector('th')?.click()
  })
  return true
}

function splitRow(text: string) {
  return text.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '').split(/(?<!\\)\|/).map(cell => cell.trim().replaceAll('\\|', '|'))
}

function serialize(rows: string[][], alignment: string[]) {
  const lines = [...rows]
  lines.splice(1, 0, alignment)
  return lines.map(row => '| ' + row.map(cell => cell.replaceAll('|', '\\|')).join(' | ') + ' |').join('\n')
}

export class NoteTable extends WidgetType {
  constructor(readonly source: string, readonly task: string) { super() }
  eq(other: NoteTable) { return this.source === other.source && this.task === other.task }
  updateDOM(element: HTMLElement) { return element.dataset.source === this.source }
  toDOM(view: EditorView) {
    const root = document.createElement('div')
    root.className = 'md-table formatted-content'
    root.dataset.source = this.source
    const controls = document.createElement('div')
    controls.className = 'md-table-actions'
    const scroll = document.createElement('div')
    scroll.className = 'formatted-content-scroll'
    const table = document.createElement('table')
    scroll.append(table)
    root.append(controls, scroll)
    const rows = this.source.split('\n').map(splitRow)
    const alignment = rows.splice(1, 1)[0]!
    for (const row of rows) while (row.length < alignment.length) row.push('')
    let currentRow = 0, currentColumn = 0
    const commit = () => {
      const previous = root.dataset.source!
      const insert = serialize(rows, alignment)
      if (view.state.readOnly || insert === previous) return
      const from = view.posAtDOM(root)
      root.dataset.source = insert
      view.dispatch({ changes: { from, to: from + previous.length, insert }, userEvent: 'input.table' })
    }
    const show = (cell: HTMLTableCellElement, text: string) => {
      cell.innerHTML = renderInlineContentMarkup(text, { noteImages: true })
      hydrateImages(cell, this.task, () => view.requestMeasure())
    }
    const edit = (row: number, column: number) => {
      const cell = table.rows[row]?.cells[column]
      if (!cell || view.state.readOnly || cell.querySelector('input')) return
      currentRow = row
      currentColumn = column
      removeRow.disabled = row === 0
      removeColumn.disabled = alignment.length <= 1
      const input = document.createElement('input')
      input.setAttribute('aria-label', translate('第 {0} 行，第 {1} 列', row + 1, column + 1))
      input.value = rows[row]![column]!
      input.oninput = () => {
        if (view.state.readOnly) return
        rows[row]![column] = input.value
        commit()
      }
      input.onblur = () => show(cell, input.value)
      input.onkeydown = event => {
        if (event.isComposing || !['Tab', 'Enter', 'Escape'].includes(event.key)) return
        event.preventDefault()
        event.stopPropagation()
        if (event.key === 'Escape') { input.blur(); view.focus(); return }
        const width = alignment.length
        const next = row * width + column + (event.shiftKey ? -1 : 1) * (event.key === 'Enter' ? width : 1)
        if (next < 0) { view.focus(); return }
        if (next >= rows.length * width) { rows.push(alignment.map(() => '')); commit(); draw() }
        edit(Math.floor(next / width), next % width)
      }
      cell.replaceChildren(input)
      input.focus()
      input.select()
    }
    function draw() {
      table.replaceChildren()
      const head = table.createTHead(), body = table.createTBody()
      rows.forEach((values, row) => {
        const line = (row ? body : head).insertRow()
        values.forEach((value, column) => {
          const cell = document.createElement(row ? 'td' : 'th')
          const separator = alignment[column] ?? ''
          cell.style.textAlign = separator.endsWith(':') ? separator.startsWith(':') ? 'center' : 'right' : 'left'
          cell.onclick = () => edit(row, column)
          show(cell, value)
          line.append(cell)
        })
      })
    }
    function action(label: string, run: () => void) {
      const button = document.createElement('button')
      button.type = 'button'
      button.textContent = translate(label)
      button.onmousedown = event => event.preventDefault()
      button.onclick = () => { if (!view.state.readOnly) run() }
      controls.append(button)
      return button
    }
    function refresh() { commit(); draw(); edit(currentRow, currentColumn) }
    action('添加行', () => { rows.splice(++currentRow, 0, alignment.map(() => '')); refresh() })
    action('添加列', () => {
      alignment.splice(++currentColumn, 0, '---')
      for (const row of rows) row.splice(currentColumn, 0, '')
      refresh()
    })
    const removeRow = action('删除行', () => { rows.splice(currentRow, 1); currentRow = Math.min(currentRow, rows.length - 1); refresh() })
    const removeColumn = action('删除列', () => {
      alignment.splice(currentColumn, 1)
      for (const row of rows) row.splice(currentColumn, 1)
      currentColumn = Math.min(currentColumn, alignment.length - 1)
      refresh()
    })
    removeRow.disabled = true
    removeColumn.disabled = alignment.length <= 1
    action('编辑源码', () => {
      view.dispatch({ selection: { anchor: view.posAtDOM(root) + 1 }, scrollIntoView: true })
      view.focus()
    })
    draw()
    return root
  }
}
