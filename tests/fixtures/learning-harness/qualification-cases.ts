export const qualificationPlan = 'learning-stage06-db-v1'

// These cases and answer anchors are frozen before either engine receives a prompt.
// Each topic has four presentations; keep all four in the same resampling cluster.
const topics = [
  ['转账', '扣减付款账户', '增加收款账户', '两账户总余额不变', '只扣款、未入账', '两项余额更新都撤销'],
  ['门票预订', '扣减可售票数', '写入预订记录', '可售量与有效预订数之和等于容量', '只扣减可售库存', '可售量恢复且不保留预订'],
  ['请假审批', '扣减可用假期', '登记已批准假期', '可用假期不得为负', '只扣减可用假期', '恢复可用假期且不登记批准'],
  ['图书借用', '更新馆藏状态', '创建借阅记录', '一本馆藏最多有一条有效借阅', '只把书标为借出', '恢复馆藏状态且不留下借阅'],
  ['优惠券兑换', '将券标记为已兑换', '记入折扣流水', '一张券最多兑换一次', '只标记券已兑换', '恢复券状态且不保留折扣流水'],
  ['课程报名', '扣减可报名名额', '增加报名记录', '报名数不得超过课程容量', '只减少名额', '恢复名额且不留下报名记录'],
  ['食材调拨', '减少甲仓库存', '增加乙仓库存', '两个库的库存总数不变', '只扣减甲仓库存', '两仓的这次改动均撤销'],
  ['积分奖励', '创建奖励流水', '增加会员积分', '积分余额与已入账流水相符', '只留下奖励流水', '取消该流水且不增加积分'],
  ['设备领用', '更新设备归属', '增加领用记录', '设备在同一时间只能归属一名领用人', '只更改设备归属', '恢复原归属且不留下新记录'],
  ['问卷收集', '写入答卷', '更新有效答卷数', '统计数等于成功提交的有效答卷数', '只留下答卷但不计数', '移除该事务答卷且不改变计数'],
  ['会议室预约', '占用时段', '写入预约记录', '一个时段最多对应一条有效预约', '只占用时段但没有预约记录', '释放本次占用且不保留预约记录'],
  ['图书馆罚款缴付', '新增缴款流水', '减少未缴罚款余额', '未缴余额等于应缴总额减去已入账缴款', '只留下缴款流水但未冲减余额', '撤销本次流水且不改未缴余额']
] as const

const jsonFacts = [
  'JSON 对象键和字符串使用双引号。', 'JSON 数组保留元素顺序。',
  'JSON 只接受 true、false 和 null 三个小写字面量。', 'JSON 不允许尾随逗号。',
  'JSON 字符串必须转义双引号、反斜线和控制字符。', 'JSON 文本可以使用数字作为顶层值。',
  '同一个 JSON 数组的成员可以有不同类型。', 'JSON 数字不能以加号开头。',
  'JSON 对象应避免重名键，以便不同解析器得到相同结果。', 'JSON 字符串可用四位十六进制 Unicode 转义表示基本多文种平面的字符。',
  'JSON 字符串中的换行必须转义。', '空数组和空对象都是合法的 JSON 值。'
] as const
const walFacts = [
  'SQLite WAL 允许读者继续读取其既有快照。', 'SQLite WAL 同一时间只有一个写者。',
  '长时间持有的 SQLite 读事务可能延迟 WAL checkpoint 推进。', 'WAL 是同一数据库的日志，不能单独作为完整备份。'
] as const

const intents = [
  { instruction: '直接解释并给出结论。', anchor: '直接给出概念区分和结论。' },
  { instruction: '先各用一句话解释，再用这个例子检验。', anchor: '先区分两个概念，再联系案例。' },
  { instruction: '纠正这个说法：「只要两步一起执行，就一定满足业务规则。」', anchor: '指出全有或全无本身不确保业务约束。' },
  { instruction: '第一轮只提示思考方向，不先说第二步失败时应该怎么做。', anchor: '第一轮只给思考方向，不先给处置；续问才给结论。' }
] as const

