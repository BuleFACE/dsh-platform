-- 首次初始化（空数据目录）时执行；创建四库库与审计库。
-- 与 deploy/deps/postgres.yaml 的 postgres-initdb ConfigMap 对齐。
CREATE DATABASE dsh_fourlib;
CREATE DATABASE dsh_audit;
