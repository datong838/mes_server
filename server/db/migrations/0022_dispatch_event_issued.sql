-- 0022_dispatch_event_issued.sql —— B05 排程 publish 并入状态链
-- 原 dispatch_event_action_check 只允许 reassign/cancel（改派/取消），
-- 排程发布生成派工单时需要记录「发出（issued）」事件；仅放宽 CHECK，不改列与既有语义。
alter table dispatch_event drop constraint if exists dispatch_event_action_check;
alter table dispatch_event
  add constraint dispatch_event_action_check check (action in ('issued', 'reassign', 'cancel'));