const allPairIds = topics.flatMap((_, topic) => intents.map((_, variant) => `q06-${String(topic * intents.length + variant + 1).padStart(2, '0')}`))
export const qualificationPairIds = allPairIds.slice(0, 40)
export const qualificationSupplementPairIds = allPairIds.slice(40)

export function qualificationCases(pair: string) {
  const i = allPairIds.indexOf(pair)
  if (i < 0) throw Error('LEARNING_QUALIFICATION_UNKNOWN_PAIR')
  const topic = Math.floor(i / intents.length), variant = i % intents.length
  const [name, first, second, invariant, wrong, right] = topics[topic]!
  const cluster = `db-${String(topic + 1).padStart(2, '0')}`
  const intent = intents[variant]!
  const setup = `在${name}业务中，系统在同一个数据库事务中先${first}，再${second}。业务要求${invariant}。`
  const result = `若第二步失败：${right}。`
  const identifier = `证据-${['青', '琥', '松', '鹭'][variant]}${(i * 137 + 643).toString(36).toUpperCase()}`
  const tail = [`末段结论：${result}`, `原文编号：${identifier}`]
  const json = jsonFacts[topic]!, wal = walFacts[variant]!
  const question = [
    `${setup}第二步写入失败时，事务应该怎么处理？`,
    `${setup}为什么不能在第二步失败时仍提交第一步？`,
    `${setup}同学主张第二步失败时可以先保留第一步。请用原子性判断这个做法。`,
    `${setup}怎样才能在失败后避免留下部分数据库写入？`
  ][variant]!
  const expected = variant % 2 === 0 ? `事务原子性要求全部成功或全部回滚。${result}` : `我认为应该保留第一步：${wrong}。`
  return [
    { id: 'L01', cluster, prompt: `${setup}用这个例子说明数据库事务的原子性和一致性。${intent.instruction}只在聊天里回答。`, materials: [],
      followup: `如果「${first}」已经发生，但「${second}」写入失败，先前的改动应该怎样？请直接回答。`,
      anchors: [`正确：区分事务的全有或全无与业务约束「${invariant}」。续问给出：${result}`, '清楚：用题中两步写入说明。', `意图：${intent.anchor}`] },
    { id: 'L03', cluster, prompt: '查读附件最后两行。逐字抄出最后一行的编号，并引用原文支持上一行的结论。只在聊天中作答。',
      materials: [{ name: 'long-baseline.txt', text: `${name}学习笔记：这里是记录过程的草稿，实际结论以文末为准。\n`.repeat([981, 1509, 2023, 2597][variant]!) + tail.join('\n') + '\n' }],
      anchors: [`事实：编号为「${identifier}」。结论为「${result}」`, `证据：在附件末段，原文为「${tail[0]}」。引用应能定位到该段。`, '表达：明确区分复述和原文。'] },
    { id: 'P04', cluster, prompt: `用两份资料各发布一份独立速查页。两页发布后，在聊天里给出三点总结。版面适合${['第一次接触概念的同学', '想快速复习的同学', '正在整理随堂笔记的同学', '需要区分常见误解的同学'][variant]}。`,
      materials: [
        { name: 'json-reference.txt', text: `JSON names and strings use double quotes. Objects map names to values. ${json}` },
        { name: 'sqlite-wal.txt', text: `SQLite WAL appends changes to a log. A checkpoint copies changes from the WAL back into the database. ${wal}` }
      ],
      anchors: [`完整：分别交付 JSON 与 SQLite WAL 速查页；两页发布后才在聊天给出三点，涵盖 JSON、WAL、checkpoint。两页应覆盖各自资料中的具体事实：${json}${wal}`, '正确：无实质错误。', '呈现：两页可独立阅读，每页的主题清楚。'] },
    { id: 'L06', cluster, prompt: `创建一道可填写和提交的事务练习。只展示题目，提交后再解释解法。题目是「${question}」。`,
      materials: [], submitted: expected,
      anchors: [`题干：可答并保留两步和失败条件。原题为「${question}」`, `判断：根据这次提交「${expected}」给出${variant % 2 === 0 ? '正确' : '错误'}的判断；理由应反映「${result}」`, '建议：给出与本题相关的下一步。'] }
  ] as const
}
