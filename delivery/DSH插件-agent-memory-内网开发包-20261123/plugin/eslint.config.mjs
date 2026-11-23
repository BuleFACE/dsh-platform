import rootConfig from "../../eslint.config.mjs";

/**
 * 包内 ESLint 配置：继承根配置，补充 Node 运行时全局标识。
 * 本包为纯 ESM JavaScript，无 TypeScript 编译步骤。
 */
export default [
  ...rootConfig,
  {
    languageOptions: {
      globals: {
        AbortController: "readonly",
        process: "readonly",
        console: "readonly",
        setTimeout: "readonly",
        clearTimeout: "readonly",
        setInterval: "readonly",
        clearInterval: "readonly",
        URL: "readonly",
        Buffer: "readonly",
      },
    },
  },
];
