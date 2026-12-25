export function seedFlow(db: { exec(sql: string): unknown }) {
  const now = Date.now()
  db.exec(`BEGIN;
    CREATE TEMP TABLE seed AS SELECT task_id,schedule FROM study_cards LIMIT 1;
    WITH RECURSIVE numbers(value) AS (VALUES(2) UNION ALL SELECT value+1 FROM numbers WHERE value<10000)
    INSERT INTO study_cards(id,task_id,revision,front,back,schedule,rating)
    SELECT 'card-'||value,task_id,1,'题目'||value,'答案',CASE WHEN value>8000 THEN schedule ELSE
      json_set(schedule,'$.state',2,'$.reps',12,'$.stability',5,'$.difficulty',4,'$.scheduled_days',5,
        '$.last_review','${new Date(now - 6 * 86400000).toISOString()}','$.due',CASE WHEN value<=4000 THEN
        '${new Date(now - 86400000).toISOString()}' ELSE '${new Date(now + 86400000).toISOString()}' END) END,
      CASE WHEN value<=8000 THEN 3 END FROM numbers CROSS JOIN seed;
    WITH RECURSIVE history(value) AS (VALUES(1) UNION ALL SELECT value+1 FROM history WHERE value<100000)
    INSERT INTO study_card_flow_events(event_id,item_id,card_id,kind,origin,at,elapsed_ms,active_ranges,rating,first_seen)
    SELECT 'event-'||value,'item-'||value,'card-'||(2+value%7999),'reinforcement','auto',${now}-value*360000,0,'[]',2,0 FROM history;
    INSERT INTO study_card_reinforcement(card_id,event_id,rating,lapses,base_step,target_step,fallback_at,cooldown_until)
    SELECT card_id,event_id,2,0,0,7,${now}-1,0 FROM study_card_flow_events WHERE sequence BETWEEN 4000 AND 4499;
    DROP TABLE seed;
    COMMIT;`)
}

export function reportFlow(label: string, timings: number[]) {
  const sorted = timings.slice(50).sort((left, right) => left - right)
  const median = sorted[249]!, p95 = sorted[474]!
  console.log(label, { median, p95, measured: sorted.length, failures: 500 - sorted.length })
  return p95
}
