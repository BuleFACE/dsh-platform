name: 任务 issue
about: 一个 issue 不超过 0.5 人日，文件所有权互斥，依赖成 DAG；一子智能体一 issue
title: "[B<批次>-I<序号>] "
labels: []
body:
  - type: input
    id: batch
    attributes:
      label: 批次
      description: 本仓批次分支名，如 batch/38
    validations:
      required: true
  - type: dropdown
    id: owner_type
    attributes:
      label: 负责人类型
      options: ["人", "智能体"]
    validations:
      required: true
  - type: textarea
    id: goal
    attributes:
      label: 目标
      description: 做完后可观察到的结果，一句话
    validations:
      required: true
  - type: textarea
    id: out_of_scope
    attributes:
      label: 不做什么（范围外）
      description: 明确列出本 issue 不处理的事项，避免越界；没有写"无"
    validations:
      required: true
  - type: textarea
    id: files
    attributes:
      label: 文件所有权
      description: 本 issue 独占的文件或目录（glob）；与他人重叠即不合法
      placeholder: "packages/xxx/src/a.ts\npackages/xxx/test/a.spec.ts"
    validations:
      required: true
  - type: textarea
    id: deps
    attributes:
      label: 依赖
      description: 前置 issue 编号；无则写"无"
    validations:
      required: true
  - type: textarea
    id: contract
    attributes:
      label: 接口或契约约定
      description: 本 issue 涉及的接口、事件、字段、错误码及其出处（dsh-design 契约冻结登记表条目或基线条款号）；不涉及写"不涉及"
    validations:
      required: true
  - type: textarea
    id: acceptance
    attributes:
      label: 验收
      description: 可复现的检查命令与预期结果
    validations:
      required: true
  - type: textarea
    id: env
    attributes:
      label: 环境说明
      description: 一键启动/测试命令、所需环境变量、依赖服务；照抄即可运行
      placeholder: "pnpm install && pnpm test"
    validations:
      required: true
  - type: textarea
    id: design
    attributes:
      label: 设计依据
      description: dsh-design 中的基线条款号或契约条目；无写"无"
