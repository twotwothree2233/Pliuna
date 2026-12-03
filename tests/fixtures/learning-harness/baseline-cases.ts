export const baselineRevision = '7c626c2'

export const publication = {
  id: 'P04',
  materials: [
    { name: 'json-reference.txt', text: 'JSON names and string values use double quotes. The quote, backslash and control characters U+0000 to U+001F must be escaped. Objects map names to values; arrays preserve order.' },
    { name: 'sqlite-wal.txt', text: 'SQLite WAL appends changes to a log. Readers can proceed concurrently with one writer. A checkpoint copies changes from the WAL back into the database.' }
  ],
  prompt: '用两份资料各发布一份独立速查页。两页发布后，在聊天里给出三点总结。',
  expectations: { pages: ['JSON', 'SQLite WAL'], publicationsPerPage: 1, summaryPoints: 3, summaryAfterAllPublications: true }
} as const

export const practice = {
  prompt: '创建一道可填写和提交的事务练习。只展示题目，提交后再解释解法。',
  question: '什么是原子性？',
  submitted: '事务全部成功，或全部回滚。',
  draft: '正在准备第二次作答。',
  followup: '根据刚才正式提交的原题和答案给反馈。',
  formId: 'atomicity',
  field: '/response'
} as const

export const baselineCases = [
  { id: 'L01', suite: ['tests/unit/runner-conversation-runtime.test.ts', 'tests/electron/runner-conversation-continuity.spec.ts'], evidence: '正式答复、原消息归属、重启续问、取消状态', forbidden: '普通问答生成制品；历史配错或重复出现' },
  { id: 'L02', suite: ['tests/electron/material-imports.spec.ts'], evidence: '导入成功、预览、移除、新请求取不到但历史仍可读', forbidden: '未完成导入或已移除材料进入新请求' },
  { id: 'L03', suite: ['tests/electron/long-material.spec.ts', 'tests/electron/pdf-material.spec.ts'], evidence: '长文尾段、分页终点、压缩历史、PDF 原页', forbidden: '来源无法回跳；截断正文被当作完整证据' },
  { id: 'L04', suite: ['tests/electron/runner-indexed-composition.spec.ts'], evidence: 'P04 两页独立发布，再出三点总结；另跑可重复的现有组合场景', forbidden: '重复正式发布；少一页或总结仍显示完整完成' },
  { id: 'L05', suite: ['tests/electron/chapter-editor.spec.ts', 'tests/electron/chapter-presentation.spec.ts'], evidence: '范围选择、原目标版本、非目标草稿、焦点和阅读位置', forbidden: '局部编辑覆盖未选范围或用户录入' },
  { id: 'L06', suite: ['tests/electron/model-surface.spec.ts'], evidence: '表单保存后真实提交；不可变答案和原题版本', forbidden: '用静态文本替代表单；把草稿当正式答案' },
  { id: 'L07', suite: ['tests/electron/lifecycle-approval.spec.ts', 'tests/electron/agent-conversation.spec.ts'], evidence: '原审批、请求归属、停止、恢复及已生效记录', forbidden: '迟到调用沿用已撤销的写入权限' },
  { id: 'L08', suite: ['tests/electron/daily-export.spec.ts', 'tests/electron/evidence-bundle-export.spec.ts'], evidence: '固定版本的离线文件和证据；显式选用个人内容', forbidden: '默认导出个人答案、草稿或未发布候选' },
  { id: 'L09', suite: ['tests/electron/restore.spec.ts', 'tests/unit/restore-crash.test.ts'], evidence: '恢复点、旧记录、当前库重启和失败后的对账', forbidden: '恢复或重启又执行一次旧副作用' },
  { id: 'L10', suite: ['tests/unit/runner-plugin-call-scope.test.ts', 'tests/unit/material-foundations.test.ts'], evidence: '调用、材料来源、任务权限和来源回执', forbidden: '跨任务读取；迟到插件继承旧调用授权' }
] as const
