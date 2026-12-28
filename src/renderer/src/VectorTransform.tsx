import { translate } from './i18n'
import { InlineMarkup } from './InlineMarkup'
import { useEffect, useId, useState, type PointerEvent } from 'react'
import type { LearningBlock, VectorPair } from '../../shared/learning-presentation'

type Transform = Extract<LearningBlock,{kind:'vector_transform'}>
const format = (pair:VectorPair) => `(${pair.map(value => Number(value.toFixed(2))).join(', ')})`

function directions([[first,second],[third,last]]:Transform['matrix']) {
  const discriminant = (first-last)**2+4*second*third
  if (discriminant<0) return []
  return [...new Set([1,-1].map(sign => (first+last+sign*Math.sqrt(discriminant))/2))].flatMap(value => {
    const [horizontal,vertical] = Math.abs(second)+Math.abs(value-first) > Math.abs(third)+Math.abs(value-last) ? [second,value-first] : [value-last,third]
    return horizontal || vertical ? [Math.atan2(-vertical,horizontal)*180/Math.PI] : []
  })
}

export function VectorTransform({data}:{data:Transform}) {
  const [vector,setVector] = useState(data.vector), [phase,setPhase] = useState(1), grid = useId()
  const {matrix,range} = data, [horizontal,vertical] = vector
  const output = matrix.map(([left,right]) => left*horizontal+right*vertical) as VectorPair
  const size = Math.hypot(...vector), length = Math.hypot(...output)
  const angle = size && length ? Math.atan2(Math.abs(horizontal*output[1]-vertical*output[0]),horizontal*output[0]+vertical*output[1])*180/Math.PI : undefined
  const scale = 114/range, limit = (value:number) => Math.max(-range,Math.min(range,Math.round(value*100)/100))
  const change = (next:VectorPair) => { setPhase(1); setVector(next) }
  function drag(event:PointerEvent<SVGSVGElement>) {
    const transform = event.currentTarget.getScreenCTM()
    if (!transform) return
    const point = new DOMPoint(event.clientX,event.clientY).matrixTransform(transform.inverse())
    change([limit(point.x/scale),limit(-point.y/scale)])
  }
  const playing = phase<1
  useEffect(() => {
    if (!playing) return
    const start = performance.now()
    let frame:number
    const tick = (now:number) => {
      const value = Math.min(1,Math.max(0,(now-start)/1200))
      setPhase(value)
      if (value<1) frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  },[playing])
  const animated = output.map((value,index) => (1-phase)*vector[index]! + phase*value) as VectorPair
  function arrow(pair:VectorPair,color:string) {
    const magnitude = Math.hypot(...pair), extent = Math.min(magnitude*scale,124)
    if (!magnitude) return null
    return <g transform={`rotate(${Math.atan2(-pair[1],pair[0])*180/Math.PI})`} stroke={color} fill={color}>
      <path d={`M0 0 H${extent}`} strokeWidth="3"/><path transform={`translate(${extent} 0)`} d="M0 0 L-9 -4 L-9 4 Z"/>
    </g>
  }
  return <figure className="lesson-vector"><figcaption><InlineMarkup text={data.label} /> · A = [{matrix.map(row => row.join(', ')).join(' ; ')}]</figcaption>
    <svg viewBox="-135 -135 270 270" role="img" aria-label={translate("向量 v {0}，变换后 Av {1}", format(vector), format(output))}
      onPointerDown={event => {
        if (event.button !== 0) return
        event.currentTarget.setPointerCapture(event.pointerId); drag(event)
      }}
      onPointerMove={event => { if (event.currentTarget.hasPointerCapture(event.pointerId)) drag(event) }}>
      <defs><pattern id={grid} width="19" height="19" patternUnits="userSpaceOnUse"><path d="M0 19V0H19" stroke="currentColor" opacity=".18" fill="none"/></pattern></defs>
      <rect x="-133" y="-133" width="266" height="266" fill={`url(#${grid})`}/><path d="M-133 0H133 M0 -133V133" stroke="currentColor" opacity=".45"/>
      {directions(matrix).map(degrees => <path key={degrees} d="M-190 0H190" transform={`rotate(${degrees})`} stroke="currentColor" strokeDasharray="4 5" opacity=".5"/>)}
      {arrow(animated,'var(--diagram-transformed)')}{arrow(vector,'var(--diagram-original)')}
      <circle cx={horizontal*scale} cy={-vertical*scale} r="6" stroke="var(--gray-0)" strokeWidth="2" fill="var(--diagram-original)"/>
    </svg>
    <div><b>{translate("动手试试")}</b><p>{translate("拖动蓝色向量 v，橙色是 Av。虚线表示特征方向。")}</p>
      <output>v = {format(vector)}<br/>Av = {format(output)}<br/>{translate("夹角：")}{angle===undefined?translate("未定义"):`${angle.toFixed(1)}°`}</output>
      <p>{!size?translate("零向量没有方向"):!length?translate("变换结果为零向量，特征值为 0"):Math.min(angle!,180-angle!)<0.001?translate("已对齐特征方向"):translate("还不是特征方向")}</p>
      {length*scale>124 && <small>{translate("橙色箭头超出画布，已缩短显示。")}</small>}
      {vector.map((value,index) => <label key={index}>{index?translate("纵坐标"):translate("横坐标")}<input type="range" min={-range} max={range} step="0.01" value={value} onChange={event => change(index?[horizontal,event.target.valueAsNumber]:[event.target.valueAsNumber,vertical])}/></label>)}
      <div className="inline-actions"><button disabled={playing} onClick={() => setPhase(0)}>{translate("播放变换")}</button><button onClick={() => change(data.vector)}>{translate("重置")}</button></div>
    </div>
  </figure>
}
