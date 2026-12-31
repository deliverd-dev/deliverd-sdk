/**
 * Deliverd inside the agent frameworks people already use: a person approves
 * a tool call from their inbox, Slack or Teams, and the agent carries on.
 *
 * `@deliverd/sdk/adapters`, separate from the main entry so none of it is
 * loaded unless it is used. No dependencies: each adapter matches its
 * framework's hook by shape.
 */
export { deliverdCanUseTool } from "./claude-agent-sdk.js";
export type {
  ClaudeCanUseTool,
  ClaudeCanUseToolContext,
  ClaudePermissionResult,
  ClaudeToolApprovalOptions,
} from "./claude-agent-sdk.js";
export {
  answerManagedAgentConfirmations,
  followManagedAgentSession,
  watchManagedAgentSessions,
} from "./claude-managed-agents.js";
export type {
  ManagedAgentsApprovalOptions,
  ManagedAgentsClient,
  ManagedAgentsEvent,
  ManagedAgentsResolution,
  ManagedAgentsStreamEvent,
  ManagedAgentsToolConfirmation,
} from "./claude-managed-agents.js";
export { deliverdToolApproval } from "./ai-sdk.js";
export type { AiSdkApprovalCall, AiSdkApprovalStatus } from "./ai-sdk.js";
export { resolveInterruptions, runWithDeliverdApprovals } from "./openai-agents.js";
export type { OpenAiApprovalItem, OpenAiInterruptedResult } from "./openai-agents.js";
export { approveInGraph, resumeFromCallback, trackNode } from "./langgraph.js";
export type { DeliverdInterruptValue, GraphApprovalRecord, GraphApprover, GraphDecision, TrackingFlow } from "./langgraph.js";
export { generateWithDeliverdApprovals, pendingMastraApproval, resolveMastraApproval } from "./mastra.js";
export type { MastraApprovingAgent, MastraOutput } from "./mastra.js";
export { generateWithDeliverdInterrupts, pendingGenkitInterrupts, resolveGenkitInterrupts } from "./genkit.js";
export type { GenkitInterrupt, GenkitResponse, GenkitResume } from "./genkit.js";
export { deliverdPermissionRequest, resolveOpenRouterApprovals } from "./openrouter.js";
export type {
  OpenRouterHookContext,
  OpenRouterPausedResult,
  OpenRouterPendingCall,
  OpenRouterPermissionHook,
  OpenRouterPermissionPayload,
  OpenRouterPermissionResult,
  OpenRouterResume,
} from "./openrouter.js";
export {
  changeOpenRouterGuardrail,
  openRouterGuardrailForData,
  openRouterModelsInUse,
  raiseOpenRouterKeyLimit,
  registerOpenRouterModels,
} from "./openrouter.js";
export type {
  OpenRouterAdmin,
  OpenRouterChangeOptions,
  OpenRouterChangeResult,
  OpenRouterGuardrailSettings,
  OpenRouterModelUse,
  OpenRouterPolicyReading,
  RegisterClient,
} from "./openrouter.js";
export { runMuseFunctionCalls, runMuseToolCalls } from "./muse-spark.js";
export type {
  MuseFunctionCall,
  MuseFunctionCallOutput,
  MuseToolApprovalOptions,
  MuseToolCall,
  MuseToolMessage,
  MuseToolRunner,
} from "./muse-spark.js";
export {
  answerPerplexityApprovals,
  runPerplexityFunctionCalls,
  runPerplexityWithDeliverd,
} from "./perplexity.js";
export type {
  PerplexityApprovalOptions,
  PerplexityApprovalRequest,
  PerplexityApprovalResponse,
  PerplexityApprovals,
  PerplexityClient,
  PerplexityFunctionCall,
  PerplexityFunctionCallOutput,
  PerplexityResponse,
  PerplexityRunOptions,
} from "./perplexity.js";
export { deliverdAllow, deliverdWebMcpAllow, describeStep, uiSdkApprovalRoute, UI_SDK_DEFAULT_TIMEOUT } from "./ui-sdk.js";
export type { DeliverdAllowOptions, UiSdkApprovalAnswer, UiSdkApprovalRouteOptions, UiSdkAskContext, UiSdkStep } from "./ui-sdk.js";
export { governWithDeliverd, sendToolkitAudit, toolkitActionDigest, ToolkitRefusal } from "./agent-governance.js";
export type {
  GovernWithDeliverdOptions,
  ToolkitApprover,
  ToolkitAuditClient,
  ToolkitAuditLog,
  ToolkitAuditResult,
  ToolkitPolicyDecision,
  ToolkitPolicyEngine,
} from "./agent-governance.js";
export { LIVEKIT_HOLD_MESSAGE, withDeliverdApproval } from "./livekit.js";
export type { LiveKitApprovalOptions, LiveKitFunctionTool, LiveKitToolOptions } from "./livekit.js";
export { defaultDescription, DEFAULT_TOOL_EXPIRY } from "./shared.js";
export type { Approver, CallDescription, CallOutcome, ToolApprovalOptions } from "./shared.js";
export {
  FINANCE_ACTIONS,
  FINANCE_ACTION_IDS,
  LEDGERS,
  LEDGER_LABEL,
  classifyLedgerRequest,
  classifyLedgerTool,
  financeActionLabel,
  maskAccount,
} from "../ledgers.js";
export type { FinanceActionId, Ledger, LedgerCall, LedgerInput } from "../ledgers.js";
