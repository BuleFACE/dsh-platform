# 引擎占位镜像（开发联调用）：监听 8100，/healthz 返回 200。
# 引擎镜像线产出 dsh-engine:phase1-v1 后，切换 ConfigMap 中 DSH__K8S__IMAGE 即可。
ARG NODE_IMAGE=nginx:1.27-alpine
FROM ${NODE_IMAGE}
COPY default.conf /etc/nginx/conf.d/default.conf
EXPOSE 8100
