-- 撤销活动 350 的错误主办认领，并收回因此自动授予的主办角色
-- 目标库: arknights-only-map (remote D1)
-- 应用: npx wrangler d1 execute arknights-only-map --remote --file=data/revoke_claim_350.sql
-- 背景: 用户 253（325799 / AM-15752631）冒领「南京·叁秋明日方舟ONLY·假面狼歌」(id=350)。
--       approveClaim() 在审核通过时会把 role 从 user 提升为 organizer，故需一并降回 user。
-- 幂等: 两条 UPDATE 均带原值条件；重复执行不会误伤之后重新发起的认领。
-- 注意: organizer 文本列存的是源资料主办「叁秋工作室」，属活动事实，不在本次清除范围内。

UPDATE conventions SET organizer_claim_status = 'none', organizer_claim_user_id = NULL, organizer_user_id = NULL WHERE id = 350 AND organizer_claim_status = 'approved' AND organizer_claim_user_id = 253 AND organizer_user_id = 253;

UPDATE users SET role = 'user' WHERE id = 253 AND amid = 'AM-15752631' AND role = 'organizer' AND NOT EXISTS (SELECT 1 FROM conventions WHERE organizer_user_id = 253 AND organizer_claim_status = 'approved');
