import { openWorkspaceTab } from '../helpers/workspace-ui'
import { expect, test } from '@playwright/test'
import type { Bundle } from '../../src/shared/contracts.generated'
import { desktopPagePublication } from '../helpers/desktop-page-publication'

const question = (complete: boolean): Bundle => ({ profile: 'managed-v1', html: '<section id="question"><p>Frozen question</p>' + (complete ? '' : '</section>') + '<label for="response">Answer quantity</label><input id="response" type="text"><button id="send">Submit quantity</button>' + (complete ? '</section>' : ''), css: '', state: { schema: { type: 'object', properties: { response: { type: 'number' } }, required: ['response'], additionalProperties: false }, initial: { response: '12.5' }, compatibility_version: 'numeric-v1' }, forms: [{ id: 'form', fields: ['/response'] }], behaviors: [{ type: 'input', element_id: 'response', field: '/response', control: 'number' }, { type: 'submit', element_id: 'send', form_id: 'form' }], references: [], export: [{ id: 'question', category: 'learning', source: { type: 'element', element_id: 'question' } }] })

test('checks the frozen original question even when a selected current page is complete', async () => {
  const fixture = await desktopPagePublication('Frozen original diagnosis', { Original: [{ slot: 'original', bundle: question(false) }], Corrected: [{ slot: 'corrected', bundle: question(true) }] })
  const { call, task_id } = fixture
  try {
    await fixture.submit('Original')
    await openWorkspaceTab(fixture.page, '内容')
    await fixture.page.getByRole('button', { name: 'Submit quantity', exact: true }).click()
    await expect.poll(async () => (await fixture.snapshot()).answer_total).toBe(1)
    const { views: [original], answers: [answer] } = await fixture.snapshot()
    expect(answer).toMatchObject({ raw: { response: '12.5' }, value: { response: 12.5 } })
    await fixture.submit('Corrected')
    const before = await fixture.snapshot(), view_ids = [before.views.find(view => view.id !== original!.id)!.id]
    const inspect = async () => {
      expect(await call({ type: 'export.check', task_id, view_ids, answer_ids: [] })).toMatchObject({ complete: true })
      const frozen = await call({ type: 'export.check', task_id, view_ids, answer_ids: [answer!.id] })
      expect(frozen).toMatchObject({ complete: false, issues: expect.arrayContaining([expect.objectContaining({ source: 'original_question', view_id: original!.id, revision: 1, answer_id: answer!.id, element_id: 'send' })]) })
      expect(await call({ type: 'export.list', task_id })).toEqual([])
      return frozen
    }
    const prior = await inspect(), count = fixture.exchanges()
    await fixture.restart()
    expect(await inspect()).toEqual(prior)
    const after = await fixture.snapshot()
    expect(after.views).toEqual(before.views); expect(after.answers).toEqual(before.answers)
    expect(fixture.exchanges()).toBe(count)
  } finally { await fixture.clean() }
})
