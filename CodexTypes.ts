// Codex 0.179.0's app server protocol, the types Codex.ts uses: made by release/harnesses.js from `codex app-server generate-ts --experimental`
export type ClientInfo = { name: string, title: string | null, version: string, };
export type JsonValue = number | string | boolean | Array<JsonValue> | { [key in string]?: JsonValue } | null;
export type InitializeCapabilities = {
requiredHumanApproval?: boolean,
explicitGatewayOauth?: boolean,
experimentalApi: boolean,
requestAttestation: boolean,
mcpServerOpenaiFormElicitation?: boolean,
optOutNotificationMethods?: Array<string> | null,
extensions?: { [key in string]?: JsonValue } | null, };
export type InitializeParams = { clientInfo: ClientInfo, capabilities: InitializeCapabilities | null, };
export type PlanType = "free" | "go" | "plus" | "pro" | "prolite" | "promax" | "team" | "self_serve_business_prolite" | "self_serve_business_usage_based" | "business" | "ent26" | "hc_consumption" | "law" | "finserv" | "enterprise_cbp_automation" | "enterprise_cbp_usage_based" | "enterprise" | "edu" | "edu_plus" | "edu_pro" | "sci" | "sci_plus" | "unknown";
export type CreditsSnapshot = { hasCredits: boolean, unlimited: boolean, balance: string | null, };
export type RateLimitReachedType = "rate_limit_reached" | "workspace_owner_credits_depleted" | "workspace_member_credits_depleted" | "workspace_owner_usage_limit_reached" | "workspace_member_usage_limit_reached";
export type RateLimitWindow = { usedPercent: number, windowDurationMins: number | null, resetsAt: number | null, };
export type SpendControlUnit = "credit" | "usd";
export type SpendControlLimitSnapshot = {
unit: SpendControlUnit,
limit: string, used: string,
remainingPercent: number, resetsAt: number, };
export type RateLimitSnapshot = { limitId: string | null, limitName: string | null,
normalModelSlug: string | null, primary: RateLimitWindow | null, secondary: RateLimitWindow | null, credits: CreditsSnapshot | null, individualLimit: SpendControlLimitSnapshot | null,
spendControlReached: boolean | null, planType: PlanType | null, rateLimitReachedType: RateLimitReachedType | null, };
export type AccountRateLimitsUpdatedNotification = { rateLimits: RateLimitSnapshot, };
export type AbsolutePathBuf = string;
export type MultiAgentMode = { "custom": string } | "explicitRequestOnly" | "proactive";
export type Personality = "none" | "friendly" | "pragmatic";
export type ApprovalsReviewer = "user" | "auto_review" | "guardian_subagent";
export type AskForApproval = "untrusted" | "on-request" | { "granular": { sandbox_approval: boolean, rules: boolean, skill_approval: boolean, request_permissions: boolean, mcp_elicitations: boolean, } } | "never";
export type DynamicToolFunctionSpec = { name: string, description: string, inputSchema: JsonValue,
outputSchema?: JsonValue, deferLoading?: boolean, };
export type DynamicToolNamespaceTool = { "type": "function" } & DynamicToolFunctionSpec;
export type DynamicToolNamespaceSpec = { name: string, description: string, tools: Array<DynamicToolNamespaceTool>, };
export type DynamicToolSpec = { "type": "function" } & DynamicToolFunctionSpec | { "type": "namespace" } & DynamicToolNamespaceSpec;
export type SandboxMode = "read-only" | "workspace-write" | "danger-full-access";
export type CapabilityRootLocation = { "type": "environment", environmentId: string,
path: string, };
export type SelectedCapabilityRoot = {
id: string,
location: CapabilityRootLocation, };
export type ThreadHistoryMode = "legacy" | "paginated";
export type ThreadSource = string;
export type ThreadStartSource = "startup" | "clear";
export type LegacyAppPathString = string;
export type TurnEnvironmentParams = { environmentId: string, cwd: LegacyAppPathString,
runtimeWorkspaceRoots?: Array<LegacyAppPathString> | null, };
export type ThreadStartParams = {
useSearchMcp?: boolean | null, model?: string | null, modelProvider?: string | null,
allowProviderModelFallback?: boolean, serviceTier?: string | null | null, cwd?: string | null,
runtimeWorkspaceRoots?: Array<AbsolutePathBuf> | null, approvalPolicy?: AskForApproval | null,
approvalsReviewer?: ApprovalsReviewer | null, sandbox?: SandboxMode | null,
permissions?: string | null, config?: { [key in string]?: JsonValue } | null, serviceName?: string | null, baseInstructions?: string | null, developerInstructions?: string | null,
personality?: Personality | null,
multiAgentMode?: MultiAgentMode | null, ephemeral?: boolean | null,
historyMode?: ThreadHistoryMode | null, sessionStartSource?: ThreadStartSource | null,
threadSource?: ThreadSource | null,
projectId?: string | null,
daybreakEnabled?: boolean | null,
daybreakProgramPropagationEnrolled?: boolean | null,
environments?: Array<TurnEnvironmentParams> | null,
isolatedDynamicTools?: boolean, dynamicTools?: Array<DynamicToolSpec> | null,
selectedCapabilityRoots?: Array<SelectedCapabilityRoot> | null,
mockExperimentalField?: string | null,
experimentalRawEvents?: boolean, };
export type ReasoningEffort = string;
export type ActivePermissionProfile = {
id: string,
extends: string | null, };
export type NetworkAccess = "restricted" | "enabled";
export type SandboxPolicy = { "type": "dangerFullAccess" } | { "type": "readOnly", networkAccess: boolean, } | { "type": "externalSandbox", networkAccess: NetworkAccess, } | { "type": "workspaceWrite", writableRoots: Array<AbsolutePathBuf>, networkAccess: boolean, excludeTmpdirEnvVar: boolean, excludeSlashTmp: boolean, };
export type GitInfo = { sha: string | null, branch: string | null, originUrl: string | null, };
export type AgentPath = string;
export type ThreadId = string;
export type SubAgentSource = "review" | "compact" | { "thread_spawn": { parent_thread_id: ThreadId, depth: number, agent_path: AgentPath | null, agent_nickname: string | null, agent_role: string | null, } } | "memory_consolidation" | { "other": string };
export type SessionSource = "cli" | "vscode" | "exec" | "appServer" | { "custom": string } | { "subAgent": SubAgentSource } | "unknown";
export type ThreadEnvironment = { environmentId: string, cwd: LegacyAppPathString, runtimeWorkspaceRoots: Array<LegacyAppPathString>, };
export type ThreadExtra = Record<string, never>;
export type ThreadSectionAppearance = { icon: string | null, color: string | null, };
export type ThreadSection = {
id: string,
name: string,
appearance: ThreadSectionAppearance | null, };
export type ThreadActiveFlag = "waitingOnApproval" | "waitingOnUserInput";
export type ThreadStatus = { "type": "notLoaded" } | { "type": "idle" } | { "type": "systemError" } | { "type": "active", activeFlags: Array<ThreadActiveFlag>, };
export type ImageDetail = "auto" | "low" | "high" | "original";
export type FunctionCallOutputContentItem = { "type": "input_text", text: string, } | { "type": "input_image", detail?: ImageDetail, } & ({ image_url: string, } | { file_id: string, }) | { "type": "input_audio", } & ({ audio_url: string, } | { file_id: string, }) | { "type": "encrypted_content", encrypted_content: string, };
export type FunctionCallOutputBody = string | Array<FunctionCallOutputContentItem>;
export type ImageGenerationFailure = { "type": "usageLimitExceeded", limitId: string, resetsAt: number | null, };
export type ImageGenerationInputImage = { path: LegacyAppPathString,
sha256: string, };
export type ImageGenerationItem = { id: string, status: string, revisedPrompt: string | null, transparentBackground?: boolean, failure: ImageGenerationFailure | null, savedPath?: AbsolutePathBuf,
inputImages?: Array<ImageGenerationInputImage>,
generationId: string | null,
imageMetadata?: { [key in string]?: JsonValue }, } & ({ fileId: string, } | { result: string, });
export type MessagePhase = "commentary" | "partial_answer" | "final_answer";
export type SleepItem = { id: string, durationMs: number, };
export type WebSearchAction = { "type": "search", query: string | null, queries: Array<string> | null, } | { "type": "openPage", url: string | null, } | { "type": "findInPage", url: string | null, pattern: string | null, } | { "type": "other" };
export type WebSearchItem = { id: string, query: string, action: WebSearchAction | null,
results: Array<JsonValue> | null, };
export type AgentMessageDelivery = "async";
export type HelplineSubject = "answer" | "prompt";
export type AnswerAnnotation = { "kind": "wellbeingHelpline", subject: HelplineSubject, };
export type AnswerReplacement = { "kind": "wellbeingPromptHelpline", };
export type BlockReason = { "kind": "protection",
protectionType: string, } | { "kind": "cyber", trustedAccess?: boolean, };
export type TrustedContacts = "check" | "skip";
export type AgentMessageDisplay = { "mode": "show", version: 1, annotation?: AnswerAnnotation, trustedContacts: TrustedContacts, } | { "mode": "hide", version: 1, replacement: AnswerReplacement, } | { "mode": "block", version: 1, reason: BlockReason, };
export type PromptWellbeingResult = { inputItemId: string, scores: Record<string, number>, labels: Array<string>, };
export type AgentMessageModeration = { promptWellbeingResults: Array<PromptWellbeingResult> | null, moderated: boolean, display: AgentMessageDisplay | null, };
export type AsyncUserInputQuestion = { title: string, options: Array<string> | null, };
export type CollabAgentStatus = "pendingInit" | "running" | "interrupted" | "completed" | "errored" | "shutdown" | "notFound";
export type CollabAgentState = { status: CollabAgentStatus, message: string | null, };
export type CollabAgentTool = "spawnAgent" | "sendInput" | "resumeAgent" | "wait" | "closeAgent" | "sendMessage" | "followupTask" | "interruptAgent" | "listAgents";
export type CollabAgentToolCallStatus = "inProgress" | "completed" | "failed" | "interrupted";
export type CommandAction = { "type": "read", command: string, name: string, path: LegacyAppPathString, } | { "type": "listFiles", command: string, path: string | null, } | { "type": "search", command: string, query: string | null, path: string | null, } | { "type": "unknown", command: string, };
export type CommandExecutionSource = "agent" | "userShell" | "unifiedExecStartup" | "unifiedExecInteraction";
export type CommandExecutionStatus = "inProgress" | "completed" | "failed" | "declined";
export type DynamicToolCallOutputContentItem = { "type": "inputText", text: string, } | { "type": "inputImage", imageUrl: string, } | { "type": "inputAudio", audioUrl: string, };
export type DynamicToolCallStatus = "inProgress" | "completed" | "failed";
export type PatchChangeKind = { "type": "add" } | { "type": "delete" } | { "type": "update", move_path: string | null, };
export type FileUpdateChange = { path: string, kind: PatchChangeKind, diff: string, };
export type HookPromptFragment = { text: string, hookRunId: string, };
export type McpAppDisplayMode = "inline" | "fullscreen";
export type McpAppUi = { resourceUri: string, preferredModelDisplayMode: McpAppDisplayMode, };
export type McpToolCallAppContext = { connectorId: string, linkId: string | null, resourceUri: string | null, appName: string | null, actionName: string | null, };
export type McpToolCallError = { message: string, };
export type McpToolCallResult = { content: Array<JsonValue>, structuredContent: JsonValue | null, _meta: JsonValue | null, };
export type McpToolCallStatus = "inProgress" | "completed" | "failed";
export type MemoryCitationEntry = { path: string, lineStart: number, lineEnd: number, note: string, };
export type MemoryCitation = { entries: Array<MemoryCitationEntry>, threadIds: Array<string>, };
export type PatchApplyStatus = "inProgress" | "completed" | "failed" | "declined";
export type SubAgentActivityKind = "started" | "interacted" | "interrupted" | "completed";
export type ByteRange = { start: number, end: number, };
export type TextElement = {
byteRange: ByteRange,
placeholder: string | null, };
export type UserInput = { "type": "text", text: string,
text_elements: Array<TextElement>, } | { "type": "image", detail?: ImageDetail, } & ({ url: string, } | { fileId: string, }) | { "type": "localImage", detail?: ImageDetail, path: string, } | { "type": "audio", } & ({ url: string, } | { fileId: string, }) | { "type": "localAudio", path: string, } | { "type": "skill", name: string, path: string, } | { "type": "mention", name: string, path: string, };
export type ThreadItem = {
startedAtMs?: number | null,
completedAtMs?: number | null, } & ({ "type": "userMessage", id: string, clientId: string | null, content: Array<UserInput>, } | { "type": "hookPrompt", id: string, fragments: Array<HookPromptFragment>, } | { "type": "agentMessage", moderation: AgentMessageModeration | null, id: string, text: string, phase: MessagePhase | null, memoryCitation: MemoryCitation | null, delivery: AgentMessageDelivery | null, questions: Array<AsyncUserInputQuestion> | null, } | { "type": "functionCallOutput", id: string, name: string, namespace: string | null, output: FunctionCallOutputBody, } | { "type": "plan", id: string, text: string, } | { "type": "reasoning", id: string, summary: Array<string>, content: Array<string>, } | { "type": "commandExecution", id: string,
pluginId: string | null,
scriptPath: string | null,
command: string,
cwd: LegacyAppPathString,
processId: string | null, source: CommandExecutionSource, status: CommandExecutionStatus,
commandActions: Array<CommandAction>,
aggregatedOutput: string | null,
exitCode: number | null,
durationMs: number | null, } | { "type": "fileChange", id: string, changes: Array<FileUpdateChange>, status: PatchApplyStatus, } | { "type": "mcpToolCall", id: string, server: string,
environmentId: string | null, tool: string, status: McpToolCallStatus, arguments: JsonValue, appContext: McpToolCallAppContext | null,
mcpAppResourceUri?: string,
mcpAppUi: McpAppUi | null, pluginId: string | null, readOnlyHint: boolean | null, result: McpToolCallResult | null, error: McpToolCallError | null,
durationMs: number | null, } | { "type": "dynamicToolCall", id: string, namespace: string | null, tool: string, arguments: JsonValue, status: DynamicToolCallStatus, contentItems: Array<DynamicToolCallOutputContentItem> | null, success: boolean | null,
durationMs: number | null, } | { "type": "collabAgentToolCall",
id: string,
tool: CollabAgentTool,
status: CollabAgentToolCallStatus,
senderThreadId: string,
receiverThreadIds: Array<string>,
prompt: string | null,
model: string | null,
reasoningEffort: ReasoningEffort | null,
agentsStates: { [key in string]?: CollabAgentState }, } | { "type": "subAgentActivity",
model: string | null,
reasoningEffort: ReasoningEffort | null, id: string, kind: SubAgentActivityKind, agentThreadId: string, agentPath: string, } | { "type": "webSearch" } & WebSearchItem | { "type": "imageView", id: string, path: LegacyAppPathString, } | { "type": "sleep" } & SleepItem | { "type": "imageGeneration" } & ImageGenerationItem | { "type": "enteredReviewMode", id: string, review: string, } | { "type": "exitedReviewMode", id: string, review: string, } | { "type": "contextCompaction", id: string, });
export type NonSteerableTurnKind = "review" | "compact";
export type CodexErrorInfo = "contextWindowExceeded" | "sessionBudgetExceeded" | "usageLimitExceeded" | "apiKeySpendLimitExceeded" | "projectSpendLimitExceeded" | "organizationSpendLimitExceeded" | "gatewaySpendLimitExceeded" | "rateLimitExceeded" | "flexUnavailable" | "serverOverloaded" | "modelNotFound" | "policyCapacityUnavailable" | "inferenceHookDenied" | "cyberPolicy" | "bioPolicy" | "misalignmentPolicyViolation" | "tooManyDenials" | { "httpConnectionFailed": { httpStatusCode: number | null, } } | { "responseStreamConnectionFailed": { httpStatusCode: number | null, } } | "internalServerError" | "unauthorized" | "badRequest" | "threadRollbackFailed" | "sandboxError" | { "responseStreamDisconnected": { httpStatusCode: number | null, } } | { "responseTooManyFailedAttempts": { httpStatusCode: number | null, } } | { "activeTurnNotSteerable": { turnKind: NonSteerableTurnKind, } } | "other" | string | { [key: string]: unknown };
export type MisalignmentSteer = { message: string, };
export type MisalignmentErrorDetails = {
errorType: string | null,
detailedExplanation: string | null,
steer: MisalignmentSteer | null,
reviewTarget?: string | null, };
export type TurnError = { message: string, codexErrorInfo: CodexErrorInfo | null, additionalDetails: string | null,
misalignment: MisalignmentErrorDetails | null, };
export type TurnItemsView = "notLoaded" | "summary" | "full";
export type TurnStatus = "completed" | "interrupted" | "failed" | "inProgress";
export type Turn = {
id: string,
clientTurnId: string | null,
rootTurnId: string | null,
items: Array<ThreadItem>,
itemsView: TurnItemsView, status: TurnStatus,
error: TurnError | null,
startedAt: number | null,
completedAt: number | null,
durationMs: number | null, };
export type Thread = {
id: string,
environments: Array<ThreadEnvironment> | null,
extra: ThreadExtra | null,
sessionId: string,
forkedFromId: string | null,
attachedToThreadId: string | null,
parentThreadId: string | null,
preview: string,
ephemeral: boolean,
section: ThreadSection | null,
sectionEnteredAt: number | null,
projectId: string | null,
historyMode: ThreadHistoryMode,
modelProvider: string,
model: string | null,
reasoningEffort: ReasoningEffort | null,
createdAt: number,
updatedAt: number,
recencyAt: number | null,
status: ThreadStatus,
path: string | null,
cwd: AbsolutePathBuf,
cliVersion: string,
originator: string | null,
source: SessionSource,
canAcceptDirectInput: boolean | null,
threadSource: ThreadSource | null,
agentNickname: string | null,
agentRole: string | null,
gitInfo: GitInfo | null,
name: string | null,
daybreakEnabled: boolean | null,
daybreakProgramPropagationEnrolled: boolean | null,
turns: Array<Turn>, };
export type ThreadStartResponse = {
isolatedDynamicTools?: boolean, thread: Thread, model: string, modelProvider: string, serviceTier: string | null,
disabledPluginIds: Array<string>, cwd: AbsolutePathBuf,
runtimeWorkspaceRoots: Array<AbsolutePathBuf>,
instructionSources: Array<LegacyAppPathString>, approvalPolicy: AskForApproval,
approvalsReviewer: ApprovalsReviewer,
sandbox: SandboxPolicy,
activePermissionProfile: ActivePermissionProfile | null, reasoningEffort: ReasoningEffort | null,
multiAgentMode: MultiAgentMode, };
export type ModeKind = "plan" | "default";
export type Settings = { model: string, reasoning_effort: ReasoningEffort | null, developer_instructions: string | null, };
export type CollaborationMode = { mode: ModeKind, settings: Settings, };
export type ReasoningSummary = "auto" | "concise" | "detailed" | "none";
export type AdditionalContextKind = "untrusted" | "application";
export type AdditionalContextEntry = { value: string, kind: AdditionalContextKind,
name?: string | null, };
export type CyberAccessProgram = "standard" | "daybreakBlue" | "daybreakRed";
export type TurnToolOutput = { name: string, namespace: string | null, output: FunctionCallOutputBody,
retain?: boolean, };
export type TurnStartParams = { threadId: string,
disabledPluginIds?: Array<string> | null, clientUserMessageId?: string | null, input: Array<UserInput>,
turnTrigger?: string | null,
parentTurnId?: string | null,
rootTurnId?: string | null, toolOutput?: TurnToolOutput | null,
responsesapiClientMetadata?: { [key in string]?: string } | null,
responsesapiClientMetadataPatch?: { [key in string]?: string } | null,
additionalContext?: { [key in string]?: AdditionalContextEntry } | null,
environments?: Array<TurnEnvironmentParams> | null,
cwd?: string | null,
runtimeWorkspaceRoots?: Array<AbsolutePathBuf> | null,
approvalPolicy?: AskForApproval | null,
approvalsReviewer?: ApprovalsReviewer | null,
sandboxPolicy?: SandboxPolicy | null,
permissions?: string | null,
model?: string | null,
serviceTier?: string | null | null,
serviceTierForTurn?: string | null,
effort?: ReasoningEffort | null,
summary?: ReasoningSummary | null,
personality?: Personality | null,
outputSchema?: JsonValue | null,
collaborationMode?: CollaborationMode | null,
multiAgentMode?: MultiAgentMode | null,
cyberAccessProgram?: CyberAccessProgram | null, };
export type TurnStartResponse = { turn: Turn, };
export type TurnCompletedNotification = { threadId: string, turn: Turn, };
export type ItemStartedNotification = { item: ThreadItem, threadId: string, turnId: string,
startedAtMs: number, };
export type ItemCompletedNotification = { item: ThreadItem, threadId: string, turnId: string,
contentTokenCount?: number | null,
completedAtMs: number, };
export type AgentMessageDeltaNotification = { threadId: string, turnId: string, itemId: string, delta: string, };
export type ReasoningSummaryTextDeltaNotification = { threadId: string, turnId: string, itemId: string, delta: string, summaryIndex: number, };
export type ReasoningSummaryPartAddedNotification = { threadId: string, turnId: string, itemId: string, summaryIndex: number, };
export type TokenUsageBreakdown = { totalTokens: number, inputTokens: number, cachedInputTokens: number, cacheWriteInputTokens: number, outputTokens: number, reasoningOutputTokens: number, };
export type ThreadTokenUsage = { total: TokenUsageBreakdown, last: TokenUsageBreakdown, modelContextWindow: number | null, };
export type ThreadTokenUsageUpdatedNotification = { threadId: string, turnId: string, tokenUsage: ThreadTokenUsage, };
export type ErrorNotification = { error: TurnError, willRetry: boolean, threadId: string, turnId: string, };
export type DynamicToolResultFormat = "structuredContent";
export type DynamicToolCallParams = {
supportedResultFormat?: DynamicToolResultFormat, threadId: string, turnId: string, callId: string, namespace: string | null, tool: string, arguments: JsonValue, };
export type DynamicToolCallResponse = { contentItems: Array<DynamicToolCallOutputContentItem>, success: boolean, };
export type RateLimitResetCreditStatus = "available" | "redeeming" | "redeemed" | "unknown";
export type RateLimitResetType = "codexRateLimits" | "unknown";
export type RateLimitResetCredit = {
id: string, resetType: RateLimitResetType, status: RateLimitResetCreditStatus,
grantedAt: number,
expiresAt: number | null,
title: string | null,
description: string | null, };
export type RateLimitResetCreditsSummary = { availableCount: bigint,
credits: Array<RateLimitResetCredit> | null, };
export type GetAccountRateLimitsResponse = {
ordinaryUsageAllowed: boolean | null,
rateLimits: RateLimitSnapshot,
rateLimitsByLimitId: { [key in string]?: RateLimitSnapshot } | null, rateLimitResetCredits: RateLimitResetCreditsSummary | null,
accountId: string | null,
rateLimitUpsell: JsonValue | null, };
export type Account = { "type": "apiKey", } | { "type": "chatgpt", email: string | null, planType: PlanType,
workspaceName: string | null, } | { "type": "amazonBedrock", usesCodexManagedCredentials: boolean, } | { "type": "gcp", };
export type AccountRoutingOverride = "NO_CONSTRAINT" | "us" | "us_cr";
export type WorkspaceRouting = { chatgptAccountId: string, backendOrigin: string, accountRoutingOverride: AccountRoutingOverride, };
export type GetAccountResponse = { account: Account | null,
userId: string | null, requiresOpenaiAuth: boolean, workspaceRouting: WorkspaceRouting | null, };
export type LoginAccountResponse = { "type": "apiKey", } | { "type": "chatgpt", loginId: string,
authUrl: string, } | { "type": "chatgptDeviceCode", loginId: string,
verificationUrl: string,
userCode: string, } | { "type": "chatgptAuthTokens", } | { "type": "amazonBedrock", };
export type DesktopOnboardingEntrypoint = "life_sciences";
export type AccountLoginCompletedNotification = { loginId: string | null, success: boolean, error: string | null, onboardingEntrypoint: DesktopOnboardingEntrypoint | null, };
export type InputModality = "text" | "image" | "audio";
export type DaybreakAvailability = "available" | "enrollmentRequired" | "unavailableForModel" | "default";
export type ModelAccessPrograms = {
cyber: Array<CyberAccessProgram>,
daybreakAvailability: DaybreakAvailability, };
export type ModelAvailabilityNux = { message: string, };
export type ModelServiceTier = { id: string, name: string, description: string, };
export type ModelUpgradeInfo = { model: string, upgradeCopy: string | null, modelLink: string | null, migrationMarkdown: string | null,
retirementAt: number | null, };
export type MultiAgentVersion = "disabled" | "v1" | "v2";
export type ReasoningEffortOption = { reasoningEffort: ReasoningEffort, description: string, };
export type Model = { id: string, model: string, upgrade: string | null, upgradeInfo: ModelUpgradeInfo | null, availabilityNux: ModelAvailabilityNux | null, displayName: string, description: string, modelSpecialty: string | null, hidden: boolean, supportedReasoningEfforts: Array<ReasoningEffortOption>, defaultReasoningEffort: ReasoningEffort, inputModalities: Array<InputModality>,
supportsPersonality: boolean,
multiAgentVersion: MultiAgentVersion | null,
additionalSpeedTiers: Array<string>, serviceTiers: Array<ModelServiceTier>,
defaultServiceTier: string | null,
availableAccessPrograms: ModelAccessPrograms | null, isDefault: boolean, };
export type ModelListResponse = { data: Array<Model>,
nextCursor: string | null, };
