-- 冷启动的标记不再只服务换身份：`conversation reload` 置的是同一列，soul 绑定与
-- 内容改动也置它。名字跟着语义走，不跟着第一个用它的功能走。
ALTER TABLE conversations RENAME COLUMN soul_reset_pending TO reset_pending;
