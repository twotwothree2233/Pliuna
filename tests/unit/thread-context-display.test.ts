import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import type { ThreadContextView } from '../../src/shared/types'
import { ContextDetails, contextRatio } from '../../src/renderer/src/AgentModelControls'
import { setLanguage } from '../../src/renderer/src/i18n'

const usage: ThreadContextView = {
  task_id:'task',thread_id:'default',model_id:'model',workspace_generation:'workspace',revision:1,model_revision:1,
  phase:'ready',capacity_tokens:10000,projected:{input_tokens:1250,remaining_input_tokens:8750,measurement:'estimate',includes_draft:false},
  last_main:{input_tokens:900,measurement:'reported',cached_tokens:850,completed_at:1},
  history:{included_turns:1,summarized_turns:2,omitted_turns:0},
}

it('M8.5 uses only projected usage for the ring and does not clamp an overflow to 100%', () => {
  expect(contextRatio(usage)).toEqual({percent:12.5,ratio:'≈13%'})
  expect(contextRatio({...usage,capacity_tokens:null}).ratio).toBe('—')
  expect(contextRatio({...usage,capacity_tokens:1000}).ratio).toBe('超出窗口')
  expect(contextRatio(undefined).ratio).toBe('—')
})

it('shows the reported input once and uses the same count for the ring and remaining capacity', () => {
  const reported: ThreadContextView = {...usage, capacity_tokens:240000,
    projected:{...usage.projected,input_tokens:58411,remaining_input_tokens:181589,measurement:'reported'},
    last_main:{...usage.last_main!, input_tokens:58411}}
  expect(contextRatio(reported).ratio).toBe('24%')
  const html = renderToStaticMarkup(createElement(ContextDetails,{usage:reported}))
  expect(html.match(/58,411/g)).toHaveLength(1)
  expect(html).toContain('181,589')
})

it('M8.5 translates the separate context and last input rows', () => {
  try {
    setLanguage('en')
    const html = renderToStaticMarkup(createElement(ContextDetails,{usage}))
    for (const label of ['Estimated context','Context window','Input tokens left','Last model input','History compacted','900']) expect(html).toContain(label)
    expect(html).not.toContain('850')
  } finally { setLanguage('zh-CN') }
})
