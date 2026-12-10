/** @type {import("jest").Config} */
module.exports = {
  testEnvironment: "node",
  roots: ["<rootDir>/tests-devnet"],
  testMatch: ["**/*.e2e.test.ts"],
  testTimeout: 180_000,
  moduleFileExtensions: ["ts", "tsx", "js", "mjs", "cjs", "json"],
  moduleNameMapper: {
    "^@autopay/sdk$": "<rootDir>/packages/sdk/dist/index.js",
    "^@autopay/keeper$": "<rootDir>/keeper/dist/index.js",
    "^@autopay/demo-api$": "<rootDir>/demo-api/dist/index.js",
  },
  transform: {
    "^.+\\.(ts|tsx|js|mjs)$": [
      "ts-jest",
      {
        tsconfig: {
          target: "ES2022",
          module: "CommonJS",
          moduleResolution: "Node",
          esModuleInterop: true,
          allowJs: true,
          strict: false,
          isolatedModules: true,
          skipLibCheck: true,
        },
        diagnostics: false,
      },
    ],
  },
  transformIgnorePatterns: [
    "/node_modules/",
  ],
};
