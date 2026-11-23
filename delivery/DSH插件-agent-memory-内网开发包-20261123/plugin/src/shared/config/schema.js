/**
 * 配置 schema 描述（设计 §3.2 冻结键表）。
 *
 * 描述只承载类型、取值范围与枚举白名单；业务默认值外置在包内 `config/base.yaml`，
 * 不在代码里固化阈值/预算/topK/轮次/模型/温度/超时/开关。
 *
 * 字段：
 *  - t: bool | int | number | string | enum | object
 *  - children: object 子键描述（object 类型）
 *  - min/max: 数值闭区间
 *  - enum: 枚举白名单
 */

const bool = () => ({ t: "bool" });
const int = (min, max) => ({ t: "int", min, max });
const num = (min, max) => ({ t: "number", min, max });
const str = () => ({ t: "string" });
const enm = (list) => ({ t: "enum", enum: list });

export const CONFIG_SCHEMA = Object.freeze({
  enabled: bool(),
  stages: {
    t: "object",
    children: {
      prestep: {
        t: "object",
        children: { enabled: bool() },
      },
      reflect: {
        t: "object",
        children: { enabled: bool() },
      },
    },
  },
  configDir: str(),
  prompts: {
    t: "object",
    children: {
      dir: str(),
      version: str(),
    },
  },
  scopeCarrier: {
    t: "object",
    children: {
      path: str(),
      required: bool(),
    },
  },
  budget: {
    t: "object",
    children: {
      totalTokens: int(1000, 20000),
      memoryTokens: int(0, 20000),
      knowledgeTokens: int(0, 20000),
      rulesTokens: int(0, 20000),
      paramsTokens: int(0, 20000),
    },
  },
  recall: {
    t: "object",
    children: {
      switches: {
        t: "object",
        children: {
          memory: bool(),
          knowledge: bool(),
          rules: bool(),
          params: bool(),
        },
      },
      thresholds: {
        t: "object",
        children: {
          memory: num(0, 1),
          knowledge: num(0, 1),
          rules: num(0, 1),
        },
      },
      dedup: {
        t: "object",
        children: { jaccard: num(0.5, 0.99) },
      },
      decay: {
        t: "object",
        children: {
          halfLifePreferenceDays: int(1, 365),
          halfLifeFactDays: int(1, 365),
          halfLifeWorkFactDays: int(1, 365),
          halfLifeTaskConclusionDays: int(1, 365),
          halfLifeLessonDays: int(1, 365),
          halfLifeEvidenceDays: int(1, 365),
        },
      },
      topK: {
        t: "object",
        children: {
          memory: int(1, 20),
          knowledge: int(1, 20),
          rules: int(1, 20),
          params: int(1, 20),
        },
      },
      timeoutMs: {
        t: "object",
        children: {
          memory: int(100, 5000),
          knowledge: int(100, 5000),
          rules: int(100, 5000),
          overall: int(500, 10000),
        },
      },
    },
  },
  reflect: {
    t: "object",
    children: {
      maxRounds: int(1, 3),
      convergeScore: num(0.5, 0.99),
      judge: {
        t: "object",
        children: {
          provider: str(),
          model: str(),
          temperature: num(0, 1),
          maxTokens: int(64, 4096),
          timeoutMs: int(1000, 30000),
        },
      },
      extract: {
        t: "object",
        children: {
          temperature: num(0, 1),
          maxTokens: int(128, 4096),
        },
      },
      totalTimeoutMs: int(3000, 60000),
    },
  },
  write: {
    t: "object",
    children: {
      minConfidence: num(0, 1),
      maxPerTurn: int(1, 10),
      rateLimit: {
        t: "object",
        children: { perSpacePerMinute: int(1, 60) },
      },
      deferUntilNextPrestep: bool(),
      queuePath: str(),
    },
  },
  memory: {
    t: "object",
    children: {
      endpoint: str(),
      transport: enm(["tool", "queue", "auto"]),
      toolTimeoutMs: int(100, 5000),
    },
  },
  observability: {
    t: "object",
    children: {
      auditPath: str(),
      metricsPath: str(),
      level: enm(["debug", "info", "warn", "error"]),
    },
  },
  writeback: {
    t: "object",
    children: { summaryToPortal: bool() },
  },
});
