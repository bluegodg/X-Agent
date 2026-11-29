// These are the execution facts the CLI adapters can actually verify at the native boundary.
const cliCapabilities = {
  persistentSession: true,
  liveInput: true,
  inputFollowup: true,
  inputConsumption: true,
  cooperativeStop: true,
  structuredIssues: true,
  passiveContext: false,
  referenceWake: false,
  backgroundWork: false,
  subagents: false,
  memoryRequest: false,
} as const;
export const codexCapabilities = Object.freeze({ ...cliCapabilities, inputSteer: true });
export const claudeCapabilities = Object.freeze({ ...cliCapabilities, inputSteer: false });
