const paths = {
  panel:'M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2ZM9 4v16',
  plus:'M12 5v14M5 12h14', search:'M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0ZM16 16l5 5',
  home:'m3 10 9-7 9 7v9q0 2-2 2h-5v-7h-4v7H5q-2 0-2-2Z', folder:'M3 7q0-2 2-2h5l2 2h7q2 0 2 2v9q0 2-2 2H5q-2 0-2-2ZM3 10h18',
  cards:'M7 8h13v12H7ZM3 16V4h13M11 12h5m-5 4h3', wrong:'M6 3h12q2 0 2 2v16H6a2 2 0 0 1-2-2V5q0-2 2-2ZM4 19q0-2 2-2h14M10 8l4 4m-4 0 4-4',
  note:'M19 14v5q0 2-2 2H5q-2 0-2-2V7q0-2 2-2h6M9 15l1-4 9-9 3 3-9 9Z', arrow:'m9 6 6 6-6 6', next:'M4 12h16m-6-6 6 6-6 6',
  more:'M5 12h.2M12 12h.2M19 12h.2', tasks:'M4 6h16M4 12h16M4 18h11', check:'m5 12 5 5L20 7', close:'m6 6 12 12M6 18 18 6',
  sun:'M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0ZM12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5', moon:'M20 15A9 9 0 0 1 9 4a9 9 0 1 0 11 11Z',
  clock:'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM12 7v5l3 2', calendar:'M5 5h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V7q0-2 2-2ZM7 3v4m10-4v4M3 10h18M8 15h.1m4 0h.1',
  flame:'M12 22C3 22 1 12 9 7c-1 4 2 4 2 4s4-4 1-9c12 7 11 20 0 20Z', chart:'M5 19v-6m7 6V5m7 14v-9',
  book:'M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14', spark:'M10 3Q10 12 2 13q8 0 8 9 1-9 9-9-8-1-9-10Zm9-1v6m-3-3h6',
  pin:'m14 3 7 7-3 1-4 4-1 4-8-8 4-1 4-4Zm-5 12-6 6', archive:'M3 4h18v5H3ZM5 9v11h14V9m-9 4h4',
  settings:'M10 2h4l.7 2.6 2 .9 2.4-1.1 2 3.5-2 2v4l2 2-2 3.5-2.4-1-2 .9L14 22h-4l-.7-2.7-2-.9-2.4 1-2-3.5 2-2v-4l-2-2 2-3.5 2.4 1.1 2-.9ZM15.4 12a3.4 3.4 0 1 1-6.8 0 3.4 3.4 0 1 1 6.8 0Z',
  trash:'M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15m-8 4v7m4-7v7', send:'M12 20V4m-7 7 7-7 7 7'
}
const icon = name => `<svg viewBox="0 0 24 24" class="icon ${name}" aria-hidden="true"><path d="${paths[name]}"/></svg>`
const escapeText = value => String(value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;')
const button = (action, glyph, label, content = '', extra = '') => `<button data-action="${action}" title="${escapeText(label)}" aria-label="${escapeText(label)}" ${extra}>${glyph ? icon(glyph) : ''}${content}</button>`
const globals = [['home','概览'],['folder','资料库'],['cards','闪卡复习'],['wrong','错题本'],['note','我的笔记']]
const topics = [
  ['强化学习基础','探索与利用','在多臂老虎机问题中，智能体不仅要选择当前收益最高的动作，还要尝试那些尚未充分了解的动作。','探索可以减少估计的不确定性，而利用则关注眼前的收益。','为什么要探索？','因为当前的最优选择，未必是真正的最优选择。'],
  ['线性代数','特征值与特征向量','一个矩阵可以看作一种空间变换。经过变换后，部分非零向量仍然留在它们原来的直线上。','这样的向量就是特征向量。伸缩的倍数则称为特征值。','特征值可以为负数吗？','可以，负值表示变换后方向相反。'],
  ['概率论与数理统计','条件概率','已知事件 B 发生时，我们只需要在 B 包含的结果中考虑事件 A。','新的样本空间是原来样本空间的一个子集。','条件概率的分母是什么？','已知事件 B 的概率，且这个概率必须大于零。'],
  ['深度学习','梯度下降','损失函数描述了预测与目标之间的差距，梯度指出局部上升最快的方向。','沿负梯度方向更新参数，通常可以逐步降低损失。','学习率影响什么？','它决定每次参数更新的步幅。'],
  ['Python 编程基础','生成器','生成器按需产生值，适合逐个处理大量数据。','暂停后再次迭代，会从上次停下的位置继续。','哪个关键字可以暂停生成器？','yield。'],
  ['计算机网络','分层模型','网络协议按照各自的职责组织成不同的层。','每一层向上层提供服务，同时使用下层的能力。','路由选择属于哪一层？','网络层。'],
  ['微积分','导数的几何意义','导数描述函数在某一点的瞬时变化率。','割线的斜率在极限下得到切线的斜率。','常数的导数是多少？','零。']
]
const tasks = topics.map(([title, section, intro, note, question, answer], id) => ({ id, title, section, intro, note, question, answer, pinned:id < 2, progress:[64,38,72,21,51,16,10][id], draft:'' }))
const plans = [['复习特征值与特征向量',20,true],['完成多臂老虎机章节',30,false],['练习条件概率习题',15,false]]
const files = ['强化学习导论 · 第二版.pdf','线性代数讲义.pdf','概率论习题集.pdf','神经网络基础.md','Python 速查手册.pdf','计算机网络笔记.md','微积分讲义.pdf']
const sidebar = document.querySelector('#sidebar'), main = document.querySelector('main'), popup = document.querySelector('#popup'), dialog = document.querySelector('dialog')
const mobile = matchMedia('(max-width: 760px)')
const folded = new Set()
let page = 'home', tab = 0, compact = false, agent = null, dragged, goal = 60, reviewCount = 12, nextId = tasks.length
const agentVisible = () => agent ?? main.clientWidth > 880
const activeTask = () => tasks.find(item => page === `task:${item.id}`)
const available = () => tasks.filter(item => !item.archived)
const current = action => action === page ? 'aria-current="page"' : ''
const date = new Date()
const dayLabel = date.toLocaleDateString('zh-CN',{month:'long',day:'numeric',weekday:'long'})
const dark = () => document.body.classList.contains('dark')
const modeSwitch = () => button('theme',dark() ? 'sun' : 'moon','切换深浅色')

function rows(items) {
  return items.map(item => `<div class="task-row" draggable="true" data-id="${item.id}" ${current('task:'+item.id)}>
    ${button('task:'+item.id,'',item.title,escapeText(item.title))}
    ${item.id === 2 ? '<i class="busy" title="Agent 工作中"></i>' : item.id === 3 ? '<i class="waiting" title="等待处理"></i>' : ''}
    ${button('menu:'+item.id,'more','更多操作')}</div>`).join('')
}
function group(name, pinned) {
  const items = available().filter(item => item.pinned === pinned)
  if (!items.length) return ''
  return button('group:'+name,'arrow',name,name,`class="group" aria-expanded="${!folded.has(name)}"`) + (folded.has(name) ? '' : rows(items))
}
function renderSidebar() {
  document.body.classList.toggle('compact',compact && !mobile.matches)
  const short = compact && !mobile.matches
  const link = (key, label, glyph, after='') => button(key,glyph,label,`<span>${label}</span>${after}`,current(key))
  sidebar.innerHTML = `<header><button class="brand" data-action="${short?'toggle':'home'}" title="${short?'展开侧边栏':'Pliuna'}"><b>P</b><span>Pliuna</span></button>${button('toggle','panel','收起侧边栏 ⌘B')}</header>
    <nav>${link('new','新建学习任务','plus')}${link('search','搜索','search','<kbd>⌘ K</kbd>')}</nav>
    <nav>${globals.map(([key,label]) => link(key,label,key,key === 'cards' && reviewCount ? `<small>${reviewCount}</small>`:'')).join('')}</nav>
    <div class="learning-title">我的学习${button('new','plus','新建任务')}</div>
    <section class="list">${group('已置顶',true)}${group('最近学习',false)}${button('all','','查看全部','查看全部'+icon('arrow'))}</section>
    ${button('all','tasks','我的学习','','class="shortcut"')}
    <footer><button data-action="account" title="本地用户"><b>W</b><span>本地用户</span>${icon('settings')}</button></footer>`
}
function heatmap() {
  const cells = Array.from({length:126},(_,index) => {
    const when = new Date(date)
    when.setDate(when.getDate() - 125 + index)
    const grade = index >= 114 ? 2 + index % 3 : Math.floor(Math.abs(Math.sin(index*176.82)*43758.5453 % 1)*5)
    return `<i title="${when.toLocaleDateString()} · ${grade*14} 分钟" style="--grade:${grade}"></i>`
  }).join('')
  return `<div class="heat">${cells}</div><div class="scale">少${[0,1,2,3,4].map(grade=>`<i style="--grade:${grade}"></i>`).join('')}多</div>`
}
function dashboard() {
  const metrics = [['flame','连续学习','12','天','#ef8948','calendar'],['chart','本周掌握','36','张','#29a592','cards'],['check','随堂正确率','86','%','#5787e8','wrong'],['cards','待复习',reviewCount,'张','var(--brand)','cards']]
  const series = ['0,29 10,22 20,25 30,13 40,20 50,18 60,7 70,11 80,3','0,29 10,27 20,19 30,22 40,11 50,16 60,9 70,11 80,4','0,26 10,16 20,20 30,8 40,13 50,7 60,14 70,11 80,5','0,8 10,15 20,10 30,21 40,16 50,24 60,17 70,25 80,21']
  const first = available()[0]
  return `<div class="dashboard">
    <section class="hero">${document.querySelector('#landscape').innerHTML}
      <div><small>${date.getHours()<12?'早上好':date.getHours()<18?'下午好':'晚上好'}，今天也一起往前走一点</small>
      <h1>今天已学 <em>42</em> 分钟</h1><p>${goal > 42 ? `再坚持 ${goal - 42} 分钟就能达成今日目标` : '已达成今日目标'}</p>
      ${first ? button('task:'+first.id,'','继续学习','继续学习'+icon('next'),'class="primary"') : button('new','plus','新建任务','新建任务','class="primary"')}</div>
      ${button('goal','','调整今日目标',`<strong>${Math.round(4200/goal)}%</strong>今日目标`,`class="ring" style="--percent:${Math.min(100,4200/goal)}%"`)}
    </section>
    <section class="metrics">${metrics.map(([glyph,name,num,unit,color,action],index)=>`<button data-action="${action}" style="--ink:${color}">
      <span>${icon(glyph)}${name}</span><b>${num}</b> ${unit}
      <svg viewBox="0 0 82 36" class="sparkline"><defs><linearGradient id="grad${index}" x2="0" y2="1"><stop stop-color="currentColor" stop-opacity=".24"/><stop offset="1" stop-color="currentColor" stop-opacity="0"/></linearGradient></defs><polygon points="0,36 ${series[index]} 80,36" fill="url(#grad${index})"/><polyline points="${series[index]}" stroke="currentColor" stroke-width="2" stroke-linejoin="round" fill="none"/></svg></button>`).join('')}</section>
    <section class="pair"><article><h3>今日计划<small>${plans.filter(plan=>plan[2]).length} / ${plans.length}</small>${button('plan','plus','添加计划')}</h3>
    ${plans.map(([title,minutes,done],index)=>`<button class="plan" data-action="done:${index}" aria-pressed="${done}"><i>${done?icon('check'):''}</i><span>${escapeText(title)}</span><small>${minutes} 分钟</small></button>`).join('')}</article>
    <article><h3>学习热度<small>近 18 周</small>${button('calendar','calendar','学习日历')}</h3>${heatmap()}</article></section>
    <h3>继续学习${button('all','','查看全部','查看全部'+icon('arrow'))}</h3>
    <section class="recent">${available().slice(0,3).map(item=>`<button data-action="task:${item.id}" style="--ink:${['var(--brand)','#269b95','#4d87d7'][item.id%3]}"><b>${icon(['book','chart','cards'][item.id%3])}</b><strong>${escapeText(item.title)}</strong><small>${escapeText(item.section)}</small><progress max="100" value="${item.progress}"></progress><small>${item.progress}%</small></button>`).join('')}</section>
  </div>`
}
function resource(item) {
  return button('file:'+item.id,'folder',files[item.id] || item.title,escapeText(files[item.id] || item.title)+icon('arrow'),'class="record"')
}
function collection() {
  if (page === 'cards') {
    const item = available()[reviewCount%available().length]
    if (!item || !reviewCount) return '<div class="sheet"><h2>今日复习已完成</h2></div>'
    return `<div class="sheet"><small>${escapeText(item.title)} · 剩余 ${reviewCount} 张</small><h2>${item.question}</h2><details><summary>显示答案</summary><p>${item.answer}</p>${['重来','困难','良好','简单'].map(label=>button('grade','',label,label)).join('')}</details></div>`
  }
  return `<section class="sheet"><h2>${globals.find(([key])=>key===page)[1]}</h2>${available().map(item=>page==='folder'?resource(item):`<details><summary>${page==='wrong'?item.question:item.note}</summary><p>${page==='wrong'?item.answer:item.intro}</p>${button('task:'+item.id,'book',item.title,escapeText(item.title))}</details>`).join('')}</section>`
}
function workspace(item) {
  const tabs = ['讲义','练习','任务资料']
  return `<section class="workspace"><section class="reader"><nav>${tabs.map((label,index)=>button('tab:'+index,'',label,label,tab===index?'aria-current="page"':'')).join('')}</nav>
    <article class="lesson">${tab===2 ? resource(item) : tab===1 ? `<h2>${item.question}</h2><details><summary>查看解析</summary>${item.answer}</details>` : `
      <small>第 02 章　/　${escapeText(item.title)}</small><h1>${escapeText(item.section)}</h1><p>${item.intro}</p>
      <blockquote>${item.note}</blockquote><h2>${item.question}</h2><p>${item.answer}</p>
      ${item.id===0?`<div class="diagram"><small>不同策略的平均奖励</small><svg viewBox="0 0 460 144"><path d="M4 28H456M4 78H456M4 128H456" stroke="var(--line)"/><path d="M5 128Q44 62 120 59T239 36 455 14" fill="none" stroke="var(--brand)" stroke-width="3"/><path d="M5 128Q27 79 108 77T263 69 455 66" fill="none" stroke="#28a99b" stroke-width="3"/></svg><small>ε = 0.1　　ε = 0</small></div>`:''}
      ${button('tab:1','cards','随堂练习','随堂练习','class="primary"')}`}</article></section>
    ${agentVisible()?`<aside class="agent"><h3>${icon('spark')}学习 Agent${button('agent','panel','收起 Agent')}</h3><div class="chat"><p>${item.question}</p><b>${icon('spark')} Pliuna</b><div>${item.answer}</div><div>${item.note}</div></div>
    <div class="composer"><textarea placeholder="向 Agent 提问，/ 调出命令">${escapeText(item.draft)}</textarea><div>DeepSeek　 high　 ◔ 25% ${button('preview','send','发送')}</div></div></aside>`:''}</section>`
}
function render() {
  popup.hidden = true
  renderSidebar()
  const item = activeTask()
  const title = item?.title ?? globals.find(([key])=>key===page)[1]
  main.innerHTML = `<header>${button('toggle','panel','展开侧边栏','','class="mobile"')}<strong>${escapeText(title)}</strong>${item ? button('agent','spark','学习 Agent','Agent') : `<small>${icon('calendar')}${dayLabel}</small>`}${modeSwitch()}</header>` + (item ? workspace(item) : page === 'home' ? dashboard() : collection())
  main.scrollTop = 0
}
function modal(title, body) {
  dialog.innerHTML = `<h3>${title}${button('close','close','关闭')}</h3>${body}`
  if (!dialog.open) dialog.showModal()
  dialog.querySelector('input')?.focus()
}
function form(title, value, save, extra='') {
  modal(title, `<form><input aria-label="${title}" required maxlength="60" value="${escapeText(value)}" placeholder="${title}">${extra}<button class="primary">保存</button></form>`)
  dialog.querySelector('form').onsubmit = event => {
    event.preventDefault()
    const text = event.target.querySelector('input').value.trim()
    if (!text) return
    save(text); dialog.close(); render()
  }
}
function showPopup(anchor, body) {
  popup.innerHTML = body; popup.hidden = false
  const bounds = anchor.getBoundingClientRect()
  popup.style.left = Math.min(innerWidth-popup.offsetWidth-8,bounds.right+6)+'px'
  popup.style.top = Math.max(8,Math.min(innerHeight-popup.offsetHeight-8,bounds.top))+'px'
}
function navigate(to) {
  if (main.clientWidth <= 880) agent = null
  dialog.close(); document.body.classList.remove('drawer'); page = to; tab = 0; render()
}
function act(action, anchor) {
  const [key, id] = action.split(':')
  const item = tasks.find(entry => entry.id===Number(id))
  if (globals.some(([name])=>key===name) || key==='task') return navigate(action)
  if (key==='toggle') {
    if (mobile.matches) document.body.classList.toggle('drawer')
    else { compact=!compact; renderSidebar() }
  } else if (key==='theme') {
    document.body.classList.toggle('dark'); main.querySelector('[data-action=theme]').outerHTML = modeSwitch()
  } else if (key==='group') {
    if (folded.has(id)) folded.delete(id); else folded.add(id)
    renderSidebar()
  } else if (key==='search' || key==='all') {
    const links = available().map(entry=>button('task:'+entry.id,'book',entry.title,escapeText(entry.title)))
    if (key==='all' && compact && !mobile.matches && anchor?.closest('#sidebar')) return showPopup(anchor,links.join(''))
    modal(key==='all'?'我的学习':'搜索',`<input placeholder="搜索任务、资料和笔记…" type="search"><div class="results">${links.join('')}${key==='search'?available().map(resource).join('')+available().map(entry=>button('task:'+entry.id,'note',entry.note,entry.note)).join(''):''}</div>`)
    dialog.querySelector('input').oninput = event => dialog.querySelectorAll('.results button').forEach(entry=>entry.hidden=!entry.textContent.toLowerCase().includes(event.target.value.trim().toLowerCase()))
  } else if (key==='new') form('新建学习任务','',title=>{
    tasks.unshift({id:nextId++,title,section:'学习导读',intro:'选择资料，开始你的第一节课。',note:'学习目标',question:'我的学习目标是什么？',answer:'从一个具体问题开始。',progress:0,draft:''})
    folded.delete('最近学习'); navigate('task:'+tasks[0].id)
  })
  else if (key==='menu') showPopup(anchor,[['pin','pin',item.pinned?'取消置顶':'置顶'],['rename','note','重命名'],['archive','archive','归档'],['remove','trash','删除']].map(([command,glyph,title])=>button(`${command}:${id}`,glyph,title,title)).join(''))
  else if (key==='rename') form('重命名',item.title,title=>item.title=title)
  else if (key==='pin') { item.pinned=!item.pinned; folded.delete(item.pinned?'已置顶':'最近学习'); renderSidebar() }
  else if (key==='remove') modal('删除任务？',`<p>${escapeText(item.title)}</p>${button('delete:'+id,'trash','删除','删除','class="primary"')}`)
  else if (['delete','archive','restore'].includes(key)) {
    if (key==='delete') tasks.splice(tasks.indexOf(item),1); else item.archived=key==='archive'
    navigate(activeTask() && activeTask()!==item ? page : 'home')
  } else if (key==='account') showPopup(anchor,button('appearance','settings','外观设置','外观设置')+button('archives','archive','已归档任务','已归档任务')+button('help','tasks','快捷键与帮助','快捷键与帮助'))
  else if (key==='appearance') modal('外观设置',button('theme','moon','切换深浅色','切换深浅色')+button('reset','panel','还原侧栏宽度','还原侧栏宽度'))
  else if (key==='reset') setWidth(232)
  else if (key==='help') modal('快捷键与帮助','<p>⌘ B　收起或展开侧栏</p><p>⌘ K　搜索</p><p>⌘ N　创建任务</p><small>交互预览 · 示例数据，刷新后恢复。</small>')
  else if (key==='archives') modal('已归档任务',tasks.filter(entry=>entry.archived).map(entry=>button('restore:'+entry.id,'archive','恢复任务',escapeText(entry.title)+' · 恢复')).join('')||'<p>暂无已归档任务</p>')
  else if (key==='calendar') modal('学习日历',`<p>${dayLabel} · 已学习 42 分钟</p>${heatmap()}`)
  else if (key==='goal') form('每日目标（分钟）',goal,text=>{if(Number(text)>0)goal=Number(text)})
  else if (key==='plan') form('添加计划','',text=>plans.push([text,20,false]))
  else if (key==='done') { plans[id][2]=!plans[id][2]; const scroll = main.scrollTop; render(); main.scrollTop=scroll }
  else if (key==='file') modal(escapeText(files[id]||item.title),`<h2>${item.section}</h2><p>${item.intro}</p>${button('task:'+id,'book','打开任务','打开任务')}`)
  else if (key==='preview') modal('学习 Agent','<p>此预览仅展示布局，不会发送消息。</p>')
  else if (key==='close') dialog.close()
  else if (key==='grade') { reviewCount--; render() }
  else if (key==='agent') { agent=!agentVisible(); render() }
  else if (key==='tab') { tab=Number(id); render() }
}
document.addEventListener('click',event=>{
  const anchor = event.target.closest('[data-action]')
  popup.hidden=true
  if (anchor) act(anchor.dataset.action,anchor)
  if (event.target===dialog) dialog.close()
})
document.addEventListener('keydown',event=>{
  if (dialog.open) return
  if (event.key==='Escape') { popup.hidden=true; document.body.classList.remove('drawer') }
  if (!event.metaKey && !event.ctrlKey) return
  const key = {b:'toggle',k:'search',n:'new'}[event.key.toLowerCase()]
  if (key) { event.preventDefault(); act(key) }
})
main.addEventListener('input',event=>{ if (event.target.matches('textarea')) activeTask().draft=event.target.value })
sidebar.oncontextmenu = event=>{
  const row = event.target.closest('.task-row')
  if (row) { event.preventDefault(); act('menu:'+row.dataset.id,row) }
}
sidebar.ondragstart = event=>{ dragged=tasks.find(entry=>entry.id===Number(event.target.closest('.task-row')?.dataset.id)) }
sidebar.ondragover = event=>{ if (dragged && event.target.closest('.task-row')) event.preventDefault() }
sidebar.ondrop = event=>{
  const target = tasks.find(entry=>entry.id===Number(event.target.closest('.task-row')?.dataset.id))
  if (!dragged || !target || dragged===target) return
  event.preventDefault(); dragged.pinned=target.pinned
  const index=tasks.indexOf(target)
  tasks.splice(tasks.indexOf(dragged),1); tasks.splice(index,0,dragged); renderSidebar()
}
sidebar.ondragend = ()=>{dragged=undefined}
const resize = document.querySelector('#resize')
function setWidth(width) { document.body.style.setProperty('--width',Math.min(340,Math.max(202,width))+'px') }
resize.onpointerdown = event=>{resize.setPointerCapture(event.pointerId);document.body.classList.add('resizing')}
resize.onpointermove = event=>{if(resize.hasPointerCapture(event.pointerId))setWidth(event.clientX)}
resize.onlostpointercapture = ()=>document.body.classList.remove('resizing')
resize.ondblclick = ()=>setWidth(232)
resize.onkeydown = event=>{if(['ArrowLeft','ArrowRight'].includes(event.key))setWidth(sidebar.offsetWidth+(event.key==='ArrowLeft'?-12:12))}
mobile.onchange=()=>{document.body.classList.remove('drawer');renderSidebar()}
window.onresize=()=>{popup.hidden=true}
new ResizeObserver(()=>{
  if (activeTask() && agent===null && Boolean(main.querySelector('.agent'))!==agentVisible()) render()
}).observe(main)
render()
