process.env.SSH_MCP_DISABLE_MAIN = '1';

// decision: opt in to native suites; not launch local shells by default because in-process tests own fast contracts and CI runs both native platforms.
export const nativeTests = process.env.SSH_MCP_TEST_NATIVE === '1';
