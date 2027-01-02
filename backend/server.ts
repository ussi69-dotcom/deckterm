import {
  initTrashSchema,
  isReservedTrashPath,
  containsManagedTrash,
  trashErrorDetail,
  trashItemAfterFailure,
  trashPath,
  listTrashItems,
  restoreTrashItem,
  purgeTrashItem,
  purgeExpiredTrashItems,
  FileTrashError,
  readTrashCopy,
  swapThroughTrash,
  trashItemGone,
  FILE_TRASH_REPLACE_RETENTION_DAYS,
  type SwapDecision,
  type SwapOutcome,
  type FileTrashBinding,
} from "./services/file-trash";
import {
  boundedRequest,
  FILE_UPLOAD_TOTAL_TIMEOUT_MS,
  IMAGE_UPLOAD_TOTAL_TIMEOUT_MS,
  transferBudget,
  TransferError,
  UPLOAD_MAX_BYTES,
  MULTIPART_OVERHEAD_BYTES,
  streamLegacyDownload,
  legacyDownloadHead,
  downloadHeaders,
} from "./services/transfers";
import {
  ACCOUNT_OFF_CLOSE,
  REFUSED_CHANGE_ROW_EVERY_MS,
  disabledPersonPace,
  refusalRowEveryMs,
  refusedPersonId,
  refusedRoute,
} from "./services/disabled-person-gate";
import {
  GIT_SHOW_FOLDERS_AT_MOST,
  SLOW_ANSWER_MARGIN_SECONDS,
  allowAnswerWithin,
  allowSlowAnswer,
  restoreBunIdleLimit,
  suspendAnswerSeconds,
  unlinkAnswerSeconds,
} from "./services/slow-answers";
import {
  CommandStartError,
  GROUP_OUTPUT_MAX_BYTES,
  runCommandGroup,
  type GroupCommandResult,
} from "./services/bounded-command";
import { acquireStateOwnership } from "./services/state-ownership";
import {
  closedReplaceUndos,
  deleteReplaceUndo,
  getReplaceUndo,
  initReplaceUndoSchema,
  recordReplaceUndo,
  replaceUndoRecordsToClose,
  saveReplaceUndoEntries,
  sha256Hex,
  REPLACE_UNDO_KEEP_DAYS,
  type ReplaceUndoEntry,
} from "./services/replace-undo";
import {
  createNoReplace,
  createUnderFreeName,
  parseUploadChoice,
} from "./services/upload-collisions";
import {
  NAME_TOO_LONG_ANSWER,
  isNameTooLongError,
  nameTooLong,
  pathTooLong,
} from "./services/file-names";
import {
  formatStartupWarnings,
  isLoopbackBindHost,
  readInstanceName,
  shownHost,
  StartupConfigError,
  validateStartupConfig,
} from "./startup-config";
import { logFailure } from "./failure-log";
import {
  effectivePerPersonTerminalCap,
  numberSettingOrDefault,
  readChoiceSetting,
  readFileSetting,
  readFolderSetting,
} from "./settings-check";
import { createPipeLogTrimmer, pipeLogKeepBytes } from "./services/pipe-log-trim";
import {
  PIPE_LOG_READ_CAP_BYTES,
  drainPipeLog,
  pipeLogReadsPerDrain,
} from "./services/pipe-log-drain";
import {
  OUTPUT_OVERFLOW_CLOSE_CODE,
  sendOutputEnvelope,
  sendOutputText,
  sendTerminalOutput,
} from "./services/socket-output-flow";
import {
  createTerminalOutputDecoder,
  type TerminalOutputDecoder,
} from "./services/terminal-output-decoder";
import { terminalCapRefusal } from "./services/terminal-caps";
import {
  askTmuxClipboardRefusal,
  askTmuxServerVersion,
  checkTmuxClient,
  gatherTmuxFacts,
} from "./tmux-version";
import {
  HEALTH_CACHE_MS,
  HEALTH_JOURNAL_INTERVAL_MS,
  checkDatabase,
  checkFreeSpace,
  checkHelper,
  checkStateFolder,
  checkTmuxServer,
  createHealthMonitor,
  healthDoctorCheck,
  type HealthCheck,
  type HealthMonitor,
  type HelperReading,
} from "./services/health-checks";
import { readNoNewPrivs } from "./no-new-privileges";
import {
  checkOidcAtStartup,
  oidcSignInRequested,
  validateOidcConfig,
  type OidcConfig,
} from "./services/oidc-config";
import {
  decideSetupAccess,
  type SetupAccessFacts,
} from "./services/setup-access";
import {
  needsAccountNotice,
  statusExpectedEmail,
} from "./services/account-notice";
import {
  browserRequestAllowed,
  configuredBrowserBoundary,
  SECURITY_HEADERS,
} from "./services/browser-boundary";
import {
  createOidcSessionGate,
  issueOwnerSessionAfterBootstrap,
  oidcActorFromSession,
  oidcAuthResponseHygiene,
  readSessionHandle,
  registerOidcAuthRoutes,
  registerOidcSignInRoutes,
  requestHasPersonSession,
  revokeSessionsOfDisabledUser,
  revokeSessionsOfOtherConfigurations,
  revokeSessionsWithoutSignIn,
  type OidcHttpDeps,
  type OidcRequestState,
  type OidcSignInClient,
} from "./services/oidc-routes";
import { createOidcClient } from "./services/oidc-client";
import {
  ACCESS_SUBJECT_MAX_LENGTH,
  checkAccessSubject,
} from "./services/access-subject";
import { createSigninLimits } from "./services/signin-limits";
import { lookupSession } from "./services/auth-sessions";
import {
  createSocketSessions,
  isTerminalInputMessage,
  SESSION_ENDED_CLOSE_CODE,
  SESSION_ENDED_CLOSE_REASON,
  SOCKET_SESSION_SWEEP_MS,
  terminalSocketSessionBinding,
  type SocketSessions,
} from "./services/oidc-socket-sessions";
import {
  collectProcessTreeArgs,
  createLazyOnce,
  createSingleFlightCache,
  parseProcessTable,
  type ProcessSnapshot,
} from "./services/runtime-sync-cache";
import { createOutputPipeReadScheduler } from "./services/output-pipe-read";
import {
  newBrokeredSyncPace,
  shouldAskBrokeredPane,
  type BrokeredSyncPace,
} from "./services/brokered-sync-pace";
import { readProcessOwnerUid } from "./services/proc-owner";
import { createCpuUsageMeter } from "./services/cpu-usage";
import { hostHold, type HostHold, type HostHoldReason } from "./services/host-hold";
import {
  createHostServices,
  type HostServiceAction,
  type HostServiceAuditSeen,
  type HostServicesAudit,
} from "./services/host-services";
import { decideServiceAct } from "./services/host-services-access";
import {
  createExampleHelper,
  createExampleHost,
  createExampleProvider,
  exampleServiceCards,
} from "./services/host-services-example";
import {
  registerHostServicesRoutes,
  type HostServicesRouteDeps,
} from "./services/host-services-routes";
import { createSocketProvider } from "./services/host-services-socket";
import type { HostServicesMode, HostServicesProvider } from "./services/host-services-types";
import {
  createHostMonitor,
  parseHostEnergyQuery,
  parseHostHistoryQuery,
  parseHostRangeS,
  parseHostReadsQuery,
  parseHostRunRef,
  quietNotSavedText,
  quietRefusedText,
  type HostDeckTermParts,
  type HostMonitor,
  type HostMonitorEngines,
  type HostMonitorGroups,
  type HostMonitorHealth,
  type HostMonitorMode,
  type HostServicesPart,
} from "./services/host-monitor";
import { prepareHostPause } from "./services/host-monitor-pause";
import { createHostReadsLedger, type HostReadsLedger } from "./services/host-monitor-reads";
import { countHostRead, setHostReadsLedger } from "./services/host-read-counter";
import { ATTENTION_SEEN_KEY, mergeSeenMaps } from "./services/attention-seen";
import {
  readSettings,
  readSettingsRows,
  resolveSettingsOwner,
  SETTINGS_MAX_VALUE_BYTES,
  settingsFromRows,
  settingsOwnerTag,
  settingsVersions,
  validatePersonListSetting,
  validateSettingsExpect,
  writeSettings,
  type SettingsOwner,
} from "./services/person-settings";
import { createAgentDoneGate } from "./services/agent-done-gate";
import {
  createAgentResumeRecorder,
  createAgentResumeWriter,
  type AgentResumeWriter,
} from "./services/agent-resume-writes";
import { takeCompletionPush } from "./services/completion-push-pace";
import {
  AUDIT_EXPORT_MAX_ROWS,
  AUDIT_PAGE_DEFAULT,
  AUDIT_PAGE_MAX,
  createAuditExportSlots,
  decodeAuditCursor,
  describeAuditFilter,
  listAuditPage,
  panelChangeDataProblem,
  parseAuditQuery,
  planAuditExport,
  streamAuditExport,
  type AuditCursor,
  type AuditRow,
} from "./services/audit-trail";
import {
  planAgentResume,
  typeAgentResumeCommand,
  type AgentResumeDecision,
} from "./agent-resume";
import {
  NO_STORE_CACHE_CONTROL,
  createBuildFingerprint,
  createStaticAssetServer,
} from "./services/static-assets";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { matchedRoutes } from "hono/route";
import type { ServerWebSocket, Subprocess } from "bun";
import { Database } from "bun:sqlite";
import {
  cloudflareAccess,
  type CloudflareAccessPayload,
} from "@hono/cloudflare-access";
import {
  mkdir,
  readdir,
  unlink,
  stat,
  writeFile,
  opendir,
  lstat,
  realpath,
  rename,
} from "node:fs/promises";
import {
  readFileSync,
  existsSync,
  lstatSync,
  writeFileSync,
  chmodSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { assertPortAvailable } from "./port-probe";
import { cpus, homedir } from "node:os";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  applyAgentAttention,
  applyTerminalNotificationEvents,
  classifyAgentOutputPhase,
  createAttentionTracker,
  createGitProjectRootDetector,
  createGitWorktreeDetector,
  createOscTitleParseState,
  createTerminalNotificationParseState,
  formatProgressPayload,
  getTerminalTelemetry,
  inferTmuxRuntimeState,
  latestOscTitleSinceCommandStart,
  nextAgentMarkerActive,
  parseLatestOscTitle,
  parseShellIntegrationChunk,
  parseTerminalNotifications,
  resolveAgentOutputState,
  type AttentionTracker,
  type OscTitleParseState,
  type TerminalNotificationParseState,
} from "./telemetry";
import { evaluate as evaluateAgentScreen } from "./agent-screen-rules";
import {
  extractNeedsYouCard,
  needsYouPayload,
  needsYouRule,
  type NeedsYouCard,
} from "./needs-you-card";
import {
  answerNeedsYou,
  createNeedsYouAnswerState,
  parseNeedsYouAnswer,
  type NeedsYouAnswerState,
} from "./needs-you-answer";
import {
  AGENT_SCREEN_CONCURRENCY,
  agentScreenEvaluationDue,
  createBoundedScheduler,
  pumpPipeDeltas,
  resumeAgentScreenState,
  runAgentScreenEvaluation,
  type AgentScreenDeps,
} from "./agent-screen-runner";
import {
  applyAgentStatusReport,
  createAgentsChangedCoalescer,
  markBlockedEpisodePushed,
  selectAgentsChangedSockets,
  serializeAgentStatusRecord,
  shouldSendNotificationInputPush,
  socketWantsAgentsFrames,
  syncAgentStatusAgent,
  type AgentStatusEffect,
  type AgentStatusRecord,
} from "./agent-status";
import { cleanAgentTitle, createAgentTitleSignal } from "./agent-title";
import {
  createProgramStatusParseState,
  parseProgramStatusReports,
  type ProgramStatusParseState,
} from "./program-status";
import { isCloudflareAudienceAllowed } from "./cloudflare-access-guards";
import {
  applyOnboardingProfile,
  runOnboardingDoctor,
  type CompanySignInDoctorContext,
  brokerVersionDoctorCheck,
  grantedRootsReachedThroughLink,
  linkedRootDoctorCheck,
  untrustedLinkRootDoctorChecks,
  noNewPrivilegesDoctorCheck,
  applyOnboardingRemediation,
  OnboardingApplyRefusedError,
  redactDoctorPaths,
  type SettingsWriteOutcome,
} from "./onboarding-doctor";
import {
  unixWallDoctorChecks,
  unixWallPeople,
} from "./services/unix-wall";
import {
  personLimitsDoctorCheck,
  readPersonLimitFacts,
} from "./services/person-limits";
import {
  getBoundRuntime,
  removeRuntimeFileSync,
  setBoundRuntime,
  writeRuntimeFile,
} from "./services/runtime-file";
import {
  canSeeRoot,
  statusRoots,
  type PathVisibility,
} from "./services/path-visibility";
import { supportsLinkedView as supportsTerminalLinkedView } from "./terminal-capabilities";
import { isPrimarySessionHandle } from "./services/session-handles";
import { runWithDeadline } from "./services/startup-deadline";
import {
  SESSION_STOP_LIMITS,
  stopSession,
  type RawProcess,
  type SessionStopFailure,
  type SessionStopLimits,
  type SessionStopTarget,
  StopRetryPacing,
} from "./services/session-stop";
import {
  ADOPTED_REASON,
  decideBeforeServer,
  decideFromServer,
  parseAdoptionSessionList,
  type AdoptionAccount,
  type AdoptionBinding,
  type AdoptionDecision,
  type AdoptionExec,
  type AdoptionMapping,
  type AdoptionServer,
  type AdoptionSessionList,
  type AdoptionUser,
} from "./services/isolation-adoption";
import { RawTerminalBackend } from "./services/raw-terminal-backend";
import {
  sanitizeTerminalEnv,
  scrubTmuxEnvironmentWithRetry,
  terminalEnvironmentErrorResponse,
  TmuxEnvironmentUnverifiedError,
} from "./services/terminal-env";
import {
  TmuxTerminalBackend,
  type TmuxPipeDelta,
  type TmuxSessionListing,
  type TmuxSessionLiveness,
  TmuxNoAnswerError,
  tmuxServerUnavailableResponse,
} from "./services/tmux-terminal-backend";
import type {
  TerminalBackend,
  TerminalBackendAttachResult,
} from "./services/terminal-backend";
import {
  clientModeRestoreFor,
  formatTmuxCaptureForTerminal,
  tmuxReplayForTerminal,
} from "./services/terminal-replay";
import {
  isReadOnlyAllowedMessageType,
  isScrollControlMessageType,
  parseScrollControlMessage,
  selectScrollSubscribers,
  socketWantsScrollFrames,
  TerminalScrollController,
} from "./services/terminal-scroll-control";
import {
  normalizeTerminalSize,
  resolveTerminalSize,
} from "./services/terminal-size";
import { readJsonObjectBody } from "./services/json-object-body";
import {
  TASK_CHECK_TIMEOUT_MS,
  TaskRunnerError,
  buildJudgeCommand,
  buildWorkerCommand,
  createTaskRunner,
  type TaskRecord,
} from "./task-runner";
import {
  createLatestWinsRunner,
  syncTmuxSessionClients,
} from "./tmux-client-size";
import {
  buildTmuxSessionName,
  getTmuxSocketPath,
  getTmuxSessionPrefix,
  parseTmuxSessionName,
  resolveTmuxSessionNamespace,
} from "./tmux-session-names";
import {
  getLastSuccessfulRunAt,
  RETENTION_JOB_PRUNE,
  RETENTION_JOB_WAL_CHECKPOINT,
  runRetentionPrune,
  runWalCheckpoint,
} from "./services/retention";
import { createTerminalRateLimiter } from "./services/terminal-rate-limiter";
import { idleMsSince } from "./services/session-idle";
import {
  isReaperEnabled,
  resolveReaperWindows,
} from "./services/session-reaper-policy";
import {
  evaluateTmuxPersistence,
  getServiceLifecycle,
  pickDefaultTerminalCwd,
} from "./service-lifecycle";
import { listHarnessSummaries } from "./services/agent-harnesses";
import { writeTaskFileAtomic } from "./task-file-io";
import {
  buildPointerLine,
  readTaskMessages,
  renderInboxFile,
  appendTaskMessageEvent,
  sanitizeMessageBody,
  taskInboxDir,
  taskMessagesPath,
  type TaskMessageEvent,
} from "./task-messages";
import {
  bootstrapFirstAdmin,
  bootstrapTokenExpiresAt,
  appendTerminalEvent,
  cancelTerminalSessionTermination,
  countActiveSessionsByPerson,
  createInvitedUser,
  deletePushSubscriptionForUser,
  disableOrphanGrantPrincipal,
  findUserForActor,
  getFoundationUserById,
  getScopedGrantById,
  getTerminalSession,
  grantScopedCapability,
  hasScopedGrant,
  IdentityConflictError,
  InvalidIdentityError,
  initializeFoundationState,
  isBootstrapComplete,
  listFoundationUsers,
  listScopedGrants,
  listTerminalEventsAfter,
  listResumableEndedSessionsForActor,
  listTerminalSessionsForActor,
  listActiveLinkedViewIds,
  countActiveTerminalSessions,
  listActiveSessionIds,
  listActiveSharedSessionIds,
  listSessionIdsDueToClose,
  listSharedSessionsOfDisabledPeople,
  listWildcardGrantPrincipals,
  clearAgentSession,
  clearAgentSessionOf,
  listCodexAgentRowsInFolder,
  markTerminalSessionEnded as writeTerminalSessionEnded,
  markUserReviewed,
  recordAgentSession,
  recordTerminalSession,
  agentResumeReservedBy,
  releaseAgentResume,
  reserveAgentResumeToken,
  resolveUserForActor,
  revokeScopedCapability,
  scheduleTerminalSessionTermination,
  setUserDisabled,
  setUserRole,
  userIdentitiesResolveToUser,
  upsertPushSubscription,
  listPushSubscriptionUserIds,
  writeAuditEvent,
  type FoundationState,
  type FoundationUser,
  type FoundationUserRole,
  type RecordedTerminalSession,
  type ScopedGrantCapability,
} from "./services/foundation-state";
import {
  dispatchCompletionPush,
  dispatchOperatorBlockedPush,
  resolveWebPushConfig,
  validatePushSubscriptionInput,
} from "./services/push-notifications";
import { readPushExtraHosts } from "./services/push-endpoint-hosts";
import {
  holdsStateFolder,
  isReservedStatePath,
  STATE_FOLDER_OPEN_SUBFOLDER,
  stateFoldersOfGitWorkTree,
} from "./services/state-folder-guard";
import {
  authorizeTerminalAttach,
  authorizeTerminalSessionAccess,
  authorizeTerminalWrite,
  getRouteCapability,
  isLegacyBootstrapBypassAllowed,
  isOsIsolationEnabled,
  isTrustedActorSourceForIsolation,
  resolveExecutionContext,
  roleImpliesCapability,
  type ExecutionContext,
} from "./services/foundation-authorization";
import {
  ISOLATION_BACKSTOP_SURFACE,
  ISOLATION_PENDING,
  ISOLATION_UNSUPPORTED,
  ISOLATION_UPLOAD_MAX_BYTES,
  isolationSurface,
  listUnavailableSurfaces,
  type IsolationSurfaceWith,
} from "./services/isolation-surfaces";
import {
  decideNewPersonAllowed,
  isTrustedTeamDeclared,
  type TeamGuardAction,
} from "./services/team-guard";
import { evaluateMultiuserGate } from "./services/multiuser-gate";
import {
  endLegacySharedSession,
  type LegacySharedSessionOutcome,
  type LegacySharedSessionResult,
} from "./services/legacy-shared-session";
import {
  adminPolicyBootLine,
  countAdminPolicy,
  evaluateAdminPolicyCheck,
  serializeRecordedSessionForAdmin,
  serializeSessionForAdmin,
  terminalEndedFrame,
  type AdminPolicyCounts,
} from "./services/admin-policy";
import {
  createOsMapping,
  deleteOsMapping,
  deleteOsMappingRoots,
  getOsMapping,
  getOsMappingVersion,
  listOsMappingRootIds,
  listOsMappings,
  provisionProjectRoot,
  reactivateOsMapping,
  recordBrokeredSessionBinding,
  getBrokeredSessionBinding,
  getEndedSessionCreationTime,
  deleteLinkedViewsWithoutSession,
  getLinkedViewRecord,
  recordLinkedViewSession,
  recordIsolationDeny,
  recordOsMappingRoot,
  revokeRootUseGrant,
  suspendOsMapping,
} from "./services/foundation-state";
import {
  gatherOsAccountFacts,
  evaluateOsAccountEligibility,
  lookupOsAccountHome,
  OsAccountUncheckedError,
  osMappingProtectedPathsFor,
  resolveEligibilityPolicy,
  resolveMappedHome,
} from "./services/os-mapping-eligibility";
import {
  brokerCheckDetailed,
  decideBrokerCompatibility,
  REQUIRED_BROKER_PROTOCOL,
  BROKER_KILL_TIMED_OUT,
  brokerKill,
  brokerUidIdle,
  brokerExec,
  brokerSpeaksServerProof,
  brokerVerifyServer,
  buildBrokerArgv,
  BROKER_LINK_UNTRUSTED_MESSAGE,
  BROKER_LINK_UNTRUSTED_REASON,
  brokerRefusedUntrustedLink,
  BROKER_START_FOLDER_MESSAGE,
  BROKER_START_FOLDER_REASON,
  BrokerStartFolderRefusedError,
  enforceBrokerHandshake,
  hashReleaseBrokerFiles,
  resolveBrokerPath,
  type BrokerHandshakeResult,
} from "./services/broker-client";
import { resolveTrustedPath } from "./services/trusted-path";
import {
  getFsExecutor,
  matchGrantedRoot,
  matchGrantedRootCandidates,
  canonicalizeLexical,
  FsExecError,
  acquireBrokerSlot,
  releaseBrokerSlot,
  type FsExecutor,
  type FsExecutorContext,
} from "./services/fs-executor";
import {
  BROKERED_PIPE_READS_PER_DRAIN,
  BrokeredTmuxBackendCache,
  type BrokeredTmuxBackend,
} from "./services/brokered-tmux-backend";
import type {
  BrokeredExecContext,
  TerminalCreateSessionOptions,
} from "./services/terminal-backend";
import {
  applyE2ERunActorNamespace,
  crossesE2ERunNamespaceForRequest,
  getE2ERunIdFromActorId,
  resolveActorFromAccessPayload,
  isEdgeProtectedTunnelMode,
  oidcSubjectFromObjectId,
  createTunnelRefusalNote,
  TUNNEL_IDENTITY_HEADER,
  TUNNEL_IDENTITY_REQUIRED_REASON,
  type DeckTermActor,
} from "./services/foundation-actors";
import {
  bashIntegrationRcPath,
  buildBashIntegrationRcContents,
} from "./shell-integration";
import {
  decideGitTop,
  gitNoWorkTreeMessage,
  gitObjectNotHere,
  gitPathInSubmoduleMessage,
  gitStatusRoot,
  GIT_NO_WORK_TREE_EXIT,
  GIT_OBJECT_NOT_HERE_MESSAGE,
  GIT_STATE_FOLDER_CALL_MS,
  GIT_STATE_FOLDER_HELD_MESSAGE,
  GIT_STATE_FOLDER_INSIDE_MESSAGE,
  GIT_STATE_FOLDER_REASON,
  GIT_STATE_FOLDER_SUBMODULE_MESSAGE,
  GIT_TOP_CHANGED_MESSAGE,
  GIT_TOP_CHANGED_REASON,
  GIT_TOP_UNAVAILABLE_MESSAGE,
  GIT_TOP_UNAVAILABLE_REASON,
  GIT_TOP_UNKNOWN_MESSAGE,
  GIT_TOP_UNKNOWN_REASON,
  hardenGitInvocation,
} from "./git-readonly";
import {
  bareRepositories,
  checkDiscard,
  entriesToDiscard,
  isOnlyStaged,
  nothingRefusal,
  onlyStagedRefusal,
  placesOf,
  repositoryInside,
  stagedInPlaceOf,
  untrackedLeft,
  untrackedMode,
  type DiscardRefusal,
} from "./git-discard-check";
import {
  TMUX_REATTACH_BACKOFF_MS,
  planTmuxReattach,
} from "./services/tmux-reattach-policy";
import {
  forbiddenRootDetail,
  type AllowedRoot,
  type PathWay,
  followPathWay,
  isAtOrBelow,
  pathText,
} from "./forbidden-root";
import {
  buildOperatorAttachArgv,
  createOperatorDiscoveryCache,
  discoverOperators,
  OperatorsHeld,
  isValidOperatorName,
  parseOperatorAttachClient,
  probeOperator,
  operatorSocketPath,
  operatorSocketTrusted,
  readOperatorDir,
  resolveOperatorConfig,
  runOperatorArgv,
  statOperatorEntry,
  type OperatorInfo,
} from "./services/operator-sessions";
import {
  OPERATOR_ALERT_POLL_INTERVAL_MS,
  createOperatorBlockedAlerts,
  operatorVisibleToPushUser,
} from "./services/operator-alerts";

// =============================================================================
// GLOBAL ERROR HANDLERS - Prevent 502 from uncaught exceptions
// =============================================================================

process.on("uncaughtException", (err) => {
  console.error("[FATAL] Uncaught exception:", err);
  // Don't exit - try to keep serving
});

process.on("unhandledRejection", (reason, promise) => {
  console.error("[FATAL] Unhandled rejection at:", promise, "reason:", reason);
  // Don't exit - try to keep serving
});

// The PTY handle of each terminal (Bun.Terminal).
const BunTerminal = Bun.Terminal;
type BunTerminalInstance = Bun.Terminal;

type Terminal = {
  id: string;
  proc: Subprocess;
  terminal: BunTerminalInstance;
  cwd: string;
  cols: number;
  rows: number;
  createdAt: number;
  lastActivityAt: number; // Last user input timestamp for idle detection
  lastOutputAt?: number; // Last live PTY output timestamp; counts as liveness for the reapers
  lastDetachedAt?: number; // Last client socket disconnection timestamp for detached reaper
  terminationScheduledAt?: number; // Explicit tab-close deadline; reconnect cancels it
  ownerId: string; // User sub from JWT
  ownerEmail: string; // User email for display
  sessionName?: string; // tmux session name (when TMUX_BACKEND=1)
  scrollback: string[]; // ring buffer of recent terminal output chunks
  scrollbackBytes: number; // current bytes in ring buffer
  scrollbackChunkBytes: number[]; // byte length of each scrollback chunk (parallel array)
  hadSocketConnection: boolean; // tracks whether a websocket was ever connected
  running: boolean;
  lastExitCode: number | null;
  agentName: "codex" | "claude" | null;
  agentState: "thinking" | "responding" | null;
  agentHasUserPrompt: boolean;
  // An explicit agent;start marker is open: the agent stays until agent;done
  // or a returned prompt, whatever the process tree shows.
  agentMarkerActive: boolean;
  // Consecutive tmux samples without the process-detected agent (see
  // inferTmuxRuntimeState); the agent is cleared at two.
  agentMissedSamples: number;
  // The operator (design 2026-11-14) a tmux client in this pane is attached
  // to: set when DeckTerm creates the attached view, then re-read from the
  // pane's process tree on every runtime sync (also after a restart, and for
  // a hand-typed `operator-tmux attach`). Display only.
  attachedOperator?: string | null;
  agentTurnCompletedAt: number | null;
  agentRespondingTimer: ReturnType<typeof setTimeout> | null;
  // S11: display-only ring of recent tool-used marker events (untrusted,
  // forgeable in-band data — never feeds transitions or authz).
  recentTools: Array<{ name: string; summary: string; at: number }>;
  toolRate: { windowStart: number; count: number };
  // S12: pacing of the stored state rows (see persistTerminalState).
  statePersist?: {
    lastAt: number;
    pending: Record<string, unknown> | null;
    timer: ReturnType<typeof setTimeout> | null;
  };
  // Agent attention (OSC 9/777/99 notifications + OSC 9;4 progress) read
  // from raw pane output. In-memory only: untrusted in-band data that never
  // feeds transitions, authz, or the persisted event log.
  notificationParse: TerminalNotificationParseState;
  attention: AttentionTracker;
  lastCompletionPushAt?: number;
  // Last `input` push for this terminal (agent notification or title/screen).
  lastInputPushAt?: number;
  // Latest OSC 0/2 window title from the same raw source as notifications;
  // sanitized, capped at 256 characters, cleared when the agent changes.
  agentOscTitle: string;
  // That title cleaned for display (agent-title.ts), kept only while an
  // agent runs ("" otherwise): the session list names the session with it.
  agentTitle?: string;
  oscTitleParse: OscTitleParseState;
  // Carry of the OSC 7501 parser (the agent's own status report, same raw
  // source as the title): untrusted, it only feeds agentStatusRecord.
  programStatusParse: ProgramStatusParseState;
  // Latest OSC 9;4 payload rebuilt as `4;<state>[;<percent>]` for the
  // osc_progress screen-rule region; cleared when the agent changes.
  agentOscProgress: string;
  // S1 screen-rule agent status (design 1.1-1.6). Untrusted, display and
  // alert only: never in the terminal_state frame or the persisted events.
  agentStatusRecord: AgentStatusRecord;
  // The pane printed something since the last screen-rule evaluation.
  agentScreenDirty: boolean;
  agentStatusBusy: boolean;
  agentStatusRecheckTimer: ReturnType<typeof setTimeout> | null;
  // The "needs you" card (needs-you-card.ts) read from the latest evaluated
  // capture; shown only while the status is blocked. Untrusted screen text.
  needsYouCard?: NeedsYouCard | null;
  // One answer at a time per terminal, none twice for the same question.
  needsYouAnswer?: NeedsYouAnswerState;
  tmuxPipeRead?: Promise<void>;
  shellIntegrationCarry: string;
  lastTmuxCapture: string;
  tmuxPipePath: string | null;
  tmuxPipeOffset: number;
  // B2 OS isolation: when brokered, the mapped identity + the per-uid backend
  // that created this terminal, so attach/resize/kill/pipe-read all route back
  // to the same broker path instead of the legacy service-account backend.
  exec?: BrokeredExecContext;
  backend?: TerminalBackend;
  // Isolation plan slice I10 (round 2), brokered only: the folder the
  // person's own tmux server last claimed for the pane. Display only (the
  // shown cwd, an agent's start folder); `cwd` stays the folder the server
  // checked at create or restore, and nothing else reads this one.
  reportedCwd?: string;
  // Brokered only: when the runtime sync may ask the pane next.
  brokeredSyncPace?: BrokeredSyncPace;
  // Counts every chunk the pane printed (live output and the pipe log); the
  // brokered sync compares it to decide whether there is anything new to ask.
  paneOutputSeq?: number;
  // Isolation plan slice I6: brokered tmux only, tmux's own creation time of
  // the session this terminal created (null: unreadable). Feeds the binding.
  tmuxSessionCreated?: number | null;
  // S3: the session row's agent columns are written one after another per
  // terminal (a quick start + done must never end as a recorded agent).
  agentResumeWrite?: Promise<void>;
  // S12: hands the agent-row writes to agentResumeWrite one at a time, the
  // newest marker only (services/agent-resume-writes.ts).
  agentResumeWriter?: AgentResumeWriter;
  // S12b: the starts go to the writer; a done clears the record only after
  // the agent-done gate saw the agent's process gone.
  agentResumeRecorder?: ReturnType<typeof createAgentResumeRecorder>;
  // S3: the user closed this terminal (DELETE, or the close-later window
  // expired): a late agent start must not record resume data again.
  agentResumeClosedByUser?: boolean;
};

type TerminalWsData = {
  type: "terminal";
  terminalId: string;
  ownerId: string;
  actorUserId: string;
  mode: "read" | "write";
  protocol: "legacy" | "v2";
  clientId: string | null;
  lastEventId: number | null;
  // `scroll=1` in the socket URL: this page understands `scroll-position`
  // frames. Older pages would print them into the terminal as text.
  scroll?: boolean;
  // `agents=1` in the socket URL: this page understands the content-free
  // `agents_changed` frame (same opt-in mechanism as `scroll=1`).
  agents?: boolean;
  // Company sign-in (slice O6): in OIDC mode, the row id of the sign-in
  // session this socket was opened with (never the handle). Unset in every
  // other mode, and such a socket is never checked or closed by the sign-in
  // session code.
  authSessionId?: string;
};
export type WsData = TerminalWsData;

// Configuration
const DEBUG = process.env.OPENCODE_WEB_DEBUG === "1";
// Numbers read from the environment go through the checked settings
// (backend/settings-check.ts): start-up refuses a value outside its bounds,
// and the reader never returns NaN, so a typo cannot remove a cap.
const envNumber = (name: string): number =>
  numberSettingOrDefault(process.env, name);
const MAX_TERMINALS = envNumber("OPENCODE_WEB_MAX_TERMINALS");
// Limits S11: never above the server-wide cap (start-up warns when the
// settings say otherwise; services/settings-check.ts settingRelationWarnings).
const MAX_TERMINALS_PER_USER = effectivePerPersonTerminalCap(process.env);
// Cap on ended sessions in GET /api/terminals (recent-history rows in the
// sessions drawer). Ended rows past the cap stay in the DB for their B6
// retention TTL — this only bounds the listing and its per-row telemetry.
// S3: gap between the typed resume command and its separate Enter, the
// same 300 ms Task Runner uses for its pointer line (POINTER_SUBMIT_DELAY_MS).
const AGENT_RESUME_SUBMIT_DELAY_MS = 300;
// S3: ended rows a resume request in THIS process is handing over right now.
const agentResumesInProgress = new Set<string>();
// S3: Codex resumes being handed over, keyed by owner and folder, until the
// new terminal's own start marker shows the agent (or the window passes). A
// second `codex resume --last` in the same folder meanwhile would open the
// conversation that is being resumed, so it is offered the picker instead.
const codexResumeHandoffs = new Map<string, number>();
const CODEX_RESUME_HANDOFF_MS = 30_000;
function codexHandoffKey(ownerId: string, cwd: string): string {
  return `${ownerId}\u0000${cwd}`;
}
const TERMINAL_LIST_ENDED_LIMIT = envNumber("DECKTERM_TERMINAL_LIST_ENDED_LIMIT");
const RATE_LIMIT_WINDOW_MS = envNumber("OPENCODE_WEB_TERMINAL_RATE_LIMIT_WINDOW_MS");
const RATE_LIMIT_MAX_REQUESTS = envNumber("OPENCODE_WEB_TERMINAL_RATE_LIMIT_MAX_REQUESTS");
// B7: the terminal-create budget is per-owner (one user must not exhaust
// everyone's budget) with a global backstop against aggregate abuse. Defaults
// preserve the pre-B7 observable limit for a single-user install.
const RATE_LIMIT_PER_USER_MAX = envNumber("TERMINAL_RATE_LIMIT_PER_USER_MAX");
// Never below the per-person value (as before).
const RATE_LIMIT_GLOBAL_MAX = Math.max(
  RATE_LIMIT_PER_USER_MAX,
  envNumber("TERMINAL_RATE_LIMIT_GLOBAL_MAX"),
);
// Both time-based reapers are disabled unless a deployment configures a
// window; closing the tab is what ends a session. See session-reaper-policy.ts
// for why, and for what a positive value restores. This supersedes the 24h/72h
// ceilings dev shipped in f0dfe71 — a ceiling still ends a live session that
// merely looked quiet, it just takes a day to do it.
const {
  idleTimeoutMs: TERMINAL_IDLE_TIMEOUT_MS,
  detachedTtlMs: DECKTERM_ORPHAN_TTL_MS_DEFAULT,
} = resolveReaperWindows(process.env);
// At least 10000 ms outside development (250 in development); a shorter
// value refuses the start (backend/settings-check.ts).
const TERMINAL_TAB_CLOSE_GRACE_MS = envNumber("DECKTERM_TAB_CLOSE_GRACE_MS");
const TERMINAL_TAB_CLOSE_SWEEP_MS = Math.min(
  10_000,
  Math.max(250, Math.floor(TERMINAL_TAB_CLOSE_GRACE_MS / 2)),
);
const AGENT_RESPONDING_IDLE_MS = envNumber("AGENT_RESPONDING_IDLE_MS");
const CLAUDE_AGENT_RESPONDING_IDLE_MS = envNumber("CLAUDE_AGENT_RESPONDING_IDLE_MS");

const CF_ACCESS_REQUIRED = process.env.CF_ACCESS_REQUIRED === "1";
const CF_ACCESS_TEAM_NAME = process.env.CF_ACCESS_TEAM_NAME || "";
const CF_ACCESS_AUD = process.env.CF_ACCESS_AUD || "";
// Resolves the state directory from the current environment. Prefer this over
// the frozen DECKTERM_STATE_DIR const for runtime services wired in
// createWebApp(): the const is captured at module import, so a test that sets
// DECKTERM_STATE_DIR after server.ts is first imported would otherwise write
// task workspaces into the live ~/.deckterm (leaking api-task-* dirs into the
// real UI). In production the env is stable at startup, so this matches the
// const exactly.
function resolveStateDir(): string {
  return (
    process.env.DECKTERM_STATE_DIR ||
    join(process.env.HOME || homedir(), ".deckterm")
  );
}
const DECKTERM_STATE_DIR = resolveStateDir();
// Identifies which build is actually running, so a deploy can verify that prod
// is serving the release it just promoted (not a rolled-back / stale process).
// Sourced from env, then a RELEASE_ID marker written next to the app at deploy
// time, falling back to "dev" for local checkouts.
const DECKTERM_RELEASE = ((): string => {
  const fromEnv = process.env.DECKTERM_RELEASE?.trim();
  if (fromEnv) return fromEnv;
  try {
    const marker = resolve(import.meta.dir, "../RELEASE_ID");
    const text = readFileSync(marker, "utf8").trim();
    if (text) return text;
  } catch {
    // no marker (local dev or pre-marker release) - fall through
  }
  return "dev";
})();
// The version number of this checkout or release, from package.json (shown by
// /api/health). null when the file cannot be read.
const DECKTERM_VERSION = ((): string | null => {
  try {
    const pkg = JSON.parse(
      readFileSync(resolve(import.meta.dir, "../package.json"), "utf8"),
    );
    return typeof pkg?.version === "string" ? pkg.version : null;
  } catch {
    return null;
  }
})();
// Served web files: ETag/304 + gzip for static assets, and a short build
// fingerprint (/api/health `build`) so open tabs notice a new version. Both
// resolve ./web against the working directory, as serveStatic did.
const WEB_ROOT = "./web";
const staticAssets = createStaticAssetServer({ root: WEB_ROOT });
const webBuildFingerprint = createBuildFingerprint({
  root: WEB_ROOT,
  ttlMs: 5000,
});
const hostCpuUsage = createCpuUsageMeter({ readCpus: () => cpus() });

// The host monitor (docs/plans/2026-12-22-host-monitor-design.md): one per
// process, made at start-up and off unless DECKTERM_HOST_MONITOR switches it
// on. It is null until the server starts, and in tests that build only the
// routes; the routes answer that like "off".
let activeHostMonitor: HostMonitor | null = null;
/** The clock of the host's services: of their routes and their audit rows. */
let hostServicesClock: () => number = Date.now;

/** Tests of the routes put their own monitor here (null takes it away), with the clock that it goes by. */
export function setHostMonitorForTests(
  monitor: HostMonitor | null,
  now: () => number = Date.now,
): void {
  activeHostMonitor = monitor;
  hostServicesClock = now;
}

const HOST_SERVICE_RESOURCE = "host-service";
/** The cards behind the four of the example's runs, on which only example services stand. */
const EXAMPLE_SERVICE_CARDS = 2;

/**
 * The foundation state's database for a caller that cannot wait for it. It is open by then:
 * start-up opens it before the monitor is made, and a route before it knows who asks.
 */
function openFoundationDb(): Database {
  if (!openedFoundationState) throw new Error("the foundation state is not open");
  return openedFoundationState.db;
}

const hostServiceRowSeen = (row: AuditRow): HostServiceAuditSeen => ({
  atMs: Date.parse(row.at),
  who: row.actorName ?? row.actorId,
  actorUserId: row.actorId,
  // Rows of this resource are written by hostServicesAudit alone.
  action: row.action as HostServiceAction,
  name: row.resourceId,
  decision: row.decision === "deny" ? "deny" : "allow",
  reason: row.reason ?? "",
  data: row.data,
});

/** The audit rows of the host's services (docs/plans/2026-12-25-host-monitor-services-design.md). */
const hostServicesAudit: HostServicesAudit = {
  write({ name, ...row }) {
    writeAuditEvent(openFoundationDb(), {
      ...row,
      resourceType: HOST_SERVICE_RESOURCE,
      resourceId: name,
      now: new Date(hostServicesClock()),
    });
  },
  of: (name, limit) =>
    listAuditPage(
      openFoundationDb(),
      { resourceType: HOST_SERVICE_RESOURCE, resourceId: name },
      { limit },
    ).rows.map(hostServiceRowSeen),
  allowedSince(sinceMs) {
    const db = openFoundationDb();
    const from = new Date(sinceMs).toISOString();
    const rows: HostServiceAuditSeen[] = [];
    let cursor: AuditCursor | null = null;
    do {
      const page: ReturnType<typeof listAuditPage> = listAuditPage(
        db,
        { resourceType: HOST_SERVICE_RESOURCE, decision: "allow", from },
        { limit: AUDIT_PAGE_MAX, cursor },
      );
      rows.push(...page.rows.map(hostServiceRowSeen));
      cursor = page.nextCursor === null ? null : decodeAuditCursor(page.nextCursor);
    } while (cursor !== null);
    return rows;
  },
};

/**
 * The part "services" of the host monitor, as DECKTERM_HOST_SERVICES asks for it; null: it is
 * off. With "example" one example host stands behind the services and behind their two cards.
 * socketPath: where the host's helper listens. It is handed on and told nowhere. A test gives a
 * clock and a provider of its own; the example cards are then left out.
 */
export function hostServicesPart(
  mode: HostServicesMode,
  socketPath: string | null,
  { now = Date.now, provider }: { now?: () => number; provider?: HostServicesProvider } = {},
): HostServicesPart | null {
  if (mode === "off") return null;
  const partOf = (asked: HostServicesProvider): HostServicesPart => ({
    create: (ports) =>
      createHostServices({
        ...ports,
        mode,
        provider: asked,
        audit: hostServicesAudit,
        logFailure: (what) => logFailure("host-services", what),
      }),
  });
  if (provider) return partOf(provider);
  if (mode === "example") {
    const host = createExampleHost({ now });
    const helper = createExampleHelper({ host, now });
    return {
      ...partOf(createExampleProvider(helper)),
      cards: { cards: EXAMPLE_SERVICE_CARDS, at: exampleServiceCards(host) },
    };
  }
  // Start-up refuses these two words without a place, so nobody is left without a word about it.
  return socketPath === null ? null : partOf(createSocketProvider({ path: socketPath }));
}

/**
 * Makes `hostMonitor` the one of this process and starts it. From then on the
 * rest of DeckTerm counts its reads in `ledger`, until the stop that this
 * answers with, or until the start has failed. The stop tells the card reader
 * to end before it returns; it resolves when the reader has ended, at the
 * latest after HOST_MONITOR_STOP_WAIT_MS, and when what was asked of the host's
 * helper has come back, at the latest after 5 seconds. It never rejects.
 */
export function runHostMonitor(
  hostMonitor: HostMonitor,
  ledger: HostReadsLedger,
): () => Promise<void> {
  // A newer server's monitor in this process keeps its own.
  const isActive = () => activeHostMonitor === hostMonitor;
  activeHostMonitor = hostMonitor;
  void hostMonitor.start().catch((err) => {
    if (isActive()) setHostReadsLedger(null);
    logFailure("host-monitor", "the host monitor did not start", err);
  });
  setHostReadsLedger(hostMonitor.mode === "off" ? null : ledger);
  return async () => {
    if (isActive()) {
      activeHostMonitor = null;
      setHostReadsLedger(null);
    }
    try {
      await hostMonitor.stop();
    } catch (err) {
      logFailure("host-monitor", "the host monitor did not stop cleanly", err);
    }
  };
}

/**
 * The pause from the host (docs/plans/2026-12-25-host-monitor-host-pause-design.md), before the
 * server listens: a page's request can come before the monitor is made, and must not read under
 * a pause file. With the monitor off nobody would look at that file, so nothing is held and the
 * log says it.
 */
export function startHostPause(
  stateDir: string,
  mode: HostMonitorMode,
  /** The path of the pause file, or null when none is set. */
  pauseFile: string | null,
  hold: Pick<HostHold, "set"> = hostHold,
): void {
  const isMonitorOn = mode !== "off";
  if (!prepareHostPause(stateDir, isMonitorOn, pauseFile, hold)) {
    console.error(
      "[host-monitor] what the last run wrote about a pause could be neither removed from the state folder nor replaced: it may still say that reading is paused",
    );
  }
  if (pauseFile !== null && !isMonitorOn) {
    console.log(
      "[host-monitor] a pause file is set, but the host monitor is off: nobody looks at it, and it pauses nothing.",
    );
  }
}

// Stopping the card reader waits until its process is gone. A process stuck
// in the driver may outlive the kill, so nobody waits longer than this: not the
// quiet switch (its answer then says "stopping") and not the server's exit.
const HOST_MONITOR_STOP_WAIT_MS = 3_000;

declare module "hono" {
  interface ContextVariableMap {
    // Set when the static handler already chose this response's
    // Cache-Control, so the global no-store middleware leaves it alone.
    staticCacheManaged: boolean;
  }
}
const DECKTERM_TASK_MAX_ROUNDS = envNumber("DECKTERM_TASK_MAX_ROUNDS");
const DECKTERM_TASK_PROVIDERS = (
  process.env.DECKTERM_TASK_PROVIDERS || "codex,claude"
)
  .split(",")
  .map((provider) => provider.trim())
  .filter(
    (provider): provider is "codex" | "claude" =>
      provider === "codex" || provider === "claude",
  );

// tmux backend for session persistence (survives server restart)
const TMUX_BACKEND = process.env.TMUX_BACKEND === "1";

// Operator sessions (design 2026-11-14): read once at startup. Null = a
// configured path is not a plain absolute path, and the feature stays off.
const operatorConfig = resolveOperatorConfig(
  process.env,
  typeof process.getuid === "function" ? process.getuid() : -1,
);

/** How long an attach waits to see whether the new view exited at once. */
const OPERATOR_ATTACH_SETTLE_MS = 250;

function operatorsAvailable(): boolean {
  return TMUX_BACKEND && operatorConfig !== null && !isOsIsolationEnabled(process.env);
}

/** Does the timer for the operators' alerts look at all? Only while push can
 *  reach anyone: without it the looks buy nothing. */
function operatorAlertsLook(): boolean {
  return operatorsAvailable() && resolveWebPushConfig(process.env) !== null;
}

/** For the host monitor's counts: which parts of DeckTerm that read are there. */
export function hostDeckTermParts(): HostDeckTermParts {
  return {
    tmux: TMUX_BACKEND,
    operators: operatorsAvailable(),
    operatorAlerts: operatorAlertsLook(),
  };
}
const TMUX_SESSION_NAMESPACE = resolveTmuxSessionNamespace({
  namespace: process.env.TMUX_SESSION_NAMESPACE,
  port: process.env.PORT,
});
const TMUX_SESSION_PREFIX = getTmuxSessionPrefix(TMUX_SESSION_NAMESPACE);
const TMUX_SOCKET_PATH = getTmuxSocketPath({
  namespace: TMUX_SESSION_NAMESPACE,
  stateDir: DECKTERM_STATE_DIR,
});
// Pipe logs are full terminal transcripts. They sit next to the tmux socket in
// the per-instance state dir (0700), not in a shared world-readable /tmp dir.
const TMUX_PIPE_DIR = join(dirname(TMUX_SOCKET_PATH), "pipes");
// In production the tmux server is supplied by deckterm-tmux.service, so that
// sessions survive a restart of this service. Letting tmux start the server
// implicitly here would parent it to deckterm.service instead, and the next
// restart — including an automatic one from needrestart after a library
// upgrade — would destroy every session. Left off by default so a local
// checkout still works with no unit installed.
const TMUX_REQUIRE_EXTERNAL_SERVER =
  process.env.TMUX_REQUIRE_EXTERNAL_SERVER === "1";
// Limits S11: each pipe log is kept near this on disk (pipeLogTrimmer below).
const PIPE_LOG_CEILING_BYTES =
  envNumber("DECKTERM_PIPE_LOG_MAX_MB") * 1024 * 1024;
// docs/plans/2026-12-16-shared-reader-cap.md: a reader further behind than
// the part the trimmer keeps for a held offset (half the ceiling) jumps to the
// newest part of its log, and one read call reads up to that far, one cap at
// a time.
const PIPE_LOG_KEEP_BYTES = Math.max(
  PIPE_LOG_READ_CAP_BYTES,
  pipeLogKeepBytes(PIPE_LOG_CEILING_BYTES),
);
const PIPE_LOG_READS_PER_DRAIN = pipeLogReadsPerDrain(
  PIPE_LOG_KEEP_BYTES,
  PIPE_LOG_READ_CAP_BYTES,
);
const terminalBackend: TerminalBackend = TMUX_BACKEND
  ? new TmuxTerminalBackend({
      namespace: TMUX_SESSION_NAMESPACE,
      socketPath: TMUX_SOCKET_PATH,
      pipeDir: TMUX_PIPE_DIR,
      shellCommandResolver: resolveShellCommand,
      env: process.env,
      requireExternalServer: TMUX_REQUIRE_EXTERNAL_SERVER,
      pipeLogKeepBytes: PIPE_LOG_KEEP_BYTES,
      // Asked at each read, after the module has set up the trimmer.
      pipeLogFreedTo: (pipePath, size) => pipeLogTrimmer.freedEnd(pipePath, size),
    })
  : new RawTerminalBackend({
      shellCommandResolver: resolveShellCommand,
      env: process.env,
    });
const tmuxTerminalBackend =
  terminalBackend.mode === "tmux"
    ? (terminalBackend as TmuxTerminalBackend)
    : null;

// B2 OS isolation (design §5): per-uid brokered tmux backends. Constructed
// lazily-populated but always present so the resolver result can select a
// backend; empty + untouched unless DECKTERM_OS_ISOLATION=1 selects a brokered
// context, so legacy mode is byte-unchanged.
const DECKTERM_CAPTURE_ROOT =
  process.env.DECKTERM_CAPTURE_ROOT || "/var/lib/deckterm/capture";
const brokeredTmuxCache = new BrokeredTmuxBackendCache({
  namespace: TMUX_SESSION_NAMESPACE,
  captureRoot: DECKTERM_CAPTURE_ROOT,
  // Isolation plan slice I4: the protocol the start-up handshake read. Null
  // when it did not run (isolation off, CI/test, preflight): the brokered
  // backend then sends no protocol-3 request.
  brokerProtocol: () => brokerHandshakeAtStartup?.report.protocol ?? null,
});

/**
 * Select the terminal backend for a resolved brokered execution context. In
 * tmux mode a per-uid `BrokeredTmuxBackend`; in raw mode the shared raw backend
 * (which brokers per-call via the `exec` attach option). Never called for a
 * legacy context (invariant §7.1).
 */
function backendForExec(exec: BrokeredExecContext): TerminalBackend {
  return TMUX_BACKEND ? brokeredTmuxCache.get(exec) : terminalBackend;
}
const SCROLLBACK_MAX_LINES = envNumber("SCROLLBACK_MAX_LINES");
const SCROLLBACK_MAX_BYTES = envNumber("SCROLLBACK_MAX_BYTES"); // 1MB default
const SETTINGS_MAX_KEYS = 200;
const SETTINGS_MAX_KEY_LENGTH = 128;
const TRUSTED_ORIGINS = (process.env.TRUSTED_ORIGINS || "")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);
const DEFAULT_ALLOWED_ROOT = process.env.HOME || homedir();
const ALLOWED_ROOTS_ARE_SET = Boolean(process.env.ALLOWED_FILE_ROOTS);
const ALLOWED_FILESYSTEM_ROOTS = (
  process.env.ALLOWED_FILE_ROOTS || DEFAULT_ALLOWED_ROOT
)
  .split(",")
  .map((root) => root.trim())
  .filter(Boolean);

// Clipboard image configuration
const CLIPBOARD_IMAGES_DIR = join(DECKTERM_STATE_DIR, "clipboard");
const CLIPBOARD_IMAGE_MAX_SIZE = 10 * 1024 * 1024; // 10MB
const CLIPBOARD_IMAGE_TTL_MS = 60 * 60 * 1000; // 1 hour
// Isolation plan slice I11: under per-user isolation a pasted image goes into
// this folder of the person's own home, written as that person, because their
// shell cannot read the service's folder above.
const CLIPBOARD_HOME_FOLDER = ".deckterm-clipboard";
// The names this route gives pasted images; only such files are removed.
// (a time, then at most six letters or digits, as the route writes them).
const CLIPBOARD_IMAGE_NAME_RE =
  /^clipboard-\d+-[a-z0-9]{0,6}\.(png|jpg|gif|webp)$/;
// At most this many old images are removed per paste (one helper call each).
const CLIPBOARD_HOME_CLEANUP_MAX = 20;

// Terminal sessions (PTY processes)
const terminals = new Map<string, Terminal>();

// Listeners notified when any terminal exits. The task runner uses this to
// advance tasks stuck on worker-running/judge-running once their agent
// terminal ends (status otherwise only changes on explicit user actions).
const terminalExitListeners: Array<
  (ownerId: string, terminalId: string) => void
> = [];
function onTerminalExit(
  listener: (ownerId: string, terminalId: string) => void,
) {
  terminalExitListeners.push(listener);
}
function notifyTerminalExit(ownerId: string, terminalId: string) {
  for (const listener of terminalExitListeners) {
    try {
      listener(ownerId, terminalId);
    } catch (err) {
      logFailure("terminal", "an exit listener failed", err);
    }
  }
}

// Bridge for shell-integration `agent-done` edges (an agent finished while
// its terminal keeps running) — the primary verdict trigger for the task
// runner's judge loop (D1); terminal exit stays the fallback. A single
// mutable slot, NOT a grow-only listener list: createWebApp() can run more
// than once per process (tests), and stacked bridges would fan one edge out
// to multiple runner instances whose per-task mutexes don't cover each other
// (Codex S6 review). The most recently created app wins.
type AgentDoneBridge = (
  ownerId: string,
  terminalId: string,
  agentName: string,
) => void;
let agentDoneBridge: AgentDoneBridge | null = null;
function setAgentDoneBridge(bridge: AgentDoneBridge) {
  agentDoneBridge = bridge;
}
function notifyAgentDone(
  ownerId: string,
  terminalId: string,
  agentName: string,
) {
  if (!agentDoneBridge) return;
  try {
    agentDoneBridge(ownerId, terminalId, agentName);
  } catch (err) {
    logFailure("agent-status", "the agent-done bridge failed", err);
  }
}
// S12: the agent-done marker is terminal output, so anything printed can
// forge it. An edge reaches the bridge only once no process of that agent
// runs in the terminal any more (services/agent-done-gate.ts). S12b: the same
// verdict, and only it, clears the session's one-tap resume record.
const agentDoneGate = createAgentDoneGate<Terminal>({
  readProcessTree: (term) => readTerminalProcessTree(term),
  forward: (term, agentName, startsSeenAtDone) => {
    notifyAgentDone(term.ownerId, term.id, agentName);
    // The number the resume recorder gave this done marker came back with
    // the verdict; an edge without one (not the primary handle) clears nothing.
    if (startsSeenAtDone !== undefined) {
      term.agentResumeRecorder?.agentEnded(agentName, startsSeenAtDone);
    }
  },
});
const terminalSockets = new Map<string, Set<ServerWebSocket<WsData>>>();
type TerminalReconnectState = {
  pendingReady: boolean;
  replaying: boolean;
  replayMode: "tmux" | "raw" | null;
};
const socketReconnectState = new WeakMap<
  ServerWebSocket<WsData>,
  TerminalReconnectState
>();
const utf8Decoder = new TextDecoder();
let bashIntegrationRcPathPromise: Promise<string> | null = null;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function hasVisibleUserInput(data: string | Uint8Array) {
  const text = typeof data === "string" ? data : utf8Decoder.decode(data);
  if (!text) return false;
  const withoutEscapeSequences = text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1bP[\s\S]*?(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[@-_]/g, "");
  return (
    /[^\x00-\x1f\x7f]/.test(withoutEscapeSequences) ||
    /[\r\n]/.test(withoutEscapeSequences)
  );
}

function sendReconnectLifecycle(
  ws: ServerWebSocket<WsData>,
  phase: "replay-start" | "replay-complete" | "ready",
  extra: Record<string, unknown> = {},
) {
  if (ws.readyState !== 1) return;
  ws.send(JSON.stringify({ type: "reconnect_lifecycle", phase, ...extra }));
}

function appendTerminalRuntimeEvent(
  terminalId: string,
  kind: "output" | "state" | "exit" | "lifecycle",
  payload: {
    data?: string | Uint8Array | null;
    dataJson?: Record<string, unknown> | null;
  } = {},
): void {
  void trackShutdownWrite(getFoundationState()
    .then((state) => {
      if (!getTerminalSession(state.db, terminalId)) return;
      appendTerminalEvent(state.db, {
        terminalId,
        kind,
        data: payload.data ?? null,
        dataJson: payload.dataJson ?? null,
      });
    })
    .catch((err) =>
      logFailure("events", `failed to append ${kind} event for ${terminalId}`, err),
    ));
}

function broadcastTerminalState(term: Terminal) {
  const sockets = terminalSockets.get(term.id);
  const statePayload = {
    type: "terminal_state" as const,
    running: term.running,
    lastExitCode: term.lastExitCode,
    agentName: term.agentName,
    agentState: term.agentState,
    agentTurnCompletedAt: term.agentTurnCompletedAt,
  };
  persistTerminalState(term, statePayload);
  if (!sockets || sockets.size === 0) return;
  const payload = JSON.stringify(statePayload);
  for (const ws of sockets) {
    try {
      ws.send(payload);
    } catch {
      // WebSocket closed
    }
  }
}

// S12: the stored copy of a terminal's state (a terminal_events row, replayed
// to a page that reconnects) is written at most once per
// STATE_EVENT_MIN_SPACING_MS per terminal; changes in between fold into one
// later row that holds the latest state. Open pages still get every change at
// once. State changes come from markers in the output, so without this a
// marker printed in a loop wrote one database row per marker.
const STATE_EVENT_MIN_SPACING_MS = 1_000;
function persistTerminalState(
  term: Terminal,
  statePayload: Record<string, unknown>,
) {
  const pace = (term.statePersist ??= { lastAt: 0, pending: null, timer: null });
  const now = Date.now();
  if (!pace.timer && now - pace.lastAt >= STATE_EVENT_MIN_SPACING_MS) {
    pace.lastAt = now;
    appendTerminalRuntimeEvent(term.id, "state", { dataJson: statePayload });
    return;
  }
  pace.pending = statePayload;
  if (pace.timer) return;
  pace.timer = setTimeout(
    () => {
      pace.timer = null;
      const pending = pace.pending;
      pace.pending = null;
      if (!pending) return;
      pace.lastAt = Date.now();
      appendTerminalRuntimeEvent(term.id, "state", { dataJson: pending });
    },
    Math.max(0, pace.lastAt + STATE_EVENT_MIN_SPACING_MS - now),
  );
}

// S11: record a tool-used marker event into the terminal's display-only ring.
// Untrusted in-band data: capped ring (last 50), per-terminal flood limit
// (fixed 1s window, max 20 — excess events dropped). Never drives task
// transitions, authz, or persisted state (deliberately NOT in
// broadcastTerminalState, whose payload lands in B6-retained state events).
const RECENT_TOOLS_MAX = 50;
const TOOL_EVENTS_PER_WINDOW = 20;
const TOOL_EVENT_WINDOW_MS = 1000;
function recordToolEvent(
  term: Terminal,
  event: { name: string; summary: string },
) {
  const now = Date.now();
  if (now - term.toolRate.windowStart >= TOOL_EVENT_WINDOW_MS) {
    term.toolRate.windowStart = now;
    term.toolRate.count = 0;
  }
  if (term.toolRate.count >= TOOL_EVENTS_PER_WINDOW) return;
  term.toolRate.count += 1;
  term.recentTools.push({ name: event.name, summary: event.summary, at: now });
  if (term.recentTools.length > RECENT_TOOLS_MAX) {
    term.recentTools.splice(0, term.recentTools.length - RECENT_TOOLS_MAX);
  }
}

function applyParsedShellIntegrationState(
  term: Terminal,
  parsed: ReturnType<typeof parseShellIntegrationChunk>,
  { emitOutput = true }: { emitOutput?: boolean } = {},
) {
  const wasRunning = term.running;
  let completedAgentTurn = false;
  term.shellIntegrationCarry = parsed.state.carry;
  term.agentMarkerActive = nextAgentMarkerActive(
    term.agentMarkerActive,
    parsed.events,
  );
  let stateChanged = false;
  if (term.running !== parsed.state.running) {
    term.running = parsed.state.running;
    stateChanged = true;
  }
  if (term.lastExitCode !== parsed.state.lastExitCode) {
    term.lastExitCode = parsed.state.lastExitCode;
    stateChanged = true;
  }
  if (term.agentName !== parsed.state.agentName) {
    if (term.agentName && term.agentName !== parsed.state.agentName) {
      clearAgentRespondingTimer(term);
    }
    term.agentName = parsed.state.agentName;
    onTerminalAgentChanged(term);
    if (parsed.state.agentName) {
      term.agentHasUserPrompt = false;
    }
    stateChanged = true;
  }
  if (term.agentState !== parsed.state.agentState) {
    term.agentState = parsed.state.agentState;
    stateChanged = true;
  }
  if (parsed.output && term.agentName) {
    const classifiedState = classifyAgentOutputPhase(
      term.agentName,
      parsed.output,
    );
    const nextAgentState = resolveAgentOutputState({
      currentState: term.agentState,
      classifiedState,
      hasUserPrompted: term.agentHasUserPrompt,
    });
    if (nextAgentState === "responding") {
      scheduleAgentThinkingFallback(term);
    } else if (nextAgentState === "thinking") {
      clearAgentRespondingTimer(term);
    }
    if (nextAgentState && term.agentState !== nextAgentState) {
      term.agentState = nextAgentState;
      stateChanged = true;
    }
  }
  for (const event of parsed.events) {
    if (event.type === "agent-turn-complete" && term.agentHasUserPrompt) {
      term.agentHasUserPrompt = false;
      term.agentTurnCompletedAt = Date.now();
      completedAgentTurn = true;
      stateChanged = true;
    }
  }
  if (stateChanged) {
    broadcastTerminalState(term);
  }
  // Only live output can create a notification. Replayed tmux capture is used
  // to rebuild state after reconnect and must never replay an old alert.
  if (emitOutput && completedAgentTurn) {
    notifyCompletionPush(term, "agent");
  } else if (emitOutput && wasRunning && !term.running) {
    notifyCompletionPush(term, "command");
  }

  // Surface agent-done edges (agent finished, terminal still alive) to
  // subscribers — the task runner validates terminal id + provider + verdict
  // file before acting, so this stays a plain notification.
  // The resume recorder reads the markers first: it numbers each done marker
  // of this read (how many agent starts it had seen before it), and the gate
  // carries that number to its verdict.
  const startsSeenAtEachDone = recordAgentResumeEvents(term, parsed.events);
  let doneIndex = 0;
  for (const event of parsed.events) {
    if (event.type === "agent-done") {
      const startsSeenAtDone = startsSeenAtEachDone?.[doneIndex];
      doneIndex += 1;
      // The gate checks the process list before anything acts on the edge:
      // the task runner's bridge, and (primary handle) the resume record.
      if (agentDoneBridge || isPrimaryHandle(term)) {
        agentDoneGate.edge(term, event.agentName, startsSeenAtDone);
      }
    } else if (event.type === "tool-used") {
      recordToolEvent(term, event);
    }
  }

  if (emitOutput && parsed.output) {
    // Live PTY output is a liveness signal for the reapers: an unattended
    // job streaming output (no keystrokes) must not be treated as idle. This
    // is the live-output path only — reconnect replay passes emitOutput:false.
    term.lastOutputAt = Date.now();
    appendScrollback(term.id, parsed.output);
    broadcastTerminalOutput(term.id, parsed.output);
    // While scrolled back, output can end copy-mode (-e at the bottom, `q`,
    // another viewer): refresh the indicator on a trailing throttle.
    terminalScrollControllers.get(term)?.onOutput();
  }
}

// S3 one-tap resume (design 6). The session row remembers the agent that is
// alive in it: recorded on the shell marker's agent start (name, validated
// id, folder), cleared when that agent has ended. An ENDED row that still
// names an agent therefore had its agent alive when the session died (tmux
// crash, reboot). The marker is forgeable pane output: the parser keeps only
// a UUID id, and the resume route validates every stored value again. S12b:
// the done marker clears nothing by itself; the agent-done gate's verdict
// (the agent's process is gone) does, through agentResumeRecorder.
function recordAgentResumeEvents(
  term: Terminal,
  events: ReturnType<typeof parseShellIntegrationChunk>["events"],
): number[] | null {
  // The resume record belongs to the session, not to each view of it.
  if (!isPrimaryHandle(term)) return null;
  // S12: the last start or done of this read, one write at a time per
  // terminal (services/agent-resume-writes.ts).
  term.agentResumeWriter ??= createAgentResumeWriter((intent) => {
    if (intent.type === "start") {
      const { agentName, sessionId } = intent;
      queueAgentResumeWrite(term, async (db) => {
        const cwd = await resolveAgentStartCwd(term);
        if (term.agentResumeClosedByUser) return;
        recordAgentSession(db, term.id, { agentName, sessionId, cwd });
      });
    } else if (intent.type === "ended") {
      const { agentName } = intent;
      queueAgentResumeWrite(term, (db) => {
        clearAgentSessionOf(db, term.id, agentName);
      });
    }
    // A plain "done" intent (a done marker not yet checked) is never handed
    // to this writer: the recorder passes on starts only.
    return term.agentResumeWrite ?? Promise.resolve();
  });
  term.agentResumeRecorder ??= createAgentResumeRecorder(term.agentResumeWriter);
  return term.agentResumeRecorder.output(events);
}

function queueAgentResumeWrite(
  term: Terminal,
  write: (db: FoundationState["db"]) => Promise<void> | void,
) {
  const previous = term.agentResumeWrite || Promise.resolve();
  term.agentResumeWrite = trackShutdownWrite(
    previous
      .then(async () => {
        const state = await getFoundationState();
        await write(state.db);
      })
      .catch((err) => {
        logFailure("resume", `agent row write failed for ${term.id}`, err);
      }),
  );
}

// The folder the agent runs in: the tmux pane's current path (the agent's own
// cwd while it runs in the foreground), else the terminal's last known cwd.
async function resolveAgentStartCwd(term: Terminal): Promise<string> {
  if (TMUX_BACKEND && term.sessionName && !term.exec) {
    try {
      const info = await getTmuxSessionInfo(term.sessionName);
      if (info.cwd && info.cwd.startsWith("/")) return info.cwd;
    } catch {
      // Fall back to the last known cwd below.
    }
  }
  return shownTerminalCwd(term);
}

// Isolation plan slice I10 (round 2): the folder shown for a terminal. For a
// brokered terminal, the folder its own tmux server last claimed (display
// only), else the folder the server checked; for a legacy terminal, its cwd.
function shownTerminalCwd(term: Terminal): string {
  return term.exec ? (term.reportedCwd ?? term.cwd) : term.cwd;
}

// S3 (operator decision): Resume is only for sessions that ended without
// the user closing them. An explicit close (DELETE, or the close-later window
// the user started running out) drops the row's resume data.
function forgetAgentResumeOnUserClose(
  db: FoundationState["db"],
  id: string,
) {
  const term = terminals.get(id);
  if (term) term.agentResumeClosedByUser = true;
  clearAgentSession(db, id);
}

function processShellIntegrationChunk(
  term: Terminal,
  chunk: string,
  options: { emitOutput?: boolean; source?: "live" | "pipe" } = {},
) {
  // Markers are read from one source per terminal, like notifications below:
  // the pipe log of a tmux terminal, else the live stream. The carry belongs
  // to that source, so a live chunk is never held in a marker the pipe split.
  const markerSource = term.tmuxPipePath ? "pipe" : "live";
  const parsed = parseShellIntegrationChunk(
    chunk,
    {
      carry: term.shellIntegrationCarry || "",
      running: term.running || false,
      lastExitCode:
        typeof term.lastExitCode === "number" ? term.lastExitCode : null,
      agentName: term.agentName || null,
      agentState: term.agentState || null,
    },
    { markers: (options.source || "live") === markerSource },
  );
  applyParsedShellIntegrationState(term, parsed, options);
  if (chunk) term.paneOutputSeq = (term.paneOutputSeq ?? 0) + 1;
  if (options.source === "pipe" && chunk) term.agentScreenDirty = true;
  processTerminalNotifications(term, chunk, options.source || "live");
  if (
    term.attention.progress &&
    parsed.events.some(
      (event) => event.type === "running-done" || event.type === "agent-done",
    )
  ) {
    // A finished command/agent cannot still be reporting progress.
    term.attention = { ...term.attention, progress: null };
  }
}

// Notification escapes are read from exactly one raw source per terminal:
// tmux swallows unknown OSC sequences (and passthrough is off), so tmux-backed
// terminals read them from the pipe-pane log; raw PTYs from the live stream.
// Pipe deltas start at the attach-time offset, so they are always new output.
function processTerminalNotifications(
  term: Terminal,
  chunk: string,
  source: "live" | "pipe",
) {
  const expectedSource = term.tmuxPipePath ? "pipe" : "live";
  if (source !== expectedSource) return;
  processTerminalTitle(term, chunk);
  processTerminalStatusReports(term, chunk);
  const parsed = parseTerminalNotifications(chunk, term.notificationParse);
  term.notificationParse = parsed.state;
  if (parsed.events.length === 0) return;
  const applied = applyTerminalNotificationEvents(
    term.attention,
    parsed.events,
    { now: Date.now(), agentName: term.agentName },
  );
  term.attention = applied.tracker;
  for (const event of parsed.events) {
    if (event.type === "progress") {
      term.agentOscProgress = formatProgressPayload(event);
    }
  }
  // New attention (needs input, done) is shown from the session list, which
  // the page refreshes on this signal (speed R3). Progress alone is not
  // signalled: a progress bar can update many times a second.
  if (applied.accepted.length > 0) agentsChangedCoalescer.notify(term.ownerId);
  for (const attention of applied.accepted) {
    if (attention.kind === "needs-input") {
      // Once per blocked episode: the screen rule may already have pushed
      // for this prompt (design 1.6).
      if (shouldSendNotificationInputPush(term.agentStatusRecord)) {
        notifyCompletionPush(term, "input");
        term.agentStatusRecord = markBlockedEpisodePushed(
          term.agentStatusRecord,
        );
      }
    } else if (attention.kind === "done") {
      notifyCompletionPush(term, "agent");
    }
  }
}

// The window title, the progress and the screen-rule status belong to the
// agent that produced them.
function onTerminalAgentChanged(term: Terminal) {
  term.agentOscTitle = "";
  updateShownAgentTitle(term);
  term.agentOscProgress = "";
  syncAgentStatusRecord(term);
}

// New agent: reset and start the 3 s grace. No agent: clear, raise nothing.
// An OSC 7501 report read just before the agent was named applies now.
function syncAgentStatusRecord(term: Terminal) {
  const step = syncAgentStatusAgent(
    term.agentStatusRecord,
    term.agentName,
    Date.now(),
    { lastInputPushAt: term.lastInputPushAt ?? null },
  );
  term.agentStatusRecord = step.record;
  if (term.agentStatusRecheckTimer) {
    clearTimeout(term.agentStatusRecheckTimer);
    term.agentStatusRecheckTimer = null;
  }
  runAgentStatusEffects(term, step.effects);
}

// OSC 7501, the agent's own status report (program-status.ts, design
// docs/plans/2026-12-12-agent-reported-status-design.md). Untrusted output:
// it changes the status badge and may raise the attention and the push a
// screen rule could raise (runAgentStatusEffects), nothing else. It never
// types, resumes or ends anything, and never reaches the agent-done gate. The
// probe "ESC ] 7501 ; ?" is never answered.
function processTerminalStatusReports(term: Terminal, chunk: string) {
  const parsed = parseProgramStatusReports(chunk, term.programStatusParse);
  term.programStatusParse = parsed.state;
  if (parsed.reports.length === 0) return;
  if (term.agentStatusRecord.agentName !== term.agentName) {
    syncAgentStatusRecord(term);
  }
  for (const report of parsed.reports) {
    const step = applyAgentStatusReport(term.agentStatusRecord, report, {
      now: Date.now(),
      lastInputPushAt: term.lastInputPushAt ?? null,
    });
    term.agentStatusRecord = step.record;
    runAgentStatusEffects(term, step.effects);
  }
}

// The latest OSC 0/2 title, input of the osc_title screen-rule region. (S1a
// raised Codex "Action Required" here; the vendored codex.toml rule
// osc_title_blocked now does that through the screen-rule evaluator.)
function processTerminalTitle(term: Terminal, chunk: string) {
  const parsed = parseLatestOscTitle(chunk, term.oscTitleParse);
  term.oscTitleParse = parsed.state;
  if (parsed.title === null) return;
  term.agentOscTitle = parsed.title;
  updateShownAgentTitle(term);
}

// The session title (audit 2026-12-11, H3): an agent's window title names its
// tab and its Agents row. Only while DeckTerm knows an agent runs: a shell's
// title is usually user@host:folder and must not replace the folder name. A
// change wakes the person's pages through the paced title signal; the
// animated glyph agents put in front is cleaned away, so it changes nothing.
// The one place that decides the shown title: called wherever the raw title
// or the agent's name is set or restored (a new title, an agent change, a
// re-attach after an attach exit or a restart).
function updateShownAgentTitle(term: Terminal) {
  const next = term.agentName ? cleanAgentTitle(term.agentOscTitle) : "";
  if (next === (term.agentTitle ?? "")) return;
  term.agentTitle = next;
  if (terminals.get(term.id) === term) {
    agentTitleSignal.changed(term.id, term.ownerId);
  }
}

function clearAgentRespondingTimer(term: Terminal) {
  if (!term.agentRespondingTimer) return;
  clearTimeout(term.agentRespondingTimer);
  term.agentRespondingTimer = null;
}

function scheduleAgentThinkingFallback(term: Terminal) {
  clearAgentRespondingTimer(term);
  const idleMs =
    term.agentName === "claude"
      ? CLAUDE_AGENT_RESPONDING_IDLE_MS
      : AGENT_RESPONDING_IDLE_MS;
  term.agentRespondingTimer = setTimeout(() => {
    const current = terminals.get(term.id);
    if (!current || current !== term) return;
    term.agentRespondingTimer = null;
    if (!term.agentName || term.agentState !== "responding") {
      return;
    }
    term.agentState = "thinking";
    broadcastTerminalState(term);
  }, idleMs);
}

async function finalizeReconnectReady(
  ws: ServerWebSocket<WsData>,
  terminalId: string,
  term: Terminal,
) {
  if (TMUX_BACKEND) {
    if (term.sessionName) {
      try {
        await requestTerminalResize(term, term.cols, term.rows);
        await sendTmuxPaneCapture(ws, term, terminalId, {
          waitMs: 120,
          reason: "refresh",
        });
      } catch (err) {
        logFailure("reconnect", `tmux refresh capture failed for ${terminalId}`, err);
      }
    }
    sendReconnectLifecycle(ws, "ready");
    return;
  }

  try {
    const originalCols = term.cols;
    const originalRows = term.rows;
    term.terminal.resize(Math.max(1, originalCols - 1), originalRows);
    await sleep(120);
    term.terminal.resize(originalCols, originalRows);
  } catch (err) {
    logFailure("reconnect", `redraw resize failed for ${terminalId}`, err);
  } finally {
    sendReconnectLifecycle(ws, "ready");
  }
}

// Rate limiting state (B7: per-owner buckets + global backstop). ownerId
// always comes from the server-side resolved actor — never from client
// input — and unauthenticated requests are rejected before any limiter
// check (D-B7-1).
const rateLimitState = createTerminalRateLimiter({
  windowMs: RATE_LIMIT_WINDOW_MS,
  perUserMax: RATE_LIMIT_PER_USER_MAX,
  globalMax: RATE_LIMIT_GLOBAL_MAX,
});

// B7 (D-B7-2): per-owner session policy seam. Env defaults only for now —
// C3 adds the admin-managed per-user policy store + UX on this seam. The
// `policy.` settings prefix is reserved (rejected in PUT /api/settings) so
// nothing can squat on it via actor-scoped self-service before C3.
//
// Both windows are 0 (= never reap) unless the deployment sets them; the
// callers check with isReaperEnabled() before comparing. See
// services/session-reaper-policy.ts.
function resolveSessionPolicy(_ownerId: string): {
  idleTimeoutMs: number;
  detachedTtlMs: number;
} {
  return {
    idleTimeoutMs: TERMINAL_IDLE_TIMEOUT_MS,
    detachedTtlMs: DECKTERM_ORPHAN_TTL_MS_DEFAULT,
  };
}

// =============================================================================
// CLIPBOARD IMAGE HELPERS
// =============================================================================

// Ensure clipboard directory exists
async function ensureClipboardDir() {
  try {
    // Service-owned, 0700 (B4 / Codex #14): no other account can plant a symlink
    // or read a pasted image in a shared world-accessible /tmp dir.
    await mkdir(CLIPBOARD_IMAGES_DIR, { recursive: true, mode: 0o700 });
  } catch {
    // Directory exists
  }
  // mkdir's mode only applies on creation — a PRE-EXISTING path could be a
  // symlink or an attacker-owned dir (Codex integrated #2). Verify + reharden;
  // refuse to use an unsafe path so the write below never targets it.
  const st = lstatSync(CLIPBOARD_IMAGES_DIR);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error("clipboard dir is not a real directory");
  }
  const myUid = process.getuid?.() ?? -1;
  if (st.uid !== myUid) {
    throw new Error("clipboard dir is not owned by the service account");
  }
  if ((st.mode & 0o777) !== 0o700) {
    chmodSync(CLIPBOARD_IMAGES_DIR, 0o700);
  }
}

// The first bytes every file of each kind the image route accepts begins
// with, by the extension the route stores it under. The route used to
// believe the kind it was told (a raw body's Content-Type; for a form, Bun
// takes the part's kind from its file name) and stored whatever came under
// an image's name, an empty file too; the terminal is then handed that path
// and a program opens it as a picture.
const CLIPBOARD_IMAGE_KINDS: Record<
  string,
  { name: string; matches: (bytes: Uint8Array) => boolean }
> = {
  png: {
    name: "PNG",
    matches: (b) =>
      startsWithBytes(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  },
  jpg: { name: "JPEG", matches: (b) => startsWithBytes(b, [0xff, 0xd8, 0xff]) },
  gif: {
    name: "GIF",
    matches: (b) =>
      startsWithBytes(b, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) ||
      startsWithBytes(b, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61]),
  },
  // "RIFF", four bytes of length, "WEBP".
  webp: {
    name: "WebP",
    matches: (b) =>
      startsWithBytes(b, [0x52, 0x49, 0x46, 0x46]) &&
      startsWithBytes(b.subarray(8), [0x57, 0x45, 0x42, 0x50]),
  },
};

function startsWithBytes(bytes: Uint8Array, prefix: number[]): boolean {
  return (
    bytes.length >= prefix.length && prefix.every((value, i) => bytes[i] === value)
  );
}

/** Null when the picture may be stored under this extension, else the
 *  refusal (a plain 400 with a sentence the page shows as it is). */
function clipboardImageRefusal(
  extension: string,
  bytes: Uint8Array,
): { error: string; reason: string } | null {
  if (bytes.length === 0) {
    return { error: "The picture is empty.", reason: "image_empty" };
  }
  const kind = CLIPBOARD_IMAGE_KINDS[extension];
  if (!kind || !kind.matches(bytes)) {
    return {
      error: `The picture is not a ${kind?.name ?? extension} image.`,
      reason: "image_content_mismatch",
    };
  }
  return null;
}

// Cleanup old clipboard images (called periodically)
async function cleanupClipboardImages() {
  try {
    const files = await readdir(CLIPBOARD_IMAGES_DIR);
    const now = Date.now();

    for (const file of files) {
      const filePath = join(CLIPBOARD_IMAGES_DIR, file);
      try {
        const fileStat = await stat(filePath);
        if (now - fileStat.mtimeMs > CLIPBOARD_IMAGE_TTL_MS) {
          await unlink(filePath);
          console.log(`[Clipboard] Cleaned up old image: ${file}`);
        }
      } catch {
        // File may have been deleted
      }
    }
  } catch {
    // Directory may not exist yet
  }
}

/**
 * Isolation plan slice I11: where a pasted image goes under per-user
 * isolation. The same gates as a file upload there: `resolveExecFsContext`
 * (a known, enabled person with an active Unix account link; each refusal is
 * audited) and `root.use` on the root that is the account's own home (the
 * real path of its passwd home, the path the mapping provisions as a root).
 * Nothing is written here; the caller writes as the person.
 */
async function resolveClipboardHomeTarget(c: any): Promise<
  | {
      ok: true;
      ctx: Extract<FsExecutorContext, { kind: "brokered" }>;
      home: string;
    }
  | { ok: false; status: number; body: Record<string, unknown> }
> {
  const execCtx = await resolveExecFsContext(c, "clipboard");
  if (!execCtx.ok) return execCtx;
  const ctx = execCtx.ctx;
  const state = await getFoundationState();
  const actor = getCurrentActor(c);
  const personId = auditPersonId(state, actor);
  const deny = (reason: string) => {
    writeAuditEvent(state.db, {
      actorUserId: personId,
      action: "clipboard.write",
      resourceType: "surface",
      resourceId: "clipboard",
      decision: "deny",
      reason,
      data: { osIsolation: true, actorSource: actor.source },
    });
    return {
      ok: false as const,
      status: 403,
      body: {
        error: "No home folder to paste into",
        reason,
        surface: "clipboard",
      },
    };
  };
  // Only reached with isolation on, where the context is never legacy.
  if (ctx.kind !== "brokered") return deny("clipboard_not_brokered");
  const stateDir = resolveStateDir();
  let facts: ReturnType<typeof gatherOsAccountFacts>;
  try {
    facts = gatherOsAccountFacts(
      ctx.osUsername,
      osMappingProtectedPathsFor(stateDir),
    );
  } catch (err) {
    if (!(err instanceof OsAccountUncheckedError)) throw err;
    writeAuditEvent(state.db, {
      actorUserId: personId,
      action: "clipboard.write",
      resourceType: "surface",
      resourceId: "clipboard",
      decision: "deny",
      reason: "os_account_unchecked",
      data: {
        osIsolation: true,
        actorSource: actor.source,
        failedLookup: err.message,
      },
    });
    return {
      ok: false,
      ...isolationRefusal("os_account_unchecked", { surface: "clipboard" }),
    };
  }
  if (!facts.exists || facts.uid !== ctx.uid || !facts.home.startsWith("/")) {
    return deny("clipboard_home_missing");
  }
  // The person's home as the server stored it: through links the root helper
  // would follow only (root and this person; slice I14, fix round 2), else as
  // spelled. The folder must exist.
  let home: string | null = null;
  try {
    await realpath(facts.home);
    const walk = resolveTrustedPath(facts.home, { trustedUids: [0, ctx.uid] });
    home =
      walk.kind === "resolved"
        ? canonicalizeLexical(walk.path)
        : walk.kind === "untrusted_link"
          ? canonicalizeLexical(facts.home)
          : null;
  } catch {
    home = null;
  }
  if (!home || home === "/") return deny("clipboard_home_missing");
  const root = state.roots.find((r) => canonicalizeLexical(r.path) === home);
  if (!root) return deny("clipboard_home_not_root");
  const rootAuth = await requireFoundationCapability({
    actor,
    capability: "root.use",
    resourceType: "root",
    resourceId: root.id,
    data: { cwd: home, osIsolation: true, surface: "clipboard" },
  });
  if (!rootAuth.ok) {
    return {
      ok: false,
      status: rootAuth.status,
      body: foundationGateJson(rootAuth),
    };
  }
  return { ok: true, ctx, home };
}

/**
 * The paste gate with isolation off: only a known, enabled person may write a
 * pasted image into the service's folder. The order follows
 * `requireFoundationCapability`: the legacy bypass (CI, tests, development)
 * allows everyone; an identity conflict is refused; a disabled person is
 * refused, also in the edge-protected tunnel mode; that mode then allows an
 * actor without a user row; otherwise a user row is required. Each refusal is
 * audited; an allowed paste writes no audit row.
 */
async function requireClipboardWriter(
  c: any,
): Promise<
  { ok: true } | { ok: false; status: 403; body: Record<string, unknown> }
> {
  if (isFoundationLegacyBypassEnabled()) return { ok: true };
  const state = await getFoundationState();
  const actor = getCurrentActor(c);
  const deny = (reason: string, actorUserId: string) => {
    writeAuditEvent(state.db, {
      actorUserId,
      action: "clipboard.write",
      resourceType: "surface",
      resourceId: "clipboard",
      decision: "deny",
      reason,
      data: { osIsolation: false, actorSource: actor.source },
    });
    return {
      ok: false as const,
      status: 403 as const,
      body: {
        error: "Pasting an image needs a known, enabled DeckTerm account",
        reason,
        surface: "clipboard",
      },
    };
  };
  let canonical: { ownerId: string; user: FoundationUser | null };
  try {
    canonical = resolveCanonicalOwnerId(state, actor);
  } catch (err) {
    if (err instanceof IdentityConflictError) {
      return deny("identity_conflict", actor.id);
    }
    throw err;
  }
  if (canonical.user?.disabled) return deny("user_disabled", canonical.ownerId);
  if (isEdgeProtectedTunnelMode(process.env)) return { ok: true };
  if (!canonical.user) return deny("known_user_required", canonical.ownerId);
  return { ok: true };
}

/**
 * Isolation plan slice I11: write a pasted image as the person, through the
 * brokered file helper, into `<home>/.deckterm-clipboard` (created 0700; the
 * file 0600, never replacing anything). The helper opens the home and the
 * folder without following a link, so a link planted there is refused, and it
 * runs as the person's uid, so at most it writes where that account may.
 */
async function pasteClipboardImageIntoHome(
  c: any,
  target: { ctx: Extract<FsExecutorContext, { kind: "brokered" }>; home: string },
  extension: string,
  imageData: Uint8Array,
): Promise<Response> {
  const fx = getFsExecutor(target.ctx);
  const random = Math.random().toString(36).slice(2, 8);
  const filename = `clipboard-${Date.now()}-${random}.${extension}`;
  const relPath = `${CLIPBOARD_HOME_FOLDER}/${filename}`;
  try {
    try {
      await fx.mkdir(target.home, CLIPBOARD_HOME_FOLDER, 0o700);
    } catch (err) {
      if (!(err instanceof FsExecError && err.code === "exists")) throw err;
    }
    await fx.create(target.home, relPath, Buffer.from(imageData), 0o600);
  } catch (err) {
    console.error("[Clipboard] Image upload error (isolation):", err);
    if (err instanceof FsExecError) return fsErrorResponse(c, err, "Upload failed");
    return c.json({ error: "Upload failed" }, 500);
  }
  // Old images are removed after the answer, as the person, best effort.
  void removeOldClipboardImagesInHome(fx, target.home);
  const path = `${target.home}/${relPath}`;
  console.log(
    `[Clipboard] Image saved as ${target.ctx.osUsername}: ${path} (${imageData.length} bytes)`,
  );
  return c.json({ success: true, path, filename, size: imageData.length });
}

/** The person's own pasted images older than the service's age limit, in the
 *  home folder: regular files with this route's names only, at most
 *  `CLIPBOARD_HOME_CLEANUP_MAX` per paste, each removed by the helper as the
 *  person. Errors are ignored (the next paste tries again). */
async function removeOldClipboardImagesInHome(
  fx: FsExecutor,
  home: string,
): Promise<void> {
  try {
    const now = Date.now();
    const old = (await fx.list(home, CLIPBOARD_HOME_FOLDER))
      .filter(
        (e) =>
          e.kind === "file" &&
          CLIPBOARD_IMAGE_NAME_RE.test(e.name) &&
          now - e.mtimeMs > CLIPBOARD_IMAGE_TTL_MS,
      )
      .slice(0, CLIPBOARD_HOME_CLEANUP_MAX);
    for (const entry of old) {
      try {
        await fx.remove(home, `${CLIPBOARD_HOME_FOLDER}/${entry.name}`, false);
      } catch {
        // gone already, or not removable: left for the next paste
      }
    }
  } catch {
    // the folder could not be listed: nothing to remove now
  }
}

// Clipboard initialization and cleanup start only after exclusive state ownership.

export async function reconcileSessionsOnStartup(
  db: Database,
): Promise<number> {
  if (!TMUX_BACKEND) {
    // Raw PTYs cannot survive a restart, and the shutdown-time ended write
    // can be bypassed entirely (SIGKILL, crash) — an active row here is
    // unattachable by definition, so end it. This deliberately includes rows
    // created by a tmux-mode deployment later switched to raw: the raw
    // backend cannot attach them either, and an "active" catalog entry no
    // surface can reach is a lie (same end-don't-adopt policy as the OS
    // isolation branch below). The tmux shells themselves are NOT killed;
    // switching back to tmux mode will not auto-recover the ended rows.
    let fixed = 0;
    try {
      const activeSessions = db
        .query("SELECT id FROM terminal_sessions WHERE status = 'active'")
        .all() as { id: string }[];
      for (const session of activeSessions) {
        try {
          markTerminalSessionEnded(db, session.id);
          fixed++;
        } catch (err) {
          console.error(
            `[reconciliation] Failed to end zombie raw-mode session ${session.id}:`,
            err,
          );
        }
      }
      if (fixed > 0) {
        console.log(
          `[reconciliation] Ended ${fixed} zombie raw-mode session(s) on startup`,
        );
      }
    } catch (err) {
      console.error(
        "[reconciliation] Error during raw-mode startup reconciliation:",
        err,
      );
    }
    return fixed;
  }
  // An older release deletes the row of a linked view without its record.
  try {
    deleteLinkedViewsWithoutSession(db);
  } catch (err) {
    console.error(
      "[reconciliation] Deleting the records of linked views without a session failed:",
      err,
    );
  }
  let fixed = 0;
  try {
    const recordedSessions = db
      .query(
        "SELECT id, actor_user_id, exec_kind, os_uid FROM terminal_sessions WHERE status = 'active'",
      )
      .all() as {
      id: string;
      actor_user_id: string | null;
      exec_kind: "legacy" | "brokered" | null;
      os_uid: number | null;
    }[];
    // Isolation plan slice I7 (design 5.4): under isolation no row is ended
    // wholesale any more and no scope is stopped just because the server
    // restarted. Each row is judged by the adoption decision: a session that
    // passes every check (brokered, bound at creation, same person, same
    // mapping, same account, the broker's own server, the same tmux session)
    // is kept and attached in the background; every other row is ended with
    // one audit reason, a scope is stopped only for a revocation reason, and a
    // row the broker cannot tell about is left active. A legacy row is never
    // resurrected under isolation, and nothing here asks the shared tmux
    // server (B2 §4.4.3, Codex #8 + integrated-review #3/#6 still hold).
    if (isOsIsolationEnabled(process.env)) {
      return await reconcileIsolatedSessionsOnStartup(db, recordedSessions);
    }
    // A session started under isolation runs in a person's own tmux server.
    // The shared one knows nothing of it, so its row is left as it is.
    const activeSessions = recordedSessions.filter(
      (session) => session.exec_kind !== "brokered",
    );
    // Limits S11: ONE bounded list-sessions call decides every row. A probe
    // per row (each allowed 5 s) kept the port closed for rows x 5 s when the
    // tmux server did not answer. No answer leaves every row as it is.
    const listing =
      activeSessions.length > 0 && tmuxTerminalBackend
        ? await tmuxTerminalBackend.listSessionLiveness(STARTUP_TMUX_TIMEOUT_MS)
        : null;
    if (listing?.kind === "unknown") {
      startupTmuxNoAnswer.add("session reconciliation");
      console.warn(
        `[reconciliation] tmux did not answer list-sessions within ${STARTUP_TMUX_TIMEOUT_MS} ms (stopped or wedged server?); leaving all ${activeSessions.length} active row(s) as they are`,
      );
      return 0;
    }
    for (const session of activeSessions) {
      const sessionName = tmuxSessionNameOf(db, session.id);
      // Only proof of absence ends a row. An unreachable tmux server (EACCES,
      // protocol mismatch after a tmux upgrade, a wedged server) used to read
      // as "every session is missing" and ended live sessions wholesale.
      const liveness: TmuxSessionLiveness = !listing
        ? await tmuxSessionLiveness(sessionName)
        : listing.kind === "no_server"
          ? "missing"
          : listing.kind === "listed"
            ? listing.names.has(sessionName)
              ? "alive"
              : "missing"
            : "unknown";
      if (liveness === "missing") {
        markTerminalSessionEnded(db, session.id);
        fixed++;
        console.log(
          `[reconciliation] Closed zombie session ${session.id} (DB was active, but tmux session was missing)`,
        );
      } else if (liveness === "unknown") {
        console.warn(
          `[reconciliation] tmux session ${sessionName} for ${session.id} is unknown (tmux server unreachable or not answering); leaving the row active`,
        );
      }
    }
  } catch (err) {
    console.error(
      "[reconciliation] Error during startup session reconciliation:",
      err,
    );
  }
  return fixed;
}

// A stopped or wedged tmux server whose socket still exists never answers;
// startup waits this long for the environment scrub and for session recovery
// each, then opens the port anyway.
const STARTUP_TMUX_TIMEOUT_MS = envNumber("DECKTERM_STARTUP_TMUX_TIMEOUT_MS");
let startupTmuxRecoveryAbandoned = false;
// Limits S11: the start-up steps that got no answer from tmux; start-up
// reports them once with the health check's tmux line (reportStartupTmuxFault).
const startupTmuxNoAnswer = new Set<string>();

// Recover existing tmux sessions on startup (for TMUX_BACKEND)
async function recoverTmuxSessions(): Promise<number> {
  if (!TMUX_BACKEND) return 0;
  // This walk reads the SHARED tmux socket as the service account. Under
  // isolation a person's sessions live in their own server and are judged
  // row by row (reconcileIsolatedSessionsOnStartup), never here.
  if (isOsIsolationEnabled(process.env)) return 0;

  try {
    const sessions =
      await tmuxTerminalBackend!.listSessions(TMUX_SESSION_PREFIX);
    const prunedLogs = await tmuxTerminalBackend!.pruneOrphanPipeLogs();
    if (prunedLogs > 0) {
      console.log(`[tmux] Removed ${prunedLogs} orphaned pipe log(s)`);
    }

    let recovered = 0;
    const state = await getFoundationState();

    for (const sessionName of sessions) {
      // Startup gave up waiting on tmux: the port is open and lazy restore
      // owns these sessions now.
      if (startupTmuxRecoveryAbandoned) break;
      // One session that fails to attach must not strand every session
      // listed after it.
      try {
        if (await recoverTmuxSession(state, sessionName)) recovered++;
      } catch (err) {
        console.error(`[tmux] Failed to recover session ${sessionName}:`, err);
      }
    }
    if (!startupTmuxRecoveryAbandoned) await endLinkedViewsOfEarlierStart(state);

    return recovered;
  } catch (err) {
    if (err instanceof TmuxNoAnswerError) {
      // Limits S11: not "no sessions": the server did not answer. Lazy
      // restore gives the sessions back once it does.
      startupTmuxNoAnswer.add("session recovery");
      console.error(`[tmux] session recovery: ${err.message}; recorded sessions are restored when they are next opened`);
      return 0;
    }
    // tmux not running or no sessions - that's fine
    console.log("[tmux] No existing sessions to recover");
    return 0;
  }
}

/** The linked views that were open before this start: none is opened again.
 *  Each row ends, and with the last view of a session that session. One whose
 *  stop is not proven stays active and is tried again. */
async function endLinkedViewsOfEarlierStart(state: FoundationState): Promise<void> {
  const views = listActiveSessionIds(state.db).filter(
    (id) =>
      !terminals.has(id) &&
      isLinkedView(state.db, id) &&
      getTerminalSession(state.db, id)?.execKind !== "brokered",
  );
  await Promise.all(views.map((id) => runAutomaticEnd(endOfLinkedView(state, id))));
}

async function recoverTmuxSession(
  state: FoundationState,
  sessionName: string,
): Promise<boolean> {
  const parsed = parseTmuxSessionName(sessionName, TMUX_SESSION_PREFIX);
  if (!parsed) return false;

  const { terminalId: id } = parsed;
  const recordedSession = getTerminalSession(state.db, id);
  if (!recordedSession) {
    console.warn(
      `[tmux] Orphan session found: ${sessionName}, skipping recovery`,
    );
    return false;
  }
  // Its session is in a person's own tmux server, not in this one.
  if (recordedSession.execKind === "brokered") return false;
  if (recordedSession.status !== "active") {
    // Its row is ended, so no surface can ever reach this session again. It
    // outlived its row only because another terminal (a linked view) still
    // used it when the row ended, or because its stop failed; once neither a
    // terminal nor an active view uses it, nothing would ever stop the shell
    // or the agent in it.
    if (!terminals.has(id) && !tmuxSessionUsedElsewhere(state.db, sessionName, id)) {
      console.warn(
        `[tmux] Session ${sessionName} outlived its ${recordedSession.status} row and no view uses it; ending it`,
      );
      await stopSessionOfEndedRow(state, recordedSession, sessionName);
    } else {
      console.warn(
        `[tmux] Inactive database session found for ${sessionName} (${recordedSession.status}), skipping recovery`,
      );
    }
    return false;
  }
  if (terminals.has(id)) return false;
  // A disabled person's session is not opened again: it is to be ended
  // (endsOfDisabledPeople).
  const personId = recordedSession.actorUserId;
  if (isPersonDisabled(state, personId) || isAccessBeingTakenFrom(personId)) return false;

  await attachRecordedTmuxSession(state, recordedSession, sessionName);
  console.log(
    `[tmux] Recovered session: ${sessionName} -> terminal ${id} (root: ${recordedSession.rootId || "unknown"})`,
  );
  return true;
}

/** Stops a session that only an ended row names. There is no row left to keep
 *  active, so a stop that is not proven is logged and the next start tries
 *  again. */
async function stopSessionOfEndedRow(
  state: FoundationState,
  { id, actorUserId }: RecordedTerminalSession,
  sessionName: string,
): Promise<void> {
  let error: unknown;
  const target = sessionStopTarget(state, id, sessionName, null, (err) => {
    error = err;
  });
  const stop = await stopSession(target, {
    mayStop: () => !terminals.has(id) && !isAccessBeingTakenFrom(actorUserId),
    limits: sessionEndSeams.limits,
  });
  if (stop.outcome !== "failed") return;
  logFailure("tmux", `could not end ${sessionName} (${stop.detail})`, error);
}

function resolveRecoveredOwnerEmail(
  state: FoundationState,
  actorUserId: string | null,
): string {
  if (!actorUserId) return "recovered";
  const row = state.db
    .query("SELECT email FROM users WHERE id = ?")
    .get(actorUserId) as { email: string | null } | null;
  return row?.email || actorUserId;
}

async function tmuxSessionLiveness(
  sessionName: string,
): Promise<TmuxSessionLiveness> {
  // Unreachable in tmux mode (the backend always exists there); "unknown"
  // keeps a caller from ending a row it has no way to probe.
  if (!TMUX_BACKEND || !tmuxTerminalBackend) return "unknown";
  return tmuxTerminalBackend.sessionLiveness(sessionName);
}

// GET /api/terminals runs every few seconds per open tab; while the tmux
// server stays unreachable, say so once a minute per session, not per poll.
const TMUX_LIVENESS_UNKNOWN_WARN_INTERVAL_MS = 60_000;
const tmuxLivenessUnknownWarnedAt = new Map<string, number>();

function warnTmuxLivenessUnknown(id: string, sessionName: string) {
  const now = Date.now();
  const last = tmuxLivenessUnknownWarnedAt.get(id) ?? -Infinity;
  if (now - last < TMUX_LIVENESS_UNKNOWN_WARN_INTERVAL_MS) return;
  tmuxLivenessUnknownWarnedAt.set(id, now);
  console.warn(
    `[tmux] tmux session ${sessionName} for ${id} is unknown (tmux server unreachable or not answering); not restoring it now, row stays active`,
  );
}

/**
 * Builds the managed terminal for a recorded, still-active tmux session that
 * nothing in this process is attached to (startup recovery, lazy restore).
 */
async function attachRecordedTmuxSession(
  state: FoundationState,
  recordedSession: RecordedTerminalSession,
  sessionName: string,
): Promise<Terminal> {
  const ownerId = recordedSession.actorUserId || "unknown";
  const ownerEmail = resolveRecoveredOwnerEmail(
    state,
    recordedSession.actorUserId,
  );
  const { cwd, cols, rows, panePid, paneCurrentCommand } =
    await getTmuxSessionInfo(sessionName);
  const paneCapture = await captureTmuxPane(sessionName);
  const processTree = panePid > 0 ? await getProcessTreeArgs(panePid) : [];
  const recoveredRuntimeState = inferTmuxRuntimeState({
    paneCurrentCommand,
    processTree,
    capture: paneCapture,
    previousCapture: "",
    previousState: {
      running: false,
      lastExitCode: null,
      agentName: null,
      agentState: null,
    },
    hasUserPrompted: true,
  });

  // Another path may have attached this id while tmux was queried above.
  const raced = terminals.get(recordedSession.id);
  if (raced) return raced;

  const restoredTerminal = await createManagedTerminal({
    id: recordedSession.id,
    // The recorded cwd stays metadata (root mapping, labels). The attach
    // client is spawned in the live pane cwd; the backend falls back to HOME
    // or / when that is gone too (a removed task worktree).
    cwd: recordedSession.cwd || cwd,
    attachCwd: cwd,
    cols,
    rows,
    ownerId,
    ownerEmail,
    sessionName,
    initialRuntimeState: recoveredRuntimeState,
    initialLastExitCode: recoveredRuntimeState.lastExitCode,
    initialScrollback: paneCapture,
  });
  restoredTerminal.hadSocketConnection = true;
  restoredTerminal.terminationScheduledAt =
    recordedSession.terminationScheduledAt
      ? parseSessionTimestamp(recordedSession.terminationScheduledAt)
      : undefined;
  return restoredTerminal;
}

// Concurrent GET /api/terminals polls and a WebSocket upgrade can all find
// the same active row with nothing attached in memory. They share ONE
// restore: separate restores would each spawn a managed terminal (and a tmux
// attach client), and all but the last would be orphaned.
const tmuxRestoreFlights = new Map<string, Promise<Terminal | null>>();

// A row whose restore throws (it never should, but one bad row must not take
// the whole catalog or a reconnect down with it) is logged at most once a
// minute per id and left active: the caller serializes it as detached, or
// answers the upgrade with 503, and the next ask retries.
const TMUX_RESTORE_FAILURE_WARN_INTERVAL_MS = 60_000;
const tmuxRestoreFailureWarnedAt = new Map<string, number>();

function restoreRecordedTmuxSessionSafely(
  state: FoundationState,
  recordedSession: RecordedTerminalSession,
): Promise<Terminal | null> {
  return restoreRecordedTmuxSession(state, recordedSession).then(
    (term) => {
      tmuxRestoreFailureWarnedAt.delete(recordedSession.id);
      return term;
    },
    (err) => {
      const now = Date.now();
      const last =
        tmuxRestoreFailureWarnedAt.get(recordedSession.id) ?? -Infinity;
      if (now - last >= TMUX_RESTORE_FAILURE_WARN_INTERVAL_MS) {
        tmuxRestoreFailureWarnedAt.set(recordedSession.id, now);
        console.error(
          `[tmux] Failed to restore session for ${recordedSession.id}; row stays active, will retry on the next request:`,
          err,
        );
      }
      return null;
    },
  );
}

function restoreRecordedTmuxSession(
  state: FoundationState,
  recordedSession: RecordedTerminalSession,
): Promise<Terminal | null> {
  if (!TMUX_BACKEND || recordedSession.status !== "active") {
    return Promise.resolve(null);
  }

  const id = recordedSession.id;
  const existing = terminals.get(id);
  if (existing) return Promise.resolve(existing);

  const inFlight = tmuxRestoreFlights.get(id);
  if (inFlight) return inFlight;
  // Its session is being ended: nothing is attached to it meanwhile. When the
  // end fails, the next ask restores it.
  if (terminalEnds.has(id)) return Promise.resolve(null);

  // Every caller awaits the returned promise, so a rejection is handled.
  const flight: Promise<Terminal | null> = restoreRecordedTmuxSessionNow(
    state,
    recordedSession,
  ).finally(() => {
    if (tmuxRestoreFlights.get(id) === flight) tmuxRestoreFlights.delete(id);
  });
  tmuxRestoreFlights.set(id, flight);
  return flight;
}

async function restoreRecordedTmuxSessionNow(
  state: FoundationState,
  recordedSession: RecordedTerminalSession,
): Promise<Terminal | null> {
  const id = recordedSession.id;
  // While a person's access is being taken away, that alone decides about
  // their sessions. Under isolation, judging the row here would start the same
  // once more, and whoever asks would wait for both.
  if (isAccessBeingTakenFrom(recordedSession.actorUserId)) return null;
  // Isolation plan slice I7: under isolation no row is probed or attached
  // through the shared tmux server; the adoption decision judges it.
  if (isOsIsolationEnabled(process.env)) {
    const ownName = buildTmuxSessionName({
      namespace: TMUX_SESSION_NAMESPACE,
      terminalId: id,
    });
    return restoreIsolatedSessionNow(state, recordedSession, ownName);
  }
  // A disabled person's session is not opened again: it is to be ended
  // (endsOfDisabledPeople).
  if (isPersonDisabled(state, recordedSession.actorUserId)) return null;
  // A session started under isolation runs in a person's own tmux server: the
  // shared one is not asked about it, and its row stays as it is.
  if (recordedSession.execKind === "brokered") return null;
  // A linked view is not opened again: its row ends. Not awaited, because an
  // end waits for the restore under way of its terminal, which is this one.
  if (isLinkedView(state.db, id)) {
    void runAutomaticEnd(endOfLinkedView(state, id));
    return null;
  }
  const sessionName = tmuxSessionNameOf(state.db, id);
  const liveness = await tmuxSessionLiveness(sessionName);
  if (liveness === "unknown") {
    // Not proof the session ended: keep the row, try again on the next ask.
    warnTmuxLivenessUnknown(id, sessionName);
    return null;
  }
  tmuxLivenessUnknownWarnedAt.delete(id);
  if (liveness === "missing") {
    const wasActive = getTerminalSession(state.db, id)?.status === "active";
    markTerminalSessionEnded(state.db, id);
    if (wasActive) logSessionGone(id, "its tmux session was missing when it was to be opened again");
    forgetTmuxReattach(id);
    return null;
  }

  // Re-check after the probe: another path may have attached the id or
  // ended the row meanwhile, or the person's access is being taken away.
  const raced = terminals.get(id);
  if (raced) return raced;
  if (getTerminalSession(state.db, id)?.status !== "active") return null;
  if (isPersonDisabled(state, recordedSession.actorUserId)) return null;
  if (isAccessBeingTakenFrom(recordedSession.actorUserId)) return null;

  return attachRecordedTmuxSession(state, recordedSession, sessionName);
}

// ---------------------------------------------------------------------------
// Isolation plan slice I7 (design docs/plans/2026-12-12-isolation-survives-
// restart-design.md, sections 5.4 and 5.5): under isolation a recorded
// session is given back after a restart only when the pure decision in
// services/isolation-adoption.ts adopts it; every other row is ended with one
// audit reason, or left alone when the broker cannot tell. A brokered row is
// never probed or attached through the shared tmux server.
// ---------------------------------------------------------------------------

/** One terminal_sessions row as reconcile reads it. */
type IsolationRecordedRow = {
  id: string;
  actor_user_id: string | null;
  exec_kind: "legacy" | "brokered" | null;
  os_uid: number | null;
};

type JudgedIsolationRow = {
  row: IsolationRecordedRow;
  sessionName: string;
  decision: AdoptionDecision;
};

/** Broker calls of the adoption step run this many at a time. */
const ADOPTION_CONCURRENCY = 4;
/** The bound of each list-sessions read of the adoption step. */
const ADOPTION_LIST_TIMEOUT_MS = 5_000;

/** Ids whose adoption start-up already audited: the background attach that
 *  follows does not write a second row for the same adoption. */
const adoptionAuditedAtStartup = new Set<string>();

function groupBy<T>(items: T[], keyOf: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const group = groups.get(keyOf(item));
    if (group) group.push(item);
    else groups.set(keyOf(item), [item]);
  }
  return groups;
}

async function mapWithLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await fn(items[index]);
      }
    },
  );
  await Promise.all(workers);
  return results;
}

function readAdoptionMapping(db: Database, userId: string): AdoptionMapping {
  const mapping = getOsMapping(db, userId);
  const updatedAt = getOsMappingVersion(db, userId);
  if (!mapping || updatedAt === null) return null;
  return {
    osUsername: mapping.osUsername,
    osUid: mapping.osUid,
    osGid: mapping.osGid,
    status: mapping.status,
    updatedAt,
  };
}

function readAdoptionBinding(db: Database, terminalId: string): AdoptionBinding {
  const binding = getBrokeredSessionBinding(db, terminalId);
  if (!binding) return null;
  return {
    userId: binding.userId,
    osUsername: binding.osUsername,
    osUid: binding.osUid,
    osGid: binding.osGid,
    mappingUpdatedAt: binding.mappingUpdatedAt,
    tmuxSessionName: binding.tmuxSessionName,
    tmuxSessionCreated: binding.tmuxSessionCreated,
  };
}

// A page that waits for a session asks again and again, and each ask looks the
// person's account up. A lookup that keeps failing is logged at most once a
// minute per person and reason.
const ACCOUNT_LOOKUP_WARN_INTERVAL_MS = 60_000;
const accountLookupWarnedAt = new Map<string, number>();

function warnAccountLookupFailed(userId: string, reason: string) {
  const now = Date.now();
  for (const [key, at] of accountLookupWarnedAt) {
    if (now - at >= ACCOUNT_LOOKUP_WARN_INTERVAL_MS) accountLookupWarnedAt.delete(key);
  }
  const key = `${userId}\u0000${reason}`;
  if (accountLookupWarnedAt.has(key)) return;
  accountLookupWarnedAt.set(key, now);
  console.warn(
    `[reconciliation] isolation: a lookup for a person's Unix account failed (${reason})`,
  );
}

/** The live account probe resolveExecutionContext runs before every spawn:
 *  the same facts, the same protected paths and the same policy. Null when
 *  the account's facts could not be gathered; without a policy when only the
 *  group lookups behind it failed. The rows of the person are then "unknown"
 *  unless the facts alone show the account as gone or changed, so nothing is
 *  suspended or ended because a lookup failed. */
function probeAdoptionAccount(
  userId: string,
  mapping: NonNullable<AdoptionMapping>,
): AdoptionAccount | null {
  const stateDir = resolveStateDir();
  const orNull = <T>(lookup: () => T): T | null => {
    try {
      return lookup();
    } catch (err) {
      if (!(err instanceof OsAccountUncheckedError)) throw err;
      warnAccountLookupFailed(userId, err.message);
      return null;
    }
  };
  const facts = orNull(() =>
    gatherOsAccountFacts(
      mapping.osUsername,
      osMappingProtectedPathsFor(stateDir),
      { uid: mapping.osUid, gid: mapping.osGid },
    ),
  );
  if (!facts) return null;
  return { facts, policy: orNull(() => resolveEligibilityPolicy(process.env)) };
}

/**
 * The broker's proof for one account and, only when the server is proven,
 * that account's session list read as the account. No request is sent to a
 * broker whose start-up handshake did not report protocol 3 (the answer is
 * then "no usable answer": unknown). verify-server has its own 5-second
 * bound, the list ADOPTION_LIST_TIMEOUT_MS.
 */
async function readAdoptionServerFacts(exec: AdoptionExec): Promise<{
  server: AdoptionServer;
  sessions: AdoptionSessionList | null;
}> {
  if (!brokerSpeaksServerProof(brokerHandshakeAtStartup?.report.protocol ?? null)) {
    return { server: null, sessions: null };
  }
  let facts: Awaited<ReturnType<typeof brokerVerifyServer>> = null;
  try {
    facts = await brokerVerifyServer(exec.uid);
  } catch {
    facts = null;
  }
  if (!facts) return { server: null, sessions: null };
  const server: AdoptionServer = {
    scopeActive: facts.scopeActive,
    serverProven: facts.serverProven,
    listenerPid: facts.listenerPid,
  };
  if (!facts.scopeActive || facts.serverProven !== true) {
    return { server, sessions: null };
  }
  const stdout = await brokeredTmuxCache
    .get(exec)
    .listSessionsWithCreated(ADOPTION_LIST_TIMEOUT_MS);
  return {
    server,
    sessions: stdout === null ? null : parseAdoptionSessionList(stdout),
  };
}

/** One answer per account: uid, gid and name together. */
function adoptionAccountKey(exec: AdoptionExec): string {
  return `${exec.uid}:${exec.gid}:${exec.osUsername}`;
}

/**
 * Step 1 of judging recorded rows: every check that needs no broker
 * (decideBeforeServer), with the person's facts (user, mapping, account
 * probe) read once per person. A row whose decision is "verify" waits for
 * its account's server facts (step 2); every other decision is final here.
 */
function judgeIsolatedRowsLocally(
  db: Database,
  rows: IsolationRecordedRow[],
): JudgedIsolationRow[] {
  const people = new Map<
    string,
    { user: AdoptionUser; mapping: AdoptionMapping; account: AdoptionAccount | null }
  >();
  const personFacts = (userId: string | null) => {
    if (!userId) return { user: null, mapping: null, account: null };
    let found = people.get(userId);
    if (!found) {
      const user = getFoundationUserById(db, userId);
      const mapping = readAdoptionMapping(db, userId);
      found = {
        user: user ? { disabled: user.disabled } : null,
        mapping,
        account:
          user && !user.disabled && mapping?.status === "active"
            ? probeAdoptionAccount(userId, mapping)
            : null,
      };
      people.set(userId, found);
    }
    return found;
  };

  return rows.map((row) => {
    // A brokered row is given back only under the name made from its id. A
    // view opened before isolation shows the session its record names.
    const sessionName =
      row.exec_kind === "brokered"
        ? buildTmuxSessionName({
            namespace: TMUX_SESSION_NAMESPACE,
            terminalId: row.id,
          })
        : tmuxSessionNameOf(db, row.id);
    const person = personFacts(row.actor_user_id);
    const decision = decideBeforeServer({
      row: {
        id: row.id,
        actorUserId: row.actor_user_id,
        execKind: row.exec_kind,
        osUid: row.os_uid,
      },
      expectedSessionName: sessionName,
      user: person.user,
      mapping: person.mapping,
      account: person.account,
      linkedView: getLinkedViewRecord(db, row.id) !== null,
      binding:
        row.exec_kind === "brokered" ? readAdoptionBinding(db, row.id) : null,
    });
    return { row, sessionName, decision };
  });
}

/** The rows still at "verify", grouped by the account whose facts decide
 *  them (decideBeforeServer requires the row, its binding and the mapping to
 *  name that same account). */
function groupAdoptionRowsByAccount(
  judged: JudgedIsolationRow[],
): Map<string, { exec: AdoptionExec; items: JudgedIsolationRow[] }> {
  const accounts = new Map<
    string,
    { exec: AdoptionExec; items: JudgedIsolationRow[] }
  >();
  for (const item of judged) {
    if (item.decision.kind !== "verify") continue;
    const exec = item.decision.exec;
    const key = adoptionAccountKey(exec);
    const group = accounts.get(key);
    if (group) group.items.push(item);
    else accounts.set(key, { exec, items: [item] });
  }
  return accounts;
}

/** Step 2 for one account: its waiting rows decided from that account's
 *  own facts only. */
function decideAdoptionRowsOfAccount(
  db: Database,
  exec: AdoptionExec,
  items: JudgedIsolationRow[],
  facts: { server: AdoptionServer; sessions: AdoptionSessionList | null },
): void {
  for (const item of items) {
    const binding = readAdoptionBinding(db, item.row.id);
    item.decision =
      binding?.tmuxSessionCreated != null
        ? decideFromServer({
            exec,
            expectedSessionName: item.sessionName,
            bindingCreated: binding.tmuxSessionCreated,
            server: facts.server,
            sessions: facts.sessions,
          })
        : { kind: "unknown", detail: "facts_missing" };
  }
}

/** Both steps, for the rows of one restore (not start-up). */
async function judgeIsolatedRows(
  db: Database,
  rows: IsolationRecordedRow[],
): Promise<JudgedIsolationRow[]> {
  const judged = judgeIsolatedRowsLocally(db, rows);
  for (const { exec, items } of groupAdoptionRowsByAccount(judged).values()) {
    decideAdoptionRowsOfAccount(db, exec, items, await readAdoptionServerFacts(exec));
  }
  return judged;
}

type AppliedIsolationDecisions = {
  ended: number;
  adopted: Array<{ id: string; exec: AdoptionExec }>;
  unknown: number;
  /** Of the ended rows: those opened before isolation was switched on
   *  (isolation_reconcile_legacy_row), and how many of them had their shared
   *  tmux session ended too (14 December 2026). */
  legacyEnded: number;
  legacySessionsEnded: number;
};

/** The limit of each of the two tmux calls for a row opened before
 *  isolation (whether its shared session is there, then the stop): a quarter
 *  of the start-up deadline each. Each tmux client has its own limit and is
 *  killed at it; this is no bound on the two calls together. */
const LEGACY_SHARED_CALL_TIMEOUT_MS = Math.max(
  50,
  Math.floor(STARTUP_TMUX_TIMEOUT_MS / 4),
);

/** One stop in flight per session name, shared by start-up and a restore
 *  (both reach applyIsolationDecisions): a second caller gets the first
 *  one's result. An entry goes when its stop settles. */
const legacySharedStopsInFlight = new Map<string, Promise<LegacySharedSessionResult>>();

/** Ends the shared tmux session of a row opened before isolation, as the
 *  service account: liveness first, then one bounded stop by exact name
 *  (backend/services/legacy-shared-session.ts). `mayStop` is asked right
 *  after the liveness answer.
 *
 *  killTmuxSessionIfLast is not used here: its check that no other DeckTerm
 *  view uses the session has nothing to find. No handle of a terminal that is
 *  not brokered can exist while isolation is on: a create and a linked view go
 *  through resolveExecutionContext, which with isolation on gives only a
 *  brokered context or a refusal (resolvePtyExecutionContext); a restore of
 *  such a row goes to restoreIsolatedSessionNow, which never attaches through
 *  the shared server; the shared recovery (recoverTmuxSessions) and operator
 *  attaches are off; and the isolation switch is read from the environment
 *  the process started with. A linked view shares its source's session name
 *  and must have its source's kind, so no brokered handle carries the
 *  session name of a row that is not brokered either. */
async function endLegacySharedSessionOfRow(
  sessionName: string,
  mayStop: () => boolean,
): Promise<LegacySharedSessionResult> {
  const running = legacySharedStopsInFlight.get(sessionName);
  if (running) {
    const shared = await running;
    // The first caller was superseded before its stop: this one tries again.
    if (shared !== "not_reached") return shared;
    return endLegacySharedSessionOfRow(sessionName, mayStop);
  }
  const attempt = startLegacySharedSessionStop(sessionName, mayStop).finally(() => {
    if (legacySharedStopsInFlight.get(sessionName) === attempt) {
      legacySharedStopsInFlight.delete(sessionName);
    }
  });
  legacySharedStopsInFlight.set(sessionName, attempt);
  return attempt;
}

function startLegacySharedSessionStop(
  sessionName: string,
  mayStop: () => boolean,
): Promise<LegacySharedSessionResult> {
  const backend = tmuxTerminalBackend;
  return endLegacySharedSession(sessionName, {
    tmuxBackendOn: Boolean(TMUX_BACKEND && backend),
    liveness: (name, timeoutMs) => backend!.sessionLivenessWithin(name, timeoutMs),
    stop: (name, timeoutMs) => backend!.stopSessionExact(name, timeoutMs),
    mayStop,
    livenessTimeoutMs: LEGACY_SHARED_CALL_TIMEOUT_MS,
    stopTimeoutMs: LEGACY_SHARED_CALL_TIMEOUT_MS,
  });
}

/**
 * Carries out judged decisions. "end": the row is marked ended with one
 * `session.reconcile_denied` audit row naming the reason. A row without a
 * binding first has its own broker unit stopped (it may be a terminal started
 * without tmux, review P2-1). "stop_session_first": the row's tmux session is
 * stopped as the mapped account. "end_view": the end of a linked view. Only a
 * proven stop ends such a row; otherwise it stays active with one log line
 * and no audit row, and is judged again later, at the pace of the failed ends
 * (stopRetries). "revoke": once per person, the mapping is suspended first when the
 * decision says so (drift, as the resolver does), then the person's
 * revocation path runs (killUserSessions: the scope of the mapping's own uid
 * is stopped under that uid's lock, and each row is ended with a
 * `terminal.revoked` row naming the reason only once the stop is proven). A
 * disabled person's sign-in sessions are revoked too (review P2-2), as the
 * disable route does. "adopt": one `session.reconcile_adopted` allow row
 * (on a restore, unless start-up already wrote it). "unknown": nothing is
 * written. Replaced sessions are killed in the background as the mapped
 * account.
 * `stillWanted` turns false when start-up stopped waiting; nothing new is
 * started then.
 */
async function applyIsolationDecisions(
  db: Database,
  judged: JudgedIsolationRow[],
  opts: { stillWanted?: () => boolean; startup?: boolean } = {},
): Promise<AppliedIsolationDecisions> {
  const stillWanted = opts.stillWanted ?? (() => true);
  const result: AppliedIsolationDecisions = {
    ended: 0,
    adopted: [],
    unknown: 0,
    legacyEnded: 0,
    legacySessionsEnded: 0,
  };
  const revocations = new Map<
    string,
    { reason: string; suspendReason: string | null; ids: string[] }
  >();
  const signInsRevoked = new Set<string>();
  const kills: Array<{ userId: string; exec: AdoptionExec; sessionName: string }> = [];
  type EndDecision = Extract<AdoptionDecision, { kind: "end" }>;
  type EndItem = {
    row: IsolationRecordedRow;
    sessionName: string;
    decision: EndDecision;
  };
  // Rows whose own unit or session is stopped first.
  const ownStops: EndItem[] = [];
  const views: EndItem[] = [];
  // Rows opened before isolation was switched on (not brokered): their
  // shared tmux session is ended first, then the row (14 December 2026).
  const sharedStops: EndItem[] = [];
  const rowStillActive = (id: string) =>
    getTerminalSession(db, id)?.status === "active";
  const auditEnd = (
    row: IsolationRecordedRow,
    decision: EndDecision,
    sharedSession?: LegacySharedSessionOutcome,
  ) =>
    writeAuditEvent(db, {
      actorUserId: row.actor_user_id,
      action: "session.reconcile_denied",
      resourceType: "terminal",
      resourceId: row.id,
      decision: "deny",
      reason: decision.reason,
      data: {
        execKind: row.exec_kind,
        osUid: row.os_uid,
        detail: decision.detail,
        ...(sharedSession ? { sharedSession } : {}),
      },
    });
  // A page that waits asks again and again, so a stop that failed is paced and
  // not every failure is logged.
  const notProven = (id: string, line: string) => {
    result.unknown++;
    if (stopRetries.failed(id).log) console.warn(`[reconciliation] isolation: ${line}`);
  };
  const endRow = (
    row: IsolationRecordedRow,
    sessionName: string,
    decision: EndDecision,
    sharedSession?: LegacySharedSessionOutcome,
  ) => {
    // Only the call that really ends the row writes its audit row: a restore
    // and the tail of start-up (a unit stop proven after the deadline) can
    // reach the same row (re-check of the review).
    if (!rowStillActive(row.id)) return;
    markTerminalSessionEnded(db, row.id);
    rowsKeptForRevocation.delete(row.id);
    result.ended++;
    auditEnd(row, decision, sharedSession);
    if (
      decision.effect === "end_and_kill_session" &&
      decision.exec &&
      row.actor_user_id
    ) {
      kills.push({ userId: row.actor_user_id, exec: decision.exec, sessionName });
    }
  };
  for (const { row, sessionName, decision } of judged) {
    if (!stillWanted()) break;
    if (decision.kind === "unknown" || decision.kind === "verify") {
      result.unknown++;
      console.warn(
        `[reconciliation] isolation: session ${row.id} is unknown (${decision.kind === "unknown" ? decision.detail : "not_verified"}); leaving the row active and unattached`,
      );
      continue;
    }
    if (decision.kind === "adopt") {
      const auditedAtStartup = !opts.startup && adoptionAuditedAtStartup.delete(row.id);
      if (!auditedAtStartup) {
        writeAuditEvent(db, {
          actorUserId: row.actor_user_id,
          action: "session.reconcile_adopted",
          resourceType: "terminal",
          resourceId: row.id,
          decision: "allow",
          reason: ADOPTED_REASON,
          data: { osUid: decision.exec.uid, sessionName },
        });
        if (opts.startup) adoptionAuditedAtStartup.add(row.id);
      }
      result.adopted.push({ id: row.id, exec: decision.exec });
      continue;
    }
    // Review P2-2: killUserSessions ends sign-in sessions only for the
    // disable route's own reason; a person found disabled here gets the same.
    if (
      decision.reason === "isolation_reconcile_user_disabled" &&
      decision.detail === "user_disabled" &&
      row.actor_user_id &&
      !signInsRevoked.has(row.actor_user_id)
    ) {
      signInsRevoked.add(row.actor_user_id);
      revokeSessionsOfDisabledUser(db, row.actor_user_id);
    }
    if (decision.effect === "revoke" && row.actor_user_id) {
      const entry = revocations.get(row.actor_user_id);
      if (entry) entry.ids.push(row.id);
      else {
        revocations.set(row.actor_user_id, {
          reason: decision.reason,
          suspendReason: decision.suspendReason,
          ids: [row.id],
        });
      }
      continue;
    }
    if (decision.effect === "end_view") {
      views.push({ row, sessionName, decision });
      continue;
    }
    if (decision.stopRowUnit || decision.effect === "stop_session_first") {
      ownStops.push({ row, sessionName, decision });
      continue;
    }
    if (decision.reason === "isolation_reconcile_legacy_row") {
      sharedStops.push({ row, sessionName, decision });
      continue;
    }
    endRow(row, sessionName, decision);
  }

  // One revocation per person; different people run side by side (each
  // scope stop takes its own account's lock inside killUserSessions).
  await mapWithLimit(
    [...revocations.entries()],
    ADOPTION_CONCURRENCY,
    async ([userId, revocation]) => {
      if (!stillWanted()) return;
      if (revocation.suspendReason) {
        suspendOsMapping(db, { userId, reason: revocation.suspendReason });
      }
      await revokeAsJudged(db, userId, revocation.reason);
      for (const id of revocation.ids) {
        if (getTerminalSession(db, id)?.status === "ended") result.ended++;
      }
    },
  );

  // Rows without a binding (review P2-1) and rows whose binding cannot be
  // used: the row's own broker unit, then its tmux session is stopped, and the
  // row is ended only on proof. These stops come after the revocations, so a
  // stop that is slow never delays taking access away from a person.
  await mapWithLimit(ownStops, ADOPTION_CONCURRENCY, async (item) => {
    const { row, sessionName, decision } = item;
    if (!stillWanted() || isAccessBeingTakenFrom(row.actor_user_id)) return;
    if (!stopRetries.mayTry(row.id, "automatic")) {
      result.unknown++;
      return;
    }
    // The person has their access: no revocation holds this row any more.
    rowsKeptForRevocation.delete(row.id);
    if (decision.stopRowUnit) {
      const error = await brokerKillOutcome({ session: row.id });
      if (error !== null) {
        notProven(
          row.id,
          `could not prove the unit of session ${row.id} stopped (${error}); leaving the row active, it is judged again later`,
        );
        return;
      }
    }
    if (!decision.exec) {
      endRow(row, sessionName, decision);
      return;
    }
    const failure = await stopSessionOfRow(db, row, sessionName, decision.exec, stillWanted, () =>
      endRow(row, sessionName, decision),
    );
    if (failure !== null) {
      notProven(
        row.id,
        `could not end tmux session ${sessionName} of uid ${decision.exec.uid} (${failure}); leaving the row active, it is judged again later`,
      );
    }
  });

  // Rows opened before isolation (not brokered, so V6 holds: nothing is
  // resurrected, and no brokered row is asked about on the shared tmux
  // server): the shell of such a terminal runs as the service account in the
  // shared tmux server, and DeckTerm never gives it back with isolation on.
  // Its session is ended (bounded), then the row; the audit row says what
  // became of the session. When the stop is not proven, the row stays active:
  // it can be ended by hand and is judged again when next opened. Before each
  // stop: start-up still waits, and the row is still active. A row the lane
  // did not reach stays active too.
  await mapWithLimit(sharedStops, ADOPTION_CONCURRENCY, async (item) => {
    if (!stillWanted() || !rowStillActive(item.row.id)) return;
    if (!stopRetries.mayTry(item.row.id, "automatic")) {
      result.unknown++;
      return;
    }
    const outcome = await endLegacySharedSessionOfRow(
      item.sessionName,
      () => stillWanted() && rowStillActive(item.row.id),
    );
    if (outcome === "not_reached") return;
    if (outcome === "not_ended") {
      notProven(
        item.row.id,
        `could not end tmux session ${item.sessionName} of terminal ${item.row.id} (opened before isolation) in DeckTerm's shared tmux server; its shell may still run under the service account; leaving the row active, it is judged again later`,
      );
      return;
    }
    const before = result.ended;
    endRow(item.row, item.sessionName, item.decision, outcome);
    if (result.ended > before) {
      result.legacyEnded++;
      if (outcome === "ended") result.legacySessionsEnded++;
    }
  });

  // Linked views come last: what became of the terminal a view was opened from
  // decides whether anything else still uses the session.
  await mapWithLimit(views, ADOPTION_CONCURRENCY, async ({ row, decision }) => {
    if (!stillWanted() || !rowStillActive(row.id) || viewEndsAsked.has(row.id)) return;
    viewEndsAsked.add(row.id);
    try {
      const state = await getFoundationState();
      // The person has their access: no revocation holds this row any more.
      rowsKeptForRevocation.delete(row.id);
      const end = endOfLinkedView(state, row.id);
      await withOsUidLock(decision.exec!.uid, () =>
        runAutomaticEnd({
          ...end,
          wanted: () => stillWanted() && end.wanted(),
          onEnded: () => {
            end.onEnded();
            auditEnd(row, decision);
          },
        }),
      );
    } finally {
      viewEndsAsked.delete(row.id);
    }
    if (rowStillActive(row.id)) result.unknown++;
    else result.ended++;
  });

  if (kills.length > 0) killAdoptionSessionsInBackground(db, kills);
  return result;
}

/** The linked views whose end waits for the account's lock or runs: the next
 *  ask does not queue another one. */
const viewEndsAsked = new Set<string>();

/** Whether the person's active link names exactly this account. */
function linkNamesAccount(db: Database, userId: string | null, exec: AdoptionExec): boolean {
  const mapping = userId ? readAdoptionMapping(db, userId) : null;
  return (
    mapping?.status === "active" &&
    mapping.osUid === exec.uid &&
    mapping.osGid === exec.gid &&
    mapping.osUsername === exec.osUsername
  );
}

/**
 * Stops the tmux session of a brokered row in the person's own server, as the
 * account the person is linked to, and calls `end` when that is proven, or
 * when a linked view uses the session and it goes on. Runs under the account's
 * lock and in the line of the session's other ends. While the person's access
 * is being taken away, that alone decides, also about a stop answered since.
 * Null, or why the stop is not proven; null as well when it was not wanted.
 */
async function stopSessionOfRow(
  db: Database,
  row: IsolationRecordedRow,
  sessionName: string,
  exec: AdoptionExec,
  stillWanted: () => boolean,
  end: () => void,
): Promise<string | null> {
  const isTheirs = () =>
    !isAccessBeingTakenFrom(row.actor_user_id) &&
    linkNamesAccount(db, row.actor_user_id, exec);
  return withOsUidLock(exec.uid, async () => {
    const leaveLine = await takeSessionTurn(sessionName, sessionEndSeams.waitAheadMs);
    if (!leaveLine) return "no_answer";
    try {
      const stop = await stopSession(
        {
          kind: "person_server",
          sessionName,
          usedElsewhere: () => tmuxSessionUsedElsewhere(db, sessionName, row.id),
          backend: brokeredTmuxCache.get(exec),
        },
        {
          mayStop: () =>
            stillWanted() &&
            isTheirs() &&
            getTerminalSession(db, row.id)?.status === "active",
          limits: sessionEndSeams.limits,
        },
      );
      if (stop.outcome === "not_wanted" || !isTheirs()) return null;
      if (stop.outcome === "failed") return stop.detail;
      end();
      return null;
    } finally {
      leaveLine();
    }
  });
}

/** The revocations that a judging started, one per person at a time: the rows
 *  of a person are often judged side by side, and the first one takes all of
 *  the person's sessions. */
const judgedRevocations = new Map<string, Promise<void>>();

function revokeAsJudged(db: Database, userId: string, reason: string): Promise<void> {
  const running = judgedRevocations.get(userId);
  if (running) return running;
  const revocation = (async () => {
    const outcome = await killUserSessions(userId, reason, { judged: true });
    if (outcome.stopped && outcome.recordFailures === 0) return;
    // Nothing tries again by itself: a restore leaves these rows alone.
    const kept = db.query(ACTIVE_BROKERED_ROWS_SQL).all(userId) as Array<{ id: string }>;
    for (const { id } of kept) rowsKeptForRevocation.add(id);
  })().finally(() => judgedRevocations.delete(userId));
  judgedRevocations.set(userId, revocation);
  return revocation;
}

/** Whether the person may use none of their sessions now: they are disabled,
 *  or no active link names a Unix account of theirs. */
function hasNoAccess(db: Database, userId: string | null): boolean {
  return (
    !userId ||
    getFoundationUserById(db, userId)?.disabled !== false ||
    getOsMapping(db, userId)?.status !== "active"
  );
}

/**
 * Kills tmux sessions whose rows were just ended (replaced), one by one as the
 * mapped account, through that account's own backend, never as a scope stop.
 * Each kill runs only if the person's mapping still names exactly that
 * account; a failure is logged and left alone.
 */
function killAdoptionSessionsInBackground(
  db: Database,
  kills: Array<{ userId: string; exec: AdoptionExec; sessionName: string }>,
): void {
  void mapWithLimit(kills, ADOPTION_CONCURRENCY, async (kill) => {
    if (!linkNamesAccount(db, kill.userId, kill.exec)) return;
    try {
      await brokeredTmuxCache.get(kill.exec).kill(kill.sessionName);
    } catch (err) {
      console.warn(
        `[reconciliation] isolation: could not kill tmux session ${kill.sessionName} of uid ${kill.exec.uid}:`,
        err instanceof Error ? err.message : err,
      );
    }
  }).catch((err) =>
    console.error("[reconciliation] isolation: session kills failed:", err),
  );
}

/**
 * The isolation branch of reconcileSessionsOnStartup, in two steps inside
 * STARTUP_TMUX_TIMEOUT_MS (review P1-2). Step 1: every decision that needs no
 * broker answer is applied before the first broker question is sent, so a
 * disabled person is revoked and a row with a local reason is ended whatever
 * any account's broker answers do (a row that waits for the stop of its own
 * unit or session is applied beside step 2, a linked view once every other row
 * of its person is decided, and a row opened
 * before isolation, which waits for the stop of its shared tmux session, is
 * applied in its own lane beside step 1). Step 2: the server facts per account; the
 * rows of one account are decided and applied as soon as that account's
 * facts are in, so one slow account delays only its own rows. When the
 * deadline runs out, what was applied stays applied (and is counted in the
 * log line), nothing new is started, the rows not decided yet stay active and
 * are judged again when next opened, and the port opens. Adopted sessions are
 * attached in the background (at most ADOPTION_CONCURRENCY at a time) as
 * soon as their account is done, so the port never waits for an attach.
 */
async function reconcileIsolatedSessionsOnStartup(
  db: Database,
  rows: IsolationRecordedRow[],
): Promise<number> {
  let wanted = true;
  const stillWanted = () => wanted;
  const totals = {
    ended: 0,
    adopted: 0,
    unknown: 0,
    waiting: 0,
    legacyEnded: 0,
    legacySessionsEnded: 0,
  };
  const count = (applied: AppliedIsolationDecisions) => {
    totals.ended += applied.ended;
    totals.adopted += applied.adopted.length;
    totals.unknown += applied.unknown;
    totals.legacyEnded += applied.legacyEnded;
    totals.legacySessionsEnded += applied.legacySessionsEnded;
    attachAdoptedSessionsInBackground(applied.adopted.map((item) => item.id));
  };
  const outcome = await runWithDeadline(async () => {
    const judged = judgeIsolatedRowsLocally(db, rows);
    const accounts = groupAdoptionRowsByAccount(judged);
    for (const { items } of accounts.values()) totals.waiting += items.length;
    const local = judged.filter((item) => item.decision.kind !== "verify");
    // A row without a usable binding waits for the stop of its own unit or
    // session, which the person can make slow: those rows are applied beside
    // step 2, so they hold back nobody else.
    const needsOwnStop = (item: JudgedIsolationRow) =>
      item.decision.kind === "end" &&
      (item.decision.stopRowUnit || item.decision.effect === "stop_session_first");
    const isView = (item: JudgedIsolationRow) =>
      item.decision.kind === "end" && item.decision.effect === "end_view";
    // A linked view waits until the other rows of its person are decided; one
    // person's slow account delays only their own views.
    const personOf = (item: JudgedIsolationRow) => item.row.actor_user_id ?? "";
    const viewsOf = groupBy(local.filter(isView), personOf);
    const undecided = new Map<string, number>();
    const beside = judged.filter(
      (item) => item.decision.kind === "verify" || needsOwnStop(item),
    );
    for (const item of beside) {
      undecided.set(personOf(item), (undecided.get(personOf(item)) ?? 0) + 1);
    }
    const viewEnds: Promise<void>[] = [];
    const endViewsWhenDecided = (person: string, decided: number) => {
      const left = (undecided.get(person) ?? 0) - decided;
      undecided.set(person, left);
      const views = viewsOf.get(person);
      if (left > 0 || !views) return;
      viewsOf.delete(person);
      viewEnds.push(
        applyIsolationDecisions(db, views, { stillWanted, startup: true }).then(count),
      );
    };
    // A row opened before isolation waits for the stop of its shared tmux
    // session (two calls, each limited to a quarter of the deadline): applied
    // in its own lane beside step 1, so it holds back nobody else and nobody
    // holds it back.
    const needsSharedStop = (item: JudgedIsolationRow) =>
      item.decision.kind === "end" &&
      item.decision.reason === "isolation_reconcile_legacy_row";
    // The shared-session lane starts beside step 1: a revocation in step 1
    // that waits until the deadline must not leave every earlier terminal
    // untouched.
    const sharedLane = applyIsolationDecisions(db, local.filter(needsSharedStop), {
      stillWanted,
      startup: true,
    }).then(count);
    const stepsInOrder = (async () => {
      count(
        await applyIsolationDecisions(
          db,
          local.filter(
            (item) => !needsOwnStop(item) && !needsSharedStop(item) && !isView(item),
          ),
          { stillWanted, startup: true },
        ),
      );
      for (const person of [...viewsOf.keys()]) endViewsWhenDecided(person, 0);
      await Promise.all([
        mapWithLimit(
          [...groupBy(local.filter(needsOwnStop), personOf)],
          ADOPTION_CONCURRENCY,
          async ([person, items]) => {
            count(
              await applyIsolationDecisions(db, items, { stillWanted, startup: true }),
            );
            endViewsWhenDecided(person, items.length);
          },
        ),
        mapWithLimit(
          [...accounts.values()],
          ADOPTION_CONCURRENCY,
          async ({ exec, items }) => {
            if (!wanted) return;
            const facts = await readAdoptionServerFacts(exec);
            if (!wanted) return;
            decideAdoptionRowsOfAccount(db, exec, items, facts);
            count(
              await applyIsolationDecisions(db, items, { stillWanted, startup: true }),
            );
            totals.waiting -= items.length;
            for (const item of items) endViewsWhenDecided(personOf(item), 1);
          },
        ),
      ]);
      await Promise.all(viewEnds);
    })();
    await Promise.all([sharedLane, stepsInOrder]);
  }, STARTUP_TMUX_TIMEOUT_MS);
  const earlier =
    totals.legacyEnded > 0
      ? ` (${totals.legacyEnded} opened before isolation, ${totals.legacySessionsEnded} of them with their tmux session ended)`
      : "";
  const summary = `adopted ${totals.adopted}, ended ${totals.ended}${earlier}, left ${totals.unknown} unknown`;
  if (!outcome.ok) {
    wanted = false;
    console.error(
      outcome.timedOut
        ? `[reconciliation] isolation: not every account answered within ${STARTUP_TMUX_TIMEOUT_MS} ms (slow broker?); starting without them. Applied so far: ${summary}; ${totals.waiting} session(s) not judged yet stay active and are judged when next opened.`
        : `[reconciliation] isolation: start-up adoption failed after ${summary}; sessions not judged yet stay active and are judged when next opened:`,
      outcome.timedOut ? "" : outcome.error,
    );
    return totals.ended;
  }
  if (rows.length > 0) {
    console.log(
      `[reconciliation] isolation: ${summary} of ${rows.length} recorded session(s)`,
    );
  }
  return totals.ended;
}

/** Attaches adopted sessions after start-up, through the single-flight
 *  restore (whose brokered branch judges the row again). Not awaited. */
function attachAdoptedSessionsInBackground(ids: string[]): void {
  if (ids.length === 0) return;
  void (async () => {
    const state = await getFoundationState();
    await mapWithLimit(ids, ADOPTION_CONCURRENCY, async (id) => {
      if (shutdownInProgress || terminals.has(id)) return;
      const recorded = getTerminalSession(state.db, id);
      if (!recorded || recorded.status !== "active") return;
      await restoreRecordedTmuxSessionSafely(state, recorded);
    });
  })().catch((err) =>
    console.error("[reconciliation] isolation: background attach failed:", err),
  );
}

/** How many sessions of one person a look asks to stop. */
const LEFT_BEHIND_STOPS_PER_PERSON = 20;

/**
 * Per-user isolation: stops the sessions that ran on in people's own tmux
 * servers after their rows had ended. No active row names such a session, so
 * nothing else finds it. One look per start, after the port is open; nothing
 * waits for it, and no row changes.
 */
export async function stopSessionsLeftBehind(): Promise<void> {
  if (!TMUX_BACKEND || !isOsIsolationEnabled(process.env)) return;
  const { db } = await getFoundationState();
  await mapWithLimit(listOsMappings(db), ADOPTION_CONCURRENCY, async ({ userId }) => {
    try {
      await stopSessionsLeftBehindBy(db, userId);
    } catch (err) {
      logFailure("sessions", `looking for sessions left behind by ${userId} failed`, err);
    }
  });
}

/**
 * The look at one person's own server. A session is stopped only when all of
 * this holds, and it is asked again right before the stop:
 * 1. the server is proven as for giving a session back (decideFromServer);
 * 2. the session has the name made from the id of an ended row, which is this
 *    person's and ran as the account their active link names;
 * 3. no terminal, active row or active linked view uses it;
 * 4. it was created when the row's binding says, if the row has one.
 * A session of this DeckTerm without any row is only counted.
 */
async function stopSessionsLeftBehindBy(db: Database, userId: string): Promise<void> {
  const mayAsk = () =>
    !shutdownInProgress && !isAccessBeingTakenFrom(userId) && !hasNoAccess(db, userId);
  if (!mayAsk()) return;
  const mapping = readAdoptionMapping(db, userId)!;
  const account = probeAdoptionAccount(userId, mapping);
  if (
    !account?.policy ||
    !account.facts.exists ||
    account.facts.uid !== mapping.osUid ||
    account.facts.gid !== mapping.osGid ||
    !evaluateOsAccountEligibility(account.facts, account.policy).ok
  ) {
    return;
  }
  const exec: AdoptionExec = {
    uid: mapping.osUid,
    gid: mapping.osGid,
    osUsername: mapping.osUsername,
  };
  type ServerFacts = Awaited<ReturnType<typeof readAdoptionServerFacts>>;
  /** Conditions 1 and 4. Without a recorded time any one will do. */
  const isListed = (facts: ServerFacts, name: string, recorded: number | null) => {
    const created = recorded ?? facts.sessions?.byName.get(name)?.[0]?.created ?? null;
    return (
      created !== null &&
      decideFromServer({
        exec,
        expectedSessionName: name,
        bindingCreated: created,
        server: facts.server,
        sessions: facts.sessions,
      }).kind === "adopt"
    );
  };
  const isLeftBehind = (facts: ServerFacts, name: string, id: string) => {
    const row = getTerminalSession(db, id);
    return (
      row?.status === "ended" &&
      row.actorUserId === userId &&
      row.osUid === exec.uid &&
      !terminals.has(id) &&
      !tmuxSessionUsedElsewhere(db, name, id) &&
      isListed(facts, name, getEndedSessionCreationTime(db, id))
    );
  };

  const facts = await readAdoptionServerFacts(exec);
  const left: Array<{ id: string; name: string }> = [];
  let withoutRow = 0;
  for (const name of facts.sessions?.byName.keys() ?? []) {
    const id = parseTmuxSessionName(name, TMUX_SESSION_PREFIX)?.terminalId;
    // The person names their sessions: only the exact name counts.
    if (
      !id ||
      name !== buildTmuxSessionName({ namespace: TMUX_SESSION_NAMESPACE, terminalId: id })
    ) {
      continue;
    }
    if (isLeftBehind(facts, name, id)) left.push({ id, name });
    else if (!getTerminalSession(db, id) && !terminals.has(id) && isListed(facts, name, null)) {
      withoutRow++;
    }
  }

  const stopOne = ({
    id,
    name,
  }: (typeof left)[number]): Promise<"stopped" | "not_stopped" | "no_answer"> =>
    withOsUidLock(exec.uid, async () => {
      const failed = (detail: string, error?: unknown) => {
        logFailure("sessions", `could not end ${name}, whose terminal had ended (${detail})`, error);
        return detail === "no_answer" ? "no_answer" : "not_stopped";
      };
      const isTheirs = () => mayAsk() && linkNamesAccount(db, userId, exec);
      if (!isTheirs()) return "not_stopped";
      const leaveLine = await takeSessionTurn(name, sessionEndSeams.waitAheadMs);
      if (!leaveLine) return failed("no_answer");
      try {
        if (!isTheirs()) return "not_stopped";
        const now = await readAdoptionServerFacts(exec);
        const backend = brokeredTmuxCache.get(exec);
        let error: unknown;
        const stop = await stopSession(
          {
            kind: "person_server",
            sessionName: name,
            usedElsewhere: () => tmuxSessionUsedElsewhere(db, name, id),
            backend: {
              kill: (session) =>
                backend.kill(session).catch((err) => {
                  error = err;
                  throw err;
                }),
              sessionLiveness: async (session, ms) =>
                linkNamesAccount(db, userId, exec)
                  ? backend.sessionLiveness(session, ms)
                  : "unknown",
            },
          },
          {
            mayStop: () => isTheirs() && isLeftBehind(now, name, id),
            limits: sessionEndSeams.limits,
          },
        );
        if (stop.outcome === "failed") return failed(stop.detail, error);
        if (stop.outcome !== "stopped") return "not_stopped";
        writeAuditEvent(db, {
          actorUserId: userId,
          action: "terminal.end",
          resourceType: "terminal",
          resourceId: id,
          decision: "allow",
          reason: "session_left_behind",
          data: { sessionName: name },
        });
        return "stopped";
      } finally {
        leaveLine();
      }
    });

  let asked = 0;
  let stopped = 0;
  for (const session of left.slice(0, LEFT_BEHIND_STOPS_PER_PERSON)) {
    if (!mayAsk()) break;
    asked++;
    // A shutdown waits, within its bound, for a stop and its audit row.
    const result = await trackShutdownWrite(stopOne(session));
    if (result === "stopped") stopped++;
    // A server that does not answer is not asked twenty times.
    if (result === "no_answer") break;
  }
  const waiting = left.length - asked;
  const told = [
    ...(stopped > 0 ? [`stopped ${stopped} session(s) whose terminal had ended`] : []),
    ...(waiting > 0 ? [`${waiting} more wait for the next start`] : []),
    ...(withoutRow > 0 ? [`${withoutRow} session(s) of no recorded terminal left alone`] : []),
  ];
  if (told.length === 0) return;
  console.log(
    `[reconciliation] isolation: tmux server of uid ${exec.uid}: ${told.join("; ")}`,
  );
}

/**
 * The brokered branch of restoreRecordedTmuxSessionNow: the row is judged
 * again (the same decision as start-up), and only an adopted row is
 * attached, through the per-user backend of the account the mapping names.
 */
async function restoreIsolatedSessionNow(
  state: FoundationState,
  recordedSession: RecordedTerminalSession,
  sessionName: string,
): Promise<Terminal | null> {
  const id = recordedSession.id;
  // A revocation has kept this row and the person's access is still taken
  // away: only a repeated request, or a start, tries that stop again. Nobody
  // is asked and nothing is written, however often a page asks.
  if (rowsKeptForRevocation.has(id) && hasNoAccess(state.db, recordedSession.actorUserId)) {
    return null;
  }
  const [judged] = await judgeIsolatedRows(state.db, [
    {
      id,
      actor_user_id: recordedSession.actorUserId,
      exec_kind: recordedSession.execKind,
      os_uid: recordedSession.osUid,
    },
  ]);
  // Isolation plan slice I8 (round 3): a decision that comes back after
  // shutdown began changes nothing.
  if (shutdownInProgress) return null;
  const decision = judged.decision;
  if (decision.kind === "unknown" || decision.kind === "verify") {
    warnTmuxLivenessUnknown(id, sessionName);
    return null;
  }
  tmuxLivenessUnknownWarnedAt.delete(id);
  // Re-check after the broker calls: another path may have attached the id
  // or ended the row meanwhile.
  const raced = terminals.get(id);
  if (raced) return raced;
  if (getTerminalSession(state.db, id)?.status !== "active") return null;
  if (decision.kind === "end" && decision.effect === "end_view") {
    // Not awaited: an end waits for the restore under way of its terminal,
    // which is this one.
    void applyIsolationDecisions(state.db, [judged]).catch((err) =>
      console.error(`[reconciliation] isolation: ending linked view ${id} failed:`, err),
    );
    return null;
  }
  const applied = await applyIsolationDecisions(state.db, [judged]);
  if (decision.kind !== "adopt" || applied.adopted.length !== 1) {
    // Isolation plan slice I8 (round 3): the retry state goes only with an
    // ended row. A row kept active (a revocation whose stop was not proven)
    // keeps its attempt count, so the re-attach policy still bounds it.
    if (getTerminalSession(state.db, id)?.status !== "active") {
      forgetTmuxReattach(id);
    }
    return null;
  }
  // Hardening H1-4: the attach counts as a brokered create in flight of its
  // person, so a revocation that starts now waits for it and then finds the
  // registered terminal. Checked again once counted: a revocation that
  // began before has already disabled the person or changed the mapping.
  const ownerId = recordedSession.actorUserId ?? "";
  const release = beginBrokeredCreate(ownerId);
  try {
    const mapping = readAdoptionMapping(state.db, ownerId);
    if (
      getFoundationUserById(state.db, ownerId)?.disabled !== false ||
      mapping?.status !== "active" ||
      mapping.osUid !== decision.exec.uid ||
      mapping.osGid !== decision.exec.gid ||
      mapping.osUsername !== decision.exec.osUsername ||
      getTerminalSession(state.db, id)?.status !== "active" ||
      shutdownInProgress
    ) {
      return null;
    }
    return await attachRecordedBrokeredSession(
      state,
      recordedSession,
      sessionName,
      decision.exec,
    );
  } finally {
    release();
  }
}

/**
 * attachRecordedTmuxSession for an adopted brokered session: every tmux
 * question goes to the account's own backend, never the shared server.
 */
async function attachRecordedBrokeredSession(
  state: FoundationState,
  recordedSession: RecordedTerminalSession,
  sessionName: string,
  exec: BrokeredExecContext,
): Promise<Terminal | null> {
  const backend = brokeredTmuxCache.get(exec);
  const ownerId = recordedSession.actorUserId || "unknown";
  const ownerEmail = resolveRecoveredOwnerEmail(
    state,
    recordedSession.actorUserId,
  );
  const { cwd, cols, rows, panePid, paneCurrentCommand } =
    await backend.getSessionInfo(sessionName);
  const paneCapture = await backend.capture(sessionName);
  // Isolation plan slice I10 (round 2): the tree is read only when the pane
  // process the person's own server names is that person's.
  // Round 3: a pane process that is not the person's is "inconclusive"
  // (null), as in the sync, not an empty tree.
  const processTree =
    panePid > 0
      ? (await paneProcessOwnedBy(panePid, exec.uid))
        ? await getProcessTreeArgs(panePid)
        : null
      : [];
  const recoveredRuntimeState = inferTmuxRuntimeState({
    paneCurrentCommand,
    processTree,
    capture: paneCapture,
    previousCapture: "",
    previousState: {
      running: false,
      lastExitCode: null,
      agentName: null,
      agentState: null,
    },
    hasUserPrompted: true,
  });

  const raced = terminals.get(recordedSession.id);
  if (raced) return raced;

  // Isolation plan slice I8 (round 3): the pane reads above are awaited, and a
  // revocation that waited for this create may have given up meanwhile. The
  // local checks the restore made once it counted the create are made again;
  // if any fails, nothing is attached. (A revocation that lands after this
  // point, during the attach itself, is a stated limit.)
  const ownerUserId = recordedSession.actorUserId ?? "";
  const mappingNow = readAdoptionMapping(state.db, ownerUserId);
  if (
    shutdownInProgress ||
    getFoundationUserById(state.db, ownerUserId)?.disabled !== false ||
    mappingNow?.status !== "active" ||
    mappingNow.osUid !== exec.uid ||
    mappingNow.osGid !== exec.gid ||
    mappingNow.osUsername !== exec.osUsername ||
    getTerminalSession(state.db, recordedSession.id)?.status !== "active"
  ) {
    return null;
  }

  // Isolation plan slice I10 (round 2): the pane's folder is the person's
  // claim. It is what the list shows; the terminal's folder stays the recorded
  // one. The brokered backend does not send it to the root helper: its attach
  // client and every other tmux call run from / (BROKERED_TMUX_CLIENT_CWD).
  const claimedCwd = isUsableReportedCwd(cwd) ? cwd : undefined;
  const restoredTerminal = await createManagedTerminal({
    id: recordedSession.id,
    cwd: recordedSession.cwd || "/",
    attachCwd: claimedCwd,
    cols,
    rows,
    ownerId,
    ownerEmail,
    sessionName,
    initialRuntimeState: recoveredRuntimeState,
    initialLastExitCode: recoveredRuntimeState.lastExitCode,
    initialScrollback: paneCapture,
    exec,
  });
  restoredTerminal.hadSocketConnection = true;
  restoredTerminal.reportedCwd = claimedCwd;
  restoredTerminal.terminationScheduledAt =
    recordedSession.terminationScheduledAt
      ? parseSessionTimestamp(recordedSession.terminationScheduledAt)
      : undefined;
  return restoredTerminal;
}

// Pipe-log hand-off across a detach. When an attach client dies while its
// session lives, the dropped handle's last PROCESSED pipe offset (and the
// parser carries for a sequence split at that offset) are kept here, and the
// next attach of the same session resumes from there instead of from the
// current end of the log. Notifications and shell-integration markers the
// pane wrote while nothing was attached are then processed exactly once.
type TmuxPipeResume = {
  pipePath: string;
  offset: number;
  shellIntegrationCarry: string;
  notificationParse: TerminalNotificationParseState;
  oscTitleParse: OscTitleParseState;
  programStatusParse: ProgramStatusParseState;
  agentOscTitle: string;
  // S1: the screen-rule record (blocked episode, whether it pushed), the
  // attention it raised and the last pushes survive a re-attach of the same
  // agent (resumeAgentScreenState).
  agentStatusRecord: AgentStatusRecord;
  attention: AttentionTracker;
  agentOscProgress: string;
  lastInputPushAt?: number;
  lastCompletionPushAt?: number;
};
const tmuxPipeResume = new Map<string, TmuxPipeResume>();
// How much of a pane's log a re-attach without a kept resume reads back for
// the window title (createManagedTerminal).
const TITLE_RECOVERY_TAIL_BYTES = 64 * 1024;

function rememberTmuxPipeResume(term: Terminal) {
  if (!term.tmuxPipePath) return;
  tmuxPipeResume.set(term.id, {
    pipePath: term.tmuxPipePath,
    offset: term.tmuxPipeOffset,
    shellIntegrationCarry: term.shellIntegrationCarry,
    notificationParse: term.notificationParse,
    oscTitleParse: term.oscTitleParse,
    programStatusParse: term.programStatusParse,
    agentOscTitle: term.agentOscTitle,
    agentStatusRecord: term.agentStatusRecord,
    attention: term.attention,
    agentOscProgress: term.agentOscProgress,
    lastInputPushAt: term.lastInputPushAt,
    lastCompletionPushAt: term.lastCompletionPushAt,
  });
}

// Server-side re-attach after detachDeadAttach (policy and rationale in
// services/tmux-reattach-policy.ts). A browser reconnect or catalog poll
// may restore the session first; restoreRecordedTmuxSession single-flights
// them, so the timer then finds the id attached and does nothing.
const tmuxReattachAttempts = new Map<string, number>();
const tmuxReattachTimers = new Map<string, ReturnType<typeof setTimeout>>();

function forgetTmuxReattach(id: string) {
  const timer = tmuxReattachTimers.get(id);
  if (timer) clearTimeout(timer);
  tmuxReattachTimers.delete(id);
  tmuxReattachAttempts.delete(id);
  tmuxPipeResume.delete(id);
}

function scheduleTmuxReattach(id: string, attachLivedMs: number) {
  if (shutdownInProgress || tmuxReattachTimers.has(id)) return;
  const plan = planTmuxReattach(
    tmuxReattachAttempts.get(id) ?? 0,
    attachLivedMs,
  );
  if (!plan) {
    console.warn(
      `[lifecycle] not re-attaching ${id} server-side again: its attach keeps dying (${TMUX_REATTACH_BACKOFF_MS.length} attempts); a client reconnect still restores it`,
    );
    return;
  }
  tmuxReattachAttempts.set(id, plan.attempt);
  const timer = setTimeout(() => {
    tmuxReattachTimers.delete(id);
    void runTmuxReattach(id).catch((err) =>
      console.error(`[lifecycle] server-side re-attach of ${id} failed:`, err),
    );
  }, plan.delayMs);
  (timer as { unref?: () => void }).unref?.();
  tmuxReattachTimers.set(id, timer);
}

async function runTmuxReattach(id: string): Promise<void> {
  if (shutdownInProgress || terminals.has(id)) return;
  const state = await getFoundationState();
  const recordedSession = getTerminalSession(state.db, id);
  if (!recordedSession || recordedSession.status !== "active") {
    forgetTmuxReattach(id);
    return;
  }
  let restored: Terminal | null = null;
  try {
    restored = await restoreRecordedTmuxSession(state, recordedSession);
  } catch (err) {
    console.error(`[lifecycle] server-side re-attach of ${id} failed:`, err);
  }
  if (restored) {
    console.log(`[lifecycle] re-attached ${id} server-side`);
    return;
  }
  // Nothing attached (tmux unreachable, or the restore threw): try again
  // later while the row stays active. An ended row stops here.
  if (
    !terminals.has(id) &&
    getTerminalSession(state.db, id)?.status === "active"
  ) {
    scheduleTmuxReattach(id, 0);
  } else if (!terminals.has(id)) {
    forgetTmuxReattach(id);
  }
}

// Debug logger
function debug(...args: unknown[]) {
  if (DEBUG) console.log("[web-terminal]", ...args);
}

let allowedRootsCache: AllowedRoot[] | null = null;
let foundationStatePromise: Promise<FoundationState> | null = null;

function isFoundationLegacyBypassEnabled(): boolean {
  return isLegacyBootstrapBypassAllowed(process.env);
}

// Slice I1 (M2): read per request, like the legacy bypass, so the decision
// always matches the running environment.
function teamGuardRefuses(
  action: TeamGuardAction,
  targetIsOwner: boolean,
): boolean {
  return !decideNewPersonAllowed({
    isolation: isOsIsolationEnabled(process.env),
    trustedTeam: isTrustedTeamDeclared(process.env),
    legacyBypass: isFoundationLegacyBypassEnabled(),
    action,
    targetIsOwner,
  }).allowed;
}

/**
 * Company sign-in (slice O4): the validated OIDC configuration while this
 * server is in OIDC mode (sign-in requested and its configuration valid,
 * as slice O1 defines it), otherwise null. Start-up sets it from the start-up
 * check; until slice O5 ships the sign-in routes that check refuses every
 * OIDC start, so a running server keeps null and nothing here changes for it.
 */
let oidcSignInConfig: OidcConfig | null = null;

/**
 * Company sign-in (review of the integrated pass, F3): what start-up's check
 * established while this server is in OIDC mode (its problems, which never
 * hold key material), for the Setup doctor, which does not read the key again
 * for a caller who may not see everything in Setup. Null otherwise.
 */
let oidcStartupCheck: CompanySignInDoctorContext["startup"] = null;

/**
 * Company sign-in (slice O5a): true once createWebApp has built an app with
 * the OIDC session gate. From then on getCurrentActor in this process gives
 * only "oidc" actors, read from the session the gate found; a request the gate
 * did not see has no actor. An app is in OIDC mode when oidcSignInConfig is
 * set at the moment it is built (start-up sets it before building the app).
 */
let oidcHttpGateBuilt = false;

/**
 * Company sign-in (slice O6, design 5.4): the session gate's clock of the OIDC
 * app, which terminal sockets use too, and the record of sign-in sessions with
 * open terminal sockets (made at the first such upgrade; null while there was
 * none, and always with company sign-in off).
 */
let oidcSocketClock: () => Date = () => new Date();
let oidcSocketSessions: SocketSessions | null = null;

/**
 * Validates the company sign-in settings in `env` and holds the result as
 * this server's OIDC mode (null when sign-in is not requested or a setting is
 * wrong). Exported so the tests can enter OIDC mode without binding a port;
 * start-up uses checkOidcAtStartup instead, which reports every problem.
 */
export async function loadOidcSignInConfig(
  env: Record<string, string | undefined> = process.env,
): Promise<OidcConfig | null> {
  const result = oidcSignInRequested(env) ? await validateOidcConfig(env) : null;
  oidcSignInConfig = result?.config ?? null;
  oidcStartupCheck = result?.config ? { problems: [...result.problems] } : null;
  return oidcSignInConfig;
}

/**
 * Slice I1 (M2): an install that declares a trusted team leaves a record of
 * that choice at every boot, so a later reader can see why people were added
 * without isolation. Exported so the test can run the boot step without
 * binding a port.
 */
export async function announceTrustedTeamAtBoot(): Promise<boolean> {
  if (!isTrustedTeamDeclared(process.env)) return false;
  const state = await getFoundationState();
  writeAuditEvent(state.db, {
    actorUserId: null,
    action: "team.trusted_declared",
    resourceType: "system",
    resourceId: null,
    decision: "allow",
    reason: "declared",
    data: { isolation: isOsIsolationEnabled(process.env) },
  });
  console.log(
    "[team-guard] DECKTERM_TRUSTED_TEAM=1: this install declares a trusted team; people added without per-user isolation all run as the service account.",
  );
  return true;
}

function liveTerminalRefs(): Array<{ id: string; ownerId: string }> {
  return [...terminals.values()].map((term) => ({
    id: term.id,
    ownerId: term.ownerId,
  }));
}

/**
 * Admin see-and-end, slice 1 (docs/plans/2026-12-12-admin-see-and-end.md):
 * at every boot, count the sessions of other people and the terminal grants
 * on other people's terminals that the rule takes out of an administrator's
 * reach, log one line and write one audit row. Exported so the test can run
 * the boot step without binding a port.
 */
export async function announceAdminPolicyAtBoot(): Promise<AdminPolicyCounts> {
  const state = await getFoundationState();
  const counts = countAdminPolicy(state.db, liveTerminalRefs());
  writeAuditEvent(state.db, {
    actorUserId: null,
    action: "policy.admin_see_and_end",
    resourceType: "system",
    resourceId: null,
    decision: "allow",
    reason: "counted",
    data: {
      foreignSessions: counts.foreignSessions,
      perAdmin: counts.perAdmin,
      ignoredGrants: counts.ignoredGrants,
    },
  });
  console.log(adminPolicyBootLine(counts));
  return counts;
}

/**
 * Whether the caller is an enabled owner or admin. Quiet on purpose: reading
 * the doctor is not a gated action, so this writes no audit row and never
 * throws; anything it cannot resolve is "no".
 */
async function callerIsAdministrator(c: any): Promise<boolean> {
  try {
    const state = await getFoundationState();
    if (!isBootstrapComplete(state)) return false;
    const { user } = resolveCanonicalOwnerId(state, getCurrentActor(c));
    return Boolean(
      user &&
        !user.disabled &&
        (user.role === "owner" || user.role === "admin"),
    );
  } catch {
    return false;
  }
}

/** What the start-up broker handshake found (isolation only; the doctor
 *  reports it). Null until it ran, and always with isolation off. */
let brokerHandshakeAtStartup: BrokerHandshakeResult | null = null;

/** The doctor check `admin-see-and-end` for the current state. */
function adminPolicyDoctorCheck(state: FoundationState) {
  const people = listFoundationUsers(state.db);
  const names: Record<string, string | null> = {};
  for (const person of people) names[person.id] = person.displayName ?? null;
  return evaluateAdminPolicyCheck({
    ...countAdminPolicy(state.db, liveTerminalRefs()),
    isolation: isOsIsolationEnabled(process.env),
    personCount: people.length,
    names,
  });
}

/**
 * Canonical ownership (plan §2, invariant §9.9): terminal create, attach, WS
 * upgrade, and live-count checks store/compare the resolved `users.id`, not
 * the raw actor id. For every grandfathered row these are identical by
 * construction (S1), so this is a no-op for existing single-tenant installs;
 * for invited (`user_<hex>`) users it collapses attach/create/ownership onto
 * one id space. Only unresolved actors (no user row at all) fall back to the
 * raw actor id, exactly like today. Throws IdentityConflictError (never
 * caught here) when resolution hits a self-heal collision — callers must
 * fail closed (403, audit reason "identity_conflict") rather than swallow it.
 */
function resolveCanonicalOwnerId(
  state: FoundationState,
  actor: DeckTermActor,
): { ownerId: string; user: FoundationUser | null } {
  const resolved = resolveUserForActor(state.db, actor, process.env);
  return {
    ownerId: resolved?.user.id ?? actor.id,
    user: resolved?.user ?? null,
  };
}

/**
 * Whom an audit row names: the person (`users.id`) the request's login
 * belongs to, since the audit trail joins and filters on that id. For an
 * invited person it is not the login's id. A login without a person, or one
 * whose identity rows conflict (the gates refuse it), keeps its own id. What
 * is tied to the login itself (a replace preview's token, a transfer slot)
 * goes on using `actor.id`.
 */
function auditPersonId(state: FoundationState, actor: DeckTermActor): string {
  try {
    return resolveCanonicalOwnerId(state, actor).ownerId;
  } catch {
    return actor.id;
  }
}

async function getFoundationState(): Promise<FoundationState> {
  if (!foundationStatePromise) {
    foundationStatePromise = initializeFoundationState({
      stateDir: DECKTERM_STATE_DIR,
      allowedFileRoots: ALLOWED_FILESYSTEM_ROOTS,
      env: process.env,
    }).then((state) => {
      initTrashSchema(state.db);
      initReplaceUndoSchema(state.db);
      openedFoundationState = state;
      return state;
    });
  }
  return foundationStatePromise;
}

/** The foundation state once this process has opened it; the health checks
 *  look only at an open state and never open it themselves (a test's app
 *  must not create a state folder by asking /api/health). */
let openedFoundationState: FoundationState | null = null;

/** sha256 of this release's copies of the root helper's files, read once. */
let releaseBrokerHashes: Promise<Record<string, string | null>> | null = null;

/**
 * The root helper as the health check reads it: the start-up handshake's
 * self-check and protocol decision, asked again, without its audit row or
 * warning line. Not asked in CI, test and trial runs, where start-up does
 * not ask either.
 */
async function readHelperForHealth(): Promise<HelperReading> {
  if (
    process.env.CI === "true" ||
    process.env.NODE_ENV === "test" ||
    process.env.BUN_ENV === "test" ||
    process.env.DECKTERM_PREFLIGHT === "1"
  ) {
    return {
      kind: "not_checked",
      why: "the root helper is not asked in CI, test and trial runs (start-up does not ask it there either)",
    };
  }
  const report = await brokerCheckDetailed(process.env);
  if (!report) return { kind: "missing" };
  releaseBrokerHashes ??= hashReleaseBrokerFiles();
  const required = REQUIRED_BROKER_PROTOCOL;
  const compatibility = decideBrokerCompatibility(
    report,
    required,
    await releaseBrokerHashes,
  );
  if (compatibility.decision === "start") {
    return { kind: "fits", protocol: report.protocol, required };
  }
  if (compatibility.decision === "start_warn") {
    return {
      kind: "files_differ",
      protocol: report.protocol,
      required,
      differing: compatibility.differing,
    };
  }
  return {
    kind: "wrong_protocol",
    protocol: report.protocol,
    required,
    reason: compatibility.reason,
  };
}

/** The health check's tmux line: does DeckTerm's own tmux server answer. */
function checkOwnTmuxServer(): Promise<HealthCheck> {
  return checkTmuxServer(TMUX_BACKEND, async (timeoutMs) => {
    const binary = Bun.which("tmux", { PATH: process.env.PATH ?? "" });
    if (!binary) return { status: "missing_client" };
    return askTmuxServerVersion({
      binary,
      socketPath: TMUX_SOCKET_PATH,
      env: sanitizeTerminalEnv(process.env),
      timeoutMs,
    });
  });
}

/**
 * Limits S11: start-up went on without an answer from tmux. Say so once,
 * with the same tmux line the health check and the Setup doctor show, so the
 * journal names the fault and what it means for the sessions.
 */
async function reportStartupTmuxFault(): Promise<void> {
  if (startupTmuxNoAnswer.size === 0) return;
  const check = await checkOwnTmuxServer().catch(
    (err): HealthCheck => ({ id: "tmux", state: "degraded", detail: String(err) }),
  );
  console.error(
    `[startup] tmux did not answer during ${Array.from(startupTmuxNoAnswer).join(", ")}; DeckTerm started without it. Health check tmux: ${check.state}: ${check.detail}. No session was ended for this; recorded sessions are restored when tmux answers again.`,
  );
}

/** Where the toolbar's figures come from. */
export type ToolbarSources = {
  os(): Promise<{ totalmem(): number; freemem(): number }>;
  fs(): Promise<{
    readFile(path: string, encoding: "utf8"): Promise<string>;
    statfs(path: string): Promise<{ blocks: number; bfree: number; bavail: number }>;
  }>;
  /** Null: not known, which only the first ones after restartCpuUsage() can be. */
  cpuUsage(): Promise<number | null>;
  /** The next cpuUsage() is measured anew, and not since the one before it. */
  restartCpuUsage?(): void;
};
const TOOLBAR_SOURCES: ToolbarSources = {
  os: () => import("os"),
  fs: () => import("fs/promises"),
  cpuUsage: () => hostCpuUsage.read(),
  restartCpuUsage: () => hostCpuUsage.restart(),
};

/** What one read of the toolbar's figures brought. */
export type ToolbarStats = {
  /** A figure that is not known is left out, here and below: an older page shows a null as 0 %. */
  cpu: { usage?: number };
  memory: { percent?: number; availableBytes?: number; freeBytes?: number; totalBytes?: number };
  disk: { percent?: number };
};

/**
 * The answer of GET /api/stats. While the host pauses reading it says so (pausedBy) and has the
 * newest figures with their age, which is null when the clock was set back; so does the answer
 * of a read that began before the pause and came back in it. One that came back after the pause
 * leaves out what it took before the end of it. Where nothing was read since the start of the
 * service the figures are left out: an older page shows a null as 0 %.
 */
export type ToolbarAnswer =
  | ToolbarStats
  | (Partial<ToolbarStats> & { pausedBy: HostHoldReason; ageMs: number | null });

/** Makes the function that answers GET /api/stats. Only a test gives a hold or a clock. */
export function createToolbarStats({
  hold = hostHold,
  now = Date.now,
}: {
  hold?: Pick<HostHold, "run" | "why" | "ends">;
  now?: () => number;
} = {}): (sources?: ToolbarSources) => Promise<ToolbarAnswer> {
  /** The newest figures: turn and atMs tell when they were taken, not when their read came back. */
  let last: { stats: ToolbarStats; turn: number; atMs: number } | null = null;
  let turns = 0;
  let endsSeen = hold.ends();

  /** Asked only while held, so there is a reason. */
  function whileHeld(): ToolbarAnswer {
    const pausedBy = hold.why()!;
    if (!last) return { pausedBy, ageMs: null };
    const ageMs = now() - last.atMs;
    return { ...last.stats, pausedBy, ageMs: ageMs < 0 ? null : ageMs };
  }

  return (sources = TOOLBAR_SOURCES) =>
    hold.run<ToolbarAnswer>(
      "toolbar",
      () => {
        let turn = 0;
        let atMs = 0;
        return takeToolbarStats(sources, hold, {
          beforeCpu() {
            turn = ++turns;
            atMs = now();
            // The meter tells the share since its last sample: after a pause that would be the
            // mean of all of it, and not what the processor does now.
            if (hold.ends() === endsSeen) return;
            endsSeen = hold.ends();
            sources.restartCpuUsage?.();
          },
          answer(stats, isComplete) {
            // One that waited long for the disk has older figures than those that began after it.
            if (isComplete && (!last || turn > last.turn)) last = { stats, turn, atMs };
            return hold.why() === null ? stats : whileHeld();
          },
        });
      },
      whileHeld,
    );
}

/** GET /api/stats. Only a test gives other sources. */
export const readToolbarStats = createToolbarStats();

/**
 * One read of the toolbar's figures, counted for the host monitor. The count
 * says "part" where a figure of the answer is a stand-in, no number or left out.
 */
async function takeToolbarStats(
  sources: ToolbarSources,
  /** A figure that was asked for before a pause ended is not one of now, and is left out. */
  hold: Pick<HostHold, "ends">,
  {
    beforeCpu,
    answer,
  }: {
    /** Called in the same turn before the processor is read. */
    beforeCpu(): void;
    /** Called in the turn in which that is decided. isComplete: no pause ended since the first figure. */
    answer(stats: ToolbarStats, isComplete: boolean): ToolbarAnswer;
  },
): Promise<ToolbarAnswer> {
  const os = await sources.os();
  const fs = await sources.fs();

  const read = countHostRead("toolbar");
  let outcome: "whole" | "part" | "failed" = "failed";
  try {
    let hasStandIn = false;
    // Busy share since the previous /api/stats read (not since boot).
    beforeCpu();
    const endsAtCpu = hold.ends();
    const cpuUsage = await sources.cpuUsage();

    const endsAtMemory = hold.ends();
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    let availableMem = freeMem;
    try {
      const meminfo = await fs.readFile("/proc/meminfo", "utf8");
      const match = meminfo.match(/^MemAvailable:\s+(\d+)\s+kB/m);
      if (match) {
        availableMem = parseInt(match[1], 10) * 1024;
      } else {
        hasStandIn = true;
      }
    } catch {
      // /proc/meminfo not available, fall back to freeMem
      hasStandIn = true;
    }

    const memUsage = ((totalMem - availableMem) / totalMem) * 100;

    // Null: not known, and then left out of the answer.
    let diskUsage: number | null = null;
    const endsAtDisk = hold.ends();
    try {
      const { blocks, bfree, bavail } = await fs.statfs("/");
      // Counted as "df" does, over what an ordinary account can reach, and rounded up. The host
      // monitor shows the same disk, so the two must count alike: volumeOf in
      // services/host-monitor-disks.ts, and fillText in web/host-monitor-data.js.
      const used = blocks - bfree;
      const reach = used + bavail;
      if (blocks > 0 && used >= 0 && bavail >= 0 && reach > 0) {
        diskUsage = Math.ceil(Math.round((used / reach) * 10_000) / 100);
      }
    } catch {
      // statfs not available
    }

    const areNumbers = [cpuUsage, memUsage, diskUsage].every(Number.isFinite);
    const ends = hold.ends();
    // The processor is asked first, so a pause that ended after any of them ended after it.
    const isComplete = endsAtCpu === ends;
    outcome = areNumbers && !hasStandIn && isComplete ? "whole" : "part";
    return answer(
      {
        cpu: cpuUsage === null || endsAtCpu !== ends ? {} : { usage: Math.round(cpuUsage) },
        memory:
          endsAtMemory !== ends
            ? {}
            : {
                percent: Math.round(memUsage),
                availableBytes: Math.round(availableMem),
                freeBytes: Math.round(freeMem),
                totalBytes: Math.round(totalMem),
              },
        disk: diskUsage === null || endsAtDisk !== ends ? {} : { percent: diskUsage },
      },
      isComplete,
    );
  } finally {
    read?.end(outcome);
  }
}

/** Every health check, each bounded on its own (services/health-checks.ts). */
async function runHealthChecks(): Promise<HealthCheck[]> {
  const state = openedFoundationState;
  const stateDir = state ? DECKTERM_STATE_DIR : null;
  const database = checkDatabase(state?.db ?? null);
  const [folder, disk, tmux, helper] = await Promise.all([
    checkStateFolder(stateDir),
    checkFreeSpace(stateDir, envNumber("DECKTERM_HEALTH_MIN_FREE_MB")),
    checkOwnTmuxServer(),
    checkHelper(isOsIsolationEnabled(process.env), readHelperForHealth),
  ]);
  return [database, folder, disk, tmux, helper];
}

/** The health monitor of the app startWebServer serves (its lifecycle timer
 *  runs it once a minute, so a problem reaches the journal even when nobody
 *  asks /api/health). */
let activeHealthMonitor: HealthMonitor | null = null;

// A linked view is a second handle on the same tmux session and reads the
// same output: session-level effects go through one handle only.
function isPrimaryHandle(term: Terminal): boolean {
  const own = term.sessionName
    ? parseTmuxSessionName(term.sessionName, TMUX_SESSION_PREFIX)?.terminalId
    : null;
  return isPrimarySessionHandle(term, terminals.values(), own);
}

function notifyCompletionPush(
  term: Terminal,
  kind: "agent" | "command" | "input",
) {
  if (!isPrimaryHandle(term)) return;
  if (!takeCompletionPush(term, kind, Date.now())) return;
  void getFoundationState()
    .then((state) =>
      dispatchCompletionPush({
        db: state.db,
        config: resolveWebPushConfig(process.env),
        userId: term.ownerId,
        terminalId: term.id,
        kind,
      }),
    )
    .then((result) => {
      if (result.failed > 0) {
        console.warn(
          `[push] completion delivery failed for ${result.failed}/${result.attempted} subscription(s)`,
        );
      }
    })
    .catch(() => {
      // Never include an endpoint, encryption key, payload, or owner id here.
      console.warn("[push] completion delivery failed before dispatch");
    });
}

async function requireFoundationCapability({
  actor,
  capability,
  resourceType,
  resourceId = "*",
  data = {},
  audit = true,
}: {
  actor: DeckTermActor;
  capability: ScopedGrantCapability;
  resourceType: string;
  resourceId?: string | null;
  data?: Record<string, unknown>;
  /**
   * false: the same decision without writing an audit row, for a read that
   * repeats every few seconds (the operator list poll). Every path that
   * acts (create, attach) keeps the default.
   */
  audit?: boolean;
}): Promise<
  | { ok: true; ownerId: string }
  | {
      ok: false;
      status: 403;
      message: string;
      reason: string;
      capability: ScopedGrantCapability;
      resourceType: string;
      resourceId: string;
    }
> {
  // Legacy bypass stays first and unchanged (CI/test/dev only): it never
  // touches the DB, so no canonical resolution happens here either — the
  // raw actor id is what pre-existing legacy-mode installs have always used.
  if (isFoundationLegacyBypassEnabled()) {
    return { ok: true, ownerId: actor.id };
  }

  const state = await getFoundationState();

  // Resolve the canonical user once (plan §2, invariant §9.9): drives the
  // disabled check and the role bundle below, and — on every allow path —
  // is the id downstream seams (terminal create/attach, session recording,
  // live-terminal counts) store and compare. IdentityConflictError means a
  // self-heal collision: fail closed rather than ever merge identity rows
  // (invariant §9.1).
  let canonical: { ownerId: string; user: FoundationUser | null };
  try {
    canonical = resolveCanonicalOwnerId(state, actor);
  } catch (err) {
    if (err instanceof IdentityConflictError) {
      if (audit) writeAuditEvent(state.db, {
        actorUserId: actor.id,
        action: capability,
        resourceType,
        resourceId,
        decision: "deny",
        reason: "identity_conflict",
        data,
      });
      return {
        ok: false,
        status: 403,
        message: "DeckTerm identity resolution conflict",
        reason: "identity_conflict",
        capability,
        resourceType,
        resourceId: resourceId || "*",
      };
    }
    throw err;
  }
  const actorUserId = canonical.ownerId;
  const user = canonical.user;

  // Precedence (plan §3, invariant §9.2): disabled wins over every grant,
  // role, and edge/tunnel allowance for known users — checked before the
  // edge-tunnel allow just below. An unknown actor (`user === null`) can't
  // be disabled, so this is a no-op for actors without a user row.
  if (user?.disabled) {
    if (audit) writeAuditEvent(state.db, {
      actorUserId,
      action: capability,
      resourceType,
      resourceId,
      decision: "deny",
      reason: "user_disabled",
      data,
    });
    return {
      ok: false,
      status: 403,
      message: "DeckTerm account disabled",
      reason: "user_disabled",
      capability,
      resourceType,
      resourceId: resourceId || "*",
    };
  }

  // Edge-trusted cloudflare-tunnel mode: the Cloudflare Access edge already
  // authenticated the human (the app binds loopback, so it is only reachable
  // through the tunnel). Allow host-access without a per-actor grant, but audit
  // the real identity for accountability. Root mapping still happens upstream,
  // so this does not widen filesystem scope.
  if (isEdgeProtectedTunnelMode(process.env)) {
    if (audit) writeAuditEvent(state.db, {
      actorUserId,
      action: capability,
      resourceType,
      resourceId,
      decision: "allow",
      reason: "edge_trusted_tunnel",
      data,
    });
    return { ok: true, ownerId: actorUserId };
  }

  if (!isBootstrapComplete(state)) {
    if (audit) writeAuditEvent(state.db, {
      actorUserId,
      action: capability,
      resourceType,
      resourceId,
      decision: "deny",
      reason: "bootstrap_required",
      data: {
        ...data,
        bootstrapMode: state.bootstrap.mode,
        bootstrapTokenPath: state.bootstrap.tokenPath,
      },
    });

    return {
      ok: false,
      status: 403,
      message: "DeckTerm bootstrap required",
      reason: "bootstrap_required",
      capability,
      resourceType,
      resourceId: resourceId || "*",
    };
  }

  // Role bundle, evaluated at check time — not materialized (invariant
  // §9.3): owner/admin imply the five capabilities on any resource; member
  // gets no wildcards, scoped grants only.
  if (user && roleImpliesCapability(user.role, capability)) {
    if (audit) writeAuditEvent(state.db, {
      actorUserId,
      action: capability,
      resourceType,
      resourceId,
      decision: "allow",
      reason: "role_bundle",
      data,
    });
    return { ok: true, ownerId: actorUserId };
  }

  if (
    !hasScopedGrant(state.db, {
      userId: actorUserId,
      capability,
      resourceType,
      resourceId: resourceId || "*",
    })
  ) {
    if (audit) writeAuditEvent(state.db, {
      actorUserId,
      action: capability,
      resourceType,
      resourceId,
      decision: "deny",
      reason: "missing_capability",
      data,
    });

    return {
      ok: false,
      status: 403,
      message: "DeckTerm capability denied",
      reason: "missing_capability",
      capability,
      resourceType,
      resourceId: resourceId || "*",
    };
  }

  // Allowed by a grant to this person on this resource (a member's folder,
  // say). Audited like the role-bundle allow above, so the trail shows the
  // grant at work and not only its refusals (audit S5).
  if (audit) writeAuditEvent(state.db, {
    actorUserId,
    action: capability,
    resourceType,
    resourceId,
    decision: "allow",
    reason: "scoped_grant",
    data,
  });
  return { ok: true, ownerId: actorUserId };
}

function foundationGateJson(error: {
  message: string;
  reason: string;
  capability?: string;
  resourceType?: string;
  resourceId?: string;
}) {
  const structured = {
    reason: error.reason,
    capability: error.capability,
    resourceType: error.resourceType,
    resourceId: error.resourceId,
  };
  if (error.reason === "bootstrap_required") {
    return {
      error: error.message,
      message:
        "DeckTerm foundation state exists, but no admin has completed bootstrap yet.",
      ...structured,
    };
  }
  return {
    error: error.message,
    message:
      "The current user is missing the required DeckTerm capability grant.",
    ...structured,
  };
}

// Onboarding apply/remediate rewrite the server's .env — gate them to
// owner/admin actors and audit every attempt (allow and deny), mirroring
// requireFoundationCapability's trust model (legacy bypass + edge-trusted
// tunnel mode keep single-tenant installs working unchanged).
//
// A caller who may not use Setup gets its deny row here. A caller who may
// gets `decided`: the attempt's one audit row is written from the final
// decision made inside the settings-write lock (round 5): allow when it was
// written, deny with the refusal's reason when it was refused.
async function requireOnboardingAdmin(
  c: any,
  action: "onboarding.apply" | "onboarding.remediate",
  data: Record<string, unknown> = {},
): Promise<
  | { ok: true; decided: (outcome: SettingsWriteOutcome) => void }
  | { ok: false; status: 401 | 403; body: any }
> {
  const resourceId =
    (data.remediationId as string | undefined) ||
    (data.profile as string | undefined) ||
    null;

  let actor: DeckTermActor;
  try {
    actor = getCurrentActor(c);
  } catch (err) {
    if (err instanceof UnauthorizedRequestError) {
      const state = await getFoundationState();
      writeAuditEvent(state.db, {
        actorUserId: null,
        action,
        resourceType: "onboarding",
        resourceId,
        decision: "deny",
        reason: "unauthenticated",
        data,
      });
      return {
        ok: false,
        status: err.status,
        body:
          err.status === 401
            ? { error: err.message }
            : { error: err.message, reason: err.reason },
      };
    }
    throw err;
  }

  // The decision itself is decideSetupAccess (services/setup-access.ts),
  // the same one GET /api/foundation/status answers as auth.maySetup.
  const state = await getFoundationState();
  const { facts, personId } = setupAccessFacts(state, actor);
  const decision = decideSetupAccess(facts);
  // Audit rows name whom the decision was about, as requireRole does: the
  // resolved person for a decision made on the person (role_admin,
  // missing_role, user_disabled), the login's own id for every other one
  // (the two open modes, bootstrap, an identity conflict).
  const auditActorId =
    decision.reason === "role_admin" ||
    decision.reason === "missing_role" ||
    decision.reason === "user_disabled"
      ? personId
      : actor.id;
  if (decision.allow) {
    let recorded = false;
    return {
      ok: true,
      decided: (outcome) => {
        if (recorded) return;
        recorded = true;
        writeAuditEvent(
          state.db,
          outcome.allow
            ? {
                actorUserId: auditActorId,
                action,
                resourceType: "onboarding",
                resourceId,
                decision: "allow",
                reason: decision.reason,
                data,
              }
            : {
                actorUserId: auditActorId,
                action,
                resourceType: "onboarding",
                resourceId,
                decision: "deny",
                reason: outcome.reason,
                data: { ...data, access: decision.reason },
              },
        );
      },
    };
  }

  writeAuditEvent(state.db, {
    actorUserId: auditActorId,
    action,
    resourceType: "onboarding",
    resourceId,
    decision: "deny",
    reason: decision.reason,
    data:
      decision.reason === "bootstrap_required"
        ? {
            ...data,
            bootstrapMode: state.bootstrap.mode,
            bootstrapTokenPath: state.bootstrap.tokenPath,
          }
        : data,
  });
  return {
    ok: false,
    status: 403,
    body: foundationGateJson({
      message:
        decision.reason === "bootstrap_required"
          ? "DeckTerm bootstrap required"
          : decision.reason === "user_disabled"
            ? "DeckTerm account disabled"
            : decision.reason === "identity_conflict"
              ? "DeckTerm identity resolution conflict"
              : "DeckTerm admin role required",
      reason: decision.reason,
      resourceType: "onboarding",
      resourceId: resourceId || "*",
    }),
  };
}

// The facts decideSetupAccess needs, read the same way for the gate and for
// the status answer. The person is the resolved one (resolveCanonicalOwnerId,
// as every other gate and the status answer's auth.user find it): a person
// added after the first owner has a person id that is not their login's id.
// A self-heal collision is a fact of its own, refused (fail closed).
function setupAccessFacts(
  state: FoundationState,
  actor: DeckTermActor,
): { facts: SetupAccessFacts; personId: string } {
  let personId = actor.id;
  let user: FoundationUser | null = null;
  let identityConflict = false;
  try {
    const canonical = resolveCanonicalOwnerId(state, actor);
    personId = canonical.ownerId;
    user = canonical.user;
  } catch (err) {
    if (!(err instanceof IdentityConflictError)) throw err;
    identityConflict = true;
  }
  return {
    personId,
    facts: {
      legacyBypass: isFoundationLegacyBypassEnabled(),
      edgeTunnel: isEdgeProtectedTunnelMode(process.env),
      bootstrapped: isBootstrapComplete(state),
      identityConflict,
      user: user ? { role: user.role, disabled: user.disabled } : null,
    },
  };
}

// Who may read the host monitor and flip its quiet switch: the Setup decision
// (services/setup-access.ts). Per-card figures show what other people run, so
// these routes are not open to every signed-in person the way /api/stats is;
// a development instance and the single-person tunnel mode keep working.
// The caller writes the audit rows: a refusal of a deliberate call and every
// flip of the switch are audited, an allowed read is not (the page polls).
async function hostMonitorAccess(c: any): Promise<
  | {
      ok: true;
      state: FoundationState;
      auditActorId: string;
      /** What the decision was made from, and the resolved person: for a route that asks for more. */
      facts: SetupAccessFacts;
      personId: string;
      /** Not so for whoever comes without a login, also where such a one has a person. */
      isSignedIn: boolean;
    }
  | {
      ok: false;
      status: 401 | 403;
      body: any;
      state: FoundationState;
      reason: string;
      auditActorId: string | null;
    }
> {
  const state = await getFoundationState();
  let actor: DeckTermActor;
  try {
    actor = getCurrentActor(c);
  } catch (err) {
    if (err instanceof UnauthorizedRequestError) {
      return {
        ok: false,
        status: err.status,
        body:
          err.status === 401
            ? { error: err.message }
            : { error: err.message, reason: err.reason },
        state,
        reason: err.status === 403 ? err.reason : "unauthenticated",
        auditActorId: null,
      };
    }
    throw err;
  }
  const { facts, personId } = setupAccessFacts(state, actor);
  const decision = decideSetupAccess(facts);
  const auditActorId =
    decision.reason === "role_admin" ||
    decision.reason === "missing_role" ||
    decision.reason === "user_disabled"
      ? personId
      : actor.id;
  if (decision.allow) {
    return { ok: true, state, auditActorId, facts, personId, isSignedIn: actor.source !== "legacy_dev" };
  }
  return {
    ok: false,
    status: 403,
    body: foundationGateJson({
      message:
        decision.reason === "bootstrap_required"
          ? "DeckTerm bootstrap required"
          : decision.reason === "user_disabled"
            ? "DeckTerm account disabled"
            : decision.reason === "identity_conflict"
              ? "DeckTerm identity resolution conflict"
              : "DeckTerm admin role required",
      reason: decision.reason,
      resourceType: "host",
      resourceId: "*",
    }),
    state,
    reason: decision.reason,
    auditActorId,
  };
}

// Who asks for the services that the host defines: whoever may read the host monitor reads them
// too. For a real service a preview and an action need an enabled owner or administrator, whatever
// mode let this person in to read (services/host-services-access.ts).
const hostServicesCaller: HostServicesRouteDeps["caller"] = async (c) => {
  const access = await hostMonitorAccess(c);
  if (!access.ok) {
    const { status, body, reason, auditActorId } = access;
    return { ok: false, status, body, reason, auditActorId };
  }
  const { facts, personId, isSignedIn } = access;
  const isExample = activeHostMonitor?.services()?.mode === "example";
  const decision = decideServiceAct(facts, { isExample, isSignedIn });
  // As above: a decision made on the person names that person, not the login.
  const isOnPerson =
    decision.reason === "role_admin" ||
    decision.reason === "missing_role" ||
    decision.reason === "user_disabled";
  const isLetInByMode = facts.legacyBypass || facts.edgeTunnel || !isSignedIn;
  return {
    ok: true,
    person: {
      id: personId,
      auditActorId: isOnPerson ? personId : access.auditActorId,
      mayAct: decision.allow,
      whyNot: decision.allow ? null : isLetInByMode ? "mode" : "role",
    },
  };
};

// B3-S3 admin surfaces (/api/users*, /api/grants*): new privileged routes,
// strict from birth (invariant §9.5) — unlike requireFoundationCapability /
// requireOnboardingAdmin, this gate has NO legacy-bypass and NO edge-tunnel
// allow path. Order: 401 unauthenticated -> 403 bootstrap_required -> resolve
// canonical user (403 identity_conflict on a self-heal collision, 403
// missing_role when no user row exists) -> 403 user_disabled (checked before
// the role check, matching the disabled-wins precedence everywhere else) ->
// 403 missing_role (role not in `roles`) -> allow. Every attempt is audited;
// `action` doubles as the audit_events.action value (e.g. "users.create",
// "grants.revoke") and its "grants." prefix selects the audit resourceType.
//
// opts.auditAllow false: a refusal is still audited, an allowed call writes
// no row. Used by the audit-trail reader (S5), whose every page would
// otherwise add a row to the trail it shows; its export writes its own row.
async function requireRole(
  c: any,
  roles: FoundationUserRole[],
  action: string,
  data: Record<string, unknown> = {},
  opts: { auditAllow?: boolean } = {},
): Promise<
  | { ok: true; user: FoundationUser; ownerId: string }
  | { ok: false; status: 401 | 403; body: any }
> {
  const resourceType = action.startsWith("grants.")
    ? "grant"
    : action.startsWith("audit.")
      ? "audit"
      : "user";
  const resourceId = (data.targetId as string | undefined) || null;

  let actor: DeckTermActor;
  try {
    actor = getCurrentActor(c);
  } catch (err) {
    if (err instanceof UnauthorizedRequestError) {
      const state = await getFoundationState();
      writeAuditEvent(state.db, {
        actorUserId: null,
        action,
        resourceType,
        resourceId,
        decision: "deny",
        reason: "unauthenticated",
        data,
      });
      return {
        ok: false,
        status: err.status,
        body:
          err.status === 401
            ? { error: err.message }
            : { error: err.message, reason: err.reason },
      };
    }
    throw err;
  }

  const state = await getFoundationState();

  if (!isBootstrapComplete(state)) {
    writeAuditEvent(state.db, {
      actorUserId: actor.id,
      action,
      resourceType,
      resourceId,
      decision: "deny",
      reason: "bootstrap_required",
      data,
    });
    return {
      ok: false,
      status: 403,
      body: foundationGateJson({
        message: "DeckTerm bootstrap required",
        reason: "bootstrap_required",
        resourceType,
        resourceId: resourceId || "*",
      }),
    };
  }

  let canonical: { ownerId: string; user: FoundationUser | null };
  try {
    canonical = resolveCanonicalOwnerId(state, actor);
  } catch (err) {
    if (err instanceof IdentityConflictError) {
      writeAuditEvent(state.db, {
        actorUserId: actor.id,
        action,
        resourceType,
        resourceId,
        decision: "deny",
        reason: "identity_conflict",
        data,
      });
      return {
        ok: false,
        status: 403,
        body: foundationGateJson({
          message: "DeckTerm identity resolution conflict",
          reason: "identity_conflict",
          resourceType,
          resourceId: resourceId || "*",
        }),
      };
    }
    throw err;
  }

  const { ownerId, user } = canonical;

  if (!user) {
    writeAuditEvent(state.db, {
      actorUserId: ownerId,
      action,
      resourceType,
      resourceId,
      decision: "deny",
      reason: "missing_role",
      data,
    });
    return {
      ok: false,
      status: 403,
      body: foundationGateJson({
        message: "DeckTerm role required",
        reason: "missing_role",
        resourceType,
        resourceId: resourceId || "*",
      }),
    };
  }

  // Disabled wins (invariant §9.2), checked before the role check — mirrors
  // requireFoundationCapability's precedence.
  if (user.disabled) {
    writeAuditEvent(state.db, {
      actorUserId: ownerId,
      action,
      resourceType,
      resourceId,
      decision: "deny",
      reason: "user_disabled",
      data,
    });
    return {
      ok: false,
      status: 403,
      body: foundationGateJson({
        message: "DeckTerm account disabled",
        reason: "user_disabled",
        resourceType,
        resourceId: resourceId || "*",
      }),
    };
  }

  if (!roles.includes(user.role)) {
    writeAuditEvent(state.db, {
      actorUserId: ownerId,
      action,
      resourceType,
      resourceId,
      decision: "deny",
      reason: "missing_role",
      data,
    });
    return {
      ok: false,
      status: 403,
      body: foundationGateJson({
        message: "DeckTerm admin role required",
        reason: "missing_role",
        resourceType,
        resourceId: resourceId || "*",
      }),
    };
  }

  if (opts.auditAllow !== false) {
    writeAuditEvent(state.db, {
      actorUserId: ownerId,
      action,
      resourceType,
      resourceId,
      decision: "allow",
      reason: `role_${user.role}`,
      data,
    });
  }
  return { ok: true, user, ownerId };
}

/** What a permission check needs of a terminal. An active session that no
 *  terminal of this process is attached to gives it from its row (without
 *  `exec`: the row already says how it runs). */
type TerminalRef = Pick<Terminal, "id" | "ownerId" | "cwd" | "exec">;

/** The open terminal with this id, or what its row says while the session is
 *  recorded active; null for an ended or unknown id. */
function openOrActiveTerminal(
  state: FoundationState,
  id: string,
): TerminalRef | null {
  const term = terminals.get(id);
  if (term) return term;
  const row = getTerminalSession(state.db, id);
  if (row?.status !== "active") return null;
  return { id, ownerId: row.actorUserId ?? "", cwd: row.cwd };
}

function ensureTerminalSessionRecorded(state: FoundationState, term: TerminalRef) {
  if (getTerminalSession(state.db, term.id)) return;
  recordTerminalSession(state.db, {
    id: term.id,
    actorUserId: term.ownerId,
    rootId: resolveFoundationRootIdForPath(state, term.cwd),
    cwd: term.cwd,
    status: "active",
    // As when it was created: once its terminal is gone, only the row says
    // that the session runs as a person's account, not in the shared server.
    ...(term.exec ? { execKind: "brokered" as const, osUid: term.exec.uid } : {}),
  });
}

async function requireTerminalSessionAccess({
  actor,
  term,
  capability,
}: {
  actor: DeckTermActor;
  term: TerminalRef;
  capability:
    | "terminal.attach"
    | "terminal.write"
    | "terminal.manage"
    | "terminal.end";
}): Promise<
  | { ok: true; ownerId: string }
  | { ok: false; status: 403; reason: string; message: string }
> {
  if (isFoundationLegacyBypassEnabled()) {
    return term.ownerId === actor.id
      ? { ok: true, ownerId: actor.id }
      : {
          ok: false,
          status: 403,
          reason: "legacy_owner_mismatch",
          message: "DeckTerm capability denied",
        };
  }
  const state = await getFoundationState();

  // Canonical ownerId (plan §2, invariant §9.9): the attach/write/manage
  // authorization call below compares against this resolved id, the same
  // id terminal creation stores as ownerId. IdentityConflictError means a
  // self-heal collision: fail closed (invariant §9.1).
  let ownerId: string;
  try {
    ({ ownerId } = resolveCanonicalOwnerId(state, actor));
  } catch (err) {
    if (err instanceof IdentityConflictError) {
      writeAuditEvent(state.db, {
        actorUserId: actor.id,
        action: capability,
        resourceType: "terminal",
        resourceId: term.id,
        decision: "deny",
        reason: "identity_conflict",
      });
      return {
        ok: false,
        status: 403,
        reason: "identity_conflict",
        message: "DeckTerm identity resolution conflict",
      };
    }
    throw err;
  }

  if (!isBootstrapComplete(state)) {
    writeAuditEvent(state.db, {
      actorUserId: ownerId,
      action: capability,
      resourceType: "terminal",
      resourceId: term.id,
      decision: "deny",
      reason: "bootstrap_required",
    });
    return {
      ok: false,
      status: 403,
      reason: "bootstrap_required",
      message: "DeckTerm bootstrap required",
    };
  }

  ensureTerminalSessionRecorded(state, term);
  const decision = authorizeTerminalSessionAccess(state.db, {
    actorUserId: ownerId,
    terminalId: term.id,
    capability,
  });
  // Admin see-and-end: name whose session it was when it is not the caller's.
  const sessionOwnerId =
    getTerminalSession(state.db, term.id)?.actorUserId ?? null;
  writeAuditEvent(state.db, {
    actorUserId: ownerId,
    action: capability,
    resourceType: "terminal",
    resourceId: term.id,
    decision: decision.allow ? "allow" : "deny",
    reason: decision.reason,
    ...(sessionOwnerId && sessionOwnerId !== ownerId
      ? { data: { sessionOwnerId } }
      : {}),
  });
  if (!decision.allow) {
    return {
      ok: false,
      status: 403,
      reason: decision.reason,
      message: "DeckTerm capability denied",
    };
  }
  return { ok: true, ownerId };
}

// A set folder with its links resolved. A real path that is not UTF-8 has no
// spelling as text and is refused like a folder that is not there.
async function realPathOfSetFolder(folder: string): Promise<string> {
  const real = pathText(await realpath(folder, { encoding: "buffer" }));
  if (real === null) throw new Error("The folder's real path is not UTF-8");
  return real;
}

// The allowed roots that exist, each as it is set and with its links resolved.
// The home folder stands in only for a setting that is empty or not there: when
// no folder of the setting exists the list is empty, every path is refused, and
// the next request looks again.
let noAllowedRootSaid = false;
async function getAllowedRoots(): Promise<AllowedRoot[]> {
  if (allowedRootsCache) return allowedRootsCache;
  const fs = await import("fs/promises");
  const roots: AllowedRoot[] = [];
  for (const root of ALLOWED_FILESYSTEM_ROOTS) {
    try {
      const real = await realPathOfSetFolder(root);
      // The start checks "/" as it is set (settings of the registered roots);
      // a folder that turns out to be a link to "/" needs the same switch.
      if (real === "/" && process.env.DECKTERM_ALLOW_ROOT_FILESYSTEM !== "1") {
        debug("Skipping an allowed root that leads to /:", root);
        continue;
      }
      roots.push({ configured: resolve(root), real });
    } catch {
      debug("Skipping non-existent allowed root:", root);
    }
  }
  if (roots.length === 0) {
    if (ALLOWED_ROOTS_ARE_SET) {
      // Under per-user isolation people work in the folders given to them.
      if (!noAllowedRootSaid && !isOsIsolationEnabled(process.env)) {
        noAllowedRootSaid = true;
        console.error(
          "[files] No folder of ALLOWED_FILE_ROOTS exists, so files and terminals are refused until one does.",
        );
      }
      return roots;
    }
    roots.push({ configured: DEFAULT_ALLOWED_ROOT, real: DEFAULT_ALLOWED_ROOT });
  }
  allowedRootsCache = roots;
  return roots;
}

async function getAllowedRealRoots(): Promise<string[]> {
  return (await getAllowedRoots()).map((root) => root.real);
}

// Where a path leads, and whether its way stays in the allowed roots
// (forbidden-root.ts). Asked before anything else looks at the path, so that
// no answer depends on what is outside the roots.
async function wayOfPath(path: string): Promise<PathWay> {
  const home = await getLinkedHome();
  const roots = await getAllowedRoots();
  return followPathWay(path, home ? [...roots, home] : roots);
}

// The service's home folder when it is a link into an allowed root. Requests
// without a folder start there, so this one link outside the roots is known to
// the walk, as it is for a root that is set through links. It is no root of its
// own: what it leads to is inside one already.
let linkedHomeCache: { home: AllowedRoot | null } | null = null;
async function getLinkedHome(): Promise<AllowedRoot | null> {
  if (linkedHomeCache) return linkedHomeCache.home;
  const configured = resolve(DEFAULT_ALLOWED_ROOT);
  const real = await realPathOfSetFolder(configured).catch(() => null);
  const roots = await getAllowedRealRoots();
  const home =
    real && real !== configured && isWithinAllowedRoots(real, roots)
      ? { configured, real }
      : null;
  // Without a root nothing is decided yet (getAllowedRoots looks again).
  if (roots.length > 0) linkedHomeCache = { home };
  return home;
}

function isWithinAllowedRoots(pathValue: string, roots: string[]): boolean {
  return roots.some((root) => isAtOrBelow(pathValue, root));
}

// The absolute path of a place in a root, spelled as in the request. The root
// can be "/".
function pathInRoot(root: string, relPath: string): string {
  if (!relPath) return root;
  return root === "/" ? `/${relPath}` : `${root}/${relPath}`;
}

// "…outside the allowed roots or does not exist" wording for a path refused by
// resolveAllowedPath. The walk alone decides (wayOfPath), so the wording tells
// nothing of what is outside: a path whose way leaves the roots gets no such
// words, whether something is there or not.
async function rejectedPathMayBeMissingForRoots(
  inputPath: string,
): Promise<boolean> {
  if (typeof inputPath !== "string" || !inputPath) return false;
  const way = await wayOfPath(inputPath);
  return way.kind === "unknown" || (way.kind === "place" && !way.there);
}

// Whether a path refused by resolveAllowedPath is one whose name is not there,
// and the nearest folder above it that is there (its own may be gone too) is
// one that resolveAllowedPath allows. Everything else is false, so the answer
// tells nothing of a place outside the allowed roots: another folder, a link
// that leads outside or nowhere, a file in the place of a folder, a folder that
// may not be entered.
async function isMissingInAllowedFolder(inputPath: string): Promise<boolean> {
  const path = resolve(inputPath);
  let way = await wayOfPath(path);
  let name = path;
  // Up to the nearest folder that is there. Every folder is the walk's own
  // answer, a real place inside a root, so no look below follows a link.
  while (way.kind === "place" && !way.there) {
    const folder = dirname(name);
    way = await wayOfPath(folder);
    if (way.kind !== "place" || !way.there) {
      name = folder;
      continue;
    }
    const realFolder = await resolveAllowedPath(folder);
    if (!realFolder) return false;
    if (await isReservedStateRealPath(join(realFolder, relative(folder, path))))
      return false;
    // A link that leads to nothing has the name: that name is there.
    return lstat(join(realFolder, basename(name))).then(
      () => false,
      (err: { code?: string }) => err.code === "ENOENT",
    );
  }
  return false;
}

// The state folder as it is set and with its links resolved (the two can
// differ), for isReservedStatePath. Both the folder frozen at import and the
// one of the current environment are read, as the doctor's redaction does
// (tests set a state folder after this module is loaded). Remembered only
// once every folder could be resolved: before the folder exists there is
// nothing in it.
let stateFolderPathsCache: { key: string; paths: string[] } | null = null;
async function getStateFolderPaths(): Promise<string[]> {
  const set = [...new Set([DECKTERM_STATE_DIR, resolveStateDir()])];
  const key = set.join("\n");
  if (stateFolderPathsCache?.key === key) return stateFolderPathsCache.paths;
  const fs = await import("fs/promises");
  const paths = new Set<string>();
  let allResolved = true;
  for (const folder of set) {
    const lexical = resolve(folder);
    paths.add(lexical);
    try {
      paths.add(await fs.realpath(lexical));
    } catch {
      allResolved = false;
    }
  }
  const result = [...paths];
  if (allResolved) stateFolderPathsCache = { key, paths: result };
  return result;
}

/** Is this real path a part of the state folder that the file routes refuse
 *  (services/state-folder-guard.ts)? For the checks that do not go through
 *  resolveAllowedPath: a replace candidate and the entries of a file tree. */
async function isReservedStateRealPath(realPath: string): Promise<boolean> {
  return isReservedStatePath(
    realPath,
    await getStateFolderPaths(),
    await getAllowedRealRoots(),
  );
}

/** Does this folder hold the state folder (services/state-folder-guard.ts)?
 *  Renaming, moving or deleting it would take the live state folder along,
 *  and after a rename the folder would lie at a path that
 *  isReservedStateRealPath no longer knows. */
async function holdsStateFolderPath(path: string): Promise<boolean> {
  return holdsStateFolder(path, await getStateFolderPaths());
}

// The answer to a path that is outside the allowed roots or whose way leaves
// them: the same whatever is there.
function leavesRootsBody(path: string): Record<string, unknown> {
  return {
    error: "Forbidden path",
    reason: "no_matching_root",
    ...forbiddenRootDetail({ path, subject: "path" }),
  };
}

async function resolveAllowedPath(
  inputPath: string,
  opts: { allowMissing?: boolean } = {},
): Promise<string | null> {
  // A JSON body can carry anything where a path belongs (an object, an
  // array, a number): that is no path, and it must not reach resolve().
  if (typeof inputPath !== "string") return null;
  if (!inputPath || isReservedTrashPath(inputPath)) return null;
  const fs = await import("fs/promises");
  const candidatePath = resolve(inputPath);
  const way = await wayOfPath(candidatePath);
  if (way.kind !== "place") return null;
  const roots = await getAllowedRealRoots();
  // DeckTerm's own state folder is never served, also inside an allowed root
  // (services/state-folder-guard.ts).
  const stateFolders = await getStateFolderPaths();
  const allowedRealPath = async (place: string): Promise<string | null> => {
    // The place that the walk found is asked, not the path of the request, so
    // the file system follows no link here; another answer than that place
    // means that something changed meanwhile.
    const realPath = await fs.realpath(place).catch(() => null);
    return realPath === place &&
      !isReservedTrashPath(realPath) &&
      isWithinAllowedRoots(realPath, roots) &&
      !isReservedStatePath(realPath, stateFolders, roots)
      ? realPath
      : null;
  };
  if (way.there) return allowedRealPath(way.path);
  if (!opts.allowMissing) return null;
  const parentWay = await wayOfPath(dirname(candidatePath));
  if (parentWay.kind !== "place" || !parentWay.there) return null;
  const realParent = await allowedRealPath(parentWay.path);
  if (!realParent) return null;
  // The new entry: the last name of the path in the real folder. When a link
  // that leads to nothing (inside the roots) has that name, it is the link
  // that is meant, not the place it leads to.
  const newPath = join(realParent, basename(candidatePath));
  // The state folder itself.
  return isReservedStatePath(newPath, stateFolders, roots) ? null : newPath;
}

// Resolve a requested terminal cwd to a usable start directory.
//   - Path outside the allowed roots            → null  (caller denies: 403).
//   - Path within roots and existing            → its real path.
//   - Path within roots but missing (ENOENT)    → nearest EXISTING ancestor
//     that is still within roots (so a stale/deleted saved cwd — e.g. a
//     files.defaultCwd whose directory was later removed — falls back to a
//     valid root instead of hard-failing terminal creation).
//   - Path within roots that is no folder       → the folder that holds it,
//     found in the same way.
// Security is preserved: the first existing ancestor is realpath-resolved and
// checked against the roots, so a missing path whose nearest real ancestor is
// out of bounds (e.g. /tmp/gone → /tmp) still returns null; and a path whose
// way leaves the roots (wayOfPath) returns null, whatever is there. Unlike
// resolveAllowedPath this never returns a non-existent path — the result is
// always a directory the PTY can actually start in.
async function resolveTerminalStartDir(
  inputPath: string,
): Promise<string | null> {
  // As in resolveAllowedPath: a value that is not text is no path.
  if (typeof inputPath !== "string") return null;
  if (!inputPath || isReservedTrashPath(inputPath)) return null;
  const fs = await import("fs/promises");
  const roots = await getAllowedRealRoots();
  let candidate = resolve(inputPath);
  while (true) {
    const way = await wayOfPath(candidate);
    if (way.kind !== "place") return null;
    if (way.there) {
      // As in resolveAllowedPath: the walk's place is asked, not the request's.
      const realPath = await fs.realpath(way.path).catch(() => null);
      if (
        realPath !== way.path ||
        isReservedTrashPath(realPath) ||
        !isWithinAllowedRoots(realPath, roots)
      )
        return null;
      const found = await fs.stat(realPath).catch(() => null);
      if (!found) return null;
      if (found.isDirectory()) return realPath;
    }
    const parent = dirname(candidate);
    if (parent === candidate) return null; // reached filesystem root
    candidate = parent;
  }
}

// ── Scoped content search (POST /api/files/search) bounds + impl ─────────────
const SEARCH_MAX_QUERY_LEN = 1024; // reject queries longer than this (400)
const SEARCH_DEFAULT_MAX_RESULTS = 500; // default cap on returned matches
const SEARCH_MAX_RESULTS = 500; // hard ceiling; client maxResults clamped to this
const SEARCH_MAX_PER_FILE = 50; // stop collecting from a single file past this
const SEARCH_MAX_LINE_LEN = 500; // truncate each returned match line to this many chars
const SEARCH_TIMEOUT_MS = 5000; // hard-kill grep after this
const SEARCH_MAX_STDOUT_BYTES = 2 * 1024 * 1024; // stop reading stdout past 2 MB

// Secret-shaped basenames excluded from search by DEFAULT. These grep
// --exclude globs are a FIRST-PASS PERF filter only — grep --exclude is
// case-SENSITIVE, so the authoritative policy is the server-side
// isSecretSearchMatch() check below (which lower-cases and broadens). There is
// no client flag to disable this; a privileged bypass (if ever introduced)
// would stay a server-side boolean that is OFF with no client input.
// Exported for the test that keeps every glob in a shape that
// secretGlobMatchesAFolderOf() understands.
export const SEARCH_SECRET_EXCLUDES = [
  ".env",
  ".env.*",
  "*.pem",
  "*.key",
  "*.p12",
  "*.pfx",
  "*.pkcs12",
  "*.keystore",
  "*.jks",
  "id_rsa*",
  "id_dsa*",
  "id_ecdsa*",
  "id_ed25519*",
  "*.ppk",
  ".netrc",
  ".git-credentials",
  ".npmrc",
  ".pypirc",
  ".htpasswd",
  "*token*",
  "*secret*",
  "*credential*",
  "*password*",
  "*.kdbx",
];

// The answer says how many matching files the secret-name policy left out (a
// count only, never a name or path). The files the globs above hide are found
// by a second, names-only grep (-l, --include=<the same globs>), so their
// matching lines never leave grep; the variants the globs miss are counted
// where the server-side check drops them from the main pass.
const SECRET_NAME_LEFT_OUT_REASON = "secret_name";
const SEARCH_COUNT_MAX_STDOUT_BYTES = 256 * 1024; // names-only pass output cap
const SEARCH_COUNT_MAX_VERIFIED = 2000; // candidates verified per search, at most

// Directories never recursed into (noise + perf).
const SEARCH_EXCLUDE_DIRS = [
  ".deckterm-trash",
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  "out",
  "target",
  "coverage",
  ".cache",
];

// ── Authoritative server-side secret policy (case-insensitive) ───────────────
// The grep --exclude globs above are a perf first-pass; THIS is the policy of
// record. Every grep match is re-checked here (lower-cased) before being
// surfaced. Predicates over a normalized (lower-cased) basename.
const SECRET_BASENAME_PREDICATES: Array<(name: string) => boolean> = [
  (n) => n === ".env" || n.startsWith(".env"), // .env and .env.*  (.env*)
  (n) => n.endsWith(".pem"),
  (n) => n.endsWith(".key"),
  (n) => n.endsWith(".p12"),
  (n) => n.endsWith(".pfx"),
  (n) => n.endsWith(".pkcs12"),
  (n) => n.endsWith(".keystore"),
  (n) => n.endsWith(".jks"),
  (n) => n.endsWith(".gpg"), // gpg-encrypted file (the .gpg DIR is covered too)
  (n) => n.endsWith(".asc"), // PGP armored key/signature
  (n) => n.endsWith(".p8"), // PKCS#8 / Apple auth key
  (n) => n === ".pgpass",
  (n) => n === ".boto",
  (n) => n.startsWith("id_rsa"),
  (n) => n.startsWith("id_dsa"),
  (n) => n.startsWith("id_ecdsa"),
  (n) => n.startsWith("id_ed25519"),
  (n) => n.endsWith(".ppk"),
  (n) => n === ".netrc",
  (n) => n === ".git-credentials",
  (n) => n === ".npmrc",
  (n) => n === ".pypirc",
  (n) => n === ".htpasswd",
  (n) => n.includes("token"),
  (n) => n.includes("secret"),
  (n) => n.includes("credential"),
  (n) => n.includes("password"),
  (n) => n.endsWith(".kdbx"),
];

// Secret directory segments (lower-cased path-segment test). ".config/gcloud"
// is a two-segment marker handled separately.
const SECRET_DIR_SEGMENTS = new Set([
  ".ssh",
  ".aws",
  ".gnupg",
  ".gpg",
  ".kube", // kube configs carry bearer tokens
  ".docker", // config.json carries registry creds
  "secrets",
  ".secrets",
]);

// Returns true if the given absolute path is secret-shaped and must be dropped
// from search results, regardless of grep's case-sensitive --exclude pass.
function isSecretSearchMatch(absPath: string): boolean {
  const lower = absPath.toLowerCase();
  const base = basename(lower);
  for (const pred of SECRET_BASENAME_PREDICATES) {
    if (pred(base)) return true;
  }
  const segments = lower.split("/").filter(Boolean);
  for (let i = 0; i < segments.length; i++) {
    if (SECRET_DIR_SEGMENTS.has(segments[i])) return true;
    if (segments[i] === ".config" && segments[i + 1] === "gcloud") return true;
  }
  return false;
}

// ── grep binary resolved ONCE from a trusted absolute location ───────────────
// Bun.spawn resolves a bare "grep" via PATH while cwd is the user's search
// root; a writable/relative PATH entry could run a planted grep. Resolve from a
// fixed absolute path at module load and pass a sanitized PATH to the spawn.
const SEARCH_SAFE_PATH = "/usr/bin:/bin";
const GREP_BINARY: string = (() => {
  for (const candidate of ["/usr/bin/grep", "/bin/grep"]) {
    if (existsSync(candidate)) return candidate;
  }
  console.warn(
    "[search] neither /usr/bin/grep nor /bin/grep found; falling back to PATH-resolved 'grep'",
  );
  return "grep";
})();

interface ScopedSearchMatch {
  path: string;
  line: number;
  text: string;
}

// Per-actor in-flight grep processes (the main pass and the names-only count
// pass of one search). A new search for the same actor aborts both of the
// prior one (server side of the client's request-id staleness model — keeps
// per-actor searches at 1).
const inFlightSearches = new Map<string, ReturnType<typeof Bun.spawn>[]>();

function parseGrepLine(line: string): ScopedSearchMatch | null {
  // With grep -Z/--null the filename is NUL-delimited: `path\0lineno:text`.
  // Parsing the path on \0 (rather than ':') makes paths containing colons or
  // newlines safe — a filename can no longer forge result framing, and a
  // colon-bearing path parses correctly. (record framing is on \0; we split
  // records on \0 before reaching here only for the filename portion.)
  const nul = line.indexOf("\0");
  if (nul < 0) return null;
  const path = line.slice(0, nul);
  if (!path) return null;
  const rest = line.slice(nul + 1);
  const colon = rest.indexOf(":");
  if (colon < 0) return null;
  const lineNoRaw = rest.slice(0, colon);
  if (!/^\d+$/.test(lineNoRaw)) return null;
  const lineNo = parseInt(lineNoRaw, 10);
  if (!Number.isFinite(lineNo) || lineNo <= 0) return null;
  let text = rest.slice(colon + 1);
  if (text.length > SEARCH_MAX_LINE_LEN) {
    text = text.slice(0, SEARCH_MAX_LINE_LEN);
  }
  return { path, line: lineNo, text };
}

// The end of the first complete grep -Z record in `buffer` (the index of the
// line break after its text), or -1 when none is complete yet. A record is
// `path\0lineno:text\n`: the file name is taken up to its NUL byte first, so
// a line break inside a file name does not end the record (the text of a
// matching line holds no line break, and with -I no NUL byte).
export function grepRecordEnd(buffer: string): number {
  const nul = buffer.indexOf("\0");
  if (nul < 0) return -1;
  return buffer.indexOf("\n", nul + 1);
}

// The argv of the check of a search pattern alone: the same grep program and
// the same pattern options as the search (-F or -E, then -e and the pattern),
// and no file or folder argument (and no -r, which without one would search
// the working folder). It reads empty input, so its error output can name no
// file.
export function grepPatternCheckArgv(query: string, regex: boolean): string[] {
  return [GREP_BINARY, regex ? "-E" : "-F", "-e", query];
}

// grep's reason for refusing `query`, or null when grep accepts it. The
// search asks this only when its own grep ended with exit code 2 and printed
// nothing, without reading that grep's error output (it names files, which
// can hold line breaks, and the searched folder). Exit code 2 from the check
// is a refused pattern, and only the check's own error output gives the
// reason: its first line without grep's name, cut to 160 characters. Any
// other outcome (also a check that cannot start or is stopped at its time
// limit) is a valid pattern, and the search answers what it found.
export async function grepPatternRefusal(
  query: string,
  regex: boolean,
): Promise<string | null> {
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(grepPatternCheckArgv(query, regex), {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
      env: {
        ...sanitizeTerminalEnv(process.env),
        PATH: SEARCH_SAFE_PATH,
        LC_ALL: "C",
      },
    });
  } catch {
    return null;
  }
  const timer = setTimeout(() => {
    try {
      proc.kill();
    } catch {
      // best-effort
    }
  }, 5000);
  try {
    const stderr = await readBoundedStderr(proc);
    await proc.exited.catch(() => undefined);
    if (proc.signalCode !== null || proc.exitCode !== 2) return null;
    let line =
      stderr
        .split("\n")
        .map((l) => l.trim())
        .find((l) => l !== "") ?? "";
    // grep names itself as it was started: the absolute program path here.
    for (const prefix of [`${GREP_BINARY}: `, "grep: "]) {
      if (line.startsWith(prefix)) {
        line = line.slice(prefix.length).trim();
        break;
      }
    }
    if (!line) return "grep gave no reason";
    return line.length > 160 ? `${line.slice(0, 160)}…` : line;
  } finally {
    clearTimeout(timer);
  }
}

// The answer to a search or replace preview whose pattern grep refused.
function invalidSearchPatternBody(reason: string, regex: boolean) {
  return {
    error: `The search pattern is not valid: ${reason}. ${
      regex
        ? "Fix the pattern, or turn off .* to search for the text as typed."
        : "Change the search text and try again."
    }`,
    reason: "invalid_pattern",
  };
}

// Shared per-line accumulation: NUL-line parse + secret pre-filter + per-file
// cap + global maxResults cap. Factored out so the BROKERED search consumer
// (D4 — search v2) runs through the exact same acceptance logic as the legacy
// streaming grep below (Codex F1: "broker output goes through the same
// consumer"), differing only in how the child process is spawned and how a
// raw line's path is normalized before being handed here.
function createSearchAccumulator(maxResults: number) {
  const matches: ScopedSearchMatch[] = [];
  const perFile = new Map<string, number>();
  // Distinct paths hidden by the secret-name policy (counted, never returned).
  const secretPaths = new Set<string>();
  // truncated: some matching line is not in the answer (any cap, the per-file
  // one included). cutShort: the search as a whole stopped early (the result
  // cap or a caller's markTruncated); the per-file cap is a fact about that
  // one file and does not set it.
  let truncated = false;
  let cutShort = false;
  return {
    matches,
    secretPaths,
    get truncated() {
      return truncated;
    },
    get cutShort() {
      return cutShort;
    },
    markTruncated() {
      truncated = true;
      cutShort = true;
    },
    atCap(): boolean {
      return matches.length >= maxResults;
    },
    consumeLine(line: string) {
      if (matches.length >= maxResults) {
        truncated = true;
        cutShort = true;
        return;
      }
      const parsed = parseGrepLine(line);
      if (!parsed) return;
      // Authoritative secret policy (case-insensitive) — grep --exclude is
      // only a perf first-pass; this drops (and counts) case/name variants it
      // misses.
      if (isSecretSearchMatch(parsed.path)) {
        secretPaths.add(parsed.path);
        return;
      }
      const seen = perFile.get(parsed.path) || 0;
      if (seen >= SEARCH_MAX_PER_FILE) {
        truncated = true;
        return;
      }
      perFile.set(parsed.path, seen + 1);
      matches.push(parsed);
    },
  };
}

// What grep is given to read when the search root holds DeckTerm's own state
// folder. Every match in that folder is thrown away afterwards
// (resolveAllowedPath), but until then it counts against the result, output
// and time limits, and the terminal logs in it match common words, so they
// could use up a limit before grep reached a file of the person. grep's
// --exclude-dir cannot leave out this one folder: below the root it compares
// only the last name of a path, so it would skip every folder of that name.
//
// The bound of the operand list; maxEntries holds for the entries read and
// for the operands they give. Linux gives arguments and environment
// together 2 MB with the usual 8 MB stack limit; a quarter of that leaves
// room for the environment and for the pointer each argument costs. 4000
// entries is far more than a home folder holds at its top and is listed in a
// fraction of a second.
const SEARCH_OPERAND_LIMITS = { maxEntries: 4000, maxBytes: 512 * 1024 };

// The search root as grep's one operand. grep compares the names of
// --exclude-dir also with the last name of an operand and would skip a root
// named "build" as a whole, but those names are meant for folders below the
// place a person searches in. A slash at the end keeps the root from matching;
// what grep does below it and the paths it prints stay the same.
function searchRootOperand(root: string): string {
  return SEARCH_EXCLUDE_DIRS.includes(basename(root)) ? `${root}/` : root;
}

// Would one of the secret-name globs hide every plain file of this folder
// when grep is given the file by name? For an operand grep compares a name
// glob with the whole path and with what follows each slash, and "*" also
// matches a slash, so a glob that ends in "*" matches as soon as one folder
// of the path matches it. The shapes handled are "name", "*name", "name*" and
// "*name*": a star at the start, at the end or at both, and no other
// wildcard. A glob with a star in the middle ("foo*bar"), a "?" or a bracket
// would be judged wrongly, so it needs a change here before it is added.
function secretGlobMatchesAFolderOf(folder: string): boolean {
  const names = folder.split("/").filter(Boolean);
  return SEARCH_SECRET_EXCLUDES.some((glob) => {
    if (!glob.endsWith("*")) return false;
    const text = glob.replaceAll("*", "");
    return names.some((name) =>
      glob.startsWith("*") ? name.includes(text) : name.startsWith(text),
    );
  });
}

// The parts of the state folder that isReservedStatePath does not refuse: the
// task worktrees, and the allowed roots that lie in it. A search from above
// returns their matches, so they stay operands. A part inside another one is
// left out (its files would be read twice), as is one grep would not reach by
// itself: a link, or a folder below an excluded one.
async function openPartsOfStateFolder(
  state: string,
  allowedRoots: readonly string[],
): Promise<string[]> {
  const parts = [
    join(state, STATE_FOLDER_OPEN_SUBFOLDER),
    ...allowedRoots.filter((root) => holdsStateFolder(state, [root])),
  ];
  const open: string[] = [];
  for (const part of new Set(parts)) {
    if (parts.some((other) => holdsStateFolder(other, [part]))) continue;
    const names = relative(state, part).split("/");
    if (names.some((name) => SEARCH_EXCLUDE_DIRS.includes(name))) continue;
    const st = await lstat(part).catch(() => null);
    if (st?.isDirectory()) open.push(part);
  }
  return open;
}

// The operands of a search from `root` (links resolved): the root alone
// (searchRootOperand), as long as grep would not read a state folder below
// it. Otherwise the folders from the root down to the state folder are
// listed, and every entry becomes an operand but the one that leads on to the
// state folder; the list is empty when there is no other. grep treats an operand differently from a file it
// meets below one, so an entry it would have passed over is left out here:
// - a symbolic link (an operand is followed),
// - a pipe, socket or device (an operand is read, and a pipe has no end),
// - an excluded folder (an operand is opened before its name is compared, and
//   one that cannot be read would end grep with exit code 2).
// Files with secret-looking names stay in the list: the globs of the main
// pass hide them and the count pass looks for them.
//
// Falls back to the root alone, so that grep reads the state folder and the
// limits apply to its matches too, when the list is over its bound, when a
// folder on the way cannot be listed, and when a name glob would hide the
// plain files of a folder on the way (secretGlobMatchesAFolderOf).
//
// One gap stays: an entry that is a plain file when it is looked at here and
// a link by the time grep reads it is followed by grep; the check of every
// match afterwards (resolveAllowedPath, and the secret-name rule on the
// resolved path) still decides what the answer may hold.
//
// `stateFolders` and `allowedRoots` have their links resolved. Exported for
// tests.
export async function searchOperands(
  root: string,
  stateFolders: readonly string[],
  allowedRoots: readonly string[],
  limits: { maxEntries: number; maxBytes: number } = SEARCH_OPERAND_LIMITS,
): Promise<string[]> {
  const held = stateFolders.filter((state) => {
    if (!holdsStateFolder(root, [state])) return false;
    // An administrator who names the folder as a root asked for its files.
    if (allowedRoots.includes(state)) return false;
    // Below an excluded folder grep never gets to the state folder.
    const names = relative(root, state).split("/");
    return !names.some((name) => SEARCH_EXCLUDE_DIRS.includes(name));
  });
  const rootAlone = [searchRootOperand(root)];
  if (held.length === 0) return rootAlone;

  const operands: string[] = [];
  let entries = 0;
  let bytes = 0;
  const folders = [root]; // grows by the next folder on the way
  try {
    for (const folder of folders) {
      const filesHidden = secretGlobMatchesAFolderOf(folder);
      for await (const entry of await opendir(folder)) {
        entries += 1;
        if (entries > limits.maxEntries) return rootAlone;
        const path = join(folder, entry.name);
        let st;
        try {
          st = await lstat(path);
        } catch (err) {
          // Gone since the listing, or a name that is not UTF-8 text (its
          // matches have no usable path in the answer either).
          if ((err as { code?: string }).code === "ENOENT") continue;
          throw err;
        }
        let add: string[] = [];
        if (st.isFile()) {
          if (filesHidden) return rootAlone;
          add = [path];
        } else if (
          st.isDirectory() &&
          !SEARCH_EXCLUDE_DIRS.includes(entry.name)
        ) {
          if (held.includes(path)) {
            add = await openPartsOfStateFolder(path, allowedRoots);
          } else if (holdsStateFolder(path, held)) {
            folders.push(path);
          } else {
            add = [path];
          }
        }
        for (const operand of add) {
          operands.push(operand);
          bytes += Buffer.byteLength(operand) + 1;
        }
        // Counted again: the state folder is one entry and can give more than
        // one operand.
        if (operands.length > limits.maxEntries || bytes > limits.maxBytes) {
          return rootAlone;
        }
      }
    }
  } catch {
    return rootAlone;
  }
  return operands;
}

// searchOperands() with the state folder and the allowed roots of this server.
async function currentSearchOperands(root: string): Promise<string[]> {
  const stateFolders = new Set<string>();
  for (const folder of await getStateFolderPaths()) {
    try {
      stateFolders.add(await realpath(folder));
    } catch {
      // Not there: nothing in it to leave out.
    }
  }
  return searchOperands(root, [...stateFolders], await getAllowedRealRoots());
}

async function runScopedSearch(opts: {
  ownerId: string;
  root: string;
  query: string;
  regex: boolean;
  maxResults: number;
}): Promise<{
  matches: ScopedSearchMatch[];
  truncated: boolean;
  // A newer search of the same person stopped this one (its answer is cut short).
  superseded: boolean;
  // How many matching files the secret-name policy left out, and whether
  // that count is complete (false when either pass was stopped or cut short,
  // or did not end by itself with exit code 0 or 1).
  secretFilesLeftOut: number;
  secretCountComplete: boolean;
  // The search as a whole stopped early (time limit, result cap, output cap,
  // a newer search); unlike truncated, the per-file line cap does not set it.
  cutShort: boolean;
  // grep refused the pattern: its reason, one line, no path. null otherwise.
  invalidPattern: string | null;
}> {
  const { ownerId, root, query, regex, maxResults } = opts;

  // Abort any prior in-flight search for this actor (per-actor concurrency = 1).
  const prior = inFlightSearches.get(ownerId);
  if (prior) {
    for (const p of prior) {
      try {
        p.kill();
      } catch {
        // best-effort
      }
    }
    // The stopped search must read itself as stopped even if this one fails
    // before it registers (it compares the map entry with its own).
    inFlightSearches.delete(ownerId);
  }
  // Registered before the folders are listed, so that a newer search that
  // arrives meanwhile stops this one and not the other way round.
  const procs: ReturnType<typeof Bun.spawn>[] = [];
  inFlightSearches.set(ownerId, procs);
  const unregister = () => {
    if (inFlightSearches.get(ownerId) === procs) {
      inFlightSearches.delete(ownerId);
    }
  };

  let operands: string[];
  try {
    operands = await currentSearchOperands(root);
  } catch {
    operands = [searchRootOperand(root)];
  }
  const stoppedBeforeStart = inFlightSearches.get(ownerId) !== procs;
  if (stoppedBeforeStart || operands.length === 0) {
    // A newer search came meanwhile, or there is nothing to read: grep
    // without an operand would read its working folder, which is the root. A
    // pattern grep refuses is still told.
    unregister();
    return {
      matches: [],
      truncated: stoppedBeforeStart,
      superseded: stoppedBeforeStart,
      secretFilesLeftOut: 0,
      secretCountComplete: !stoppedBeforeStart,
      cutShort: stoppedBeforeStart,
      invalidPattern: stoppedBeforeStart
        ? null
        : await grepPatternRefusal(query, regex),
    };
  }
  // With one plain file as its only operand grep prints no file name, which
  // the parser needs; -H always prints it. (-l prints names anyway.)
  const nameArgs = operands.length === 1 && operands[0] === root ? [] : ["-H"];

  const excludeArgs: string[] = [];
  for (const glob of SEARCH_SECRET_EXCLUDES)
    excludeArgs.push(`--exclude=${glob}`);
  const excludeDirArgs: string[] = [];
  for (const dir of SEARCH_EXCLUDE_DIRS)
    excludeDirArgs.push(`--exclude-dir=${dir}`);

  // -r (lowercase) → recurse but do NOT follow symlinks found during recursion.
  // -I skip binary files, -n line numbers, -Z/--null NUL-delimit the filename
  // (newline-in-filename framing safety), -F literal / -E regex, -e <query> so
  // a leading-dash query can't be argv-flag-smuggled. GREP_BINARY is an
  // absolute path resolved at module load so a planted ./grep can't be run.
  const args = [
    GREP_BINARY,
    "-rnIZ",
    ...nameArgs,
    regex ? "-E" : "-F",
    ...excludeArgs,
    ...excludeDirArgs,
    "-e",
    query,
    ...operands,
  ];
  // Names-only count pass: the same match-deciding options (recursion without
  // following symlinks, binary skip, -F/-E, the excluded directories, the
  // query), limited to the files the name globs hide from the main pass. -l
  // prints only the names (NUL-separated by -Z) and stops reading a file at
  // its first match, so no matching line of such a file leaves grep.
  const countArgs = [
    GREP_BINARY,
    "-rlIZ",
    regex ? "-E" : "-F",
    ...SEARCH_SECRET_EXCLUDES.map((glob) => `--include=${glob}`),
    ...excludeDirArgs,
    "-e",
    query,
    ...operands,
  ];

  const spawnOptions = {
    cwd: root,
    stdout: "pipe" as const,
    stderr: "ignore" as const,
    // Sanitized PATH (not the possibly-poisoned process.env.PATH); the binary
    // itself is absolute, this just hardens any grep-internal subprocess.
    env: {
      ...sanitizeTerminalEnv(process.env),
      PATH: SEARCH_SAFE_PATH,
      LC_ALL: "C",
    },
  };
  // The main pass's error output is read to its end so grep never blocks on
  // a full pipe, and is not parsed: it names files (also with line breaks)
  // and the searched folder. A refused pattern is told by grepPatternRefusal()
  // instead. The count pass keeps ignoring its own.
  let proc;
  try {
    proc = Bun.spawn(args, { ...spawnOptions, stderr: "pipe" as const });
  } catch (err) {
    unregister();
    throw err;
  }
  const mainStderr = readBoundedStderr(proc);
  procs.push(proc);

  let truncated = false;
  let mainDone = false;
  let countTimedOut = false;
  let countProc: ReturnType<typeof Bun.spawn> | null = null;
  const timeout = setTimeout(() => {
    if (!mainDone) {
      truncated = true;
      try {
        proc.kill();
      } catch {
        // best-effort
      }
    }
    if (countProc && countProc.exitCode === null) {
      countTimedOut = true;
      try {
        countProc.kill();
      } catch {
        // best-effort
      }
    }
  }, SEARCH_TIMEOUT_MS);
  // The main grep is registered and timed before the count pass is tried: if
  // the second spawn fails (too few free file descriptors, say), the search
  // goes on without a count pass and says the count is not complete.
  try {
    countProc = Bun.spawn(countArgs, spawnOptions);
    procs.push(countProc);
  } catch {
    countProc = null;
  }
  const countPass = countProc
    ? readSecretNameCountPass(countProc)
    : Promise.resolve({ paths: new Set<string>(), complete: false });

  try {
    const acc = createSearchAccumulator(maxResults);
    let buffer = "";
    let bytesRead = 0;
    let superseded = false;

    try {
      const decoder = new TextDecoder();
      for await (const chunk of proc.stdout as ReadableStream<Uint8Array>) {
        bytesRead += chunk.byteLength;
        buffer += decoder.decode(chunk, { stream: true });
        let nl: number;
        while ((nl = grepRecordEnd(buffer)) >= 0) {
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          if (line) acc.consumeLine(line);
          if (acc.atCap()) break;
        }
        if (acc.atCap()) {
          truncated = true;
          try {
            proc.kill();
          } catch {
            // best-effort
          }
          break;
        }
        if (bytesRead > SEARCH_MAX_STDOUT_BYTES) {
          truncated = true;
          try {
            proc.kill();
          } catch {
            // best-effort
          }
          break;
        }
      }
      // Trailing line (no terminating newline) within bounds.
      if (buffer && !acc.atCap()) acc.consumeLine(buffer);
    } catch {
      // Stream torn down by kill() (timeout / abort / cap) — keep what we have.
    }
    mainDone = true;
    // The main pass stopped before grep's end (time limit, result cap, output
    // cap): the variants it would still have met are not counted, and the count
    // pass is stopped at once so the answer does not wait for it to walk the
    // whole folder; what it counted so far stays, marked not complete.
    const mainStoppedEarly = truncated || acc.atCap();
    if (mainStoppedEarly && countProc && countProc.exitCode === null) {
      try {
        countProc.kill();
      } catch {
        // best-effort
      }
    }
    const counted = await countPass;
    await proc.exited.catch(() => undefined);
    // The variants only the main pass counts are complete only when the main
    // grep also ended by itself with exit code 0 or 1: exit code 2 (a file or
    // folder it could not read) may have hidden one. This changes only the
    // count's flag; the matches it read are not cut short by it.
    const mainEndedCleanly =
      proc.signalCode === null && (proc.exitCode === 0 || proc.exitCode === 1);
    // A newer search of the same person removed this one from the map (and
    // killed its greps), so what was read is only part of the answer.
    superseded = inFlightSearches.get(ownerId) !== procs;

    await mainStderr;
    // A pattern grep refuses ends grep at once with exit code 2, before it
    // reads any file, so nothing was printed. Exit code 2 with nothing
    // printed can also be a folder with only unreadable files, so the
    // pattern is then checked alone (grepPatternRefusal); exit code 2 after
    // matches is an unreadable file or folder: the matches found elsewhere
    // stand.
    const invalidPattern =
      proc.signalCode === null &&
      proc.exitCode === 2 &&
      bytesRead === 0 &&
      !superseded
        ? await grepPatternRefusal(query, regex)
        : null;

    // ── Authoritative server-side post-filter (the SERVER is the authority on
    // every returned match, not grep's flags) ─────────────────────────────────
    // For each match path: (1) realpath it and require the canonical result to be
    // inside an allowed root (closes TOCTOU/symlink-swap where a path leaked
    // outside the roots — its realpath then falls outside and is dropped), and
    // (2) re-apply the secret policy. Drop silently. realpath is cached per
    // unique path so we pay it once per file, not per match line.
    const realpathCache = new Map<string, string | null>();
    const filtered: ScopedSearchMatch[] = [];
    for (const m of acc.matches) {
      if (isSecretSearchMatch(m.path)) {
        acc.secretPaths.add(m.path); // a count candidate, verified below
        continue;
      }
      let canonical = realpathCache.get(m.path);
      if (canonical === undefined) {
        canonical = await resolveAllowedPath(m.path);
        realpathCache.set(m.path, canonical);
      }
      if (!canonical) continue; // outside allowed roots → dropped
      // Re-check the secret policy against the canonical path too (a symlinked
      // name could disguise a secret target).
      if (isSecretSearchMatch(canonical)) {
        acc.secretPaths.add(m.path);
        continue;
      }
      filtered.push(m);
    }

    // Candidates from both sources (the variants the main pass dropped, the
    // names the count pass found), each verified once by the same two checks.
    const verified = await countSecretNamedFiles(
      acc.secretPaths,
      counted.paths,
      async (path) => {
        let canonical = realpathCache.get(path);
        if (canonical === undefined) {
          canonical = await resolveAllowedPath(path);
          realpathCache.set(path, canonical);
        }
        return canonical;
      },
    );

    return {
      matches: filtered,
      truncated: truncated || acc.truncated || superseded,
      cutShort: truncated || acc.cutShort || superseded,
      invalidPattern,
      superseded,
      secretFilesLeftOut: verified.count,
      secretCountComplete:
        !superseded &&
        !mainStoppedEarly &&
        mainEndedCleanly &&
        !countTimedOut &&
        counted.complete &&
        verified.complete,
    };
  } finally {
    // Nothing started here outlives the answer, also after a thrown error.
    clearTimeout(timeout);
    for (const p of procs) {
      if (p.exitCode === null) {
        try {
          p.kill();
        } catch {
          // best-effort
        }
      }
    }
    await Promise.all(procs.map((p) => p.exited.catch(() => undefined)));
    unregister();
  }
}

// Counts the files left out for their secret-like names. A candidate (from
// either source; one both report counts once) is counted only when its name
// or the path it resolves to looks like a secret and resolveAllowed places it
// inside an allowed root. At most `limit` candidates are verified; past that
// the loop stops and the count is not complete. Exported for tests, which
// pass a stand-in resolver.
export async function countSecretNamedFiles(
  fromMainPass: Iterable<string>,
  fromCountPass: Iterable<string>,
  resolveAllowed: (path: string) => Promise<string | null>,
  limit: number = SEARCH_COUNT_MAX_VERIFIED,
): Promise<{ count: number; complete: boolean }> {
  const candidates = new Set<string>([...fromMainPass, ...fromCountPass]);
  let count = 0;
  let checked = 0;
  for (const path of candidates) {
    if (checked >= limit) return { count, complete: false };
    checked++;
    const canonical = await resolveAllowed(path);
    if (!canonical) continue;
    if (isSecretSearchMatch(path) || isSecretSearchMatch(canonical)) count++;
  }
  return { count, complete: true };
}

// Reads a grep's error output to its end (so grep never blocks on a full
// pipe) and keeps the first 4 KB. Never rejects.
async function readBoundedStderr(
  proc: ReturnType<typeof Bun.spawn>,
): Promise<string> {
  let text = "";
  try {
    const decoder = new TextDecoder();
    for await (const chunk of proc.stderr as ReadableStream<Uint8Array>) {
      if (text.length < 4096) text += decoder.decode(chunk, { stream: true });
    }
  } catch {
    // torn down by kill() — what was read stays.
  }
  return text.slice(0, 4096);
}

// Reads the names-only count pass: NUL-separated file names. The server keeps
// at most SEARCH_COUNT_MAX_STDOUT_BYTES (256 KB) of names and verifies at most
// SEARCH_COUNT_MAX_VERIFIED of them; grep's own memory depends on the longest
// line it reads, as in the main pass, and the search timer bounds its run.
// complete is true only when grep ended by itself with exit code 0 or 1: past
// the output cap, killed (a newer search, the time limit) or exit code 2 (a
// file or folder it could not read) the caller says the count is not complete
// rather than give a too-small number.
async function readSecretNameCountPass(
  proc: ReturnType<typeof Bun.spawn>,
): Promise<{ paths: Set<string>; complete: boolean }> {
  const paths = new Set<string>();
  let capped = false;
  let buffer = "";
  let bytesRead = 0;
  try {
    const decoder = new TextDecoder();
    for await (const chunk of proc.stdout as ReadableStream<Uint8Array>) {
      bytesRead += chunk.byteLength;
      if (bytesRead > SEARCH_COUNT_MAX_STDOUT_BYTES) {
        capped = true;
        try {
          proc.kill();
        } catch {
          // best-effort
        }
        break;
      }
      buffer += decoder.decode(chunk, { stream: true });
      let nul: number;
      while ((nul = buffer.indexOf("\0")) >= 0) {
        const name = buffer.slice(0, nul);
        buffer = buffer.slice(nul + 1);
        if (name) paths.add(name);
      }
    }
  } catch {
    // torn down by kill() — what was read stays, the count is not complete.
  }
  await proc.exited.catch(() => undefined);
  const complete =
    !capped &&
    proc.signalCode === null &&
    (proc.exitCode === 0 || proc.exitCode === 1) &&
    !buffer;
  return { paths, complete };
}

// ── Brokered search (D4 — search v2) ─────────────────────────────────────────
// Path normalization (Codex F1, HIGH): the broker `search` profile runs grep
// against "." inside the fd-resolved root+reldir, so its NUL-delimited paths
// are RELATIVE ("./x/y.ts" or "."), while every consumer downstream (secret
// filter, post-filter, UI) expects the ABSOLUTE form the legacy path produces.
// This is a small pure exported function so it is unit-testable directly with
// fabricated broker output — the broker is not runnable in the unit-test env.
export function normalizeBrokeredSearchPath(
  rawPath: string,
  root: string,
  reldir: string,
): string {
  let rel = rawPath;
  if (rel === ".") rel = "";
  else if (rel.startsWith("./")) rel = rel.slice(2);
  return pathInRoot(pathInRoot(root, reldir), rel);
}

// Rewrites a raw NUL-delimited grep result line ("relpath\0lineno:text") so its
// path segment is absolutized via normalizeBrokeredSearchPath BEFORE the line
// ever reaches parseGrepLine/consumeLine — i.e. the brokered consumer feeds
// the SAME acceptance path (createSearchAccumulator) as the legacy grep
// stream, just pre-normalized. Malformed lines (no NUL) pass through
// unchanged; parseGrepLine rejects them the same way it would for legacy.
export function normalizeBrokeredSearchLine(
  rawLine: string,
  root: string,
  reldir: string,
): string {
  const nul = rawLine.indexOf("\0");
  if (nul < 0) return rawLine;
  const rawPath = rawLine.slice(0, nul);
  const rest = rawLine.slice(nul + 1);
  return `${normalizeBrokeredSearchPath(rawPath, root, reldir)}\0${rest}`;
}

// Authoritative post-filter for BROKERED results. Unlike the legacy post-filter
// (which calls node's fs.realpath as the trusted single service account), THIS
// process cannot fs.realpath a brokered actor's files — home dirs are 0700 to
// the mapped uid, so the containment guarantee here comes from the broker's
// own fd-beneath resolution (kernel-level, race-free) PLUS grep's own "."
// recursion (which can never emit a path containing ".." — it only descends).
// This is therefore a cheap LEXICAL defense-in-depth belt (no fs touch),
// mirroring the legacy post-filter's shape (secret re-check + containment)
// without re-verifying at the filesystem level.
function postFilterBrokeredMatches(
  matches: ScopedSearchMatch[],
  root: string,
  reldir: string,
): ScopedSearchMatch[] {
  const base = pathInRoot(root, reldir);
  const filtered: ScopedSearchMatch[] = [];
  for (const m of matches) {
    if (isSecretSearchMatch(m.path)) continue;
    if (!isAtOrBelow(m.path, base)) continue;
    filtered.push(m);
  }
  return filtered;
}

/** The first `limit` bytes of a stream as text; the rest is read and
 *  dropped, so the writer never blocks on a full pipe. Never throws. */
async function readBoundedText(
  stream: ReadableStream<Uint8Array>,
  limit: number,
): Promise<string> {
  const kept: Uint8Array[] = [];
  let size = 0;
  try {
    for await (const chunk of stream) {
      if (size < limit) {
        const part = chunk.subarray(0, limit - size);
        kept.push(part);
        size += part.byteLength;
      }
    }
  } catch {
    // torn down by kill(): keep what we have
  }
  return new TextDecoder().decode(Buffer.concat(kept));
}

/** How much of the brokered search's error output is kept: enough for the
 *  broker's own one-line refusal, which comes before grep starts. */
const SEARCH_BROKER_STDERR_BYTES = 4096;

/** Server-generated broker session id for the `search` profile (matches the
 *  broker's SESSION_RE, same shape as runGit's git session ids). */
function searchSessionId(): string {
  return (
    "srch" + Math.random().toString(36).slice(2).padEnd(10, "0").slice(0, 12)
  );
}

// Brokered counterpart to runScopedSearch: same bounds (timeout, stdout cap,
// per-file cap, global maxResults cap, secret policy), same NUL-delimited
// parse, same accumulator — the ONLY difference is the child process is the
// broker-wrapped grep (mapped-uid, fd-beneath cwd) and each raw line is path-
// normalized (F1) before being fed to the shared consumer.
async function runBrokeredScopedSearch(opts: {
  ctx: { uid: number; gid: number; osUsername: string };
  root: string;
  reldir: string;
  query: string;
  regex: boolean;
  maxResults: number;
}): Promise<{
  matches: ScopedSearchMatch[];
  truncated: boolean;
  // The search as a whole stopped early; the per-file line cap does not set it.
  cutShort: boolean;
}> {
  const { ctx, root, reldir, query, regex, maxResults } = opts;

  const argv = buildBrokerArgv(resolveBrokerPath(process.env), "exec", {
    session: searchSessionId(),
    username: ctx.osUsername,
    uid: ctx.uid,
    gid: ctx.gid,
    cwd: root,
    reldir,
    profile: "search",
    profileArgs: [regex ? "-E" : "-F", query],
  });

  acquireBrokerSlot(ctx.uid);
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(argv, {
      stdout: "pipe",
      // Read (bounded) only to tell the broker's refusal of the folder from
      // an ordinary end of grep (slice I14, fix round 1).
      stderr: "pipe",
      stdin: "ignore",
    });
  } catch (err) {
    // Spawn failure (missing broker binary, EPERM, …) never reaches the
    // release in the finally below — release here or the uid's slot leaks
    // permanently (Codex D4 review, finding 6).
    releaseBrokerSlot(ctx.uid);
    throw err;
  }

  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill();
    } catch {
      // best-effort
    }
  }, SEARCH_TIMEOUT_MS);

  const acc = createSearchAccumulator(maxResults);
  let buffer = "";
  let bytesRead = 0;
  const errorHead = readBoundedText(
    proc.stderr as ReadableStream<Uint8Array>,
    SEARCH_BROKER_STDERR_BYTES,
  );

  try {
    const decoder = new TextDecoder();
    for await (const chunk of proc.stdout as ReadableStream<Uint8Array>) {
      bytesRead += chunk.byteLength;
      buffer += decoder.decode(chunk, { stream: true });
      let nl: number;
      while ((nl = grepRecordEnd(buffer)) >= 0) {
        const rawLine = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (rawLine)
          acc.consumeLine(normalizeBrokeredSearchLine(rawLine, root, reldir));
        if (acc.atCap()) break;
      }
      if (acc.atCap()) {
        acc.markTruncated();
        try {
          proc.kill();
        } catch {
          // best-effort
        }
        break;
      }
      if (bytesRead > SEARCH_MAX_STDOUT_BYTES) {
        acc.markTruncated();
        try {
          proc.kill();
        } catch {
          // best-effort
        }
        break;
      }
    }
    if (buffer && !acc.atCap())
      acc.consumeLine(normalizeBrokeredSearchLine(buffer, root, reldir));
  } catch {
    // torn down by kill() — keep what we have.
  } finally {
    clearTimeout(timeout);
    await proc.exited.catch(() => undefined);
    releaseBrokerSlot(ctx.uid);
  }
  // The broker refused the granted folder before grep started: a link on its
  // path that another account could change. Not "no results".
  if (brokerRefusedUntrustedLink(proc.exitCode, await errorHead)) {
    throw new FsExecError("cwd_link_untrusted", BROKER_LINK_UNTRUSTED_MESSAGE);
  }

  const filtered = postFilterBrokeredMatches(acc.matches, root, reldir);
  return {
    matches: filtered,
    truncated: timedOut || acc.truncated,
    cutShort: timedOut || acc.cutShort,
  };
}

// ── Replace-in-files (POST /api/files/replace) — D4 ─────────────────────────
// v1 is LITERAL-ONLY (Codex F2, HIGH): a regex query stays search-only; this
// route 400s on `regex:true`. Two phases share one shape: preview (reuses the
// bounded search above to discover candidate files, computes per-file edits,
// returns a signed previewToken — NEVER writes) and apply (validates the
// token+nonce, re-stats every file, writes atomically via fx.write). Limits:
// REPLACE_MAX_FILE_BYTES (2 MB, same value as the editor's
// EDITOR_MAX_FILE_BYTES) per file, REPLACE_MAX_FILES (200) per apply. A
// separate module-level constant (rather than reusing EDITOR_MAX_FILE_BYTES,
// which is scoped inside createWebApp()) since these helpers run at module
// scope.
const REPLACE_MAX_FILE_BYTES = 2 * 1024 * 1024;
const REPLACE_MAX_FILES = 200;
const REPLACE_MAX_MATCHES_PER_FILE = SEARCH_MAX_PER_FILE; // 50, same cap as search
const REPLACE_TOKEN_TTL_MS = 60_000;

// Per-process random HMAC key (node:crypto, invariant §0): tokens do not need
// to survive a restart, so a fresh key each boot is fine — it just invalidates
// any in-flight tokens, which the 60s TTL already assumes is rare/cheap.
const REPLACE_TOKEN_KEY = randomBytes(32);

type ReplaceFileIdentity = {
  path: string; // absolute: legacy realpath, or brokered lexical root+reldir join
  size: number;
  mtimeMs: number;
  // dev/ino: real values for legacy; 0 sentinel for brokered (see
  // replaceFileDevIno below — the broker fs helper's stat op does not surface
  // them and extending it is out of scope for this slice).
  dev: number;
  ino: number;
  // SHA-256 of the content the preview read (audit item R6): apply moves the
  // file into the Trash and writes only if what was moved has this sum.
  sha256?: string;
};

export type ReplaceTokenPayload = {
  actorId: string;
  root: string;
  query: string;
  replacement: string;
  mode: "literal";
  // Execution-context binding (Codex D4 review, finding 7): a token minted
  // under one exec mode (legacy vs brokered-as-uid-N) must not be applicable
  // under another — identities were gathered with that mode's stat/canon
  // semantics (brokered uses the 0/0 dev/ino sentinel + lexical canon).
  exec: string; // "legacy" | "brokered:<uid>:<gid>:<osUsername>"
  files: ReplaceFileIdentity[]; // deduped + sorted by path
  nonce: string;
  exp: number;
};

// Normalized execution-context tag for the replace token tuple.
export function replaceExecTag(ctx: FsExecutorContext): string {
  if (ctx.kind === "legacy") return "legacy";
  return `brokered:${ctx.uid}:${ctx.gid}:${ctx.osUsername}`;
}

// Exported ONLY for test use (files-replace.test.ts forges an
// already-expired token by decoding a real preview's payload, tweaking `exp`,
// and re-signing with this same function/key — see the "expired token" test).
export function signReplaceToken(payload: ReplaceTokenPayload): string {
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString(
    "base64url",
  );
  const sig = createHmac("sha256", REPLACE_TOKEN_KEY)
    .update(payloadB64)
    .digest("hex");
  return `${payloadB64}.${sig}`;
}

function verifyReplaceToken(
  token: unknown,
): { ok: true; payload: ReplaceTokenPayload } | { ok: false } {
  if (typeof token !== "string" || !token) return { ok: false };
  const dot = token.indexOf(".");
  if (dot < 0) return { ok: false };
  const payloadB64 = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  if (!/^[a-f0-9]{64}$/.test(sig)) return { ok: false };
  const expected = createHmac("sha256", REPLACE_TOKEN_KEY)
    .update(payloadB64)
    .digest("hex");
  const a = Buffer.from(sig, "hex");
  const b = Buffer.from(expected, "hex");
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false };
  try {
    const payload = JSON.parse(
      Buffer.from(payloadB64, "base64url").toString("utf8"),
    ) as ReplaceTokenPayload;
    if (
      !payload ||
      typeof payload !== "object" ||
      typeof payload.nonce !== "string" ||
      typeof payload.exp !== "number" ||
      !Array.isArray(payload.files)
    ) {
      return { ok: false };
    }
    return { ok: true, payload };
  } catch {
    return { ok: false };
  }
}

// Single-use nonce store (module state — Codex F3 re-confirmation hardening).
// A nonce is consumed ONLY at the apply transaction boundary, and ONLY after
// the token has already passed signature + expiry + tuple-match validation —
// an INVALID or mismatched token never touches this map, so probing with junk
// tokens can never burn a legitimate nonce. Entries are kept until their own
// token's expiry (not deleted immediately) so a same-nonce replay is reliably
// rejected for the token's whole lifetime, then GC'd lazily.
const consumedReplaceNonces = new Map<string, number>();

function gcReplaceNonces(): void {
  const now = Date.now();
  for (const [nonce, exp] of consumedReplaceNonces) {
    if (exp < now) consumedReplaceNonces.delete(nonce);
  }
}

function isReplaceNonceConsumed(nonce: string): boolean {
  gcReplaceNonces();
  return consumedReplaceNonces.has(nonce);
}

function consumeReplaceNonce(nonce: string, exp: number): void {
  consumedReplaceNonces.set(nonce, exp);
}

// ── Pure literal-edit computation (unit-tested directly, no fs/network) ─────
// Splits on "\n" only — a CRLF line keeps its trailing "\r" as part of the
// line string, so it is never touched by the query/replacement and comes back
// byte-for-byte in `newContent` on rejoin. A line whose match count would push
// the file's running total over `maxMatches` is left COMPLETELY unmodified
// (never partially replaced) and the file is marked truncated — a truncated
// preview must never be applied (Codex F5).
export type LiteralEdit = { line: number; before: string; after: string };
export type LiteralEditResult = {
  edits: LiteralEdit[];
  matchCount: number;
  truncated: boolean;
  newContent: string;
};

// UTF-8 safety gate (Codex D4 review, finding 4): the edit engine works on
// JS strings, so a file must survive a bytes→utf8→bytes round trip UNCHANGED
// or the "unmodified" parts of the file would be silently rewritten (invalid
// sequences become U+FFFD). NUL-free is not enough — latin-1/CP-1252 files
// have no NUL bytes but are not valid UTF-8. Such files are excluded from
// preview and refused at apply, same posture as binary files.
export function utf8RoundTrips(buf: Buffer): boolean {
  return Buffer.from(buf.toString("utf8"), "utf8").equals(buf);
}

export function computeLiteralEdits(
  content: string,
  query: string,
  replacement: string,
  maxMatches: number = REPLACE_MAX_MATCHES_PER_FILE,
): LiteralEditResult {
  if (!query) {
    return { edits: [], matchCount: 0, truncated: false, newContent: content };
  }
  const rawLines = content.split("\n");
  const edits: LiteralEdit[] = [];
  const outLines: string[] = [];
  let matchCount = 0;
  let truncated = false;
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    if (!line.includes(query)) {
      outLines.push(line);
      continue;
    }
    let occurrences = 0;
    let idx = 0;
    while (true) {
      const found = line.indexOf(query, idx);
      if (found < 0) break;
      occurrences++;
      idx = found + query.length;
    }
    if (occurrences === 0 || matchCount + occurrences > maxMatches) {
      truncated = true;
      outLines.push(line);
      continue;
    }
    const after = line.split(query).join(replacement);
    matchCount += occurrences;
    edits.push({ line: i + 1, before: line, after });
    outLines.push(after);
  }
  return { edits, matchCount, truncated, newContent: outLines.join("\n") };
}

// Environment overlay for git calls whose stderr DeckTerm parses: pins the
// message catalogue to untranslated English (see the /api/git/status route).
export const GIT_PROBE_ENV: Readonly<Record<string, string>> = Object.freeze({
  LC_ALL: "C",
});

// The deepest directory both absolute paths live under ("/" at worst).
function commonAncestorDir(a: string, b: string): string {
  const as = a.split("/").filter(Boolean);
  const bs = b.split("/").filter(Boolean);
  const shared: string[] = [];
  for (let i = 0; i < Math.min(as.length, bs.length) && as[i] === bs[i]; i++)
    shared.push(as[i]);
  return `/${shared.join("/")}`;
}

const RENAME_EXISTS_MESSAGE =
  "A file or folder with that name already exists";

// One commit that the git routes pass as an argument: hex/HEAD/refname with an
// optional ~N/^N, never a leading dash (argv-flag smuggling) and never a range
// ("a..b"; no name of a branch or tag holds two dots). Passed argv-style, never
// through a shell.
export function isSafeGitRevision(value: string): boolean {
  return (
    value.length > 0 &&
    !value.startsWith("-") &&
    !value.includes("..") &&
    /^([a-f0-9]{4,40}|HEAD|[\w\-\/.]+)(~\d*|\^\d*)?$/i.test(value)
  );
}

// Parses `git status --porcelain -z -b`: NUL-separated records, the first
// one the `## branch...upstream [ahead N, behind M]` header. A rename or copy
// record (X or Y is R/C) is followed by a second record holding the original
// path. Names are raw bytes decoded as UTF-8, never C-quoted.
export function parseGitStatusPorcelainZ(output: string): {
  header: string;
  entries: Array<{ rawStatus: string; path: string; oldPath?: string }>;
} {
  const records = output.split("\0");
  let header = "";
  const entries: Array<{ rawStatus: string; path: string; oldPath?: string }> =
    [];
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    if (record.startsWith("## ")) {
      if (!header) header = record.slice(3);
      continue;
    }
    if (record.length < 4) continue;
    const rawStatus = record.slice(0, 2);
    const path = record.slice(3);
    const oldPath = /[RC]/.test(rawStatus) ? records[++i] : undefined;
    // A name that is not valid UTF-8 was decoded lossily (U+FFFD); two such
    // names can collapse into one string, so a stage or discard could hit
    // the wrong file. Leave those out rather than hand out a wrong path.
    if (path.includes("\uFFFD") || oldPath?.includes("\uFFFD")) continue;
    entries.push({ rawStatus, path, ...(oldPath ? { oldPath } : {}) });
  }
  return { header, entries };
}

const GIT_NAME_ESCAPES: Readonly<Record<string, number>> = Object.freeze({
  a: 0x07,
  b: 0x08,
  t: 0x09,
  n: 0x0a,
  v: 0x0b,
  f: 0x0c,
  r: 0x0d,
  '"': 0x22,
  "\\": 0x5c,
});

// Reads one file name as git prints it in a listing without -z. A name with a
// control character, a double quote, a backslash or (core.quotePath, on by
// default) a non-ASCII byte is printed in double quotes, with C escapes and
// three-digit octal bytes; any other name is printed as it is. Returns the
// real name, or null for a quoted name that cannot be read back exactly:
// bytes that are not valid UTF-8, a broken escape, quotes that do not close.
export function readGitPrintedName(field: string): string | null {
  if (!field.startsWith('"')) return field;
  if (field.length < 2 || !field.endsWith('"')) return null;
  const inner = field.slice(1, -1);
  // Every part of the quoted text is an escape or a run of plain characters.
  const part = /\\([abtnvfr"\\]|[0-3][0-7]{2})|[^"\\]+/y;
  const bytes: Uint8Array[] = [];
  while (part.lastIndex < inner.length) {
    const match = part.exec(inner);
    if (!match) return null;
    const escape = match[1];
    bytes.push(
      escape === undefined
        ? new TextEncoder().encode(match[0])
        : Uint8Array.of(GIT_NAME_ESCAPES[escape] ?? Number.parseInt(escape, 8)),
    );
  }
  try {
    // ignoreBOM keeps a byte order mark, which belongs to the name.
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      Buffer.concat(bytes),
    );
  } catch {
    return null;
  }
}

// Parses the --name-status lines of git diff-tree: "<STATUS>\t<path>", for a
// rename or copy "R100\t<old>\t<new>", of which the new name is taken. A tab
// inside a name is always escaped, so the tabs in a line only separate its
// fields. A name that cannot be told exactly is left out rather than returned
// as a wrong path, as parseGitStatusPorcelainZ does; U+FFFD in the line itself
// is such a name too (git printed its bytes unquoted and they were decoded
// lossily).
export function parseGitNameStatus(
  output: string,
): Array<{ status: string; path: string }> {
  const files: Array<{ status: string; path: string }> = [];
  for (const line of output.split("\n")) {
    const fields = line.split("\t");
    const status = fields[0].charAt(0);
    const field = status === "R" || status === "C" ? fields[2] : fields[1];
    if (!status || !field || field.includes("\uFFFD")) continue;
    const path = readGitPrintedName(field);
    if (path) files.push({ status, path });
  }
  return files;
}

// What a person reads of a failed read: git's own words, or one plain sentence
// where the object is not on the disk (a read does not fetch it).
function gitReadFailure(stderr: string, fallback: string): string {
  return gitObjectNotHere(stderr)
    ? GIT_OBJECT_NOT_HERE_MESSAGE
    : stderr.trim() || fallback;
}

export function classifyGitStatusFailure(exitCode: number, stderr: string) {
  const message = stderr.trim() || "git status failed";
  // The root helper refused the granted folder before git started: a link on
  // its path that another account could change (slice I14, fix round 1;
  // runGit rewrites that refusal to this reason and sentence).
  if (message.startsWith(`${BROKER_LINK_UNTRUSTED_REASON}:`)) {
    return {
      status: 403 as const,
      body: {
        error: "Git status failed",
        reason: BROKER_LINK_UNTRUSTED_REASON,
        message: BROKER_LINK_UNTRUSTED_MESSAGE,
      },
    };
  }
  // git's own message at the start of a line, not the words anywhere (a
  // folder name inside another message could hold them).
  if (gitNoWorkTreeMessage(stderr) === "not_a_repository") {
    return {
      status: 200 as const,
      body: {
        error: "Not a git repository",
        message,
        isRepository: false,
      },
    };
  }
  if (exitCode === 429 || message.startsWith("isolation_busy:")) {
    return {
      status: 429 as const,
      body: { error: "isolation_busy", message },
    };
  }
  return {
    status: 502 as const,
    body: {
      error: "Git status failed",
      message: gitReadFailure(stderr, "git status failed"),
    },
  };
}

// git's error output from its first line that is not a warning or a hint (the
// message itself can hold line breaks: a file name in it can).
function gitFatalMessage(stderr: string): string {
  return stderr.replace(/^(?:(?:warning: |hint: )[^\n]*\n|\r?\n)+/, "");
}

// Whether git says that a name it was asked for leads to nothing: a commit or,
// for `git show <commit>:<path> --`, the commit or the file (the same words).
// "ambiguous argument" alone is not that: git also says it of a revision that
// is the name of a file in the work tree. git uses the words also where it did
// not look further because the object is not on the disk: then nobody knows.
function gitRevisionUnknown(stderr: string): boolean {
  return (
    !gitObjectNotHere(stderr) &&
    /^fatal: (?:(?:invalid object name|bad revision) '|ambiguous argument '[\s\S]*': unknown revision )/.test(
      gitFatalMessage(stderr),
    )
  );
}

// The two failures of GET /api/git/show that are not git's own: see
// gitFoldersUnreadable and gitHistoryEndsBefore.
const GIT_SHOW_TOO_DEEP_MESSAGE =
  "This file lies in too many folders inside each other to tell whether it was there at that commit.";
const GIT_HISTORY_ENDS_MESSAGE =
  "The history of this copy ends here, so the older side is not on the server's disk.";

// The answer of GET /api/git/show when git failed for another reason than a
// file that is not there. A commit or a repository that is not there is 404
// as well: the page shows the side before the first commit as empty, and any
// other such side as a failure (gitShowSide in web/git-error.js).
export function classifyGitShowFailure(exitCode: number, stderr: string) {
  if (gitRevisionUnknown(stderr)) {
    return { status: 404 as const, body: { error: "Commit not found" } };
  }
  if (gitNoWorkTreeMessage(stderr) === "not_a_repository") {
    return { status: 404 as const, body: { error: "Not a git repository" } };
  }
  // Not a 404, which the page shows as an empty side of the diff.
  if (gitObjectNotHere(stderr)) {
    return {
      status: 409 as const,
      body: { error: "Git show failed", message: GIT_OBJECT_NOT_HERE_MESSAGE },
    };
  }
  const message = stderr.trim() || "git show failed";
  if (message.startsWith(`${BROKER_LINK_UNTRUSTED_REASON}:`)) {
    return {
      status: 403 as const,
      body: {
        error: "Git show failed",
        reason: BROKER_LINK_UNTRUSTED_REASON,
        message: BROKER_LINK_UNTRUSTED_MESSAGE,
      },
    };
  }
  if (exitCode === 429) {
    return {
      status: 429 as const,
      body: { error: "isolation_busy", message },
    };
  }
  return {
    status: 502 as const,
    body: { error: "Git show failed", message },
  };
}

// Canonicalize + containment-verify a single replace candidate. Legacy:
// resolveAllowedPath, as for every other path of a request (the service
// account can read its own root). Brokered: LEXICAL canonicalization only,
// same rationale as postFilterBrokeredMatches above — this process cannot
// fs.realpath a mapped user's files, so containment relies on the granted
// root string + the broker's own fd-beneath resolution at read/write time.
async function canonicalReplaceCandidate(
  ctx: FsExecutorContext,
  absPath: string,
  root: string,
): Promise<string | null> {
  if (isReservedTrashPath(absPath)) return null;
  if (ctx.kind === "legacy") {
    // Also refuses the Trash, the state folder and a way that leaves the roots.
    const real = await resolveAllowedPath(absPath);
    return real && isAtOrBelow(real, root) ? real : null;
  }
  const canon = canonicalizeLexical(absPath);
  return canon && isAtOrBelow(canon, root) ? canon : null;
}

// BROKERED IDENTITY NOTE: scripts/broker/deckterm-fs-helper's `stat` op
// (op_stat) reports only kind/size/mtimeMs/mode — it does not surface
// dev/ino, and extending it is out of scope for this slice (no scripts/broker
// changes; D4 brief). Brokered conflict/race detection instead relies on
// size+mtimeMs (fx.statPath, available identically for both modes) PLUS the
// broker's own inode-pinned atomic commit (nlink==1 + RENAME_EXCHANGE verify,
// fs-executor.ts) at write time — a race-free guarantee a node-side dev/ino
// comparison could not improve on anyway. dev/ino are a 0/0 sentinel (never a
// real value) for every brokered file identity.
async function replaceFileDevIno(
  ctx: FsExecutorContext,
  absPath: string,
): Promise<{ dev: number; ino: number }> {
  if (ctx.kind !== "legacy") return { dev: 0, ino: 0 };
  try {
    const st = await lstat(absPath);
    return { dev: st.dev, ino: st.ino };
  } catch {
    return { dev: 0, ino: 0 };
  }
}

type ReplacePreviewFile = {
  path: string;
  relPath: string;
  matchCount: number;
  previewIncomplete: boolean;
  eligible: boolean;
  edits: LiteralEdit[];
};

async function buildReplacePreview(
  ctx: FsExecutorContext,
  actorId: string,
  root: string,
  reldir: string,
  query: string,
  replacement: string,
  explicitPaths: string[] | null,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const resolvedDir = pathInRoot(root, reldir);

  let candidateAbsPaths: string[];
  let searchTruncated = false;
  let searchSuperseded = false;
  // Matching files the secret-name policy left out. For a preview built from
  // explicit paths it is the selected paths with secret-like names, which were
  // not looked into. null when it cannot be counted: the isolation helper's
  // grep skips most such files unseen.
  let secretFilesLeftOut: number | null = 0;
  let secretCountComplete = true;

  if (explicitPaths && explicitPaths.length > 0) {
    candidateAbsPaths = explicitPaths.map((p) =>
      p.startsWith("/") ? p : pathInRoot(resolvedDir, p),
    );
  } else if (ctx.kind === "legacy") {
    const result = await runScopedSearch({
      ownerId: actorId,
      root: resolvedDir,
      query,
      regex: false,
      maxResults: SEARCH_MAX_RESULTS,
    });
    if (result.invalidPattern !== null) {
      return {
        status: 400,
        body: invalidSearchPatternBody(result.invalidPattern, false),
      };
    }
    // Only a search cut short as a whole makes every file ineligible; a file
    // past the per-file line cap is held back by its own previewIncomplete.
    searchTruncated = result.cutShort;
    searchSuperseded = result.superseded;
    secretFilesLeftOut = result.secretFilesLeftOut;
    secretCountComplete = result.secretCountComplete;
    candidateAbsPaths = [...new Set(result.matches.map((m) => m.path))];
  } else {
    const result = await runBrokeredScopedSearch({
      ctx,
      root,
      reldir,
      query,
      regex: false,
      maxResults: SEARCH_MAX_RESULTS,
    });
    searchTruncated = result.cutShort;
    secretFilesLeftOut = null;
    candidateAbsPaths = [...new Set(result.matches.map((m) => m.path))];
  }

  let globallyTruncated = searchTruncated;
  if (candidateAbsPaths.length > REPLACE_MAX_FILES) {
    candidateAbsPaths = candidateAbsPaths.slice(0, REPLACE_MAX_FILES);
    globallyTruncated = true;
  }

  // Canonicalize + containment-verify + DEDUPE by canonical path. Two distinct
  // candidate strings resolving to the same canonical file is a duplicate
  // alias — reject the whole preview (400) rather than silently collapsing it
  // (Codex token-binding hardening).
  const canonicalSeen = new Set<string>();
  for (const abs of candidateAbsPaths) {
    const canon = await canonicalReplaceCandidate(ctx, abs, root);
    if (!canon) continue; // outside the root / vanished — dropped
    if (canonicalSeen.has(canon)) {
      return {
        status: 400,
        body: {
          error: "Duplicate file alias in selection",
          reason: "duplicate_alias",
          path: canon,
        },
      };
    }
    canonicalSeen.add(canon);
  }

  const fx = getFsExecutor(ctx);
  const files: ReplacePreviewFile[] = [];
  const identities: ReplaceFileIdentity[] = [];

  for (const canon of canonicalSeen) {
    if (isSecretSearchMatch(canon)) {
      // secret-shaped — never touched, only counted
      if (secretFilesLeftOut !== null) secretFilesLeftOut++;
      continue;
    }
    const relPath =
      canon === root ? "" : canon.slice(root.length).replace(/^\/+/, "");
    let statResult;
    try {
      statResult = await fx.statPath(root, relPath);
    } catch {
      continue; // vanished — dropped silently
    }
    if (statResult.kind !== "file") continue;
    if (statResult.size > REPLACE_MAX_FILE_BYTES) continue; // oversize excluded

    let content: Buffer;
    try {
      const read = await fx.read(root, relPath, REPLACE_MAX_FILE_BYTES);
      content = read.content;
    } catch {
      continue;
    }
    if (content.includes(0)) continue; // binary — excluded
    if (!utf8RoundTrips(content)) continue; // non-UTF-8 text — excluded (finding 4)

    const editResult = computeLiteralEdits(
      content.toString("utf8"),
      query,
      replacement,
      REPLACE_MAX_MATCHES_PER_FILE,
    );
    if (editResult.matchCount === 0 && !editResult.truncated) continue;

    const { dev, ino } = await replaceFileDevIno(ctx, canon);
    const eligible = !editResult.truncated && !globallyTruncated;
    files.push({
      path: canon,
      relPath,
      matchCount: editResult.matchCount,
      previewIncomplete: editResult.truncated,
      eligible,
      edits: editResult.edits,
    });
    // Codex F5 is enforced SERVER-SIDE, not just advisorily in the UI: an
    // ineligible file (per-file cap hit, or ANY global truncation) is never
    // signed into the token, so an apply naming it fails token validation
    // ("File not in the previewed set") no matter what the client sends. The
    // apply-time re-compute (skipped_truncated) stays as defense for files
    // that grew past the cap AFTER a clean preview.
    if (eligible) {
      identities.push({
        path: canon,
        size: statResult.size,
        mtimeMs: statResult.mtimeMs,
        dev,
        ino,
        sha256: sha256Hex(content),
      });
    }
  }

  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  identities.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const nonce = randomBytes(16).toString("hex");
  const exp = Date.now() + REPLACE_TOKEN_TTL_MS;
  const previewToken = signReplaceToken({
    actorId,
    root,
    query,
    replacement,
    mode: "literal",
    exec: replaceExecTag(ctx),
    files: identities,
    nonce,
    exp,
  });

  return {
    status: 200,
    body: {
      previewToken,
      files,
      globallyTruncated,
      // A newer search of the same person stopped this preview's file search.
      superseded: searchSuperseded,
      ...(secretFilesLeftOut !== null
        ? {
            // A count only (for explicit paths: the selected paths with
            // secret-like names, which were not looked into); it gives no
            // new access, since the secret-name rule binds only search and
            // replace and the same grant can already open those files.
            leftOut: {
              count: secretFilesLeftOut,
              reason: SECRET_NAME_LEFT_OUT_REASON,
              complete: secretCountComplete,
            },
          }
        : {}),
      expiresAt: exp,
      // Legacy applies as the single DeckTerm service account, so per-file
      // ownership is never individually preserved (there is only one owner to
      // begin with) — the brokered path DOES preserve owner via the fs
      // helper's atomic commit. Surfaced so the UI can show an accurate note.
      legacyOwnerNote:
        ctx.kind === "legacy"
          ? "Applied as the DeckTerm service account — original per-file ownership is not individually preserved (single-owner legacy mode)."
          : null,
    },
  };
}

type ReplaceFileResultState =
  | "replaced"
  | "skipped_conflict"
  | "skipped_truncated"
  | "dropped_symlink"
  | "error";

async function applyReplace(
  ctx: FsExecutorContext,
  // The login's id, which the preview's token is bound to.
  actorId: string,
  // The person's id, which the audit rows name (auditPersonId).
  personId: string,
  root: string,
  query: string,
  replacement: string,
  previewToken: unknown,
  requestedFiles: unknown,
  // Where the content from before the replace is kept so "Undo" can put the
  // files back (audit R6): the root's Trash, bound to the person, the root
  // and the Unix mapping. null only for a caller that has no root id.
  keep: FileTrashBinding | null = null,
): Promise<{ status: number; body: Record<string, unknown> }> {
  // Deny-side audit for a WRITE-capable endpoint (Codex D4 review, finding
  // 5): every rejected apply attempt after root/context resolution leaves a
  // files.replace deny row — reason only, never query/replacement/content.
  const denyState = await getFoundationState();
  const denyRootId = resolveFoundationRootIdForPath(denyState, root);
  const deny = (
    status: number,
    reason: string,
    body: Record<string, unknown>,
  ): { status: number; body: Record<string, unknown> } => {
    writeAuditEvent(denyState.db, {
      actorUserId: personId,
      action: "files.replace",
      resourceType: "root",
      resourceId: denyRootId || root,
      decision: "deny",
      reason,
      data: {},
    });
    return { status, body };
  };

  const verified = verifyReplaceToken(previewToken);
  if (!verified.ok) {
    return deny(400, "invalid_token", {
      error: "Invalid replace token",
      reason: "invalid_token",
    });
  }
  const { payload } = verified;

  // Tuple binding (Codex F3): the CURRENT request's transaction params must
  // exactly match what was signed at preview time. A mismatch (or an invalid
  // signature above) NEVER touches the nonce store.
  if (
    payload.actorId !== actorId ||
    payload.root !== root ||
    payload.query !== query ||
    payload.replacement !== replacement ||
    payload.mode !== "literal" ||
    payload.exec !== replaceExecTag(ctx)
  ) {
    return deny(400, "token_mismatch", {
      error: "Replace token does not match this request",
      reason: "token_mismatch",
    });
  }

  if (Date.now() > payload.exp) {
    return deny(400, "token_expired", {
      error: "Replace token expired",
      reason: "token_expired",
    });
  }

  if (!Array.isArray(requestedFiles) || requestedFiles.length === 0) {
    return deny(400, "bad_request", {
      error: "files required",
      reason: "bad_request",
    });
  }
  const requestedPaths: string[] = [];
  for (const f of requestedFiles) {
    const p =
      typeof f === "string"
        ? f
        : f && typeof (f as { path?: unknown }).path === "string"
          ? (f as { path: string }).path
          : null;
    if (!p) {
      return deny(400, "bad_request", {
        error: "Invalid files list",
        reason: "bad_request",
      });
    }
    requestedPaths.push(p);
  }
  const uniqueRequested = new Set(requestedPaths);
  if (uniqueRequested.size !== requestedPaths.length) {
    return deny(400, "duplicate_alias", {
      error: "Duplicate file in apply set",
      reason: "duplicate_alias",
    });
  }

  const tokenFilesByPath = new Map(payload.files.map((f) => [f.path, f]));
  for (const p of uniqueRequested) {
    if (!tokenFilesByPath.has(p)) {
      return deny(400, "tampered_files", {
        error: "File not in the previewed set",
        reason: "tampered_files",
        path: p,
      });
    }
  }

  // Nonce check + burn: only reached once signature/tuple/expiry are ALL
  // valid. Burn happens BEFORE any write begins (Codex F3 re-confirmation
  // hardening) so a retry after a partial failure can't double-apply.
  if (isReplaceNonceConsumed(payload.nonce)) {
    return deny(400, "token_reused", {
      error: "Replace token already used",
      reason: "token_reused",
    });
  }
  consumeReplaceNonce(payload.nonce, payload.exp);

  const fx = getFsExecutor(ctx);
  const state = await getFoundationState();
  const rootId = resolveFoundationRootIdForPath(state, root);

  const results: Array<{
    path: string;
    state: ReplaceFileResultState;
    bytes?: number;
    // "no_copy": the file could not be moved into the Trash, so it was not
    // changed. "appeared": a new file took the name after the move and was
    // kept. "not_written": the create failed and the file is back in place.
    // "left_in_trash": the file's earlier content is the Trash item
    // trashItemId, because something new has the name.
    reason?: string;
    // Beside "no_copy": the cause that the Trash names (trashErrorDetail).
    detail?: string;
    trashItemId?: string;
  }> = [];
  const counts: Record<ReplaceFileResultState, number> = {
    replaced: 0,
    skipped_conflict: 0,
    skipped_truncated: 0,
    dropped_symlink: 0,
    error: 0,
  };
  let totalBytes = 0;
  const undoEntries: ReplaceUndoEntry[] = [];
  if (keep) {
    // Bounded cleanup first: expired Trash items of this root (the earlier
    // versions of older replaces among them).
    await purgeExpiredTrashItems(state.db, keep, { limit: 25 }).catch(() => {});
  }

  for (const p of uniqueRequested) {
    const identity = tokenFilesByPath.get(p)!;

    // Re-realpath/re-canonicalize before EVERY write (TOCTOU close, mirrors
    // the search post-filter). A file whose canonical location changed (a
    // symlink swap) or that left the root is dropped, never written.
    const canon = await canonicalReplaceCandidate(ctx, identity.path, root);
    if (!canon || canon !== identity.path) {
      results.push({ path: p, state: "dropped_symlink" });
      counts.dropped_symlink++;
      continue;
    }

    const relPath =
      identity.path === root
        ? ""
        : identity.path.slice(root.length).replace(/^\/+/, "");

    let current: { size: number; mtimeMs: number; mode: number };
    try {
      current = await fx.statPath(root, relPath);
    } catch {
      results.push({ path: p, state: "skipped_conflict" });
      counts.skipped_conflict++;
      continue;
    }
    const { dev, ino } = await replaceFileDevIno(ctx, identity.path);
    const identityMatches =
      current.size === identity.size &&
      current.mtimeMs === identity.mtimeMs &&
      (ctx.kind !== "legacy" || (dev === identity.dev && ino === identity.ino));
    if (!identityMatches) {
      results.push({ path: p, state: "skipped_conflict" });
      counts.skipped_conflict++;
      continue;
    }

    // Move the file into the Trash, check that what was moved is exactly
    // what the preview read (its SHA-256 is in the signed token), compute the
    // edit from it and create the result exclusively (swapThroughTrash). A
    // file written by somebody else at any moment is never overwritten: it is
    // either refused and put back, or (a file that appeared after the move)
    // kept, with the earlier version in the Trash.
    if (!keep) {
      results.push({ path: p, state: "error", reason: "no_copy" });
      counts.error++;
      continue;
    }
    let newBuf: Buffer | null = null;
    let beforeSha = "";
    let outcome: SwapOutcome;
    try {
      outcome = await swapThroughTrash(
        state.db,
        keep,
        relPath,
        (moved): SwapDecision => {
          if (moved.kind !== "file" || !moved.content)
            return { refuse: "skipped_conflict" };
          const movedSha = sha256Hex(moved.content);
          if (!identity.sha256 || movedSha !== identity.sha256)
            return { refuse: "skipped_conflict" };
          // Binary or non-UTF-8 text (finding 4): the string-based edit
          // engine would corrupt bytes outside the matched spans — refuse.
          if (moved.content.includes(0) || !utf8RoundTrips(moved.content))
            return { refuse: "error" };
          const editResult = computeLiteralEdits(
            moved.content.toString("utf8"),
            query,
            replacement,
            REPLACE_MAX_MATCHES_PER_FILE,
          );
          // Never apply an incomplete edit (Codex F5).
          if (editResult.truncated) return { refuse: "skipped_truncated" };
          newBuf = Buffer.from(editResult.newContent, "utf8");
          beforeSha = movedSha;
          return { write: newBuf, mode: moved.mode };
        },
        {
          readMaxBytes: REPLACE_MAX_FILE_BYTES,
          retentionDays: FILE_TRASH_REPLACE_RETENTION_DAYS,
        },
      );
    } catch (err) {
      debug("replace: the file was not moved to the Trash:", err);
      if (err instanceof FsExecError && err.code === "escape_denied") {
        results.push({ path: p, state: "dropped_symlink" });
        counts.dropped_symlink++;
      } else {
        results.push({ path: p, state: "error", reason: "no_copy", ...trashErrorDetail(err) });
        counts.error++;
      }
      continue;
    }
    if (outcome.kind === "missing") {
      results.push({ path: p, state: "skipped_conflict" });
      counts.skipped_conflict++;
      continue;
    }
    // No longer a regular file (a folder took the name): nothing was moved,
    // so it is answered as a refusal whose entry stayed in its place.
    if (outcome.kind === "not_a_file") {
      results.push({ path: p, state: "skipped_conflict" });
      counts.skipped_conflict++;
      continue;
    }
    if (outcome.kind === "refused") {
      const refusedState = outcome.reason as ReplaceFileResultState;
      results.push({
        path: p,
        state: refusedState,
        ...(outcome.restored
          ? {}
          : { reason: "left_in_trash", trashItemId: outcome.item.id }),
      });
      counts[refusedState]++;
      continue;
    }
    if (outcome.kind === "appeared") {
      results.push({
        path: p,
        state: "skipped_conflict",
        reason: "appeared",
        trashItemId: outcome.item.id,
      });
      counts.skipped_conflict++;
      continue;
    }
    if (outcome.kind === "create_failed") {
      results.push({
        path: p,
        state: "error",
        reason: outcome.restored ? "not_written" : "left_in_trash",
        ...(outcome.restored ? {} : { trashItemId: outcome.item.id }),
      });
      counts.error++;
      continue;
    }
    const written = newBuf as unknown as Buffer;
    undoEntries.push({
      relPath,
      trashItemId: outcome.item.id,
      beforeSha256: beforeSha,
      afterSha256: sha256Hex(written),
      state: "kept",
    });
    results.push({ path: p, state: "replaced", bytes: written.length });
    counts.replaced++;
    totalBytes += written.length;

    // Per-file file.write-shaped audit row (Codex F4) — mirrors PUT
    // /api/files/content's audit shape; never the query/replacement/content.
    writeAuditEvent(state.db, {
      actorUserId: personId,
      action: "file.write",
      resourceType: "root",
      resourceId: rootId || root,
      decision: "allow",
      reason: "replace_in_files",
      data: {
        path: identity.path,
        bytes: written.length,
        brokered: fx.brokered,
      },
    });
  }

  // ONE files.replace summary row per APPLY — counts only, NEVER the raw
  // query/replacement/content (Codex F4).
  writeAuditEvent(state.db, {
    actorUserId: personId,
    action: "files.replace",
    resourceType: "root",
    resourceId: rootId || root,
    decision: "allow",
    reason: "apply",
    data: {
      brokered: ctx.kind === "brokered",
      fileCount: uniqueRequested.size,
      bytes: totalBytes,
      ...counts,
    },
  });

  let undo: Record<string, unknown> | null = null;
  if (keep && undoEntries.length > 0) {
    const record = recordReplaceUndo(state.db, {
      actorId: keep.actorId,
      rootId: keep.rootId,
      rootPath: root,
      execTag: replaceExecTag(ctx),
      entries: undoEntries,
    });
    undo = {
      id: record.id,
      files: undoEntries.length,
      keptDays: REPLACE_UNDO_KEEP_DAYS,
      expiresAt: record.expiresAt,
    };
    await closeOldReplaceUndos(state.db, keep);
  }

  return {
    status: 200,
    body: { ok: true, results, counts, ...(undo ? { undo } : {}) },
  };
}

// The Trash items one undo record refers to: each file's earlier version,
// and after a successful Undo the content the replace wrote.
function replaceUndoItemIds(entries: ReplaceUndoEntry[]): string[] {
  return entries.flatMap((e) =>
    e.undoTrashItemId ? [e.trashItemId, e.undoTrashItemId] : [e.trashItemId],
  );
}

// Bounded cleanup at each replace, for one person and root:
// - Open records that are expired or past the newest REPLACE_UNDO_MAX_RECORDS:
//   the earlier versions of files not put back are purged (a purge that
//   failed is tried again next time). Items of files already put back are not
//   purged here: they live until their own expiry.
// - Any record is deleted once every item it refers to is gone, or once the
//   record itself expired (its items are then expired too, and the Trash's
//   own expiry removes them). So a record with live items is kept and never
//   retried in a loop.
// A record whose Undo is running is left alone.
async function closeOldReplaceUndos(
  db: import("bun:sqlite").Database,
  keep: FileTrashBinding,
): Promise<void> {
  const nowIso = new Date().toISOString();
  const settle = (record: { id: string; expiresAt: string; entries: ReplaceUndoEntry[] }) => {
    if (
      record.expiresAt <= nowIso ||
      replaceUndoItemIds(record.entries).every((id) => trashItemGone(db, id))
    )
      deleteReplaceUndo(db, record.id);
  };
  for (const record of replaceUndoRecordsToClose(db, keep.actorId, keep.root)) {
    if (replaceUndoRunning.has(record.id)) continue;
    for (const entry of record.entries) {
      if (entry.state !== "kept") continue;
      if (!trashItemGone(db, entry.trashItemId))
        await purgeTrashItem(db, keep, entry.trashItemId).catch((err) =>
          debug("replace undo cleanup: a Trash item was not removed:", err),
        );
    }
    settle(record);
  }
  for (const record of closedReplaceUndos(db, keep.actorId, keep.root)) {
    if (replaceUndoRunning.has(record.id)) continue;
    settle(record);
  }
}

// The undo ids whose Undo runs right now. A second request for one of them
// is refused (409 undo_in_progress), never queued.
const replaceUndoRunning = new Set<string>();

// POST /api/files/replace/undo: put back every file one replace changed, from
// the earlier versions in the Trash. A file is put back only while it still
// holds exactly what the replace wrote; otherwise it is refused with a plain
// reason and keeps its newer content.
type ReplaceUndoFileState =
  | "restored"
  | "already_restored"
  | "changed_since"
  | "missing"
  | "appeared"
  | "copy_gone"
  | "copy_changed"
  | "error";

const REPLACE_UNDO_REASONS: Record<ReplaceUndoFileState, string> = {
  restored: "Put back.",
  already_restored: "Already put back.",
  changed_since:
    "It changed after the replace, so it was not put back and the newer content is kept. Its earlier version is in the Trash.",
  missing:
    "It is no longer there, so it was not put back. Its earlier version is in the Trash.",
  appeared:
    "A new file with this name appeared while it was being put back, so nothing was overwritten. Its earlier version and the replaced content are both in the Trash.",
  copy_gone:
    "Its earlier version is no longer in the Trash, so it cannot be put back.",
  copy_changed:
    "Its earlier version in the Trash is not what was kept, so it was not put back.",
  error: "It could not be put back. Its earlier version is in the Trash.",
};

async function undoReplace(
  ctx: FsExecutorContext,
  keep: FileTrashBinding,
  root: string,
  entries: ReplaceUndoEntry[],
): Promise<
  Array<{
    path: string;
    state: ReplaceUndoFileState;
    reason: string;
    trashItemId?: string;
  }>
> {
  const fx = getFsExecutor(ctx);
  const state = await getFoundationState();
  const out: Array<{
    path: string;
    state: ReplaceUndoFileState;
    reason: string;
    trashItemId?: string;
  }> = [];
  const push = (
    relPath: string,
    fileState: ReplaceUndoFileState,
    reason = REPLACE_UNDO_REASONS[fileState],
    trashItemId?: string,
  ) =>
    out.push({
      path: `${root}/${relPath}`,
      state: fileState,
      reason,
      ...(trashItemId ? { trashItemId } : {}),
    });
  for (const entry of entries) {
    if (entry.state === "restored") {
      push(entry.relPath, "already_restored");
      continue;
    }
    // The earlier version, read from the Trash and checked against the sum
    // recorded at the replace, before anything is moved.
    let before: Buffer;
    try {
      before = await readTrashCopy(
        state.db,
        keep,
        entry.trashItemId,
        REPLACE_MAX_FILE_BYTES,
      );
    } catch (err) {
      // A copy that is still in the Trash but was written to since (a program
      // kept the file open across the replace) is "changed", not "gone".
      push(
        entry.relPath,
        err instanceof FileTrashError && err.code === "identity_changed"
          ? "copy_changed"
          : "copy_gone",
      );
      continue;
    }
    if (!entry.beforeSha256 || sha256Hex(before) !== entry.beforeSha256) {
      push(entry.relPath, "copy_changed");
      continue;
    }
    // Move the current file into the Trash, check it is exactly what the
    // replace wrote, then create the earlier version exclusively.
    let outcome: SwapOutcome;
    try {
      outcome = await swapThroughTrash(
        state.db,
        keep,
        entry.relPath,
        (moved): SwapDecision =>
          moved.kind === "file" &&
          moved.content &&
          sha256Hex(moved.content) === entry.afterSha256
            ? { write: before, mode: moved.mode }
            : { refuse: "changed_since" },
        {
          readMaxBytes: REPLACE_MAX_FILE_BYTES,
          retentionDays: FILE_TRASH_REPLACE_RETENTION_DAYS,
        },
      );
    } catch (err) {
      debug("replace undo: the file was not moved to the Trash:", err);
      push(entry.relPath, "error");
      continue;
    }
    if (outcome.kind === "missing") {
      push(entry.relPath, "missing");
      continue;
    }
    // Not a regular file any more: nothing was moved, as with a refusal
    // whose entry is back in its place.
    if (outcome.kind === "not_a_file") {
      push(entry.relPath, "changed_since");
      continue;
    }
    if (outcome.kind === "refused") {
      if (outcome.restored) push(entry.relPath, "changed_since");
      else
        push(
          entry.relPath,
          "changed_since",
          "It changed after the replace, so it was not put back. Its newer content is in the Trash, because a new file has the name now; its earlier version is in the Trash too.",
          outcome.item.id,
        );
      continue;
    }
    if (outcome.kind === "appeared") {
      push(entry.relPath, "appeared", undefined, outcome.item.id);
      continue;
    }
    if (outcome.kind === "create_failed") {
      if (outcome.restored) push(entry.relPath, "error");
      else
        push(
          entry.relPath,
          "error",
          "It could not be put back, and the replaced content could not be returned to its place: both it and the earlier version are in the Trash.",
          outcome.item.id,
        );
      continue;
    }
    entry.state = "restored";
    writeAuditEvent(state.db, {
      actorUserId: keep.actorId,
      action: "file.write",
      resourceType: "root",
      resourceId: keep.rootId || root,
      decision: "allow",
      reason: "replace_undo",
      data: {
        path: `${root}/${entry.relPath}`,
        bytes: before.length,
        brokered: fx.brokered,
      },
    });
    // Nothing is purged here: a program that had the file open before the
    // move may still write into the moved file (now a Trash item). Both items
    // live until their expiry; the cleanup above removes them then.
    entry.undoTrashItemId = outcome.item.id;
    push(entry.relPath, "restored");
  }
  return out;
}

// ── Scoped file-tree walk (GET /api/files/tree) bounds + impl ────────────────
// Legacy-only surface (denies under OS isolation — brokerizing the walk is a
// documented fast-follow, not this slice). Threat model mirrors
// runScopedSearch above: the resolved ROOT is a realpath, every directory is
// re-realpath'd immediately before recursing into it (closes a TOCTOU window
// where a directory is swapped for a symlink between classification and
// traversal), and every RETURNED file path is realpath'd again as an
// authoritative post-filter. Symlinks are never followed (classified via
// lstat, dropped if they resolve to anything other than a plain file/dir).
const TREE_MAX_ENTRIES = 5000; // hard cap on returned files
const TREE_MAX_DEPTH = 12; // max recursion depth below the root
const TREE_TIMEOUT_MS = 3000; // hard stop wall-clock budget for the walk
const TREE_MAX_SCANNED = 50000; // cap on dirents READ (opendir), not just returned
const TREE_MAX_DIRS = 2000; // cap on directories actually opened/visited

interface ScopedTreeFile {
  path: string; // absolute, realpath-resolved
  relativePath: string; // POSIX-style, relative to the walked root
}

async function walkScopedFileTree(
  root: string,
  { maxDepth = TREE_MAX_DEPTH }: { maxDepth?: number } = {},
): Promise<{ files: ScopedTreeFile[]; truncated: boolean }> {
  const files: ScopedTreeFile[] = [];
  let truncated = false;
  let scanned = 0;
  let dirsVisited = 0;
  const startedAt = Date.now();
  const isRootOrInside = (p: string) => isAtOrBelow(p, root);

  type StackEntry = { dir: string; rel: string; depth: number };
  const stack: StackEntry[] = [{ dir: root, rel: "", depth: 0 }];

  walk: while (stack.length > 0) {
    if (Date.now() - startedAt > TREE_TIMEOUT_MS) {
      truncated = true;
      break;
    }
    if (dirsVisited >= TREE_MAX_DIRS) {
      truncated = true;
      break;
    }
    const { dir, rel, depth } = stack.pop() as StackEntry;
    dirsVisited += 1;

    let handle;
    try {
      handle = await opendir(dir);
    } catch {
      continue; // unreadable / vanished between listing and open — skip
    }

    try {
      // Stream entries via the Dir async iterator (never a bulk readdir()
      // array) so a directory with an enormous fan-out can't spike memory.
      for await (const dirent of handle) {
        if (Date.now() - startedAt > TREE_TIMEOUT_MS) {
          truncated = true;
          break walk;
        }
        if (scanned >= TREE_MAX_SCANNED) {
          truncated = true;
          break walk;
        }
        scanned += 1;

        const name = dirent.name;
        if (name.startsWith(".")) continue; // dotfiles + dotdirs skipped
        if (dirent.isDirectory() && SEARCH_EXCLUDE_DIRS.includes(name))
          continue;

        const entryPath = join(dir, name);
        const entryRel = rel ? `${rel}/${name}` : name;

        // Classify via lstat (never follow symlinks — a symlinked file OR
        // directory is dropped outright rather than traversed/returned).
        let entryStat;
        try {
          entryStat = await lstat(entryPath);
        } catch {
          continue; // vanished between opendir and lstat
        }
        if (entryStat.isSymbolicLink()) continue;

        if (entryStat.isDirectory()) {
          if (depth + 1 > maxDepth) continue;
          if (dirsVisited >= TREE_MAX_DIRS) {
            truncated = true;
            continue;
          }
          // Re-realpath the directory right before recursing: closes the
          // race where it was swapped for a symlink after the lstat above.
          let realDir: string;
          try {
            realDir = await realpath(entryPath);
          } catch {
            continue;
          }
          if (!isRootOrInside(realDir)) continue; // raced outside the root
          stack.push({ dir: realDir, rel: entryRel, depth: depth + 1 });
          continue;
        }

        if (entryStat.isFile()) {
          if (files.length >= TREE_MAX_ENTRIES) {
            truncated = true;
            break walk;
          }
          files.push({ path: entryPath, relativePath: entryRel });
        }
      }
    } finally {
      // Bun/Node auto-closes the Dir once the async iterator is exhausted, at
      // which point close() returns undefined rather than a Promise (instead
      // of throwing) — a bare `.catch()` chain would blow up on that case, so
      // wrap in try/await instead.
      try {
        await handle.close();
      } catch {
        // best-effort; already closed or torn down mid-iteration (break walk)
      }
    }
  }

  // ── Authoritative post-filter (server is the authority on every RETURNED
  // path, mirrors runScopedSearch): realpath each file again and drop it if
  // it no longer resolves inside the root (closes any remaining TOCTOU).
  const finalFiles: ScopedTreeFile[] = [];
  for (const f of files) {
    try {
      const real = await realpath(f.path);
      if (isRootOrInside(real) && !(await isReservedStateRealPath(real))) {
        finalFiles.push({ path: real, relativePath: f.relativePath });
      }
    } catch {
      // vanished before the post-filter — dropped
    }
  }

  return { files: finalFiles, truncated };
}

// ── Quick-open scope (GET /api/files/tree) ───────────────────────────────────
// Quick-open searches the active PROJECT, never all of $HOME:
//   - "git":  the cwd is inside a git work tree → the repository's tracked +
//             untracked-not-ignored files (`git ls-files -co --exclude-standard`).
//             When the toplevel itself is not an allowed/granted path, git runs
//             in the cwd instead, which limits the listing to that subtree.
//   - "dir":  not a repository → the existing bounded walk of the cwd subtree.
//   - "home": the cwd IS the home directory → its top-level files only.
// A repository whose toplevel is the home directory (a dotfiles repo) does not
// count as a project. Paths with a dot segment are skipped (parity with the
// walk), and every returned path is lstat'ed (plain files only, never a
// symlink) in a folder whose way stays inside the scope root (wayOfPath).
type QuickOpenScopeKind = "git" | "dir" | "home";
const TREE_GIT_TIMEOUT_MS = 3000;
const TREE_GIT_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;

async function runTreeGit(
  cwd: string,
  args: string[],
): Promise<{ code: number | null; stdout: string; truncated: boolean }> {
  let proc;
  try {
    const hardened = hardenGitInvocation(args);
    proc = Bun.spawn(["git", ...hardened.argv], {
      cwd,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      env: {
        ...sanitizeTerminalEnv(process.env),
        GIT_TERMINAL_PROMPT: "0",
        ...hardened.env,
      },
    });
  } catch {
    return { code: null, stdout: "", truncated: false };
  }
  let truncated = false;
  const timer = setTimeout(() => {
    truncated = true;
    proc.kill();
  }, TREE_GIT_TIMEOUT_MS);
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    const reader = proc.stdout.getReader();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (bytes + value.byteLength > TREE_GIT_MAX_OUTPUT_BYTES) {
        chunks.push(value.subarray(0, TREE_GIT_MAX_OUTPUT_BYTES - bytes));
        bytes = TREE_GIT_MAX_OUTPUT_BYTES;
        truncated = true;
        proc.kill();
        break;
      }
      chunks.push(value);
      bytes += value.byteLength;
    }
  } catch {
    truncated = true;
  }
  const code = await proc.exited;
  clearTimeout(timer);
  return {
    code: truncated ? null : code,
    stdout: Buffer.concat(chunks).toString("utf8"),
    truncated,
  };
}

async function resolveHomeRealPath(): Promise<string | null> {
  const home = process.env.HOME;
  if (!home) return null;
  try {
    return await realpath(home);
  } catch {
    return null;
  }
}

async function listGitScopedFiles(
  base: string,
): Promise<{ files: ScopedTreeFile[]; truncated: boolean }> {
  const listing = await runTreeGit(base, [
    "ls-files",
    "-z",
    "--cached",
    "--others",
    "--exclude-standard",
  ]);
  let truncated = listing.truncated;
  const entries = listing.stdout.split("\0");
  // A cut-off listing ends mid-path: drop the partial last entry.
  if (truncated) entries.pop();
  const isInside = (p: string) => isAtOrBelow(p, base);
  const seen = new Set<string>();
  const files: ScopedTreeFile[] = [];
  // Where each folder of the listing leads, looked up once: git still names
  // the files of a tracked folder that is a link by now.
  const folders = new Map<string, PathWay>();
  for (const rel of entries) {
    if (!rel || seen.has(rel)) continue;
    seen.add(rel);
    const segments = rel.split("/");
    if (segments.some((segment) => !segment || segment.startsWith("."))) {
      continue;
    }
    if (segments.some((segment) => SEARCH_EXCLUDE_DIRS.includes(segment))) {
      continue;
    }
    if (files.length >= TREE_MAX_ENTRIES) {
      truncated = true;
      break;
    }
    const entryPath = join(base, rel);
    try {
      const folder = dirname(entryPath);
      const way = folders.get(folder) ?? (await wayOfPath(folder));
      folders.set(folder, way);
      if (way.kind !== "place" || !isInside(way.path)) continue;
      const real = join(way.path, basename(entryPath));
      const entryStat = await lstat(real);
      if (!entryStat.isFile()) continue; // symlinks, gitlinks, deleted paths
      if (await isReservedStateRealPath(real)) continue;
      files.push({ path: real, relativePath: rel });
    } catch {
      // tracked but deleted from the work tree, or vanished — dropped
    }
  }
  return { files, truncated };
}

async function resolveQuickOpenScope(
  c: any,
  cwd: string,
): Promise<{ kind: QuickOpenScopeKind; root: string }> {
  const home = await resolveHomeRealPath();
  const topLevel = await runTreeGit(cwd, ["rev-parse", "--show-toplevel"]);
  if (topLevel.code === 0) {
    // git names the real path. A work tree that the repository's own settings
    // put elsewhere does not hold the asked folder: it is not looked at.
    const gitRoot = topLevel.stdout.trim();
    const holdsCwd =
      gitRoot === "/" || cwd === gitRoot || (gitRoot !== "" && cwd.startsWith(`${gitRoot}/`));
    if (holdsCwd && gitRoot !== home) {
      if (gitRoot === cwd) return { kind: "git", root: cwd };
      const allowedTop = await resolveAllowedPath(gitRoot);
      if (allowedTop === gitRoot) {
        const access = await requireFileAccess(c, gitRoot);
        if (access.ok) return { kind: "git", root: gitRoot };
      }
      return { kind: "git", root: cwd };
    }
  }
  if (home && cwd === home) return { kind: "home", root: cwd };
  return { kind: "dir", root: cwd };
}

function resolveFoundationRootIdForPath(
  state: FoundationState,
  pathValue: string,
): string | null {
  const matchingRoots = state.roots
    .filter((root) => isAtOrBelow(pathValue, root.path))
    .sort((a, b) => b.path.length - a.path.length);
  return matchingRoots[0]?.id || null;
}

async function requireFileAccess(
  c: any,
  resolvedPath: string,
): Promise<{ ok: true } | { ok: false; status: number; body: any }> {
  // B2 (§4.3, inv 17): in isolation mode every filesystem surface denies
  // `os_isolation_pending` — a mapped user's fs op must never run as the
  // service account (B4 brokers these). Checked BEFORE the legacy bypass so it
  // cannot be bypassed, though the startup gate already forbids
  // isolation × legacy-bypass coexisting.
  const isolationDeny = await denyIfOsIsolationPending(c, "files");
  if (isolationDeny) return isolationDeny;

  if (isFoundationLegacyBypassEnabled()) {
    return { ok: true };
  }

  const actor = getCurrentActor(c);
  const state = await getFoundationState();
  const personId = auditPersonId(state, actor);
  const rootId = resolveFoundationRootIdForPath(state, resolvedPath);

  if (!rootId) {
    writeAuditEvent(state.db, {
      actorUserId: personId,
      action: "file.access",
      resourceType: "root",
      decision: "deny",
      reason: "no_matching_root",
      data: { path: resolvedPath },
    });
    return {
      ok: false,
      status: 403,
      body: {
        error: "Forbidden path (no matching registered root)",
        reason: "no_matching_root",
        ...forbiddenRootDetail({ path: resolvedPath, subject: "path" }),
      },
    };
  }

  const rootAuth = await requireFoundationCapability({
    actor,
    capability: "root.use",
    resourceType: "root",
    resourceId: rootId,
    data: { cwd: resolvedPath },
  });

  if (!rootAuth.ok) {
    return {
      ok: false,
      status: rootAuth.status,
      body: foundationGateJson(rootAuth),
    };
  }

  // Audit-lite telemetry for legacy path-only resolution. Every current file/git
  // call is path-only (no rootId param yet), so this is a queryable migration
  // signal rather than per-request console spam.
  writeAuditEvent(state.db, {
    actorUserId: personId,
    action: "file.access",
    resourceType: "root",
    resourceId: rootId,
    decision: "allow",
    reason: "legacy_path_resolution",
    data: { path: resolvedPath },
  });
  debug(
    `[deprecation] Legacy path-only resolution for ${resolvedPath} -> root ${rootId}`,
  );

  return { ok: true };
}

const AUDIT_UNAVAILABLE_SENTENCE =
  "The change was not made because it could not be recorded. Try again.";

type PanelChange =
  | { ok: true; failed: () => Promise<void> }
  | { ok: false; response: Response };

// The `change_failed` row is tried this many times, this far apart (the first
// try at once), before the failure is only logged. Tests shorten the wait.
const CHANGE_FAILED_TRIES = 5;
let changeFailedRetryMs = 200;
/** For tests: the wait between two tries of a `change_failed` row. */
export function setChangeFailedRetryMsForTests(ms: number): void {
  changeFailedRetryMs = ms;
}

// A network git call (push, pull, fetch) is stopped after this long, with
// every process it started (runGit, services/bounded-command.ts).
let gitNetworkTimeoutMs = 30_000;
// Tests: told the process group of each direct git call as it starts.
let gitGroupObserver: ((pgid: number) => void) | undefined;
// Tests: a stand-in for the start of each direct git call.
let gitSpawnForTests: Parameters<typeof runCommandGroup>[1]["spawn"];
/** For tests: a shorter limit for network git, and an observer of the
 *  process group of each direct git call. */
/**
 * What runGit answers for a direct git call (services/bounded-command.ts,
 * runCommandGroup). Success only when git ended with 0, the output was not
 * cut at the size limit AND the end of stdout was seen. When git ended with
 * 0 but something it started kept stdout open past the drain, the output may
 * be incomplete, so the call fails with a plain sentence; for a write (a
 * commit, a push) the change may still have happened, and the page's next
 * refresh shows it (before this slice such a call never answered at all). A
 * stderr that did not end does not make a call fail. A stopped call says why
 * when git itself wrote nothing, so the panel's notice is not only "Git
 * fetch failed: git fetch failed". No caller reads more from stderr than
 * git's own first line (the not-a-repository check) or the root helper's
 * prefixes, which these sentences never start with.
 */
export function gitCallResult(
  result: GroupCommandResult,
  timeoutMs: number,
): { ok: boolean; stderr: string } {
  const gitStderr = result.stderr;
  const stopped = result.tooLarge
    ? `git wrote more than ${GROUP_OUTPUT_MAX_BYTES / 1024 / 1024} MiB and was stopped`
    : result.timedOut
      ? `git did not finish within ${Math.round(timeoutMs / 1000)} seconds and was stopped`
      : "";
  if (stopped) {
    return { ok: false, stderr: gitStderr.trim() ? gitStderr : stopped };
  }
  if (result.code === 0 && !result.stdoutEnded) {
    const held =
      "git ended, but something it started kept its output open, so the result may be incomplete";
    return {
      ok: false,
      stderr: gitStderr.trim() ? `${gitStderr.replace(/\n*$/, "")}\n${held}` : held,
    };
  }
  return { ok: result.code === 0, stderr: gitStderr };
}

/**
 * The paths of a request as runGit's arguments after "--". Git reads such an
 * argument as a pattern: "[ab].txt" also matches a.txt, "*" every file. A path
 * of a request names exactly one file or folder, so a direct call marks each
 * one with git's own ":(literal)"; a folder still covers everything below it.
 * GIT_LITERAL_PATHSPECS in git's environment would do the same, but a write
 * runs the person's hooks, which inherit it: a hook's own '*.ts' would then
 * match nothing. The root helper runs git without hooks and with that variable
 * set, and git then takes the mark for a part of the name, so the paths of a
 * brokered call stay as they are. An empty path stays unmarked: git refuses
 * it, but reads a mark with nothing after it as the whole folder. A value that
 * is not a string stays as it is too, and runGit fails on it.
 */
export function gitPathspecs(
  kind: FsExecutorContext["kind"],
  paths: string[],
): string[] {
  if (kind === "brokered") return paths;
  return paths.map((path) =>
    typeof path === "string" && path !== "" ? `:(literal)${path}` : path,
  );
}

export function setGitCallSeamsForTests(seams: {
  networkTimeoutMs?: number;
  onGitGroup?: (pgid: number) => void;
  spawn?: Parameters<typeof runCommandGroup>[1]["spawn"];
}): void {
  if (seams.networkTimeoutMs !== undefined) gitNetworkTimeoutMs = seams.networkTimeoutMs;
  gitGroupObserver = seams.onGitGroup;
  gitSpawnForTests = seams.spawn;
}

/**
 * Audit S5: the row for a change a person makes through the Files or Git
 * panel, written BEFORE the change (the gate's own rows say the person could
 * use the folder; this one says what they set out to change there).
 *
 * - The row cannot be written (a locked or broken database, or data outside
 *   the fixed vocabulary): the change is not made, and the caller answers the
 *   503 `audit_unavailable` this returns.
 * - The change then fails: the caller awaits `failed()`, which writes a
 *   second row for the same action with the reason `change_failed`, trying
 *   up to five times 200 ms apart. If every try fails it is logged, and the
 *   route answers the change's own error.
 *
 * So a `change` row with no `change_failed` row after it means the change
 * was made, or the server stopped in the middle of it.
 *
 * The data holds fixed words, counts and ids of registered folders only,
 * checked at run time against the list in `panelChangeDataProblem`
 * (backend/services/audit-trail.ts): never a path, a file's content, a
 * commit message, a branch or remote name.
 */
async function beginPanelChange(
  c: any,
  action: string,
  rootId: string,
  data: Record<string, unknown>,
): Promise<PanelChange> {
  try {
    const state = await getFoundationState();
    const problem = panelChangeDataProblem(
      action,
      data,
      state.roots.map((root) => root.id),
    );
    if (problem) throw new Error(`audit data refused: ${problem}`);
    const row = {
      actorUserId: auditPersonId(state, getCurrentActor(c)),
      action,
      resourceType: "root",
      resourceId: rootId || null,
      decision: "allow" as const,
      data,
    };
    writeAuditEvent(state.db, { ...row, reason: "change" });
    return {
      ok: true,
      // Tried up to CHANGE_FAILED_TRIES times (a database locked for a
      // moment), awaited by the route before it answers.
      failed: async () => {
        let lastError: unknown = null;
        for (let attempt = 1; attempt <= CHANGE_FAILED_TRIES; attempt++) {
          try {
            writeAuditEvent(state.db, { ...row, reason: "change_failed" });
            return;
          } catch (err) {
            lastError = err;
            if (attempt < CHANGE_FAILED_TRIES) await sleep(changeFailedRetryMs);
          }
        }
        console.error(
          `[audit] could not record that ${action} failed after ${CHANGE_FAILED_TRIES} tries:`,
          lastError,
        );
      },
    };
  } catch (err) {
    console.error(`[audit] ${action} not made: its audit row could not be written:`, err);
    return {
      ok: false,
      response: c.json(
        { error: AUDIT_UNAVAILABLE_SENTENCE, reason: "audit_unavailable" },
        503,
      ),
    };
  }
}

const OS_ACCOUNT_UNCHECKED_SENTENCE =
  "The server could not check your Unix account just now, so it did not do this. Your link and your running sessions are unchanged. Try again in a moment.";

/** The answer for a request the isolation resolver denied: 403, or 503 with a
 *  sentence when the person's account could not be checked just now (nothing
 *  is wrong with the person's access, and the same request may pass next). */
function isolationRefusal(
  reason: Extract<ExecutionContext, { kind: "deny" }>["reason"],
  extra: Record<string, unknown> = {},
): { status: 403 | 503; body: Record<string, unknown> } {
  if (reason === "os_account_unchecked") {
    return {
      status: 503,
      body: {
        error: "OS account not checked",
        reason,
        message: OS_ACCOUNT_UNCHECKED_SENTENCE,
        ...extra,
      },
    };
  }
  return { status: 403, body: { error: "OS isolation denied", reason, ...extra } };
}

/**
 * B4 (§5.1/§5.3): resolve the execution context for a non-PTY fs/git/search
 * surface. Legacy ⇒ `{kind:"legacy"}` (byte-identical service-account path).
 * Isolation ⇒ brokered exec identity, or a 403 deny (mirrors
 * `resolvePtyExecutionContext`: a drift/ineligibility deny already suspended the
 * mapping in the resolver, so we run that user's revocation kill path here — Codex
 * #6 — and audit every deny). An account that could not be checked is a 503 that
 * ends nothing.
 */
async function resolveExecFsContext(
  c: any,
  surface: string,
): Promise<
  | { ok: true; ctx: FsExecutorContext }
  | { ok: false; status: number; body: Record<string, unknown> }
> {
  const state = await getFoundationState();
  const actor = getCurrentActor(c);
  const ec = resolveExecutionContext(state.db, { actor, env: process.env });
  if (ec.kind === "legacy") return { ok: true, ctx: { kind: "legacy" } };
  if (ec.kind === "brokered") {
    return {
      ok: true,
      ctx: {
        kind: "brokered",
        uid: ec.uid,
        gid: ec.gid,
        osUsername: ec.osUsername,
      },
    };
  }
  if (ec.suspendedUserId) {
    await killUserSessions(ec.suspendedUserId, `os_mapping:${ec.reason}`);
  }
  writeAuditEvent(state.db, {
    actorUserId: auditPersonId(state, actor),
    action: "surface.access",
    resourceType: "surface",
    resourceId: surface,
    decision: "deny",
    reason: ec.reason,
    data: {
      surface,
      osIsolation: true,
      actorSource: actor.source,
      ...(ec.failedLookup ? { failedLookup: ec.failedLookup } : {}),
    },
  });
  return { ok: false, ...isolationRefusal(ec.reason, { surface }) };
}

/**
 * B4 (§5.2): resolve a client path to `{root, relPath, rootId}` under the given
 * execution context, enforcing the `root.use` capability. Legacy reuses today's
 * `resolveAllowedPath` (realpath + env allowlist) + `requireFileAccess` so
 * behavior is byte-identical; brokered uses the lexical segment-boundary policy
 * (`matchGrantedRoot`, Codex #9) — no realpath, no fs touch — then the same
 * capability check. The returned `root`+`relPath` feed `getFsExecutor(ctx)`.
 * `sayMissing`: the legacy refusal of a name that is not there also has the
 * field `missing` (isMissingInAllowedFolder).
 */
async function resolveScopedFsPath(
  c: any,
  ctx: FsExecutorContext,
  clientPath: string,
  opts: { allowMissing?: boolean; sayMissing?: boolean } = {},
): Promise<
  | { ok: true; root: string; relPath: string; rootId: string }
  | { ok: false; status: number; body: Record<string, unknown> }
> {
  if (isReservedTrashPath(clientPath))
    return {
      ok: false,
      status: 403,
      body: { error: "Trash paths are reserved; use Trash to restore an item" },
    };
  const state = await getFoundationState();

  if (ctx.kind === "legacy") {
    const abs = await resolveAllowedPath(clientPath, opts);
    if (!abs) {
      // resolveAllowedPath also returns null for a path that does not exist
      // (realpath ENOENT), so the message must not claim it is out of bounds.
      return {
        ok: false,
        status: 403,
        body: {
          error: "Forbidden path",
          reason: "no_matching_root",
          ...forbiddenRootDetail({
            path: clientPath,
            subject: "path",
            mayBeMissing: await rejectedPathMayBeMissingForRoots(clientPath),
          }),
          ...(opts.sayMissing && (await isMissingInAllowedFolder(clientPath))
            ? { missing: true }
            : {}),
        },
      };
    }
    const access = await requireFileAccess(c, abs);
    if (!access.ok)
      return { ok: false, status: access.status, body: access.body };
    const rootId = resolveFoundationRootIdForPath(state, abs);
    // Legacy bypass short-circuits requireFileAccess without a rootId; fall back
    // to the whole path as its own root so the executor still targets `abs`.
    if (!rootId) return { ok: true, root: abs, relPath: "", rootId: "" };
    const rootPath = state.roots.find((r) => r.id === rootId)?.path ?? abs;
    const rel =
      abs === rootPath ? "" : abs.slice(rootPath.length).replace(/^\/+/, "");
    return { ok: true, root: rootPath, relPath: rel, rootId };
  }

  // brokered — lexical, segment-boundary containment against granted roots. Try
  // ALL containing roots longest-first until one passes root.use, so an ungranted
  // NESTED root cannot shadow a granted parent (Codex integrated #4). Only the
  // final "none authorized" outcome is a deny.
  const candidates = matchGrantedRootCandidates(
    state.roots.map((r) => r.path),
    clientPath,
  );
  if (candidates.length === 0) {
    return {
      ok: false,
      status: 403,
      body: {
        error: "Forbidden path",
        reason: "no_matching_root",
        ...forbiddenRootDetail({
          path: clientPath,
          subject: "path",
          scope: "granted",
        }),
      },
    };
  }
  const actor = getCurrentActor(c);
  let lastDeny: { status: number; body: Record<string, unknown> } | null = null;
  for (const scoped of candidates) {
    const rootRow = state.roots.find(
      (r) => canonicalizeLexical(r.path) === scoped.root,
    );
    const rootId = rootRow?.id ?? "";
    const rootAuth = await requireFoundationCapability({
      actor,
      capability: "root.use",
      resourceType: "root",
      resourceId: rootId,
      data: { cwd: scoped.root, osIsolation: true },
    });
    if (rootAuth.ok) {
      return { ok: true, root: scoped.root, relPath: scoped.relPath, rootId };
    }
    lastDeny = { status: rootAuth.status, body: foundationGateJson(rootAuth) };
  }
  return {
    ok: false,
    status: lastDeny?.status ?? 403,
    body: lastDeny?.body ?? {
      error: "Forbidden path",
      reason: "no_matching_root",
      ...forbiddenRootDetail({
        path: clientPath,
        subject: "path",
        scope: "granted",
      }),
    },
  };
}

/** B4 (Codex integrated #6): the default root for a brokered actor — their first
 *  granted root (the S6 home-root provisioning makes this their own $HOME), NOT
 *  the service account's HOME. Returns null if the actor holds no granted root. */
async function brokeredDefaultRoot(c: any): Promise<string | null> {
  const state = await getFoundationState();
  const actor = getCurrentActor(c);
  // Longest-first is arbitrary here; any granted root is a valid default. Prefer
  // a non-nested (shortest) root so the default is the broadest the actor holds.
  const roots = [...state.roots].sort((a, b) => a.path.length - b.path.length);
  for (const r of roots) {
    const auth = await requireFoundationCapability({
      actor,
      capability: "root.use",
      resourceType: "root",
      resourceId: r.id,
      data: { osIsolation: true },
    });
    if (auth.ok) return r.path;
  }
  return null;
}

/**
 * B2/B4 integration: resolve a PTY start dir for a BROKERED actor without
 * realpath. `resolveTerminalStartDir` realpaths the cwd as the service account,
 * which cannot traverse a mapped user's 0700 home — so under isolation the
 * start dir must be resolved LEXICALLY against the actor's registered roots
 * (same policy as `resolveScopedFsPath`'s brokered branch), and the broker's
 * post-drop chdir enforces the real traversal as the mapped uid. Returns a
 * canonical absolute path contained in some registered root, or null (forbidden
 * / no default root). The caller still enforces `terminal.create` + `root.use`
 * on the resolved root, so this is containment-and-canonicalization only.
 */
async function resolveBrokeredStartDir(
  c: any,
  inputCwd: string | null,
): Promise<string | null> {
  if (!inputCwd) {
    // No explicit cwd ⇒ the actor's own default (home) root, never the service
    // account's HOME (B4 Codex #6).
    return brokeredDefaultRoot(c);
  }
  // Lexical canonicalization rejects any residual `..` segment / NUL and
  // requires an absolute path — never node's `resolve`, which would collapse
  // `/home/alice/../bob` into an escape.
  const canonical = canonicalizeLexical(inputCwd);
  if (!canonical) return null;
  const state = await getFoundationState();
  const candidates = matchGrantedRootCandidates(
    state.roots.map((r) => r.path),
    canonical,
  );
  if (candidates.length === 0) return null;
  // NOTE (Codex integrated #3): lexical matching proves the STRING is under a
  // granted root, not that the resolved directory is. A symlink the mapped user
  // owns inside their root can point elsewhere and the broker's post-drop chdir
  // follows it — as the mapped uid, bound by DAC. This is intentional and
  // consistent with the B4 containment scope (security-model.md): the hard
  // guarantee is CROSS-UID isolation; intra-uid root confinement is best-effort
  // (mount-namespace/chroot is 1.1 container work), and the user already has a
  // shell they can `cd` from. fs/git/search ops ARE symlink-confined (fs-helper
  // openat2 RESOLVE_NO_SYMLINKS); only the PTY start dir is DAC-bound.
  return canonical;
}

/**
 * Early actor-validity gate for the terminal-create path (Codex integrated
 * #1/#2). Enforces identity-conflict, disabled-wins, and — under isolation —
 * actor-source trust BEFORE cwd/root resolution, so a disabled or untrusted
 * actor is denied with the correct reason and audit attribution instead of
 * being masked by a later `forbidden_root`/`no_matching_root` path deny. Legacy
 * bypass short-circuits to the raw actor id with no DB gating (byte-identical to
 * pre-isolation behavior). The subsequent capability checks still enforce the
 * grant + bootstrap; this only fixes the precedence of the resource-independent
 * denials.
 */
function preflightTerminalActor(
  state: FoundationState,
  actor: DeckTermActor,
):
  | { ok: true; ownerId: string }
  | {
      ok: false;
      reason: "identity_conflict" | "user_disabled" | "actor_source_untrusted";
      message: string;
      auditOwnerId: string;
    } {
  if (isFoundationLegacyBypassEnabled()) {
    return { ok: true, ownerId: actor.id };
  }
  let canonical: { ownerId: string; user: FoundationUser | null };
  try {
    canonical = resolveCanonicalOwnerId(state, actor);
  } catch (err) {
    if (err instanceof IdentityConflictError) {
      return {
        ok: false,
        reason: "identity_conflict",
        message: "DeckTerm identity resolution conflict",
        auditOwnerId: actor.id,
      };
    }
    throw err;
  }
  if (canonical.user?.disabled) {
    return {
      ok: false,
      reason: "user_disabled",
      message: "DeckTerm account disabled",
      auditOwnerId: canonical.ownerId,
    };
  }
  if (
    isOsIsolationEnabled(process.env) &&
    !isTrustedActorSourceForIsolation(actor.source)
  ) {
    return {
      ok: false,
      reason: "actor_source_untrusted",
      message: "OS isolation denied",
      auditOwnerId: canonical.ownerId,
    };
  }
  return { ok: true, ownerId: canonical.ownerId };
}

/** Map an `FsExecError` from the executor to the HTTP response shape B4 routes
 *  return. Broker/transient failures are 503; a busy cap is 429; the rest map to
 *  the closest 4xx. Kept centralized so every fs route is consistent. */
function fsErrorResponse(c: any, err: unknown, fallbackMsg: string): Response {
  // A name or path longer than the file system takes (services/file-names.ts)
  // is the sender's mistake with one plain answer, whichever executor met it:
  // the plain path operations without isolation throw the system's own
  // ENAMETOOLONG, which is no FsExecError.
  if (isNameTooLongError(err))
    return c.json({ ...NAME_TOO_LONG_ANSWER }, 400);
  if (err instanceof FsExecError) {
    const map: Record<string, number> = {
      not_found: 404,
      too_large: 413,
      not_regular: 400,
      not_owner: 403,
      escape_denied: 403,
      exists: 409,
      permission: 403,
      bad_request: 400,
      isolation_busy: 429,
      broker_unavailable: 503,
      unsupported: 503,
      identity_changed: 409,
      io_error: 400,
      cwd_link_untrusted: 403,
    };
    const status = map[err.code] ?? 400;
    // A granted folder reached through a link another account could change
    // (slice I14, fix round 1): the sentence says what to do.
    if (err.code === "cwd_link_untrusted") {
      return c.json(
        {
          error: fallbackMsg,
          reason: BROKER_LINK_UNTRUSTED_REASON,
          message: BROKER_LINK_UNTRUSTED_MESSAGE,
        },
        403,
      );
    }
    return c.json({ error: fallbackMsg, reason: err.code }, status as any);
  }
  return c.json({ error: fallbackMsg }, 400);
}

async function getDefaultBrowseRoot(): Promise<string> {
  const roots = await getAllowedRealRoots();
  return roots[0] || resolve(DEFAULT_ALLOWED_ROOT || "/");
}

const detectGitWorktree = createGitWorktreeDetector({
  resolveAllowedPath,
  hold: hostHold,
});
const detectGitProjectRoot = createGitProjectRootDetector({
  resolveAllowedPath,
  hold: hostHold,
});

// Isolation plan slice I10 (round 2): the terminal list runs git as the
// service account in a terminal's folder; never for a brokered terminal (a
// mapped person's file work never runs as the service account, invariant
// 17). Its entry then has no worktree flag and no project root.
function terminalGitDetectors(brokered: boolean) {
  return brokered
    ? {}
    : {
        detectWorktree: detectGitWorktree,
        detectProjectRoot: detectGitProjectRoot,
      };
}

let accessVerifier: ReturnType<typeof cloudflareAccess> | undefined;
function getAccessVerifier() {
  return (accessVerifier ??= cloudflareAccess(
    CF_ACCESS_TEAM_NAME,
    CF_ACCESS_AUD.split(",")
      .map((aud) => aud.trim())
      .filter(Boolean),
  ));
}

// One-person tunnel mode: a request that named no person was refused (the
// gate in createWebApp, and the terminal socket below). One journal line a
// minute at most.
const noteTunnelRequestWithoutIdentity = createTunnelRefusalNote();

export async function authenticateWebSocketRequest(req: Request): Promise<{
  ok: boolean;
  status?: number;
  message?: string;
  ownerId: string;
  ownerEmail: string;
  actor?: DeckTermActor;
}> {
  // Company sign-in (slice O6, design 5.4): in OIDC mode the sign-in session
  // is the only way an upgrade gets an actor. No other actor source (Bearer,
  // Cloudflare, tunnel header, the development actor) is considered.
  if (oidcSignInConfig || oidcHttpGateBuilt) {
    return authenticateOidcWebSocket(req);
  }
  const bearer = /^Bearer\s+(\S+)$/i.exec(
    req.headers.get("authorization") || "",
  )?.[1];
  if (bearer && !CF_ACCESS_TEAM_NAME)
    return {
      ok: false,
      status: 401,
      message: "Bearer validation is not configured",
      ownerId: "",
      ownerEmail: "",
    };
  const jwt = bearer || req.headers.get("cf-access-jwt-assertion");
  if (CF_ACCESS_REQUIRED && !jwt) {
    return {
      ok: false,
      status: 401,
      message: "Unauthorized",
      ownerId: "",
      ownerEmail: "",
    };
  }

  // Holds the JWT payload in a mutable container rather than a captured
  // `let` binding: TS control-flow analysis does not track reassignment of
  // an outer `let` from inside a nested closure, so a direct `let` here
  // still type-checks as `null` after the closure runs.
  const accessPayloadHolder: { value: CloudflareAccessPayload | null } = {
    value: null,
  };
  if (jwt && CF_ACCESS_TEAM_NAME) {
    try {
      const mockContext = {
        req: {
          header: (name: string) =>
            name.toLowerCase() === "cf-access-jwt-assertion"
              ? jwt
              : req.headers.get(name),
        },
        text: (message: string, status: number) =>
          new Response(message, { status }),
        set: (key: string, value: CloudflareAccessPayload) => {
          if (key === "accessPayload") {
            accessPayloadHolder.value = value;
          }
        },
      };
      const middleware = getAccessVerifier();
      await middleware(mockContext as never, async () => {});
      if (
        !accessPayloadHolder.value ||
        !isCloudflareAudienceAllowed(
          accessPayloadHolder.value.aud,
          CF_ACCESS_AUD,
        )
      ) {
        return {
          ok: false,
          status: 401,
          message: "Unauthorized",
          ownerId: "",
          ownerEmail: "",
        };
      }
    } catch (err) {
      debug("WebSocket JWT verification failed:", err);
      return {
        ok: false,
        status: 401,
        message: "Unauthorized",
        ownerId: "",
        ownerEmail: "",
      };
    }
  }

  const actorResult = resolveActorFromAccessPayload({
    accessPayload: accessPayloadHolder.value,
    tunnelUserEmail: req.headers.get(TUNNEL_IDENTITY_HEADER),
    env: process.env,
  });
  if (!actorResult.ok) {
    if (actorResult.reason === TUNNEL_IDENTITY_REQUIRED_REASON)
      noteTunnelRequestWithoutIdentity();
    return {
      ok: false,
      status: actorResult.status,
      message: "Unauthorized",
      ownerId: "",
      ownerEmail: "",
    };
  }

  const namespacedActor = applyE2ERunActorNamespace({
    actor: actorResult.actor,
    cookieHeader: req.headers.get("cookie"),
    requestUrl: req.url,
    env: process.env,
  });
  if (!namespacedActor.ok) {
    return {
      ok: false,
      status: namespacedActor.status,
      message: "Forbidden",
      ownerId: "",
      ownerEmail: "",
    };
  }

  return {
    ok: true,
    ownerId: namespacedActor.actor.id,
    ownerEmail: namespacedActor.actor.email,
    actor: namespacedActor.actor,
  };
}

/**
 * Company sign-in (slice O6, design 5.4): the session cookie of the upgrade,
 * looked up as the HTTP gate looks it up (lookupSession: live, not revoked,
 * before both expiries, person enabled, same configuration). A waiting session
 * (no person yet) gets no socket. The actor carries the session's row id,
 * which the upgrade puts on the socket. The browser boundary's Origin check
 * has already run.
 */
async function authenticateOidcWebSocket(req: Request): Promise<{
  ok: boolean;
  status?: number;
  message?: string;
  ownerId: string;
  ownerEmail: string;
  actor?: DeckTermActor;
}> {
  const refused = (status: number, message: string) => ({
    ok: false,
    status,
    message,
    ownerId: "",
    ownerEmail: "",
  });
  const config = oidcSignInConfig;
  // A Bearer token is never a credential in this mode, not even beside a
  // good cookie.
  if (req.headers.get("authorization")) return refused(401, "signin_required");
  const handle = readSessionHandle(req.headers.get("cookie"));
  if (!config || !handle) return refused(401, "signin_required");
  const db = (await getFoundationState()).db;
  const check = lookupSession(db, handle, {
    now: oidcSocketClock(),
    fingerprint: config.fingerprint,
  });
  if (!check.ok) return refused(401, "signin_required");
  if (check.session.userId === null) return refused(403, "bootstrap_required");
  oidcSocketSessions ??= createSocketSessions({
    db,
    fingerprint: config.fingerprint,
    idleTimeoutMs: config.sessionIdleMinutes * 60 * 1000,
    clock: () => oidcSocketClock(),
  });
  const actor = oidcActorFromSession(check.session);
  return { ok: true, ownerId: actor.id, ownerEmail: actor.email, actor };
}

function appendScrollback(terminalId: string, data: string) {
  if (!data) return;
  const term = terminals.get(terminalId);
  if (!term) return;

  // B6 D-B6-1: output bytes are no longer persisted to terminal_events (the
  // per-chunk INSERT was the root cause of unbounded DB growth); the capped
  // in-memory scrollback below + tmux capture-pane are the replay sources.

  const chunks = data.split(/(?<=\n)/g);
  for (const chunk of chunks) {
    if (!chunk) continue;
    const bytes = Buffer.byteLength(chunk);
    term.scrollback.push(chunk);
    term.scrollbackChunkBytes.push(bytes);
    term.scrollbackBytes += bytes;
  }

  while (
    term.scrollback.length > SCROLLBACK_MAX_LINES ||
    term.scrollbackBytes > SCROLLBACK_MAX_BYTES
  ) {
    const removed = term.scrollback.shift();
    const removedBytes = term.scrollbackChunkBytes.shift();
    if (!removed) break;
    term.scrollbackBytes -= removedBytes ?? Buffer.byteLength(removed);
  }
}

function getScrollbackSnapshot(term: Terminal): string {
  return term.scrollback.join("");
}

class UnauthorizedRequestError extends Error {
  constructor(
    message = "Unauthorized",
    readonly status: 401 | 403 = 401,
    readonly reason:
      | "cloudflare_access_required"
      | "tunnel_identity_required"
      | "e2e_run_cookie_invalid"
      | "e2e_run_context_invalid"
      | "signin_required" = "cloudflare_access_required",
  ) {
    super(message);
    this.name = "UnauthorizedRequestError";
  }
}

function getCurrentActor(c: {
  get: (key: string) => CloudflareAccessPayload | undefined;
  req?: {
    header: (name: string) => string | undefined;
    url?: string;
  };
}): DeckTermActor {
  // Company sign-in (slice O5a): in OIDC mode the actor comes only from the
  // server-side session the gate looked up for this request; no Cloudflare
  // header, tunnel header or legacy development actor is considered.
  const oidcRequest = (c.get as (key: string) => unknown)("oidcRequest") as
    | OidcRequestState
    | undefined;
  if (oidcHttpGateBuilt || oidcRequest !== undefined) {
    if (!oidcRequest?.session) {
      throw new UnauthorizedRequestError("Unauthorized", 401, "signin_required");
    }
    return oidcActorFromSession(oidcRequest.session);
  }
  const actorResult = resolveActorFromAccessPayload({
    accessPayload: c.get("accessPayload") || null,
    tunnelUserEmail: c.req?.header(TUNNEL_IDENTITY_HEADER) ?? null,
    env: process.env,
  });
  if (!actorResult.ok) {
    throw new UnauthorizedRequestError(
      "Unauthorized",
      actorResult.status,
      actorResult.reason,
    );
  }
  const namespacedActor = applyE2ERunActorNamespace({
    actor: actorResult.actor,
    cookieHeader: c.req?.header("cookie") ?? null,
    requestUrl: c.req?.url,
    env: process.env,
  });
  if (!namespacedActor.ok) {
    throw new UnauthorizedRequestError(
      "Forbidden",
      namespacedActor.status,
      namespacedActor.reason,
    );
  }
  return namespacedActor.actor;
}

function getCurrentUser(c: {
  get: (key: string) => CloudflareAccessPayload | undefined;
}): {
  ownerId: string;
  ownerEmail: string;
  ownerSource: DeckTermActor["source"];
} {
  const actor = getCurrentActor(c);
  return {
    ownerId: actor.id,
    ownerEmail: actor.email,
    ownerSource: actor.source,
  };
}

/**
 * The person of this request, for the look at every /api request (the gate in
 * createWebApp). It reads and changes nothing, also for a login whose identity
 * row the routes' own lookup would bring up to date. Null for a request that
 * is nobody's here: without an identity, with an invalid test-run cookie,
 * claimed by two people, or of a login without a person. The routes have
 * their own answers for these.
 */
async function findRequestPerson(
  c: Parameters<typeof getCurrentActor>[0],
): Promise<FoundationUser | null> {
  try {
    const actor = getCurrentActor(c);
    const state = await getFoundationState();
    return findUserForActor(state.db, actor, process.env);
  } catch (error) {
    if (
      error instanceof UnauthorizedRequestError ||
      error instanceof IdentityConflictError
    ) {
      return null;
    }
    throw error;
  }
}

/**
 * For a route that can answer without asking who somebody is: a test-run
 * cookie that is not accepted is refused there too, with the error and the
 * answer of the other routes (app.onError: 403). A request without an identity
 * goes on.
 */
function refuseInvalidTestRun(c: Parameters<typeof getCurrentActor>[0]): void {
  try {
    getCurrentActor(c);
  } catch (error) {
    if (error instanceof UnauthorizedRequestError && error.status === 401) return;
    throw error;
  }
}

async function requirePushNotificationUser(c: {
  get: (key: string) => CloudflareAccessPayload | undefined;
  req?: {
    header: (name: string) => string | undefined;
    url?: string;
  };
}): Promise<
  | { ok: true; state: FoundationState; userId: string }
  | { ok: false; status: 403; reason: string }
> {
  const actor = getCurrentActor(c);
  // An e2e run's actor resolves to the host's own user below (its identity
  // is the legacy one), after which the run prefix is gone: refuse it first,
  // so a test never registers a device for real alerts.
  if (getE2ERunIdFromActorId(actor.id)) {
    return { ok: false, status: 403, reason: "e2e_run_actor" };
  }
  const state = await getFoundationState();
  try {
    const canonical = resolveCanonicalOwnerId(state, actor);
    if (!canonical.user) {
      return { ok: false, status: 403, reason: "known_user_required" };
    }
    if (canonical.user.disabled) {
      return { ok: false, status: 403, reason: "user_disabled" };
    }
    return { ok: true, state, userId: canonical.ownerId };
  } catch (error) {
    if (error instanceof IdentityConflictError) {
      return { ok: false, status: 403, reason: "identity_conflict" };
    }
    throw error;
  }
}

async function getFoundationStatus(
  c: {
    get: (key: string) => CloudflareAccessPayload | undefined;
  },
  // The rule GET /api/settings/env-info uses too (actorSetupPathVisibility):
  // exact root paths only for the roots the actor may browse.
  { visibility }: { visibility: PathVisibility },
) {
  const actor = getCurrentActor(c);
  const state = await getFoundationState();
  // B3-S3: exposes the resolved canonical role/disabled state for the admin
  // UI's gate (plan §7 Codex #15). Status is informational, so an
  // IdentityConflictError (self-heal collision) reports null rather than
  // failing the whole endpoint — the conflict itself is fail-closed on every
  // capability-checking path, this is just "do we know who you are yet."
  let user: { id: string; role: FoundationUserRole; disabled: boolean } | null =
    null;
  let identityConflict = false;
  try {
    const canonical = resolveCanonicalOwnerId(state, actor);
    if (canonical.user) {
      user = {
        id: canonical.user.id,
        role: canonical.user.role,
        disabled: canonical.user.disabled,
      };
    }
  } catch (err) {
    if (!(err instanceof IdentityConflictError)) throw err;
    identityConflict = true;
  }
  // A verified Cloudflare Access sign-in that found no person
  // (services/account-notice.ts): the page shows the caller their own ID to
  // send to the owner. Absent in every other state.
  const notInvited = needsAccountNotice({
    actorSource: actor.source,
    legacyBypass: isFoundationLegacyBypassEnabled(),
    edgeTunnel: isEdgeProtectedTunnelMode(process.env),
    bootstrapped: state.bootstrap.bootstrapped,
    identityConflict,
    user,
  });
  return {
    runtime: {
      environment:
        process.env.DECKTERM_RUNTIME_ENV ||
        process.env.NODE_ENV ||
        "production",
      backendMode: getBackendMode(),
      // The port this server is bound to (installer plan slice 5); the
      // configured value only before binding (an app built without a server).
      port: (() => {
        const bound = getBoundRuntime();
        return bound ? String(bound.port) : process.env.PORT || "4174";
      })(),
      // Slice I12: what does not work in this mode, for everyone (each
      // person's buttons read it); empty with per-user isolation off. The
      // deny functions read the same list (services/isolation-surfaces.ts).
      unavailableSurfaces: listUnavailableSurfaces(
        isOsIsolationEnabled(process.env),
      ),
      // DECKTERM_INSTANCE_NAME, checked (startup-config.ts readInstanceName):
      // the toolbar label and the tab title. Here and not in /api/health, which
      // is answered without sign-in: this answer sits behind the sign-in
      // wherever DeckTerm has one. No field when unset.
      ...(() => {
        const { name } = readInstanceName(process.env);
        return name ? { instanceName: name } : {};
      })(),
    },
    auth: {
      // Company sign-in (slice O5a): the session row id stays on the server.
      actor: { ...actor, sessionId: undefined },
      user,
      // Whether this caller may change things in Setup: the same decision
      // as the onboarding gate (decideSetupAccess), so the page's "Open
      // Setup" button follows the server, also under the legacy bypass or
      // edge-tunnel mode where `user` can be null.
      maySetup: decideSetupAccess(setupAccessFacts(state, actor).facts).allow,
      cloudflareAccessRequired: CF_ACCESS_REQUIRED,
      cloudflareAccessTeamConfigured: Boolean(CF_ACCESS_TEAM_NAME),
      cloudflareAccessAudienceConfigured: Boolean(CF_ACCESS_AUD),
      ...(notInvited ? { notInvited: true } : {}),
    },
    bootstrap: {
      bootstrapped: state.bootstrap.bootstrapped,
      mode: state.bootstrap.mode,
      // Never to a signed-in person without an account (account-notice.ts).
      expectedEmail: statusExpectedEmail(state.bootstrap.expectedEmail, notInvited),
      // Path only (the token file itself is 0600): lets the Setup panel tell
      // a first-time operator where the one-time token lives.
      // Company sign-in (slice O5b): never to a signed-in person waiting
      // for bootstrap; the token is pasted, its folder stays on the server.
      tokenPath:
        state.bootstrap.bootstrapped || actor.source === "oidc"
          ? null
          : state.bootstrap.tokenPath,
      // When the token in that file stops working (read from the file's
      // time, so a renewal by scripts/setup-token.ts shows at once). Never
      // the token itself.
      tokenExpiresAt:
        state.bootstrap.bootstrapped || !state.bootstrap.tokenPath
          ? null
          : await bootstrapTokenExpiresAt(
              state.bootstrap.tokenPath,
              process.env,
            ),
    },
    roots: statusRoots(
      state.roots.map((root) => ({
        id: root.id,
        name: root.name,
        path: root.path,
        status: root.status,
        warning: root.warning,
      })),
      visibility,
      [
        { path: DECKTERM_STATE_DIR, label: "[state dir]" },
        { path: process.env.HOME || "", label: "[home]" },
      ],
    ),
    // Settings, Users (slice U1): whether per-user isolation is on, so the
    // page shows the Unix account links. Only for an enabled owner, the one
    // person who manages them; everyone else's answer is unchanged.
    ...(user && user.role === "owner" && !user.disabled
      ? { isolation: { enabled: isOsIsolationEnabled(process.env) } }
      : {}),
  };
}

function getBackendMode(): "tmux" | "raw" {
  return terminalBackend.mode;
}

function getTerminalSocketStats(
  term: Terminal,
  requestingClientId?: string | null,
) {
  const sockets = terminalSockets.get(term.id);
  let activeConnectionCount = 0;
  let hasForeignConnection = false;

  if (sockets) {
    for (const socket of sockets) {
      if (socket.readyState !== 1) continue;
      activeConnectionCount++;
      const socketClientId =
        socket.data.type === "terminal" ? socket.data.clientId : null;
      if (
        socketClientId &&
        requestingClientId &&
        socketClientId === requestingClientId
      ) {
        continue;
      }
      if (activeConnectionCount > 0) {
        hasForeignConnection = true;
      }
    }
  }

  return { activeConnectionCount, hasForeignConnection };
}

function supportsLinkedView(term: Terminal): boolean {
  return supportsTerminalLinkedView({
    tmuxBackend: TMUX_BACKEND,
    sessionName: term.sessionName,
  });
}

function serializeTerminal(term: Terminal, requestingClientId?: string | null) {
  const socketStats = getTerminalSocketStats(term, requestingClientId);
  return {
    id: term.id,
    cols: term.cols,
    rows: term.rows,
    cwd: shownTerminalCwd(term),
    createdAt: term.createdAt,
    running: term.running,
    lastExitCode: term.lastExitCode,
    agentName: term.agentName,
    agentState: term.agentState,
    // Program-controlled text, cleaned (agent-title.ts); the page shows it as
    // text in place of the folder name.
    agentTitle: (term.agentName && term.agentTitle) || null,
    agentTurnCompletedAt: term.agentTurnCompletedAt,
    ...serializeAgentStatusRecord(term.agentStatusRecord),
    attachedOperator: term.attachedOperator ?? null,
    recentTools: term.recentTools,
    attention: term.attention.attention,
    progress: term.attention.progress,
    lastActivityAt: Math.max(term.lastActivityAt, term.lastOutputAt || 0),
    backendMode: getBackendMode(),
    supportsLinkedView: supportsLinkedView(term),
    sharedSessionKey: term.sessionName || null,
    activeConnectionCount: socketStats.activeConnectionCount,
    hasForeignConnection: socketStats.hasForeignConnection,
    terminationScheduledAt: term.terminationScheduledAt || null,
    active: true,
    status: "active" as const,
    sessionStatus: "active" as const,
  };
}

function parseSessionTimestamp(timestamp: string): number {
  const millis = Date.parse(timestamp);
  return Number.isFinite(millis) ? millis : 0;
}

function getRecordedSessionCatalogStatus(
  session: RecordedTerminalSession,
): "detached" | "inactive" {
  return session.status === "active" ? "detached" : "inactive";
}

// S3 (operator decision): ended rows with valid resume data are listed even
// past the ended-row cap (DECKTERM_TERMINAL_LIST_ENDED_LIMIT), newest end
// first, at most this many, in addition to the normal listing.
const RESUMABLE_LIST_LIMIT = 50;
// Candidates read to find them (a tampered row is a candidate, not listed).
const RESUMABLE_CANDIDATE_LIMIT = 4 * RESUMABLE_LIST_LIMIT;

// The sessions GET /api/terminals lists for an owner: the normal listing
// (live rows + the newest ended rows) plus the newest resumable ended rows,
// in the normal listing's order (created_at, newest first).
function listCatalogSessions(
  db: FoundationState["db"],
  ownerId: string,
): RecordedTerminalSession[] {
  const listed = listTerminalSessionsForActor(db, ownerId, {
    endedLimit: TERMINAL_LIST_ENDED_LIMIT,
  });
  const ids = new Set(listed.map((row) => row.id));
  const extra = listResumableEndedSessionsForActor(
    db,
    ownerId,
    RESUMABLE_CANDIDATE_LIMIT,
  )
    .filter(
      (row) =>
        planAgentResume({
          agentName: row.agentName,
          agentSessionId: row.agentSessionId,
          agentCwd: row.agentCwd,
        }).ok,
    )
    .slice(0, RESUMABLE_LIST_LIMIT)
    .filter((row) => !ids.has(row.id));
  if (extra.length === 0) return listed;
  return [...listed, ...extra].sort((a, b) =>
    a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0,
  );
}

// S3: what a Resume tap on this ENDED row would reopen, or null.
type AgentResumeSummary = {
  agent: "claude" | "codex";
  mode: "exact" | "last" | "pick";
  cwd: string;
};

// Design 6: another resumable or live Codex row of this owner in the same
// agent folder makes `codex resume --last` ambiguous, so that row opens
// Codex's own picker instead. Asked per row against the WHOLE table (an
// indexed lookup), not the capped catalog: a resumable row the listing no
// longer shows still counts.
function codexFolderShared(
  db: FoundationState["db"],
  ownerId: string,
  session: RecordedTerminalSession,
): boolean {
  if (session.agentName !== "codex" || !session.agentCwd) return false;
  const cwd = session.agentCwd;
  const handoffUntil = codexResumeHandoffs.get(codexHandoffKey(ownerId, cwd));
  if (handoffUntil !== undefined) {
    if (handoffUntil > Date.now()) return true;
    codexResumeHandoffs.delete(codexHandoffKey(ownerId, cwd));
  }
  for (const term of terminals.values()) {
    if (
      term.id !== session.id &&
      term.ownerId === ownerId &&
      term.agentName === "codex" &&
      shownTerminalCwd(term) === cwd
    ) {
      return true;
    }
  }
  return listCodexAgentRowsInFolder(db, ownerId, cwd, session.id).some(
    (row) =>
      row.status !== "ended" ||
      planAgentResume({
        agentName: row.agentName,
        agentSessionId: row.agentSessionId,
        agentCwd: row.agentCwd,
      }).ok,
  );
}

function decideAgentResume(
  db: FoundationState["db"],
  ownerId: string,
  session: RecordedTerminalSession,
): AgentResumeDecision {
  return planAgentResume(
    {
      agentName: session.agentName,
      agentSessionId: session.agentSessionId,
      agentCwd: session.agentCwd,
    },
    { codexCwdShared: codexFolderShared(db, ownerId, session) },
  );
}

function summarizeAgentResume(
  db: FoundationState["db"],
  ownerId: string,
  session: RecordedTerminalSession,
): AgentResumeSummary | null {
  if (session.status !== "ended" || terminals.has(session.id)) return null;
  const decision = decideAgentResume(db, ownerId, session);
  if (!decision.ok) return null;
  const { agent, mode, cwd } = decision.plan;
  return { agent, mode, cwd };
}

function serializeRecordedTerminalSession(
  db: Database,
  session: RecordedTerminalSession,
  { resume = null }: { resume?: AgentResumeSummary | null } = {},
) {
  const status = getRecordedSessionCatalogStatus(session);
  const sharedSessionKey =
    TMUX_BACKEND && session.status === "active"
      ? tmuxSessionNameOf(db, session.id)
      : null;

  return {
    id: session.id,
    cols: 120,
    rows: 30,
    cwd: session.cwd,
    createdAt: parseSessionTimestamp(session.createdAt),
    updatedAt: session.updatedAt,
    endedAt: session.endedAt,
    terminationScheduledAt: session.terminationScheduledAt
      ? parseSessionTimestamp(session.terminationScheduledAt)
      : null,
    running: false,
    lastExitCode: session.status === "ended" ? 0 : null,
    agentName: null,
    agentState: null,
    agentTitle: null,
    agentStatus: null,
    agentStatusRule: null,
    agentStatusChangedAt: null,
    agentRulesVersion: null,
    agentStatusReported: null,
    agentStatusKind: null,
    backendMode: getBackendMode(),
    supportsLinkedView: Boolean(TMUX_BACKEND && sharedSessionKey),
    sharedSessionKey,
    activeConnectionCount: 0,
    hasForeignConnection: false,
    active: false,
    status,
    sessionStatus: session.status,
    resume,
  };
}

function getTerminalCreationError(ownerId: string) {
  const rateVerdict = rateLimitState.canCreate(ownerId);
  if (rateVerdict === "global_limit") {
    return {
      status: 429 as const,
      body: { error: "Server is busy creating terminals. Try again later." },
    };
  }
  if (rateVerdict === "user_limit") {
    return {
      status: 429 as const,
      body: { error: "Rate limit exceeded. Try again later." },
    };
  }

  const userTerminals = Array.from(terminals.values()).filter(
    (t) => t.ownerId === ownerId,
  );
  // The `error` sentences stay as they were (the page and clients match
  // them); the body also says which cap was hit and what to do (limits S11).
  if (userTerminals.length >= MAX_TERMINALS_PER_USER) {
    return {
      status: 429 as const,
      body: terminalCapRefusal("per_person", MAX_TERMINALS_PER_USER),
    };
  }

  if (terminals.size >= MAX_TERMINALS) {
    return {
      status: 429 as const,
      body: terminalCapRefusal("server", MAX_TERMINALS),
    };
  }

  return null;
}

function getTerminalSockets(id: string): Set<ServerWebSocket<WsData>> {
  const existing = terminalSockets.get(id);
  if (existing) return existing;
  const sockets = new Set<ServerWebSocket<WsData>>();
  terminalSockets.set(id, sockets);
  return sockets;
}

function getForeignSessionSockets(
  sessionName: string | undefined,
  requestingClientId: string | null,
): Array<ServerWebSocket<WsData>> {
  if (!sessionName || !requestingClientId) return [];

  const foreignSockets: Array<ServerWebSocket<WsData>> = [];
  for (const term of terminals.values()) {
    if (term.sessionName !== sessionName) continue;
    const sockets = terminalSockets.get(term.id);
    if (!sockets) continue;
    for (const socket of sockets) {
      if (socket.readyState !== 1 || socket.data.type !== "terminal") continue;
      if (
        !socket.data.clientId ||
        socket.data.clientId === requestingClientId
      ) {
        continue;
      }
      foreignSockets.push(socket);
    }
  }

  return foreignSockets;
}

function handoffTmuxSession(
  sessionName: string | undefined,
  requestingClientId: string | null,
): void {
  const foreignSockets = getForeignSessionSockets(
    sessionName,
    requestingClientId,
  );
  if (foreignSockets.length === 0) return;

  for (const socket of foreignSockets) {
    try {
      socket.send(
        JSON.stringify({
          type: "session_handoff",
          sessionName,
        }),
      );
    } catch {
      // ignore
    }

    setTimeout(() => {
      try {
        socket.close();
      } catch {
        // ignore
      }
    }, 25);
  }
}

function broadcastTerminalOutput(id: string, data: string) {
  const sockets = terminalSockets.get(id);
  if (!sockets || sockets.size === 0) return;
  if (DEBUG) debug(`PTY ${id} data (${data.length} bytes)`);
  // Hot path: serialise the v2 envelope at most once per chunk, not per socket.
  let v2Frame: string | null = null;
  for (const ws of sockets) {
    const reconnectState = socketReconnectState.get(ws);
    if (reconnectState?.pendingReady || reconnectState?.replaying) {
      continue;
    }
    try {
      let outcome: ReturnType<typeof sendTerminalOutput>;
      if (ws.data.type === "terminal" && ws.data.protocol === "v2") {
        v2Frame ??= JSON.stringify({
          type: "terminal_event",
          kind: "output",
          data,
        });
        outcome = sendOutputEnvelope(ws, v2Frame);
      } else {
        outcome = sendTerminalOutput(ws, data);
      }
      // Limits S11: a socket that cannot keep up is closed (1013) instead of
      // queueing without bound or dropping frames silently; the page
      // reconnects and the reconnect redraws the screen.
      if (outcome === "overflow") {
        console.warn(
          `[ws] terminal ${id}: a client fell more than its output limit behind; closed it (${OUTPUT_OVERFLOW_CLOSE_CODE}) so it reconnects and redraws`,
        );
      }
    } catch {
      // WebSocket closed
    }
  }
}

async function ensureBashIntegrationRc(): Promise<string> {
  if (bashIntegrationRcPathPromise) return bashIntegrationRcPathPromise;

  bashIntegrationRcPathPromise = (async () => {
    const rcContents = buildBashIntegrationRcContents();
    // Content-addressed, so another DeckTerm version on this host never
    // rewrites the rc this process's shells read; written to a temp name and
    // renamed so a starting shell never reads a half-written file.
    const rcPath = bashIntegrationRcPath(rcContents);
    const tmpPath = `${rcPath}.${process.pid}.tmp`;
    await Bun.write(tmpPath, rcContents);
    await rename(tmpPath, rcPath);
    return rcPath;
  })();

  return bashIntegrationRcPathPromise;
}

async function resolveShellCommand(): Promise<string[]> {
  const shell = process.env.SHELL || "/bin/bash";
  const isBashShell = basename(shell) === "bash";
  const bashRcPath = isBashShell ? await ensureBashIntegrationRc() : null;
  return bashRcPath && isBashShell
    ? [shell, "--rcfile", bashRcPath, "-i"]
    : [shell, "-il"];
}

function logTerminalEnvironmentRefusal(err: unknown) {
  const detail =
    err instanceof TmuxEnvironmentUnverifiedError ? err.detail : String(err);
  console.error(
    `[tmux] environment: refused a new terminal, environment unverified (${detail})`,
  );
}

// The text decoder of each terminal handle's output (one attach client or
// shell): a character the terminal hands over in two reads is decoded whole
// (services/terminal-output-decoder.ts). A re-attach makes a new handle, so
// its stream starts with a fresh decoder; flushTerminalOutput ends one.
const terminalOutputDecoders = new WeakMap<
  BunTerminalInstance,
  TerminalOutputDecoder
>();

function handleTerminalOutputText(id: string, text: string) {
  if (!text) return;
  const terminalState = terminals.get(id);
  if (terminalState) {
    processShellIntegrationChunk(terminalState, text);
    // A tmux terminal's markers and notification escapes are in its
    // pipe log: read it soon (services/output-pipe-read.ts).
    if (TMUX_BACKEND && terminalState.tmuxPipePath) {
      outputPipeReads.schedule(terminalState);
    }
  }
}

function createTerminalHandle(id: string, cols: number, rows: number) {
  const decoder = createTerminalOutputDecoder();
  const terminal = new BunTerminal({
    cols,
    rows,
    data(_term, data) {
      handleTerminalOutputText(id, decoder.decode(data));
    },
  });
  terminalOutputDecoders.set(terminal, decoder);
  return terminal;
}

/**
 * The handle's output has ended (its program exited): what the decoder still
 * held, an unfinished last character, is shown as it was before (U+FFFD).
 * Nothing in the usual case.
 */
function flushTerminalOutput(id: string, terminal: BunTerminalInstance) {
  const decoder = terminalOutputDecoders.get(terminal);
  if (!decoder) return;
  terminalOutputDecoders.delete(terminal);
  handleTerminalOutputText(id, decoder.flush());
}

// Restart/session lifecycle (backlog P1, release a006ae6 incident): once a
// shutdown begins, terminal-exit callbacks must not persist status=ended —
// killing our tmux attach clients merely detaches from sessions that survive
// the restart, and a timing-dependent async DB write here is exactly what
// falsely ended live sessions. Truth about tmux liveness is re-established by
// reconcileSessionsOnStartup/recoverTmuxSessions on the next boot.
let shutdownInProgress = false;

/** WebSocket close code 1012 ("Service Restart"): the server is restarting
 *  and the page should reconnect at once (web/reconnect-classify.js). */
export const SERVER_RESTART_CLOSE_CODE = 1012;
const SERVER_RESTART_CLOSE_REASON = "server restarting";

/** Database writes queued in promise chains (the session catalogue, audit
 *  rows, agent resume rows, task transitions). A graceful stop waits for
 *  them, within its bound. */
const pendingShutdownWrites = new Set<Promise<unknown>>();
function trackShutdownWrite<T>(promise: Promise<T>): Promise<T> {
  pendingShutdownWrites.add(promise);
  promise.then(
    () => pendingShutdownWrites.delete(promise),
    () => pendingShutdownWrites.delete(promise),
  );
  return promise;
}

/** Closes every open terminal socket with "server restarting"; returns how
 *  many were open. */
function closeTerminalSocketsForRestart(): number {
  let count = 0;
  for (const sockets of terminalSockets.values()) {
    for (const ws of [...sockets]) {
      try {
        ws.close(SERVER_RESTART_CLOSE_CODE, SERVER_RESTART_CLOSE_REASON);
        count++;
      } catch {
        // Already closing.
      }
    }
  }
  return count;
}

/**
 * Waits until every connection has closed and every queued write has
 * settled, or `graceMs` has passed, whichever is first. Resolves with a
 * plain phrase for the shutdown line.
 */
async function drainForShutdown(
  pendingRequests: () => number,
  graceMs: number,
): Promise<string> {
  // Requests in flight: Bun's own count. (The promise of server.stop() is
  // not awaited: a closed WebSocket can keep it pending well past the last
  // request, as backend/brokered-attach-exit.test.ts notes.)
  const requestsDone = (async () => {
    while (pendingRequests() > 0) await Bun.sleep(25);
  })();
  const writesSettled = (async () => {
    // A write queued behind another (agent resume rows) joins the set while
    // the first settles; a few rounds pick those up.
    for (let round = 0; round < 10 && pendingShutdownWrites.size > 0; round++) {
      await Promise.allSettled([...pendingShutdownWrites]);
    }
  })();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<string>((resolve) => {
    timer = setTimeout(
      () =>
        resolve(
          `stopped waiting after ${graceMs} ms (${pendingShutdownWrites.size} write(s) still queued)`,
        ),
      graceMs,
    );
  });
  try {
    return await Promise.race([
      Promise.all([requestsDone, writesSettled]).then(
        () => "requests and writes in flight finished",
      ),
      timedOut,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function closeTerminalSockets(
  id: string,
  message?: string,
  close?: { code: number; reason: string },
) {
  const sockets = terminalSockets.get(id);
  if (!sockets) return;
  for (const ws of sockets) {
    try {
      if (message) ws.send(message);
      ws.close(close?.code, close?.reason);
    } catch {
      // ignore
    }
  }
}

function removeTerminalState(id: string) {
  const terminal = terminals.get(id);
  if (terminal) {
    clearAgentRespondingTimer(terminal);
  }
  terminals.delete(id);
  terminalSockets.delete(id);
  agentTitleSignal.forget(id);
  if (terminal) outputPipeReads.cancel(terminal);
  // The person's other pages refresh their session list on this signal
  // (speed R3): a session closed here disappears there without a poll.
  if (terminal) agentsChangedCoalescer.notify(terminal.ownerId);
}

function hasOtherTerminalForSession(
  sessionName: string,
  excludedTerminalId?: string,
): boolean {
  for (const term of terminals.values()) {
    if (term.sessionName !== sessionName) continue;
    if (excludedTerminalId && term.id === excludedTerminalId) continue;
    return true;
  }
  return false;
}

async function killTmuxSessionIfLast(
  sessionName: string | undefined,
  excludedTerminalId?: string,
  // Brokered terminals kill through their per-uid backend (design §5); legacy
  // uses the shared tmux backend.
  backendOverride?: TerminalBackend,
) {
  const backend = backendOverride ?? tmuxTerminalBackend;
  if (!TMUX_BACKEND || !backend || !sessionName) return false;
  if (hasOtherTerminalForSession(sessionName, excludedTerminalId)) {
    debug(
      `[tmux] Preserving shared session ${sessionName} for other attached DeckTerm views`,
    );
    return false;
  }

  debug(`[tmux] Killing session ${sessionName}`);
  try {
    await backend.kill(sessionName);
  } catch (err) {
    logFailure("tmux", `kill-session failed for ${sessionName}`, err);
    return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Ending a terminal session.
//
// A session is recorded in three places: its row, the tmux session (or the
// process) and the terminal this process holds. endTerminalSession stops it
// first, and only a proven stop (services/session-stop.ts) ends the row and
// takes the terminal down. A stop that is not proven changes nothing, so the
// session stays visible and can be ended again, with or without a terminal
// attached to it in this process.
// ---------------------------------------------------------------------------

type TerminalEndResult =
  /** kept_for_view: another terminal uses the tmux session, which goes on. */
  | { ok: true; outcome: "stopped" | "already_gone" | "kept_for_view" }
  /** mayStop said no: nothing was stopped and nothing changed. */
  | { ok: false; reason: "not_wanted" }
  /** Not proven: the row, the terminal and its sockets are as they were. */
  | {
      ok: false;
      reason: "session_stop_failed";
      /** revocation_unproven: the row is kept until all programs of a person
       *  whose access is taken away are proven stopped (stopAndRecordEnd). */
      detail: SessionStopFailure | "revocation_unproven";
      error?: unknown;
    }
  /** The row could not be written; the terminal is as it was. `outcome`: what
   *  had become of the session. A stopped one is found gone by the next end,
   *  which then only writes the row. */
  | {
      ok: false;
      reason: "end_not_recorded";
      outcome: "stopped" | "already_gone" | "kept_for_view";
      error: unknown;
    };

type TerminalEndOptions = {
  /** Asked right before the stop: false leaves the session as it is. */
  mayStop?: () => boolean;
  /** Sent to the terminal's sockets, once it has ended, before they close. */
  socketMessage?: string;
  /** The person closed it: nothing is kept to resume. */
  closedByItsPerson?: boolean;
};

/** The longest one stop can take: the stop itself, then the question whether
 *  the session is still there (two requests in a person's own server). */
const LONGEST_STOP_MS =
  SESSION_STOP_LIMITS.helperStopMs + 2 * SESSION_STOP_LIMITS.livenessMs;

/** `limits`: of one stop. `waitAheadMs`: how long an end waits for what has to
 *  finish before it (a restore of the session, another end of the same tmux
 *  session), all together: one stop at its longest. `now`: the clock that
 *  paces the automatic ends that failed. */
type SessionEndSeams = {
  limits: Partial<SessionStopLimits>;
  waitAheadMs: number;
  now: () => number;
};
const SESSION_END_DEFAULTS: SessionEndSeams = {
  limits: {},
  waitAheadMs: LONGEST_STOP_MS,
  now: Date.now,
};
let sessionEndSeams = SESSION_END_DEFAULTS;
/** For tests: short limits, so that no test waits for a real one. Without an
 *  argument the real ones are back. */
export function setSessionEndSeamsForTests(seams: Partial<SessionEndSeams> = {}): void {
  sessionEndSeams = { ...SESSION_END_DEFAULTS, ...seams };
}

/** The end that runs for a terminal id. Never rejects, and always settles:
 *  each wait in it has a limit. */
const terminalEnds = new Map<string, Promise<TerminalEndResult>>();
/** Per tmux session name, the last end in line. Ends of one session run one
 *  after another: a terminal and its linked view that are closed together
 *  would otherwise each see the other one and leave the session running. */
const sessionEndLines = new Map<string, Promise<void>>();

/** What an exit of this terminal has to wait for; null when nothing runs. */
function runningEndOf(id: string, sessionName?: string): Promise<unknown> | null {
  const own = terminalEnds.get(id);
  const line = sessionName ? sessionEndLines.get(sessionName) : undefined;
  return own || line ? Promise.all([own, line]) : null;
}

/** Joins the line of a session. Resolves with the function that leaves it, or
 *  with null when those ahead took longer than `ms` (the place is given up). */
async function takeSessionTurn(
  sessionName: string,
  ms: number,
): Promise<(() => void) | null> {
  const ahead = sessionEndLines.get(sessionName);
  let leave!: () => void;
  const own = new Promise<void>((resolve) => {
    leave = resolve;
  });
  const line = ahead ? ahead.then(() => own) : own;
  sessionEndLines.set(sessionName, line);
  void line.then(() => {
    if (sessionEndLines.get(sessionName) === line) sessionEndLines.delete(sessionName);
  });
  if (ahead && !(await runWithDeadline(() => ahead, ms)).ok) {
    leave();
    return null;
  }
  return leave;
}

/** Ends one terminal session, whoever asks. A second end of an id joins the
 *  one that runs, unless that one turned out not to be wanted. */
async function endTerminalSession(
  id: string,
  options: TerminalEndOptions = {},
): Promise<TerminalEndResult> {
  for (let running = terminalEnds.get(id); running; running = terminalEnds.get(id)) {
    const result = await running;
    if (!result.ok && result.reason === "not_wanted") continue;
    if (result.ok && options.closedByItsPerson) {
      dropAgentResume((await getFoundationState()).db, id);
    }
    return result;
  }
  const end: Promise<TerminalEndResult> = runTerminalEnd(id, options)
    .catch(
      (error): TerminalEndResult => ({
        ok: false,
        reason: "session_stop_failed",
        detail: "unknown",
        error,
      }),
    )
    .finally(() => terminalEnds.delete(id));
  terminalEnds.set(id, end);
  return end;
}

async function runTerminalEnd(
  id: string,
  options: TerminalEndOptions,
): Promise<TerminalEndResult> {
  const waitUntil = Date.now() + sessionEndSeams.waitAheadMs;
  const state = await getFoundationState();
  // No wait changes this answer, and running out of one must not hide it.
  const held = refusedWhileHeld(state, id, options);
  if (held) return held;
  const tooLate = (): TerminalEndResult =>
    refusedWhileHeld(state, id, options) ?? {
      ok: false,
      reason: "session_stop_failed",
      detail: "no_answer",
    };
  // A restore under way may still attach a terminal. No new one starts while
  // this end runs (restoreRecordedTmuxSession).
  const restore = tmuxRestoreFlights.get(id);
  if (restore) {
    const waited = await runWithDeadline(() => restore, waitUntil - Date.now());
    if (!waited.ok && waited.timedOut) return tooLate();
  }
  const sessionName = tmuxSessionNameOf(state.db, id);
  const leaveLine = await takeSessionTurn(sessionName, waitUntil - Date.now());
  if (!leaveLine) return tooLate();
  try {
    return await stopAndRecordEnd(state, id, sessionName, options);
  } finally {
    leaveLine();
  }
}

/** The tmux session of each terminal that was taken down before its session
 *  was proven stopped (takeAwayTerminal). An id is forgotten where its row
 *  ends (markTerminalSessionEnded). */
const takenDownSessionNames = new Map<string, string>();

/** The tmux session a terminal uses. A linked view uses its source's: its
 *  record names it, else the terminal attached to it does, also after that
 *  was taken down. A name made from a view's own id would be a session that
 *  never existed. */
function tmuxSessionNameOf(db: Database, id: string): string {
  return (
    getLinkedViewRecord(db, id)?.tmuxSessionName ??
    takenDownSessionNames.get(id) ??
    terminals.get(id)?.sessionName ??
    buildTmuxSessionName({ namespace: TMUX_SESSION_NAMESPACE, terminalId: id })
  );
}

/** Whether a terminal shows the session of another one. */
function isLinkedView(db: Database, id: string): boolean {
  const ownName = buildTmuxSessionName({
    namespace: TMUX_SESSION_NAMESPACE,
    terminalId: id,
  });
  return tmuxSessionNameOf(db, id) !== ownName;
}

async function stopAndRecordEnd(
  state: FoundationState,
  id: string,
  sessionName: string,
  options: TerminalEndOptions,
): Promise<TerminalEndResult> {
  const term = terminals.get(id);
  const row = getTerminalSession(state.db, id);
  if (!term && row?.status !== "active") {
    // It ended while this end waited. An end that is no longer wanted then
    // changes nothing: a tab that was opened again keeps its resume data.
    if (options.mayStop && !options.mayStop()) return { ok: false, reason: "not_wanted" };
    if (options.closedByItsPerson) dropAgentResume(state.db, id);
    return { ok: true, outcome: "already_gone" };
  }

  const personsServer =
    sessionStopKind(state, id) === "person_server" ? personsTmuxServer(state.db, id) : null;
  // The result of the stop does not carry why it failed.
  let error: unknown;
  const heldBefore = refusedWhileHeld(state, id, options);
  if (heldBefore) return heldBefore;
  const target = sessionStopTarget(state, id, sessionName, personsServer, (err) => {
    error = err;
  });
  const stop = await stopSession(target, {
    mayStop: options.mayStop,
    limits: sessionEndSeams.limits,
  });
  if (stop.outcome === "not_wanted") return { ok: false, reason: "not_wanted" };
  // Nothing is awaited from here to the row.
  if (!openOrActiveTerminal(state, id)) {
    // Whoever took the person's access away has ended it, on their own proof.
    if (options.closedByItsPerson) dropAgentResume(state.db, id);
    return { ok: true, outcome: "already_gone" };
  }
  // The person's access may have been taken away while the stop ran, or the
  // person linked to another account. The first says what will end the row, so
  // it comes first. The second takes the worth from whatever was answered as
  // the old account; for a session kept for another view nobody was asked.
  const heldMeanwhile = refusedWhileHeld(state, id, options);
  if (heldMeanwhile) return heldMeanwhile;
  if (
    target.kind === "person_server" &&
    stop.outcome !== "kept_for_view" &&
    !personsServer?.stillTheirs()
  ) {
    return { ok: false, reason: "session_stop_failed", detail: "account_unavailable", error };
  }
  if (stop.outcome === "failed") {
    return { ok: false, reason: "session_stop_failed", detail: stop.detail, error };
  }

  try {
    markTerminalSessionEnded(state.db, id);
  } catch (error) {
    return { ok: false, reason: "end_not_recorded", outcome: stop.outcome, error };
  }
  // An id that is still noted gets here only when the root helper proved its
  // unit gone, or the session was this server's own.
  rowsKeptForRevocation.delete(id);
  if (options.closedByItsPerson) dropAgentResume(state.db, id);
  takeDownEndedTerminal(id, row?.actorUserId ?? term?.ownerId ?? "", options.socketMessage);
  // A stop that tmux answered has deleted the log already; one without an
  // answer, or of a session that had ended before, has not.
  if (target.kind === "shared_server" && stop.outcome !== "kept_for_view") {
    await tmuxTerminalBackend?.deletePipeLog(sessionName);
  }
  return { ok: true, outcome: stop.outcome };
}

/** What an end answers while only a revocation may end the row; null when any
 *  end may. A row that has ended is held by nothing. */
function refusedWhileHeld(
  state: FoundationState,
  id: string,
  options: TerminalEndOptions,
): TerminalEndResult | null {
  if (!openOrActiveTerminal(state, id) || !isHeldForRevocation(state, id)) return null;
  return options.mayStop && !options.mayStop()
    ? { ok: false, reason: "not_wanted" }
    : { ok: false, reason: "session_stop_failed", detail: "revocation_unproven" };
}

/** Whether only a revocation may end this row: a person's access was taken
 *  away, and their sessions end once all their programs are proven stopped
 *  (repeating the disable tries that again). An end of one session proves less,
 *  and a tmux server that the person controls would be asked for it. The
 *  person's own row is read as well as the noted ids: it also holds after a
 *  restart and for a session that never had a terminal in this process. */
function isHeldForRevocation(state: FoundationState, id: string): boolean {
  if (rowsKeptForRevocation.has(id) && sessionStopKind(state, id) === "person_server") {
    return true;
  }
  if (!isOsIsolationEnabled(process.env)) return false;
  const personId =
    getTerminalSession(state.db, id)?.actorUserId ?? terminals.get(id)?.ownerId;
  return Boolean(personId && getFoundationUserById(state.db, personId)?.disabled);
}

/** What kind of session a terminal, or an active row without one, stands for. */
function sessionStopKind(
  state: FoundationState,
  id: string,
): SessionStopTarget["kind"] {
  const term = terminals.get(id);
  const brokered = term
    ? Boolean(term.exec)
    : getTerminalSession(state.db, id)?.execKind === "brokered";
  if (!brokered) {
    return TMUX_BACKEND && tmuxTerminalBackend ? "shared_server" : "raw_process";
  }
  const inTmux = term
    ? Boolean(term.sessionName)
    : TMUX_BACKEND || hasBrokeredSessionBinding(state, id);
  if (inTmux) return "person_server";
  if (isOsIsolationEnabled(process.env)) return "raw_unit";
  // Isolation is off, so the root helper is not asked. Without a terminal
  // there is nobody else to ask either (account_unavailable).
  return term ? "raw_process" : "person_server";
}

/** Which session is to be stopped, and through which server. */
function sessionStopTarget(
  state: FoundationState,
  id: string,
  sessionName: string,
  personsServer: PersonsTmuxServer | null,
  onStopError: (err: unknown) => void,
): SessionStopTarget {
  const noting = <T>(stop: Promise<T>) =>
    stop.catch((err) => {
      onStopError(err);
      throw err;
    });
  const usedElsewhere = () => tmuxSessionUsedElsewhere(state.db, sessionName, id);
  const kind = sessionStopKind(state, id);
  switch (kind) {
    case "raw_unit":
      return {
        kind,
        terminalId: id,
        stopUnit: async (target) => {
          const failure = await brokerKillOutcome(target);
          if (failure !== null) onStopError(failure);
          return failure;
        },
      };
    case "person_server":
      return {
        kind,
        sessionName,
        usedElsewhere,
        backend: personsServer && {
          kill: (name) => noting(personsServer.backend.kill(name)),
          // Asked after the stop: by then the link may name another account.
          sessionLiveness: async (name, ms) =>
            personsServer.stillTheirs()
              ? personsServer.backend.sessionLiveness(name, ms)
              : "unknown",
        },
      };
    case "shared_server": {
      const backend = tmuxTerminalBackend!;
      return {
        kind,
        sessionName,
        usedElsewhere,
        backend: {
          stopSessionExact: (name, ms) => noting(backend.stopSessionExact(name, ms)),
          sessionLiveness: (name, ms) => backend.sessionLiveness(name, ms),
        },
      };
    }
    case "raw_process": {
      const term = terminals.get(id);
      return {
        kind,
        proc: term?.proc ?? GONE_PROCESS,
        closeTerminal: () => term?.terminal.close(),
      };
    }
  }
}

/** For a row that no terminal belongs to while tmux is off. This is an
 *  assumption, not a proof: without tmux a session is a child of the server's
 *  own process and is reachable only through its terminal in memory. A row left
 *  active without one has no process this server could find or stop (at a start
 *  every such row is ended), so its row is ended without a stop. */
const GONE_PROCESS: RawProcess = {
  exited: Promise.resolve(),
  exitCode: 0,
  signalCode: null,
  kill() {},
};

/** Whether anything but this terminal uses the tmux session: a terminal in
 *  this process, an active linked view, or the active session it was made for. */
function tmuxSessionUsedElsewhere(
  db: Database,
  sessionName: string,
  id: string,
): boolean {
  if (hasOtherTerminalForSession(sessionName, id)) return true;
  if (listActiveLinkedViewIds(db, sessionName).some((view) => view !== id)) return true;
  const madeFor = parseTmuxSessionName(sessionName, TMUX_SESSION_PREFIX)?.terminalId;
  return Boolean(
    madeFor && madeFor !== id && getTerminalSession(db, madeFor)?.status === "active",
  );
}

/** The tmux server a brokered session runs in, asked as the account its own
 *  person is linked to, never as the one who ends it: another person's server
 *  would say "missing" of a session that runs. */
type PersonsTmuxServer = {
  backend: BrokeredTmuxBackend;
  /** Whether the person's active link still names that account. */
  stillTheirs: () => boolean;
};

/** Null when there is no account to ask as (personsAccount), and with
 *  isolation off. */
function personsTmuxServer(db: Database, id: string): PersonsTmuxServer | null {
  const account = isOsIsolationEnabled(process.env) ? personsAccount(db, id) : null;
  if (!account) return null;
  return {
    backend: brokeredTmuxCache.get(account),
    stillTheirs: () => {
      const now = personsAccount(db, id);
      return (
        now?.uid === account.uid &&
        now.gid === account.gid &&
        now.osUsername === account.osUsername
      );
    },
  };
}

/** The account a session's own person is linked to. Null when that active link
 *  does not name the account the session was started as (its uid, and its gid
 *  where one is known). */
function personsAccount(db: Database, id: string): BrokeredExecContext | null {
  const term = terminals.get(id);
  const row = getTerminalSession(db, id);
  const ownerId = row?.actorUserId ?? term?.ownerId;
  const uid = row?.osUid ?? term?.exec?.uid;
  const gid = term?.exec?.gid ?? getBrokeredSessionBinding(db, id)?.osGid;
  const link = ownerId ? getOsMapping(db, ownerId) : null;
  if (link?.status !== "active" || link.osUid !== uid) return null;
  if (gid !== undefined && link.osGid !== gid) return null;
  return { uid: link.osUid, gid: link.osGid, osUsername: link.osUsername };
}

/** The session has ended and its row says so: tell the sockets and take down
 *  what this process still holds of it. */
function takeDownEndedTerminal(id: string, ownerId: string, socketMessage?: string) {
  // A step that fails (a client that has exited) must not skip the others.
  const attempt = (step: () => void) => {
    try {
      step();
    } catch (err) {
      logFailure("sessions", `cleanup failed for ${id}`, err);
    }
  };
  const term = terminals.get(id);
  attempt(() => closeTerminalSockets(id, socketMessage));
  attempt(() => removeTerminalState(id));
  attempt(() => forgetTmuxReattach(id));
  if (term) {
    // The exit of the client tells the exit listeners.
    attempt(() => term.proc.kill());
    attempt(() => term.terminal.close());
    return;
  }
  attempt(() => agentsChangedCoalescer.notify(ownerId));
  attempt(() => notifyTerminalExit(ownerId, id));
}

/** The session has ended, so a failure here must not read as a failed end. */
function dropAgentResume(db: Database, id: string) {
  try {
    forgetAgentResumeOnUserClose(db, id);
  } catch (err) {
    logFailure("sessions", `clearing the agent row failed for ${id}`, err);
  }
}

/** The second row of an end that failed; the first is the permission check's. */
function recordFailedTerminalEnd(
  db: Database,
  id: string,
  actorUserId: string | null,
  data: Record<string, unknown>,
) {
  try {
    writeAuditEvent(db, {
      actorUserId,
      action: "terminal.end",
      resourceType: "terminal",
      resourceId: id,
      decision: "allow",
      reason: "change_failed",
      data,
    });
  } catch (err) {
    logFailure("sessions", `audit write failed for ${id}`, err);
  }
}

// --- Ends nobody asks for at that moment: the timers ------------------------
//
// A failed one is tried again by itself: after 1 minute, 5 minutes, then every
// 15 (StopRetryPacing), for as long as the timer's own condition holds. The
// look for closed tabs, which runs every few seconds, hands over the failed
// ends of all timers, so a try does not wait for its timer's next run. An End
// that a person asks for is never held back by this and never counted in it.

const stopRetries = new StopRetryPacing(() => sessionEndSeams.now());
/** Per terminal the automatic end that failed last, to be tried again. */
const failedAutomaticEnds = new Map<string, AutomaticEnd>();

/** Every row this server ends goes through here, so the failed tries of a
 *  terminal are forgotten whoever ended it, also when its shell exits. */
function markTerminalSessionEnded(db: Database, id: string) {
  writeTerminalSessionEnded(db, id);
  stopRetries.succeeded(id);
  failedAutomaticEnds.delete(id);
  takenDownSessionNames.delete(id);
}

/** The journal's line for a session that went although DeckTerm did not end
 *  it. Whether its program exited, was killed, or tmux went with all of its
 *  sessions is not known here, so the line does not say it. */
function logSessionGone(id: string, how: string): void {
  console.log(`[sessions] Terminal ${id} is gone, not ended by DeckTerm (${how})`);
}

/** The session list's `endFailed`: DeckTerm could not end this session yet and
 *  tries again. */
function automaticEndIsRetried(state: FoundationState, id: string): boolean {
  const end = failedAutomaticEnds.get(id);
  return end !== undefined && automaticEndIsWanted(state, end);
}

/** A tab that was opened again or a terminal in use is not ended, and neither
 *  is a session that only a revocation may end. */
function automaticEndIsWanted(state: FoundationState, end: AutomaticEnd): boolean {
  return !isHeldForRevocation(state, end.id) && end.wanted();
}

/** The failed ends that are still wanted; runAutomaticEnd paces them. One that
 *  is not is forgotten once its session has ended or has no terminal here. */
function failedEndsToRetry(state: FoundationState): AutomaticEnd[] {
  const ends: AutomaticEnd[] = [];
  for (const [id, end] of failedAutomaticEnds) {
    if (automaticEndIsWanted(state, end)) ends.push(end);
    else if (!terminals.has(id) || getTerminalSession(state.db, id)?.status !== "active") {
      failedAutomaticEnds.delete(id);
    }
  }
  return ends;
}

type AutomaticEnd = {
  id: string;
  /** The timer, as the log lines and the row of a failed end name it;
   *  "revocation": what a disabled person still has; "linked-view": a view
   *  that has no attach client any more. */
  by: "close-later" | "cleanup" | "reaper" | "revocation" | "linked-view";
  /** The timer's own condition, asked again right before the stop. */
  wanted: () => boolean;
  options?: Omit<TerminalEndOptions, "mayStop">;
  onEnded: () => void;
  logFailed: (detail: string, error: unknown) => void;
};

/** All timers together end this many sessions at once, so one that does not
 *  stop holds up nobody else's. */
const AUTOMATIC_ENDS_AT_ONCE = 4;
let automaticEndsRunning = 0;
const automaticEndsWaiting: Array<() => void> = [];
/** Running or waiting for a place: a later run of a timer skips them. */
const automaticEndsTaken = new Set<string>();

async function runAutomaticEnd(end: AutomaticEnd): Promise<void> {
  const { id } = end;
  if (automaticEndsTaken.has(id) || terminalEnds.has(id)) return;
  if (!stopRetries.mayTry(id, "automatic")) return;
  automaticEndsTaken.add(id);
  if (automaticEndsRunning < AUTOMATIC_ENDS_AT_ONCE) automaticEndsRunning++;
  // Whoever leaves hands over its place.
  else await new Promise<void>((resolve) => automaticEndsWaiting.push(resolve));
  try {
    const state = await getFoundationState();
    // Somebody ends it at this moment: theirs is not this timer's try.
    if (shutdownInProgress || terminalEnds.has(id)) return;
    const wanted = () => automaticEndIsWanted(state, end);
    const result = await endTerminalSession(id, { ...end.options, mayStop: wanted });
    if (result.ok) {
      end.onEnded();
      return;
    }
    if (result.reason === "not_wanted") return;
    const row = getTerminalSession(state.db, id);
    // It exited by itself meanwhile.
    if (row?.status !== "active") return;
    const detail =
      result.reason === "session_stop_failed" ? result.detail : result.reason;
    const { failures, log } = stopRetries.failed(id);
    failedAutomaticEnds.set(id, end);
    if (log) end.logFailed(detail, result.error);
    // The request that took the access away has written the row of a session it
    // could not end; the tries after it add none.
    if (failures === 1 && end.by !== "revocation") {
      recordFailedTerminalEnd(state.db, id, row.actorUserId, { by: end.by, detail });
    }
  } catch (err) {
    end.logFailed("unknown", err);
  } finally {
    automaticEndsTaken.delete(id);
    const next = automaticEndsWaiting.shift();
    if (next) next();
    else automaticEndsRunning--;
  }
}

/** The end of a linked view whose attach client is gone: it is not opened
 *  again. While something else uses its tmux session, only the view's row
 *  ends; else the session is stopped first. A person whose access is taken
 *  away loses their sessions through that alone. */
function endOfLinkedView(
  state: FoundationState,
  id: string,
  options?: AutomaticEnd["options"],
): AutomaticEnd {
  const personId =
    getTerminalSession(state.db, id)?.actorUserId ?? terminals.get(id)?.ownerId ?? null;
  return {
    id,
    by: "linked-view",
    wanted: () => !isAccessBeingTakenFrom(personId) && !isPersonDisabled(state, personId),
    options,
    onEnded: () => console.log(`[sessions] Ended linked view ${id}`),
    logFailed: (detail, err) =>
      logFailure("sessions", `could not end ${id} (${detail})`, err),
  };
}

function openSocketCount(id: string): number {
  return terminalSockets.get(id)?.size ?? 0;
}

const SESSION_STOP_FAILED_SENTENCE =
  "This session could not be ended: the server did not get proof that it stopped, so it may still be running. Try again in a moment.";
const END_NOT_RECORDED_SENTENCE =
  "The session was stopped, but that could not be recorded. Try again.";
const VIEW_END_NOT_RECORDED_SENTENCE =
  "This terminal's end could not be recorded. Its session is still open in another view. Try again.";

// -----------------------------------------------------------------------
// B3-S3 revocation kill primitive (plan §5, invariant §9.7).
// -----------------------------------------------------------------------

/**
 * Isolation plan slice I8 (round 2): ids of terminals whose row a revocation
 * keeps until its broker stop is proven (killSingleTerminal).
 * The attach client that revocation kills then exits; that exit must not end
 * the row (finalizeTerminalExit skips only the row write for these ids). An
 * id leaves the set when its row's owner ends the row
 * (endRecordedBrokeredSessionsFor, stopRefusedBrokeredUnit, the adoption
 * decision's endRow) or when a new handle registers under it.
 */
const rowsKeptForRevocation = new Set<string>();

/**
 * Isolation plan slice I8 (round 3): handle generations. Every handle that
 * registers under a terminal id takes the next number; the map holds the
 * latest per id, and finalizeTerminalExit drops the id when its owner ends
 * the row. ownsTerminalSlot uses it for an empty slot.
 */
let terminalHandleGenerations = 0;
const latestHandleGeneration = new Map<string, number>();

/**
 * Under per-user isolation: takes one terminal of a person whose access ends
 * down, and asks the person's tmux server once to stop its session. That
 * answer proves nothing (the person controls that server), so the row stays
 * active: whoever proves the stop of the person's unit or server ends it, with
 * its `terminal.revoked` row. Without isolation see takeAwayTerminal.
 */
async function killSingleTerminal(term: Terminal, reason: string): Promise<void> {
  rowsKeptForRevocation.add(term.id);
  closeSocketsOfRevoked(term, reason);
  removeRevoked(term);
  await stopSessionOfRevoked(term);
}

/** Asks once for the stop of its session, then ends its attach client. */
async function stopSessionOfRevoked(term: Terminal): Promise<void> {
  try {
    await killTmuxSessionIfLast(term.sessionName, undefined, term.backend);
  } catch (err) {
    logFailure("revocation", `killTmuxSessionIfLast failed for ${term.id}`, err);
  }
  closeClientOfRevoked(term);
}

// The steps that take a terminal down. One that fails (a process that has
// exited, a socket that is closed) must not skip those after it.

const ACCOUNT_LINK_CHANGED_TEXT =
  "\r\nThe link to this terminal's Unix account has changed; an administrator can say more.\r\n";

function closeSocketsOfRevoked(term: Terminal, reason: string) {
  try {
    // What is sent here is written into the terminal, so never the reason itself.
    // An account that is turned off is told by the close itself, and the last
    // output stays as it was. A changed link to a Unix account gets a sentence,
    // and the page connects again as after any other close.
    if (reason === ACCOUNT_OFF_CLOSE.reason) {
      closeTerminalSockets(term.id, undefined, ACCOUNT_OFF_CLOSE);
    } else {
      closeTerminalSockets(
        term.id,
        reason.startsWith("os_mapping") ? ACCOUNT_LINK_CHANGED_TEXT : undefined,
      );
    }
  } catch (err) {
    logFailure("revocation", `closeTerminalSockets failed for ${term.id}`, err);
  }
}

function removeRevoked(term: Terminal) {
  try {
    removeTerminalState(term.id);
  } catch (err) {
    logFailure("revocation", `removeTerminalState failed for ${term.id}`, err);
  }
}

function closeClientOfRevoked(term: Terminal) {
  try {
    term.proc.kill();
  } catch (err) {
    logFailure("revocation", `proc.kill failed for ${term.id}`, err);
  }
  try {
    term.terminal.close();
  } catch (err) {
    logFailure("revocation", `terminal.close failed for ${term.id}`, err);
  }
}

/** A raw brokered terminal: a broker unit of its own (no tmux session). */
function isRawBrokered(term: Terminal): boolean {
  return Boolean(term.exec) && !term.sessionName;
}

/**
 * Hardening H1-4: a brokered create refused after registration (post-check)
 * has already started something through the broker. A raw brokered terminal
 * is a broker unit of its own, which killing the local process does not end
 * (an interactive shell ignores SIGTERM): stop that unit through the broker.
 * A tmux terminal's session is killed through the broker by
 * killSingleTerminal, and its server scope by the revocation that refused
 * the create. A failed stop is reported like any failed revocation stop.
 */
async function stopRefusedBrokeredUnit(
  state: FoundationState,
  term: Terminal,
  reason: string,
): Promise<void> {
  if (!isRawBrokered(term)) return;
  const error = await brokerKillOutcome({ session: term.id });
  if (error === null) {
    // Hardening H1-3: the row is ended only now, after the proven stop.
    try {
      markTerminalSessionEnded(state.db, term.id);
      rowsKeptForRevocation.delete(term.id);
    } catch (err) {
      logFailure("revocation", `markTerminalSessionEnded failed for ${term.id}`, err);
    }
    return;
  }
  reportRevocationFailure(state, term.ownerId, reason, "scope_stop_failed", {
    osUid: term.exec?.uid ?? null,
    error,
    unitFailures: [{ session: term.id, error }],
  });
}

/**
 * A tmux terminal of a create that was refused because the account could not
 * be checked: no revocation follows that would end its row. The row is ended
 * here once the person's own server is proven not to hold the session any
 * more; otherwise it stays active and is judged again when it is opened.
 */
async function endRefusedTmuxRowIfGone(
  state: FoundationState,
  term: Terminal,
): Promise<void> {
  if (!term.exec || !term.sessionName) return;
  const liveness = await brokeredTmuxCache
    .get(term.exec)
    .sessionLiveness(term.sessionName);
  if (liveness !== "missing") return;
  try {
    markTerminalSessionEnded(state.db, term.id);
    rowsKeptForRevocation.delete(term.id);
  } catch (err) {
    logFailure("revocation", `markTerminalSessionEnded failed for ${term.id}`, err);
  }
}

/** Under per-user isolation: takes down every live terminal owned by `userId`.
 * Its row is ended by endRecordedBrokeredSessionsFor, only after its stop is
 * proven. */
async function killOwnedTerminalsFor(
  state: FoundationState,
  userId: string,
  reason: string,
): Promise<void> {
  const owned = [...terminals.values()].filter(
    (term) => term.ownerId === userId,
  );
  // Every row of the snapshot is kept before the first await, so a terminal
  // that exits by itself while an earlier one is being torn down does not end
  // its row before the stop of the person's processes is proven.
  for (const term of owned) rowsKeptForRevocation.add(term.id);
  // Each stop below may take long: no page of the person waits for it.
  closePagesOf(state, userId, reason);
  // All of them leave the server's memory before the first stop, so a page that
  // reconnects meanwhile finds nothing to attach to. Each attach client goes
  // on until its own session has been asked to stop.
  for (const term of owned) {
    removeRevoked(term);
    forgetTmuxReattach(term.id);
  }
  for (const term of owned) await stopSessionOfRevoked(term);
}

/** Closes every page on a terminal the person owns, and every page they have
 *  open on somebody else's. Stops nothing. */
function closePagesOf(state: FoundationState, userId: string, reason: string): void {
  for (const term of terminals.values()) {
    if (term.ownerId !== userId) continue;
    closeSocketsOfRevoked(term, reason);
    // The end of the session writes the row of their own terminal.
    terminalSockets.get(term.id)?.clear();
  }
  closeAllSocketsFor(state, userId, reason);
}

/** Closes every live socket authenticated as `userId`, regardless of who owns
 * the terminal it is attached to — the general sweep used by full
 * revocation. `closeUserForeignAttachments` below is the conservative subset
 * that skips the user's own owned terminals. */
function closeAllSocketsFor(
  state: FoundationState,
  userId: string,
  reason: string,
): void {
  for (const [terminalId, sockets] of terminalSockets.entries()) {
    for (const ws of sockets) {
      if (ws.data.actorUserId !== userId) continue;
      // Enforcement (close) before audit (Fix 4): the audit write is
      // best-effort and must never abort the sweep — a failed audit row for
      // one socket must not skip closing the rest.
      try {
        if (reason === ACCOUNT_OFF_CLOSE.reason) {
          ws.close(ACCOUNT_OFF_CLOSE.code, ACCOUNT_OFF_CLOSE.reason);
        } else {
          ws.close();
        }
      } catch {
        // ignore
      }
      // A second look must not find it again and write a second row.
      sockets.delete(ws);
      try {
        writeAuditEvent(state.db, {
          actorUserId: userId,
          action: "terminal.revoked",
          resourceType: "terminal",
          resourceId: terminalId,
          decision: "allow",
          reason,
        });
      } catch (err) {
        logFailure("revocation", `audit write failed for ${terminalId}`, err);
      }
    }
  }
}

// Isolation hardening H1-4 (review B2): brokered terminal creates in flight,
// per person (canonical user id). A create counts from before its mapping
// decision (resolvePtyExecutionContext, which also refuses a disabled person)
// until its terminal is registered or the create has failed and cleaned up.
// A revocation first makes new creates refuse (it suspends the mapping or
// disables the person before it calls killUserSessions), then waits until no
// create of that person is in flight, and only then stops and proves. One
// server process owns the state, so a per-process count is enough.
const brokeredCreatesInFlight = new Map<string, number>();
const BROKERED_CREATE_WAIT_MS = 10_000;

function beginBrokeredCreate(userId: string): () => void {
  brokeredCreatesInFlight.set(
    userId,
    (brokeredCreatesInFlight.get(userId) ?? 0) + 1,
  );
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = (brokeredCreatesInFlight.get(userId) ?? 1) - 1;
    if (left > 0) brokeredCreatesInFlight.set(userId, left);
    else brokeredCreatesInFlight.delete(userId);
  };
}

/** Waits (bounded) until at most `own` creates of the person are in flight
 *  (`own` is 1 when the caller is itself a create). False when time ran out. */
async function waitForBrokeredCreates(
  userId: string,
  own: number,
): Promise<boolean> {
  const deadline = Date.now() + BROKERED_CREATE_WAIT_MS;
  while ((brokeredCreatesInFlight.get(userId) ?? 0) > own) {
    if (Date.now() >= deadline) return false;
    await sleep(20);
  }
  return true;
}

// Isolation hardening H1-4 (review B3): one async lock per Unix uid. A mapping
// delete holds it around "read the mapping again, suspend, wait, stop, prove,
// delete", a mapping create around "check the account is free, create", and
// every other revocation around "read the mapping again, stop, prove". So a
// late stop can never reach an account already handed to the next person.
const osUidLockTails = new Map<number, Promise<void>>();

async function withOsUidLock<T>(
  uid: number,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = osUidLockTails.get(uid) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((resolve) => (release = resolve));
  const tail = previous.then(() => mine);
  osUidLockTails.set(uid, tail);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (osUidLockTails.get(uid) === tail) osUidLockTails.delete(uid);
  }
}

/**
 * The full revocation kill primitive (plan §5) — used when a user is
 * disabled. Takes down the terminals they own, then sweeps every
 * `terminalSockets` set closing any socket authenticated as this user (a
 * disabled user attached to someone else's terminal); each session's row
 * ends only once its stop is proven. Without per-user isolation see
 * endRecordedSharedSessionsFor. Under isolation the taking down runs a
 * **second time** (Codex #8,
 * invariant §9.7): the disabling mutation already committed before this
 * runs, but a terminal create/attach that raced the mutation could still be
 * in flight — the pre-side-effect `disabled` re-check on create/attach/WS
 * upgrade (S2) closes that race for new attempts, and this second sweep
 * catches anything that slipped through between the mutation commit and the
 * first sweep. Synchronous, in-process — well under the 5s target.
 */
async function killUserSessions(
  userId: string,
  reason: string,
  opts: {
    osUid?: number;
    // Hardening H1-4: the caller already holds the lock of opts.osUid.
    uidLockHeld?: boolean;
    // Hardening H1-4: the caller is itself a create in flight (the resolver
    // found drift inside a create), so the wait leaves that one create out.
    ownCreates?: number;
    // Company sign-in (review of the integrated pass, F4): the canonical id
    // of the person who disabled this one, for the sign-in revoke row.
    actorUserId?: string;
    // Called once before the first terminal is stopped, after the wait for
    // the creates in flight (the unlink route sets its time limit there).
    beforeStops?: () => void;
    // Started by judging a recorded session, not by a request.
    judged?: boolean;
  } = {},
): Promise<RevocationOutcome> {
  const state = await getFoundationState();
  // Company sign-in (slice O5a): disabling a person also ends their sign-in
  // sessions (none exist with company sign-in off). Review round 2: their
  // terminal sockets close with 4401 first, whatever the database does, and a
  // failed revoke does not stop the kill below; it is thrown at the end, so
  // the caller still fails.
  let revokeFailed = false;
  let revokeError: unknown = null;
  if (reason === "user_disabled") {
    oidcSocketSessions?.endSessionsOfUser(userId);
    try {
      revokeSessionsOfDisabledUser(
        state.db,
        userId,
        new Date(),
        opts.actorUserId ?? null,
      );
    } catch (err) {
      revokeFailed = true;
      revokeError = err;
    }
  }
  const running = { userId };
  revocationsRunning.add(running);
  let outcome: RevocationOutcome;
  try {
    outcome = await revokeUserSessionsUnderLock(state, userId, reason, opts);
  } finally {
    revocationsRunning.delete(running);
  }
  if (revokeFailed) throw revokeError;
  return outcome;
}

/** Each revocation that runs at this moment, from the closing of the person's
 *  pages to the last stop. */
const revocationsRunning = new Set<{ userId: string }>();

function isAccessBeingTakenFrom(userId: string | null): boolean {
  return [...revocationsRunning].some((running) => running.userId === userId);
}

async function revokeUserSessionsUnderLock(
  state: FoundationState,
  userId: string,
  reason: string,
  opts: {
    osUid?: number;
    uidLockHeld?: boolean;
    ownCreates?: number;
    beforeStops?: () => void;
    judged?: boolean;
  },
): Promise<RevocationOutcome> {
  // Isolation plan I5: the uid whose tmux server scope is stopped is the
  // mapping's recorded uid, read before anything changes here. A caller that
  // changes or removes the mapping row passes the uid it read before that.
  const isolation = isOsIsolationEnabled(process.env);
  // Access ends first: not even the wait for the account's lock or for a create
  // in flight keeps a page open. (Without isolation nothing is waited for
  // before that, see endRecordedSharedSessionsFor.)
  if (isolation) closePagesOf(state, userId, reason);
  const firstUid = isolation
    ? (opts.osUid ?? getOsMapping(state.db, userId)?.osUid ?? null)
    : null;
  // Hardening H1-4 (B3): under the uid's lock, unless the caller holds it or
  // is a create in flight (a delete of this mapping waits for that create
  // before it can remove the mapping, so the account cannot change hands).
  // Under the lock the mapping is read again: if it is gone or names another
  // account now, that account is not this person's any more and is never
  // stopped from here.
  if (firstUid == null || opts.uidLockHeld || opts.ownCreates) {
    return revokeUserSessions(
      state,
      userId,
      reason,
      firstUid,
      opts.ownCreates ?? 0,
      opts.beforeStops,
    );
  }
  return withOsUidLock(firstUid, () => {
    const now = getOsMapping(state.db, userId);
    // Nobody asked for this one: when the person got their access back while it
    // waited for the lock, what they started since is not stopped.
    if (opts.judged && !hasNoAccess(state.db, userId) && now?.osUid === firstUid) {
      const keptSessions = countActiveTerminalSessions(state.db, userId);
      return Promise.resolve({ stopped: true, recordFailures: 0, keptSessions });
    }
    const scopeUid = now && now.osUid === firstUid ? firstUid : null;
    return revokeUserSessions(
      state,
      userId,
      reason,
      scopeUid,
      0,
      opts.beforeStops,
    );
  });
}

async function revokeUserSessions(
  state: FoundationState,
  userId: string,
  reason: string,
  scopeUid: number | null,
  ownCreates: number,
  beforeStops?: () => void,
): Promise<RevocationOutcome> {
  const isolation = isOsIsolationEnabled(process.env);
  // Hardening H1-4 (B2): wait (bounded) until no create of this person is in
  // flight; the caller has already made new creates refuse. A wait that runs
  // out still stops what it can, but the outcome is a failure.
  const createsSettled = isolation
    ? await waitForBrokeredCreates(userId, ownCreates)
    : true;
  // Second review round: in raw mode each brokered terminal is a broker unit
  // of its own, named by the terminal id. Ending a terminal held in memory
  // only kills the local process, so note the ids first and stop each unit
  // through the broker as well (idempotent: no record answers 0).
  const memoryUnits =
    isolation && !TMUX_BACKEND
      ? [...terminals.values()]
          .filter((term) => term.ownerId === userId && term.exec)
          .map((term) => term.id)
      : [];
  // The hook only sets a time limit: it must never stop the revocation.
  try {
    beforeStops?.();
  } catch (err) {
    logFailure("os-mapping", `the time-limit hook failed for ${userId}`, err);
  }
  let stops: RevocationStops;
  let keptSessions: number;
  if (isolation) {
    await killOwnedTerminalsFor(state, userId, reason);
    closeAllSocketsFor(state, userId, reason);
    await killOwnedTerminalsFor(state, userId, reason);
    closeAllSocketsFor(state, userId, reason);
    stops = await endRecordedBrokeredSessionsFor(
      state,
      userId,
      reason,
      scopeUid,
      memoryUnits,
      createsSettled,
    );
    keptSessions = countActiveTerminalSessions(state.db, userId);
  } else {
    stops = await endRecordedSharedSessionsFor(state, userId, reason);
    // A brokered one left from a time with isolation is not counted: nothing
    // ends it in this mode, neither this request nor the timer.
    keptSessions = listActiveSharedSessionIds(state.db, userId).length;
  }
  return { ...stops, keptSessions };
}

/** What a revocation achieved. `stopped`: every stop it asked for was proven
 *  (under isolation the broker answers 0 only on proof). `recordFailures`:
 *  rows that could not be marked ended, or audit rows that could not be
 *  written. `keptSessions`: the person's sessions that are still recorded
 *  active after it, of those that a revocation ends in this mode. */
type RevocationOutcome = RevocationStops & { keptSessions: number };
type RevocationStops = { stopped: boolean; recordFailures: number };

/** What a request that took a person's access away says about their sessions.
 *  `retry`: "automatic" when the timer tries the kept ones again
 *  (reapScheduledTerminalClosures), "manual" when only the same request, sent
 *  again, does. */
function revocationAnswer(
  state: FoundationState,
  userId: string,
  { stopped, keptSessions }: RevocationOutcome,
): { stopped: boolean; keptSessions: number; retry: "automatic" | "manual" } {
  const retried =
    !isOsIsolationEnabled(process.env) &&
    isPersonDisabled(state, userId);
  return { stopped, keptSessions, retry: retried ? "automatic" : "manual" };
}

// Without per-user isolation a person's sessions run in DeckTerm's own tmux
// server, or as its own programs. Their access ends first and waits for no
// stop. Then each session is stopped, and its row ends only on proof; a row
// whose stop is not proven stays active.

/** Takes everything a person has open away from them, without waiting for
 *  anything. The ids of their terminals are added to `attached`. */
function takeAwayTerminalsOf(
  state: FoundationState,
  userId: string,
  reason: string,
  attached: Set<string>,
): void {
  for (const term of [...terminals.values()]) {
    if (term.ownerId !== userId) continue;
    attached.add(term.id);
    takeAwayTerminal(state, term, reason);
  }
  closeAllSocketsFor(state, userId, reason);
}

/** Closes a terminal's sockets and takes the terminal down; its session runs
 *  until it is stopped. Two kinds stay in memory without sockets, because the
 *  end of the session needs them: a terminal without tmux, whose program is
 *  reached only through it, and one that has no active row to be found by. */
function takeAwayTerminal(state: FoundationState, term: Terminal, reason: string): void {
  closeSocketsOfRevoked(term, reason);
  let recorded = false;
  try {
    ensureTerminalSessionRecorded(state, term);
    recorded = getTerminalSession(state.db, term.id)?.status === "active";
  } catch (err) {
    logFailure("revocation", `recording the session failed for ${term.id}`, err);
  }
  if (!term.exec) {
    if (!TMUX_BACKEND || !recorded) {
      terminalSockets.get(term.id)?.clear();
      return;
    }
    // Only the terminal knows which session a linked view shows.
    if (term.sessionName) takenDownSessionNames.set(term.id, term.sessionName);
  }
  removeRevoked(term);
  forgetTmuxReattach(term.id);
  closeClientOfRevoked(term);
}

/** Ends a person's access and then every active session of theirs that is not
 *  brokered, also one that no terminal belongs to. A brokered one left from a
 *  time with isolation stays as it is: the root helper is not asked. */
async function endRecordedSharedSessionsFor(
  state: FoundationState,
  userId: string,
  reason: string,
): Promise<RevocationStops> {
  const attached = new Set<string>();
  takeAwayTerminalsOf(state, userId, reason, attached);
  const { livenessMs } = { ...SESSION_STOP_LIMITS, ...sessionEndSeams.limits };
  // A restore under way may still open a terminal of theirs.
  const restores = [...tmuxRestoreFlights]
    .filter(([id]) => getTerminalSession(state.db, id)?.actorUserId === userId)
    .map(([, restore]) => restore);
  if (restores.length > 0) {
    await runWithDeadline(() => Promise.allSettled(restores), livenessMs);
    takeAwayTerminalsOf(state, userId, reason, attached);
  }

  let stopped = true;
  let recordFailures = 0;
  const ids = new Set<string>();
  try {
    for (const id of listActiveSharedSessionIds(state.db, userId)) ids.add(id);
  } catch (err) {
    stopped = false;
    recordFailures++;
    logFailure("revocation", `recorded session lookup failed for ${userId}`, err);
  }
  for (const term of terminals.values()) {
    if (term.ownerId === userId && !term.exec) ids.add(term.id);
  }
  if (ids.size === 0) return { stopped, recordFailures };

  // One question for all of them first: when tmux does not answer it, nothing
  // more is asked, so the request does not wait for each session in turn.
  const listing: TmuxSessionListing | null = tmuxTerminalBackend
    ? await tmuxTerminalBackend
        .listSessionLiveness(livenessMs)
        .catch(() => ({ kind: "unknown" as const }))
    : null;
  await mapWithLimit([...ids], AUTOMATIC_ENDS_AT_ONCE, async (id) => {
    const session = { id, userId, reason, attached: attached.has(id) };
    const end = await endRevokedSession(state, session, listing);
    if (!end.proven) stopped = false;
    if (!end.recorded) recordFailures++;
  });
  return { stopped, recordFailures };
}

type RevokedSession = {
  id: string;
  userId: string;
  reason: string;
  /** Whether the server had a terminal attached to it. */
  attached: boolean;
};

/** Ends one session of a person whose access was taken away, once it is proven
 *  stopped, and writes one `terminal.revoked` row: allow when it ended, deny
 *  when its row stays active. `listing`: the sessions the shared tmux server
 *  has, when it was asked. */
async function endRevokedSession(
  state: FoundationState,
  session: RevokedSession,
  listing: TmuxSessionListing | null = null,
): Promise<{ proven: boolean; recorded: boolean }> {
  const { id } = session;
  // Somebody else has ended it meanwhile, on the same proof.
  if (!openOrActiveTerminal(state, id)) return { proven: true, recorded: true };
  const result: TerminalEndResult =
    listing?.kind === "unknown"
      ? { ok: false, reason: "session_stop_failed", detail: "no_answer" }
      : listing && !mayStillRun(state.db, id, listing)
        ? endGoneSession(state, session)
        : await endTerminalSession(id);
  if (result.ok) return { proven: true, recorded: recordRevokedSession(state, session) };

  const detail = result.reason === "session_stop_failed" ? result.detail : result.reason;
  // A try of the timers that was due counts as made. One that comes earlier,
  // because somebody asked again, does not put theirs off.
  const log = !stopRetries.mayTry(id, "automatic") || stopRetries.failed(id).log;
  if (log) {
    const error = "error" in result ? result.error : undefined;
    logFailure("revocation", `could not end ${id} (${detail})`, error);
  }
  const proven = result.reason === "end_not_recorded";
  const recorded = recordRevokedSession(state, session, {
    reason: proven ? "session_record_failed" : "session_stop_failed",
    detail,
  });
  return { proven, recorded: recorded && !proven };
}

/** Whether a session may be running: tmux named it, or something in this
 *  process deals with it since tmux was asked. */
function mayStillRun(
  db: Database,
  id: string,
  listing: Exclude<TmuxSessionListing, { kind: "unknown" }>,
): boolean {
  return (
    (listing.kind === "listed" && listing.names.has(tmuxSessionNameOf(db, id))) ||
    terminals.has(id) ||
    terminalEnds.has(id) ||
    tmuxRestoreFlights.has(id)
  );
}

/** The session is gone already, so only its row is left to end. */
function endGoneSession(state: FoundationState, { id, userId }: RevokedSession): TerminalEndResult {
  try {
    markTerminalSessionEnded(state.db, id);
  } catch (error) {
    return { ok: false, reason: "end_not_recorded", outcome: "already_gone", error };
  }
  takeDownEndedTerminal(id, userId);
  return { ok: true, outcome: "already_gone" };
}

/** Takes down the terminal of a create that is refused after it was registered.
 *  Without per-user isolation its session is then stopped and the row ended on
 *  that proof; a session that is kept is tried again like every other one of a
 *  disabled person. Under isolation the row waits for the proof of its unit or
 *  of the person's server. */
async function endRefusedTerminal(
  state: FoundationState,
  term: Terminal,
  reason: string,
): Promise<void> {
  if (isOsIsolationEnabled(process.env)) return killSingleTerminal(term, reason);
  takeAwayTerminal(state, term, reason);
  await endRevokedSession(state, { id: term.id, userId: term.ownerId, reason, attached: true });
}

/** The sessions that disabled people still have while per-user isolation is
 *  off: those whose stop was not proven, and those of a server that stopped in
 *  the middle of a disable. The timer for closed tabs ends them, until the
 *  person is enabled again. With isolation on only the revocation itself, with
 *  its proof for the whole account, ends such a session. */
function endsOfDisabledPeople(state: FoundationState): AutomaticEnd[] {
  if (isOsIsolationEnabled(process.env)) return [];
  return listSharedSessionsOfDisabledPeople(state.db).map(({ id, userId }) => {
    const session = { id, userId, reason: "user_disabled", attached: terminals.has(id) };
    return {
      id,
      by: "revocation",
      wanted: () =>
        isPersonDisabled(state, userId) &&
        getTerminalSession(state.db, id)?.status === "active" &&
        // A request that is ending them at this moment does it alone.
        !isAccessBeingTakenFrom(userId),
      onEnded: () => {
        recordRevokedSession(state, session);
        console.log(`[revocation] Ended terminal ${id} of a disabled person`);
      },
      logFailed: (detail, err) =>
        logFailure("revocation", `could not end ${id} (${detail})`, err),
    };
  });
}

function isPersonDisabled(state: FoundationState, userId: string | null | undefined): boolean {
  return Boolean(userId && getFoundationUserById(state.db, userId)?.disabled);
}

/** False when the row could not be written. */
function recordRevokedSession(
  state: FoundationState,
  { id, userId, reason, attached }: RevokedSession,
  kept?: { reason: string; detail: string },
): boolean {
  try {
    writeAuditEvent(state.db, {
      actorUserId: userId,
      action: "terminal.revoked",
      resourceType: "terminal",
      resourceId: id,
      decision: kept ? "deny" : "allow",
      reason: kept?.reason ?? reason,
      data: {
        ...(attached ? {} : { attached: false }),
        ...(kept ? { detail: kept.detail } : {}),
        ...(attached && !kept ? {} : { revocationReason: reason }),
      },
    });
    return true;
  } catch (err) {
    logFailure("revocation", `audit write failed for ${id}`, err);
    return false;
  }
}

/** Hardening H1-3: whether a binding (written only for a brokered tmux
 *  session) exists for this terminal id. A failed lookup reads as "none",
 *  which only adds a stop that is safe when there is nothing to stop. */
function hasBrokeredSessionBinding(
  state: FoundationState,
  terminalId: string,
): boolean {
  try {
    return Boolean(
      state.db
        .query("SELECT 1 FROM brokered_session_bindings WHERE terminal_id = ?")
        .get(terminalId),
    );
  } catch (err) {
    logFailure("revocation", `binding lookup failed for ${terminalId}`, err);
    return false;
  }
}

const ACTIVE_BROKERED_ROWS_SQL =
  "SELECT id FROM terminal_sessions WHERE actor_user_id = ? AND status = 'active' AND exec_kind = 'brokered'";

/** The terminals revocation may have to stop one by one for this person:
 *  those held in memory and the brokered sessions recorded active (after a
 *  restart only the rows know them), each counted once. Used only for the
 *  unlink route's time limit; a failed row lookup counts at least the
 *  per-person terminal cap. */
function terminalsToStopFor(state: FoundationState, userId: string): number {
  const ids = new Set<string>();
  for (const term of terminals.values()) {
    if (term.ownerId === userId) ids.add(term.id);
  }
  try {
    const rows = state.db.query(ACTIVE_BROKERED_ROWS_SQL).all(userId) as Array<{
      id: string;
    }>;
    for (const row of rows) ids.add(row.id);
  } catch (err) {
    logFailure("os-mapping", `terminal count failed for ${userId}`, err);
    // After a restart memory holds none of them while the rows may hold
    // many: count at least as many as one person may have (the cap is the
    // same for everybody).
    return Math.max(ids.size, MAX_TERMINALS_PER_USER);
  }
  return ids.size;
}

function describeBrokerKillCode(code: number): string {
  return code === BROKER_KILL_TIMED_OUT ? "timeout" : `exit ${code}`;
}

async function brokerKillOutcome(
  target: { session: string } | { tmuxServerUid: number },
): Promise<string | null> {
  try {
    const code = await brokerKill(target);
    return code === 0 ? null : describeBrokerKillCode(code);
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/**
 * Isolation plan I5 (design 5.7, invariant V9): under isolation, revocation
 * also reaches sessions that are recorded active but have no terminal in
 * memory (after a restart, or detached). Every such brokered row of the user
 * is marked ended with a `terminal.revoked` audit row carrying the reason; each
 * row without a binding has its own broker unit stopped (review fix B4,
 * hardening H1-3: whatever today's backend setting is); then the
 * user's whole tmux server scope is stopped through the broker, which ends
 * every shell and agent in it. Hardening H1-3: the stops run first and a row
 * is marked ended only when its stops were proven. A failed or unproven stop
 * is never silent: the rows it covers stay active for a retry, a `scope_stop_failed`
 * audit row says so and one log line names the user whose processes may still
 * run. A row or audit row that could not be written is not counted and turns
 * the outcome into `session_record_failed` (review fix B5), never "allow".
 */
async function endRecordedBrokeredSessionsFor(
  state: FoundationState,
  userId: string,
  reason: string,
  scopeUid: number | null,
  memoryUnits: string[] = [],
  // Hardening H1-4: false when the wait for the creates in flight ran out.
  createsSettled = true,
): Promise<RevocationStops> {
  let recordFailures = 0;
  let rows: Array<{ id: string }> = [];
  try {
    rows = state.db.query(ACTIVE_BROKERED_ROWS_SQL).all(userId) as Array<{
      id: string;
    }>;
  } catch (err) {
    recordFailures++;
    logFailure("revocation", `recorded session lookup failed for ${userId}`, err);
  }
  // Review fix B4: raw mode, one broker unit per session, named by the id
  // the row records. Hardening H1-3: not decided from today's backend setting
  // alone (a restart may have switched it). A row with a binding is a tmux
  // session, which the scope stop below ends; a row without one may be a raw
  // unit, so its own unit is stopped as well (a stop with nothing to stop
  // answers 0). Terminals held in memory were started with today's setting.
  const unitFailures: Array<{ session: string; error: string }> = [];
  const unboundRows = rows.filter(
    (r) => !hasBrokeredSessionBinding(state, r.id),
  );
  const sessions = [
    ...new Set([...memoryUnits, ...unboundRows.map((r) => r.id)]),
  ];
  for (const session of sessions) {
    const error = await brokerKillOutcome({ session });
    if (error !== null) unitFailures.push({ session, error });
  }

  // No mapping: no uid is known to belong to this user, so no scope is
  // stopped (a uid on a row may since belong to someone else). That is only
  // a failure when brokered rows were still active.
  let scopeError: string | null = null;
  if (scopeUid == null) {
    if (rows.length > 0) scopeError = "no_mapping";
  } else {
    scopeError = await brokerKillOutcome({ tmuxServerUid: scopeUid });
  }

  // Hardening H1-3 (round 2): stop first, end second. A row is marked ended
  // only when every stop that covers it was proven: its own unit (a row
  // without a binding) and the scope of the mapping's uid. A row whose stop
  // failed stays active exactly as it was, so the next revocation or delete
  // finds it and repeats the stop.
  const unitFailed = new Set(unitFailures.map((f) => f.session));
  let ended = 0;
  let kept = 0;
  for (const row of rows) {
    if (scopeError !== null || unitFailed.has(row.id)) {
      kept++;
      continue;
    }
    let marked = false;
    try {
      markTerminalSessionEnded(state.db, row.id);
      rowsKeptForRevocation.delete(row.id);
      marked = true;
      ended++;
    } catch (err) {
      recordFailures++;
      logFailure("revocation", `markTerminalSessionEnded failed for ${row.id}`, err);
    }
    try {
      writeAuditEvent(state.db, {
        actorUserId: userId,
        action: "terminal.revoked",
        resourceType: "terminal",
        resourceId: row.id,
        decision: marked ? "allow" : "deny",
        reason: marked ? reason : "session_record_failed",
        data: { attached: false, revocationReason: reason },
      });
    } catch (err) {
      recordFailures++;
      logFailure("revocation", `audit write failed for ${row.id}`, err);
    }
  }

  const stopped =
    scopeError === null && unitFailures.length === 0 && createsSettled;
  if (!stopped) {
    reportRevocationFailure(state, userId, reason, "scope_stop_failed", {
      osUid: scopeUid,
      error: !createsSettled
        ? "creates_in_flight"
        : (scopeError ?? unitFailures[0]?.error ?? null),
      unitFailures,
      endedSessions: ended,
      keptSessions: kept,
      recordFailures,
    });
    return { stopped, recordFailures };
  }
  if (recordFailures > 0) {
    reportRevocationFailure(state, userId, reason, "session_record_failed", {
      osUid: scopeUid,
      endedSessions: ended,
      recordFailures,
    });
    return { stopped, recordFailures };
  }
  if (scopeUid != null) {
    try {
      writeAuditEvent(state.db, {
        actorUserId: userId,
        action: "tmux_server.stop",
        resourceType: "user",
        resourceId: userId,
        decision: "allow",
        reason,
        data: { osUid: scopeUid, endedSessions: ended },
      });
    } catch (err) {
      logFailure("revocation", `audit write failed for ${userId}`, err);
      return { stopped, recordFailures: recordFailures + 1 };
    }
  }
  return { stopped, recordFailures };
}

function reportRevocationFailure(
  state: FoundationState,
  userId: string,
  reason: string,
  failure: "scope_stop_failed" | "session_record_failed",
  data: Record<string, unknown>,
): void {
  try {
    writeAuditEvent(state.db, {
      actorUserId: userId,
      action: "tmux_server.stop",
      resourceType: "user",
      resourceId: userId,
      decision: "deny",
      reason: failure,
      data: { ...data, revocationReason: reason },
    });
  } catch (err) {
    logFailure("revocation", `audit write failed for ${userId}`, err);
  }
  console.error(
    failure === "scope_stop_failed"
      ? `[revocation] could not prove the processes of user ${userId} stopped (uid ${data.osUid ?? "unknown"}): ${data.error}; that user's processes may still run`
      : `[revocation] stopped the processes of user ${userId}, but ${data.recordFailures} session record(s) could not be written`,
  );
}

/**
 * The conservative revocation subset (plan §5, Codex #6) — used for
 * `DELETE /api/grants/:id` and admin->member demotion. Only closes this
 * user's attachments to terminals owned by SOMEONE ELSE (those attachments
 * were authorized by the grant/role bundle that just changed); terminals the
 * user owns survive, since the owner short-circuit still authorizes them
 * regardless of role/grants.
 */
async function closeUserForeignAttachments(
  userId: string,
  reason: string,
): Promise<void> {
  const state = await getFoundationState();
  for (const [terminalId, sockets] of terminalSockets.entries()) {
    const term = terminals.get(terminalId);
    if (term && term.ownerId === userId) continue;
    for (const ws of sockets) {
      if (ws.data.actorUserId !== userId) continue;
      // Enforcement (close) before audit (Fix 4): the audit write is
      // best-effort and must never abort the sweep.
      try {
        ws.close();
      } catch {
        // ignore
      }
      try {
        writeAuditEvent(state.db, {
          actorUserId: userId,
          action: "terminal.revoked",
          resourceType: "terminal",
          resourceId: terminalId,
          decision: "allow",
          reason,
        });
      } catch (err) {
        logFailure("revocation", `audit write failed for ${terminalId}`, err);
      }
    }
  }
}

/**
 * Fix 2+3(b) (invariant §9.2/§9.7): re-validates a just-opened terminal
 * WebSocket AFTER registration (the `open()` websocket handler adds it to
 * `terminalSockets` before this runs). The pre-upgrade authorization check
 * and the socket actually opening are not atomic — a disable, grant
 * revocation, or role demotion can land in the interleave between them.
 * Extracted as a standalone helper (rather than inlined in `open()`) so it
 * is unit-testable without a real WebSocket connection. Skipped entirely
 * under legacy bypass (invariant §9.10 — those envs have no DB gating at
 * all, zero behavior change).
 */
export async function validateLiveSocket(
  state: FoundationState,
  wsData: WsData,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (isFoundationLegacyBypassEnabled()) return { ok: true };

  const user = getFoundationUserById(state.db, wsData.actorUserId);
  if (user?.disabled) {
    return { ok: false, reason: "user_disabled_postcheck" };
  }

  // Foreign attacher (not the terminal's owner): re-run the same
  // authorization decision the pre-upgrade gate used. If the grant or role
  // bundle that authorized this attach was revoked/demoted in the
  // interleave window, this denies and the caller closes the socket.
  if (wsData.actorUserId !== wsData.ownerId) {
    const decision = authorizeTerminalSessionAccess(state.db, {
      actorUserId: wsData.actorUserId,
      terminalId: wsData.terminalId,
      capability: "terminal.attach",
    });
    if (!decision.allow) {
      return { ok: false, reason: "grant_revoked_postcheck" };
    }
  }

  return { ok: true };
}

// Isolation plan slice I10: `backend` is a brokered terminal's own per-user
// backend (the account its attach runs as); every question then goes to that
// account's tmux server. Without one, the shared tmux server is asked, as
// before.
async function getTmuxSessionInfo(
  sessionName: string,
  backend?: BrokeredTmuxBackend,
): Promise<{
  cwd: string;
  cols: number;
  rows: number;
  panePid: number;
  paneCurrentCommand: string;
}> {
  if (backend) return backend.getSessionInfo(sessionName);
  if (!tmuxTerminalBackend) {
    return {
      cwd: process.env.HOME || "/",
      cols: 120,
      rows: 30,
      panePid: 0,
      paneCurrentCommand: "",
    };
  }
  return tmuxTerminalBackend.getSessionInfo(sessionName);
}

async function captureTmuxPane(
  sessionName: string,
  backend?: BrokeredTmuxBackend,
): Promise<string> {
  if (backend) return backend.capture(sessionName);
  return tmuxTerminalBackend ? tmuxTerminalBackend.capture(sessionName) : "";
}

// Reads a tmux terminal's new pipe output and processes it as pipe output
// (markers, notifications, titles, status reports; never shown). A read takes
// at most one cap (1 MiB); while the log holds more, the next read follows at
// once, after the event loop had a turn, up to PIPE_LOG_READS_PER_DRAIN reads
// (services/pipe-log-drain.ts), so a burst's last marker is not left for
// later pumps and only one piece is held at a time. After each read, the
// handle check, the offset move, the reset on a skip and the processing are
// one synchronous step: a handle replaced while a read was out takes nothing,
// and the handle that re-attaches resumes from this handle's offset.
async function drainTmuxPipe(term: Terminal): Promise<void> {
  if (!term.tmuxPipePath) return;
  // Single reader per terminal: the attention pump and /api/terminals polls
  // both drain the pipe; two concurrent reads from the same offset would
  // process the same bytes twice. The waiting caller gets nothing new.
  if (term.tmuxPipeRead) {
    await term.tmuxPipeRead.catch(() => {});
    return;
  }
  // Brokered terminals read their fd-safe spool via the per-uid backend; legacy
  // uses the shared tmux backend.
  const backend =
    (term.backend as BrokeredTmuxBackend | undefined) ?? tmuxTerminalBackend;
  if (!backend) return;
  const pipePath = term.tmuxPipePath;
  const read = drainPipeLog<TmuxPipeDelta>({
    readDelta: () => backend.readPipeDelta(pipePath, term.tmuxPipeOffset),
    isCurrent: () => terminals.get(term.id) === term,
    advance: (delta) => advanceTmuxPipe(term, delta),
    process: (chunk) =>
      processShellIntegrationChunk(term, chunk, {
        emitOutput: false,
        source: "pipe",
      }),
    // The per-user spool keeps a fixed 8 MiB, not half of the shared ceiling.
    maxReads: term.backend
      ? BROKERED_PIPE_READS_PER_DRAIN
      : PIPE_LOG_READS_PER_DRAIN,
  });
  term.tmuxPipeRead = read;
  try {
    await read;
  } finally {
    if (term.tmuxPipeRead === read) term.tmuxPipeRead = undefined;
  }
}

/** Moves the handle's pipe offset past a read it is about to process. */
function advanceTmuxPipe(term: Terminal, delta: TmuxPipeDelta): void {
  term.tmuxPipeOffset = delta.offset;
  // Limits S11b and the shared reader's cap: the read jumped over output it
  // did not read (a brokered log's freed part, a reader further behind than
  // the part kept, or a log that became shorter), so this chunk does not
  // continue the last one. Every
  // partial escape carried from the pipe is dropped, so none is completed by
  // unrelated bytes: the shell-marker carry, the notification parser's carry
  // and pending kitty notification, the window-title carry and the OSC 7501
  // carry. Parsed state (running, agent, the reports in force) is not a carry
  // and stays as it was.
  if (delta.skipped) {
    term.shellIntegrationCarry = "";
    term.notificationParse = createTerminalNotificationParseState();
    term.oscTitleParse = createOscTitleParseState();
    term.programStatusParse = createProgramStatusParseState();
  }
}

// The tmux backend that holds this terminal's session: the one that created it
// (a person's own tmux server), else the shared server. Asked anywhere else, tmux
// does not know the session.
function tmuxBackendOf(
  term: Terminal,
): BrokeredTmuxBackend | TmuxTerminalBackend | null {
  return (
    (term.backend as BrokeredTmuxBackend | undefined) ?? tmuxTerminalBackend
  );
}

// One resize at a time per terminal, the last requested size wins (bug R1).
// Unserialized resizes interleaved their steps (the window of one, the attach
// client of another), and resizing the PTY before the tmux window let
// tmux paint '│···' fill frames that wrapped into the browser's scrollback.
type TerminalResizeRunner = {
  run: (size: { cols: number; rows: number }) => Promise<void>;
  /** Whether the last size applied is known to have been taken. */
  taken: boolean;
};
const terminalResizeRunners = new WeakMap<Terminal, TerminalResizeRunner>();

/** Resolves false when it is not confirmed that the terminal took the size (a
 *  failure is logged here). */
async function requestTerminalResize(
  term: Terminal,
  cols: number,
  rows: number,
): Promise<boolean> {
  let runner = terminalResizeRunners.get(term);
  if (!runner) {
    const created: TerminalResizeRunner = {
      taken: true,
      run: createLatestWinsRunner(
        async (size: { cols: number; rows: number }) => {
          // A detached handle must not resize the session for its successor.
          if (terminals.get(term.id) !== term) {
            created.taken = false;
            return;
          }
          const backend = tmuxBackendOf(term);
          if (TMUX_BACKEND && term.sessionName && backend) {
            await backend.resizeAttached(
              term.sessionName,
              size.cols,
              size.rows,
              () => term.terminal.resize(size.cols, size.rows),
            );
          } else {
            term.terminal.resize(size.cols, size.rows);
          }
          created.taken = true;
        },
        (err) => {
          created.taken = false;
          logFailure("terminal", `resize failed for ${term.id}`, err);
        },
      ),
    };
    runner = created;
    terminalResizeRunners.set(term, runner);
  }
  await runner.run({ cols, rows });
  return runner.taken;
}

// Scroll control (slice M0): one ordered scroll queue per tmux-backed
// terminal. It coalesces wheel/PgUp history scrolls (±100), routes touch
// drags from tmux's live pane state, holds input behind a pending "back to
// latest" and sends `scroll-position` frames to `scroll=1` sockets. Keyed by
// the handle, so a re-attach (new Terminal object) starts clean.
const terminalScrollControllers = new WeakMap<
  Terminal,
  TerminalScrollController
>();

function scrollSubscribers(term: Terminal): ServerWebSocket<WsData>[] {
  const sockets = terminalSockets.get(term.id);
  if (!sockets) return [];
  return selectScrollSubscribers(sockets, (ws) => {
    const reconnectState = socketReconnectState.get(ws);
    return Boolean(reconnectState?.pendingReady || reconnectState?.replaying);
  });
}

function writeTerminalInputNow(term: Terminal, data: string) {
  try {
    term.terminal.write(data);
  } catch (err) {
    logFailure("terminal", `write failed for ${term.id}`, err);
  }
}

function getScrollController(term: Terminal): TerminalScrollController | null {
  if (!TMUX_BACKEND || !term.sessionName) return null;
  const existing = terminalScrollControllers.get(term);
  if (existing) return existing;
  const backend = term.backend ?? tmuxTerminalBackend;
  if (!backend) return null;
  const sessionName = term.sessionName;
  const controller = new TerminalScrollController(
    {
      readState: (signal) => backend.readScrollState(sessionName, { signal }),
      scrollHistory: (direction, lines, signal) =>
        backend.scrollHistory(sessionName, direction, lines, { signal }),
      scrollToPosition: (position, signal) =>
        backend.scrollToPosition(sessionName, position, { signal }),
      exitScroll: (signal) => backend.exitScroll(sessionName, { signal }),
      cancelScroll: (signal) => backend.cancelScroll(sessionName, { signal }),
      writeInput: (data) => writeTerminalInputNow(term, data),
      paneSize: () => ({ cols: term.cols, rows: term.rows }),
      subscribers: () => scrollSubscribers(term),
      isActive: () => terminals.get(term.id) === term,
    },
    {
      // Brokered and raw backends cannot read or position the pane: plain
      // history scrolling only, no frames, no input barrier.
      scrollControl: backend.supportsScrollControl,
      onError: (err) =>
        logFailure("tmux", `scroll control failed for ${term.id}`, err),
      // Drops and degraded exits; byte counts only, never input content.
      log: (message) => console.warn(`[scroll] ${term.id}: ${message}`),
    },
  );
  terminalScrollControllers.set(term, controller);
  return controller;
}

// Every input path (JSON `input`, raw text, binary) goes through here so
// input never overtakes a pending "back to latest". `scroll` is the socket's
// `scroll=1` URL flag: only those (touch) sockets get the server barrier that
// leaves copy-mode before typed input; desktop input keeps its old path.
function writeTerminalInput(term: Terminal, data: string, scroll: boolean) {
  const controller = terminalScrollControllers.get(term);
  if (controller) {
    controller.input(data, { scroll });
    return;
  }
  writeTerminalInputNow(term, data);
}

async function scrollTmuxSessionHistory(
  term: Terminal,
  direction: "up" | "down",
  lines: number,
): Promise<void> {
  await getScrollController(term)?.scrollRelative(direction, lines);
}

async function sendTmuxPaneCapture(
  ws: ServerWebSocket<WsData>,
  term: Terminal,
  terminalId: string,
  {
    clearFirst = true,
    waitMs = 0,
    reason = "capture",
  }: {
    clearFirst?: boolean;
    waitMs?: number;
    reason?: string;
  } = {},
): Promise<boolean> {
  if (waitMs > 0) {
    await sleep(waitMs);
  }
  if (ws.readyState !== 1 || !term.sessionName) return false;

  const output = await captureTmuxPane(
    term.sessionName,
    term.backend as BrokeredTmuxBackend | undefined,
  );
  if (!output || ws.readyState !== 1) return false;

  sendOutputText(
    ws,
    clearFirst
      ? tmuxReplayForTerminal(output)
      : formatTmuxCaptureForTerminal(output),
  );
  debug(
    `[reconnect] Sent ${output.length} bytes from tmux ${reason} for ${terminalId}`,
  );
  return true;
}

// Tells a page's terminal which modes are on (services/terminal-replay.ts
// has the why): for a tmux-backed terminal bracketed paste, which tmux turned
// on for its own client before this page existed. Sent when a page first
// connects and after every replay, so a pasted text arrives between the paste
// markers instead of as typed keys.
function sendClientModeRestore(ws: ServerWebSocket<WsData>, term: Terminal) {
  const restore = clientModeRestoreFor({
    tmuxBacked: Boolean(TMUX_BACKEND && term.sessionName),
  });
  if (!restore || ws.readyState !== 1) return;
  try {
    ws.send(restore);
  } catch {
    // The socket closed meanwhile; its reconnect sends it again.
  }
}

function replayScrollbackFallback(
  ws: ServerWebSocket<WsData>,
  term: Terminal,
  terminalId: string,
): boolean {
  const buffered = getScrollbackSnapshot(term);
  if (buffered && ws.readyState === 1) {
    sendOutputText(ws, buffered);
    debug(
      `[reconnect] Replayed ${buffered.length} bytes from in-memory scrollback for ${terminalId}`,
    );
    return true;
  }
  return false;
}

async function completeTmuxReconnectReplay(
  ws: ServerWebSocket<WsData>,
  terminalId: string,
  term: Terminal,
  reason: "client-ready" | "timeout" = "client-ready",
): Promise<void> {
  const reconnectState = socketReconnectState.get(ws);
  if (!reconnectState || reconnectState.replaying || ws.readyState !== 1) {
    return;
  }

  reconnectState.replaying = true;
  reconnectState.pendingReady = true;
  try {
    // Best-effort metadata delta replay (B6 D-B6-1): `output` events are no
    // longer persisted, so `lastEventId` only replays low-volume `state`
    // events and must NEVER suppress the capture/scrollback replay below —
    // screen content always comes from capture, not the event log.
    if (ws.data.type === "terminal" && ws.data.lastEventId !== null) {
      const state = await getFoundationState();
      const events = listTerminalEventsAfter(
        state.db,
        terminalId,
        ws.data.lastEventId,
        { kinds: ["state"] },
      );
      for (const ev of events) {
        if (ev.kind === "state" && ev.dataJson) {
          ws.send(JSON.stringify({ type: "terminal_state", ...ev.dataJson }));
        }
      }
      if (events.length > 0) {
        debug(
          `[reconnect] Delta-replayed ${events.length} state events after ${ws.data.lastEventId} for ${terminalId}`,
        );
      }
    }

    if (term.sessionName) {
      // The capture has the terminal's own size. Another view may have left the
      // window larger, so this keeps the order of a live resize: its page gets no
      // fill frame. A size tmux does not take is logged, and the replay goes on
      // at the size the window kept.
      await requestTerminalResize(term, term.cols, term.rows);
      const replayed = await sendTmuxPaneCapture(
        ws,
        term,
        terminalId,
        {
          waitMs: reason === "client-ready" ? 80 : 120,
          reason,
        },
      );
      if (!replayed) {
        replayScrollbackFallback(ws, term, terminalId);
      }
    } else {
      replayScrollbackFallback(ws, term, terminalId);
    }
    sendClientModeRestore(ws, term);

    sendReconnectLifecycle(ws, "replay-complete", {
      requiresRedraw: false,
    });
  } catch (err) {
    logFailure("reconnect", `tmux replay failed for ${terminalId}, falling back to in-memory buffer`, err);
    replayScrollbackFallback(ws, term, terminalId);
    sendClientModeRestore(ws, term);
    sendReconnectLifecycle(ws, "replay-complete", {
      requiresRedraw: false,
    });
  } finally {
    reconnectState.replaying = false;
    reconnectState.pendingReady = false;
    // Copy-mode lives in tmux and survives the reconnect: tell this socket
    // where the pane is before it starts handling output again.
    if (ws.data.scroll && ws.readyState === 1) {
      try {
        await getScrollController(term)?.emit(ws);
      } catch (err) {
        logFailure("reconnect", `scroll position failed for ${terminalId}`, err);
      }
    }
    sendReconnectLifecycle(ws, "ready");
    socketReconnectState.delete(ws);
  }
}

// One operator discovery at a time, shared by every list poll for 3 s. The
// operator screens it reads stay in memory for one rule evaluation each. While
// the host pauses reading, none begins; one that began takes its list of
// processes too.
const operatorDiscovery = createOperatorDiscoveryCache(
  () =>
    operatorConfig
      ? discoverOperators({
          config: operatorConfig,
          run: (argv) => runOperatorArgv(argv),
          readDir: readOperatorDir,
          statEntry: statOperatorEntry,
          processSnapshot: () => readProcessSnapshot(),
          evaluate: (agent, input) => evaluateAgentScreen(agent, input),
        })
      : Promise.resolve([]),
  { hold: hostHold },
);

// A blocked operator pushes like a blocked terminal (operator-alerts.ts).
// Nothing else polls the operators server-side, so the lifecycle timer below
// looks through the shared discovery above, which only reads their panes.
const operatorBlockedAlerts = createOperatorBlockedAlerts({
  discover: () => operatorDiscovery.get(),
  recipients: async () =>
    listPushSubscriptionUserIds((await getFoundationState()).db),
  mayView: (userId, operator) => operatorVisibleToPushUserId(userId, operator.cwd),
  send: (userId, operator) => notifyOperatorBlockedPush(userId, operator.name),
});

// GET /api/operators' decision for a user id instead of a request actor:
// the folder itself (no parent fallback) is inside the allowed roots and the
// user passes the operator and root capabilities. An e2e run never sees the
// host's operators, so it gets no alert either.
async function operatorVisibleToPushUserId(
  userId: string,
  cwd: string,
): Promise<boolean> {
  if (getE2ERunIdFromActorId(userId)) return false;
  const state = await getFoundationState();
  const fs = await import("fs/promises");
  let real: string;
  try {
    real = await fs.realpath(cwd);
  } catch {
    return false;
  }
  const resolved = await resolveTerminalStartDir(real);
  const rootId =
    resolved && resolved === real
      ? resolveFoundationRootIdForPath(state, resolved)
      : null;
  return operatorVisibleToPushUser({
    legacyBypass: isFoundationLegacyBypassEnabled(),
    edgeTrustedTunnel: isEdgeProtectedTunnelMode(process.env),
    bootstrapComplete: isBootstrapComplete(state),
    user: getFoundationUserById(state.db, userId),
    identityResolvesToUser: userIdentitiesResolveToUser(state.db, userId),
    rootId,
    hasGrant: (capability, resourceType, resourceId) =>
      hasScopedGrant(state.db, {
        userId,
        capability: capability as ScopedGrantCapability,
        resourceType,
        resourceId,
      }),
  });
}

// The deep link opens this user's attached view of the operator when there
// is one (the existing `?session=` click handling); otherwise the app, whose
// Agents panel lists the operator row.
async function notifyOperatorBlockedPush(userId: string, name: string) {
  let view: Terminal | null = null;
  for (const term of terminals.values()) {
    if (term.ownerId === userId && term.attachedOperator === name) {
      view = term;
      break;
    }
  }
  try {
    const state = await getFoundationState();
    const result = await dispatchOperatorBlockedPush({
      db: state.db,
      config: resolveWebPushConfig(process.env),
      userId,
      operatorName: name,
      url: view ? `/?session=${encodeURIComponent(view.id)}` : "/",
    });
    if (result.failed > 0) {
      console.warn(
        `[push] operator delivery failed for ${result.failed}/${result.attempted} subscription(s)`,
      );
    }
  } catch {
    // Never include an endpoint, encryption key, payload, or owner id here.
    console.warn("[push] operator delivery failed before dispatch");
  }
}

/**
 * One list of all processes, from the program that `start` starts, counted for
 * the host monitor. The count says "failed" for a program that could not be
 * started, ended with an error or listed nothing; the callers get what they
 * always got. It has no time limit, so one that hangs stays open. Only a test
 * gives a program of its own.
 */
export async function takeProcessSnapshot(
  start: () => { stdout: ReadableStream<Uint8Array>; exited: Promise<number> },
): Promise<ProcessSnapshot> {
  const read = countHostRead("process-list");
  let outcome: "whole" | "failed" = "failed";
  try {
    const proc = start();
    const output = await new Response(proc.stdout as ReadableStream).text();
    const exitCode = await proc.exited;
    const snapshot = parseProcessTable(output);
    if (exitCode === 0 && snapshot.argsByPid.size > 0) outcome = "whole";
    return snapshot;
  } finally {
    read?.end(outcome);
  }
}

function readProcessSnapshot(): Promise<ProcessSnapshot> {
  return takeProcessSnapshot(() =>
    Bun.spawn(["ps", "-eo", "pid=,ppid=,args="], {
      stdout: "pipe",
      stderr: "pipe",
    }),
  );
}

/**
 * What GET /api/terminals has while the host pauses reading. In an empty table
 * no process is found, not even the pane's own, which the sync takes as "not
 * known": it neither counts nor clears an agent.
 */
export const NO_PROCESSES: ProcessSnapshot = { argsByPid: new Map(), childrenByParent: new Map() };

// Drains tmux pipe logs between /api/terminals polls so agent notifications
// (and the web push they trigger) arrive while no browser tab is polling —
// hidden tabs are throttled and a closed browser does not poll at all.
// Same processing as the poll path (emitOutput:false); only the timing moves.
const TMUX_PIPE_PUMP_INTERVAL_MS = 2_000;
let tmuxPipePumpRunning = false;

// Speed R3: the log of a tmux terminal that printed is read shortly after
// the output, as the page's output-driven poll used to make the server do.
// The single-reader rule of drainTmuxPipe applies, as for the pump.
const outputPipeReads = createOutputPipeReadScheduler<Terminal>({
  read: async (term) => {
    if (shutdownInProgress || terminals.get(term.id) !== term) return;
    await drainTmuxPipe(term);
  },
});

async function pumpTmuxPipeOutput(): Promise<void> {
  if (!TMUX_BACKEND || tmuxPipePumpRunning || shutdownInProgress) return;
  tmuxPipePumpRunning = true;
  try {
    await pumpPipeDeltas(
      Array.from(terminals.values()).filter(
        (term) => term.sessionName && term.tmuxPipePath,
      ),
      {
        drain: (term) => drainTmuxPipe(term),
        isCurrent: (term) => terminals.get(term.id) === term,
        // Never awaited: a slow or wedged capture must not hold up the pipe
        // processing of the other terminals (or this flag).
        scheduleScreen: scheduleAgentScreenStatus,
      },
    );
    // After the reads, so every reader's offset is as far as it gets.
    await trimTmuxPipeLogs();
  } finally {
    tmuxPipePumpRunning = false;
  }
}

// Limits S11, part 1: each pipe log is kept near DECKTERM_PIPE_LOG_MAX_MB on
// disk by freeing what every reader has read (services/pipe-log-trim.ts has
// the invariant). The readers of a log are the handles attached to it (live)
// and the offsets kept across a detach (tmuxPipeResume, held); both are in
// this process only, and a restart starts every reader at the end of its log.
const pipeLogTrimmer = createPipeLogTrimmer({
  ceilingBytes: PIPE_LOG_CEILING_BYTES,
  // Asked right before each punch, so it walks the maps as they are then.
  readersOf: (path) => {
    const live: number[] = [];
    const held: number[] = [];
    for (const term of terminals.values()) {
      if (!term.exec && term.tmuxPipePath === path) live.push(term.tmuxPipeOffset);
    }
    for (const resume of tmuxPipeResume.values()) {
      if (resume.pipePath === path) held.push(resume.offset);
    }
    return { live, held };
  },
  // Before the punch starts: a held offset inside the range about to be freed
  // moves to its end, so a re-attach (even one while the punch runs) resumes
  // after the hole. If the punch then fails the raised offset stays: that
  // detached reader skips output it had not read, and nothing is read from a
  // hole.
  onFree: (path, end) => {
    for (const resume of tmuxPipeResume.values()) {
      if (resume.pipePath === path && resume.offset < end) resume.offset = end;
    }
  },
  onUnsupported: (why) =>
    console.error(
      `[tmux] pipe logs cannot be trimmed on this machine (${why}); each grows until its session ends`,
    ),
  onFailed: (path, why) =>
    logFailure("tmux", `pipe log trim failed for ${basename(path)}`, new Error(why)),
});

async function trimTmuxPipeLogs(): Promise<void> {
  // Under isolation each person's log is theirs and the service may only
  // read it: the capture program that writes it keeps it bounded itself
  // (limits S11b, docs/plans/2026-12-12-isolated-pipe-log-bound-design.md).
  if (!tmuxTerminalBackend || isOsIsolationEnabled(process.env)) return;
  await pipeLogTrimmer.run(await tmuxTerminalBackend.listPipeLogs());
}

// ---------------------------------------------------------------------------
// S1 screen-rule agent status (design 1.2-1.8). Scheduled by the pipe pump
// (and the working -> idle re-check) only when the pane printed something
// since the last evaluation or a grace/hold is pending; run off the pump, at
// most AGENT_SCREEN_CONCURRENCY captures at once and one per terminal. The
// capture is held in memory for this one evaluation and never logged or
// persisted.
// ---------------------------------------------------------------------------

let agentScreenRulesBroken = false;

const agentScreenDeps: AgentScreenDeps<Terminal> = {
  now: () => Date.now(),
  capture: (term) =>
    (term.backend ?? terminalBackend).captureVisible(term.sessionName!),
  isCurrent: (term) => terminals.get(term.id) === term,
  syncRecord: (term) => syncAgentStatusRecord(term),
  evaluate: (agent, input) => evaluateAgentScreen(agent, input),
  applyEffects: (term, effects) => runAgentStatusEffects(term, effects),
  rulesBroken: () => agentScreenRulesBroken,
  readCard: (term, screen, result) =>
    extractNeedsYouCard({
      ...needsYouContext(term, result),
      screen,
    }),
  onRulesBroken: (err) => {
    // A broken vendored manifest must not spam every tick; agentStatus
    // stays null and everything falls back to today's behaviour.
    agentScreenRulesBroken = true;
    console.error("[agent-status] screen rules failed to load:", err);
  },
};

/**
 * What the "needs you" card reader needs besides the screen: the agent, the
 * committed status, the rule that read this screen as blocked (or the
 * record's, only when the status came from the agent's own report), the
 * reported kind and the pane width.
 */
function needsYouContext(
  term: Terminal,
  result: { state: string; ruleId: string },
) {
  const record = term.agentStatusRecord;
  const current = record.agentName !== null && record.agentName === term.agentName;
  return {
    agent: term.agentName,
    status: current ? record.status : null,
    rule: needsYouRule(result, record.rule),
    reportedKind: record.reportedKind,
    cols: term.cols,
  };
}

/**
 * The card a row of GET /api/terminals carries: only to someone who may see
 * this terminal's screen (the attach check, without an audit row: it is
 * asked on every poll), only while the agent waits.
 */
function terminalNeedsYou(
  state: FoundationState,
  term: Terminal,
  viewerId: string,
): NeedsYouCard | null {
  const card = term.needsYouCard;
  const record = term.agentStatusRecord;
  if (!card || record.agentName !== term.agentName) return null;
  if (record.status !== "blocked") return null;
  return needsYouPayload({
    card,
    agentName: term.agentName,
    status: record.status,
    mayViewScreen: mayViewTerminalScreen(state, term, viewerId),
  });
}

/**
 * Whether this person may see the terminal's screen: the attach check,
 * without an audit row. A card is screen text, so every place that hands one
 * out asks this (the terminal list, and a refused answer's "the card now on
 * screen"): the right to type alone does not show the screen.
 */
function mayViewTerminalScreen(
  state: FoundationState,
  term: Terminal,
  viewerId: string,
): boolean {
  return isFoundationLegacyBypassEnabled()
    ? term.ownerId === viewerId
    : authorizeTerminalAttach(state.db, {
        actorUserId: viewerId,
        terminalId: term.id,
      }).allow;
}

/**
 * Input that did not come over the terminal's socket (the "needs you"
 * card's answer): the same steps as the socket's input branch, then the same
 * write path, which under per-user isolation is the person's own account.
 */
function deliverTerminalInput(term: Terminal, data: string, scroll: boolean) {
  term.lastActivityAt = Date.now();
  if (term.agentName && hasVisibleUserInput(data)) {
    term.agentHasUserPrompt = true;
    clearAgentRespondingTimer(term);
    if (term.agentState !== "thinking") {
      term.agentState = "thinking";
      broadcastTerminalState(term);
    }
  }
  writeTerminalInput(term, data, scroll);
}

// Answers to "needs you" cards: per person, a few taps a second at most.
const NEEDS_YOU_ANSWER_WINDOW_MS = 10_000;
const needsYouAnswerLimiter = createTerminalRateLimiter({
  windowMs: NEEDS_YOU_ANSWER_WINDOW_MS,
  perUserMax: 10,
  globalMax: 200,
});

const agentScreenScheduler = createBoundedScheduler<Terminal>({
  concurrency: AGENT_SCREEN_CONCURRENCY,
  run: async (term) => {
    if (shutdownInProgress || terminals.get(term.id) !== term) return;
    await runAgentScreenEvaluation(term, agentScreenDeps);
  },
  onError: (term, err) =>
    logFailure("agent-status", `evaluation failed for ${term.id}`, err),
});

function scheduleAgentScreenStatus(term: Terminal) {
  if (agentScreenEvaluationDue(term, agentScreenDeps)) {
    agentScreenScheduler.schedule(term);
  }
}

function runAgentStatusEffects(term: Terminal, effects: AgentStatusEffect[]) {
  for (const effect of effects) {
    if (effect.type === "raise") {
      const applied = applyAgentAttention(term.attention, effect.kind, {
        now: Date.now(),
        source: effect.source,
        rule: effect.rule,
        resolvesBlocked: effect.resolvesBlocked === true,
      });
      term.attention = applied.tracker;
    } else if (effect.type === "push") {
      notifyCompletionPush(term, effect.kind);
    } else if (effect.type === "nudge") {
      agentsChangedCoalescer.notify(term.ownerId);
    } else if (effect.type === "recheck") {
      if (term.agentStatusRecheckTimer) {
        clearTimeout(term.agentStatusRecheckTimer);
      }
      term.agentStatusRecheckTimer = setTimeout(
        () => {
          term.agentStatusRecheckTimer = null;
          if (terminals.get(term.id) !== term || shutdownInProgress) return;
          scheduleAgentScreenStatus(term);
        },
        Math.max(0, effect.at - Date.now()),
      );
    }
  }
}

// `{type:"agents_changed"}` to the owner's `agents=1` terminal sockets,
// coalesced to at most one per 500 ms per owner. Content-free: the page
// refetches /api/terminals.
const AGENTS_CHANGED_FRAME = JSON.stringify({ type: "agents_changed" });
const agentsChangedCoalescer = createAgentsChangedCoalescer({
  send: (ownerId) => {
    for (const sockets of terminalSockets.values()) {
      for (const ws of selectAgentsChangedSockets(sockets, ownerId)) {
        try {
          ws.send(AGENTS_CHANGED_FRAME);
        } catch {
          // WebSocket closed
        }
      }
    }
  },
});

// A session title change alone reaches the frame above at most once per 5 s
// per session (agent-title.ts): a program that keeps rewriting its title
// cannot make every page of its owner refetch the list.
const agentTitleSignal = createAgentTitleSignal({
  send: (ownerId) => agentsChangedCoalescer.notify(ownerId),
});

// Pass a snapshot to share one `ps` run across many sessions (GET
// /api/terminals); without one a fresh snapshot is taken.
async function getProcessTreeArgs(
  rootPid: number,
  snapshot?: ProcessSnapshot | Promise<ProcessSnapshot>,
): Promise<string[]> {
  if (!Number.isInteger(rootPid) || rootPid <= 0) return [];
  return collectProcessTreeArgs(
    await (snapshot ?? readProcessSnapshot()),
    rootPid,
  );
}

/** The tree of a pane's process in one snapshot, for the runtime sync; null: not known. */
export function readPaneProcessTree(
  panePid: number,
  snapshot: Promise<ProcessSnapshot>,
): Promise<string[] | null> {
  return getProcessTreeArgs(panePid, snapshot).then(
    // The tree always contains the pane process itself; an empty one
    // means the ps snapshot failed, so the sample is inconclusive.
    (args) => (args.length > 0 ? args : null),
    () => null,
  );
}

// S12: the argument lines of every process running in a terminal, read now
// (a fresh ps, never a shared snapshot); null when they cannot be read. A tmux
// terminal is read from its pane's process (a brokered one only when the
// person owns it), a raw one from its shell.
async function readTerminalProcessTree(
  term: Terminal,
): Promise<string[] | null> {
  if (terminals.get(term.id) !== term) return null;
  let rootPid = 0;
  if (TMUX_BACKEND && term.sessionName) {
    const ownBackend = term.exec
      ? (term.backend as BrokeredTmuxBackend | undefined)
      : undefined;
    if (term.exec && !ownBackend) return null;
    rootPid = (await getTmuxSessionInfo(term.sessionName, ownBackend)).panePid;
    if (
      rootPid > 0 &&
      term.exec &&
      !(await paneProcessOwnedBy(rootPid, term.exec.uid))
    ) {
      return null;
    }
  } else {
    rootPid = term.proc?.pid ?? 0;
  }
  if (!(rootPid > 0)) return null;
  const args = await getProcessTreeArgs(rootPid, readProcessSnapshot());
  // The tree always holds the root process itself: empty means ps failed.
  return args.length > 0 ? args : null;
}

// Isolation plan slice I10 (round 2): a folder claimed by a brokered pane is
// shown only when it is an absolute path of at most 4096 characters with no
// control character (C0, DEL, and since round 3 C1: U+0080 to U+009F).
const REPORTED_CWD_MAX_LENGTH = 4096;
function isUsableReportedCwd(path: string): boolean {
  if (!path.startsWith("/") || path.length > REPORTED_CWD_MAX_LENGTH) {
    return false;
  }
  for (let i = 0; i < path.length; i++) {
    const code = path.charCodeAt(i);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return false;
  }
  return true;
}

/** Whether the process the person's own tmux server names is that person's. */
function paneProcessOwnedBy(pid: number, uid: number): Promise<boolean> {
  return readProcessOwnerUid(pid).then(
    (owner) => owner === uid,
    () => false,
  );
}

// Limits S11, part 3: how long GET /api/terminals waits for one row's tmux
// work (a restore or a runtime sync). A healthy tmux answers in milliseconds;
// past this the row is answered from what the server knows, with
// `stale: true`, and the work finishes in the background (each tmux call in
// it is bounded on its own, services/tmux-terminal-backend.ts).
const CATALOG_TMUX_WAIT_MS = 2_500;

async function withinCatalogWait<T>(
  work: Promise<T>,
): Promise<{ done: true; value: T } | { done: false }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work.then((value) => ({ done: true as const, value })),
      new Promise<{ done: false }>((resolve) => {
        timer = setTimeout(() => resolve({ done: false }), CATALOG_TMUX_WAIT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// Concurrent and back-to-back /api/terminals polls (every open tab polls)
// share one tmux runtime sync per terminal for this long.
const TMUX_RUNTIME_SYNC_TTL_MS = 2000;
const tmuxRuntimeSyncFlights = createSingleFlightCache<Terminal, void>({
  ttlMs: TMUX_RUNTIME_SYNC_TTL_MS,
});

function syncTmuxRuntimeStateShared(
  term: Terminal,
  getProcessSnapshot: () => Promise<ProcessSnapshot>,
): Promise<void> {
  return tmuxRuntimeSyncFlights.run(term, () =>
    syncTmuxRuntimeState(term, getProcessSnapshot),
  );
}

async function syncTmuxRuntimeState(
  term: Terminal,
  getProcessSnapshot: () => Promise<ProcessSnapshot> = readProcessSnapshot,
): Promise<void> {
  if (!TMUX_BACKEND || !term.sessionName) return;
  // Isolation plan slice I10: a brokered terminal's pane lives in its own
  // account's tmux server, so pane info and capture are asked of the backend
  // its attach runs through, never the shared server. A brokered terminal
  // without that backend is not asked about at all.
  const ownBackend = term.exec
    ? (term.backend as BrokeredTmuxBackend | undefined)
    : undefined;
  if (term.exec && !ownBackend) return;

  await drainTmuxPipe(term);

  // Brokered (round 2): every question is a sudo run of the root helper, so
  // the pane is asked at the pace of brokered-sync-pace. The output count is
  // taken before asking, so output that arrives during the questions makes
  // the next sync ask again.
  const outputMark = term.paneOutputSeq ?? 0;
  if (ownBackend) {
    const pace = (term.brokeredSyncPace ??= newBrokeredSyncPace());
    const now = Date.now();
    if (!shouldAskBrokeredPane(pace, { now, outputSeq: outputMark })) return;
    pace.lastAskedAt = now;
  }

  const { cwd, panePid, paneCurrentCommand } = await getTmuxSessionInfo(
    term.sessionName,
    ownBackend,
  );
  if (ownBackend) {
    // Brokered: the answer is the person's claim. An unusable one (a broker
    // before protocol 3, a refusal, a wrong shape, a folder that is not a
    // plain absolute path) changes nothing, and no capture is asked for. A
    // usable folder is shown, never trusted: `term.cwd` keeps the folder the
    // server checked. (Round 3: it is shown only once the capture is usable
    // too, below.)
    if (panePid <= 0 || !isUsableReportedCwd(cwd)) return;
  } else if (cwd) {
    term.cwd = cwd;
  }

  const readProcessTree = () => readPaneProcessTree(panePid, getProcessSnapshot());
  const [capture, processTree] = await Promise.all([
    // No answer from tmux is not an empty screen: give up this sync and
    // keep what is known (limits S11). Other failures read as before.
    captureTmuxPane(term.sessionName, ownBackend).catch((err) => {
      if (err instanceof TmuxNoAnswerError) throw err;
      return "";
    }),
    panePid > 0
      ? ownBackend
        ? // Brokered: only a pane process the person owns is read; any other
          // answer is inconclusive, like a failed ps.
          paneProcessOwnedBy(panePid, term.exec!.uid).then((owned) =>
            owned ? readProcessTree() : null,
          )
        : readProcessTree()
      : Promise.resolve([]),
  ]);
  // Brokered: a live pane always prints its rows, so an empty capture is a
  // refused or failed one; the running and agent state stay as they were.
  // The folder is part of that state: a failed capture changes no part of it.
  if (ownBackend && !capture) return;
  if (ownBackend) {
    term.reportedCwd = cwd;
    term.brokeredSyncPace!.lastUsableOutputSeq = outputMark;
  }
  const nextRuntimeState = inferTmuxRuntimeState({
    paneCurrentCommand,
    processTree,
    capture,
    previousCapture: term.lastTmuxCapture,
    previousState: {
      running: term.running,
      lastExitCode: term.lastExitCode,
      agentName: term.agentName,
      agentState: term.agentState,
      agentMissedSamples: term.agentMissedSamples,
    },
    hasUserPrompted: term.agentHasUserPrompt,
    agentMarkerActive: term.agentMarkerActive,
  });

  if (term.agentName && term.agentName !== nextRuntimeState.agentName) {
    clearAgentRespondingTimer(term);
  }

  term.running = nextRuntimeState.running;
  term.lastExitCode = nextRuntimeState.lastExitCode;
  if (term.agentName !== nextRuntimeState.agentName) {
    term.agentName = nextRuntimeState.agentName;
    onTerminalAgentChanged(term);
  }
  term.agentState = nextRuntimeState.agentState;
  term.agentMissedSamples = nextRuntimeState.agentMissedSamples || 0;
  // null = the ps snapshot failed, no pane pid = the tmux read failed: both
  // inconclusive, keep what was known.
  // Brokered: not re-read from a tree the person's own server pointed at.
  if (!term.exec && processTree && panePid > 0 && operatorConfig) {
    term.attachedOperator = parseOperatorAttachClient(
      processTree,
      operatorConfig.dir,
    );
  }
  if (!nextRuntimeState.agentName) {
    term.agentHasUserPrompt = false;
    term.agentMarkerActive = false;
  }
  term.lastTmuxCapture = capture;

  if (term.agentState === "responding") {
    scheduleAgentThinkingFallback(term);
  } else {
    clearAgentRespondingTimer(term);
  }
}

async function createManagedTerminal({
  id = crypto.randomUUID(),
  cwd,
  cols,
  rows,
  ownerId,
  ownerEmail,
  sessionName,
  createTmuxSession = false,
  initialRuntimeState,
  initialLastExitCode = null,
  initialScrollback = "",
  exec,
  attachCwd,
  paneOptions,
}: {
  id?: string;
  cwd: string;
  /** Server-decided pane command / no-transcript (operator attached view). */
  paneOptions?: TerminalCreateSessionOptions;
  /** Where to spawn the attach client, when it differs from `cwd`. */
  attachCwd?: string;
  cols: number;
  rows: number;
  ownerId: string;
  ownerEmail: string;
  sessionName?: string;
  createTmuxSession?: boolean;
  initialRuntimeState?: {
    running: boolean;
    agentName: "codex" | "claude" | null;
    agentState: "thinking" | "responding" | null;
  };
  initialLastExitCode?: number | null;
  initialScrollback?: string;
  /** B2: when set, spawn the PTY through the broker as this mapped uid. */
  exec?: BrokeredExecContext;
}): Promise<Terminal> {
  const terminal = createTerminalHandle(id, cols, rows);
  let activeSessionName = sessionName;
  // Brokered context selects a per-uid backend; legacy uses the shared one
  // (invariant §7.1 — absent exec ⇒ byte-identical legacy path).
  const backend: TerminalBackend = exec
    ? backendForExec(exec)
    : terminalBackend;

  // Identity guard. A re-attach after a detach registers a NEWER handle under
  // the same id; this handle's exit must never end, close or remove that one.
  //
  // Isolation plan slice I8 (round 3): an EMPTY slot belongs to this handle
  // only when it is the latest handle registered under the id. A handle
  // superseded by a newer one that has since detached (slot empty, its retry
  // pending) must not end the row or cancel that retry. A handle that never
  // registered keeps the old answer.
  let handleGeneration: number | null = null;
  const ownsTerminalSlot = () => {
    const current = terminals.get(id);
    if (current) return current.terminal === terminal;
    if (handleGeneration === null) return true;
    return latestHandleGeneration.get(id) === handleGeneration;
  };

  // `registered` flips when this call puts its handle into `terminals`;
  // `handleSettled` resolves then, or when the attach fails before that. The
  // tmux exit path waits for it, so an attach client that dies while the
  // handle is still being built is not judged against an empty slot.
  let registered = false;
  let markHandleSettled!: () => void;
  const handleSettled = new Promise<void>((resolve) => {
    markHandleSettled = resolve;
  });

  const finalizeTerminalExit = (
    exitCode: number,
    signalCode?: number | NodeJS.Signals | null,
  ) => {
    if (!ownsTerminalSlot()) {
      debug(
        `Stale attach for terminal ${id} exited; a newer attach owns it, leaving it alone`,
      );
      terminal.close();
      return;
    }
    debug(
      `Terminal ${id}${activeSessionName ? ` (tmux: ${activeSessionName})` : ""} exited: code=${exitCode}, signal=${signalCode}`,
    );
    // The output ends here: what the decoder held goes out before the exit.
    flushTerminalOutput(id, terminal);
    closeTerminalSockets(id, JSON.stringify({ type: "exit", code: exitCode }));
    // A terminal this process has taken down on purpose: the row is written by
    // what did that (an end writes it before, a revocation once its stop is
    // proven). This exit only cleans up and tells the listeners.
    const takenDown = registered && !terminals.has(id);
    // Isolation plan slice I8 (round 2): a row a revocation keeps until its
    // stop is proven is ended by that revocation, not by this exit.
    // Read here and again at the write itself (round 3): a revocation may
    // keep the row while the foundation state is awaited, and a row kept at
    // this exit stays kept for this handle even if a later handle clears the
    // mark before the write runs (the reviewer's re-check).
    const keptAtExit = rowsKeptForRevocation.has(id);
    if (!takenDown) {
      void trackShutdownWrite(getFoundationState()
        .then((state) => {
          if (keptAtExit || rowsKeptForRevocation.has(id)) return;
          const wasActive = getTerminalSession(state.db, id)?.status === "active";
          markTerminalSessionEnded(state.db, id);
          if (wasActive) {
            logSessionGone(
              id,
              `${activeSessionName ? "tmux client" : "program"} exited: code ${exitCode}, signal ${signalCode ?? "none"}`,
            );
          }
        })
        .catch((err) => logFailure("sessions", `failed to mark session ${id} ended`, err)));
    }
    latestHandleGeneration.delete(id);
    notifyTerminalExit(ownerId, id);
    removeTerminalState(id);
    forgetTmuxReattach(id);
    terminal.close();
  };

  // The tmux session outlived its attach client: drop this attach only. A
  // plain close (no exit frame) makes ReconnectingWebSocket reconnect, and
  // the upgrade lazily re-attaches through restoreRecordedTmuxSession. With
  // no browser around, the server re-attaches by itself (backoff + cap), so
  // the pipe pump and the reapers keep covering the session; the pipe offset
  // is handed over so the gap's markers are processed once.
  const detachDeadAttach = (
    exitCode: number,
    signalCode: number | NodeJS.Signals | null | undefined,
    sessionName: string,
    liveness: TmuxSessionLiveness,
  ) => {
    console.warn(
      `[lifecycle] attach client for ${id} exited (code=${exitCode}, signal=${signalCode ?? "none"}) but tmux session ${sessionName} is ${liveness}; detaching, row stays active`,
    );
    const current = terminals.get(id);
    if (current?.terminal === terminal) {
      rememberTmuxPipeResume(current);
      closeTerminalSockets(id);
      removeTerminalState(id);
      scheduleTmuxReattach(id, Date.now() - attachStartedAt);
    }
    terminal.close();
  };

  // The attach client of a linked view has exited. While something else uses
  // the session, only the view ends; else the session is stopped first, and a
  // stop that is not proven keeps the row active, without a terminal.
  const endExitedView = async (
    exitCode: number,
    signalCode: number | NodeJS.Signals | null | undefined,
    sessionName: string,
  ) => {
    await handleSettled;
    const state = await getFoundationState();
    const isHeld = () => registered && terminals.get(id)?.terminal === terminal;
    if (isHeld() && !shutdownInProgress) {
      // The output ends here: it goes out before the exit frame.
      flushTerminalOutput(id, terminal);
      await runAutomaticEnd(
        endOfLinkedView(state, id, {
          socketMessage: JSON.stringify({ type: "exit", code: exitCode }),
        }),
      );
      // Somebody else may be ending it at this moment.
      await runningEndOf(id, sessionName);
    }
    if (shutdownInProgress) return;
    if (!isHeld()) {
      // Whatever took the terminal down has written the row or will: this only
      // cleans up and tells the exit listeners.
      finalizeTerminalExit(exitCode, signalCode);
      return;
    }
    console.warn(
      `[lifecycle] attach client for linked view ${id} exited (code=${exitCode}, signal=${signalCode ?? "none"}) and tmux session ${sessionName} is not proven stopped; detaching, row stays active`,
    );
    closeTerminalSockets(id);
    removeTerminalState(id);
    terminal.close();
  };

  // An end of this session that runs decides first. When it succeeds, the
  // terminal is gone and its row written; when it fails, the terminal is
  // still there and this exit is judged like any other.
  const closeAndRemoveTerminal = (
    exitCode: number,
    signalCode?: number | NodeJS.Signals | null,
  ) => {
    const ending = runningEndOf(id, activeSessionName);
    if (!ending) {
      judgeAttachExit(exitCode, signalCode);
      return;
    }
    void ending
      .then(() => judgeAttachExit(exitCode, signalCode))
      .catch((err) => {
        console.error(
          `[lifecycle] attach exit handling failed for ${id}:`,
          err,
        );
      });
  };

  const judgeAttachExit = (
    exitCode: number,
    signalCode?: number | NodeJS.Signals | null,
  ) => {
    // Deploy detach, not a real terminal exit: the shutdown routine already
    // closed the sockets and (raw mode only) persisted ended synchronously.
    if (shutdownInProgress) return;
    // tmux: the PTY is a `tmux attach-session` client, and its exit is not
    // proof the session ended — detach-client, a stray or child-first kill,
    // or the OOM killer all leave the pane running. Probe before any DB
    // write; only a session proven missing is a terminal exit. Raw terminals
    // keep the direct path; a linked view (a second client on another
    // terminal's session) is not attached again and ends on its own path.
    const probedSessionName = activeSessionName;
    if (!TMUX_BACKEND || probedSessionName === undefined) {
      finalizeTerminalExit(exitCode, signalCode);
      return;
    }
    const ownSessionName = buildTmuxSessionName({
      namespace: TMUX_SESSION_NAMESPACE,
      terminalId: id,
    });
    if (probedSessionName !== ownSessionName) {
      // With isolation off a brokered handle keeps the direct path.
      if (exec && !isOsIsolationEnabled(process.env)) {
        finalizeTerminalExit(exitCode, signalCode);
        return;
      }
      void endExitedView(exitCode, signalCode, probedSessionName).catch((err) => {
        console.error(
          `[lifecycle] attach exit handling failed for ${id}:`,
          err,
        );
      });
      return;
    }
    let probe: Promise<TmuxSessionLiveness>;
    if (exec) {
      // Isolation plan slice I8 (design 5.6): a brokered session is probed
      // only through its own account's backend (the account this attach ran
      // as), never on the shared tmux server. "missing" is proven absence
      // there; no answer, a timeout or a failed probe is "unknown", which
      // detaches. The re-attach goes through restoreRecordedTmuxSession,
      // whose brokered branch judges the row again by the adoption decision
      // and counts the attach as a create in flight of its person. With
      // isolation off a brokered handle keeps the direct path.
      if (!isOsIsolationEnabled(process.env)) {
        finalizeTerminalExit(exitCode, signalCode);
        return;
      }
      probe = brokeredTmuxCache
        .get(exec)
        .sessionLiveness(probedSessionName)
        .catch((): TmuxSessionLiveness => "unknown");
    } else {
      if (!tmuxTerminalBackend) {
        finalizeTerminalExit(exitCode, signalCode);
        return;
      }
      probe = tmuxTerminalBackend.sessionLiveness(probedSessionName);
    }
    void Promise.all([probe, handleSettled])
      .then(async ([liveness]) => {
        // An end that began during the probe decides before its answer does.
        await runningEndOf(id, probedSessionName);
        if (shutdownInProgress) return;
        // An end and a revocation take the handle down themselves: a
        // registered handle that is gone now was torn down on purpose, which
        // stays a terminal exit whatever tmux says.
        const tornDown = registered && !terminals.has(id);
        if (liveness === "missing" || tornDown) {
          finalizeTerminalExit(exitCode, signalCode);
          // The shell has exited, so no stop deleted what the session printed.
          if (liveness === "missing" && !exec && tmuxTerminalBackend) {
            await trackShutdownWrite(
              tmuxTerminalBackend.deletePipeLog(probedSessionName),
            );
          }
        } else {
          detachDeadAttach(exitCode, signalCode, probedSessionName, liveness);
        }
      })
      .catch((err) => {
        console.error(
          `[lifecycle] attach exit handling failed for ${id}:`,
          err,
        );
      });
  };

  let tmuxPipePath: string | null = null;
  let tmuxPipeOffset = 0;
  let tmuxSessionCreated: number | null = null;

  if (createTmuxSession || !TMUX_BACKEND) {
    let backendSession: Awaited<ReturnType<TerminalBackend["createSession"]>>;
    try {
      backendSession = await backend.createSession(
        id,
        cwd,
        cols,
        rows,
        ownerId,
        ownerEmail,
        paneOptions,
      );
    } catch (err) {
      // Nothing was registered yet: release the PTY handle so a refused
      // create (e.g. an unverified tmux environment) leaks nothing.
      markHandleSettled();
      try {
        terminal.close();
      } catch {
        // already closed
      }
      throw err;
    }
    if (TMUX_BACKEND) {
      activeSessionName = backendSession.sessionName;
    }
    tmuxPipePath = backendSession.pipePath || null;
    tmuxPipeOffset = backendSession.pipeOffset || 0;
    tmuxSessionCreated = backendSession.tmuxSessionCreated ?? null;
  }

  const attachSessionName = activeSessionName || id;
  const attachStartedAt = Date.now();
  let attachResult: TerminalBackendAttachResult;
  try {
    attachResult = await backend.attach(attachSessionName, {
      cwd: attachCwd || cwd,
      cols,
      rows,
      terminal,
      waitForClient: TMUX_BACKEND,
      exec,
      onExit(
        _proc: Subprocess,
        exitCode: number | null,
        signalCode?: number | NodeJS.Signals | null,
      ) {
        closeAndRemoveTerminal(exitCode ?? 0, signalCode);
      },
    });
  } catch (err) {
    markHandleSettled();
    throw err;
  }
  const proc = attachResult.proc as Subprocess;
  tmuxPipePath = attachResult.pipePath ?? tmuxPipePath;
  tmuxPipeOffset = attachResult.pipeOffset ?? tmuxPipeOffset;
  // Re-attach after a dead attach: resume where the dropped handle stopped
  // (never past the current end of the log).
  const pipeResume = tmuxPipeResume.get(id);
  const resumePipe =
    pipeResume && tmuxPipePath && pipeResume.pipePath === tmuxPipePath
      ? pipeResume
      : null;
  if (resumePipe) {
    tmuxPipeOffset = Math.min(resumePipe.offset, tmuxPipeOffset);
  }

  // A re-attach with nothing kept in this process (a service restart, a lazy
  // restore): the pane's title from before is not in what this attach will
  // read, so it is read back from the log's tail (shared tmux server only;
  // a brokered terminal's log is the capture spool of that person's account,
  // which has its own guarded reader in brokered-tmux-backend.ts and no tail
  // read, so such a terminal starts without a title).
  let recoveredOscTitle = "";
  if (
    TMUX_BACKEND &&
    !createTmuxSession &&
    !resumePipe &&
    !exec &&
    tmuxPipePath &&
    tmuxTerminalBackend
  ) {
    const tail = await tmuxTerminalBackend.readPipeTail(
      tmuxPipePath,
      tmuxPipeOffset,
      TITLE_RECOVERY_TAIL_BYTES,
    );
    recoveredOscTitle =
      latestOscTitleSinceCommandStart(tail.text, {
        wholeLog: tail.wholeLog,
      }) ?? "";
  }

  const now = Date.now();
  // Same agent on a re-attach: keep its episode instead of pushing again.
  const agentResume = resumeAgentScreenState(
    resumePipe,
    initialRuntimeState?.agentName || null,
    now,
  );
  const managedTerminal: Terminal = {
    id,
    proc,
    terminal,
    cwd,
    cols,
    rows,
    createdAt: now,
    lastActivityAt: now,
    lastOutputAt: now,
    lastDetachedAt: now, // starts as detached/unattached
    ownerId,
    ownerEmail,
    sessionName,
    scrollback: [],
    scrollbackBytes: 0,
    scrollbackChunkBytes: [],
    hadSocketConnection: false,
    running: initialRuntimeState?.running || false,
    lastExitCode:
      typeof initialLastExitCode === "number" ? initialLastExitCode : null,
    agentName: initialRuntimeState?.agentName || null,
    agentState: initialRuntimeState?.agentState || null,
    agentHasUserPrompt: Boolean(initialRuntimeState?.agentName),
    agentMarkerActive: false,
    agentMissedSamples: 0,
    agentTurnCompletedAt: null,
    agentRespondingTimer: null,
    recentTools: [],
    toolRate: { windowStart: 0, count: 0 },
    notificationParse:
      resumePipe?.notificationParse ?? createTerminalNotificationParseState(),
    attention:
      agentResume.sameAgent && resumePipe
        ? resumePipe.attention
        : createAttentionTracker(),
    lastInputPushAt: agentResume.lastInputPushAt,
    lastCompletionPushAt: agentResume.lastCompletionPushAt,
    agentOscTitle: resumePipe?.agentOscTitle ?? recoveredOscTitle,
    oscTitleParse: resumePipe?.oscTitleParse ?? createOscTitleParseState(),
    programStatusParse:
      resumePipe?.programStatusParse ?? createProgramStatusParseState(),
    agentOscProgress:
      agentResume.sameAgent && resumePipe ? resumePipe.agentOscProgress : "",
    agentStatusRecord: agentResume.agentStatusRecord,
    agentScreenDirty: agentResume.agentScreenDirty,
    agentStatusBusy: false,
    agentStatusRecheckTimer: null,
    shellIntegrationCarry: resumePipe?.shellIntegrationCarry ?? "",
    lastTmuxCapture: initialScrollback,
    tmuxPipePath,
    tmuxPipeOffset,
    exec,
    backend: exec ? backend : undefined,
    ...(exec ? { tmuxSessionCreated } : {}),
  };

  terminals.set(id, managedTerminal);
  registered = true;
  // A restored raw title (kept from the dropped handle, or read back above)
  // is shown again for the agent detected at the re-attach.
  updateShownAgentTitle(managedTerminal);
  // The person's other pages refresh their session list on this signal
  // (speed R3): a session opened here appears there without a poll.
  agentsChangedCoalescer.notify(managedTerminal.ownerId);
  handleGeneration = ++terminalHandleGenerations;
  latestHandleGeneration.set(id, handleGeneration);
  // A row kept by a failed revocation stop and restored later: this handle's
  // real exit must end it again.
  rowsKeptForRevocation.delete(id);
  if (pipeResume) tmuxPipeResume.delete(id);
  getTerminalSockets(id);
  markHandleSettled();
  if (initialScrollback) {
    // Recovery keeps the raw snapshot above for runtime-state inference, but
    // the fallback is terminal-bound and therefore needs terminal newlines.
    appendScrollback(id, formatTmuxCaptureForTerminal(initialScrollback));
  }
  if (managedTerminal.agentState === "responding") {
    scheduleAgentThinkingFallback(managedTerminal);
  }
  debug(`Terminal ${id} created with PID ${proc.pid}`);

  return managedTerminal;
}

// Thrown by createOwnedTerminal under requireCwd: the folder is not there.
class SpawnFolderUnavailableError extends Error {}

async function createOwnedTerminal({
  cwd,
  cols = 120,
  rows = 30,
  ownerId,
  ownerEmail,
  exec,
  paneOptions,
  requireCwd = false,
}: {
  cwd: string;
  cols?: number;
  rows?: number;
  ownerId: string;
  ownerEmail: string;
  /** B2: brokered execution context (mapped uid) when isolation is active. */
  exec?: BrokeredExecContext;
  paneOptions?: TerminalCreateSessionOptions;
  /**
   * The task spawn path only: cwd is a verified real folder, and when it is
   * not that directory any more the spawn throws SpawnFolderUnavailableError
   * instead of falling back to $HOME.
   */
  requireCwd?: boolean;
}): Promise<Terminal> {
  const fs = await import("fs/promises");
  if (requireCwd) {
    const real = await fs.realpath(cwd).catch(() => null);
    const isDir = real
      ? await fs.stat(real).then((s) => s.isDirectory(), () => false)
      : false;
    if (!cwd || real !== cwd || !isDir) {
      throw new SpawnFolderUnavailableError(cwd);
    }
  }
  let resolvedCwd = cwd || process.env.HOME || "/";
  // A brokered (isolated) terminal keeps the folder the create path resolved
  // against the person's granted folders: the server never looks into a
  // person's folder itself. Its home is private, so the service account's
  // stat of a folder below it fails, and this fallback used to start the
  // person's terminal in the SERVICE account's home (or fail with a 500 when
  // the person may not enter that home). The root helper enters the folder as
  // the person and refuses one the person cannot enter.
  if (!exec) {
    try {
      const pathStat = await fs.stat(resolvedCwd);
      if (!pathStat.isDirectory()) {
        resolvedCwd = process.env.HOME || "/";
      }
    } catch {
      resolvedCwd = process.env.HOME || "/";
    }
  }

  const id = crypto.randomUUID();
  const sessionName = TMUX_BACKEND
    ? buildTmuxSessionName({
        namespace: TMUX_SESSION_NAMESPACE,
        terminalId: id,
      })
    : undefined;

  return createManagedTerminal({
    id,
    cwd: resolvedCwd,
    cols,
    rows,
    ownerId,
    ownerEmail,
    sessionName,
    createTmuxSession: Boolean(sessionName),
    exec,
    paneOptions,
  });
}

/**
 * B2 (§4.3, invariant §7.17): surfaces not yet brokered (files/git/search/
 * tasks) must NOT run as the service account in isolation mode — B4 lifts this
 * per-surface later. Returns a 403 `os_isolation_pending` deny for EVERY actor
 * when isolation is on, else null (byte-identical legacy path). Every deny is
 * recorded in the persisted aggregation counter; a full audit row is written on
 * the first hit and periodically thereafter so evidence survives without
 * unbounded rows under probing (Codex #11 / inv 14).
 */
async function denyIfOsIsolationPending(
  c: Parameters<typeof getCurrentActor>[0],
  // Slice I12: a surface of the one list (services/isolation-surfaces.ts)
  // that is refused as pending, or the never-listed files backstop.
  surface:
    | IsolationSurfaceWith<typeof ISOLATION_PENDING>
    | typeof ISOLATION_BACKSTOP_SURFACE,
  requestId?: string | null,
): Promise<{ ok: false; status: 403; body: Record<string, unknown> } | null> {
  // Flag check FIRST so legacy mode never even resolves the actor — keeps the
  // legacy path byte-identical (no new getCurrentActor call, no DB touch).
  if (!isOsIsolationEnabled(process.env)) return null;
  const actor = getCurrentActor(c);
  const state = await getFoundationState();
  const personId = auditPersonId(state, actor);
  const count = recordIsolationDeny(state.db, {
    actorUserId: personId,
    actorSource: actor.source,
    surface,
    reason: ISOLATION_PENDING,
    requestId: requestId ?? null,
  });
  // First occurrence + every 100th thereafter get a full audit row.
  if (count === 1 || count % 100 === 0) {
    writeAuditEvent(state.db, {
      actorUserId: personId,
      action: "surface.access",
      resourceType: "surface",
      resourceId: surface,
      decision: "deny",
      reason: ISOLATION_PENDING,
      data: { surface, actorSource: actor.source, count },
    });
  }
  return {
    ok: false,
    status: 403,
    body: {
      error: "OS isolation pending",
      reason: ISOLATION_PENDING,
      surface,
    },
  };
}

/**
 * B4-S6: a PERMANENT isolation deny for surfaces that will not be brokered in
 * 1.0 (task runner: workspaces/worktrees live under the service-owned state dir,
 * which mapped users cannot write and B2 eligibility forbids accounts that can).
 * Distinct from `os_isolation_pending` (which meant "brokered later"). Every deny
 * is audited via the persisted aggregation counter so evidence survives probing.
 */
async function denyIfOsIsolationUnsupported(
  c: Parameters<typeof getCurrentActor>[0],
  // Slice I12: a surface of the one list refused as unsupported.
  surface: IsolationSurfaceWith<typeof ISOLATION_UNSUPPORTED>,
  requestId?: string | null,
): Promise<{ ok: false; status: 403; body: Record<string, unknown> } | null> {
  if (!isOsIsolationEnabled(process.env)) return null;
  const actor = getCurrentActor(c);
  const state = await getFoundationState();
  const personId = auditPersonId(state, actor);
  const count = recordIsolationDeny(state.db, {
    actorUserId: personId,
    actorSource: actor.source,
    surface,
    reason: ISOLATION_UNSUPPORTED,
    requestId: requestId ?? null,
  });
  if (count === 1 || count % 100 === 0) {
    writeAuditEvent(state.db, {
      actorUserId: personId,
      action: "surface.access",
      resourceType: "surface",
      resourceId: surface,
      decision: "deny",
      reason: ISOLATION_UNSUPPORTED,
      data: { surface, actorSource: actor.source, count },
    });
  }
  return {
    ok: false,
    status: 403,
    body: {
      error: "Surface unavailable under OS isolation",
      reason: ISOLATION_UNSUPPORTED,
      surface,
    },
  };
}

/** Loopback bind targets (B2 §4.4.1): the tunnel fail-closed guard treats these
 *  as safe because only local processes can reach them. One rule, shared with
 *  the start-up configuration check. */
const isLoopbackHost = isLoopbackBindHost;

/**
 * B2 (§4.3): resolve the execution context for a PTY surface and, on deny,
 * produce the refusal (403, or 503 when the account could not be checked) +
 * audit + revocation. Returns either the brokered exec
 * context to spawn with (undefined ⇒ legacy), or a `deny` with the JSON to
 * return. A drift/ineligibility deny already suspended the mapping in the
 * resolver; we run that user's revocation kill path here (Codex #6).
 */
async function resolvePtyExecutionContext(
  state: FoundationState,
  actor: DeckTermActor,
  ownerId: string,
  cwd: string,
  // Hardening H1-4: 1 when the caller is a create counted as in flight.
  opts: { ownCreates?: number } = {},
): Promise<
  | { ok: true; exec?: BrokeredExecContext }
  | { ok: false; status: 403 | 503; body: Record<string, unknown> }
> {
  const ctx: ExecutionContext = resolveExecutionContext(state.db, {
    actor,
    env: process.env,
  });
  if (ctx.kind === "legacy") return { ok: true };
  if (ctx.kind === "brokered") {
    return {
      ok: true,
      exec: { uid: ctx.uid, gid: ctx.gid, osUsername: ctx.osUsername },
    };
  }
  // deny — the mapping may have just been suspended; tear down live sessions.
  if (ctx.suspendedUserId) {
    await killUserSessions(ctx.suspendedUserId, `os_mapping:${ctx.reason}`, {
      ownCreates: opts.ownCreates,
    });
  }
  writeAuditEvent(state.db, {
    actorUserId: ownerId,
    action: "terminal.create",
    resourceType: "terminal",
    decision: "deny",
    reason: ctx.reason,
    data: {
      cwd,
      osIsolation: true,
      actorSource: actor.source,
      ...(ctx.failedLookup ? { failedLookup: ctx.failedLookup } : {}),
    },
  });
  return { ok: false, ...isolationRefusal(ctx.reason) };
}

/**
 * Under per-user isolation, whoever connects to a terminal in memory has
 * their Unix account looked up first, as for a file request and a new
 * terminal. Null when they may be attached. "unavailable" is "not now":
 *
 * - the account could not be checked: nothing is ended, no audit row is
 *   written, and the next try looks again;
 * - the link is suspended or gone, or names another account than the one the
 *   terminal runs as;
 * - the account has changed or no longer meets the rules. The lookup has
 *   suspended the link then, and the person's access is taken away once, by
 *   the path that a judged session uses. The answer does not wait for that.
 *
 * "actor_source_untrusted" is a sign-in that DeckTerm did not check itself: it
 * never selects a Unix account.
 */
function refuseAttachForAccount(
  state: FoundationState,
  {
    actor,
    ownerId,
    terminalId,
    exec,
    auditData,
  }: {
    actor: DeckTermActor;
    ownerId: string;
    terminalId: string;
    exec: BrokeredExecContext;
    auditData: { data?: Record<string, unknown> };
  },
): "unavailable" | "actor_source_untrusted" | null {
  const ctx = resolveExecutionContext(state.db, { actor, env: process.env });
  if (ctx.kind === "legacy") return null;
  if (ctx.kind === "brokered") {
    const sameAccount =
      ctx.uid === exec.uid &&
      ctx.gid === exec.gid &&
      ctx.osUsername === exec.osUsername;
    return sameAccount ? null : "unavailable";
  }
  if (ctx.reason === "os_account_unchecked") {
    warnAccountLookupFailed(ownerId, ctx.failedLookup ?? ctx.reason);
    return "unavailable";
  }
  const untrusted = ctx.reason === "actor_source_untrusted";
  if (!untrusted && !ctx.suspendedUserId) return "unavailable";
  if (ctx.suspendedUserId) {
    const userId = ctx.suspendedUserId;
    trackShutdownWrite(
      revokeAsJudged(state.db, userId, `os_mapping:${ctx.reason}`),
    ).catch((err) =>
      logFailure("revocation", `taking the access of ${userId} away failed`, err),
    );
  }
  writeAuditEvent(state.db, {
    actorUserId: ownerId,
    action: "terminal.attach",
    resourceType: "terminal",
    resourceId: terminalId,
    decision: "deny",
    reason: ctx.reason,
    ...auditData,
  });
  return untrusted ? "actor_source_untrusted" : "unavailable";
}

/**
 * Review round 2: the audit data of the people routes holds a fixed
 * vocabulary, never the request's raw value. A role is "owner", "admin",
 * "member" or "invalid"; disabled is a boolean or "invalid". An absent value
 * stays absent.
 */
function auditRole(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  return value === "owner" || value === "admin" || value === "member"
    ? value
    : "invalid";
}

function auditDisabled(value: unknown): boolean | "invalid" | undefined {
  if (value === undefined) return undefined;
  return typeof value === "boolean" ? value : "invalid";
}

export function createWebApp(
  options: {
    /** Company sign-in: the session gate's clock (tests move it). */
    oidcClock?: () => Date;
    /** Company sign-in: the OIDC client of slice O2. Without one, the app
     * in OIDC mode has no /auth/login and /auth/callback. */
    oidcClient?: OidcSignInClient;
    /** Company sign-in, tests only: runs in the callback between resolving
     * the person and inserting the session. */
    oidcBeforeSessionInsert?: () => void | Promise<void>;
    /** Company sign-in, tests only: how many taken sign-ins the callback's
     * replay list remembers (default SIGNIN_REPLAY_LIST_MAX, 200,000). */
    oidcSigninReplayMax?: number;
    /** Tests only: how long one health result is reused (default 5 s). */
    healthCacheMs?: number;
  } = {},
) {
  const app = new Hono();
  const healthMonitor = createHealthMonitor({
    run: runHealthChecks,
    cacheMs: options.healthCacheMs ?? HEALTH_CACHE_MS,
  });
  activeHealthMonitor = healthMonitor;
  // Resolve at call time (not the frozen const) so task workspaces follow the
  // current DECKTERM_STATE_DIR — keeps tests that set a temp state dir after
  // import from leaking api-task-* dirs into the live ~/.deckterm.
  const taskStateDir = resolveStateDir();
  const taskRunner = createTaskRunner({
    stateDir: taskStateDir,
    resolveAllowedPath,
    maxRounds: DECKTERM_TASK_MAX_ROUNDS,
    allowedProviders: DECKTERM_TASK_PROVIDERS,
  });

  // Audit trail for automatic task transitions (security invariant 3: the
  // verdict-processing result is auditable). Best-effort — an audit failure
  // must not break the transition itself.
  const auditTaskTransition = (
    ownerId: string,
    action: string,
    terminalId: string,
    task: {
      id: string;
      status: string;
      processedVerdictAtRound: number | null;
    },
  ) => {
    void trackShutdownWrite(getFoundationState()
      .then((state) => {
        writeAuditEvent(state.db, {
          actorUserId: ownerId,
          action,
          resourceType: "task",
          resourceId: task.id,
          decision: "allow",
          data: {
            terminalId,
            status: task.status,
            processedVerdictAtRound: task.processedVerdictAtRound,
          },
        });
      })
      .catch((err) => logFailure("tasks", "transition audit failed", err)));
  };

  // Advance worker/judge tasks when their agent terminal exits.
  onTerminalExit((ownerId, terminalId) => {
    taskRunner
      .handleTerminalExit(ownerId, terminalId)
      .then((task) => {
        if (task) {
          auditTaskTransition(ownerId, "task.terminal-exit", terminalId, task);
        }
      })
      .catch((err) => logFailure("tasks", "terminal-exit sync failed", err));
  });

  // Primary judge-verdict trigger: the judge agent finished while its
  // terminal keeps running (persistent shell). The runner enforces the
  // provider-matched judge-terminal edge + per-round verdict identity.
  setAgentDoneBridge((ownerId, terminalId, agentName) => {
    taskRunner
      .handleJudgeCompletion(ownerId, terminalId, agentName)
      .then((task) => {
        if (task) {
          auditTaskTransition(
            ownerId,
            "task.judge-completion",
            terminalId,
            task,
          );
        }
      })
      .catch((err) => logFailure("tasks", "judge-completion sync failed", err));
  });

  app.onError((err, c) => {
    if (err instanceof UnauthorizedRequestError) {
      return c.text(err.message, err.status);
    }
    // An upload route answers its body read's refusals itself
    // (readUploadBody); this only keeps a TransferError a route lets through
    // from becoming a 500.
    if (err instanceof TransferError)
      return c.json({ error: err.message }, err.status);
    const environmentError = terminalEnvironmentErrorResponse(err);
    if (environmentError) {
      logTerminalEnvironmentRefusal(err);
      return c.json(environmentError.body, environmentError.status);
    }
    const tmuxServerError = tmuxServerUnavailableResponse(err);
    if (tmuxServerError) {
      console.error(`[tmux] refused a new terminal: ${err.message}`);
      return c.json(tmuxServerError.body, tmuxServerError.status);
    }
    console.error("[Hono] Route error:", err);
    const response: { error: string; message?: string } = {
      error: "Internal server error",
    };
    if (DEBUG) {
      response.message = err instanceof Error ? err.message : String(err);
    }
    return c.json(response, 500);
  });

  // Company sign-in (slice O5a): OIDC mode is fixed when the app is built,
  // like the Cloudflare Access middleware below. Nothing is installed when
  // company sign-in is off. The sign-in hygiene headers wrap everything else,
  // so a refusal by the browser boundary or the gate carries them too.
  const oidcHttp: OidcHttpDeps | null = oidcSignInConfig
    ? {
        config: oidcSignInConfig,
        db: async () => (await getFoundationState()).db,
        clock: options.oidcClock ?? (() => new Date()),
        client: options.oidcClient ?? null,
        publishMode: () => process.env.DECKTERM_PUBLISH_MODE,
        beforeSessionInsert: options.oidcBeforeSessionInsert,
        signinReplayMax: options.oidcSigninReplayMax,
        // Slice O6: sign-out closes the session's terminal sockets at once.
        sessionEnded: (sessionId) => oidcSocketSessions?.endSession(sessionId),
      }
    : null;
  // Company sign-in (review of the integrated pass, F5): before the first
  // owner exists, a signed-in person's wrong setup tokens leave deny rows
  // within the caps of the sign-in routes (design 5.1, signin-limits.ts): a
  // few full rows per waiting session and minute, at most 60 a minute in all,
  // then one row with the number held back.
  const bootstrapDenyLimits = oidcHttp
    ? createSigninLimits({ now: () => oidcHttp.clock().getTime() })
    : null;
  if (oidcHttp) {
    oidcHttpGateBuilt = true;
    oidcSocketClock = oidcHttp.clock;
    app.use("/auth/*", oidcAuthResponseHygiene);
    app.use("/api/auth/*", oidcAuthResponseHygiene);
  }

  const browserBoundary = configuredBrowserBoundary(process.env);
  app.use("/*", async (c, next) => {
    for (const [name, value] of Object.entries(SECURITY_HEADERS))
      c.header(name, value);
    if (
      c.req.path.startsWith("/api/") &&
      !browserRequestAllowed(c.req.raw, browserBoundary)
    ) {
      return c.json(
        { error: "Untrusted origin or missing X-DeckTerm-Request header" },
        403,
      );
    }
    await next();
  });
  const hasTrustedOrigins = browserBoundary.trustedOrigins.length > 0;
  app.use(
    "/*",
    cors({
      origin: hasTrustedOrigins
        ? (origin) =>
            origin && browserBoundary.trustedOrigins.includes(origin)
              ? origin
              : null
        : "*",
      credentials: hasTrustedOrigins,
      allowHeaders: [
        "Content-Type",
        "Authorization",
        "X-DeckTerm-Request",
        "X-DeckTerm-Active",
      ],
      allowMethods: [
        "GET",
        "HEAD",
        "POST",
        "PUT",
        "PATCH",
        "DELETE",
        "OPTIONS",
      ],
    }),
  );

  // Cloudflare Access JWT authentication. /api/health is exempt: the deploy
  // pipeline health-gates the candidate and verifies the promoted release
  // over 127.0.0.1 where no JWT exists, and the origin binds loopback, so the
  // exemption exposes nothing publicly (edge traffic still passes the CF
  // Access policy). See backend/health-allowlist.test.ts.
  if (CF_ACCESS_REQUIRED && CF_ACCESS_TEAM_NAME) {
    const cfAccessMiddleware = getAccessVerifier();
    app.use("/*", async (c, next) => {
      if (c.req.path === "/api/health") {
        await next();
        return;
      }
      return cfAccessMiddleware(c, next);
    });
    app.use("/*", async (c, next) => {
      if (c.req.path === "/api/health") {
        await next();
        return;
      }
      const accessPayload = c.get("accessPayload");
      if (!isCloudflareAudienceAllowed(accessPayload?.aud, CF_ACCESS_AUD)) {
        return c.text("Unauthorized", 401);
      }
      await next();
    });
  }

  // One-person tunnel mode (DECKTERM_PUBLISH_MODE=cloudflare-tunnel): a
  // request that names no person is refused here, before any route and before
  // the static handler (finding F1 of the security scan of 17 December 2026,
  // the owner's ruling of 18 December; until then such a request became a
  // default person who was allowed everything). The question goes to the one
  // function that decides who a request is, so this gate and the routes
  // cannot disagree, and it is asked per request, as the routes ask it.
  // Refusing in that function alone would not be enough: GET /api/stats and
  // the page's files never look at the person, and many routes check their
  // input first. backend/foundation-tunnel.test.ts tries every registered
  // route. Reading /api/health (GET, HEAD) stays open for the reason given
  // above for Cloudflare Access. Where the server also verifies Access tokens
  // (CF_ACCESS_REQUIRED=1), a verified token that names a person counts
  // without the header, as it does for the routes; a service token names
  // nobody. This checks that a person is named, not that the name is true:
  // the header is still unverified. Not in company sign-in mode, where the
  // session gate below is the only source of a person (start-up refuses the
  // two modes together).
  if (!oidcHttp) {
    app.use("/*", async (c, next) => {
      const readsHealth =
        c.req.path === "/api/health" &&
        (c.req.method === "GET" || c.req.method === "HEAD");
      if (!readsHealth) {
        const identity = resolveActorFromAccessPayload({
          accessPayload: c.get("accessPayload") || null,
          tunnelUserEmail: c.req.header(TUNNEL_IDENTITY_HEADER) ?? null,
          env: process.env,
        });
        if (
          !identity.ok &&
          identity.reason === TUNNEL_IDENTITY_REQUIRED_REASON
        ) {
          noteTunnelRequestWithoutIdentity();
          // This answer leaves before the cache headers below are set.
          c.header("Cache-Control", NO_STORE_CACHE_CONTROL);
          return c.text("Unauthorized", 401);
        }
      }
      await next();
    });
  }

  // Company sign-in (slice O5a, design 5.3 and 7): in OIDC mode every request
  // passes the session gate before any route reads an actor and before the
  // static handler.
  if (oidcHttp) app.use("/*", createOidcSessionGate(oidcHttp));

  // A person whose account is turned off gets one answer from every /api
  // address, registered or not: 403 user_disabled, before a body is read, an
  // upload takes its transfer slot or a route runs. Which few addresses stay
  // open, who goes on to the routes and how often a refusal gets an audit row:
  // services/disabled-person-gate.ts. A new route needs no entry anywhere;
  // backend/foundation-disabled-gate.test.ts tries every registered one. The
  // routes keep their own checks, which look again right before a side effect,
  // for an account that is turned off while a request is under way. With
  // company sign-in the gate above answers first: 401 for such a person's
  // session.
  app.use("/api/*", async (c, next) => {
    const personId = await refusedPersonId(c.req, {
      companySignIn: oidcHttp !== null,
      legacyBypass: isFoundationLegacyBypassEnabled,
      findPerson: () => findRequestPerson(c),
    });
    if (personId === null) return next();
    const refused = refusedRoute(c.req, matchedRoutes(c));
    try {
      const { db } = await getFoundationState();
      disabledPersonPace.record(
        personId,
        refused.isRead ? "read" : refused.route,
        refusalRowEveryMs(refused),
        (suppressed) =>
          writeAuditEvent(db, {
            actorUserId: personId,
            action: "account.refused",
            resourceType: "route",
            resourceId: refused.route,
            decision: "deny",
            reason: "user_disabled",
            data: {
              ...(refused.id === null ? {} : { id: refused.id }),
              suppressed,
            },
          }),
      );
    } catch (error) {
      // The refusal stands, whether or not it could be recorded.
      logFailure("account", "the row of a refused request could not be written", error);
    }
    // This answer leaves before the cache headers below are set.
    c.header("Cache-Control", NO_STORE_CACHE_CONTROL);
    c.header("CDN-Cache-Control", "no-store");
    c.header("Cloudflare-CDN-Cache-Control", "no-store");
    return c.json(
      foundationGateJson({
        message: "DeckTerm account disabled",
        reason: "user_disabled",
        resourceType: "server",
        resourceId: "*",
      }),
      403,
    );
  });

  // The bounded read of one upload's body, left by the upload middleware
  // below for its route (keyed by the request's Hono context, so it lives
  // exactly as long as the request).
  const uploadBodyReaders = new WeakMap<object, () => Promise<Response | null>>();
  // Reads this upload's body into memory within its route's size and time
  // limits (services/transfers.ts). Call it once, after every check of the
  // route that needs no body. Returns null when the body was read (c.req now
  // reads it from memory) or the answer to return: 413 over the size limit,
  // 408 "Upload timed out" or "Upload cancelled".
  const readUploadBody = (c: object): Promise<Response | null> => {
    const read = uploadBodyReaders.get(c);
    if (!read) throw new Error("Not an upload request");
    return read();
  };

  app.use("/api/*", async (c, next) => {
    // Each route's size limit and its total time to receive the body; the
    // idle rule (30 s without a byte) is the same for both. Why these totals:
    // backend/services/transfers.ts.
    const rule =
      c.req.path === "/api/files/upload"
        ? {
            limit: UPLOAD_MAX_BYTES + MULTIPART_OVERHEAD_BYTES,
            totalMs: FILE_UPLOAD_TOTAL_TIMEOUT_MS,
            route: "POST /api/files/upload" as const,
          }
        : c.req.path === "/api/clipboard/image"
          ? {
              limit: CLIPBOARD_IMAGE_MAX_SIZE + MULTIPART_OVERHEAD_BYTES,
              totalMs: IMAGE_UPLOAD_TOTAL_TIMEOUT_MS,
              route: "POST /api/clipboard/image" as const,
            }
          : null;
    if (rule === null || c.req.method !== "POST") return next();
    // This middleware holds the upload's transfer slot (two at once per
    // person, eight in all) from here until the route has answered, and is
    // the only place that takes or gives one back: the finally below runs on
    // every way out (an answer, a refusal, an error, a client that went
    // away). It does NOT read the body. The route reads it through
    // readUploadBody(c) once every check that needs no body has passed (the
    // folder's grant, the path, onExists, the clipboard writer, the content
    // type), so a refused upload is answered at once and its body is never
    // held in memory (docs/plans/2026-12-16-upload-check-before-body.md).
    let release: (() => void) | undefined;
    try {
      release = transferBudget.acquire(getCurrentUser(c).ownerId);
      // A length the client declares over the limit is refused here, before
      // the route's checks: it reads nothing, needs no permission to know,
      // and the 413 says nothing about the folder or the person.
      const declared = Number(c.req.header("content-length"));
      if (Number.isFinite(declared) && declared > rule.limit)
        throw new TransferError(413, "Upload exceeds the size limit");
      // A body may pause for up to the upload idle rule (30 s) and then gets
      // DeckTerm's own 408; Bun's idle rule (10 s) would drop the connection
      // first without this (services/slow-answers.ts). It is set here, before
      // the route's checks, because those can be slow too (under per-user
      // isolation each asks the root helper, up to 30 s) while the client's
      // body may already be pausing. That lets a refused person hold
      // nothing: the refusal is answered as soon as the checks are done, the
      // unread body is never held, and the 35 s only matter while the
      // server itself is slow. Set once per request, here only.
      allowSlowAnswer(c, rule.route);
      let bodyRead = false;
      uploadBodyReaders.set(c, async () => {
        if (bodyRead) throw new Error("An upload body can be read only once");
        bodyRead = true;
        try {
          c.req.raw = await boundedRequest(c.req.raw, rule.limit, {
            totalMs: rule.totalMs,
          });
          return null;
        } catch (error) {
          // A route's thrown error does not come back through this
          // middleware's next() (Hono hands it to app.onError), so the
          // read's own refusals are answers the route returns.
          if (error instanceof TransferError)
            return c.json({ error: error.message }, error.status);
          throw error;
        }
      });
      await next();
    } catch (error) {
      if (error instanceof TransferError)
        return c.json({ error: error.message }, error.status);
      throw error;
    } finally {
      uploadBodyReaders.delete(c);
      release?.();
    }
  });

  app.use("/api/*", async (c, next) => {
    if (
      (c.req.path === "/api/browse" || c.req.path.startsWith("/api/files")) &&
      [c.req.query("path"), c.req.query("cwd")].some(
        (path) => path && isReservedTrashPath(path),
      )
    ) {
      return c.json(
        { error: "Trash paths are reserved; use Trash to restore an item" },
        403,
      );
    }
    await next();
  });

  // No-cache headers - bypass CF cache. API, WebSocket and HTML responses stay
  // no-store. Static web files set their own `private` browser-cache policy
  // (ETag revalidation or immutable for versioned /assets/); `private` keeps
  // Cloudflare from storing them, and the CDN headers below forbid it outright.
  app.use("/*", async (c, next) => {
    await next();
    if (!c.get("staticCacheManaged")) {
      c.header("Cache-Control", NO_STORE_CACHE_CONTROL);
      c.header("Pragma", "no-cache");
      c.header("Expires", "0");
    }
    c.header("CDN-Cache-Control", "no-store");
    c.header("Cloudflare-CDN-Cache-Control", "no-store");
  });

  // Health endpoint
  app.get("/api/health", async (c) => {
    // The checks (audit item R2, services/health-checks.ts): "failing" (the
    // database or the state folder cannot be written, the root helper is
    // missing or speaks another protocol) answers 503 with status "failing",
    // so a deploy, an upgrade or a rollback does not go ahead on it.
    // "degraded" (free space below the floor, a busy database, a tmux server
    // that does not answer, differing helper files) keeps 200 and status
    // "ok": a warning must not roll a release back, and the tmux server
    // outlives every release, so no deploy or rollback could fix it. The fields stay the ones
    // the readers read; which check failed and why goes only to the Setup
    // doctor (administrators) and the journal. Reader by reader:
    // docs/plans/2026-12-12-operator-visibility.md.
    const report = await healthMonitor.get();
    const status = report.status === "failing" ? "failing" : "ok";
    const httpStatus = report.status === "failing" ? 503 : 200;
    // Company sign-in (review of the integrated pass, F7): no edge stands in
    // front, so without a valid sign-in session of a person the answer holds
    // only what its readers outside the app read: status and release (the
    // release driver behind the installer, upgrade and rollback, and the
    // doctor). The rest is for signed-in people; a waiting session before the
    // first owner is not one (I8, review round 2).
    if (oidcHttp && !(await requestHasPersonSession(c, oidcHttp))) {
      return c.json({ status, release: DECKTERM_RELEASE }, httpStatus);
    }
    return c.json({
      status,
      version: DECKTERM_VERSION,
      release: DECKTERM_RELEASE,
      build: await webBuildFingerprint.get().catch(() => null),
      terminals: terminals.size,
      maxTerminals: MAX_TERMINALS,
      uptime: process.uptime(),
    }, httpStatus);
  });

  app.post("/api/bootstrap", async (c) => {
    const actor = getCurrentActor(c);
    const ownerId = actor.id;
    const ownerEmail = actor.email;
    const ownerSource = actor.source;
    const body = await readJsonObjectBody(c.req);
    const state = await getFoundationState();
    const heldBack = bootstrapDenyLimits?.takeSuppressedCount() ?? null;
    if (heldBack !== null) {
      writeAuditEvent(state.db, {
        actorUserId: null,
        action: "bootstrap.admin.create.suppressed",
        resourceType: "server",
        resourceId: "*",
        decision: "deny",
        reason: "audit_capped",
        data: { suppressed: heldBack },
      });
    }
    const result = await bootstrapFirstAdmin({
      state,
      stateDir: DECKTERM_STATE_DIR,
      actorUserId: ownerId,
      actorEmail: ownerEmail,
      token: typeof body.token === "string" ? body.token : null,
      authIdentity:
        ownerSource === "cloudflare_access"
          ? { provider: "cloudflare_access", providerSubject: ownerId }
          : null,
      // Company sign-in (slice O4): the triple and row id of the signed-in
      // person's pre-bootstrap session, and the current configuration
      // fingerprint. Only an "oidc" actor carries them, and only the
      // server-side session makes such an actor (slice O5). An empty session
      // id or fingerprint is refused by bootstrapFirstAdmin.
      oidcIdentity:
        ownerSource === "oidc" && actor.issuer && actor.subject
          ? {
              issuer: actor.issuer,
              subject: actor.subject,
              sessionId: actor.sessionId ?? "",
              fingerprint: oidcSignInConfig?.fingerprint ?? "",
            }
          : null,
      env: process.env,
    });
    if (!result.ok) {
      if (!bootstrapDenyLimits || bootstrapDenyLimits.allowDenyRow(ownerId)) {
        writeAuditEvent(state.db, {
          actorUserId: ownerId,
          action: "bootstrap.admin.create",
          resourceType: "server",
          resourceId: "*",
          decision: "deny",
          reason: result.error,
        });
      }
      // The token matched and was used up, but the sign-in ended before
      // the owner was written: the page says so (slice O9).
      return c.json(
        result.reason
          ? { error: result.error, reason: result.reason }
          : { error: result.error },
        result.status,
      );
    }
    // Company sign-in (slice O5a): the owner's new session replaces the
    // waiting one, which bootstrap revoked as "rotated".
    if (oidcHttp && ownerSource === "oidc") {
      await issueOwnerSessionAfterBootstrap(c, oidcHttp, result.user.id);
    }
    return c.json({ ok: true, user: result.user });
  });

  if (oidcHttp) {
    registerOidcAuthRoutes(app, oidcHttp);
    registerOidcSignInRoutes(app, oidcHttp);
  }

  // The env-info path rule for the status and doctor answers, except before
  // bootstrap: the first-time operator's Setup page shows the roots then, as
  // it shows tokenPath (the pre-bootstrap answer is a later slice). In OIDC
  // mode (slice O5b) the only caller before bootstrap is a signed-in person
  // waiting for it, who sees no folder.
  async function actorSetupPathVisibility(c: any): Promise<PathVisibility> {
    if (!isBootstrapComplete(await getFoundationState())) {
      return oidcHttp ? { all: false, rootIds: new Set() } : { all: true };
    }
    return actorPathVisibility(c);
  }

  app.get("/api/foundation/status", async (c) => {
    const visibility = await actorSetupPathVisibility(c);
    return c.json(await getFoundationStatus(c, { visibility }));
  });

  // ---------------------------------------------------------------------
  // B3-S3 admin API: user provisioning, roles, revocation (plan §4).
  // requireRole gates every route below — no legacy-bypass, no edge-tunnel
  // allow path (invariant §9.5). Every attempt is audited by the gate; route
  // bodies additionally audit business-validation denials and the mutation
  // outcome under the same `action` name.
  // ---------------------------------------------------------------------

  app.get("/api/users", async (c) => {
    const gate = await requireRole(c, ["owner", "admin"], "users.list");
    if (!gate.ok) return c.json(gate.body, gate.status as never);

    const state = await getFoundationState();
    const terminalCounts = new Map<string, number>();
    for (const term of terminals.values()) {
      terminalCounts.set(
        term.ownerId,
        (terminalCounts.get(term.ownerId) || 0) + 1,
      );
    }
    const sessionCounts = countActiveSessionsByPerson(state.db);
    const users = listFoundationUsers(state.db).map((user) => ({
      ...user,
      liveTerminalCount: terminalCounts.get(user.id) || 0,
      // Running sessions by their rows, with or without a terminal here.
      activeSessionCount: sessionCounts.get(user.id) || 0,
    }));
    return c.json({ users });
  });

  // An administrator sees and ends: one row per running session, metadata only:
  // the terminals in memory, then the sessions recorded as running that none
  // of them belongs to (`connected` false), which End can end as well.
  // Rows come from the allow-list serializer and fields already in memory or
  // in the session's row; no runtime sync, pipe read, pane capture or question
  // to tmux or the root helper runs for this list.
  app.get("/api/admin/sessions", async (c) => {
    const gate = await requireRole(c, ["owner", "admin"], "sessions.list");
    if (!gate.ok) return c.json(gate.body, gate.status as never);

    const state = await getFoundationState();
    const sessions = [...terminals.values()].map((term) => {
      const ownerId =
        getTerminalSession(state.db, term.id)?.actorUserId ?? term.ownerId;
      return serializeSessionForAdmin(term, {
        ownerId,
        person: getFoundationUserById(state.db, ownerId),
        roots: state.roots,
        attached: getTerminalSocketStats(term).activeConnectionCount > 0,
      });
    });
    for (const id of listActiveSessionIds(state.db)) {
      const recorded = terminals.has(id) ? null : getTerminalSession(state.db, id);
      if (!recorded) continue;
      sessions.push(
        serializeRecordedSessionForAdmin(recorded, {
          person: recorded.actorUserId
            ? getFoundationUserById(state.db, recorded.actorUserId)
            : null,
          roots: state.roots,
        }),
      );
    }
    return c.json({ sessions });
  });

  // Audit S5: the audit trail, read and exported. Owner and administrators
  // only, through the same gate as the people routes (a member gets the same
  // refusal; a refusal is audited). Reading writes no row, so paging through
  // the trail does not grow it; each export writes one row (who, the range
  // and filter, how many rows). Every value is answered as data; the page
  // inserts it as text. Rule and filter: backend/services/audit-trail.ts.
  app.get("/api/audit", async (c) => {
    const gate = await requireRole(
      c,
      ["owner", "admin"],
      "audit.read",
      {},
      { auditAllow: false },
    );
    if (!gate.ok) return c.json(gate.body, gate.status as never);
    const parsed = parseAuditQuery(c.req.query());
    if (!parsed.ok) {
      return c.json(
        {
          error: "Invalid audit filter",
          reason: "invalid_filter",
          field: parsed.field,
        },
        400,
      );
    }
    const state = await getFoundationState();
    const page = listAuditPage(state.db, parsed.filter, {
      limit: parsed.limit,
      cursor: parsed.cursor,
    });
    return c.json({
      rows: page.rows,
      nextCursor: page.nextCursor,
      limit: parsed.limit,
      maxLimit: AUDIT_PAGE_MAX,
      defaultLimit: AUDIT_PAGE_DEFAULT,
    });
  });

  const auditExportSlots = createAuditExportSlots();
  const AUDIT_EXPORT_BUSY_SENTENCE =
    "An export is already running. Wait until it has finished, then try again.";

  app.get("/api/audit/export", async (c) => {
    const format = c.req.query("format");
    const auditFormat =
      format === "csv" || format === "jsonl" ? format : "invalid";
    const gate = await requireRole(
      c,
      ["owner", "admin"],
      "audit.export",
      { format: auditFormat },
      { auditAllow: false },
    );
    if (!gate.ok) return c.json(gate.body, gate.status as never);
    if (auditFormat === "invalid") {
      return c.json(
        {
          error: "Invalid audit filter",
          reason: "invalid_filter",
          field: "format",
        },
        400,
      );
    }
    const { cursor: _cursor, ...query } = c.req.query();
    const parsed = parseAuditQuery(query, {
      defaultLimit: AUDIT_EXPORT_MAX_ROWS,
      maxLimit: AUDIT_EXPORT_MAX_ROWS,
    });
    if (!parsed.ok) {
      return c.json(
        {
          error: "Invalid audit filter",
          reason: "invalid_filter",
          field: parsed.field,
        },
        400,
      );
    }
    const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15);
    const headers = {
      "Content-Type":
        auditFormat === "csv"
          ? "text/csv; charset=utf-8"
          : "application/x-ndjson; charset=utf-8",
      "Content-Disposition": `attachment; filename="deckterm-audit-${stamp}Z.${auditFormat}"`,
      "Cache-Control": "no-store",
      // The most rows one export answers.
      "X-DeckTerm-Audit-Limit": String(parsed.limit),
    };
    // The framework answers HEAD by running this route and dropping the body
    // unread. A stream made for it would never end nor be cancelled, and its
    // slot would stay taken until a restart. So HEAD stops here, with the
    // headers known without reading rows: no slot, no stream, and no
    // audit.export row, since nothing is exported.
    if (c.req.method === "HEAD") {
      return new Response(null, { status: 200, headers });
    }
    // One export at a time per person and two for the server (review P2-2):
    // a further request is refused before any query and writes no row. The
    // slot is freed when the stream ends, is cancelled or fails.
    const release = auditExportSlots.acquire(gate.ownerId);
    if (!release) {
      return c.json(
        { error: AUDIT_EXPORT_BUSY_SENTENCE, reason: "export_busy" },
        429,
      );
    }
    let stream: ReadableStream<Uint8Array>;
    let plan: ReturnType<typeof planAuditExport>;
    try {
      const state = await getFoundationState();
      // The rows the export covers are fixed first; the export's own row is
      // written after that, so it is not part of the file it describes.
      plan = planAuditExport(state.db, parsed.filter, parsed.limit);
      writeAuditEvent(state.db, {
        actorUserId: gate.ownerId,
        action: "audit.export",
        resourceType: "audit",
        resourceId: null,
        decision: "allow",
        reason: `role_${gate.user.role}`,
        data: {
          format: auditFormat,
          filter: describeAuditFilter(parsed.filter),
          rows: plan.rows,
          limit: parsed.limit,
          limitReached: plan.limitReached,
        },
      });
      stream = streamAuditExport(
        state.db,
        parsed.filter,
        plan,
        auditFormat,
        release,
      );
    } catch (err) {
      release();
      throw err;
    }
    return new Response(stream, {
      status: 200,
      headers: {
        ...headers,
        // How many rows the file holds, and whether the limit left older
        // matching rows out.
        "X-DeckTerm-Audit-Rows": String(plan.rows),
        "X-DeckTerm-Audit-Limit-Reached": plan.limitReached ? "1" : "0",
      },
    });
  });

  app.post("/api/users", async (c) => {
    const body = await readJsonObjectBody(c.req);
    const requestedRole =
      body.role === "admin"
        ? "admin"
        : body.role === "member"
          ? "member"
          : null;
    // Creating an 'admin' requires owner (plan §4/invariant §9.4); an invalid
    // role falls back to the looser owner|admin gate so business validation
    // (not the gate) reports "invalid_role" for a garbage role value.
    const gate = await requireRole(
      c,
      requestedRole === "admin" ? ["owner"] : ["owner", "admin"],
      "users.create",
      { role: auditRole(body.role) },
    );
    if (!gate.ok) return c.json(gate.body, gate.status as never);

    const state = await getFoundationState();
    const provider =
      typeof body.provider === "string" ? body.provider.trim() : "";
    const subject = typeof body.subject === "string" ? body.subject.trim() : "";
    const issuer = typeof body.issuer === "string" ? body.issuer.trim() : "";
    const email =
      typeof body.email === "string" && body.email.trim()
        ? body.email.trim()
        : null;
    const displayName =
      typeof body.displayName === "string" && body.displayName.trim()
        ? body.displayName.trim()
        : null;

    // Company sign-in (slice O4, design 6.3): in OIDC mode a person is added
    // by their Entra object ID. The issuer is the configured one, never the
    // request's; the object ID is stored as "oid:<lower-case GUID>"; the
    // e-mail and display name are display only.
    const oidcConfig = provider === "oidc" ? oidcSignInConfig : null;
    const objectId =
      oidcConfig && typeof body.objectId === "string"
        ? body.objectId.trim()
        : "";
    const auditIdentity = oidcConfig
      ? { provider, issuer: oidcConfig.issuer, objectId: objectId.slice(0, 64) }
      : {
          provider,
          issuer,
          subject: subject.slice(0, ACCESS_SUBJECT_MAX_LENGTH),
        };

    const deny = (reason: string, status: 400 | 409 = 400) => {
      writeAuditEvent(state.db, {
        actorUserId: gate.ownerId,
        action: "users.create",
        resourceType: "user",
        resourceId: null,
        decision: "deny",
        reason,
        data: { ...auditIdentity, role: auditRole(body.role) },
      });
      return c.json({ error: reason, reason }, status);
    };

    let invite: { provider: string; issuer: string; subject: string };
    if (oidcConfig) {
      if (!objectId) {
        return deny("object_id_required");
      }
      const oidcSubject = oidcSubjectFromObjectId(objectId);
      if (!oidcSubject) {
        return deny("object_id_invalid");
      }
      invite = {
        provider: "oidc",
        issuer: oidcConfig.issuer,
        subject: oidcSubject,
      };
    } else {
      // Outside OIDC mode provider 'oidc' is rejected as before; any other
      // non-cloudflare_access provider is rejected the same way (Codex #11).
      if (provider !== "cloudflare_access") {
        return deny("provider_not_supported");
      }
      // The ID the owner typed (services/access-subject.ts): 1 to 128
      // printable ASCII characters without a space. Creation only.
      const subjectCheck = checkAccessSubject(subject);
      if (subjectCheck === "required") {
        return deny("subject_required");
      }
      if (subjectCheck === "invalid") {
        return deny("subject_invalid");
      }
      // The issuer is the configured team name, as for company sign-in: a
      // request may leave it out, and one that names another team is refused.
      const configuredIssuer = process.env.CF_ACCESS_TEAM_NAME?.trim() || "";
      if (!configuredIssuer) {
        return deny("issuer_not_configured");
      }
      if (issuer && issuer !== configuredIssuer) {
        return deny("issuer_mismatch");
      }
      invite = { provider, issuer: configuredIssuer, subject };
    }
    if (!requestedRole) {
      return deny("invalid_role");
    }
    if (teamGuardRefuses("invite", false)) {
      return deny("team_requires_isolation", 409);
    }

    try {
      const created = state.db.transaction(() => {
        const { user } = createInvitedUser(state.db, {
          ...invite,
          email,
          displayName,
          role: requestedRole,
        });
        writeAuditEvent(state.db, {
          actorUserId: gate.ownerId,
          action: "users.create",
          resourceType: "user",
          resourceId: user.id,
          decision: "allow",
          reason: "ok",
          data: { ...invite, role: requestedRole },
        });
        return user;
      })();
      return c.json({ user: created });
    } catch (err) {
      if (err instanceof IdentityConflictError) {
        return deny("identity_exists", 409);
      }
      if (err instanceof InvalidIdentityError) {
        return deny("identity_invalid");
      }
      throw err;
    }
  });

  app.patch("/api/users/:id", async (c) => {
    const targetId = c.req.param("id");
    const body = await readJsonObjectBody(c.req);
    const gate = await requireRole(c, ["owner", "admin"], "users.update", {
      targetId,
      role: auditRole(body.role),
      disabled: auditDisabled(body.disabled),
    });
    if (!gate.ok) return c.json(gate.body, gate.status as never);

    const state = await getFoundationState();
    const deny = (reason: string, status: 400 | 403 | 404 | 409 = 400) => {
      writeAuditEvent(state.db, {
        actorUserId: gate.ownerId,
        action: "users.update",
        resourceType: "user",
        resourceId: targetId,
        decision: "deny",
        reason,
        data: {
          role: auditRole(body.role),
          disabled: auditDisabled(body.disabled),
        },
      });
      return c.json({ error: reason, reason }, status);
    };

    const target = getFoundationUserById(state.db, targetId);
    if (!target) return deny("user_not_found", 404);

    const wantsRole = typeof body.role === "string" ? body.role : null;
    const wantsDisabled =
      typeof body.disabled === "boolean" ? body.disabled : null;
    if (wantsRole === null && wantsDisabled === null) {
      return deny("no_changes");
    }
    if (
      wantsRole !== null &&
      !["owner", "admin", "member"].includes(wantsRole)
    ) {
      return deny("invalid_role");
    }
    if (wantsRole === "owner") {
      // Owner cannot be created/assigned via the API (invariant §9.4) — not
      // even by the owner themselves.
      return deny("invalid_role");
    }

    // Owner immutable via API — for BOTH role and disabled changes, checked
    // before the admin-surface check below (invariant §9.4).
    if (target.role === "owner") {
      return deny("owner_immutable", 403);
    }

    const touchesAdminSurface =
      target.role === "admin" || wantsRole === "admin";
    if (touchesAdminSurface && gate.user.role !== "owner") {
      return deny("owner_required", 403);
    }

    // Re-enabling brings a person back; under a shared service account that
    // is the same as adding one (slice I1, M2).
    if (
      target.disabled &&
      wantsDisabled === false &&
      // The owner never reaches this point (owner_required above).
      teamGuardRefuses("reenable", false)
    ) {
      return deny("team_requires_isolation", 409);
    }

    // Raising a role (member to admin) hands a person more power over the
    // shared service account, the same as adding one (slice I1, M2).
    // Lowering a role stays allowed.
    const ROLE_RANK: Record<string, number> = { member: 0, admin: 1, owner: 2 };
    if (
      wantsRole !== null &&
      ROLE_RANK[wantsRole] > ROLE_RANK[target.role] &&
      teamGuardRefuses("raise", false)
    ) {
      return deny("team_requires_isolation", 409);
    }

    const wasAdmin = target.role === "admin";

    const updated = state.db.transaction(() => {
      let next = target;
      if (wantsRole !== null && wantsRole !== target.role) {
        next = setUserRole(state.db, {
          userId: targetId,
          role: wantsRole as FoundationUserRole,
        });
        if (wantsRole === "admin") {
          // Fix 7: this route is already owner-gated for any target that
          // touches the admin surface (touchesAdminSurface check above), so
          // a promotion here is always an owner-approved decision — it must
          // not leave the target in the unreviewed-admin state the §1.6
          // startup gate rejects. Mark reviewed in the same transaction as
          // the role change.
          markUserReviewed(state.db, { userId: targetId });
          next = getFoundationUserById(state.db, targetId) ?? next;
        }
      }
      if (wantsDisabled !== null && wantsDisabled !== target.disabled) {
        next = setUserDisabled(state.db, {
          userId: targetId,
          disabled: wantsDisabled,
        });
        if (wantsDisabled === false) {
          // Company sign-in (review round 2, re-check): a sign-in session
          // left from before the disable (its revoke failed, or the server
          // stopped between the disable and the revoke) must not come back
          // with the person. Ended in this same transaction, with its row.
          revokeSessionsOfDisabledUser(
            state.db,
            targetId,
            new Date(),
            gate.ownerId,
          );
        }
      }
      writeAuditEvent(state.db, {
        actorUserId: gate.ownerId,
        action: "users.update",
        resourceType: "user",
        resourceId: targetId,
        decision: "allow",
        reason: "ok",
        data: { role: wantsRole, disabled: wantsDisabled },
      });
      return next;
    })();

    // The kill primitive runs AFTER the transaction commits (plan §5.1):
    // state before kill.
    if (wantsDisabled === true) {
      const outcome = await killUserSessions(targetId, "user_disabled", {
        actorUserId: gate.ownerId,
      });
      return c.json({
        user: updated,
        revocation: revocationAnswer(state, targetId, outcome),
      });
    }
    if (wasAdmin && wantsRole === "member") {
      await closeUserForeignAttachments(targetId, "role_demoted");
    }

    return c.json({ user: updated });
  });

  app.post("/api/users/:id/review", async (c) => {
    const targetId = c.req.param("id");
    const body = await readJsonObjectBody(c.req);
    const decision = typeof body.decision === "string" ? body.decision : "";
    const gate = await requireRole(c, ["owner"], "users.review", {
      targetId,
      decision,
    });
    if (!gate.ok) return c.json(gate.body, gate.status as never);

    const state = await getFoundationState();
    const deny = (reason: string, status: 400 | 403 | 404 = 400) => {
      writeAuditEvent(state.db, {
        actorUserId: gate.ownerId,
        action: "users.review",
        resourceType: "user",
        resourceId: targetId,
        decision: "deny",
        reason,
        data: { decision },
      });
      return c.json({ error: reason, reason }, status);
    };

    const target = getFoundationUserById(state.db, targetId);
    if (!target) return deny("user_not_found", 404);
    if (target.role === "owner") {
      return deny("owner_immutable", 403);
    }

    const VALID_DECISIONS = [
      "keep_admin",
      "make_member",
      "disable",
      "revoke_wildcards",
    ] as const;
    if (!(VALID_DECISIONS as readonly string[]).includes(decision)) {
      return deny("invalid_decision");
    }

    // All four decisions delete the target's wildcard grant rows in the same
    // transaction (plan §4 Codex #12/#13) — 'keep_admin' relies on the
    // implicit role bundle from here on, not materialized wildcards.
    const updated = state.db.transaction(() => {
      state.db
        .query(
          `DELETE FROM scoped_grants
           WHERE user_id = ? AND (resource_type = '*' OR resource_id = '*')`,
        )
        .run(targetId);

      if (decision === "make_member") {
        setUserRole(state.db, { userId: targetId, role: "member" });
      } else if (decision === "disable") {
        setUserDisabled(state.db, { userId: targetId, disabled: true });
      }

      markUserReviewed(state.db, { userId: targetId });

      writeAuditEvent(state.db, {
        actorUserId: gate.ownerId,
        action: "users.review",
        resourceType: "user",
        resourceId: targetId,
        decision: "allow",
        reason: decision,
        data: { decision },
      });

      return getFoundationUserById(state.db, targetId);
    })();

    if (decision === "disable") {
      const outcome = await killUserSessions(targetId, "user_disabled", {
        actorUserId: gate.ownerId,
      });
      return c.json({
        user: updated,
        revocation: revocationAnswer(state, targetId, outcome),
      });
    }
    if (decision === "make_member") {
      await closeUserForeignAttachments(targetId, "role_demoted");
    }

    return c.json({ user: updated });
  });

  app.post("/api/grants/review", async (c) => {
    const body = await readJsonObjectBody(c.req);
    const principalId =
      typeof body.principalId === "string" ? body.principalId.trim() : "";
    const decision = typeof body.decision === "string" ? body.decision : "";
    const gate = await requireRole(c, ["owner"], "grants.review", {
      targetId: principalId,
      decision,
    });
    if (!gate.ok) return c.json(gate.body, gate.status as never);

    const state = await getFoundationState();
    const deny = (reason: string, status: 400 | 403 | 404 = 400) => {
      writeAuditEvent(state.db, {
        actorUserId: gate.ownerId,
        action: "grants.review",
        resourceType: "grant",
        resourceId: principalId || null,
        decision: "deny",
        reason,
        data: { principalId, decision },
      });
      return c.json({ error: reason, reason }, status);
    };

    if (!principalId) return deny("principal_id_required");
    if (!["revoke_wildcards", "disable"].includes(decision)) {
      return deny("invalid_decision");
    }

    // Orphan principals only: a scoped_grants.user_id with wildcard rows but
    // no users row. If a users row exists, /api/users/:id/review is the
    // correct path (Codex #3/#13).
    const existingUser = getFoundationUserById(state.db, principalId);
    if (existingUser) {
      return deny("not_orphan");
    }

    // Fix 6: principalId must actually appear in listWildcardGrantPrincipals
    // with hasUserRow === false — i.e. it must genuinely hold an orphaned
    // wildcard grant row. Without this, the "not_orphan" check above is the
    // ONLY gate, and it only rejects ids that already have a users row —
    // any other arbitrary id (a typo, a guessed id, anything) would sail
    // through to `disableOrphanGrantPrincipal`, which creates an
    // identity-less users row for it. This closes that path.
    const isOrphanWildcardPrincipal = listWildcardGrantPrincipals(
      state.db,
    ).some(
      (principal) => principal.userId === principalId && !principal.hasUserRow,
    );
    if (!isOrphanWildcardPrincipal) {
      return deny("not_wildcard_principal");
    }

    const updated = state.db.transaction(() => {
      state.db
        .query(
          `DELETE FROM scoped_grants
           WHERE user_id = ? AND (resource_type = '*' OR resource_id = '*')`,
        )
        .run(principalId);

      let user: FoundationUser | null = null;
      if (decision === "disable") {
        user = disableOrphanGrantPrincipal(state.db, { userId: principalId });
      }

      writeAuditEvent(state.db, {
        actorUserId: gate.ownerId,
        action: "grants.review",
        resourceType: "grant",
        resourceId: principalId,
        decision: "allow",
        reason: decision,
        data: { principalId, decision },
      });

      return user;
    })();

    if (decision === "disable") {
      const outcome = await killUserSessions(principalId, "user_disabled", {
        actorUserId: gate.ownerId,
      });
      return c.json({
        user: updated,
        revocation: revocationAnswer(state, principalId, outcome),
      });
    }
    await closeUserForeignAttachments(principalId, "grant_revoked");

    return c.json({ user: updated });
  });

  app.get("/api/grants", async (c) => {
    const userId = c.req.query("userId") || undefined;
    const gate = await requireRole(c, ["owner", "admin"], "grants.list", {
      targetId: userId,
    });
    if (!gate.ok) return c.json(gate.body, gate.status as never);

    const state = await getFoundationState();
    const grants = listScopedGrants(state.db, userId ? { userId } : undefined);
    return c.json({ grants });
  });

  app.post("/api/grants", async (c) => {
    const body = await readJsonObjectBody(c.req);
    const userId = typeof body.userId === "string" ? body.userId.trim() : "";
    const capability =
      typeof body.capability === "string" ? body.capability : "";
    const resourceType =
      typeof body.resourceType === "string" ? body.resourceType.trim() : "";
    const resourceId =
      typeof body.resourceId === "string" ? body.resourceId.trim() : "";

    const gate = await requireRole(c, ["owner", "admin"], "grants.create", {
      targetId: userId,
      capability,
      resourceType,
      resourceId,
    });
    if (!gate.ok) return c.json(gate.body, gate.status as never);

    const state = await getFoundationState();
    const deny = (reason: string, status: 400 | 403 | 404 | 409 = 400) => {
      writeAuditEvent(state.db, {
        actorUserId: gate.ownerId,
        action: "grants.create",
        resourceType: "grant",
        resourceId: null,
        decision: "deny",
        reason,
        data: { userId, capability, resourceType, resourceId },
      });
      return c.json({ error: reason, reason }, status);
    };

    // Invariant §9.3: no API path may create a wildcard grant row for ANY
    // target, not even the owner — implicit role bundles are the only
    // wildcard mechanism from B3 on. Missing fields are rejected the same
    // way (they can never resolve to a valid scoped grant).
    if (
      !resourceType ||
      !resourceId ||
      resourceType === "*" ||
      resourceId === "*"
    ) {
      return deny("wildcard_forbidden");
    }

    const target = getFoundationUserById(state.db, userId);
    if (!target) return deny("user_not_found", 404);
    if (
      (target.role === "admin" || target.role === "owner") &&
      gate.user.role !== "owner"
    ) {
      return deny("owner_required", 403);
    }

    const VALID_CAPS: ScopedGrantCapability[] = [
      "terminal.create",
      "terminal.attach",
      "terminal.write",
      "terminal.manage",
      "root.use",
    ];
    if (!VALID_CAPS.includes(capability as ScopedGrantCapability)) {
      return deny("invalid_capability");
    }
    // Admin see-and-end, slice 3: no new grant reaches another person's
    // terminal, and a terminal grant needs a recorded session.
    if (
      resourceType === "terminal" &&
      (capability === "terminal.attach" ||
        capability === "terminal.write" ||
        capability === "terminal.manage")
    ) {
      const session = getTerminalSession(state.db, resourceId);
      if (!session) return deny("terminal_session_not_found");
      if (
        session.actorUserId &&
        session.actorUserId !== userId &&
        getFoundationUserById(state.db, session.actorUserId)
      ) {
        return deny("foreign_person_terminal", 403);
      }
    }
    if (teamGuardRefuses("grant", target.role === "owner")) {
      return deny("team_requires_isolation", 409);
    }

    const grantId = state.db.transaction(() => {
      const id = grantScopedCapability(state.db, {
        userId,
        capability: capability as ScopedGrantCapability,
        resourceType,
        resourceId,
      });
      writeAuditEvent(state.db, {
        actorUserId: gate.ownerId,
        action: "grants.create",
        resourceType: "grant",
        resourceId: id,
        decision: "allow",
        reason: "ok",
        data: { userId, capability, resourceType, resourceId },
      });
      return id;
    })();

    return c.json({ grantId });
  });

  app.delete("/api/grants/:id", async (c) => {
    const grantId = c.req.param("id");
    const gate = await requireRole(c, ["owner", "admin"], "grants.revoke", {
      targetId: grantId,
    });
    if (!gate.ok) return c.json(gate.body, gate.status as never);

    const state = await getFoundationState();
    const deny = (reason: string, status: 400 | 403 | 404 = 400) => {
      writeAuditEvent(state.db, {
        actorUserId: gate.ownerId,
        action: "grants.revoke",
        resourceType: "grant",
        resourceId: grantId,
        decision: "deny",
        reason,
        data: {},
      });
      return c.json({ error: reason, reason }, status);
    };

    const grant = getScopedGrantById(state.db, grantId);
    if (!grant) return deny("grant_not_found", 404);

    const target = getFoundationUserById(state.db, grant.userId);
    if (
      target &&
      (target.role === "admin" || target.role === "owner") &&
      gate.user.role !== "owner"
    ) {
      return deny("owner_required", 403);
    }

    const revoked = state.db.transaction(() => {
      const ok = revokeScopedCapability(state.db, grantId);
      writeAuditEvent(state.db, {
        actorUserId: gate.ownerId,
        action: "grants.revoke",
        resourceType: "grant",
        resourceId: grantId,
        decision: "allow",
        reason: "ok",
        data: { userId: grant.userId },
      });
      return ok;
    })();

    // Conservative revocation subset (plan §5, Codex #6): close the target's
    // foreign-terminal attachments; owned terminals survive.
    await closeUserForeignAttachments(grant.userId, "grant_revoked");

    return c.json({ ok: revoked });
  });

  // ---------------------------------------------------------------------
  // B2 (§4.3): OS-mapping owner API. Owner-only via requireRole (no legacy /
  // edge-tunnel bypass). The client never supplies uid/gid — they are resolved
  // server-side from the username via getent, validated by the same eligibility
  // policy the broker independently re-checks (invariant §7.2/§7.5). Every call
  // is audited by the gate; bodies audit business denials + the outcome.
  // ---------------------------------------------------------------------

  function osMappingProtectedPaths(): string[] {
    return osMappingProtectedPathsFor(resolveStateDir());
  }

  /** The facts and the policy an account link is checked against, or null when
   *  the account could not be checked just now. */
  function checkOsAccount(osUsername: string): {
    facts: ReturnType<typeof gatherOsAccountFacts>;
    eligibility: ReturnType<typeof evaluateOsAccountEligibility>;
  } | null {
    try {
      const facts = gatherOsAccountFacts(osUsername, osMappingProtectedPaths());
      return {
        facts,
        eligibility: evaluateOsAccountEligibility(
          facts,
          resolveEligibilityPolicy(process.env),
        ),
      };
    } catch (err) {
      if (!(err instanceof OsAccountUncheckedError)) throw err;
      console.warn(`[os-mapping] a Unix account could not be checked (${err.message})`);
      return null;
    }
  }

  const ACCOUNT_UNCHECKED_ANSWER = {
    error: "account_unchecked",
    reason: "account_unchecked",
    message:
      "The server could not check this Unix account just now, so the link was not changed. Try again in a moment.",
  };

  app.get("/api/os-mappings", async (c) => {
    const gate = await requireRole(c, ["owner"], "os_mapping.list");
    if (!gate.ok) return c.json(gate.body, gate.status as never);
    const state = await getFoundationState();
    const mappings = listOsMappings(state.db).map((m) => {
      // Live eligibility re-probe per row so the owner sees drift/ineligibility
      // before it bites at use time.
      const checked = checkOsAccount(m.osUsername);
      if (!checked) {
        // Neither changed nor ineligible: nobody knows just now.
        return {
          ...m,
          probe: {
            exists: null,
            uid: null,
            gid: null,
            drift: false,
            eligible: null,
            reason: "account_unchecked",
          },
        };
      }
      const { facts, eligibility } = checked;
      const drift =
        !facts.exists || facts.uid !== m.osUid || facts.gid !== m.osGid;
      return {
        ...m,
        probe: {
          exists: facts.exists,
          uid: facts.uid,
          gid: facts.gid,
          drift,
          eligible: eligibility.ok,
          reason: eligibility.ok ? null : eligibility.reason,
        },
      };
    });
    return c.json({ mappings });
  });

  app.post("/api/os-mappings", async (c) => {
    const body = await readJsonObjectBody(c.req);
    const userId = typeof body.userId === "string" ? body.userId.trim() : "";
    const osUsername =
      typeof body.osUsername === "string" ? body.osUsername.trim() : "";
    const gate = await requireRole(c, ["owner"], "os_mapping.create", {
      targetId: userId,
      osUsername,
    });
    if (!gate.ok) return c.json(gate.body, gate.status as never);

    const state = await getFoundationState();
    const auditDeny = (reason: string) =>
      writeAuditEvent(state.db, {
        actorUserId: gate.ownerId,
        action: "os_mapping.create",
        resourceType: "user",
        resourceId: userId || null,
        decision: "deny",
        reason,
        data: { userId, osUsername },
      });
    const deny = (reason: string, status: 400 | 404 | 409 = 400) => {
      auditDeny(reason);
      return c.json({ error: reason, reason }, status);
    };

    if (!userId || !osUsername) return deny("missing_fields");
    if (!getFoundationUserById(state.db, userId))
      return deny("unknown_user", 404);

    // No re-map in place (isolation plan I5, operator decision): a person who
    // already has a mapping to ANOTHER account (another name, or the same
    // name now with another uid or gid) is refused; the mapping must be
    // deleted first. The delete route is the one audited path that ends the
    // sessions, stops the old account's tmux server and revokes the old home
    // grant. Saving the same account again stays allowed. Same in both modes.
    const existingMapping = getOsMapping(state.db, userId);
    const refuseRemap = () => {
      writeAuditEvent(state.db, {
        actorUserId: gate.ownerId,
        action: "os_mapping.create",
        resourceType: "user",
        resourceId: userId,
        decision: "deny",
        reason: "mapping_exists",
        data: {
          userId,
          osUsername,
          existingOsUsername: existingMapping?.osUsername,
          existingOsUid: existingMapping?.osUid,
        },
      });
      return c.json(
        {
          error: "mapping_exists",
          reason: "mapping_exists",
          message:
            "This person is already mapped to another Unix account. Delete the existing mapping first; that ends their sessions under the old account.",
        },
        409,
      );
    };
    if (existingMapping && existingMapping.osUsername !== osUsername) {
      return refuseRemap();
    }

    // Resolve uid/gid server-side + enforce the full eligibility policy (the
    // same one the broker independently re-checks). The client never supplies
    // numeric ids (invariant §7.2).
    const checked = checkOsAccount(osUsername);
    if (!checked) {
      auditDeny(ACCOUNT_UNCHECKED_ANSWER.reason);
      return c.json(ACCOUNT_UNCHECKED_ANSWER, 503);
    }
    const { facts, eligibility } = checked;
    if (!facts.exists) return deny("account_missing");
    if (!eligibility.ok) return deny(`ineligible:${eligibility.reason}`);
    if (
      existingMapping &&
      (existingMapping.osUid !== facts.uid || existingMapping.osGid !== facts.gid)
    ) {
      return refuseRemap();
    }
    // Hardening H1-4 (B3): checking that the account is free and creating the
    // mapping run under the lock of its uid, so they wait for a delete of
    // that account (stop, prove, delete) that is still running.
    return withOsUidLock(facts.uid, () =>
      createOsMappingUnderLock(c, userId, osUsername, gate, state, facts, deny),
    );
  });

  async function createOsMappingUnderLock(
    c: any,
    userId: string,
    osUsername: string,
    gate: { ownerId: string },
    state: FoundationState,
    facts: ReturnType<typeof gatherOsAccountFacts>,
    deny: (reason: string, status?: 400 | 404 | 409) => Response,
  ): Promise<Response> {
    // An account still held by ANOTHER person's mapping row is refused,
    // whatever that row's status (isolation plan I5, third review round). The
    // unique index covers only active rows, but a suspended mapping, or one
    // left blocked by a delete whose stop was not proven, may still have
    // processes running in that account's tmux server. Deleting the holder's
    // mapping (which proves the stop) frees the account. Same in both modes.
    const holder = state.db
      .query(
        "SELECT user_id, status FROM user_os_mappings WHERE os_uid = ? AND user_id != ? LIMIT 1",
      )
      .get(facts.uid, userId) as { user_id: string; status: string } | null;
    if (holder) {
      writeAuditEvent(state.db, {
        actorUserId: gate.ownerId,
        action: "os_mapping.create",
        resourceType: "user",
        resourceId: userId,
        decision: "deny",
        reason: "account_held",
        data: {
          userId,
          osUsername,
          osUid: facts.uid,
          holderUserId: holder.user_id,
          holderStatus: holder.status,
        },
      });
      return c.json(
        {
          error: "account_held",
          reason: "account_held",
          message:
            "This Unix account is still held by another person's mapping, active or blocked. Delete that mapping first; that ends that person's sessions and stops their processes.",
        },
        409,
      );
    }

    try {
      const mapping = createOsMapping(state.db, {
        userId,
        osUsername,
        osUid: facts.uid,
        osGid: facts.gid,
        createdBy: gate.ownerId,
      });
      writeAuditEvent(state.db, {
        actorUserId: gate.ownerId,
        action: "os_mapping.create",
        resourceType: "user",
        resourceId: userId,
        decision: "allow",
        data: { osUsername, osUid: facts.uid, osGid: facts.gid },
      });

      // B4-S6: give the mapped user a default root over their OWN home so the
      // brokered fs/git surfaces have a granted root to resolve against. The home
      // is eligibility-checked first (Codex #7): absolute, not /, not a shared/
      // system dir, a non-symlink directory owned by the mapped uid, not group/
      // world-writable. On failure the mapping still stands but no auto-root is
      // provisioned (owner grants one manually). Note: the grant is not auto-
      // revoked on suspend/delete — uid isolation makes a stale home-root grant
      // inert (a remapped account's uid cannot read the old home), and the
      // resolver denies any unmapped/suspended actor before a grant is consulted.
      let rootProvisioned: string | null = null;
      const home = facts.home;
      // The same check start-up repeats before loading the home back
      // (isolation plan I3), run on the home's REAL path, which is also the
      // path provisioned (shared in os-mapping-eligibility).
      // Under isolation a link on the home's path is resolved only when the
      // root helper would follow it (root and this person are the trusted
      // owners, slice I14 fix round 2); otherwise the home is stored as
      // spelled and every request there is refused by the root helper.
      const isolationOn = isOsIsolationEnabled(process.env);
      const resolvedHome = resolveMappedHome(
        home,
        facts.uid,
        osMappingProtectedPaths(),
        { isolation: isolationOn },
      );
      if (resolvedHome.ok) {
        try {
          const { rootId } = await provisionProjectRoot(
            state,
            resolvedHome.path,
            process.env,
            undefined,
            isolationOn ? { trustedUids: [0, facts.uid] } : {},
          );
          grantScopedCapability(state.db, {
            userId,
            capability: "root.use",
            resourceType: "root",
            resourceId: rootId,
          });
          // Isolation plan I3: record that this root is the user's mapped
          // home, so start-up loads it back (after re-checking it) and the
          // delete route can revoke it after a restart.
          if (isOsIsolationEnabled(process.env)) {
            recordOsMappingRoot(state.db, { userId, rootId });
          }
          rootProvisioned = rootId;
          writeAuditEvent(state.db, {
            actorUserId: gate.ownerId,
            action: "root.provision",
            resourceType: "root",
            resourceId: rootId,
            decision: "allow",
            data: { userId, home, osUsername },
          });
        } catch {
          rootProvisioned = null;
        }
      }
      if (!rootProvisioned) {
        writeAuditEvent(state.db, {
          actorUserId: gate.ownerId,
          action: "root.provision_skipped",
          resourceType: "user",
          resourceId: userId,
          decision: "deny",
          reason: "home_ineligible",
          data: { userId, home, osUsername },
        });
      }
      return c.json({ mapping, rootProvisioned });
    } catch (err) {
      // The active-uid partial unique index rejects a second active mapping on
      // one uid (B1 Codex #2).
      return deny("uid_already_mapped", 409);
    }
  }

  app.post("/api/os-mappings/:userId/suspend", async (c) => {
    const userId = c.req.param("userId");
    const body = await readJsonObjectBody(c.req);
    const reason =
      typeof body.reason === "string" && body.reason.trim()
        ? body.reason.trim()
        : "owner_suspended";
    const gate = await requireRole(c, ["owner"], "os_mapping.suspend", {
      targetId: userId,
    });
    if (!gate.ok) return c.json(gate.body, gate.status as never);
    const state = await getFoundationState();
    const suspendMapping = getOsMapping(state.db, userId);
    if (!suspendMapping) {
      writeAuditEvent(state.db, {
        actorUserId: gate.ownerId,
        action: "os_mapping.suspend",
        resourceType: "user",
        resourceId: userId,
        decision: "deny",
        reason: "no_mapping",
      });
      return c.json({ error: "no_mapping", reason: "no_mapping" }, 404);
    }
    suspendOsMapping(state.db, { userId, reason });
    // Suspension synchronously tears down the user's live sessions AND the
    // per-uid tmux-server scope (Codex #6, inv 12) — no open shell survives.
    // Under isolation killUserSessions stops the scope of the uid read
    // before the suspend (isolation plan I5); with isolation off the route
    // keeps its own call, unchanged.
    const isolation = isOsIsolationEnabled(process.env);
    if (!isolation) {
      // Each session is stopped and proven, which can outlast Bun's 10 s idle
      // rule for a request without a body (services/slow-answers.ts).
      allowAnswerWithin(
        c,
        suspendAnswerSeconds(countActiveTerminalSessions(state.db, userId)),
      );
    }
    let outcome: RevocationOutcome;
    try {
      outcome = await killUserSessions(userId, `os_mapping_suspended:${reason}`, {
        osUid: suspendMapping.osUid,
      });
      if (!isolation) {
        try {
          // No session of the person runs under that account's server now, so
          // the answer does not depend on this stop.
          await brokerKill({ tmuxServerUid: suspendMapping.osUid });
        } catch (err) {
          logFailure("os-mapping", `brokerKill tmux-server failed for ${userId}`, err);
        }
      }
    } finally {
      restoreBunIdleLimit(c);
    }
    writeAuditEvent(state.db, {
      actorUserId: gate.ownerId,
      action: "os_mapping.suspend",
      resourceType: "user",
      resourceId: userId,
      decision: "allow",
      reason,
    });
    return c.json({
      mapping: getOsMapping(state.db, userId),
      revocation: revocationAnswer(state, userId, outcome),
    });
  });

  app.post("/api/os-mappings/:userId/reactivate", async (c) => {
    const userId = c.req.param("userId");
    const gate = await requireRole(c, ["owner"], "os_mapping.reactivate", {
      targetId: userId,
    });
    if (!gate.ok) return c.json(gate.body, gate.status as never);
    const state = await getFoundationState();
    const mapping = getOsMapping(state.db, userId);
    if (!mapping) {
      writeAuditEvent(state.db, {
        actorUserId: gate.ownerId,
        action: "os_mapping.reactivate",
        resourceType: "user",
        resourceId: userId,
        decision: "deny",
        reason: "no_mapping",
      });
      return c.json({ error: "no_mapping", reason: "no_mapping" }, 404);
    }
    // Reactivation re-runs the full eligibility validation (§2 — suspension is
    // never auto-reversed).
    const checked = checkOsAccount(mapping.osUsername);
    if (!checked) {
      writeAuditEvent(state.db, {
        actorUserId: gate.ownerId,
        action: "os_mapping.reactivate",
        resourceType: "user",
        resourceId: userId,
        decision: "deny",
        reason: ACCOUNT_UNCHECKED_ANSWER.reason,
      });
      return c.json(ACCOUNT_UNCHECKED_ANSWER, 503);
    }
    const { facts, eligibility } = checked;
    const drift =
      !facts.exists ||
      facts.uid !== mapping.osUid ||
      facts.gid !== mapping.osGid;
    if (drift || !eligibility.ok) {
      const reason = drift
        ? "drift"
        : `ineligible:${!eligibility.ok ? eligibility.reason : "unknown"}`;
      writeAuditEvent(state.db, {
        actorUserId: gate.ownerId,
        action: "os_mapping.reactivate",
        resourceType: "user",
        resourceId: userId,
        decision: "deny",
        reason,
      });
      return c.json({ error: "reactivate_refused", reason }, 409);
    }
    reactivateOsMapping(state.db, { userId });
    writeAuditEvent(state.db, {
      actorUserId: gate.ownerId,
      action: "os_mapping.reactivate",
      resourceType: "user",
      resourceId: userId,
      decision: "allow",
    });
    return c.json({ mapping: getOsMapping(state.db, userId) });
  });

  app.delete("/api/os-mappings/:userId", async (c) => {
    const userId = c.req.param("userId");
    const gate = await requireRole(c, ["owner"], "os_mapping.delete", {
      targetId: userId,
    });
    if (!gate.ok) return c.json(gate.body, gate.status as never);
    const state = await getFoundationState();
    // Stopping the person's sessions takes several root helper calls, one
    // kill per terminal (services/slow-answers.ts). The table's 150 s count
    // 10 terminals; a person with more gets 10 s more for each, and past
    // Bun's maximum of 255 s no idle limit at all: every root helper call
    // has a timeout of its own, and the account lock below is held only by
    // another account action, whose root helper calls are bounded the same
    // way. New terminals of the
    // person cannot start once the delete suspends the mapping, so the count
    // taken here is the most the stops below can meet (with the creates in
    // flight, which the table's 10 s wait covers). With no idle limit Bun
    // would also keep the connection open after the answer, so the finally
    // puts its 10 s back first.
    allowAnswerWithin(c, unlinkAnswerSeconds(terminalsToStopFor(state, userId)));
    try {
      // Hardening H1-4 (B3): the whole delete runs under the lock of the
      // mapping's uid. Once it holds the lock it reads the mapping again: a
      // second delete that waited finds none (404) and stops nothing. If the
      // person was mapped to another account meanwhile, that account's lock is
      // taken instead.
      for (let attempt = 0; attempt < 3; attempt++) {
        const seen = getOsMapping(state.db, userId);
        if (!seen) break;
        const answer = await withOsUidLock(seen.osUid, async () => {
          const now = getOsMapping(state.db, userId);
          if (now && now.osUid !== seen.osUid) return null;
          return deleteOsMappingUnderLock(c, userId, gate, state);
        });
        if (answer) return answer;
      }
      if (getOsMapping(state.db, userId)) {
        return c.json({ error: "mapping_busy", reason: "mapping_busy" }, 409);
      }
      // `return await`: the finally below must run only once the delete
      // has answered, not while it still runs.
      return await deleteOsMappingUnderLock(c, userId, gate, state);
    } finally {
      restoreBunIdleLimit(c);
    }
  });

  async function deleteOsMappingUnderLock(
    c: any,
    userId: string,
    gate: { ownerId: string },
    state: FoundationState,
  ): Promise<Response> {
    const mapping = getOsMapping(state.db, userId);
    if (!mapping) {
      writeAuditEvent(state.db, {
        actorUserId: gate.ownerId,
        action: "os_mapping.delete",
        resourceType: "user",
        resourceId: userId,
        decision: "deny",
        reason: "no_mapping",
      });
      return c.json({ error: "no_mapping", reason: "no_mapping" }, 404);
    }
    // Refuse while a brokered session is still recorded active (integrated-review
    // #2): check the PERSISTED sessions, not just in-memory `terminals` (which is
    // empty after a restart while a brokered tmux server may still be alive).
    // Hardening H1-3 (round 2): with isolation on the delete does not refuse
    // up front; it goes on into the revocation below, which repeats the stop
    // of every row still active and deletes the mapping only when nothing of
    // the person is left. With isolation off the answer is unchanged.
    const persistedActive = state.db
      .query(
        "SELECT 1 FROM terminal_sessions WHERE actor_user_id = ? AND status = 'active' AND exec_kind = 'brokered' LIMIT 1",
      )
      .get(userId);
    if (persistedActive && !isOsIsolationEnabled(process.env)) {
      writeAuditEvent(state.db, {
        actorUserId: gate.ownerId,
        action: "os_mapping.delete",
        resourceType: "user",
        resourceId: userId,
        decision: "deny",
        reason: "live_brokered_sessions",
      });
      return c.json(
        { error: "live_brokered_sessions", reason: "live_brokered_sessions" },
        409,
      );
    }
    // Tear down any residual sessions BEFORE removing the mapping (Codex #6 +
    // integrated-review #2): killUserSessions + the per-uid tmux-server scope
    // need the uid, so brokerKill the server scope while we still hold it, then
    // delete the mapping.
    const deleteUnderIsolation = isOsIsolationEnabled(process.env);
    if (deleteUnderIsolation) {
      // Review fix B2: block the mapping for new work BEFORE the first await,
      // as the suspend route does. A create in flight then fails its
      // post-registration re-check and tears itself down; nothing new can
      // start under this account while the sessions end and the scope stops.
      suspendOsMapping(state.db, { userId, reason: "os_mapping_deleting" });
    }
    // Under isolation killUserSessions stops the scope (isolation plan I5);
    // with isolation off the route keeps its own call, unchanged.
    let revocation = await killUserSessions(userId, "os_mapping_deleted", {
      osUid: mapping.osUid,
      uidLockHeld: true,
      // The second time limit of this request (services/slow-answers.ts),
      // set where the count of terminals is final: the lock is held, the
      // mapping is suspended and the creates in flight have been waited
      // for, right before the first stop. The first one, set in the route,
      // covered the wait for the lock and these first steps; this one counts
      // the stops still to come from now on.
      beforeStops: () => {
        allowAnswerWithin(
          c,
          unlinkAnswerSeconds(terminalsToStopFor(state, userId)),
        );
      },
    });
    if (!deleteUnderIsolation) {
      try {
        await brokerKill({ tmuxServerUid: mapping.osUid });
      } catch (err) {
        logFailure("os-mapping", `brokerKill tmux-server failed for ${userId}`, err);
      }
    } else {
      // B2: look once more. A row (or terminal) written while the first pass
      // waited for the broker must not stay active: end it the same way, and
      // stop the scope again.
      const lateRow = state.db
        .query(
          "SELECT 1 FROM terminal_sessions WHERE actor_user_id = ? AND status = 'active' AND exec_kind = 'brokered' LIMIT 1",
        )
        .get(userId);
      const lateTerminal = [...terminals.values()].some(
        (term) => term.ownerId === userId,
      );
      // Hardening H1-3 (round 2): only after a first pass that succeeded; a
      // row kept by a failed stop is retried by the next delete.
      if (revocation?.stopped && (lateRow || lateTerminal)) {
        const second = await killUserSessions(userId, "os_mapping_deleted", {
          osUid: mapping.osUid,
          uidLockHeld: true,
        });
        revocation = {
          stopped: Boolean(revocation?.stopped && second?.stopped),
          recordFailures:
            (revocation?.recordFailures ?? 0) + (second?.recordFailures ?? 0),
          keptSessions: second.keptSessions,
        };
      }
      // Review fix B3: the mapping is deleted only when the stop is proven
      // and every session record was written. Otherwise it stays suspended
      // (blocked), so the account cannot be mapped to someone else while old
      // processes may still run; a later delete retries.
      // Hardening H1-3 (round 2): and only when nothing of the person is left
      // active (a row or a terminal written after the second look).
      const leftActive =
        Boolean(
          state.db
            .query(
              "SELECT 1 FROM terminal_sessions WHERE actor_user_id = ? AND status = 'active' AND exec_kind = 'brokered' LIMIT 1",
            )
            .get(userId),
        ) || [...terminals.values()].some((term) => term.ownerId === userId);
      if (
        !revocation?.stopped ||
        revocation.recordFailures > 0 ||
        leftActive
      ) {
        const failure = !revocation?.stopped
          ? "scope_stop_failed"
          : revocation.recordFailures > 0
            ? "session_record_failed"
            : "live_brokered_sessions";
        writeAuditEvent(state.db, {
          actorUserId: gate.ownerId,
          action: "os_mapping.delete",
          resourceType: "user",
          resourceId: userId,
          decision: "deny",
          reason: failure,
          data: { osUid: mapping.osUid },
        });
        return c.json(
          {
            error: failure,
            reason: failure,
            message:
              failure === "scope_stop_failed"
                ? "The person's processes could not be stopped, so the mapping was not deleted and stays blocked. Try again, or stop the processes on the server."
                : failure === "session_record_failed"
                  ? "The person's sessions could not all be recorded as ended, so the mapping was not deleted and stays blocked. Try again."
                  : "A session of this person is still active, so the mapping was not deleted and stays blocked. Try again.",
          },
          409,
        );
      }
      // Hardening H1 round 3 (review G1): every DeckTerm unit is proven
      // empty, but the person may have started something under the account
      // through the system's own tools (their service manager, at, cron).
      // The account is freed only when the broker finds no process of that
      // uid anywhere on the machine. Disable and suspend do not ask: they do
      // not free the account.
      // "Something still runs" (a clear count from the broker) and "could
      // not find out" (the broker could not tell, refused for another
      // reason, or is older than this release) are told apart for the
      // administrator. The audit row carries the reason and the refusal
      // class only, never a command line.
      const idle = await brokerUidIdle(mapping.osUid);
      if (!idle.idle) {
        const busy = idle.processes !== null && idle.processes > 0;
        const failure = busy ? "account_has_processes" : "account_idle_unproven";
        writeAuditEvent(state.db, {
          actorUserId: gate.ownerId,
          action: "os_mapping.delete",
          resourceType: "user",
          resourceId: userId,
          decision: "deny",
          reason: failure,
          data: busy
            ? { osUid: mapping.osUid, processes: idle.processes }
            : { osUid: mapping.osUid, refusal: idle.refusal },
        });
        return c.json(
          {
            error: failure,
            reason: failure,
            ...(busy ? { processes: idle.processes } : {}),
            message: busy
              ? "Something of this account still runs on the server outside DeckTerm (for example a job the person started through the system's own tools), so the mapping was not deleted and stays blocked. End it on the server as root (loginctl terminate-user <account>), then delete again."
              : "DeckTerm could not prove that nothing of this account still runs (the root helper could not tell, or it is older than this release: install it again from this release as root). The mapping was not deleted and stays blocked. Then delete again.",
          },
          409,
        );
      }
    }
    // Revoke the auto-provisioned home-root grant (Codex integrated #1) so a later
    // remap to a DIFFERENT unix account cannot inherit root.use over this account's
    // home. The home roots recorded for this user (isolation plan I3) are found
    // after a restart too; the account's home in the live root list stays a
    // second source (a home mapped while isolation was off has no record).
    // The account lookup is the second source only and runs before the
    // transaction. It needs the passwd entry alone, not the account's groups.
    // When the account is already gone or could not be looked up, the removal
    // goes on (it cuts the person off and must not wait for a directory) and
    // the recorded home roots are still revoked.
    let accountHome = "";
    try {
      accountHome = lookupOsAccountHome(mapping.osUsername) ?? "";
    } catch (err) {
      logFailure("os-mapping", `removing the link of ${userId}: the home folder of the Unix account could not be looked up, so a folder given outside the record may be left to this person (see Settings, Users)`, err);
    }
    const homeCanon = accountHome ? canonicalizeLexical(accountHome) : null;
    const accountHomeRootId = homeCanon
      ? (state.roots.find((r) => canonicalizeLexical(r.path) === homeCanon)
          ?.id ?? null)
      : null;
    // Removing the mapping, revoking every home grant (with its audit row)
    // and removing the records happen in ONE transaction: a failure part-way
    // leaves all of it as it was, never a deleted mapping whose home grant
    // stays behind. Start-up also revokes the grant of any record whose
    // mapping is gone (foundation-state, revokeOrphanOsMappingRoots).
    try {
      state.db.transaction(() => {
        deleteOsMapping(state.db, userId);
        const homeRootIds = new Set(listOsMappingRootIds(state.db, userId));
        if (accountHomeRootId) homeRootIds.add(accountHomeRootId);
        for (const rootId of homeRootIds) {
          if (revokeRootUseGrant(state.db, userId, rootId)) {
            writeAuditEvent(state.db, {
              actorUserId: gate.ownerId,
              action: "root.revoke",
              resourceType: "root",
              resourceId: rootId,
              decision: "allow",
              reason: "os_mapping_deleted",
              data: { userId, home: accountHome },
            });
          }
        }
        deleteOsMappingRoots(state.db, userId);
      })();
    } catch (err) {
      logFailure("os-mapping", `mapping delete failed for ${userId}`, err);
      writeAuditEvent(state.db, {
        actorUserId: gate.ownerId,
        action: "os_mapping.delete",
        resourceType: "user",
        resourceId: userId,
        decision: "deny",
        reason: "delete_failed",
      });
      return c.json({ error: "delete_failed", reason: "delete_failed" }, 500);
    }
    writeAuditEvent(state.db, {
      actorUserId: gate.ownerId,
      action: "os_mapping.delete",
      resourceType: "user",
      resourceId: userId,
      decision: "allow",
    });
    return c.json({ ok: true });
  }

  // Server stats endpoint (CPU, RAM, Disk)
  app.get("/api/stats", async (c) => {
    refuseInvalidTestRun(c);
    return c.json(await readToolbarStats());
  });

  // The host monitor (docs/plans/2026-12-22-host-monitor-design.md). No route
  // here ever causes a query of the cards: they answer from what the one
  // sampler last read.
  //
  // The strip polls the summary for every signed-in person. Someone who may
  // not read it gets the answer of a server without the monitor: no audit row
  // per poll and nothing told, as GET /api/operators answers an empty list.
  // That answer ends the page's polling for good, so before the first owner
  // exists the route answers 503 instead: whoever is setting DeckTerm up is
  // asked about again by the next poll. A person whose account is turned off
  // does not get here: the look in front of every /api route answers 403.
  app.get("/api/host/summary", async (c) => {
    refuseInvalidTestRun(c);
    const monitor = activeHostMonitor;
    if (!monitor || monitor.mode === "off") return c.json({ enabled: false });
    const access = await hostMonitorAccess(c);
    if (!access.ok) {
      if (access.status === 401) return c.json(access.body, 401);
      if (access.reason === "bootstrap_required") {
        return c.json({ error: "DeckTerm setup is not finished" }, 503);
      }
      return c.json({ enabled: false });
    }
    return c.json(monitor.summary({ mayQuiet: true }));
  });

  app.get("/api/host/history", async (c) => {
    const monitor = activeHostMonitor;
    if (!monitor || monitor.mode === "off") {
      return c.json({ error: "The host monitor is off on this server." }, 404);
    }
    const access = await hostMonitorAccess(c);
    if (!access.ok) {
      writeAuditEvent(access.state.db, {
        actorUserId: access.auditActorId,
        action: "host.read",
        resourceType: "host",
        resourceId: null,
        decision: "deny",
        reason: access.reason,
      });
      return c.json(access.body, access.status);
    }
    const query = parseHostHistoryQuery(
      c.req.query("keys"),
      c.req.query("rangeS"),
      c.req.query("fromS"),
      c.req.query("toS"),
    );
    if (!query.ok) return c.json({ error: query.error }, 400);
    if (!("fromS" in query)) return c.json(monitor.history(query.keys, query.rangeS));
    // An empty answer would say that nothing was recorded.
    const span = monitor.historySpan(query.keys, query.fromS, query.toS);
    if (span === null) return c.json({ error: "history_unreadable" }, 503);
    return c.json(span);
  });

  app.get("/api/host/runs", async (c) => {
    const monitor = activeHostMonitor;
    if (!monitor || monitor.mode === "off") {
      return c.json({ error: "The host monitor is off on this server." }, 404);
    }
    const access = await hostMonitorAccess(c);
    if (!access.ok) {
      writeAuditEvent(access.state.db, {
        actorUserId: access.auditActorId,
        action: "host.read",
        resourceType: "host",
        resourceId: null,
        decision: "deny",
        reason: access.reason,
      });
      return c.json(access.body, access.status);
    }
    const rangeS = parseHostRangeS(c.req.query("rangeS"));
    if (rangeS === null) return c.json({ error: "invalid_range" }, 400);
    return c.json(monitor.runs(rangeS));
  });

  // One of these runs by its short reference. One that is not kept is an answer
  // without a run: 404 stays the word for a monitor that is off.
  app.get("/api/host/run", async (c) => {
    const monitor = activeHostMonitor;
    if (!monitor || monitor.mode === "off") {
      return c.json({ error: "The host monitor is off on this server." }, 404);
    }
    const access = await hostMonitorAccess(c);
    if (!access.ok) {
      writeAuditEvent(access.state.db, {
        actorUserId: access.auditActorId,
        action: "host.read",
        resourceType: "host",
        resourceId: null,
        decision: "deny",
        reason: access.reason,
      });
      return c.json(access.body, access.status);
    }
    const ref = parseHostRunRef(c.req.query("ref"));
    if (ref === null) return c.json({ error: "invalid_ref" }, 400);
    const run = monitor.run(ref);
    if (run === null) return c.json({ error: "runs_unreadable" }, 503);
    return c.json(run);
  });

  app.get("/api/host/events", async (c) => {
    const monitor = activeHostMonitor;
    if (!monitor || monitor.mode === "off") {
      return c.json({ error: "The host monitor is off on this server." }, 404);
    }
    const access = await hostMonitorAccess(c);
    if (!access.ok) {
      writeAuditEvent(access.state.db, {
        actorUserId: access.auditActorId,
        action: "host.read",
        resourceType: "host",
        resourceId: null,
        decision: "deny",
        reason: access.reason,
      });
      return c.json(access.body, access.status);
    }
    const rangeS = parseHostRangeS(c.req.query("rangeS"));
    if (rangeS === null) return c.json({ error: "invalid_range" }, 400);
    return c.json(monitor.events(rangeS));
  });

  app.get("/api/host/energy", async (c) => {
    const monitor = activeHostMonitor;
    if (!monitor || monitor.mode === "off") {
      return c.json({ error: "The host monitor is off on this server." }, 404);
    }
    const access = await hostMonitorAccess(c);
    if (!access.ok) {
      writeAuditEvent(access.state.db, {
        actorUserId: access.auditActorId,
        action: "host.read",
        resourceType: "host",
        resourceId: null,
        decision: "deny",
        reason: access.reason,
      });
      return c.json(access.body, access.status);
    }
    const query = parseHostEnergyQuery(
      c.req.query("edges"),
      c.req.query("cards"),
      Math.floor(Date.now() / 1000),
    );
    if (!query.ok) return c.json({ error: query.error }, 400);
    return c.json(monitor.energy(query.edges, query.cards));
  });

  // The services that the host defines (docs/plans/2026-12-25-host-monitor-services-design.md).
  // The two GET routes answer from memory; a preview and an action ask the host's helper once.
  registerHostServicesRoutes(app, {
    services: () => activeHostMonitor?.services() ?? null,
    caller: hostServicesCaller,
    audit: hostServicesAudit,
    now: () => hostServicesClock(),
    logFailure: (what) => logFailure("host-services", what),
  });

  // What the monitor reads, how often it did and what is paused: since its start, or
  // between two times. The counts are the ones it keeps anyway; asking changes none.
  app.get("/api/host/reads", async (c) => {
    const monitor = activeHostMonitor;
    if (!monitor || monitor.mode === "off") {
      return c.json({ error: "The host monitor is off on this server." }, 404);
    }
    const access = await hostMonitorAccess(c);
    if (!access.ok) {
      writeAuditEvent(access.state.db, {
        actorUserId: access.auditActorId,
        action: "host.read",
        resourceType: "host",
        resourceId: null,
        decision: "deny",
        reason: access.reason,
      });
      return c.json(access.body, access.status);
    }
    const query = parseHostReadsQuery(c.req.query("fromS"), c.req.query("toS"));
    if (!query.ok) return c.json({ error: query.error }, 400);
    if (query.span === null) return c.json(monitor.reads());
    // An empty answer would say that nothing was read.
    const counts = monitor.readsWindow(query.span.fromS, query.span.toS);
    if (counts === null) return c.json({ error: "history_unreadable" }, 503);
    return c.json(counts);
  });

  // The quiet switch: on, nothing queries the cards until it is flipped back.
  app.post("/api/host/quiet", async (c) => {
    const monitor = activeHostMonitor;
    if (!monitor || monitor.mode === "off") {
      return c.json({ error: "The host monitor is off on this server." }, 404);
    }
    const body = await c.req.json().catch(() => null);
    const quiet = body && typeof body === "object" ? body.quiet : undefined;
    const access = await hostMonitorAccess(c);
    if (!access.ok) {
      writeAuditEvent(access.state.db, {
        actorUserId: access.auditActorId,
        action: "host.quiet",
        resourceType: "host",
        resourceId: null,
        decision: "deny",
        reason: access.reason,
        data: typeof quiet === "boolean" ? { quiet } : {},
      });
      return c.json(access.body, access.status);
    }
    if (typeof quiet !== "boolean") {
      return c.json({ error: "Send {\"quiet\": true} or {\"quiet\": false}." }, 400);
    }
    const result = await monitor.setQuiet(quiet);
    // Whether the pause file is there, for the audit row; never where it is.
    const file = result.paused.file;
    if (result.refused === "paused_by_host") {
      writeAuditEvent(access.state.db, {
        actorUserId: access.auditActorId,
        action: "host.quiet",
        resourceType: "host",
        resourceId: null,
        decision: "deny",
        reason: result.refused,
        data: { quiet, file },
      });
      return c.json(
        {
          error: quietRefusedText(result.paused),
          reason: result.refused,
          quiet: result.quiet,
          quietState: result.quietState,
          quietSinceMs: result.quietSinceMs,
          paused: result.paused,
        },
        409,
      );
    }
    // The state as it really is now: "stopping" and "failed" are no pause yet.
    writeAuditEvent(access.state.db, {
      actorUserId: access.auditActorId,
      action: "host.quiet",
      resourceType: "host",
      resourceId: null,
      decision: "allow",
      data: {
        requested: result.requested,
        saved: result.saved,
        quiet: result.quiet,
        quietState: result.quietState,
        ...(file === "none" ? {} : { file }),
      },
    });
    if (!result.saved) return c.json({ error: quietNotSavedText(result), ...result }, 500);
    return c.json(result);
  });

  app.get("/api/onboarding/doctor", async (c) => {
    // The checks run child processes one after another (services/
    // slow-answers.ts). This route has no permission check of its own: every
    // caller that passed the sign-in gates gets its answer, shaped by role.
    allowSlowAnswer(c, "GET /api/onboarding/doctor");
    const cfVisitor = c.req.header("cf-visitor") || "";
    const cfVisitorScheme =
      cfVisitor.match(/"scheme"\s*:\s*"([^"]+)"/)?.[1] || "";
    const host = c.req.header("x-forwarded-host") || c.req.header("host") || "";
    const forwardedProto = c.req.header("x-forwarded-proto") || cfVisitorScheme;
    // The admin-policy check names the administrators and counts other
    // people's sessions, so only an enabled owner or admin gets it. The role
    // is asked on its own: the path rule below also answers "all" to people
    // who are not administrators, in tunnel mode and before bootstrap.
    const brokerLine = brokerVersionDoctorCheck(
      isOsIsolationEnabled(process.env),
      brokerHandshakeAtStartup,
    );
    // The panel runs inside the service, so this process's own flag is the
    // service's.
    const noNewPrivilegesLine = noNewPrivilegesDoctorCheck(
      isOsIsolationEnabled(process.env),
      readNoNewPrivs(),
    );
    // Who may see everything in Setup: that rule also decides whether the
    // company sign-in check may read the key and certificate files again
    // (review of the integrated pass, F3).
    const visibility = await actorSetupPathVisibility(c);
    const administrator = await callerIsAdministrator(c);
    // A granted folder reached through a symbolic link with a root helper
    // that is not this release's copy (isolation plan slice I14). It names
    // granted folders, so only an administrator gets it.
    const linkedRootLine =
      administrator && isOsIsolationEnabled(process.env)
        ? linkedRootDoctorCheck(
            true,
            brokerHandshakeAtStartup,
            grantedRootsReachedThroughLink(
              (await getFoundationState()).roots.map((root) => root.path),
            ),
          )
        : null;
    // Granted folders kept as spelled because a link on their way could be
    // changed by another account (slice I14, fix round 2): administrators only.
    const untrustedLinkLines =
      administrator && isOsIsolationEnabled(process.env)
        ? untrustedLinkRootDoctorChecks(true, (await getFoundationState()).roots)
        : [];
    // What systemd has in force on each person's slice (per-person limits,
    // audit M7): read-only systemctl calls; it names uids, so administrators
    // only.
    const personLimitsLine =
      administrator && isOsIsolationEnabled(process.env)
        ? personLimitsDoctorCheck(true, await readPersonLimitFacts())
        : null;
    // Each linked person's Unix permissions against the folders given to
    // them, and granted folders or homes open to every account (audit M11).
    // Only stat and the system's account database, never anything run as the
    // person; it names accounts and folders, so administrators only.
    const unixWallLines =
      administrator && isOsIsolationEnabled(process.env)
        ? await (async () => {
            try {
              const wallState = await getFoundationState();
              return unixWallDoctorChecks(
                true,
                unixWallPeople({
                  users: listFoundationUsers(wallState.db),
                  mappings: listOsMappings(wallState.db),
                  grants: listScopedGrants(wallState.db),
                  roots: wallState.roots,
                  lookup: (username) => {
                    try {
                      return gatherOsAccountFacts(username, []);
                    } catch (err) {
                      if (err instanceof OsAccountUncheckedError) return null;
                      throw err;
                    }
                  },
                }),
              );
            } catch (err) {
              // The doctor's other lines must still come: this comparison is
              // advice, and a failed read of an account or a folder is one
              // warning, not a broken report.
              logFailure("doctor", "the Unix-permission comparison failed", err);
              const message =
                "granted folders could not be compared with Unix permissions this time; the server's journal has the reason";
              return [
                {
                  id: "unix-wall",
                  status: "warning" as const,
                  message,
                  raw: `WARNING: ${message}`,
                  source: "config" as const,
                },
              ];
            }
          })()
        : [];
    const report = await runOnboardingDoctor({
      runtime: getBoundRuntime(),
      tmuxSocketPath: TMUX_BACKEND ? TMUX_SOCKET_PATH : undefined,
      extraChecks: [
        // Administrators only: which server check fails and why (audit
        // item R2; /api/health itself says only ok or failing).
        ...(administrator
          ? [
              adminPolicyDoctorCheck(await getFoundationState()),
              healthDoctorCheck(await healthMonitor.get()),
            ]
          : []),
        ...(brokerLine ? [brokerLine] : []),
        ...(linkedRootLine ? [linkedRootLine] : []),
        ...untrustedLinkLines,
        ...(personLimitsLine ? [personLimitsLine] : []),
        ...unixWallLines,
        ...(noNewPrivilegesLine ? [noNewPrivilegesLine] : []),
      ],
      profile: c.req.query("profile"),
      publicOrigin: c.req.query("publicOrigin"),
      requestContext: {
        viaCloudflare: Boolean(
          c.req.header("cf-ray") ||
          c.req.header("cf-connecting-ip") ||
          c.req.header("cf-visitor"),
        ),
        cfAccessJwtPresent: Boolean(c.req.header("cf-access-jwt-assertion")),
        publicOrigin:
          c.req.query("publicOrigin") ||
          (host && forwardedProto ? `${forwardedProto}://${host}` : ""),
        host,
        forwardedProto,
      },
      companySignIn: { startup: oidcStartupCheck, freshRead: visibility.all },
    });
    // Same rule as env-info: unless the actor may see everything, the report
    // keeps its shape, but the roots it may not see, the state folder and the
    // home folder are replaced by labels wherever they appear (checks,
    // config, snippets, script output). Roots it may see are listed first
    // with themselves as label, so they stay readable.
    const state = await getFoundationState();
    const shown = visibility.all
      ? report
      : redactDoctorPaths(report, [
          ...state.roots
            .filter((root) => canSeeRoot(visibility, root.id))
            .map((root) => ({ path: root.path, label: root.path })),
          ...[
            ...ALLOWED_FILESYSTEM_ROOTS,
            ...state.roots.map((root) => root.path),
            ...report.config.allowedFileRoots,
          ].map((path) => ({ path, label: "[allowed root]" })),
          ...[DECKTERM_STATE_DIR, resolveStateDir()].map((path) => ({
            path,
            label: "[state dir]",
          })),
          { path: process.env.HOME || "", label: "[home]" },
        ]);
    return c.json({
      ...shown,
      foundation: await getFoundationStatus(c, { visibility }),
    });
  });

  // What a settings write from Setup gets besides its audit row (round 6):
  // the tmux fact, asked as start-up asks it, used only by a write that
  // turns the tmux backend on while this server has it off.
  const settingsWriteControl = (decided: (outcome: SettingsWriteOutcome) => void) => ({
    onDecision: decided,
    gatherTmuxFacts: () =>
      gatherTmuxFacts({
        env: sanitizeTerminalEnv(process.env),
        socketPath: TMUX_SOCKET_PATH,
      }),
  });

  app.post("/api/onboarding/apply", async (c) => {
    const body = await readJsonObjectBody(c.req);
    // ALLOWED_FILE_ROOTS is never taken from the request (production
    // findings, round 2): the folders DeckTerm may use are set on the server.
    const applyOptions = {
      profile: body.profile,
      publicOrigin: body.publicOrigin,
      cfAccessTeamName: body.cfAccessTeamName,
      cfAccessAud: body.cfAccessAud,
    };
    // Apply never lowers who checks a person's sign-in: such a request is
    // refused (409, one sentence, a deny audit row) and nothing is written.
    // See signInCheckRank in onboarding-doctor.ts. Reading, checking and
    // writing happen under one lock, and the one audit row is written from
    // the decision made there (gate.decided).
    const gate = await requireOnboardingAdmin(c, "onboarding.apply", {
      profile: body.profile,
      publicOrigin: body.publicOrigin,
    });
    if (!gate.ok) {
      return c.json(gate.body, gate.status as never);
    }
    try {
      return c.json(
        await applyOnboardingProfile(applyOptions, settingsWriteControl(gate.decided)),
      );
    } catch (err) {
      if (err instanceof OnboardingApplyRefusedError) {
        return c.json({ error: err.message, reason: err.reason }, err.status);
      }
      throw err;
    }
  });

  app.post("/api/onboarding/remediate", async (c) => {
    const body = await readJsonObjectBody(c.req);
    const remediationId = String(body.remediationId || "").trim();
    if (!remediationId) {
      return c.json({ error: "remediationId is required" }, 400);
    }
    const remediateOptions = {
      profile: body.profile,
      publicOrigin: body.publicOrigin,
      cfAccessTeamName: body.cfAccessTeamName,
      cfAccessAud: body.cfAccessAud,
    };
    // Ruling 5: a fix obeys the same two checks as Apply (never lower who
    // checks sign-ins, never write settings start-up would refuse), through
    // the same function (settingsWriteRefusal in onboarding-doctor.ts), under
    // the same lock, with its one audit row written from the decision.
    const gate = await requireOnboardingAdmin(c, "onboarding.remediate", {
      remediationId,
      profile: body.profile,
      publicOrigin: body.publicOrigin,
    });
    if (!gate.ok) {
      return c.json(gate.body, gate.status as never);
    }
    try {
      return c.json(
        await applyOnboardingRemediation(
          remediationId,
          remediateOptions,
          settingsWriteControl(gate.decided),
        ),
      );
    } catch (err) {
      if (err instanceof OnboardingApplyRefusedError) {
        return c.json({ error: err.message, reason: err.reason }, err.status);
      }
      throw err;
    }
  });

  function taskErrorResponse(c: any, err: unknown) {
    const environmentError = terminalEnvironmentErrorResponse(err);
    if (environmentError) {
      logTerminalEnvironmentRefusal(err);
      return c.json(environmentError.body, environmentError.status);
    }
    const tmuxServerError = tmuxServerUnavailableResponse(err);
    if (tmuxServerError) {
      console.error(`[tmux] refused a new terminal for a task: ${String(err)}`);
      return c.json(tmuxServerError.body, tmuxServerError.status);
    }
    if (err instanceof TaskRunnerError) {
      return c.json({ error: err.message }, err.status as never);
    }
    return c.json({ error: "Task runner failed", message: String(err) }, 500);
  }

  app.get("/api/tasks", async (c) => {
    const { ownerId } = getCurrentUser(c);
    return c.json(await taskRunner.listTasks(ownerId));
  });

  // S3 (Traycer patterns): enabled harnesses + availability for the task
  // form. Same auth shape as GET /api/tasks; summaries are probe results
  // (60s cached), disabled harnesses never appear.
  app.get("/api/harnesses", async (c) => {
    getCurrentUser(c);
    return c.json({ harnesses: await listHarnessSummaries() });
  });

  app.post("/api/tasks", async (c) => {
    const { ownerId } = getCurrentUser(c);
    const body = await readJsonObjectBody(c.req);

    // B4-S6: task workspaces/worktrees live under the service-owned state dir —
    // permanently unsupported under isolation (deny BEFORE createTask touches it).
    const createDeny = await denyIfOsIsolationUnsupported(c, "tasks");
    if (createDeny) return c.json(createDeny.body, createDeny.status);

    // C2: route the task's project root through the same actor/root/grant
    // resolution as terminal/file/git so it is gated and audited consistently
    // (taskRunner only does a path-allowlist check, without bootstrap/grant).
    const requestedRoot = String(body.projectRoot || "").trim();
    if (requestedRoot) {
      const resolvedRoot = await resolveAllowedPath(requestedRoot);
      if (!resolvedRoot) {
        const state = await getFoundationState();
        writeAuditEvent(state.db, {
          actorUserId: auditPersonId(state, getCurrentActor(c)),
          action: "task.create",
          resourceType: "root",
          decision: "deny",
          reason: "forbidden_root",
          data: { projectRoot: requestedRoot },
        });
        return c.json(
          {
            error: "Forbidden project root",
            reason: "forbidden_root",
            ...forbiddenRootDetail({
              path: requestedRoot,
              subject: "project",
              mayBeMissing: await rejectedPathMayBeMissingForRoots(requestedRoot),
            }),
          },
          403,
        );
      }
      const access = await requireFileAccess(c, resolvedRoot);
      if (!access.ok) {
        return c.json(access.body, { status: access.status as any });
      }
      // A worktree makes git run in the project root as the service account
      // (rev-parse, worktree add and its post-checkout hook): the same gate
      // as opening a terminal there, before git runs.
      if (body.useWorktree) {
        const exact = await authorizeExactTaskFolder(
          c,
          resolvedRoot,
          { taskId: null, action: "task.create" },
          false,
        );
        if (!exact.ok) return exact.response;
      }
    }

    try {
      const task = await taskRunner.createTask(body, { ownerId });
      return c.json(task);
    } catch (err) {
      return taskErrorResponse(c, err);
    }
  });

  app.get("/api/tasks/:id", async (c) => {
    const { ownerId } = getCurrentUser(c);
    try {
      return c.json(await taskRunner.getTask(c.req.param("id"), { ownerId }));
    } catch (err) {
      return taskErrorResponse(c, err);
    }
  });

  app.patch("/api/tasks/:id", async (c) => {
    const { ownerId } = getCurrentUser(c);
    const body = await readJsonObjectBody(c.req);
    try {
      return c.json(
        await taskRunner.updateTask(c.req.param("id"), { ownerId }, body),
      );
    } catch (err) {
      return taskErrorResponse(c, err);
    }
  });

  // S7 (Traycer patterns): task messages. GET folds the append-only event
  // log; POST creates a user-originated message (from is ALWAYS "user" —
  // judge feedback is an internal server event, never HTTP) and attempts
  // pointer-only delivery into the task's recorded agent terminal. D1:
  // message bodies NEVER enter the PTY — only the fixed, server-built,
  // shell-inert pointer line naming the inbox file.
  app.get("/api/tasks/:id/messages", async (c) => {
    const { ownerId } = getCurrentUser(c);
    // Design invariant 1: task-MESSAGE routes carry the isolation deny on
    // both verbs (unlike the older read-only task routes) — this is a new
    // surface and inherits B4's task denial wholesale.
    const deny = await denyIfOsIsolationUnsupported(c, "tasks");
    if (deny) return c.json(deny.body, deny.status);
    try {
      const task = await taskRunner.getTask(c.req.param("id"), { ownerId });
      return c.json({
        messages: readTaskMessages(taskMessagesPath(task.taskDir)),
      });
    } catch (err) {
      return taskErrorResponse(c, err);
    }
  });

  // Gap between the pointer text and its submitting "\r": long enough that
  // TUI paste-detection heuristics see two separate inputs (a paste, then an
  // Enter keypress), short enough to be imperceptible. 300ms verified live
  // against the Claude Code TUI paste window.
  const POINTER_SUBMIT_DELAY_MS = 300;

  app.post("/api/tasks/:id/messages", async (c) => {
    const { ownerId } = getCurrentUser(c);
    const deny = await denyIfOsIsolationUnsupported(c, "tasks");
    if (deny) return c.json(deny.body, deny.status);
    const body = await readJsonObjectBody(c.req);
    try {
      // Ownership gate first: foreign/missing tasks 404 like every task route.
      const task = await taskRunner.getTask(c.req.param("id"), { ownerId });
      const mismatch = await denyTaskIdentityMismatch(c, {
        canonicalOwnerId: await canonicalTaskActorId(c),
        ownerId,
        taskId: task.id,
        action: "task.message",
      });
      if (mismatch) return mismatch;
      const to = body?.to === "worker" || body?.to === "judge" ? body.to : null;
      const sanitized =
        typeof body?.body === "string" ? sanitizeMessageBody(body.body) : "";
      if (!to || !sanitized.trim()) {
        return c.json(
          { error: "Message requires to: worker|judge and a non-empty body" },
          400,
        );
      }

      // Create + deliver under the per-task mutex so the recorded terminal
      // ids can't shift mid-sequence (serializes with start/exit/verdict).
      const result = await taskRunner.withTaskLock(task.id, async () => {
        const fresh = await taskRunner.getTask(task.id, { ownerId });
        // Target provenance: terminal ids come from the task record ONLY.
        const targetTerminalId =
          to === "worker" ? fresh.terminalId : fresh.judgeTerminalId;
        const expectedAgent =
          to === "worker" ? fresh.workerProvider : fresh.judgeProvider;
        const roleActive =
          to === "worker"
            ? fresh.status === "worker-running"
            : fresh.status === "judge-running";
        const target = targetTerminalId
          ? terminals.get(targetTerminalId)
          : undefined;
        // Typing into the agent terminal needs what typing needs everywhere
        // else (terminal.write, disabled wins, audit row). Checked before the
        // message is recorded, so a refusal leaves nothing behind.
        if (roleActive && target && target.ownerId === ownerId) {
          const writeAccess = await requireTerminalSessionAccess({
            actor: getCurrentActor(c),
            term: target,
            capability: "terminal.write",
          });
          if (!writeAccess.ok) {
            return { denied: { ...writeAccess, terminalId: target.id } };
          }
        }
        const msgId = crypto.randomUUID();
        const at = new Date().toISOString();
        const inboxDir = taskInboxDir(fresh.taskDir);
        const inboxPath = join(inboxDir, `${msgId}.md`);
        await mkdir(inboxDir, { recursive: true });
        writeTaskFileAtomic(
          inboxPath,
          renderInboxFile({ id: msgId, from: "user", body: sanitized, at }),
        );
        // The created event must be durable BEFORE anything touches a PTY —
        // a delivered pointer naming a message the log never recorded would
        // be an unauditable injection (Codex integrated pass, HIGH).
        const createdRecorded = appendTaskMessageEvent(
          taskMessagesPath(fresh.taskDir),
          {
            type: "message-created",
            id: msgId,
            at,
            from: "user",
            to,
            body: sanitized,
          },
        );
        if (!createdRecorded) {
          return {
            msgId,
            to,
            delivered: false,
            reason: "event_log_failed",
            recorded: false,
            targetTerminalId: null as string | null,
            bodyBytes: Buffer.byteLength(sanitized, "utf8"),
            taskDir: fresh.taskDir,
          };
        }

        let delivered = false;
        let reason: string | null = null;
        if (!roleActive) {
          // A recorded terminal id can outlive its phase (an old judge
          // terminal still hosting an agent while the worker runs) — the
          // task's status decides which role is live, not the terminal
          // (Codex integrated pass, HIGH).
          reason = "role_not_active";
        } else if (!targetTerminalId) {
          reason = "no_target_terminal";
        } else if (!target) {
          reason = "terminal_not_live";
        } else if (target.ownerId !== ownerId) {
          reason = "owner_mismatch";
        } else if (
          !expectedAgent ||
          !target.agentName ||
          target.agentName !== expectedAgent
        ) {
          // Live telemetry must show the expected agent running RIGHT NOW —
          // otherwise the pointer would land on a shell prompt (it is inert
          // there, but delivery must still be reported as failed).
          reason = "agent_not_running";
        } else {
          try {
            target.terminal.write(buildPointerLine("user", inboxPath));
            delivered = true;
            // Submit with a SEPARATE deferred CR: agent TUIs (Claude Code)
            // treat a text+newline single chunk as a paste (the newline
            // inserts instead of submitting), so an inline terminator left
            // the pointer as an unsubmitted composer draft. A lone "\r"
            // after a beat reads as a real Enter on TUIs and shells alike.
            // Best-effort: the PTY may close in the gap — the pointer is
            // already recorded and inert wherever it lands.
            setTimeout(() => {
              try {
                target.terminal.write("\r");
              } catch {
                // PTY closed before the submit keystroke — ignore.
              }
            }, POINTER_SUBMIT_DELAY_MS);
          } catch (err) {
            // PTY closed between the lookup and the write: a failed delivery,
            // not a route error (the message itself is already recorded).
            logFailure("tasks", "message PTY write failed", err);
            reason = "terminal_write_failed";
          }
        }
        const outcome: TaskMessageEvent = delivered
          ? {
              type: "message-delivered",
              id: msgId,
              at: new Date().toISOString(),
              terminalId: targetTerminalId as string,
            }
          : {
              type: "message-delivery-failed",
              id: msgId,
              at: new Date().toISOString(),
              reason: reason || "undeliverable",
            };
        if (!appendTaskMessageEvent(taskMessagesPath(fresh.taskDir), outcome)) {
          // The message stays "pending" in the fold; the audit row below
          // still records the true outcome.
          logFailure("tasks", `message outcome append failed for ${msgId}`);
        }
        return {
          msgId,
          to,
          delivered,
          reason,
          recorded: true,
          targetTerminalId,
          bodyBytes: Buffer.byteLength(sanitized, "utf8"),
          taskDir: fresh.taskDir,
        };
      });

      if (result.denied) {
        // The write gate already wrote its deny audit row.
        return c.json(
          foundationGateJson({
            message: result.denied.message,
            reason: result.denied.reason,
            capability: "terminal.write",
            resourceType: "terminal",
            resourceId: result.denied.terminalId,
          }),
          result.denied.status,
        );
      }

      // Audit every outcome (invariant 3): never the body, only its size.
      const state = await getFoundationState();
      writeAuditEvent(state.db, {
        actorUserId: ownerId,
        action: "task.message",
        resourceType: "task",
        resourceId: task.id,
        decision: result.delivered ? "allow" : "deny",
        reason: result.reason,
        data: {
          taskId: task.id,
          from: "user",
          to: result.to,
          targetTerminalId: result.targetTerminalId,
          delivery: result.delivered ? "delivered" : "failed",
          bodyBytes: result.bodyBytes,
        },
      });

      if (result.recorded === false) {
        // The event log rejected the append (symlinked/replaced file): the
        // message was NOT recorded and nothing was delivered.
        return c.json({ error: "Failed to record task message" }, 500);
      }

      const message =
        readTaskMessages(taskMessagesPath(result.taskDir)).find(
          (entry) => entry.id === result.msgId,
        ) || null;
      return c.json({
        message,
        delivery: result.delivered ? "delivered" : "failed",
        reason: result.reason,
      });
    } catch (err) {
      return taskErrorResponse(c, err);
    }
  });

  // Task records are keyed by the raw actor id, terminals by the canonical
  // users.id (identical for the bootstrap owner and under the legacy bypass).
  // Until tasks are re-keyed, an actor whose two ids differ is refused before
  // any side effect, instead of getting a task its terminals cannot follow.
  async function canonicalTaskActorId(c: any): Promise<string | null> {
    const actor = getCurrentActor(c);
    if (isFoundationLegacyBypassEnabled()) return actor.id;
    try {
      return resolveCanonicalOwnerId(await getFoundationState(), actor).ownerId;
    } catch (err) {
      if (err instanceof IdentityConflictError) return null;
      throw err;
    }
  }

  async function denyTaskIdentityMismatch(
    c: any,
    {
      canonicalOwnerId,
      ownerId,
      taskId,
      action,
    }: {
      canonicalOwnerId: string | null;
      ownerId: string;
      taskId: string;
      action: string;
    },
  ): Promise<Response | null> {
    if (canonicalOwnerId === ownerId) return null;
    const state = await getFoundationState();
    writeAuditEvent(state.db, {
      actorUserId: canonicalOwnerId ?? ownerId,
      action,
      resourceType: "task",
      resourceId: taskId,
      decision: "deny",
      reason: "tasks_identity_mismatch",
      data: { taskOwnerId: ownerId },
    });
    return c.json(
      {
        error:
          "Tasks are available only to the account that set up this server for now.",
        reason: "tasks_identity_mismatch",
      },
      409,
    );
  }

  // A task's folder is not where it must be (gone, a fallback the create
  // path picked, or a record pointing elsewhere): audited 409, nothing runs.
  function refuseTaskFolder(
    c: any,
    authorized: Extract<TerminalCreateAuthorization, { ok: true }>,
    audit: { taskId: string | null; action: string; data: Record<string, unknown> },
  ): Response {
    writeAuditEvent(authorized.state.db, {
      actorUserId: authorized.ownerId,
      action: audit.action,
      resourceType: "task",
      resourceId: audit.taskId,
      decision: "deny",
      reason: "task_folder_unavailable",
      data: audit.data,
    });
    return c.json(
      {
        error:
          "The task's folder is missing or outside its project root and worktree",
        reason: "task_folder_unavailable",
      },
      409,
    );
  }

  // The gate half of the create path on exactly the folder asked for. For a
  // terminal the create path may fall back to another allowed folder when the
  // asked one is gone; for a task that fallback must never decide, so the
  // resolved folder has to be the asked folder's real path.
  async function authorizeExactTaskFolder(
    c: any,
    folder: string,
    audit: { taskId: string | null; action: string },
    checkCreationLimits: boolean,
  ): Promise<
    | { ok: true; authorized: Extract<TerminalCreateAuthorization, { ok: true }> }
    | { ok: false; response: Response }
  > {
    const authorized = await authorizeTerminalCreate(
      c,
      { cwd: folder },
      { capability: "terminal.create" },
      checkCreationLimits,
    );
    if (!authorized.ok) return authorized;
    const real = await realpath(folder).catch(() => null);
    if (authorized.resolvedCwd !== real) {
      return {
        ok: false,
        response: refuseTaskFolder(c, authorized, {
          ...audit,
          data: { folder, resolvedCwd: authorized.resolvedCwd },
        }),
      };
    }
    return { ok: true, authorized };
  }

  // The server's own worktree of this task: its real path, when the record
  // says the task uses a worktree and its working directory is exactly the
  // folder the task runner assigned to this task and owner (real paths
  // compared, and no segment of the assigned folder a link). Any other
  // folder, including another task's or another owner's worktree, is null.
  async function ownTaskWorktree(
    task: {
      id: string;
      slug: string;
      useWorktree: boolean;
      workingDirectory: string;
    },
    ownerId: string,
  ): Promise<string | null> {
    if (!task.useWorktree) return null;
    return taskRunner.verifiedWorktreeDir(task, ownerId);
  }

  // Gate for start, judge and run-checks: authorize exactly on the folder the
  // person chose (the project root of a worktree task, else the working
  // directory), then make sure the agent or the checks will run in the
  // task's working directory: that same folder, or the task's own worktree.
  // runIn is the verified real folder the work must happen in.
  type TaskRunAuthorization =
    | {
        ok: true;
        authorized: Extract<TerminalCreateAuthorization, { ok: true }>;
        spawnIn?: string;
        runIn: string;
      }
    | { ok: false; response: Response };
  async function authorizeTaskRun(
    c: any,
    task: {
      id: string;
      slug: string;
      useWorktree: boolean;
      projectRoot: string;
      workingDirectory: string;
    },
    ownerId: string,
    action: string,
    checkCreationLimits: boolean,
  ): Promise<TaskRunAuthorization> {
    const requested = task.useWorktree ? task.projectRoot : task.workingDirectory;
    const exact = await authorizeExactTaskFolder(
      c,
      requested,
      { taskId: task.id, action },
      checkCreationLimits,
    );
    if (!exact.ok) return exact;
    const { authorized } = exact;
    const mismatch = await denyTaskIdentityMismatch(c, {
      canonicalOwnerId: authorized.ownerId,
      ownerId,
      taskId: task.id,
      action,
    });
    if (mismatch) return { ok: false, response: mismatch };
    if (task.workingDirectory === requested) {
      return { ok: true, authorized, runIn: authorized.resolvedCwd };
    }
    const worktree = await ownTaskWorktree(task, ownerId);
    if (!worktree) {
      return {
        ok: false,
        response: refuseTaskFolder(c, authorized, {
          taskId: task.id,
          action,
          data: { workingDirectory: task.workingDirectory },
        }),
      };
    }
    return { ok: true, authorized, spawnIn: worktree, runIn: worktree };
  }

  // True when the client's Prefer header (RFC 7240) asks for an answer before
  // the work is done: "respond-async" among its comma-separated preferences.
  function prefersRespondAsync(header: string | undefined): boolean {
    if (!header) return false;
    return header.split(",").some((part) => {
      const token = part.split(";")[0]?.trim().toLowerCase();
      return token === "respond-async";
    });
  }

  // The run-checks gate repeated before each check command, decided without
  // audit rows: the same person still passes the preflight, terminal.create
  // and root.use on the root of exactly this folder, as the task's owner.
  // Tasks are refused under OS isolation, so the legacy resolver applies.
  async function taskChecksStillAllowed(
    c: any,
    folder: string,
    ownerId: string,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    const actor = getCurrentActor(c);
    const state = await getFoundationState();
    const pre = preflightTerminalActor(state, actor);
    if (!pre.ok) return { ok: false, reason: pre.reason };
    const resolvedCwd = await resolveTerminalStartDir(folder);
    const real = await realpath(folder).catch(() => null);
    if (!resolvedCwd || resolvedCwd !== real) {
      return { ok: false, reason: "task_folder_unavailable" };
    }
    const rootId = resolveFoundationRootIdForPath(state, resolvedCwd);
    if (!rootId) return { ok: false, reason: "no_matching_root" };
    for (const capability of ["terminal.create", "root.use"] as const) {
      const decision = await requireFoundationCapability({
        actor,
        capability,
        resourceType: "root",
        resourceId: rootId,
        audit: false,
      });
      if (!decision.ok) return { ok: false, reason: decision.reason };
      if (decision.ownerId !== ownerId) {
        return { ok: false, reason: "tasks_identity_mismatch" };
      }
    }
    return { ok: true };
  }

  // Carries the create path's own denial out of a task launch callback: the
  // throw makes launchPhase record no start (the status stays as it was), and
  // the route answers exactly as POST /api/terminals would have.
  class TerminalCreateDenied extends Error {
    response: Response;
    constructor(response: Response) {
      super("Terminal create denied");
      this.response = response;
    }
  }

  app.post("/api/tasks/:id/start", async (c) => {
    const { ownerId } = getCurrentUser(c);
    // Task workspaces spawn agent PTYs as the service account — a B4 surface,
    // denied under isolation until B4 brokers them (§4.3, inv 17).
    const taskDeny = await denyIfOsIsolationUnsupported(c, "tasks");
    if (taskDeny) return c.json(taskDeny.body, taskDeny.status);
    try {
      const task = await taskRunner.getTask(c.req.param("id"), { ownerId });
      // The agent runs in a shell as the service account, so it goes through
      // the create path: the gate half here, the spawn half (rate limit,
      // audit, session record) inside the launch callback.
      const run = await authorizeTaskRun(c, task, ownerId, "task.start", true);
      if (!run.ok) return run.response;
      const {
        task: updated,
        launched: { terminal },
      } = await taskRunner.launchWorker(
        task.id,
        { ownerId },
        async (current) => {
          // Authorize again on the current record, under the task lock and
          // right before the spawn, so a grant revoked or a record changed
          // since the check above is honoured. This writes a second set of
          // allow audit rows per start (accepted, audit 2026-12-11 round 3).
          const fresh = await authorizeTaskRun(
            c,
            current,
            ownerId,
            "task.start",
            true,
          );
          if (!fresh.ok) throw new TerminalCreateDenied(fresh.response);
          const created = await spawnAuthorizedTerminal(
            c,
            fresh.authorized,
            { cols: 120, rows: 30 },
            undefined,
            fresh.spawnIn,
            { taskId: current.id, action: "task.start" },
          );
          if (!created.ok) throw new TerminalCreateDenied(created.response);
          const terminal = created.terminal;
          terminal.terminal.write(`${buildWorkerCommand(current)}\n`);
          return { terminalId: terminal.id, terminal };
        },
      );
      return c.json({ task: updated, terminal: serializeTerminal(terminal) });
    } catch (err) {
      if (err instanceof TerminalCreateDenied) return err.response;
      return taskErrorResponse(c, err);
    }
  });

  app.post("/api/tasks/:id/run-checks", async (c) => {
    const { ownerId } = getCurrentUser(c);
    const checkDeny = await denyIfOsIsolationUnsupported(c, "tasks");
    if (checkDeny) return c.json(checkDeny.body, checkDeny.status);
    try {
      const task = await taskRunner.getTask(c.req.param("id"), { ownerId });
      // Each check runs as `bash -lc` in the task's folder as the service
      // account: the same gate as opening a terminal there, before any
      // command runs. No terminal is spawned, so the terminal cap is skipped.
      const run = await authorizeTaskRun(
        c,
        task,
        ownerId,
        "task.run-checks",
        false,
      );
      if (!run.ok) return run.response;
      writeAuditEvent(run.authorized.state.db, {
        actorUserId: run.authorized.ownerId,
        action: "task.run-checks",
        resourceType: "task",
        resourceId: task.id,
        decision: "allow",
        data: { cwd: run.runIn },
      });
      // The runner refuses if the record no longer points at this folder,
      // and before each command asks again, quietly, whether this person
      // still may run commands there. The first refusal ends the run and
      // writes the one deny row below.
      const requested = task.useWorktree ? task.projectRoot : task.workingDirectory;
      const withdrawn: { reason?: string } = {};
      // A check run can take minutes (each check up to 120 s). A client that
      // sends "Prefer: respond-async" (the page does) gets 202 with the
      // claimed task as soon as the run is claimed, and reads the result from
      // the task list later. Without it the answer is unchanged: 200 with the
      // task after the last check (audit 2026-12-11, R13).
      const respondAsync = prefersRespondAsync(c.req.header("prefer"));
      if (!respondAsync) {
        // Without the header this request is silent until the last check
        // has run: each check up to TASK_CHECK_TIMEOUT_MS, one after another.
        // Bun would cut it after about 10 s (it has no body); past Bun's
        // maximum of 255 s (three checks or more) it gets no idle limit and
        // ends with the run, and the finally below puts Bun's 10 s back
        // before the answer (services/slow-answers.ts).
        allowAnswerWithin(
          c,
          task.checks.length * (TASK_CHECK_TIMEOUT_MS / 1000) +
            SLOW_ANSWER_MARGIN_SECONDS,
        );
      }
      let claimedTask: Promise<TaskRecord> | null = null;
      let onClaimed: ((claimed: TaskRecord) => void) | undefined;
      if (respondAsync) {
        claimedTask = new Promise<TaskRecord>((resolve) => {
          onClaimed = resolve;
        });
      }
      const finished = (async () => {
        const checked = await taskRunner.runChecks(
          task.id,
          { ownerId },
          run.runIn,
          async () => {
            const decision = await taskChecksStillAllowed(c, requested, ownerId);
            if (!decision.ok) withdrawn.reason = decision.reason;
            return decision.ok;
          },
          onClaimed,
        );
        if (withdrawn.reason) {
          writeAuditEvent(run.authorized.state.db, {
            actorUserId: run.authorized.ownerId,
            action: "task.run-checks",
            resourceType: "task",
            resourceId: task.id,
            decision: "deny",
            reason: withdrawn.reason,
            data: { cwd: run.runIn, during: "checks" },
          });
        }
        return checked;
      })();
      if (!claimedTask) return c.json(await finished);
      // Whichever comes first: the claim (answer 202 now), or a refusal before
      // the claim (answered below as before). A failure after the claim has no
      // request left to answer, so it is logged.
      const first = await Promise.race([
        claimedTask.then((claimed) => ({ claimed })),
        finished.then(() => ({ claimed: null })),
      ]);
      finished.catch((err) => {
        console.error(`[tasks] check run of ${task.id} failed after it was accepted:`, err);
      });
      if (!first.claimed) return c.json(await finished);
      return c.json(first.claimed, 202, { "Preference-Applied": "respond-async" });
    } catch (err) {
      return taskErrorResponse(c, err);
    } finally {
      restoreBunIdleLimit(c);
    }
  });

  app.post("/api/tasks/:id/judge", async (c) => {
    const { ownerId } = getCurrentUser(c);
    const judgeDeny = await denyIfOsIsolationUnsupported(c, "tasks");
    if (judgeDeny) return c.json(judgeDeny.body, judgeDeny.status);
    try {
      const task = await taskRunner.getTask(c.req.param("id"), { ownerId });
      // Authorize before anything runs: building the prompt runs git in the
      // task's folder, so a denied caller must not get that far.
      const run = await authorizeTaskRun(c, task, ownerId, "task.judge", true);
      if (!run.ok) return run.response;
      const prompt = await taskRunner.buildJudgePrompt(
        task.id,
        { ownerId },
        run.runIn,
      );
      const {
        task: updated,
        launched: { terminal },
      } = await taskRunner.launchJudge(
        task.id,
        { ownerId },
        async (current) => {
          // As for the worker: authorize again on the current record under
          // the lock (a second set of allow audit rows, accepted). Then the
          // prompt file, then the spawn, then the command that reads the
          // file: a failed spawn leaves nothing running (a prompt file left
          // behind is harmless).
          const fresh = await authorizeTaskRun(
            c,
            current,
            ownerId,
            "task.judge",
            true,
          );
          if (!fresh.ok) throw new TerminalCreateDenied(fresh.response);
          await writeFile(current.controlFiles.judgePromptFile, prompt);
          const created = await spawnAuthorizedTerminal(
            c,
            fresh.authorized,
            { cols: 120, rows: 30 },
            undefined,
            fresh.spawnIn,
            { taskId: current.id, action: "task.judge" },
          );
          if (!created.ok) throw new TerminalCreateDenied(created.response);
          const terminal = created.terminal;
          terminal.terminal.write(`${buildJudgeCommand(current)}\n`);
          return { terminalId: terminal.id, terminal };
        },
      );
      return c.json({
        task: updated,
        terminal: serializeTerminal(terminal),
        prompt,
      });
    } catch (err) {
      if (err instanceof TerminalCreateDenied) return err.response;
      return taskErrorResponse(c, err);
    }
  });

  app.post("/api/tasks/:id/pause", async (c) => {
    const { ownerId } = getCurrentUser(c);
    const deny = await denyIfOsIsolationUnsupported(c, "tasks");
    if (deny) return c.json(deny.body, deny.status);
    try {
      return c.json(
        await taskRunner.updateTask(
          c.req.param("id"),
          { ownerId },
          { status: "paused" },
        ),
      );
    } catch (err) {
      return taskErrorResponse(c, err);
    }
  });

  app.post("/api/tasks/:id/reset", async (c) => {
    const { ownerId } = getCurrentUser(c);
    const deny = await denyIfOsIsolationUnsupported(c, "tasks");
    if (deny) return c.json(deny.body, deny.status);
    try {
      return c.json(
        await taskRunner.updateTask(
          c.req.param("id"),
          { ownerId },
          { status: "ready" },
        ),
      );
    } catch (err) {
      return taskErrorResponse(c, err);
    }
  });

  app.delete("/api/tasks/:id", async (c) => {
    const { ownerId } = getCurrentUser(c);
    // Deletes remove the service-owned workspace/worktree — deny under isolation
    // before touching it (Codex integrated #9).
    const deny = await denyIfOsIsolationUnsupported(c, "tasks");
    if (deny) return c.json(deny.body, deny.status);
    try {
      const task = await taskRunner.getTask(c.req.param("id"), { ownerId });
      // Removing a worktree runs git in the project root as the service
      // account: the same gate as opening a terminal there, before git runs.
      if (task.useWorktree && task.workingDirectory !== task.projectRoot) {
        const exact = await authorizeExactTaskFolder(
          c,
          task.projectRoot,
          { taskId: task.id, action: "task.delete" },
          false,
        );
        if (!exact.ok) return exact.response;
      }
      return c.json(await taskRunner.deleteTask(task.id, { ownerId }));
    } catch (err) {
      return taskErrorResponse(c, err);
    }
  });

  // The one terminal create path (root checks, capability grants, rate
  // limits, isolation, audit). POST /api/terminals and the S3 resume route
  // both go through it, so a resumed agent gets nothing a plain create
  // would not.
  type TerminalCreateOutcome =
    | { ok: true; terminal: Terminal; ownerId: string; state: FoundationState }
    | { ok: false; response: Response };
  // The gate half of the create path, everything before the spawn. Task check
  // runs call it on its own: they run commands in a folder, so they must be
  // authorized exactly like a terminal opened there.
  type TerminalCreateAuthorization =
    | {
        ok: true;
        actor: DeckTermActor;
        ownerEmail: string;
        ownerId: string;
        state: FoundationState;
        resolvedCwd: string;
        cwdRootId: string;
      }
    | { ok: false; response: Response };
  async function authorizeTerminalCreate(
    c: any,
    // Same shape the route always read: { cwd?, cols?, rows? }.
    body: Record<string, any>,
    routeCapability: { capability: ScopedGrantCapability },
    // false only for a caller that spawns no terminal (task checks): the
    // terminal cap and creation rate limit say nothing about it.
    checkCreationLimits = true,
  ): Promise<TerminalCreateAuthorization> {
    const fail = (response: Response): TerminalCreateAuthorization => ({
      ok: false,
      response,
    });
    const actor = getCurrentActor(c);
    const ownerEmail = actor.email;
    // No explicit cwd: start in the service home when it is an allowed root,
    // else in the first allowed root. Defaulting blindly to $HOME rejected a
    // fresh install's very first terminal ("Forbidden terminal root") whenever
    // ALLOWED_FILE_ROOTS was set to a project directory instead.
    const requestedCwd =
      body.cwd ||
      pickDefaultTerminalCwd({
        home: process.env.HOME || "",
        allowedRoots: await getAllowedRealRoots(),
      });
    // Resolve the start dir first (side-effect-free) so BOTH capability checks
    // key on the resolved root's id, mirroring requireFileAccess. Before S1
    // (Alice/Bob e2e), terminal.create was checked on (terminal, "*") and
    // root.use on the raw cwd path — neither is grantable to a member (wildcard
    // grants are forbidden; the S6 auto-grant / scoped grants are keyed by
    // rootId), so members could never create even in their own home. Owner/
    // admin still pass via the check-time role bundle regardless of resource,
    // and legacy bypass short-circuits inside requireFoundationCapability, so
    // their outcomes are unchanged.
    //
    // Isolation (brokered) vs legacy split: under isolation the cwd is resolved
    // LEXICALLY against the actor's registered roots (the service account can't
    // realpath-traverse a mapped user's 0700 home; the broker's post-drop chdir
    // enforces the real traversal). Legacy keeps the realpath resolver, which
    // falls back to an allowed root when the requested cwd is within roots but
    // deleted; only a genuinely out-of-roots path returns null (→ 403).
    const state = await getFoundationState();

    // Early actor-validity gate (Codex integrated #1/#2): enforce identity-
    // conflict / disabled-wins / isolation source-trust BEFORE resolving the
    // cwd, so those resource-independent denials keep their precedence and audit
    // attribution rather than being masked by a forbidden_root/no_matching_root
    // path deny. Legacy bypass short-circuits to the raw actor id (byte-
    // identical). The capability checks below still enforce the grant/bootstrap.
    const pre = preflightTerminalActor(state, actor);
    if (!pre.ok) {
      writeAuditEvent(state.db, {
        actorUserId: pre.auditOwnerId,
        action: "terminal.create",
        resourceType: "terminal",
        resourceId: "*",
        decision: "deny",
        reason: pre.reason,
        data: { cwd: body.cwd ?? null },
      });
      return fail(c.json(
        foundationGateJson({
          message: pre.message,
          reason: pre.reason,
          capability: "terminal.create",
          resourceType: "terminal",
          resourceId: "*",
        }),
        403,
      ));
    }
    const actorOwnerId = pre.ownerId;

    const resolvedCwd = isOsIsolationEnabled(process.env)
      ? await resolveBrokeredStartDir(c, body.cwd ? String(body.cwd) : null)
      : await resolveTerminalStartDir(requestedCwd);
    if (!resolvedCwd) {
      writeAuditEvent(state.db, {
        actorUserId: actorOwnerId,
        action: "terminal.create",
        resourceType: "root",
        decision: "deny",
        reason: "forbidden_root",
        data: { cwd: requestedCwd },
      });
      return fail(c.json(
        {
          error: "Forbidden terminal root",
          reason: "forbidden_root",
          ...forbiddenRootDetail({
            path: isOsIsolationEnabled(process.env)
              ? (body.cwd ?? null)
              : requestedCwd,
            subject: "terminal",
            scope: isOsIsolationEnabled(process.env) ? "granted" : "allowed",
          }),
        },
        403,
      ));
    }

    // Lexical (no realpath) root match, same helper requireFileAccess uses.
    // resolveTerminalStartDir already kept the path within roots, so a null
    // here is a defensive guard (root row removed mid-request) → deny like the
    // fs surfaces do.
    const cwdRootId = resolveFoundationRootIdForPath(state, resolvedCwd);
    if (!cwdRootId) {
      writeAuditEvent(state.db, {
        actorUserId: actorOwnerId,
        action: "terminal.create",
        resourceType: "root",
        decision: "deny",
        reason: "no_matching_root",
        data: { cwd: resolvedCwd },
      });
      return fail(c.json(
        {
          error: "Forbidden path (no matching registered root)",
          reason: "no_matching_root",
          ...forbiddenRootDetail({ path: resolvedCwd, subject: "terminal" }),
        },
        403,
      ));
    }

    // terminal.create keyed on the resolved root (was terminal/"*"). Owner/admin
    // pass via the role bundle; a member needs a scoped (terminal.create, root,
    // <rootId>) grant. This call also enforces disabled-wins / bootstrap /
    // identity / tunnel gating (unchanged) and yields the canonical ownerId.
    const foundationAuth = await requireFoundationCapability({
      actor,
      capability: routeCapability.capability,
      resourceType: "root",
      resourceId: cwdRootId,
      data: { cwd: resolvedCwd },
    });
    if (!foundationAuth.ok) {
      return fail(c.json(foundationGateJson(foundationAuth), foundationAuth.status));
    }
    // Canonical ownerId (plan §2, invariant §9.9): every downstream seam in
    // this handler — live-count checks, PTY spawn, session recording, audit
    // — stores/compares this resolved id, not the raw actor id.
    const ownerId = foundationAuth.ownerId;

    const rootAuth = await requireFoundationCapability({
      actor,
      capability: "root.use",
      resourceType: "root",
      resourceId: cwdRootId,
      data: { cwd: resolvedCwd },
    });
    if (!rootAuth.ok) {
      return fail(c.json(foundationGateJson(rootAuth), rootAuth.status));
    }

    const creationError = checkCreationLimits
      ? getTerminalCreationError(ownerId)
      : null;
    if (creationError) {
      return fail(c.json(creationError.body, creationError.status));
    }

    // Pre-side-effect disabled re-check (invariant §9.2): closes the race
    // where a disable lands between the capability gate above and the PTY
    // spawn below. (`state` was resolved above for the cwd/root checks.)
    const recheckUser = getFoundationUserById(state.db, ownerId);
    if (recheckUser?.disabled) {
      writeAuditEvent(state.db, {
        actorUserId: ownerId,
        action: "terminal.create",
        resourceType: "terminal",
        decision: "deny",
        reason: "user_disabled",
        data: { cwd: resolvedCwd },
      });
      return fail(c.json(
        foundationGateJson({
          message: "DeckTerm account disabled",
          reason: "user_disabled",
          capability: "terminal.create",
          resourceType: "terminal",
          resourceId: "*",
        }),
        403,
      ));
    }

    return {
      ok: true,
      actor,
      ownerEmail,
      ownerId,
      state,
      resolvedCwd,
      cwdRootId,
    };
  }

  async function createTerminalThroughCreatePath(
    c: any,
    // Same shape the route always read: { cwd?, cols?, rows? }.
    body: Record<string, any>,
    routeCapability: { capability: ScopedGrantCapability },
    // Server-decided only (the operator attach route), never from `body`.
    paneOptions?: TerminalCreateSessionOptions,
  ): Promise<TerminalCreateOutcome> {
    const authorized = await authorizeTerminalCreate(c, body, routeCapability);
    if (!authorized.ok) return authorized;
    return spawnAuthorizedTerminal(c, authorized, body, paneOptions);
  }

  // The spawn half of the create path. The task routes call it on its own,
  // after authorizeTerminalCreate, so one start writes one set of rows.
  // Hardening H1-4 (B2): under isolation the whole spawn half counts as a
  // brokered create in flight for its person, from before the mapping
  // decision until the terminal is registered or the create has failed and
  // cleaned up; a revocation waits for it before it stops and proves.
  async function spawnAuthorizedTerminal(
    c: any,
    authorized: Extract<TerminalCreateAuthorization, { ok: true }>,
    body: Record<string, any>,
    paneOptions?: TerminalCreateSessionOptions,
    spawnIn?: string,
    requireCwd?: { taskId: string; action: string },
  ): Promise<TerminalCreateOutcome> {
    if (!isOsIsolationEnabled(process.env)) {
      return spawnCountedTerminal(
        c,
        authorized,
        body,
        paneOptions,
        spawnIn,
        requireCwd,
      );
    }
    const release = beginBrokeredCreate(authorized.ownerId);
    try {
      return await spawnCountedTerminal(
        c,
        authorized,
        body,
        paneOptions,
        spawnIn,
        requireCwd,
      );
    } finally {
      release();
    }
  }

  async function spawnCountedTerminal(
    c: any,
    authorized: Extract<TerminalCreateAuthorization, { ok: true }>,
    // Only cols/rows are read here.
    body: Record<string, any>,
    paneOptions?: TerminalCreateSessionOptions,
    // Server-decided only (the task routes), never from `body`: the task's
    // own worktree under the state folder, which lies outside the authorized
    // root. The session is recorded with this folder.
    spawnIn?: string,
    // The task routes only: the folder must still be there at spawn time;
    // if it is not, an audited 409 and no terminal (never a $HOME fallback).
    requireCwd?: { taskId: string; action: string },
  ): Promise<TerminalCreateOutcome> {
    const fail = (response: Response): TerminalCreateOutcome => ({
      ok: false,
      response,
    });
    const { actor, ownerEmail, ownerId, state, cwdRootId } = authorized;
    const resolvedCwd = spawnIn ?? authorized.resolvedCwd;

    // B2 OS isolation (§4.3): resolve legacy vs brokered vs deny. Off ⇒ legacy
    // (byte-identical). A deny is audited + 403'd here; a drift/ineligibility
    // deny also tore down the user's live sessions inside the resolver path.
    const execResolution = await resolvePtyExecutionContext(
      state,
      actor,
      ownerId,
      resolvedCwd,
      { ownCreates: 1 },
    );
    if (!execResolution.ok) {
      return fail(c.json(execResolution.body, execResolution.status));
    }
    const exec = execResolution.exec;
    // Isolation plan slice I6: the mapping version this terminal is started
    // under, read before the spawn. The binding is written only if the
    // mapping still has it after the re-check (a re-map meanwhile, even of
    // the same account, leaves the terminal without a binding).
    const mappingVersionAtSpawn = exec
      ? getOsMappingVersion(state.db, ownerId)
      : null;

    rateLimitState.record(ownerId);
    if (paneOptions?.command && exec) {
      // An operator belongs to the service user; a brokered (mapped-user)
      // terminal never runs a server-chosen command.
      return fail(c.json(
        { error: "OS isolation denied", reason: "os_isolation_operator" },
        403,
      ));
    }
    let terminal: Terminal;
    try {
      terminal = await createOwnedTerminal({
        cwd: resolvedCwd,
        ...resolveTerminalSize(body.cols, body.rows),
        ownerId,
        ownerEmail,
        exec,
        paneOptions,
        requireCwd: Boolean(requireCwd),
      });
    } catch (err) {
      if (requireCwd && err instanceof SpawnFolderUnavailableError) {
        return fail(refuseTaskFolder(c, authorized, {
          ...requireCwd,
          data: { cwd: resolvedCwd, atSpawn: true },
        }));
      }
      // Under isolation the root helper refused the folder as the person: it
      // no longer exists or their account cannot enter it. Nothing started
      // and nothing was registered. One sentence, as for cwd_link_untrusted
      // on the file, git and search routes; no folder, no account.
      if (err instanceof BrokerStartFolderRefusedError) {
        return fail(c.json(
          {
            error: "Terminal folder unavailable",
            reason: BROKER_START_FOLDER_REASON,
            message: BROKER_START_FOLDER_MESSAGE,
          },
          403,
        ));
      }
      throw err;
    }

    recordTerminalSession(state.db, {
      id: terminal.id,
      actorUserId: ownerId,
      rootId: cwdRootId,
      cwd: resolvedCwd,
      status: "active",
      // Persist the execution kind so the isolation reconcile refuses to
      // resurrect non-brokered sessions after a restart (§4.4, Codex #8).
      execKind: exec ? "brokered" : "legacy",
      osUid: exec?.uid ?? null,
    });

    // Post-registration recheck (Fix 2, invariant §9.2/§9.7): the terminal
    // is now registered in `terminals` and its session recorded — closes the
    // race where a disable lands AFTER the pre-side-effect recheck above but
    // DURING the PTY spawn inside createOwnedTerminal (a real async
    // subprocess-start await, a genuine interleaving window) and BEFORE this
    // point. Skipped under legacy bypass: those envs have no DB gating at
    // all (invariant §9.10, zero behavior change).
    if (!isFoundationLegacyBypassEnabled()) {
      const postRegistrationUser = getFoundationUserById(state.db, ownerId);
      if (postRegistrationUser?.disabled) {
        // Hardening H1 round 3 (review G3): every brokered terminal keeps
        // its row here. A raw one's row is ended by stopRefusedBrokeredUnit
        // after its proven stop; a tmux one's by the revocation that refused
        // this create (it waits for it) once the scope stop is proven, or by
        // the next one.
        // Without isolation its session is stopped first, like every other
        // one of a disabled person.
        await endRefusedTerminal(state, terminal, "user_disabled_postcheck");
        await stopRefusedBrokeredUnit(state, terminal, "user_disabled_postcheck");
        writeAuditEvent(state.db, {
          actorUserId: ownerId,
          action: "terminal.create",
          resourceType: "terminal",
          resourceId: terminal.id,
          decision: "deny",
          reason: "user_disabled_postcheck",
          data: { cwd: resolvedCwd },
        });
        return fail(c.json(
          foundationGateJson({
            message: "DeckTerm account disabled",
            reason: "user_disabled_postcheck",
            capability: "terminal.create",
            resourceType: "terminal",
            resourceId: "*",
          }),
          403,
        ));
      }
    }

    // Post-registration mapping recheck for brokered terminals (integrated-
    // review #4): closes the resolve→spawn race where a suspend/delete/drift
    // lands between the first resolution and the PTY spawn. Re-resolving here
    // (and only for a brokered terminal) catches it — a deny already suspended
    // the mapping and ran the kill path, and any uid change is a divergent
    // identity — so we tear the just-created terminal down and 403. When the
    // account could not be checked, only this terminal is taken down, and the
    // answer is the re-check's own 503.
    if (exec) {
      const recheck = await resolvePtyExecutionContext(
        state,
        actor,
        ownerId,
        resolvedCwd,
        { ownCreates: 1 },
      );
      if (
        !recheck.ok ||
        !recheck.exec ||
        recheck.exec.uid !== exec.uid ||
        recheck.exec.gid !== exec.gid
      ) {
        // The resolver's own deny path may already have killed this terminal via
        // killUserSessions; guard so we don't double-kill (integrated-review
        // residual #1). Taking it down twice is harmless, but skipping is cleaner.
        if (terminals.has(terminal.id)) {
          await endRefusedTerminal(state, terminal, "os_mapping_postcheck");
        }
        await stopRefusedBrokeredUnit(state, terminal, "os_mapping_postcheck");
        const unchecked = !recheck.ok && recheck.status === 503;
        if (unchecked) await endRefusedTmuxRowIfGone(state, terminal);
        writeAuditEvent(state.db, {
          actorUserId: ownerId,
          action: "terminal.create",
          resourceType: "terminal",
          resourceId: terminal.id,
          decision: "deny",
          reason: "os_mapping_postcheck",
          // The re-check wrote its own deny row; its reason ties the two.
          data: {
            cwd: resolvedCwd,
            os_uid: exec.uid,
            ...(recheck.ok ? {} : { recheck: recheck.body.reason }),
          },
        });
        if (unchecked) return fail(c.json(recheck.body, recheck.status));
        return fail(c.json(
          { error: "OS isolation denied", reason: "os_mapping_postcheck" },
          403,
        ));
      }

      // Isolation plan slice I6 (design 5.1): the binding, written only
      // here, after both post-registration re-checks passed and with no
      // await since the mapping one. The session row and the tmux session
      // already exist, so a stop before this line leaves a session without
      // a binding, which start-up never adopts; a refused create never
      // reaches this line. No binding also when tmux's creation time could
      // not be read: the terminal works, it is only not adopted after a
      // restart. Raw (non-tmux) brokered terminals have no session to bind.
      if (terminal.sessionName) {
        let bound = false;
        let why = "creation time unreadable";
        if (
          typeof terminal.tmuxSessionCreated === "number" &&
          mappingVersionAtSpawn !== null
        ) {
          why = "the mapping or the session row changed";
          try {
            bound = recordBrokeredSessionBinding(state.db, {
              terminalId: terminal.id,
              userId: ownerId,
              osUsername: exec.osUsername,
              osUid: exec.uid,
              osGid: exec.gid,
              mappingUpdatedAt: mappingVersionAtSpawn,
              tmuxSessionName: terminal.sessionName,
              tmuxSessionCreated: terminal.tmuxSessionCreated,
              brokerProtocol: brokerHandshakeAtStartup?.report.protocol ?? null,
            });
          } catch (err) {
            why = `write failed: ${err instanceof Error ? err.message : String(err)}`;
          }
        }
        if (!bound) {
          console.warn(
            `[isolation] terminal ${terminal.id} has no binding (${why}); it will not be adopted after a restart`,
          );
        }
      }
    }

    writeAuditEvent(state.db, {
      actorUserId: ownerId,
      action: "terminal.create",
      resourceType: "terminal",
      resourceId: terminal.id,
      decision: "allow",
      data: exec
        ? {
            cwd: resolvedCwd,
            brokered: true,
            os_uid: exec.uid,
            os_username: exec.osUsername,
          }
        : { cwd: resolvedCwd },
    });

    return { ok: true, terminal, ownerId, state };
  }

  // Create new terminal running shell
  app.post("/api/terminals", async (c) => {
    const body = await readJsonObjectBody(c.req);
    const routeCapability = getRouteCapability(c.req.method, c.req.url);
    // terminal.end is check-only and never a create route's capability.
    if (!routeCapability || routeCapability.capability === "terminal.end") {
      return c.json({ error: "Missing route capability" }, 500);
    }
    const created = await createTerminalThroughCreatePath(
      c,
      body,
      routeCapability,
    );
    if (!created.ok) return created.response;
    return c.json(serializeTerminal(created.terminal));
  });

  app.post("/api/terminals/:id/linked-view", async (c) => {
    const actor = getCurrentActor(c);
    const ownerEmail = actor.email;
    const sourceId = c.req.param("id");
    const sourceTerm = terminals.get(sourceId);

    if (!sourceTerm) {
      return c.json({ error: "Terminal not found" }, 404);
    }
    if (
      crossesE2ERunNamespaceForRequest({
        actorId: actor.id,
        resourceOwnerId: sourceTerm.ownerId,
        requestUrl: c.req.url,
        env: process.env,
      })
    ) {
      return c.json({ error: "Terminal not found" }, 404);
    }
    const sourceAccess = await requireTerminalSessionAccess({
      actor,
      term: sourceTerm,
      capability: "terminal.attach",
    });
    if (!sourceAccess.ok) {
      return c.json(foundationGateJson(sourceAccess), sourceAccess.status);
    }
    // Canonical ownerId (plan §2, invariant §9.9), resolved once by the
    // access check above — the same id primary terminal creation uses.
    const ownerId = sourceAccess.ownerId;
    if (!TMUX_BACKEND) {
      return c.json({ error: "Linked view requires tmux backend" }, 400);
    }
    if (!sourceTerm.sessionName) {
      return c.json(
        { error: "Linked view unavailable for this terminal" },
        409,
      );
    }

    const creationError = getTerminalCreationError(ownerId);
    if (creationError) {
      return c.json(creationError.body, creationError.status);
    }

    // A linked view spawns a NEW client, so it goes through the resolver
    // chokepoint again (integrated-review #1) — never reuse the source's cached
    // exec. If the mapping was suspended/drifted/made-ineligible since the
    // source was created, this denies + audits + tears down (via the resolver),
    // and a brokered result must match the source session's uid.
    const state = await getFoundationState();
    const linkExec = await resolvePtyExecutionContext(
      state,
      actor,
      ownerId,
      sourceTerm.cwd,
    );
    if (!linkExec.ok) {
      return c.json(linkExec.body, linkExec.status);
    }
    // Refuse any execution-kind change between the source and the re-resolve
    // (integrated-review residual #2): a legacy source must not gain a brokered
    // client, a brokered source must not drop to legacy, and a brokered source's
    // uid must still match — otherwise the linked view would attach a divergent
    // identity to the shared session.
    if (
      Boolean(sourceTerm.exec) !== Boolean(linkExec.exec) ||
      (sourceTerm.exec && linkExec.exec?.uid !== sourceTerm.exec.uid)
    ) {
      return c.json(
        { error: "OS isolation denied", reason: "os_mapping_changed" },
        403,
      );
    }

    rateLimitState.record(ownerId);

    // Asked of the tmux server that holds the source's session. What a
    // person's own server answers is that person's claim: its size counts only
    // when it named a pane, held to the limits of any size, and the view keeps
    // the folder the server checked for the source.
    const ownBackend = sourceTerm.backend as BrokeredTmuxBackend | undefined;
    const tmuxInfo = await getTmuxSessionInfo(
      sourceTerm.sessionName,
      ownBackend,
    ).catch(() => null);
    const viewSize = ownBackend
      ? tmuxInfo && tmuxInfo.panePid > 0
        ? normalizeTerminalSize(tmuxInfo.cols, tmuxInfo.rows)
        : null
      : tmuxInfo;
    const terminal = await createManagedTerminal({
      cwd: (!ownBackend && tmuxInfo?.cwd) || sourceTerm.cwd,
      cols: viewSize?.cols || sourceTerm.cols,
      rows: viewSize?.rows || sourceTerm.rows,
      ownerId,
      ownerEmail,
      sessionName: sourceTerm.sessionName,
      exec: linkExec.exec,
    });
    // The person may have lost their access while the view's client started,
    // as on the create path. Only that client is taken down: the session is the
    // source's, and nothing of the view is recorded.
    const refuseView = (reason: string, data: Record<string, unknown> = {}) => {
      if (terminals.has(terminal.id)) takeDownEndedTerminal(terminal.id, ownerId);
      rowsKeptForRevocation.delete(terminal.id);
      // The session list writes the row of an open terminal that has none.
      if (getTerminalSession(state.db, terminal.id)?.status === "active") {
        markTerminalSessionEnded(state.db, terminal.id);
      }
      writeAuditEvent(state.db, {
        actorUserId: ownerId,
        action: "terminal.create",
        resourceType: "terminal",
        resourceId: terminal.id,
        decision: "deny",
        reason,
        data: { cwd: terminal.cwd, linkedViewOf: sourceId, ...data },
      });
    };
    const refuseDisabled = () => {
      if (isFoundationLegacyBypassEnabled() || !isPersonDisabled(state, ownerId)) return null;
      refuseView("user_disabled_postcheck");
      return c.json(
        foundationGateJson({
          message: "DeckTerm account disabled",
          reason: "user_disabled_postcheck",
          capability: "terminal.create",
          resourceType: "terminal",
          resourceId: "*",
        }),
        403,
      );
    };
    const disabled = refuseDisabled();
    if (disabled) return disabled;
    if (linkExec.exec) {
      const { uid, gid } = linkExec.exec;
      const recheck = await resolvePtyExecutionContext(state, actor, ownerId, sourceTerm.cwd);
      if (!recheck.ok || recheck.exec?.uid !== uid || recheck.exec.gid !== gid) {
        refuseView("os_mapping_postcheck", {
          os_uid: uid,
          ...(recheck.ok ? {} : { recheck: recheck.body.reason }),
        });
        if (!recheck.ok && recheck.status === 503) return c.json(recheck.body, 503);
        return c.json({ error: "OS isolation denied", reason: "os_mapping_postcheck" }, 403);
      }
      const disabledSince = refuseDisabled();
      if (disabledSince) return disabledSince;
    }
    // Nothing is awaited from here to the record.
    if (isAccessBeingTakenFrom(ownerId) || !terminals.has(terminal.id)) {
      refuseView("session_unavailable");
      // The page shows `error` as it is.
      return c.json({ error: "The linked view was not opened. Try again." }, 503);
    }

    // The row and the name of the session it shows, both or neither: without
    // that name the session could not be found once this terminal is gone.
    try {
      recordLinkedViewSession(state.db, {
        id: terminal.id,
        actorUserId: ownerId,
        rootId: resolveFoundationRootIdForPath(state, terminal.cwd),
        cwd: terminal.cwd,
        status: "active",
        execKind: linkExec.exec ? "brokered" : "legacy",
        osUid: linkExec.exec?.uid ?? null,
        sourceTerminalId: sourceId,
        sourceSessionName: sourceTerm.sessionName,
      });
    } catch (err) {
      logFailure("sessions", `recording the linked view failed for ${terminal.id}`, err);
      // Only the view's own client goes; the session is the source's.
      takeDownEndedTerminal(terminal.id, ownerId);
      // The page shows `error` as it is.
      return c.json(
        { error: "The linked view was not opened, because it could not be recorded. Try again." },
        503,
      );
    }

    return c.json(serializeTerminal(terminal));
  });

  // List terminals
  app.get("/api/terminals", async (c) => {
    const requestingClientId =
      c.req.header("x-deckterm-client-id")?.trim() || null;
    const backendMode = getBackendMode();
    const state = await getFoundationState();
    // Scope by the CANONICAL owner id — the same id terminal.create/attach store
    // and compare (invariant §9.9). getCurrentUser returns the raw actor id,
    // which for an invited user (canonical id ≠ subject) does not match the
    // stored session owner, so they would never see their own terminals. Legacy
    // bypass still resolves to the raw actor id (no user rows), unchanged.
    const actor = getCurrentActor(c);
    let ownerId: string;
    try {
      if (isFoundationLegacyBypassEnabled()) ownerId = actor.id;
      else ({ ownerId } = resolveCanonicalOwnerId(state, actor));
    } catch (err) {
      if (err instanceof IdentityConflictError) {
        return c.json(
          {
            error: "DeckTerm identity resolution conflict",
            reason: "identity_conflict",
          },
          403,
        );
      }
      throw err;
    }
    const recordedSessions = listCatalogSessions(state.db, ownerId);
    const seenIds = new Set<string>();
    // One `ps` snapshot per request, taken only if some session needs a
    // fresh runtime sync (cached syncs reuse their earlier result). A pause by
    // the host holds back only this one: an agent's "done" and a session that is
    // taken up again list the processes themselves.
    const getProcessSnapshot = createLazyOnce(() =>
      hostHold.run("process-list", readProcessSnapshot, () => NO_PROCESSES),
    );

    const list = await Promise.all(
      recordedSessions.map(async (recordedSession) => {
        // Limits S11: a restore or a runtime sync that tmux does not answer in
        // time is not waited for; the row is answered with what the server
        // knows and marked `stale`. The work goes on in the background
        // (single-flight), and nothing here ends a row.
        let stale = false;
        let restoredTerm = terminals.get(recordedSession.id) || null;
        if (!restoredTerm && recordedSession.status === "active") {
          const restore = await withinCatalogWait(
            restoreRecordedTmuxSessionSafely(state, recordedSession),
          );
          if (restore.done) restoredTerm = restore.value;
          else stale = true;
        }

        if (restoredTerm) {
          seenIds.add(restoredTerm.id);
          if (TMUX_BACKEND && restoredTerm.sessionName) {
            const term = restoredTerm;
            // A sync that did not finish, or failed (tmux did not answer),
            // leaves this row's runtime state as last known: stale.
            const sync = await withinCatalogWait(
              syncTmuxRuntimeStateShared(term, getProcessSnapshot).then(
                () => true,
                (err) => {
                  logFailure("tmux", `runtime sync failed for ${term.id}`, err);
                  return false;
                },
              ),
            );
            if (!sync.done || !sync.value) stale = true;
          }

          return {
            ...(stale ? { stale: true } : {}),
            ...(automaticEndIsRetried(state, restoredTerm.id) ? { endFailed: true } : {}),
            ...serializeTerminal(restoredTerm, requestingClientId),
            needsYou: terminalNeedsYou(state, restoredTerm, ownerId),
            ...(await getTerminalTelemetry(
              restoredTerm,
              backendMode,
              terminalGitDetectors(Boolean(restoredTerm.exec)),
            )),
          };
        }

        seenIds.add(recordedSession.id);
        const effectiveSession =
          recordedSession.status === "active"
            ? !TMUX_BACKEND
              ? (markTerminalSessionEnded(state.db, recordedSession.id),
                getTerminalSession(state.db, recordedSession.id) ||
                  recordedSession)
              : getTerminalSession(state.db, recordedSession.id) ||
                recordedSession
            : recordedSession;
        const serialized = serializeRecordedTerminalSession(state.db, effectiveSession, {
          resume: summarizeAgentResume(state.db, ownerId, effectiveSession),
        });
        return {
          ...(stale ? { stale: true } : {}),
          ...(automaticEndIsRetried(state, recordedSession.id) ? { endFailed: true } : {}),
          ...serialized,
          ...(await getTerminalTelemetry(
            {
              cwd: effectiveSession.cwd,
              createdAt: parseSessionTimestamp(effectiveSession.createdAt),
              lastActivityAt: parseSessionTimestamp(
                effectiveSession.updatedAt || effectiveSession.createdAt,
              ),
              scrollback: [],
              running: false,
              lastExitCode: serialized.lastExitCode,
              agentName: null,
              agentState: null,
            },
            backendMode,
            terminalGitDetectors(effectiveSession.execKind === "brokered"),
          )),
          active: serialized.active,
          status: serialized.status,
          sessionStatus: serialized.sessionStatus,
        };
      }),
    );

    const memoryOnly = await Promise.all(
      Array.from(terminals.values())
        .filter((t) => t.ownerId === ownerId && !seenIds.has(t.id))
        .map(async (t) => {
          ensureTerminalSessionRecorded(state, t);
          let stale = false;
          if (TMUX_BACKEND && t.sessionName) {
            const sync = await withinCatalogWait(
              syncTmuxRuntimeStateShared(t, getProcessSnapshot).then(
                () => true,
                (err) => {
                  logFailure("tmux", `runtime sync failed for ${t.id}`, err);
                  return false;
                },
              ),
            );
            stale = !sync.done || !sync.value;
          }
          return {
            ...(stale ? { stale: true } : {}),
            ...(automaticEndIsRetried(state, t.id) ? { endFailed: true } : {}),
            ...serializeTerminal(t, requestingClientId),
            needsYou: terminalNeedsYou(state, t, ownerId),
            ...(await getTerminalTelemetry(
              t,
              backendMode,
              terminalGitDetectors(Boolean(t.exec)),
            )),
          };
        }),
    );

    return c.json([...list, ...memoryOnly]);
  });

  // S3 one-tap resume (design 6). Never automatic: only this explicit POST,
  // sent by a tap on "Resume", reopens an agent conversation, in a NEW
  // terminal created through the normal create path in the ended row's
  // agent folder. `{ "dryRun": true }` answers { command, cwd, mode } and
  // creates nothing.
  app.post("/api/terminals/:id/resume", async (c) => {
    const id = c.req.param("id");
    const body = await readJsonObjectBody(c.req);
    const dryRun = body?.dryRun === true;
    const actor = getCurrentActor(c);
    const state = await getFoundationState();
    let ownerId: string;
    try {
      ownerId = isFoundationLegacyBypassEnabled()
        ? actor.id
        : resolveCanonicalOwnerId(state, actor).ownerId;
    } catch (err) {
      if (err instanceof IdentityConflictError) {
        return c.json(
          {
            error: "DeckTerm identity resolution conflict",
            reason: "identity_conflict",
          },
          403,
        );
      }
      throw err;
    }
    const row = getTerminalSession(state.db, id);
    // Another actor's row answers exactly like a missing one; both refusals
    // are audited, so probing for other sessions is traceable.
    if (
      !row ||
      row.actorUserId !== ownerId ||
      crossesE2ERunNamespaceForRequest({
        actorId: actor.id,
        resourceOwnerId: row.actorUserId,
        requestUrl: c.req.url,
        env: process.env,
      })
    ) {
      writeAuditEvent(state.db, {
        actorUserId: ownerId,
        action: "terminal.resume",
        resourceType: "terminal",
        resourceId: id.slice(0, 128),
        decision: "deny",
        reason: row ? "foreign_session" : "not_found",
      });
      return c.json({ error: "Terminal not found" }, 404);
    }
    if (row.status !== "ended" || terminals.has(id)) {
      return c.json(
        {
          error: "This session is still running: attach to it instead",
          reason: "session_active",
        },
        409,
      );
    }
    // The stored values are validated again here, whatever wrote them.
    const decision = decideAgentResume(state.db, ownerId, row);
    if (!decision.ok) {
      if (decision.reason === "invalid_resume_data") {
        writeAuditEvent(state.db, {
          actorUserId: ownerId,
          action: "terminal.resume",
          resourceType: "terminal",
          resourceId: id,
          decision: "deny",
          reason: "invalid_resume_data",
        });
      }
      return c.json(
        {
          error:
            decision.reason === "invalid_resume_data"
              ? "The saved agent data for this session is not valid"
              : "Nothing to resume in this session",
          reason: decision.reason,
        },
        409,
      );
    }
    const { plan } = decision;
    if (dryRun) {
      return c.json({ command: plan.command, cwd: plan.cwd, mode: plan.mode });
    }

    const routeCapability = getRouteCapability(c.req.method, c.req.url);
    // terminal.end is check-only and never a create route's capability.
    if (!routeCapability || routeCapability.capability === "terminal.end") {
      return c.json({ error: "Missing route capability" }, 500);
    }
    // One hand-over per row: an in-process reservation (this server) plus a
    // conditional DB update that only one request can win (any process).
    // Both are taken before anything is created, so two taps, two browsers
    // or two direct calls never start two agents on one conversation.
    const inProgress = () =>
      c.json(
        {
          error: "This session is already being resumed",
          reason: "resume_in_progress",
        },
        409,
      );
    if (agentResumesInProgress.has(id)) return inProgress();
    agentResumesInProgress.add(id);
    const handoffKey =
      plan.agent === "codex" ? codexHandoffKey(ownerId, plan.cwd) : null;
    try {
      const token = reserveAgentResumeToken(state.db, id, {
        agentName: plan.agent,
        sessionId: row.agentSessionId,
        cwd: plan.cwd,
      });
      if (token === null) return inProgress();
      const handoffUntil = Date.now() + CODEX_RESUME_HANDOFF_MS;
      if (handoffKey) codexResumeHandoffs.set(handoffKey, handoffUntil);
      let handedOver = false;
      try {
        const created = await createTerminalThroughCreatePath(
          c,
          { cwd: plan.cwd, cols: body?.cols, rows: body?.rows },
          routeCapability,
        );
        if (!created.ok) return created.response;
        const terminal = created.terminal;
        // The create path may fall back to a parent folder when the agent's
        // folder is gone. Codex `resume --last` would then pick another
        // folder's conversation, so nothing is typed there.
        // A reservation taken over meanwhile (a stale one, by another
        // process) must not type: the new owner does.
        const stillOwner = agentResumeReservedBy(state.db, id, token);
        const typeIt = terminal.cwd === plan.cwd && stillOwner;
        // Typed through the shell functions (Codex keeps --no-alt-screen and
        // the new run reports its id again), then a separate deferred Enter.
        const typed =
          typeIt &&
          (await typeAgentResumeCommand(
            (data) => terminal.terminal.write(data),
            plan.command,
            { delayMs: AGENT_RESUME_SUBMIT_DELAY_MS },
          ));
        if (typeIt && !typed) {
          writeAuditEvent(state.db, {
            actorUserId: created.ownerId,
            action: "terminal.resume",
            resourceType: "terminal",
            resourceId: terminal.id,
            decision: "deny",
            reason: "resume_write_failed",
            data: { from: id, agent: plan.agent, mode: plan.mode },
          });
          return c.json(
            {
              error:
                "The new terminal closed before the resume command was sent; nothing ran, try again",
              reason: "resume_write_failed",
            },
            500,
          );
        }
        if (typed) {
          // The command and its Enter reached the shell: hand the row over.
          // The new terminal's own start marker records the new state.
          clearAgentSession(state.db, id);
          handedOver = true;
        }
        writeAuditEvent(state.db, {
          actorUserId: created.ownerId,
          action: "terminal.resume",
          resourceType: "terminal",
          resourceId: terminal.id,
          decision: "allow",
          data: {
            from: id,
            agent: plan.agent,
            mode: plan.mode,
            cwd: plan.cwd,
            typed,
          },
        });
        return c.json({
          ...serializeTerminal(terminal),
          resumed: { from: id, agent: plan.agent, mode: plan.mode, typed },
        });
      } finally {
        // Nothing was handed over (refused, failed or not typed): the row
        // stays resumable and a retry can reserve it again.
        if (!handedOver) {
          releaseAgentResume(state.db, id, token);
          // Only our own entry: another hand-over in this folder keeps its.
          if (handoffKey && codexResumeHandoffs.get(handoffKey) === handoffUntil) {
            codexResumeHandoffs.delete(handoffKey);
          }
        }
      }
    } finally {
      agentResumesInProgress.delete(id);
    }
  });

  // --- Operator sessions (design 2026-11-14) ---------------------------------
  // Long-lived Claude Code sessions the owner runs OUTSIDE DeckTerm (own unit,
  // own system-tmux server `op-<name>`). DeckTerm lists the running ones and
  // gives an attached view; it never starts, stops or types into one.

  // Whether this actor may see / attach the operator whose folder is `cwd`:
  // the folder itself (no parent fallback) is inside the allowed roots, and
  // the actor passes the same terminal.create + root.use decision the create
  // path makes on that root. `audit: false` for the list poll, which repeats
  // every few seconds and, like GET /api/terminals, writes no rows.
  // Operators belong to the service user, i.e. to the owner. Only an actor
  // whose ROLE grants terminal.create on everything (owner/admin), or the
  // legacy/edge-trusted modes, may see or attach one: a member's scoped grants
  // never reach a resource type "operator" (wildcard grants are refused).
  // Decided quietly and BEFORE any socket is touched.
  async function operatorActorAllowed(
    actor: DeckTermActor,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    const decision = await requireFoundationCapability({
      actor,
      capability: "terminal.create",
      resourceType: "operator",
      resourceId: "*",
      audit: false,
    });
    return decision.ok ? { ok: true } : { ok: false, reason: decision.reason };
  }

  async function operatorFolderAccess(
    state: FoundationState,
    actor: DeckTermActor,
    cwd: string,
    { audit }: { audit: boolean },
  ): Promise<{ ok: true; cwd: string } | { ok: false; reason: string }> {
    const fs = await import("fs/promises");
    let real: string;
    try {
      real = await fs.realpath(cwd);
    } catch {
      return { ok: false, reason: "forbidden_root" };
    }
    const resolved = await resolveTerminalStartDir(real);
    if (!resolved || resolved !== real) {
      return { ok: false, reason: "forbidden_root" };
    }
    const rootId = resolveFoundationRootIdForPath(state, resolved);
    if (!rootId) return { ok: false, reason: "no_matching_root" };
    const pre = preflightTerminalActor(state, actor);
    if (!pre.ok) return { ok: false, reason: pre.reason };
    for (const capability of ["terminal.create", "root.use"] as const) {
      const decision = await requireFoundationCapability({
        actor,
        capability,
        resourceType: "root",
        resourceId: rootId,
        data: { cwd: resolved },
        audit,
      });
      if (!decision.ok) return { ok: false, reason: decision.reason };
    }
    return { ok: true, cwd: resolved };
  }

  function findOperatorView(ownerId: string, name: string): Terminal | null {
    for (const term of terminals.values()) {
      if (term.ownerId === ownerId && term.attachedOperator === name) {
        return term;
      }
    }
    return null;
  }

  function resolveListOwnerId(
    state: FoundationState,
    actor: DeckTermActor,
  ): string | null {
    try {
      return isFoundationLegacyBypassEnabled()
        ? actor.id
        : resolveCanonicalOwnerId(state, actor).ownerId;
    } catch (err) {
      if (err instanceof IdentityConflictError) return null;
      throw err;
    }
  }

  // [{ name, cwd, agentName, agentStatus, agentStatusRule, agentRulesVersion,
  //    lastActivityAt, attachedTerminalId }]. Empty when the feature is off,
  // for an e2e run actor (a test never sees the host's real operators), and
  // for operators whose folder this actor may not open a terminal in. While the
  // pause file holds reading back, each row is the last one known and has
  // `heldAgeMs` (null: the clock was set back); without a list the answer is 503.
  app.get("/api/operators", async (c) => {
    const actor = getCurrentActor(c);
    if (!operatorsAvailable() || getE2ERunIdFromActorId(actor.id)) {
      return c.json([]);
    }
    const state = await getFoundationState();
    const ownerId = resolveListOwnerId(state, actor);
    if (!ownerId) {
      return c.json(
        {
          error: "DeckTerm identity resolution conflict",
          reason: "identity_conflict",
        },
        403,
      );
    }
    if (!(await operatorActorAllowed(actor)).ok) return c.json([]);
    let operators: OperatorInfo[] = [];
    try {
      operators = await operatorDiscovery.get();
    } catch (err) {
      const isHeld = err instanceof OperatorsHeld;
      if (!isHeld) logFailure("operators", "discovery failed", err);
      // An empty list would say that there are no operators.
      if (isHeld || hostHold.why() !== null) {
        return c.json(
          {
            error:
              "Nobody looks for operator sessions while reading is paused, and no list is known from before the pause.",
            reason: "paused_by_host",
          },
          503,
        );
      }
    }
    const held = hostHold.why() === null ? {} : { heldAgeMs: operatorDiscovery.listAgeMs() };
    const visible = [];
    for (const operator of operators) {
      // A server that gave no answer this time has no pane to list.
      if (!operator.cwd) continue;
      const access = await operatorFolderAccess(state, actor, operator.cwd, {
        audit: false,
      });
      if (!access.ok) continue;
      visible.push({
        ...operator,
        ...held,
        attachedTerminalId: findOperatorView(ownerId, operator.name)?.id ?? null,
      });
    }
    return c.json(visible);
  });

  // Opens (or returns the open) attached view of one operator: a NEW terminal
  // through the normal create path in the operator's folder whose pane runs a
  // system-tmux client attached to it (argv, no shell, no transcript).
  // Closing that terminal only detaches the client.
  const operatorAttachesInProgress = new Set<string>();
  app.post("/api/operators/:name/attach", async (c) => {
    const name = c.req.param("name");
    if (!isValidOperatorName(name)) {
      return c.json({ error: "Not an operator name", reason: "invalid_operator_name" }, 400);
    }
    const body = await readJsonObjectBody(c.req);
    const actor = getCurrentActor(c);
    if (getE2ERunIdFromActorId(actor.id)) {
      return c.json({ error: "Operator not running", reason: "operator_not_running" }, 404);
    }
    // Slice I12: the listed "operators" surface, refused and counted like
    // every other surface that is unavailable under isolation.
    const operatorDeny = await denyIfOsIsolationUnsupported(c, "operators");
    if (operatorDeny) {
      return c.json(operatorDeny.body, { status: operatorDeny.status });
    }
    if (!operatorsAvailable() || !operatorConfig) {
      return c.json(
        { error: "Operator views need the tmux backend", reason: "operators_unavailable" },
        409,
      );
    }
    const routeCapability = getRouteCapability(c.req.method, c.req.url);
    // terminal.end is check-only and never a create route's capability.
    if (!routeCapability || routeCapability.capability === "terminal.end") {
      return c.json({ error: "Missing route capability" }, 500);
    }
    const state = await getFoundationState();
    // Actor validity first, audited like the create path, before anything
    // touches an operator: identity conflict, disabled user, untrusted source.
    const pre = preflightTerminalActor(state, actor);
    if (!pre.ok) {
      writeAuditEvent(state.db, {
        actorUserId: pre.auditOwnerId,
        action: "terminal.operator_attach",
        resourceType: "operator",
        resourceId: name,
        decision: "deny",
        reason: pre.reason,
      });
      return c.json(
        foundationGateJson({
          message: pre.message,
          reason: pre.reason,
          capability: "terminal.create",
          resourceType: "terminal",
          resourceId: `operator:${name}`,
        }),
        403,
      );
    }
    const ownerId = pre.ownerId;
    // The per-user cap and rate limit before the probe spawns anything.
    const creationError = getTerminalCreationError(ownerId);
    if (creationError) return c.json(creationError.body, creationError.status);

    // Not running, a socket DeckTerm must not trust, and a folder this actor
    // may not open a terminal in all get the SAME answer, so the endpoint
    // reveals neither which operators run nor where. The audit row keeps the
    // real reason.
    const unavailable = (reason: string, data: Record<string, unknown> = {}) => {
      writeAuditEvent(state.db, {
        actorUserId: ownerId,
        action: "terminal.operator_attach",
        resourceType: "operator",
        resourceId: name,
        decision: "deny",
        reason,
        data,
      });
      return c.json(
        { error: "Operator not available", reason: "operator_not_available" },
        404,
      );
    };
    const probeDeps = {
      config: operatorConfig,
      run: (argv: string[]) => runOperatorArgv(argv),
      statEntry: statOperatorEntry,
    };
    const actorAllowed = await operatorActorAllowed(actor);
    if (!actorAllowed.ok) return unavailable(actorAllowed.reason);
    if (!(await statOperatorEntry(operatorSocketPath(operatorConfig, name)))) {
      return unavailable("operator_not_running");
    }
    if (!(await operatorSocketTrusted(probeDeps, name))) {
      return unavailable("operator_socket_untrusted");
    }
    const pane = await probeOperator(probeDeps, name);
    if (!pane) return unavailable("operator_not_running");
    // The same decision the create path makes, without its audit rows: the
    // create path below writes them once.
    const access = await operatorFolderAccess(state, actor, pane.cwd, {
      audit: false,
    });
    if (!access.ok) return unavailable(access.reason, { cwd: pane.cwd });

    // One attach per actor and operator at a time, checked before looking
    // for an open view: a double click must not open two views.
    const flightKey = `${ownerId}\u0000${name}`;
    if (operatorAttachesInProgress.has(flightKey)) {
      return c.json(
        { error: "This operator is already being opened", reason: "attach_in_progress" },
        409,
      );
    }
    operatorAttachesInProgress.add(flightKey);
    try {
      const existing = findOperatorView(ownerId, name);
      if (existing) {
        return c.json({ ...serializeTerminal(existing), existing: true });
      }
      let created: TerminalCreateOutcome;
      try {
        created = await createTerminalThroughCreatePath(
          c,
          { cwd: access.cwd, cols: body?.cols, rows: body?.rows },
          routeCapability,
          { command: buildOperatorAttachArgv(operatorConfig, name), noPipe: true },
        );
      } catch (err) {
        // The operator ended between the probe and the attach.
        if (!(await probeOperator(probeDeps, name))) {
          return unavailable("operator_not_running");
        }
        writeAuditEvent(state.db, {
          actorUserId: ownerId,
          action: "terminal.operator_attach",
          resourceType: "operator",
          resourceId: name,
          decision: "deny",
          reason: "attach_failed",
        });
        throw err;
      }
      if (!created.ok) return created.response;
      const terminal = created.terminal;
      terminal.attachedOperator = name;
      // An operator that ended meanwhile: its client exits at once and takes
      // the new session with it. Answer like "not running", not with a
      // terminal that closes immediately.
      await Bun.sleep(OPERATOR_ATTACH_SETTLE_MS);
      if (!terminals.has(terminal.id)) {
        return unavailable(
          (await probeOperator(probeDeps, name))
            ? "attach_exited"
            : "operator_not_running",
        );
      }
      writeAuditEvent(state.db, {
        actorUserId: created.ownerId,
        action: "terminal.operator_attach",
        resourceType: "terminal",
        resourceId: terminal.id,
        decision: "allow",
        data: { operator: name, cwd: access.cwd },
      });
      return c.json(serializeTerminal(terminal));
    } finally {
      operatorAttachesInProgress.delete(flightKey);
    }
  });

  // Closing a browser tab first schedules termination instead of immediately
  // killing the session. Reattaching within the grace window cancels it. The
  // deadline is kept in the row, so both routes work as well on an active
  // session that no terminal of this process is attached to.
  app.post("/api/terminals/:id/close-later", async (c) => {
    const actor = getCurrentActor(c);
    const id = c.req.param("id");
    const state = await getFoundationState();
    const term = openOrActiveTerminal(state, id);
    if (!term) return c.json({ error: "Terminal not found" }, 404);
    if (
      crossesE2ERunNamespaceForRequest({
        actorId: actor.id,
        resourceOwnerId: term.ownerId,
        requestUrl: c.req.url,
        env: process.env,
      })
    ) {
      return c.json({ error: "Terminal not found" }, 404);
    }
    const access = await requireTerminalSessionAccess({
      actor,
      term,
      capability: "terminal.manage",
    });
    if (!access.ok) {
      return c.json(foundationGateJson(access), access.status);
    }

    // It may have ended, or have got a terminal, while access was checked.
    const open = terminals.get(id);
    if (!openOrActiveTerminal(state, id)) {
      return c.json({ error: "Terminal not found" }, 404);
    }
    ensureTerminalSessionRecorded(state, term);
    const requestingClientId =
      c.req.header("x-deckterm-client-id")?.trim() || null;
    if (open && getTerminalSocketStats(open, requestingClientId).hasForeignConnection) {
      cancelTerminalSessionTermination(state.db, id);
      open.terminationScheduledAt = undefined;
      return c.json({
        ok: true,
        terminationScheduledAt: null,
        graceMs: TERMINAL_TAB_CLOSE_GRACE_MS,
        preservedByOtherClient: true,
      });
    }
    const terminationScheduledAt = Date.now() + TERMINAL_TAB_CLOSE_GRACE_MS;
    if (open) open.terminationScheduledAt = terminationScheduledAt;
    scheduleTerminalSessionTermination(
      state.db,
      id,
      new Date(terminationScheduledAt),
    );
    return c.json({
      ok: true,
      terminationScheduledAt,
      graceMs: TERMINAL_TAB_CLOSE_GRACE_MS,
    });
  });

  app.delete("/api/terminals/:id/close-later", async (c) => {
    const actor = getCurrentActor(c);
    const id = c.req.param("id");
    const state = await getFoundationState();
    const term = openOrActiveTerminal(state, id);
    if (!term) return c.json({ error: "Terminal not found" }, 404);
    if (
      crossesE2ERunNamespaceForRequest({
        actorId: actor.id,
        resourceOwnerId: term.ownerId,
        requestUrl: c.req.url,
        env: process.env,
      })
    ) {
      return c.json({ error: "Terminal not found" }, 404);
    }
    const access = await requireTerminalSessionAccess({
      actor,
      term,
      capability: "terminal.manage",
    });
    if (!access.ok) {
      return c.json(foundationGateJson(access), access.status);
    }
    cancelTerminalSessionTermination(state.db, id);
    const open = terminals.get(id);
    if (open) open.terminationScheduledAt = undefined;
    return c.json({ ok: true });
  });

  // Immediate terminal deletion remains available to explicit API callers.
  app.delete("/api/terminals/:id", async (c) => {
    const actor = getCurrentActor(c);
    const id = c.req.param("id");
    const state = await getFoundationState();
    // Also an active session that no terminal of this process is attached to:
    // whoever may end the open terminal may end it, and everyone else gets
    // the same refusal.
    const term = openOrActiveTerminal(state, id);
    if (!term) {
      return c.json({ error: "Terminal not found" }, 404);
    }
    if (
      crossesE2ERunNamespaceForRequest({
        actorId: actor.id,
        resourceOwnerId: term.ownerId,
        requestUrl: c.req.url,
        env: process.env,
      })
    ) {
      return c.json({ error: "Terminal not found" }, 404);
    }
    const access = await requireTerminalSessionAccess({
      actor,
      term,
      capability: "terminal.end",
    });
    if (!access.ok) {
      return c.json(foundationGateJson(access), access.status);
    }
    // The stop and its proof can take longer than Bun's idle limit
    // (services/slow-answers.ts).
    allowSlowAnswer(c, "DELETE /api/terminals/:id");

    // Admin see-and-end, slice 4: when someone else ends the session, the
    // person keeps their agent Resume data and is told who ended it.
    const sessionOwnerId =
      getTerminalSession(state.db, id)?.actorUserId ?? term.ownerId;
    const endedBySomeoneElse = sessionOwnerId !== access.ownerId;
    const result = await endTerminalSession(id, {
      closedByItsPerson: !endedBySomeoneElse,
      socketMessage: endedBySomeoneElse
        ? terminalEndedFrame(
            ["owner", "admin"].includes(
              getFoundationUserById(state.db, access.ownerId)?.role ?? "",
            )
              ? "administrator"
              : "another-person",
          )
        : undefined,
    });
    if (result.ok) {
      console.log(
        `[sessions] Ended terminal ${id}, as ${endedBySomeoneElse ? "another person" : "its person"} asked${
          result.outcome === "kept_for_view"
            ? " (its tmux session goes on in another terminal)"
            : result.outcome === "already_gone"
              ? " (its session was gone already)"
              : ""
        }`,
      );
      return c.json({
        ok: true,
        // Another view of the same tmux session is open: only this terminal
        // has ended.
        ...(result.outcome === "kept_for_view" ? { sessionKept: true } : {}),
      });
    }
    if (result.reason === "end_not_recorded") {
      logFailure("sessions", `failed to mark session ${id} ended`, result.error);
      recordFailedTerminalEnd(state.db, id, access.ownerId, {
        detail: "end_not_recorded",
        sessionOwnerId,
      });
      return c.json(
        {
          error: "Session end not recorded",
          reason: "end_not_recorded",
          message:
            result.outcome === "kept_for_view"
              ? VIEW_END_NOT_RECORDED_SENTENCE
              : END_NOT_RECORDED_SENTENCE,
        },
        503,
      );
    }
    // Nobody asked this end whether it is still wanted, so what is left is a
    // stop without proof.
    const { detail, error } =
      result.reason === "session_stop_failed"
        ? result
        : { detail: "unknown" as const, error: undefined };
    logFailure("sessions", `could not end ${id} (${detail})`, error);
    recordFailedTerminalEnd(state.db, id, access.ownerId, { detail, sessionOwnerId });
    return c.json(
      {
        error: "Session not ended",
        reason: "session_stop_failed",
        message: SESSION_STOP_FAILED_SENTENCE,
        detail,
      },
      503,
    );
  });

  // The answer to a "needs you" card (design
  // docs/plans/2026-12-12-needs-you-card-design.md, section 5). Authorised
  // exactly like typing into the terminal (terminal.write, with its audit
  // row), rate limited, and answered only after a fresh capture shows the
  // same question the page drew (needs-you-answer.ts). Writes the bytes of
  // one choice, or Esc, and nothing else.
  app.post("/api/terminals/:id/needs-you", async (c) => {
    const actor = getCurrentActor(c);
    const id = c.req.param("id");
    const term = terminals.get(id);
    if (!term) return c.json({ error: "Terminal not found" }, 404);
    if (
      crossesE2ERunNamespaceForRequest({
        actorId: actor.id,
        resourceOwnerId: term.ownerId,
        requestUrl: c.req.url,
        env: process.env,
      })
    ) {
      return c.json({ error: "Terminal not found" }, 404);
    }
    const access = await requireTerminalSessionAccess({
      actor,
      term,
      capability: "terminal.write",
    });
    if (!access.ok) {
      return c.json(
        foundationGateJson({
          ...access,
          capability: "terminal.write",
          resourceType: "terminal",
          resourceId: id,
        }),
        access.status,
      );
    }
    const state = await getFoundationState();
    const audit = (
      decision: "allow" | "deny",
      reason: string,
      data: Record<string, unknown>,
    ) =>
      writeAuditEvent(state.db, {
        actorUserId: access.ownerId,
        action: "terminal.answer",
        resourceType: "terminal",
        resourceId: id,
        decision,
        reason,
        data,
      });
    if (needsYouAnswerLimiter.canCreate(access.ownerId) !== "ok") {
      audit("deny", "rate_limited", {});
      return c.json(
        {
          error: "Too many answers",
          message:
            "You sent many answers in a few seconds. Wait a moment, then try again.",
        },
        429,
      );
    }
    needsYouAnswerLimiter.record(access.ownerId);
    const request = parseNeedsYouAnswer(await readJsonObjectBody(c.req));
    if (!request) {
      audit("deny", "invalid_answer", {});
      return c.json(
        { error: "Invalid answer", reason: "invalid_answer" },
        400,
      );
    }
    term.needsYouAnswer ??= createNeedsYouAnswerState();
    const sessionName = term.sessionName;
    const outcome = await answerNeedsYou(
      request,
      {
        now: () => Date.now(),
        // The same visible capture the screen rules take, through the
        // terminal's own backend (the person's account under isolation).
        capture: async () =>
          sessionName && terminals.get(id) === term
            ? (term.backend ?? terminalBackend).captureVisible(sessionName)
            : null,
        context: (screen) => {
          const result =
            term.agentName === "claude" || term.agentName === "codex"
              ? evaluateAgentScreen(term.agentName, {
                  screen,
                  title: term.agentOscTitle,
                  progress: term.agentOscProgress,
                })
              : { state: "unknown", ruleId: "" };
          return needsYouContext(term, result);
        },
        write: (bytes) => deliverTerminalInput(term, bytes, true),
        // This capture is newer than the one the last evaluation read: a
        // question that is gone stops being sent with the terminal list.
        seen: (card) => {
          if (terminals.get(id) !== term) return;
          const changed =
            (card?.fingerprint ?? null) !==
            (term.needsYouCard?.fingerprint ?? null);
          term.needsYouCard = card;
          // Other pages of this person still show the older card.
          if (changed) agentsChangedCoalescer.notify(term.ownerId);
        },
      },
      term.needsYouAnswer,
    ).catch((err) => {
      logFailure("needs-you", `answer failed for ${id}`, err);
      return { status: 503 as const, reason: "screen_unreadable" as const, card: null };
    });
    audit(outcome.status === 200 ? "allow" : "deny", outcome.reason, {
      choice: request.choice,
      form: outcome.card?.form ?? null,
    });
    if (outcome.status === 200) {
      return c.json({ ok: true, choice: request.choice });
    }
    const card = outcome.card
      ? needsYouPayload({
          card: outcome.card,
          agentName: term.agentName,
          status: "blocked",
          mayViewScreen: mayViewTerminalScreen(state, term, access.ownerId),
        })
      : null;
    return c.json(
      {
        error: "The answer was not sent",
        reason: outcome.reason,
        needsYou: card,
      },
      outcome.status,
    );
  });

  // Resize terminal - now with proper PTY resize support via Bun.Terminal
  app.post("/api/terminals/:id/resize", async (c) => {
    const actor = getCurrentActor(c);
    const id = c.req.param("id");
    const term = terminals.get(id);
    if (!term) {
      return c.json({ error: "Terminal not found" }, 404);
    }
    if (
      crossesE2ERunNamespaceForRequest({
        actorId: actor.id,
        resourceOwnerId: term.ownerId,
        requestUrl: c.req.url,
        env: process.env,
      })
    ) {
      return c.json({ error: "Terminal not found" }, 404);
    }
    const access = await requireTerminalSessionAccess({
      actor,
      term,
      capability: "terminal.manage",
    });
    if (!access.ok) {
      return c.json(foundationGateJson(access), access.status);
    }

    const body = await readJsonObjectBody(c.req);
    const { cols, rows } = resolveTerminalSize(body?.cols, body?.rows);
    term.cols = cols;
    term.rows = rows;

    // Resize the PTY (SIGWINCH) and the tmux window, serialized per terminal.
    if (!(await requestTerminalResize(term, cols, rows))) {
      return c.json(
        {
          error: "Resize failed",
          message:
            "The server could not confirm that the terminal took the new size.",
        },
        502,
      );
    }
    debug(`Terminal ${id} resized to ${cols}x${rows}`);

    return c.json({ ok: true, cols, rows });
  });

  // Browse directories (for directory picker)
  app.get("/api/browse", async (c) => {
    const requestedPath = c.req.query("path") || process.env.HOME || "/";
    const includeFiles = c.req.query("files") === "true";

    // B4: resolve the execution context (legacy vs mapped-user broker vs deny).
    const execCtx = await resolveExecFsContext(c, "files");
    if (!execCtx.ok) {
      return c.json(execCtx.body, { status: execCtx.status as any });
    }
    const fx = getFsExecutor(execCtx.ctx);

    // Default root: brokered actors default to their OWN granted (home) root, not
    // the service account's HOME (Codex integrated #6); legacy keeps the
    // realpath'd allowlist fallback exactly as before.
    const fallbackPath =
      execCtx.ctx.kind === "brokered"
        ? (await brokeredDefaultRoot(c)) || requestedPath
        : await getDefaultBrowseRoot();

    let scoped = await resolveScopedFsPath(c, execCtx.ctx, requestedPath);
    let fellBack = false;
    if (!scoped.ok) {
      // Legacy fell back to the default browse root ONLY for an out-of-root /
      // missing path (no_matching_root) — an actual capability/auth denial must
      // propagate, not be masked by a fallback (Codex integrated #5).
      if (scoped.body?.reason !== "no_matching_root") {
        return c.json(scoped.body, { status: scoped.status as any });
      }
      const fb = await resolveScopedFsPath(c, execCtx.ctx, fallbackPath);
      if (!fb.ok) return c.json(scoped.body, { status: scoped.status as any });
      scoped = fb;
      fellBack = requestedPath !== fallbackPath;
    }
    // Under per-user isolation the list is a root helper call
    // (services/slow-answers.ts).
    allowSlowAnswer(c, "GET /api/browse");

    const readDirectory = async (
      root: string,
      relPath: string,
      displayPath: string,
    ) => {
      const entries = await fx.list(root, relPath);
      const dirs = entries
        .filter((e) => e.kind === "dir" && !e.name.startsWith("."))
        .map((e) => e.name)
        .sort();

      const result: {
        path: string;
        dirs: string[];
        files?: { name: string; size: number }[];
        fallback?: boolean;
      } = { path: displayPath, dirs };

      if (includeFiles) {
        result.files = entries
          .filter((e) => e.kind === "file" && !e.name.startsWith("."))
          .map((e) => ({ name: e.name, size: e.size }))
          .sort((a, b) => a.name.localeCompare(b.name));
      }

      if (fellBack) {
        result.fallback = true;
      }

      return result;
    };

    const displayPath = pathInRoot(scoped.root, scoped.relPath);
    try {
      return c.json(
        await readDirectory(scoped.root, scoped.relPath, displayPath),
      );
    } catch (err: unknown) {
      const error = err as { code?: string };
      const missing =
        error.code === "ENOENT" ||
        (err instanceof FsExecError && err.code === "not_found");
      if (missing && !fellBack) {
        const fb = await resolveScopedFsPath(c, execCtx.ctx, fallbackPath);
        if (fb.ok) {
          fellBack = true;
          const fbDisplay = pathInRoot(fb.root, fb.relPath);
          return c.json(await readDirectory(fb.root, fb.relPath, fbDisplay));
        }
      }
      if (err instanceof FsExecError)
        return fsErrorResponse(c, err, "Cannot read directory");
      return c.json({ error: "Cannot read directory" }, 400);
    }
  });

  // POST /api/files/search — bounded recursive content search (grep) scoped to
  // an allowed root. The single most security-critical slice-7 surface; do NOT
  // weaken the gating/bounds below without a security review.
  //
  // Threat model + DECISIONS (slice 7):
  //  - cwd is realpath-resolved + allowed-root-gated (resolveAllowedPath); the
  //    REALPATH is the grep start dir so a symlinked root can't escape.
  //  - grep -r (lowercase) does NOT follow symlinks found during recursion, so a
  //    symlink placed inside the root pointing outside is never traversed.
  //  - SERVER-AUTHORITATIVE post-filter: every returned match path is
  //    realpath-resolved + allowed-root-gated again (closes TOCTOU/symlink-swap
  //    surfacing a file outside the roots) and re-checked against the secret
  //    policy in server code (grep --exclude is only a perf first-pass).
  //  - secret-shaped files are excluded by default via a case-insensitive
  //    server-side policy (isSecretSearchMatch), no client flag to disable.
  //  - grep is invoked by ABSOLUTE path (resolved at module load) with a
  //    sanitized PATH so a planted ./grep on the search root can't run.
  //  - output is NUL-delimited (-Z) so a newline-in-filename can't forge result
  //    framing; the path is parsed on \0, the line number on the first colon.
  //  - literal-by-default (-F); regex is opt-in (-E).
  //  - query never reaches a shell (argv-style Bun.spawn) and is passed via -e so
  //    a leading dash can't be argv-flag-smuggled.
  //  - the raw query text and cwd are NEVER audited (they can contain secrets);
  //    only queryLength/regex/matchCount/truncated are logged on allow.
  app.post("/api/files/search", async (c) => {
    const actor = getCurrentActor(c);
    const personId = auditPersonId(await getFoundationState(), actor);
    const body = (await readJsonObjectBody(c.req)) as {
      cwd?: unknown;
      query?: unknown;
      regex?: unknown;
      maxResults?: unknown;
      requestId?: unknown;
    };

    // Normalize requestId: accept only a finite number or a short string
    // (echoed back for client staleness matching); default to 0 otherwise so a
    // hostile/oversized value can't bloat the response.
    let requestId: number | string = 0;
    if (typeof body.requestId === "number" && Number.isFinite(body.requestId)) {
      requestId = body.requestId;
    } else if (
      typeof body.requestId === "string" &&
      body.requestId.length <= 64
    ) {
      requestId = body.requestId;
    }

    const regex = Boolean(body.regex);
    const rawQuery = typeof body.query === "string" ? body.query : "";
    const requestedCwd = typeof body.cwd === "string" ? body.cwd : "";

    // ── Validation / bounds ──────────────────────────────────────────────────
    // Bound cwd before any work — it is unbounded user input and is written to
    // the deny audit row, so cap it to avoid response/audit bloat on hostile
    // requests.
    const SEARCH_MAX_CWD_LEN = 4096;
    if (requestedCwd.length > SEARCH_MAX_CWD_LEN) {
      return c.json({ error: "cwd too long", requestId }, 400);
    }

    const query = rawQuery.trim();
    if (!query) {
      return c.json({ error: "Empty query", requestId }, 400);
    }
    if (rawQuery.length > SEARCH_MAX_QUERY_LEN) {
      return c.json({ error: "Query too long", requestId }, 400);
    }
    // grep gets the query as an argument, which cannot hold a NUL character.
    if (rawQuery.includes("\0")) {
      return c.json({ error: "Query holds a NUL character", requestId }, 400);
    }

    let maxResults = SEARCH_DEFAULT_MAX_RESULTS;
    if (
      typeof body.maxResults === "number" &&
      Number.isFinite(body.maxResults)
    ) {
      maxResults = Math.max(
        1,
        Math.min(SEARCH_MAX_RESULTS, Math.floor(body.maxResults)),
      );
    }

    // ── Exec-context gate FIRST (D4 — search v2 wires the `search` broker
    // profile; same mechanism as /api/git/* and /api/files/* via
    // resolveExecFsContext). Legacy ⇒ falls through to the byte-identical path
    // below. Brokered ⇒ a mapped-uid grep run via the broker (not a flat deny
    // anymore). Anything else ⇒ resolveExecFsContext's own audited 403.
    const execCtx = await resolveExecFsContext(c, "search");
    if (!execCtx.ok) {
      return c.json(
        { ...execCtx.body, requestId },
        { status: execCtx.status as any },
      );
    }

    if (execCtx.ctx.kind === "brokered") {
      const scoped = await resolveScopedFsPath(c, execCtx.ctx, requestedCwd);
      if (!scoped.ok) {
        const state = await getFoundationState();
        writeAuditEvent(state.db, {
          actorUserId: personId,
          action: "files.search",
          resourceType: "root",
          decision: "deny",
          reason: String(
            (scoped.body as Record<string, unknown>)?.reason ||
              "forbidden_root",
          ),
          data: {},
        });
        return c.json(
          { ...scoped.body, requestId },
          { status: scoped.status as any },
        );
      }

      let matches: ScopedSearchMatch[] = [];
      let truncated = false;
      try {
        const result = await runBrokeredScopedSearch({
          ctx: execCtx.ctx,
          root: scoped.root,
          reldir: scoped.relPath,
          query,
          regex,
          maxResults,
        });
        matches = result.matches;
        truncated = result.truncated;
      } catch (err) {
        if (err instanceof FsExecError && err.code === "isolation_busy") {
          return c.json(
            { error: "Too many concurrent searches", requestId },
            429,
          );
        }
        if (err instanceof FsExecError && err.code === "cwd_link_untrusted") {
          return c.json(
            {
              error: "Search refused",
              reason: BROKER_LINK_UNTRUSTED_REASON,
              message: BROKER_LINK_UNTRUSTED_MESSAGE,
              requestId,
            },
            403,
          );
        }
        throw err;
      }

      const state = await getFoundationState();
      writeAuditEvent(state.db, {
        actorUserId: personId,
        action: "files.search",
        resourceType: "root",
        resourceId: scoped.rootId || scoped.root,
        decision: "allow",
        // DECISION: never log the raw query (it can contain secrets).
        data: {
          queryLength: query.length,
          regex,
          matchCount: matches.length,
          truncated,
          brokered: true,
        },
      });

      return c.json({ matches, truncated, requestId });
    }

    // ── LEGACY (byte-identical) — gating: realpath-resolve cwd to an allowed
    // root ────────────────────────────────────────────────────────────────────
    const resolvedRoot = await resolveAllowedPath(requestedCwd);
    if (!resolvedRoot) {
      const state = await getFoundationState();
      writeAuditEvent(state.db, {
        actorUserId: personId,
        action: "files.search",
        resourceType: "root",
        decision: "deny",
        reason: "forbidden_root",
        data: { cwd: requestedCwd },
      });
      return c.json(
        {
          error: "Forbidden search root",
          reason: "forbidden_root",
          ...forbiddenRootDetail({
            path: requestedCwd,
            subject: "search",
            mayBeMissing: await rejectedPathMayBeMissingForRoots(requestedCwd),
          }),
          requestId,
        },
        403,
      );
    }

    const fileAccess = await requireFileAccess(c, resolvedRoot);
    if (!fileAccess.ok) {
      // Attribute the denial to THIS endpoint in the audit trail (in addition
      // to whatever requireFileAccess logs internally). Never log the raw query
      // or cwd here — reason only, empty data.
      const state = await getFoundationState();
      writeAuditEvent(state.db, {
        actorUserId: personId,
        action: "files.search",
        resourceType: "root",
        decision: "deny",
        reason: "file_access_denied",
        data: {},
      });
      return c.json(
        { ...fileAccess.body, requestId },
        { status: fileAccess.status as any },
      );
    }

    // grep starts in this folder; a plain file cannot be started in.
    const folderStat = await stat(resolvedRoot).catch(() => null);
    if (folderStat && !folderStat.isDirectory()) {
      return c.json(
        { error: `${requestedCwd} is a file, not a folder`, requestId },
        400,
      );
    }

    // ── Run the bounded grep (argv-style, no shell) ──────────────────────────
    const {
      matches,
      truncated,
      superseded,
      secretFilesLeftOut,
      secretCountComplete,
      invalidPattern,
    } = await runScopedSearch({
        ownerId: actor.id,
        root: resolvedRoot,
        query,
        regex,
        maxResults,
      });
    if (invalidPattern !== null) {
      return c.json(
        { ...invalidSearchPatternBody(invalidPattern, regex), requestId },
        400,
      );
    }

    const state = await getFoundationState();
    const rootId = resolveFoundationRootIdForPath(state, resolvedRoot);
    writeAuditEvent(state.db, {
      actorUserId: personId,
      action: "files.search",
      resourceType: "root",
      resourceId: rootId || resolvedRoot,
      decision: "allow",
      // DECISION: never log the raw query (it can contain secrets being hunted).
      data: {
        queryLength: query.length,
        regex,
        matchCount: matches.length,
        truncated,
      },
    });

    return c.json({
      matches,
      truncated,
      superseded,
      // A count and a reason only, never the names of the files left out.
      // The count gives no new access: the secret-name rule binds only search
      // and replace, so the same grant can already open those files.
      leftOut: {
        count: secretFilesLeftOut,
        reason: SECRET_NAME_LEFT_OUT_REASON,
        complete: secretCountComplete,
      },
      requestId,
    });
  });

  // GET /api/files/tree — bounded recursive FILE enumeration scoped to an
  // allowed root, feeding the palette's quick-open (Ctrl+P) fuzzy finder.
  // Legacy-only surface for slice D1: not brokered, so under OS isolation it
  // denies exactly like /api/files/search (brokerizing the walk is a
  // documented fast-follow, not this slice). Gate order mirrors search:
  // denyIfOsIsolationPending FIRST (isolation must be checked before the
  // filesystem is even realpath-resolved, else the deny would depend on host
  // permissions rather than being unconditional) → resolveAllowedPath
  // (realpath + allowlist) → requireFileAccess (capability gate). Every deny
  // is audited; the allow row logs COUNTS ONLY (no paths, no query — nothing
  // sensitive to leak into the audit log for a listing endpoint).
  app.get("/api/files/tree", async (c) => {
    const personId = auditPersonId(await getFoundationState(), getCurrentActor(c));
    const requestedCwd = c.req.query("cwd") || "";

    const TREE_MAX_CWD_LEN = 4096;
    if (requestedCwd.length > TREE_MAX_CWD_LEN) {
      return c.json({ error: "cwd too long" }, 400);
    }

    const treeIsolationDeny = await denyIfOsIsolationPending(c, "files_tree");
    if (treeIsolationDeny) {
      return c.json(treeIsolationDeny.body, {
        status: treeIsolationDeny.status as any,
      });
    }

    const resolvedRoot = await resolveAllowedPath(requestedCwd);
    if (!resolvedRoot) {
      const state = await getFoundationState();
      writeAuditEvent(state.db, {
        actorUserId: personId,
        action: "files.tree",
        resourceType: "root",
        decision: "deny",
        reason: "forbidden_root",
        data: { cwd: requestedCwd },
      });
      return c.json(
        {
          error: "Forbidden search root",
          reason: "forbidden_root",
          ...forbiddenRootDetail({
            path: requestedCwd,
            subject: "search",
            mayBeMissing: await rejectedPathMayBeMissingForRoots(requestedCwd),
          }),
        },
        403,
      );
    }

    const fileAccess = await requireFileAccess(c, resolvedRoot);
    if (!fileAccess.ok) {
      const state = await getFoundationState();
      writeAuditEvent(state.db, {
        actorUserId: personId,
        action: "files.tree",
        resourceType: "root",
        decision: "deny",
        reason: "file_access_denied",
        data: {},
      });
      return c.json(fileAccess.body, { status: fileAccess.status as any });
    }

    const scope = await resolveQuickOpenScope(c, resolvedRoot);
    const { files, truncated } =
      scope.kind === "git"
        ? await listGitScopedFiles(scope.root)
        : await walkScopedFileTree(scope.root, {
            maxDepth: scope.kind === "home" ? 0 : TREE_MAX_DEPTH,
          });

    const state = await getFoundationState();
    const rootId = resolveFoundationRootIdForPath(state, scope.root);
    writeAuditEvent(state.db, {
      actorUserId: personId,
      action: "files.tree",
      resourceType: "root",
      resourceId: rootId || scope.root,
      decision: "allow",
      // DECISION (mirrors files.search): counts only, never the paths.
      data: { fileCount: files.length, truncated, scope: scope.kind },
    });

    return c.json({ files, truncated, scope });
  });

  // Downloads share a bounded per-actor/global budget with uploads.
  app.get("/api/files/download", async (c) => {
    const requestedPath = c.req.query("path");
    if (!requestedPath) return c.json({ error: "Path required" }, 400);
    const execCtx = await resolveExecFsContext(c, "files");
    if (!execCtx.ok)
      return c.json(execCtx.body, { status: execCtx.status as any });
    const scoped = await resolveScopedFsPath(c, execCtx.ctx, requestedPath);
    if (!scoped.ok)
      return c.json(scoped.body, { status: scoped.status as any });
    let release: (() => void) | undefined;
    try {
      // The framework answers HEAD by running this route and dropping the
      // body unread, so a stream made for it would hold its slot and the open
      // file until the idle timer. HEAD is answered from the file's size: no
      // slot, no stream. Under per-user isolation the root helper is asked for
      // the size only, so a file the person's account may see but not read is
      // refused by the GET alone.
      if (c.req.method === "HEAD") {
        allowSlowAnswer(c, "GET /api/files/download");
        if (execCtx.ctx.kind === "legacy")
          return await legacyDownloadHead(scoped.root, scoped.relPath);
        const { kind, size } = await getFsExecutor(execCtx.ctx).statPath(
          scoped.root,
          scoped.relPath,
        );
        if (kind !== "file")
          throw new FsExecError("not_regular", "not a regular file");
        if (size > EDITOR_MAX_FILE_BYTES)
          throw new FsExecError("too_large", "file too large");
        return new Response(null, {
          headers: downloadHeaders(basename(scoped.relPath), size),
        });
      }
      release = transferBudget.acquire(getCurrentUser(c).ownerId);
      // Only once the transfer slot is held (a full budget answers 429):
      // under per-user isolation the file is read whole through the root
      // helper before the first byte (services/slow-answers.ts).
      allowSlowAnswer(c, "GET /api/files/download");
      if (execCtx.ctx.kind === "legacy") {
        const response = await streamLegacyDownload(
          scoped.root,
          scoped.relPath,
          c.req.raw.signal,
          release,
        );
        release = undefined; // stream EOF/cancel owns the descriptor and budget
        return response;
      }
      // The broker protocol remains capped at the existing editor limit.
      const { content } = await getFsExecutor(execCtx.ctx).read(
        scoped.root,
        scoped.relPath,
        EDITOR_MAX_FILE_BYTES,
      );
      return new Response(new Uint8Array(content), {
        headers: downloadHeaders(
          basename(scoped.relPath || scoped.root),
          content.length,
        ),
      });
    } catch (error) {
      if (error instanceof TransferError)
        return c.json({ error: error.message }, error.status);
      if (error instanceof FsExecError)
        return fsErrorResponse(c, error, "Cannot read file");
      return c.json({ error: "Cannot read file" }, 400);
    } finally {
      release?.();
    }
  });

  // File content for the in-browser editor: GET returns text + mtime, PUT
  // saves atomically (tmp + rename) with an optimistic-concurrency check on
  // expectedMtimeMs so two editors can't silently clobber each other. One
  // limit (2 MiB): the root helper's file protocol carries at most this much,
  // so the editor, the brokered download and the upload under isolation all
  // read it from services/isolation-surfaces.ts.
  const EDITOR_MAX_FILE_BYTES = ISOLATION_UPLOAD_MAX_BYTES;

  app.get("/api/files/content", async (c) => {
    const requestedPath = c.req.query("path");
    if (!requestedPath) {
      return c.json({ error: "Path required" }, 400);
    }
    const execCtx = await resolveExecFsContext(c, "files");
    if (!execCtx.ok) {
      return c.json(execCtx.body, { status: execCtx.status as any });
    }
    const scoped = await resolveScopedFsPath(c, execCtx.ctx, requestedPath, {
      sayMissing: true,
    });
    if (!scoped.ok)
      return c.json(scoped.body, { status: scoped.status as any });
    // Under per-user isolation the stat and the read are two root helper
    // calls (services/slow-answers.ts).
    allowSlowAnswer(c, "GET /api/files/content");
    const fx = getFsExecutor(execCtx.ctx);

    try {
      const fileStat = await fx.statPath(scoped.root, scoped.relPath);
      if (fileStat.kind !== "file") {
        return c.json({ error: "Not a file" }, 400);
      }
      if (fileStat.size > EDITOR_MAX_FILE_BYTES) {
        return c.json(
          { error: "File too large to edit", maxBytes: EDITOR_MAX_FILE_BYTES },
          413,
        );
      }
      const { content: data } = await fx.read(
        scoped.root,
        scoped.relPath,
        EDITOR_MAX_FILE_BYTES,
      );
      if (data.includes(0)) {
        return c.json({ error: "Binary file cannot be edited" }, 415);
      }
      // The editor works on a UTF-8 string and saves it back as UTF-8, so a
      // file that does not survive that round trip (Latin-1, Windows-1250)
      // would have every non-UTF-8 byte rewritten on save. Same gate as
      // replace-in-files.
      if (!utf8RoundTrips(data)) {
        return c.json(
          {
            error: "File is not UTF-8 text and cannot be edited here",
            reason: "not_utf8",
          },
          415,
        );
      }
      return c.json({
        path: pathInRoot(scoped.root, scoped.relPath),
        content: data.toString("utf8"),
        mtimeMs: fileStat.mtimeMs,
        size: fileStat.size,
        // Of the exact bytes above: "keep mine" sends it back so the server
        // can tell this version from another with the same time and size.
        sha256: sha256Hex(data),
      });
    } catch (err) {
      if (err instanceof FsExecError)
        return fsErrorResponse(c, err, "Cannot read file");
      return c.json({ error: "Cannot read file" }, 400);
    }
  });

  app.put("/api/files/content", async (c) => {
    const body = await readJsonObjectBody(c.req);
    const requestedPath = typeof body.path === "string" ? body.path : "";
    const content = typeof body.content === "string" ? body.content : null;
    if (!requestedPath || content === null) {
      return c.json({ error: "path and content required" }, 400);
    }
    // A name the file system cannot take is refused before anything else,
    // in both execution contexts (services/file-names.ts).
    if (pathTooLong(requestedPath))
      return c.json({ ...NAME_TOO_LONG_ANSWER }, 400);
    if (Buffer.byteLength(content, "utf8") > EDITOR_MAX_FILE_BYTES) {
      return c.json(
        { error: "Content too large", maxBytes: EDITOR_MAX_FILE_BYTES },
        413,
      );
    }
    const execCtx = await resolveExecFsContext(c, "files");
    if (!execCtx.ok) {
      return c.json(execCtx.body, { status: execCtx.status as any });
    }
    const scoped = await resolveScopedFsPath(c, execCtx.ctx, requestedPath, {
      allowMissing: true,
    });
    if (!scoped.ok)
      return c.json(scoped.body, { status: scoped.status as any });
    const fx = getFsExecutor(execCtx.ctx);
    const displayPath = pathInRoot(scoped.root, scoped.relPath);

    try {
      // "Keep mine" after a save conflict (audit R6): the version on disk
      // that the person was shown (expectedMtimeMs is its time) goes to the
      // Trash first, then the editor's text is created in its place. A disk
      // that changed again is the usual conflict; a failed move saves
      // nothing. Under per-user isolation both steps run as the person.
      if (body.diskVersionToTrash === true) {
        const expected = Number(body.expectedMtimeMs);
        if (!Number.isFinite(expected) || body.createOnly === true)
          return c.json(
            {
              error:
                "diskVersionToTrash needs the expectedMtimeMs of the version on disk",
              reason: "bad_request",
            },
            400,
          );
        const expectedSize = Number.isFinite(Number(body.expectedSize))
          ? Number(body.expectedSize)
          : null;
        // The SHA-256 of the exact bytes the page was shown (the read answer
        // carries it). Older pages do not send it; then time and size decide.
        const expectedSha256 =
          typeof body.expectedSha256 === "string" &&
          /^[0-9a-f]{64}$/.test(body.expectedSha256)
            ? body.expectedSha256
            : null;
        const state = await getFoundationState();
        const binding: FileTrashBinding = {
          actorId: resolveCanonicalOwnerId(state, getCurrentActor(c)).ownerId,
          rootId: scoped.rootId,
          root: scoped.root,
          fsContext: execCtx.ctx,
        };
        // Unrelated cleanup first, so nothing runs between the move and the
        // check of what was moved.
        await purgeExpiredTrashItems(state.db, binding, { limit: 10 }).catch(
          () => {},
        );
        // Move the version on disk into the Trash, then check that what was
        // moved is the version the person was shown (time, and size when the
        // page sent it); only then create the editor's text (swapThroughTrash).
        let outcome: SwapOutcome;
        try {
          outcome = await swapThroughTrash(
            state.db,
            binding,
            scoped.relPath,
            (moved) =>
              moved.kind === "file" &&
              moved.mtimeMs === expected &&
              (expectedSize === null || moved.size === expectedSize) &&
              (expectedSha256 === null ||
                (moved.content === null
                  ? moved.size > EDITOR_MAX_FILE_BYTES
                  : sha256Hex(moved.content) === expectedSha256))
                ? { write: Buffer.from(content, "utf8"), mode: moved.mode }
                : { refuse: "mtime_conflict" },
            { readMaxBytes: expectedSha256 ? EDITOR_MAX_FILE_BYTES : 0 },
          );
        } catch (err) {
          debug("keep mine: the version on disk was not moved to the Trash:", err);
          return c.json(
            {
              error:
                "The version on disk could not be moved to the Trash, so your version was not saved. Your text is still in the editor.",
              reason: "save_trash_failed",
              ...trashErrorDetail(err),
            },
            409,
          );
        }
        if (outcome.kind === "missing")
          return c.json(
            { error: "File no longer exists", reason: "mtime_conflict" },
            409,
          );
        // Not a regular file any more: nothing was moved, so the answer is
        // that of a refusal whose version is back in its place.
        if (outcome.kind === "not_a_file")
          return c.json(
            {
              error: "File changed on disk since it was opened",
              reason: "mtime_conflict",
            },
            409,
          );
        if (outcome.kind === "refused")
          return c.json(
            {
              error: outcome.restored
                ? "File changed on disk since it was opened"
                : "File changed on disk since it was opened. That version is in the Trash, because a new file has the name now.",
              reason: "mtime_conflict",
              ...(outcome.restored ? {} : { trashItemId: outcome.item.id }),
            },
            409,
          );
        writeAuditEvent(state.db, {
          actorUserId: binding.actorId,
          action: "file.trash",
          resourceType: "root",
          resourceId: scoped.rootId,
          decision: "allow",
          reason: "editor_keep_mine",
          data: { itemId: outcome.item.id },
        });
        if (outcome.kind === "appeared")
          return c.json(
            {
              error:
                "Another version of the file appeared while saving. The version you were shown is in the Trash; your text is still in the editor.",
              reason: "mtime_conflict",
              trashItemId: outcome.item.id,
            },
            409,
          );
        if (outcome.kind === "create_failed")
          return c.json(
            {
              error: outcome.restored
                ? "Your version could not be saved; the version on disk is back in its place. Your text is still in the editor."
                : "Your version could not be saved, and the version on disk could not be put back: it is in the Trash. Your text is still in the editor.",
              reason: "save_create_failed",
              restored: outcome.restored,
              trashItemId: outcome.item.id,
            },
            409,
          );
        const kept = await fx.statPath(scoped.root, scoped.relPath);
        writeAuditEvent(state.db, {
          actorUserId: binding.actorId,
          action: "file.write",
          resourceType: "root",
          decision: "allow",
          reason: "editor_save_keep_mine",
          data: { path: displayPath, bytes: kept.size, brokered: fx.brokered },
        });
        return c.json({
          ok: true,
          path: displayPath,
          mtimeMs: kept.mtimeMs,
          trashItemId: outcome.item.id,
        });
      }

      const expectedMtimeMs = Number(body.expectedMtimeMs);
      if (Number.isFinite(expectedMtimeMs)) {
        try {
          const current = await fx.statPath(scoped.root, scoped.relPath);
          if (current.mtimeMs !== expectedMtimeMs) {
            return c.json(
              {
                error: "File changed on disk since it was opened",
                reason: "mtime_conflict",
                mtimeMs: current.mtimeMs,
              },
              409,
            );
          }
        } catch {
          // File vanished — treat as conflict so the user re-decides.
          return c.json(
            { error: "File no longer exists", reason: "mtime_conflict" },
            409,
          );
        }
      }

      if (body.createOnly === true)
        await fx.create(
          scoped.root,
          scoped.relPath,
          Buffer.from(content, "utf8"),
        );
      else
        await fx.write(
          scoped.root,
          scoped.relPath,
          Buffer.from(content, "utf8"),
        );
      const saved = await fx.statPath(scoped.root, scoped.relPath);

      const state = await getFoundationState();
      writeAuditEvent(state.db, {
        actorUserId: auditPersonId(state, getCurrentActor(c)),
        action: "file.write",
        resourceType: "root",
        decision: "allow",
        reason: "editor_save",
        data: { path: displayPath, bytes: saved.size, brokered: fx.brokered },
      });

      return c.json({ ok: true, path: displayPath, mtimeMs: saved.mtimeMs });
    } catch (err) {
      if (err instanceof FsExecError && err.code === "exists")
        return c.json({ error: "File already exists" }, 409);
      if (err instanceof FsExecError || isNameTooLongError(err))
        return fsErrorResponse(c, err, "Cannot write file");
      return c.json({ error: "Cannot write file", message: String(err) }, 500);
    }
  });

  // POST /api/files/replace — literal-only replace-in-files (D4). Preview
  // never writes; apply is token+nonce gated. See buildReplacePreview /
  // applyReplace above for the full threat model + invariants.
  app.post("/api/files/replace", async (c) => {
    const actor = getCurrentActor(c);
    const personId = auditPersonId(await getFoundationState(), actor);
    const body = (await readJsonObjectBody(c.req)) as {
      cwd?: unknown;
      query?: unknown;
      replacement?: unknown;
      regex?: unknown;
      paths?: unknown;
      preview?: unknown;
      previewToken?: unknown;
      files?: unknown;
    };

    // LITERAL-ONLY in v1 (Codex F2, HIGH): regex stays search-only.
    if (body.regex === true) {
      return c.json(
        {
          error: "regex is not supported for replace",
          reason: "regex_not_supported",
        },
        400,
      );
    }

    const requestedCwd = typeof body.cwd === "string" ? body.cwd : "";
    const rawQuery = typeof body.query === "string" ? body.query : "";
    if (typeof body.replacement !== "string") {
      return c.json({ error: "replacement (string) required" }, 400);
    }
    const replacement = body.replacement;

    const REPLACE_MAX_CWD_LEN = 4096;
    if (requestedCwd.length > REPLACE_MAX_CWD_LEN) {
      return c.json({ error: "cwd too long" }, 400);
    }
    // NOTE: unlike search, the query is NOT trimmed for matching — a literal
    // replace must match the exact string the user typed (leading/trailing
    // whitespace is significant). Only the emptiness/length CHECK uses a
    // trimmed view.
    if (!rawQuery.trim()) {
      return c.json({ error: "Empty query" }, 400);
    }
    if (rawQuery.length > SEARCH_MAX_QUERY_LEN) {
      return c.json({ error: "Query too long" }, 400);
    }
    // grep gets the query as an argument, which cannot hold a NUL character.
    if (rawQuery.includes("\0")) {
      return c.json({ error: "Query holds a NUL character" }, 400);
    }
    if (replacement.length > SEARCH_MAX_QUERY_LEN) {
      return c.json({ error: "Replacement too long" }, 400);
    }
    const query = rawQuery;

    const execCtx = await resolveExecFsContext(c, "files_replace");
    if (!execCtx.ok) {
      return c.json(execCtx.body, { status: execCtx.status as any });
    }

    const scoped = await resolveScopedFsPath(c, execCtx.ctx, requestedCwd);
    if (!scoped.ok) {
      const state = await getFoundationState();
      writeAuditEvent(state.db, {
        actorUserId: personId,
        action: "files.replace",
        resourceType: "root",
        decision: "deny",
        reason: String(
          (scoped.body as Record<string, unknown>)?.reason || "forbidden_root",
        ),
        data: {},
      });
      return c.json(scoped.body, { status: scoped.status as any });
    }

    // As in the search: grep starts in this folder. Under per-user isolation
    // the root helper refuses a plain file there and the preview is empty.
    if (execCtx.ctx.kind === "legacy") {
      const folderStat = await stat(join(scoped.root, scoped.relPath)).catch(() => null);
      if (folderStat && !folderStat.isDirectory()) {
        return c.json({ error: `${requestedCwd} is a file, not a folder` }, 400);
      }
    }

    try {
      if (body.preview === true) {
        let explicitPaths: string[] | null = null;
        if (Array.isArray(body.paths)) {
          explicitPaths = body.paths.filter(
            (p): p is string => typeof p === "string",
          );
        }
        const result = await buildReplacePreview(
          execCtx.ctx,
          actor.id,
          scoped.root,
          scoped.relPath,
          query,
          replacement,
          explicitPaths,
        );
        return c.json(result.body, { status: result.status as any });
      }

      if (body.preview === false) {
        const state = await getFoundationState();
        const result = await applyReplace(
          execCtx.ctx,
          actor.id,
          personId,
          scoped.root,
          query,
          replacement,
          body.previewToken,
          body.files,
          {
            actorId: resolveCanonicalOwnerId(state, actor).ownerId,
            rootId: scoped.rootId,
            root: scoped.root,
            fsContext: execCtx.ctx,
          },
        );
        return c.json(result.body, { status: result.status as any });
      }
    } catch (err) {
      if (err instanceof FsExecError && err.code === "isolation_busy") {
        return c.json({ error: "Too many concurrent operations" }, 429);
      }
      if (err instanceof FsExecError && err.code === "cwd_link_untrusted") {
        return fsErrorResponse(c, err, "Replace refused");
      }
      throw err;
    }

    return c.json({ error: "preview must be true or false" }, 400);
  });

  // POST /api/files/replace/undo { id } — put back the files one replace
  // changed (audit R6). The id comes from the replace's answer (undo.id).
  app.post("/api/files/replace/undo", async (c) => {
    const body = await readJsonObjectBody(c.req);
    const id = typeof body.id === "string" ? body.id : "";
    if (!id)
      return c.json({ error: "Undo id required", reason: "bad_request" }, 400);
    const notFound = () =>
      c.json(
        {
          error: "There is nothing to undo for this replace.",
          reason: "undo_not_found",
        },
        404,
      );
    const state = await getFoundationState();
    const ownerOf = () =>
      resolveCanonicalOwnerId(state, getCurrentActor(c)).ownerId;
    // Another person's id (or none) answers as "not found", also while it runs.
    const first = getReplaceUndo(state.db, id);
    if (!first || first.actorId !== ownerOf()) return notFound();
    // No queue: a second Undo of the same replace while one runs is refused.
    if (replaceUndoRunning.has(id))
      return c.json(
        {
          error:
            "This replace is being undone right now. Wait a moment, then look at the files again.",
          reason: "undo_in_progress",
        },
        409,
      );
    replaceUndoRunning.add(id);
    try {
      // Everything is checked again here, inside the run, right before the
      // files are touched: the person, the account setup, the record's state,
      // and the root (its id and its path).
      const execCtx = await resolveExecFsContext(c, "files_replace");
      if (!execCtx.ok)
        return c.json(execCtx.body, { status: execCtx.status as any });
      const actorId = ownerOf();
      const record = getReplaceUndo(state.db, id);
      if (!record || record.actorId !== actorId) return notFound();
      if (record.execTag !== replaceExecTag(execCtx.ctx))
        return c.json(
          {
            error:
              "This replace was made under a different account setup, so it cannot be undone here.",
            reason: "undo_binding_changed",
          },
          403,
        );
      const allRestored = record.entries.every((e) => e.state === "restored");
      if (
        !allRestored &&
        (record.status === "closed" ||
          record.expiresAt <= new Date().toISOString())
      )
        return c.json(
          {
            error: `Undo is no longer available for this replace: earlier versions are kept for ${REPLACE_UNDO_KEEP_DAYS} days, and only for the latest replaces.`,
            reason: "undo_expired",
          },
          410,
        );
      const scoped = await resolveScopedFsPath(c, execCtx.ctx, record.rootPath);
      if (!scoped.ok)
        return c.json(scoped.body, { status: scoped.status as any });
      if (
        scoped.root !== record.rootPath ||
        scoped.relPath !== "" ||
        scoped.rootId !== record.rootId
      )
        return c.json(
          {
            error:
              "The folder this replace ran in is set up differently now, so it cannot be undone here.",
            reason: "undo_binding_changed",
          },
          403,
        );
      const keep: FileTrashBinding = {
        actorId,
        rootId: scoped.rootId,
        root: scoped.root,
        fsContext: execCtx.ctx,
      };
      let results: Awaited<ReturnType<typeof undoReplace>>;
      try {
        results = await undoReplace(execCtx.ctx, keep, scoped.root, record.entries);
      } catch (err) {
        if (err instanceof FsExecError && err.code === "isolation_busy")
          return c.json({ error: "Too many concurrent operations" }, 429);
        throw err;
      } finally {
        saveReplaceUndoEntries(state.db, id, record.entries);
      }
      const counts: Record<string, number> = {};
      for (const r of results) counts[r.state] = (counts[r.state] ?? 0) + 1;
      writeAuditEvent(state.db, {
        actorUserId: actorId,
        action: "files.replace.undo",
        resourceType: "root",
        resourceId: scoped.rootId || scoped.root,
        decision: "allow",
        reason: "undo",
        data: { brokered: execCtx.ctx.kind === "brokered", ...counts },
      });
      return c.json({ ok: true, results, counts });
    } finally {
      replaceUndoRunning.delete(id);
    }
  });

  // File upload
  app.post("/api/files/upload", async (c) => {
    const requestedPath = c.req.query("path");
    if (!requestedPath) {
      return c.json({ error: "Path required" }, 400);
    }
    const choice = parseUploadChoice(c.req.query("onExists"));
    if (!choice)
      return c.json(
        {
          error: 'onExists must be "keep_both" or "replace"',
          reason: "bad_request",
        },
        400,
      );
    // The decision that may refuse the upload: the person's file surface,
    // the folder's grant and that the target is a folder. None of it needs
    // the body, and it runs twice: before the body is read, so a refused
    // upload is answered at once and never held (the upload middleware), and
    // again once the body has arrived (up to 15 minutes later) and the form
    // is parsed and checked, right before the change is recorded and
    // written, so a grant taken away, a person disabled or a folder replaced
    // meanwhile is noticed. Everything that records or writes uses the second
    // decision, and so does the size limit; the first one only gives an early
    // size refusal before the bytes are copied. With
    // foundation grants each decision writes its own "allow" row of
    // file.access, so a successful upload has two such rows.
    const decide = async () => {
      const exec = await resolveExecFsContext(c, "files");
      if (!exec.ok)
        return {
          ok: false as const,
          refusal: c.json(exec.body, { status: exec.status as any }),
        };
      const target = await resolveScopedFsPath(c, exec.ctx, requestedPath);
      if (!target.ok)
        return {
          ok: false as const,
          refusal: c.json(target.body, { status: target.status as any }),
        };
      const executor = getFsExecutor(exec.ctx);
      const st = await executor.statPath(target.root, target.relPath);
      if (st.kind !== "dir")
        return {
          ok: false as const,
          refusal: c.json({ error: "Target must be a directory" }, 400),
        };
      return { ok: true as const, ctx: exec.ctx, scoped: target, fx: executor };
    };
    // Audit S5: the row is written right before the write (below).
    let uploadChange: PanelChange | null = null;

    try {
      const early = await decide();
      if (!early.ok) return early.refusal;
      const bodyRefusal = await readUploadBody(c);
      if (bodyRefusal) return bodyRefusal;

      // Parse multipart form data. A body that is not one (a broken
      // boundary, another content type) is the sender's mistake, not a
      // failed upload.
      let formData: FormData;
      try {
        formData = await c.req.formData();
      } catch {
        return c.json(
          {
            error: "The upload must be a multipart form with a file",
            reason: "bad_request",
          },
          400,
        );
      }
      const file = formData.get("file") as File | null;

      if (!(file instanceof File))
        return c.json({ error: "No file provided" }, 400);
      // Slice I12: under isolation the limit is the listed "upload"
      // surface's (the root helper's file protocol), and the refusal names
      // that surface so the page explains it. The limit follows the way the
      // write goes, which the last decision sets: the early decision only
      // gives a fast 413 before the bytes are copied, and the size is checked
      // again against the last decision's kind (it reads the database again,
      // so the kind may differ).
      const sizeRefusal = (kind: typeof early.ctx.kind, size: number) => {
        const brokeredUpload =
          kind === "brokered" ? isolationSurface("upload") : null;
        const uploadCap = brokeredUpload
          ? brokeredUpload.limitBytes
          : UPLOAD_MAX_BYTES;
        if (size <= uploadCap) return null;
        return c.json(
          {
            error: `File too large (max ${uploadCap / 1024 / 1024}MB)`,
            ...(brokeredUpload
              ? {
                  reason: brokeredUpload.reason,
                  surface: brokeredUpload.surface,
                  limitBytes: brokeredUpload.limitBytes,
                }
              : {}),
          },
          413,
        );
      };
      const earlyTooLarge = sizeRefusal(early.ctx.kind, file.size);
      if (earlyTooLarge) return earlyTooLarge;

      // A form part whose file name is empty reaches here with no name at
      // all (Bun leaves it undefined), which basename() cannot take.
      const fileName =
        typeof file.name === "string" ? basename(file.name) : "";
      // An empty name, "." or ".." (also the last part of "a/..") is no file
      // name: it would end in a failed write or in a name of the folder
      // itself or of its parent.
      if (fileName === "" || fileName === "." || fileName === "..")
        return c.json(
          { error: "The file needs a name", reason: "bad_request" },
          400,
        );
      // A name the file system cannot take (services/file-names.ts). The
      // numbered name of "keep both" is checked where it is made
      // (createUnderFreeName), and a whole path that is too long is met by
      // the file system; both end in the same answer (fsErrorResponse).
      if (nameTooLong(fileName))
        return c.json({ ...NAME_TOO_LONG_ANSWER }, 400);
      const content = Buffer.from(await file.arrayBuffer());

      // The last decision, as late as it can be: the form is parsed, the
      // file and its size are checked and the bytes are in memory, so only
      // the few steps below lie between it and the write. Without per-user
      // isolation the write uses plain path operations (LegacyFsExecutor), so
      // a folder replaced by a link after this point would still be written
      // through; only isolation closes that last window.
      const decided = await decide();
      if (!decided.ok) return decided.refusal;
      const { ctx: execFsCtx, scoped, fx } = decided;
      const tooLarge = sizeRefusal(execFsCtx.kind, file.size);
      if (tooLarge) return tooLarge;
      const destRel = scoped.relPath
        ? `${scoped.relPath}/${fileName}`
        : fileName;
      if (isReservedTrashPath(destRel))
        return c.json({ error: "Trash path is reserved" }, 403);
      // The target folder was checked against DeckTerm's own state folder
      // (resolveAllowedPath), the name inside it was not: an upload named
      // like the state folder and sent to the folder that holds it (".deckterm"
      // to the home folder, the usual layout) is refused here, before anything
      // is recorded, moved or written, whatever the choice. Like the folder's
      // own check it is made before the write: without per-user isolation a
      // target folder swapped for a link in between is still written through.
      if (await isReservedStateRealPath(join(scoped.root, destRel)))
        return c.json(
          {
            error: "DeckTerm's own state folder is reserved",
            reason: "state_folder_reserved",
          },
          403,
        );
      // The name can also be a link that leads out of the allowed roots. The
      // answers below say what has the name, so such a link is refused like
      // every path whose way leaves the roots, whatever the choice.
      const destPath = join(scoped.root, destRel);
      if (
        execFsCtx.kind === "legacy" &&
        (await wayOfPath(destPath)).kind === "leaves"
      )
        return c.json(leavesRootsBody(destPath), 403);

      // A name that is already taken is never overwritten silently (audit
      // R6): without a choice the answer is 409 "upload_exists" and nothing
      // is written; "keep_both" picks a free numbered name; "replace" moves
      // the old file to the Trash first and replaces nothing if that fails.
      // See services/upload-collisions.ts.
      const exists = async () => {
        try {
          return await fx.statPath(scoped.root, destRel);
        } catch (err) {
          if (
            (err instanceof FsExecError && err.code === "not_found") ||
            (err as { code?: string })?.code === "ENOENT"
          )
            return null;
          throw err;
        }
      };
      const existsAnswer = (kind: string) =>
        c.json(
          {
            error:
              kind === "dir"
                ? `A folder named "${fileName}" is already in this folder. Choose "Keep both" to upload the file under a new name.`
                : `A file named "${fileName}" is already in this folder. Choose "Keep both" or "Replace"; nothing was uploaded.`,
            reason: "upload_exists",
            name: fileName,
            existingKind: kind === "dir" ? "dir" : "file",
            choices: kind === "dir" ? ["keep_both"] : ["keep_both", "replace"],
          },
          409,
        );
      // Audit S5: the row is written before anything is moved or created
      // (fixed words and counts only; the choice is one of three known
      // values). Every answer that is not a success, and every failure, then
      // writes the "change_failed" row.
      uploadChange = await beginPanelChange(c, "file.upload", scoped.rootId, {
        bytes: content.length,
        onExists: choice,
        brokered: fx.brokered,
      });
      if (!uploadChange.ok) return uploadChange.response;
      const writeUpload = async (): Promise<Response> => {
        let savedName = fileName;
        let replacedItem: { id: string } | null = null;
        if (choice === "keep_both") {
          try {
            await createNoReplace(fx, scoped.root, destRel, content);
          } catch (err) {
            if (!(err instanceof FsExecError && err.code === "exists")) throw err;
            savedName = await createUnderFreeName(
              fx,
              scoped.root,
              scoped.relPath,
              fileName,
              content,
            );
          }
        } else if (choice === "replace") {
          const state = await getFoundationState();
          const binding: FileTrashBinding = {
            actorId: resolveCanonicalOwnerId(state, getCurrentActor(c)).ownerId,
            rootId: scoped.rootId,
            root: scoped.root,
            fsContext: execFsCtx,
          };
          await purgeExpiredTrashItems(state.db, binding, { limit: 10 }).catch(
            () => {},
          );
          // Move the old entry into the Trash, check it is a regular file, then
          // create the upload exclusively (swapThroughTrash). The size limit was
          // checked above, before anything moved.
          let outcome: SwapOutcome;
          try {
            outcome = await swapThroughTrash(state.db, binding, destRel, (moved) =>
              moved.kind === "file"
                ? { write: content, mode: moved.mode }
                : { refuse: "upload_exists" },
            );
          } catch (err) {
            debug("upload replace: the old file was not moved to the Trash:", err);
            return c.json(
              {
                error: `The old "${fileName}" could not be moved to the Trash, so nothing was replaced and nothing was uploaded.`,
                reason: "upload_replace_not_trashed",
                ...trashErrorDetail(err),
                name: fileName,
              },
              409,
            );
          }
          if (outcome.kind === "missing") {
            try {
              await createNoReplace(fx, scoped.root, destRel, content);
            } catch (err) {
              if (!(err instanceof FsExecError && err.code === "exists")) throw err;
              return existsAnswer((await exists())?.kind ?? "file");
            }
          } else if (outcome.kind === "not_a_file") {
            // A folder (or anything else that is not a regular file) has the
            // name: it was never moved, and only "keep both" can upload.
            return existsAnswer("dir");
          } else if (outcome.kind === "refused") {
            if (outcome.restored) return existsAnswer("dir");
            return c.json(
              {
                error: `"${fileName}" is not a regular file, so it was not replaced and your file was not saved. It is in the Trash, because a new entry has the name now.`,
                reason: "upload_exists",
                name: fileName,
                trashItemId: outcome.item.id,
              },
              409,
            );
          } else {
            writeAuditEvent(state.db, {
              actorUserId: binding.actorId,
              action: "file.trash",
              resourceType: "root",
              resourceId: scoped.rootId,
              decision: "allow",
              reason: "upload_replace",
              data: { itemId: outcome.item.id },
            });
            if (outcome.kind === "appeared")
              return c.json(
                {
                  error: `Another "${fileName}" appeared while uploading, so your file was not saved. The old one is in the Trash.`,
                  reason: "upload_exists",
                  name: fileName,
                  existingKind: "file",
                  choices: ["keep_both", "replace"],
                  trashItemId: outcome.item.id,
                },
                409,
              );
            if (outcome.kind === "create_failed")
              return c.json(
                {
                  error: outcome.restored
                    ? `Your file could not be saved; the old "${fileName}" is back in its place.`
                    : `Your file could not be saved, and the old "${fileName}" could not be put back: it is in the Trash.`,
                  reason: "upload_create_failed",
                  name: fileName,
                  restored: outcome.restored,
                  trashItemId: outcome.item.id,
                },
                409,
              );
            replacedItem = outcome.item;
          }
        } else {
          try {
            await createNoReplace(fx, scoped.root, destRel, content);
          } catch (err) {
            if (!(err instanceof FsExecError && err.code === "exists")) throw err;
            return existsAnswer((await exists())?.kind ?? "file");
          }
        }

        const savedRel = scoped.relPath
          ? `${scoped.relPath}/${savedName}`
          : savedName;
        const destDisplay = pathInRoot(scoped.root, savedRel);
        debug(`File uploaded: ${destDisplay}`);

        return c.json({
          ok: true,
          path: destDisplay,
          name: savedName,
          ...(replacedItem ? { replaced: true, trashItemId: replacedItem.id } : {}),
        });
      };
      const uploaded = await writeUpload();
      if (uploaded.status >= 400) await uploadChange.failed();
      return uploaded;
    } catch (err) {
      if (uploadChange?.ok) await uploadChange.failed();
      logFailure("upload", "upload failed", err, { detail: false });
      if (err instanceof FsExecError || isNameTooLongError(err))
        return fsErrorResponse(c, err, "Failed to upload file");
      return c.json({ error: "Failed to upload file" }, 500);
    }
  });

  // Create directory
  app.post("/api/files/mkdir", async (c) => {
    const requestedPath = c.req.query("path");
    if (!requestedPath) {
      return c.json({ error: "Path required" }, 400);
    }
    // A name the file system cannot take is refused before anything else,
    // in both execution contexts (services/file-names.ts).
    if (pathTooLong(requestedPath))
      return c.json({ ...NAME_TOO_LONG_ANSWER }, 400);
    const execCtx = await resolveExecFsContext(c, "files");
    if (!execCtx.ok) {
      return c.json(execCtx.body, { status: execCtx.status as any });
    }
    const scoped = await resolveScopedFsPath(c, execCtx.ctx, requestedPath, {
      allowMissing: true,
    });
    if (!scoped.ok)
      return c.json(scoped.body, { status: scoped.status as any });
    const fx = getFsExecutor(execCtx.ctx);
    const dirDisplay = pathInRoot(scoped.root, scoped.relPath);

    const mkdirChange = await beginPanelChange(c, "file.mkdir", scoped.rootId, {
      brokered: fx.brokered,
    });
    if (!mkdirChange.ok) return mkdirChange.response;
    try {
      await fx.mkdir(scoped.root, scoped.relPath);
      return c.json({ ok: true, path: dirDisplay });
    } catch (err: unknown) {
      await mkdirChange.failed();
      const error = err as { code?: string };
      if (
        error.code === "EEXIST" ||
        (err instanceof FsExecError && err.code === "exists")
      ) {
        return c.json({ error: "Directory already exists" }, 400);
      }
      if (err instanceof FsExecError || isNameTooLongError(err))
        return fsErrorResponse(c, err, "Failed to create directory");
      return c.json({ error: "Failed to create directory" }, 500);
    }
  });

  // Delete means move to the actor-bound, same-root Trash; never a permanent fallback.
  app.delete("/api/files", async (c) => {
    const requestedPath = c.req.query("path");
    if (!requestedPath) {
      return c.json({ error: "Path required" }, 400);
    }
    const execCtx = await resolveExecFsContext(c, "files");
    if (!execCtx.ok) {
      return c.json(execCtx.body, { status: execCtx.status as any });
    }
    const scoped = await resolveScopedFsPath(c, execCtx.ctx, requestedPath);
    if (!scoped.ok)
      return c.json(scoped.body, { status: scoped.status as any });
    const state = await getFoundationState();

    // Security: never delete a root itself. The reconstructed abs path guards the
    // legacy realpath'd roots; brokered additionally can never target the root
    // (relPath === "" is refused by the helper) — belt and suspenders here.
    const absPath = pathInRoot(scoped.root, scoped.relPath);
    const protectedRoots = await getAllowedRealRoots();
    if (
      scoped.relPath === "" ||
      absPath === "/" ||
      protectedRoots.includes(absPath) ||
      containsManagedTrash(
        absPath,
        state.roots.map((root) => root.path),
      )
    ) {
      return c.json({ error: "Cannot delete root or home directory" }, 403);
    }
    // A folder above DeckTerm's own state folder (an allowed root above the
    // state folder's parent) would take the live state folder into the
    // Trash, from where it can be deleted for good. Refused like a root:
    // before any Trash work and without an audit row.
    if (await holdsStateFolderPath(absPath))
      return c.json(
        {
          error: "This folder holds DeckTerm's own state folder",
          reason: "holds_state_folder",
        },
        403,
      );

    try {
      const binding: FileTrashBinding = {
        actorId: resolveCanonicalOwnerId(state, getCurrentActor(c)).ownerId,
        rootId: scoped.rootId,
        root: scoped.root,
        fsContext: execCtx.ctx,
      };
      // Cleanup is bounded and only follows an authenticated, explicit write.
      await purgeExpiredTrashItems(state.db, binding, { limit: 10 });
      const item = await trashPath(state.db, binding, scoped.relPath);
      writeAuditEvent(state.db, {
        actorUserId: binding.actorId,
        action: "file.trash",
        resourceType: "root",
        resourceId: scoped.rootId,
        decision: "allow",
        data: { itemId: item.id },
      });
      return c.json({ ok: true, trash: item, root: scoped.root });
    } catch (err) {
      if (err instanceof FileTrashError)
        return c.json(
          { error: err.message, reason: err.code, ...trashErrorDetail(err) },
          err.code === "collision" || err.code === "not_moved" ? 409 : 403,
        );
      if (err instanceof FsExecError)
        return fsErrorResponse(c, err, "Could not move to Trash");
      return c.json({ error: "Failed to delete" }, 500);
    }
  });

  const trashRequest = async (c: any, action: "list" | "restore" | "purge") => {
    const body = action === "list" ? {} : await readJsonObjectBody(c.req);
    const requestedRoot = action === "list" ? c.req.query("path") : body.root;
    if (typeof requestedRoot !== "string" || !requestedRoot)
      return c.json({ error: "Root path required" }, 400);
    if (action !== "list" && typeof body.id !== "string")
      return c.json({ error: "Trash item id required" }, 400);
    const execCtx = await resolveExecFsContext(c, "files");
    if (!execCtx.ok) return c.json(execCtx.body, execCtx.status);
    const scoped = await resolveScopedFsPath(c, execCtx.ctx, requestedRoot);
    if (!scoped.ok) return c.json(scoped.body, scoped.status);
    const state = await getFoundationState();
    const binding: FileTrashBinding = {
      actorId: resolveCanonicalOwnerId(state, getCurrentActor(c)).ownerId,
      rootId: scoped.rootId,
      root: scoped.root,
      fsContext: execCtx.ctx,
    };
    try {
      if (action === "list")
        return c.json({
          root: scoped.root,
          items: await listTrashItems(state.db, binding),
        });
      const item =
        action === "restore"
          ? await restoreTrashItem(state.db, binding, body.id)
          : await purgeTrashItem(state.db, binding, body.id);
      writeAuditEvent(state.db, {
        actorUserId: binding.actorId,
        action: `file.trash.${action}`,
        resourceType: "root",
        resourceId: scoped.rootId,
        decision: "allow",
        data: { itemId: item.id },
      });
      return c.json({
        ok: true,
        item,
        ...(action === "restore"
          ? { path: join(scoped.root, item.originalRelPath) }
          : {}),
      });
    } catch (error) {
      // A failed restore or purge that left the item listed with a reason
      // answers that item, so the page shows the sentence its row will show.
      const failedItem = trashItemAfterFailure(error, body.id);
      const withItem = failedItem ? { item: failedItem } : {};
      if (error instanceof FileTrashError)
        return c.json(
          { error: error.message, reason: error.code, ...trashErrorDetail(error), ...withItem },
          error.code === "not_found"
            ? 404
            : error.code === "binding_changed"
              ? 403
              : 409,
        );
      if (error instanceof FsExecError) {
        const res = fsErrorResponse(c, error, "Trash operation failed");
        if (!failedItem) return res;
        return c.json({ ...(await res.json()), ...withItem }, res.status as any);
      }
      throw error;
    }
  };
  app.get("/api/files/trash", (c) => trashRequest(c, "list"));
  app.post("/api/files/trash/restore", (c) => trashRequest(c, "restore"));
  app.post("/api/files/trash/purge", (c) => trashRequest(c, "purge"));

  // Rename file or directory
  app.post("/api/files/rename", async (c) => {
    const body = await readJsonObjectBody(c.req);
    const { from: fromInput, to: toInput } = body;

    if (!fromInput || !toInput) {
      return c.json({ error: "from and to paths required" }, 400);
    }
    // A new name (or a move's new last part) the file system cannot take is
    // refused before anything else, in both execution contexts
    // (services/file-names.ts). The source exists, so its name fits.
    if (typeof toInput === "string" && pathTooLong(toInput))
      return c.json({ ...NAME_TOO_LONG_ANSWER }, 400);
    const execCtx = await resolveExecFsContext(c, "files");
    if (!execCtx.ok) {
      return c.json(execCtx.body, { status: execCtx.status as any });
    }
    const scopedFrom = await resolveScopedFsPath(c, execCtx.ctx, fromInput);
    if (!scopedFrom.ok)
      return c.json(scopedFrom.body, { status: scopedFrom.status as any });
    const scopedTo = await resolveScopedFsPath(c, execCtx.ctx, toInput, {
      allowMissing: true,
    });
    if (!scopedTo.ok)
      return c.json(scopedTo.body, { status: scopedTo.status as any });
    const renameState = await getFoundationState();
    const sourcePath = scopedFrom.relPath
      ? join(scopedFrom.root, scopedFrom.relPath)
      : scopedFrom.root;
    if (
      scopedFrom.relPath === "" ||
      containsManagedTrash(
        sourcePath,
        renameState.roots.map((root) => root.path),
      )
    ) {
      return c.json(
        { error: "Cannot rename a registered root or its parent" },
        403,
      );
    }
    // Renaming or moving a folder above DeckTerm's own state folder would
    // take the live state folder along, to a path the file routes' rule no
    // longer knows, so its files would be served. One check before the split
    // below covers a rename in one root, a move across roots and the brokered
    // context (where the path is lexical).
    if (await holdsStateFolderPath(sourcePath))
      return c.json(
        {
          error: "This folder holds DeckTerm's own state folder",
          reason: "holds_state_folder",
        },
        403,
      );
    // BROKERED only: the helper resolves both endpoints beneath ONE root fd, so a
    // cross-root move is refused. LEGACY preserves the prior behavior (each
    // endpoint access-checked independently, fs.rename across allowed roots works
    // — Codex integrated #7).
    if (execCtx.ctx.kind === "brokered" && scopedFrom.root !== scopedTo.root) {
      return c.json(
        { error: "Cannot rename across roots", reason: "cross_root" },
        400,
      );
    }
    // Audit S5: the row is written right before the rename (below).
    let renameChange: PanelChange | null = null;
    try {
      if (execCtx.ctx.kind === "legacy" && scopedFrom.root !== scopedTo.root) {
        // Legacy cross-root move: both endpoints were access-checked; rename the
        // two absolute paths directly (the executor's rename is single-root).
        const fromAbs = scopedFrom.relPath
          ? join(scopedFrom.root, scopedFrom.relPath)
          : scopedFrom.root;
        const toAbs = scopedTo.relPath
          ? join(scopedTo.root, scopedTo.relPath)
          : scopedTo.root;
        // Rename beneath the two roots' common ancestor through the same
        // fd-contained RENAME_NOREPLACE helper, so an existing (or a
        // concurrently created) destination is never replaced. No usable
        // common ancestor: the helper refuses and so does the move.
        const common = commonAncestorDir(scopedFrom.root, scopedTo.root);
        const fx = getFsExecutor(execCtx.ctx);
        // The destination folder's id (a registered folder, like the row's
        // own resource id), never its path.
        renameChange = await beginPanelChange(c, "file.rename", scopedFrom.rootId, {
          crossRoot: true,
          ...(scopedTo.rootId ? { toRootId: scopedTo.rootId } : {}),
          brokered: fx.brokered,
        });
        if (!renameChange.ok) return renameChange.response;
        await fx.rename(
          common,
          relative(common, fromAbs),
          relative(common, toAbs),
        );
        return c.json({ ok: true });
      }
      const fx = getFsExecutor(execCtx.ctx);
      renameChange = await beginPanelChange(c, "file.rename", scopedFrom.rootId, {
        crossRoot: false,
        brokered: fx.brokered,
      });
      if (!renameChange.ok) return renameChange.response;
      await fx.rename(scopedFrom.root, scopedFrom.relPath, scopedTo.relPath);
      return c.json({ ok: true });
    } catch (err) {
      if (renameChange?.ok) await renameChange.failed();
      if (err instanceof FsExecError && err.code === "exists")
        return c.json({ error: RENAME_EXISTS_MESSAGE, reason: "exists" }, 409);
      if (err instanceof FsExecError || isNameTooLongError(err))
        return fsErrorResponse(c, err, "Failed to rename");
      return c.json({ error: "Failed to rename" }, 500);
    }
  });

  // =============================================================================
  // GIT API - Secure git operations with realpath validation
  // =============================================================================

  // B4-S5: git routes resolve their cwd through the execution context (legacy vs
  // mapped-user broker), replacing the old boolean `validateGitCwd`. A resolved
  // git working dir carries the context + the granted root + the subdir beneath
  // it. Legacy runs git in `root/reldir`; brokered passes root+reldir to the
  // broker `git` profile (fd-resolved cwd, hardened env, schema-rebuilt argv).
  type GitCwd = { ctx: FsExecutorContext; root: string; reldir: string };

  async function resolveGitCwd(
    c: any,
    cwd: string | undefined,
  ): Promise<
    | { ok: true; git: GitCwd; rootId: string }
    | { ok: false; status: number; body: Record<string, unknown> }
  > {
    if (!cwd) {
      return {
        ok: false,
        status: 403,
        body: { error: "Forbidden path", reason: "no_matching_root" },
      };
    }
    const execCtx = await resolveExecFsContext(c, "git");
    if (!execCtx.ok) return execCtx;
    const scoped = await resolveScopedFsPath(c, execCtx.ctx, cwd);
    if (!scoped.ok) return scoped;
    const git: GitCwd = {
      ctx: execCtx.ctx,
      root: scoped.root,
      reldir: scoped.relPath,
    };
    const stateFolderRefusal = await gitStateFolderRefusal(git);
    if (stateFolderRefusal) return stateFolderRefusal;
    return {
      ok: true,
      git,
      // The registered root the folder lies in, for the audit row of a
      // change (audit S5).
      rootId: scoped.rootId,
    };
  }

  // Without per-user isolation git runs as the service account, in whatever
  // repository the asked folder belongs to. When that repository's work tree
  // holds DeckTerm's own state folder (a home folder kept in git, the state
  // folder in it), `git status` lists the folder's files and the diff of an
  // untracked file shows it, the setup token file included: what the file
  // routes refuse (services/state-folder-guard.ts). So every git route asks
  // git for the real top folder first, and is refused when
  // - that top folder is itself a refused part of the state folder (only a
  //   repository configured to have its work tree there gets this far), or
  // - the state folder lies below it, unless the repository ignores the
  //   folder and tracks nothing in it. As its ignore rules and its index
  //   stand at that moment, git then neither lists nor shows nor stages nor
  //   stashes the folder's files, and a person who keeps the home folder in
  //   git keeps the Git panel with one line in .gitignore. What an earlier
  //   commit holds, and what a checkout of another branch writes, is not
  //   looked at.
  // git's own statement that there is no work tree here (not a repository,
  // inside a .git folder, a bare one) refuses nothing: git reads no work
  // tree then, and the route gives git's own answer. Exit 128 alone does not
  // say that (it is every fatal error of git), so the message must say it
  // too (gitNoWorkTreeMessage). When git cannot say (another fatal error, a
  // kill at the time limit, a busy server, an answer that cannot be read),
  // the folders above the asked one decide instead
  // (plainGitTopHoldsStateFolder): only where the state folder has to do
  // with a repository found that way is the call refused, with the 503 of
  // gitTopRefusal() that a retry can clear; everywhere else the route goes
  // on as before this rule (the status still answers, a path call gives its
  // own refusal). The rule's own calls have a short time limit
  // (GIT_STATE_FOLDER_CALL_MS): they run before a read route asks for its
  // longer answer limit. Under isolation git runs as the person's own
  // account, which cannot enter the folder, so nothing is asked.
  // This stops the plain case. It is no boundary: a repository's own
  // configuration decides what git reads and runs, and between this check
  // and the route's own git call the repository can change.
  async function gitStateFolderRefusal(
    git: GitCwd,
  ): Promise<{
    ok: false;
    status: number;
    body: Record<string, unknown>;
  } | null> {
    if (git.ctx.kind !== "legacy") return null;
    const cannotTell = {
      ok: false as const,
      status: 503,
      body: {
        error: "Git failed",
        reason: GIT_TOP_UNKNOWN_REASON,
        message: GIT_TOP_UNKNOWN_MESSAGE,
      },
    };
    const refused = (message: string, folder?: string) => ({
      ok: false as const,
      status: 403,
      body: {
        error: "Git is not available in this repository",
        reason: GIT_STATE_FOLDER_REASON,
        message,
        ...(folder ? { folder } : {}),
      },
    });
    const asked = git.reldir ? join(git.root, git.reldir) : git.root;
    const refuseIfPlainTopHoldsIt = async () =>
      (await plainGitTopHoldsStateFolder(asked)) ? cannotTell : null;
    let top: string;
    try {
      const probe = await runGit(
        git,
        ["rev-parse", "--show-toplevel"],
        GIT_STATE_FOLDER_CALL_MS,
        GIT_PROBE_ENV,
      );
      if (!probe.ok) {
        return probe.code === GIT_NO_WORK_TREE_EXIT &&
          gitNoWorkTreeMessage(probe.stderr) !== null
          ? null
          : await refuseIfPlainTopHoldsIt();
      }
      // One line. A folder name can hold a line break, so only the last one
      // is cut off.
      const line = probe.output.endsWith("\n")
        ? probe.output.slice(0, -1)
        : probe.output;
      if (!line.startsWith("/")) return await refuseIfPlainTopHoldsIt();
      top = await realpath(line);
    } catch {
      return await refuseIfPlainTopHoldsIt();
    }
    const found = stateFoldersOfGitWorkTree(
      top,
      await getStateFolderPaths(),
      await getAllowedRealRoots(),
    );
    if (found.topIsReserved) return refused(GIT_STATE_FOLDER_INSIDE_MESSAGE);
    for (const state of await stateFoldersThatExist(found.held)) {
      const folder = relative(top, state);
      const held = refused(
        `${GIT_STATE_FOLDER_HELD_MESSAGE} The folder, seen from the repository's top folder: ${folder}`,
        folder,
      );
      try {
        // Exit 0: ignored. Exit 1: not ignored (also when a file of it is
        // tracked under that very name). git's own statement that the
        // folder lies inside a submodule: this repository's ignore rules do
        // not reach it, and a retry changes nothing, so it gets a refusal
        // and a sentence of its own. Anything else (another fatal error, a
        // kill at the time limit): git could not say this time.
        const ignored = await runGit(
          git,
          ["check-ignore", "-q", "--", state],
          GIT_STATE_FOLDER_CALL_MS,
          GIT_PROBE_ENV,
        );
        if (ignored.code === 1) return held;
        if (
          ignored.code === GIT_NO_WORK_TREE_EXIT &&
          gitPathInSubmoduleMessage(ignored.stderr)
        ) {
          return refused(GIT_STATE_FOLDER_SUBMODULE_MESSAGE, folder);
        }
        if (ignored.code !== 0) return cannotTell;
        // An ignore rule does not hide a file that is tracked already.
        const tracked = await runGit(
          git,
          ["ls-files", "-z", "--", state],
          GIT_STATE_FOLDER_CALL_MS,
          GIT_PROBE_ENV,
        );
        if (!tracked.ok) return cannotTell;
        if (tracked.output.length > 0) return held;
      } catch {
        return cannotTell;
      }
    }
    return null;
  }

  // Of the state folders a work tree holds, those that are folders there. A
  // link that only leads to the state folder is left out (git does not
  // follow a link in a work tree; the folder it leads to is on the list under
  // its own name), and so is a state folder that does not exist yet. One
  // that cannot be looked at for another reason stays on the list.
  async function stateFoldersThatExist(held: string[]): Promise<string[]> {
    const out: string[] = [];
    for (const state of held) {
      try {
        if ((await realpath(state)) === state) out.push(state);
      } catch (err) {
        const code = (err as { code?: string }).code;
        if (code !== "ENOENT" && code !== "ENOTDIR") out.push(state);
      }
    }
    return out;
  }

  // For gitStateFolderRefusal() when git cannot name the top folder: where
  // could git find the repository of this folder in the plain case? In the
  // asked folder or a folder above it that has a `.git` entry. Every such
  // folder counts, not only the nearest: git passes over a `.git` entry that
  // is no repository and looks further up, and without git nobody can tell
  // which one it takes. A `.git` entry that cannot be looked at counts as
  // one. True when DeckTerm's state folder has to do with one of those
  // folders (stateFoldersOfGitWorkTree). A repository git would find
  // elsewhere (a configured work tree) is not seen here; the rule is no
  // boundary.
  async function plainGitTopHoldsStateFolder(asked: string): Promise<boolean> {
    const stateFolders = await getStateFolderPaths();
    const roots = await getAllowedRealRoots();
    let folder = asked;
    for (;;) {
      let mayBeRepository = true;
      try {
        await lstat(join(folder, ".git"));
      } catch (err) {
        const code = (err as { code?: string }).code;
        if (code === "ENOENT" || code === "ENOTDIR") mayBeRepository = false;
      }
      if (mayBeRepository) {
        const found = stateFoldersOfGitWorkTree(folder, stateFolders, roots);
        if (
          found.topIsReserved ||
          (await stateFoldersThatExist(found.held)).length > 0
        ) {
          return true;
        }
      }
      const parent = dirname(folder);
      if (parent === folder) return false;
      folder = parent;
    }
  }

  // The Git panel lists paths as `git status` prints them: from the
  // repository's top folder, wherever git runs. Its stage, unstage, discard
  // and diff calls send those paths back; from a subfolder git would read
  // them as <subfolder>/<path> and could act on another file of the same
  // name. decideGitTop() (git-readonly.ts) makes the decision, the same one
  // the status route reports as `rootInGrant`, so the page and the server
  // cannot disagree. Three outcomes, also when the asked folder is the
  // granted root itself:
  // - the folder to start in is the top folder (already the asked folder, or
  //   the move inside the granted root is confirmed as the same repository);
  // - null: refuse. A top folder is known, is not the asked folder and
  //   cannot be used (outside the granted root, another repository, the
  //   confirming call failed, or an older root helper named it only through
  //   the one-flag form). The caller answers gitTopRefusal() and starts no
  //   git;
  // - the asked folder: git itself answered that there is no work tree to
  //   name (its own failure exit, 128: not a repository, inside a .git
  //   folder, a bare one), so git started there gives its own answer;
  // - "cannot tell": the deciding call (the one-flag form, or the
  //   confirming call at the top folder) failed in any other way (a busy
  //   root helper, a kill at the time limit, a signal, a refusal by the
  //   helper, a thrown error, git that could not start). Refused like the null outcome, with its own reason
  //   (GIT_TOP_UNKNOWN_REASON) and a 503, because the same call can work a
  //   moment later.
  // It decides only the folder git is STARTED in, which stays inside the
  // granted root. Git itself still follows the repository's own
  // configuration (a .git file or core.worktree that points elsewhere), as
  // it did before this change: under per-user isolation that is bounded by
  // the person's own account; without isolation it is not bounded at all,
  // the stated limit of running everyone as one account.
  //
  // seenTop: the top folder the page's status named (its `root`, as this
  // server spelled it), sent with a path call. When it is given and the fresh
  // decision names another one (what the status route would answer as
  // `root` now), the repository under the folder changed since the person's
  // list was made (somebody ran `git init` in the subfolder, say): the path
  // they clicked was listed by the old one, so the call is refused
  // (GIT_TOP_CHANGED_REASON). Without it the call behaves as before.
  type GitTopReason =
    | typeof GIT_TOP_UNAVAILABLE_REASON
    | typeof GIT_TOP_UNKNOWN_REASON
    | typeof GIT_TOP_CHANGED_REASON
    | typeof BROKER_LINK_UNTRUSTED_REASON;
  async function gitCwdAtTop(
    git: GitCwd,
    seenTop?: string,
  ): Promise<{ at: GitCwd; reason: null } | { at: null; reason: GitTopReason }> {
    // A root helper that refused the folder itself (a link another account
    // could change, slice I14 fix round 1) is named as such, not as "cannot
    // tell".
    let linkUntrusted = false;
    const decision = await decideGitTop(git, async (at, args) => {
      const result = await runGitTopProbe(at, args);
      if (result.stderr.startsWith(`${BROKER_LINK_UNTRUSTED_REASON}:`)) {
        linkUntrusted = true;
      }
      return result;
    });
    if (linkUntrusted) {
      return { at: null, reason: BROKER_LINK_UNTRUSTED_REASON };
    }
    if (decision.start) {
      if (seenTop !== undefined && gitStatusRoot(decision) !== seenTop) {
        return { at: null, reason: GIT_TOP_CHANGED_REASON };
      }
      return { at: decision.start, reason: null };
    }
    return {
      at: null,
      reason: decision.cannotTell
        ? GIT_TOP_UNKNOWN_REASON
        : GIT_TOP_UNAVAILABLE_REASON,
    };
  }

  // The decision's rev-parse calls. LC_ALL=C (GIT_PROBE_ENV) keeps git's
  // "no work tree" message in English in direct mode, which decideGitTop()
  // reads (gitNoWorkTreeMessage); under per-user isolation the root helper
  // builds git's environment itself, with LC_ALL=C as well.
  function runGitTopProbe(at: GitCwd, args: string[]) {
    return runGit(at, args, undefined, GIT_PROBE_ENV);
  }

  // Whether git says that the current branch has no commit yet. Asked through
  // the header of the porcelain status, which git never translates and which
  // the root helper allows. A branch that is there but damaged gets another
  // header or a failed status, and so reads as false.
  async function gitHasNoCommitYet(git: GitCwd): Promise<boolean> {
    const status = await runGit(
      git,
      ["status", "--porcelain", "-b"],
      undefined,
      GIT_PROBE_ENV,
    );
    return status.ok && status.output.startsWith("## No commits yet on ");
  }

  // The files a commit changed, in the one form of diff-tree that the root
  // helper allows; with "^-1" what it changed against its first parent. Fails
  // when a commit is not there. "itself" asks only whether the commit and its
  // own list of files can be read: git reads that list, of a merge as well,
  // looks at no parent and finds no difference.
  // That form has no "--", and git refuses a revision that is also the name of
  // a file or folder where it starts, with "^-1" the part before it. So the
  // commit is spelled with "^{commit}", and a folder named after a commit's id
  // is in nobody's way. The helper takes at most 128 characters: where two
  // SHA-256 ids do not fit, "itself" is asked as the plain list, and a name
  // that is too long even for that goes as it is. Whoever wants to know that a
  // commit can be read asks gitCommitReadable.
  const gitRevisionFits = (git: GitCwd, text: string) =>
    git.ctx.kind !== "brokered" || text.length <= 128;
  const gitItself = (commit: string) => `${commit}^{commit}..${commit}^{commit}`;
  function gitChangedFiles(
    git: GitCwd,
    commit: string,
    against: "" | "^-1" | "itself" = "",
  ) {
    const typed = `${commit}^{commit}`;
    const twice = gitItself(commit);
    let revision = gitRevisionFits(git, typed) ? typed : commit;
    if (against === "^-1") revision = `${typed}^-1`;
    else if (against === "itself" && gitRevisionFits(git, twice)) revision = twice;
    return runGit(
      git,
      ["diff-tree", "--no-commit-id", "--name-status", "-r", "--root", revision],
      undefined,
      GIT_PROBE_ENV,
    );
  }

  // Whether the commit and its own list of files can be read: git's answer when
  // it could, else the failed one. The plain list, asked where "itself" does
  // not fit, says nothing of a merge and does not read the merge's own list;
  // the difference to the first parent does. git does not know that revision
  // when the commit has no parent: then the first answer stands.
  async function gitCommitReadable(git: GitCwd, commit: string) {
    const own = await gitChangedFiles(git, commit, "itself");
    if (!own.ok || own.output || gitRevisionFits(git, gitItself(commit))) return own;
    const first = await gitChangedFiles(git, commit, "^-1");
    return first.ok || !gitRevisionUnknown(first.stderr) ? first : own;
  }

  // For a file that git did not find in a commit whose own list of files can be
  // read: null when it is not there, else the failure that leaves this open. git
  // says the same of a file that is not there and of one below a folder whose
  // list it could not read, so the folder is asked for by itself. When it can be
  // read, every list on the way was read. When git does not find the folder
  // either, the one above it is asked, up to the top folder.
  async function gitFoldersUnreadable(git: GitCwd, ref: string, path: string) {
    let folder = path;
    for (let asked = 0; folder.lastIndexOf("/") > 0; asked++) {
      if (asked === GIT_SHOW_FOLDERS_AT_MOST) {
        return { code: 128, stderr: GIT_SHOW_TOO_DEEP_MESSAGE };
      }
      folder = folder.slice(0, folder.lastIndexOf("/"));
      const list = await gitShowAt(git, ref, folder);
      if (list.ok) return null;
      if (!gitRevisionUnknown(list.stderr)) return list;
    }
    return null;
  }

  // For a revision that git does not know: whether it is the parent of a commit
  // that is there and names it, and only the parent is not on the disk. That is
  // the edge of a repository cloned with --depth, where git's own words are
  // those of a first commit. The raw form prints the parents that the commit
  // itself names; every other read follows the edge. The root helper takes no
  // form of git log that tells them, so with per-user isolation it stays open.
  async function gitHistoryEndsBefore(git: GitCwd, revision: string): Promise<boolean> {
    const asked = /^(.+)([~^])(\d*)$/.exec(revision);
    if (!asked || git.ctx.kind === "brokered") return false;
    const [, from, sign] = asked;
    const steps = asked[3] === "" ? 1 : Number(asked[3]);
    if (steps < 1) return false;
    const rawCommit = (commit: string) =>
      runGit(
        git,
        ["log", "--no-walk", "--max-count=1", "--format=raw", commit, "--"],
        undefined,
        GIT_PROBE_ENV,
      );
    const child = await rawCommit(sign === "~" && steps > 1 ? `${from}~${steps - 1}` : from);
    if (!child.ok) return false;
    const parents = child.output
      .split("\n\n", 1)[0]
      .split("\n")
      .filter((line) => line.startsWith("parent "));
    const parent = parents[sign === "~" ? 0 : steps - 1]?.slice("parent ".length);
    if (!parent) return false;
    const there = await rawCommit(parent);
    return !there.ok && gitFatalMessage(there.stderr).startsWith("fatal: bad object ");
  }

  // What a commit or the index (":0") holds at a path: a file's text or a
  // folder's list of names.
  function gitShowAt(git: GitCwd, ref: string, path: string) {
    return runGit(git, ["show", `${ref}:${path}`, "--"], undefined, GIT_PROBE_ENV);
  }

  // The optional top folder a path call names (`gitTop`, see gitCwdAtTop):
  // absent or null is "not given"; any other value but a string is refused.
  function readSeenGitTop(
    value: unknown,
  ): { ok: true; top: string | undefined } | { ok: false } {
    if (value === undefined || value === null) return { ok: true, top: undefined };
    if (typeof value === "string") return { ok: true, top: value };
    return { ok: false };
  }
  function invalidSeenGitTop(c: any) {
    return c.json({ error: "gitTop must be a string" }, 400);
  }

  // The answer of a path call that gitCwdAtTop() refused: the route's own
  // error wording and one plain sentence for the page. A top folder that
  // cannot be used is 409 (it stays so until the panel moves), and so is a
  // top folder that changed since the page's status (a refresh clears it);
  // "cannot tell" is 503, a temporary state of git or the root helper that a
  // retry can clear.
  function gitTopRefusal(c: any, error: string, reason: GitTopReason) {
    if (reason === BROKER_LINK_UNTRUSTED_REASON) {
      return c.json(
        { error, reason, message: BROKER_LINK_UNTRUSTED_MESSAGE },
        403,
      );
    }
    if (reason === GIT_TOP_UNKNOWN_REASON) {
      return c.json(
        { error, reason, message: GIT_TOP_UNKNOWN_MESSAGE },
        503,
      );
    }
    if (reason === GIT_TOP_CHANGED_REASON) {
      return c.json(
        { error, reason, message: GIT_TOP_CHANGED_MESSAGE },
        409,
      );
    }
    return c.json(
      {
        error,
        reason: GIT_TOP_UNAVAILABLE_REASON,
        message: GIT_TOP_UNAVAILABLE_MESSAGE,
      },
      409,
    );
  }

  // Shared runner for git child processes. Legacy: direct spawn with
  // GIT_TERMINAL_PROMPT=0 so credential prompts fail fast, read-only calls
  // hardened by hardenGitInvocation. Brokered: the broker
  // `git` profile (argv rebuilt from the fixed schema; cwd resolved fd-safely
  // beneath the granted root as the mapped user). `args` is the argv AFTER `git`.
  async function runGit(
    git: GitCwd,
    args: string[],
    timeoutMs = 10000,
    extraEnv: Record<string, string> = {},
  ): Promise<{ ok: boolean; output: string; stderr: string; code: number }> {
    // A program's argument cannot hold a NUL character, and Bun.spawn refuses
    // one with a TypeError: a request with one in a path or a message gets
    // a plain git failure, and git is not started.
    if (args.some((arg) => arg.includes("\0"))) {
      return {
        ok: false,
        output: "",
        stderr: "git was not run: a value holds a NUL character",
        code: 128,
      };
    }
    if (git.ctx.kind === "brokered") {
      // Brokered git shares the per-uid/global broker concurrency cap so it can't
      // fork-storm sudo/systemd-run (Codex integrated #3). Over the cap the call
      // fails fast (surfaced as a normal git failure by the routes).
      try {
        acquireBrokerSlot(git.ctx.uid);
      } catch (err) {
        if (err instanceof FsExecError && err.code === "isolation_busy") {
          return {
            ok: false,
            output: "",
            stderr: "isolation_busy: too many concurrent isolated operations",
            code: 429,
          };
        }
        throw err;
      }
      try {
        const res = await brokerExec(
          {
            session:
              "git" +
              Math.random().toString(36).slice(2).padEnd(10, "0").slice(0, 12),
            username: git.ctx.osUsername,
            uid: git.ctx.uid,
            gid: git.ctx.gid,
            cwd: git.root,
            reldir: git.reldir,
            profile: "git",
            profileArgs: args,
          },
          process.env,
          timeoutMs,
        );
        if (brokerRefusedUntrustedLink(res.code, res.stderr)) {
          // The broker refused the granted folder before git started (a link
          // on its path that another account could change): one fixed reason
          // and sentence that the routes pass on (classifyGitStatusFailure,
          // the branches route, gitCwdAtTop); other routes show the sentence
          // as their message.
          return {
            ok: false,
            output: "",
            stderr: `${BROKER_LINK_UNTRUSTED_REASON}: ${BROKER_LINK_UNTRUSTED_MESSAGE}`,
            code: res.code,
          };
        }
        return {
          ok: res.code === 0,
          output: res.stdout,
          stderr: res.stderr,
          code: res.code,
        };
      } finally {
        releaseBrokerSlot(git.ctx.uid);
      }
    }
    const cwd = git.reldir ? join(git.root, git.reldir) : git.root;
    // Read-only calls (status/diff/log/…) run in whatever directory a
    // terminal enters: repo-local fsmonitor, hooks and diff drivers must not
    // execute there. Writes keep the user's hooks. The broker git profile
    // applies its own fixed hardening.
    const hardened = hardenGitInvocation(args);
    // In a process group of its own: at the limit git AND the helpers it
    // started (git-remote-http, ssh) are stopped, and the call answers at
    // most about 2 s later; before, git alone got SIGTERM and a surviving
    // helper kept its stderr open, so the call never answered
    // (services/bounded-command.ts, runCommandGroup).
    let result: GroupCommandResult;
    try {
      result = await runCommandGroup(
        ["git", ...hardened.argv],
        {
          cwd,
          // Git writes keep the user's repo hooks: user code, so no service
          // secrets (terminal-env.ts).
          env: {
            ...sanitizeTerminalEnv(process.env),
            GIT_TERMINAL_PROMPT: "0",
            ...hardened.env,
            ...extraEnv,
          },
          timeoutMs,
          onStart: gitGroupObserver,
          ...(gitSpawnForTests ? { spawn: gitSpawnForTests } : {}),
        },
      );
    } catch (error) {
      // git was never started. When the folder to start it in is gone (it was
      // there when the route checked the path, and a terminal removed or
      // renamed it since), that is a failed git call for the person, answered
      // as the routes answer one, and no server error. Any other failure to
      // start, and an error while the output was read, stays an error.
      if (
        error instanceof CommandStartError &&
        !(await stat(cwd).then((entry) => entry.isDirectory(), () => false))
      ) {
        return {
          ok: false,
          output: "",
          stderr: "git was not run: the folder no longer exists",
          code: 128,
        };
      }
      throw error;
    }
    const { ok, stderr } = gitCallResult(result, timeoutMs);
    return { ok, output: result.stdout, stderr, code: result.code };
  }

  // Standards-based Web Push. Enabling is per device, while ownership is
  // canonical per DeckTerm user. Subscription endpoints and encryption keys
  // are credentials and are intentionally absent from every response/audit.
  app.get("/api/notifications/push", async (c) => {
    const gate = await requirePushNotificationUser(c);
    if (!gate.ok) {
      // The settings UI probes this on every page load. An actor without
      // push rights gets a quiet "not available" answer instead of a 403 in
      // the console; the key is withheld and every write stays denied.
      return c.json({ configured: false, publicKey: null, available: false });
    }
    const config = resolveWebPushConfig(process.env);
    return c.json({
      configured: Boolean(config),
      publicKey: config?.publicKey || null,
    });
  });

  app.post("/api/notifications/push", async (c) => {
    const gate = await requirePushNotificationUser(c);
    if (!gate.ok) {
      return c.json(
        { error: "Push notifications unavailable", reason: gate.reason },
        gate.status,
      );
    }
    if (!resolveWebPushConfig(process.env)) {
      return c.json(
        {
          error: "Push notifications are not configured",
          reason: "not_configured",
        },
        503,
      );
    }
    const body = await c.req.json().catch(() => null);
    const validated = validatePushSubscriptionInput(
      (body as { subscription?: unknown } | null)?.subscription,
      readPushExtraHosts(process.env).hosts,
    );
    if (!validated.ok) {
      if (validated.reason === "endpoint_host_not_allowed") {
        // An endpoint on a host that is no push service: the server would
        // later send its requests there (services/push-endpoint-hosts.ts).
        // Recorded with the host only; the rest of the address may be a
        // device's secret.
        writeAuditEvent(gate.state.db, {
          actorUserId: gate.userId,
          action: "push.subscribe",
          resourceType: "push_subscription",
          decision: "deny",
          reason: validated.reason,
          data: { host: validated.host ?? "" },
        });
        return c.json(
          {
            error:
              "This browser's push service is not one this server sends to. An administrator can add its host to DECKTERM_PUSH_EXTRA_HOSTS.",
            reason: validated.reason,
            host: validated.host ?? "",
          },
          400,
        );
      }
      return c.json(
        { error: "Invalid push subscription", reason: validated.reason },
        400,
      );
    }
    const result = upsertPushSubscription(gate.state.db, {
      userId: gate.userId,
      endpoint: validated.subscription.endpoint,
      p256dh: validated.subscription.keys.p256dh,
      auth: validated.subscription.keys.auth,
      expirationTime: validated.subscription.expirationTime,
    });
    if (!result.ok) {
      writeAuditEvent(gate.state.db, {
        actorUserId: gate.userId,
        action: "push.subscribe",
        resourceType: "push_subscription",
        decision: "deny",
        reason: result.reason,
      });
      return c.json(
        {
          error:
            "This browser subscription belongs to another DeckTerm account",
          reason: result.reason,
        },
        409,
      );
    }
    writeAuditEvent(gate.state.db, {
      actorUserId: gate.userId,
      action: "push.subscribe",
      resourceType: "push_subscription",
      resourceId: result.id,
      decision: "allow",
    });
    return c.json({ ok: true });
  });

  app.delete("/api/notifications/push", async (c) => {
    const gate = await requirePushNotificationUser(c);
    if (!gate.ok) {
      return c.json(
        { error: "Push notifications unavailable", reason: gate.reason },
        gate.status,
      );
    }
    const body = await c.req.json().catch(() => null);
    const endpoint = (body as { endpoint?: unknown } | null)?.endpoint;
    if (typeof endpoint !== "string" || !endpoint || endpoint.length > 2048) {
      return c.json({ error: "Push endpoint required" }, 400);
    }
    const removed = deletePushSubscriptionForUser(
      gate.state.db,
      gate.userId,
      endpoint,
    );
    writeAuditEvent(gate.state.db, {
      actorUserId: gate.userId,
      action: "push.unsubscribe",
      resourceType: "push_subscription",
      decision: "allow",
      reason: removed ? "removed" : "already_absent",
    });
    return c.json({ ok: true, removed });
  });

  // Whose settings this request reads and writes (audit row M6, design
  // docs/plans/2026-12-12-one-identity-key-design.md): the person the login
  // resolves to, or the login itself where no person resolves. An identity
  // conflict fails closed with 403, as on every route that resolves the person.
  async function settingsOwnerFor(c: any): Promise<
    | { ok: true; db: FoundationState["db"]; owner: SettingsOwner }
    | { ok: false }
  > {
    const actor = getCurrentActor(c);
    const state = await getFoundationState();
    try {
      return {
        ok: true,
        db: state.db,
        owner: resolveSettingsOwner(state.db, actor, process.env),
      };
    } catch (err) {
      if (err instanceof IdentityConflictError) return { ok: false };
      throw err;
    }
  }

  const settingsIdentityConflict = (c: any) =>
    c.json({ error: "Identity conflict", reason: "identity_conflict" }, 403);

  // The answer of GET and PUT: the settings, the owner tag (the page keeps
  // it in memory and sends it with every PUT) and the versions of the two
  // lists (the page sends them back as `expect` with a list write).
  // One read: the settings and the versions come from the same rows.
  const settingsAnswer = (c: any, db: FoundationState["db"], owner: SettingsOwner) => {
    const rows = readSettingsRows(db, owner);
    return c.json({
      settings: settingsFromRows(rows),
      owner: settingsOwnerTag(owner),
      versions: settingsVersions(rows),
    });
  };

  // GET /api/settings — the person's UI settings (windows layout, dock,
  // prefs, saved commands, recent folders), the owner tag and list versions.
  app.get("/api/settings", async (c) => {
    const found = await settingsOwnerFor(c);
    if (!found.ok) return settingsIdentityConflict(c);
    return settingsAnswer(c, found.db, found.owner);
  });

  // PUT /api/settings { settings: { key: value | null }, owner?, expect? } —
  // merge semantics, null deletes a key. Values are opaque JSON owned by the
  // frontend; only the saved-commands and recent-folders lists have a checked
  // shape. `owner`: the tag the page read; another owner's tag (someone else
  // signed in on this browser since) is refused with 409
  // settings_owner_changed. `expect`: { list key: version | null } from the
  // page's last read; a list changed since is refused with 409
  // settings_changed. A write that would grow the owner's store past its
  // total bound (services/person-settings.ts) is refused with 400
  // settings_full. Either way nothing of the request is written.
  app.put("/api/settings", async (c) => {
    // Refuse an unauthenticated request (401) before its body is read.
    getCurrentActor(c);
    const body = await c.req.json().catch(() => null);
    const entries = (body as { settings?: unknown } | null)?.settings;
    if (!entries || typeof entries !== "object" || Array.isArray(entries)) {
      return c.json({ error: "settings object required" }, 400);
    }
    const ownerClaim = (body as { owner?: unknown }).owner;
    if (ownerClaim !== undefined && typeof ownerClaim !== "string") {
      return c.json({ error: "owner must be text" }, 400);
    }
    const expectValue = (body as { expect?: unknown }).expect;
    const expectProblem = validateSettingsExpect(expectValue);
    if (expectProblem) return c.json({ error: expectProblem }, 400);
    const record = entries as Record<string, unknown>;
    const keys = Object.keys(record);
    if (keys.length > SETTINGS_MAX_KEYS) {
      return c.json({ error: "too many settings keys" }, 400);
    }
    for (const key of keys) {
      if (!key || key.length > SETTINGS_MAX_KEY_LENGTH) {
        return c.json({ error: "invalid settings key" }, 400);
      }
      // B7 (D-B7-2, Codex #7): `policy.*` is reserved for the C3 admin-managed
      // per-user session policy store. Actor-scoped self-service must never be
      // able to squat on it — that would let users set their own limits.
      if (key === "policy" || key.startsWith("policy.")) {
        return c.json({ error: `reserved settings key: ${key}` }, 400);
      }
      const value = record[key];
      if (
        value !== null &&
        JSON.stringify(value).length > SETTINGS_MAX_VALUE_BYTES
      ) {
        return c.json({ error: `settings value too large: ${key}` }, 400);
      }
      // Saved commands and recent folders: bounded count, size and shape.
      // The server never runs or opens them; see services/person-settings.ts.
      const listProblem = validatePersonListSetting(key, value);
      if (listProblem) {
        return c.json({ error: `invalid ${key}: ${listProblem}` }, 400);
      }
    }
    const found = await settingsOwnerFor(c);
    if (!found.ok) return settingsIdentityConflict(c);
    if (ownerClaim !== undefined && ownerClaim !== settingsOwnerTag(found.owner)) {
      return c.json(
        {
          error: "This page was loaded for someone else; nothing was saved",
          reason: "settings_owner_changed",
        },
        409,
      );
    }
    // `attention.seen` merges per id by max against the stored value, so a
    // stale page cannot undo another device's "seen" (null still deletes).
    if (
      Object.prototype.hasOwnProperty.call(record, ATTENTION_SEEN_KEY) &&
      record[ATTENTION_SEEN_KEY] !== null
    ) {
      record[ATTENTION_SEEN_KEY] = mergeSeenMaps(
        readSettings(found.db, found.owner)[ATTENTION_SEEN_KEY],
        record[ATTENTION_SEEN_KEY],
      );
    }
    const written = writeSettings(
      found.db,
      found.owner,
      record,
      new Date(),
      (expectValue as Record<string, string | null> | undefined) ?? {},
    );
    if (!written.ok && written.reason === "settings_full") {
      // The total bound per owner (services/person-settings.ts): this write
      // would grow a store that is already at, or would pass, its bound.
      return c.json({ error: "settings store full", reason: "settings_full" }, 400);
    }
    if (!written.ok) {
      return c.json(
        {
          error: "The settings changed since this page read them; nothing was saved",
          reason: "settings_changed",
        },
        409,
      );
    }
    return settingsAnswer(c, found.db, found.owner);
  });

  // Which registered roots may the resolved actor see exactly (all of them,
  // or the ones it holds root.use on)? Read-only: never writes an audit row
  // (this is consulted on every settings-window open, and a deny here is an
  // expected, benign state — not a host-access attempt). Mirrors the allow
  // conditions of requireFoundationCapability("root.use", …) without the deny
  // side effects. The state and home folders are shown only with "all".
  async function actorPathVisibility(c: any): Promise<PathVisibility> {
    const none: PathVisibility = { all: false, rootIds: new Set() };
    if (isFoundationLegacyBypassEnabled()) return { all: true };
    const state = await getFoundationState();
    // Resolve like requireFoundationCapability, in its order: an identity
    // conflict and a disabled person see nothing, in the tunnel mode too,
    // which otherwise shows everything (also to a login without a person).
    // An owner/admin holds root.use through the role bundle (no grant rows
    // exist for it), an invited user's grants are keyed by the canonical
    // users.id.
    let canonical: { ownerId: string; user: FoundationUser | null };
    try {
      canonical = resolveCanonicalOwnerId(state, getCurrentActor(c));
    } catch (err) {
      if (err instanceof IdentityConflictError) return none;
      throw err;
    }
    if (canonical.user?.disabled) return none;
    if (isEdgeProtectedTunnelMode(process.env)) return { all: true };
    if (!isBootstrapComplete(state)) return none;
    if (
      canonical.user &&
      roleImpliesCapability(canonical.user.role, "root.use")
    ) {
      return { all: true };
    }
    const ownerId = canonical.ownerId;
    // One grant shows one root: the same per-root shape requireFileAccess
    // checks (hasScopedGrant also honours a "*" grant row).
    return {
      all: false,
      rootIds: new Set(
        state.roots
          .filter((root) =>
            hasScopedGrant(state.db, {
              userId: ownerId,
              capability: "root.use",
              resourceType: "root",
              resourceId: root.id,
            }),
          )
          .map((root) => root.id),
      ),
    };
  }

  // GET /api/settings/env-info — read-only, non-secret server config.
  //
  // Returns a HARDCODED allowlist of {key, value, description} rows. It NEVER
  // echoes arbitrary process.env, and never includes secret-shaped vars
  // (CF_ACCESS_*, *_TOKEN, *_SECRET, *_KEY). Path-valued config is COARSENED by
  // default (label + count) because raw host paths reveal topology, usernames,
  // and confinement boundaries — exact paths are revealed only to an actor that
  // already holds the filesystem capability (the same gate that lets them
  // browse those roots). Same actor gate as GET/PUT /api/settings; deliberately
  // NOT behind requireFileAccess so any authenticated actor can read the
  // non-path basics.
  app.get("/api/settings/env-info", async (c) => {
    // Resolve the actor (throws -> 401 for unauthenticated) just like
    // GET/PUT /api/settings.
    getCurrentActor(c);

    const env: Array<{ key: string; value: string; description: string }> = [];

    // --- Default (non-path) rows: shown to any authenticated actor. ---
    env.push({
      key: "PORT",
      value: String(process.env.PORT || "4174"),
      description: "HTTP port the server listens on.",
    });
    env.push({
      key: "DECKTERM_RUNTIME_ENV",
      value: String(
        process.env.DECKTERM_RUNTIME_ENV ||
          process.env.NODE_ENV ||
          "production",
      ),
      description: "Runtime environment (development or production).",
    });
    env.push({
      key: "TMUX_BACKEND",
      value: getBackendMode() === "tmux" ? "enabled" : "disabled",
      description:
        "Terminal backend: tmux (persists across reconnects) or raw PTY.",
    });
    env.push({
      key: "MAX_TERMINALS_PER_USER",
      value: String(MAX_TERMINALS_PER_USER),
      description: "Maximum concurrent terminals allowed per user.",
    });
    env.push({
      key: "DECKTERM_PUBLISH_MODE",
      value: String(process.env.DECKTERM_PUBLISH_MODE || "default"),
      description: "How the server is published (e.g. cloudflare-tunnel).",
    });

    // --- Path-valued rows: coarsened by default, exact only with capability. ---
    const visibility = await actorPathVisibility(c);
    const rootCount = ALLOWED_FILESYSTEM_ROOTS.length;
    const visibleRoots = visibility.all
      ? []
      : (await getFoundationState()).roots.filter((root) =>
          canSeeRoot(visibility, root.id),
        );

    if (visibility.all) {
      env.push({
        key: "ALLOWED_FILE_ROOTS",
        value: ALLOWED_FILESYSTEM_ROOTS.join(", "),
        description:
          "Filesystem roots terminals and file/git access are scoped to.",
      });
      env.push({
        key: "DECKTERM_STATE_DIR",
        value: DECKTERM_STATE_DIR,
        description: "Directory holding foundation state, sockets, and DB.",
      });
    } else if (visibleRoots.length > 0) {
      // A member sees the roots it holds root.use on, never the state folder.
      const hidden = rootCount - visibleRoots.length;
      env.push({
        key: "ALLOWED_FILE_ROOTS",
        value:
          visibleRoots.map((root) => root.path).join(", ") +
          (hidden > 0 ? `, and ${hidden} more (paths hidden)` : ""),
        description:
          "Filesystem roots you may use (the paths of other roots are hidden).",
      });
      env.push({
        key: "DECKTERM_STATE_DIR",
        value: "configured",
        description: "Server state directory (exact path hidden).",
      });
    } else {
      env.push({
        key: "ALLOWED_FILE_ROOTS",
        value: `${rootCount} allowed root${rootCount === 1 ? "" : "s"} configured`,
        description:
          "Number of filesystem roots access is scoped to (exact paths hidden).",
      });
      env.push({
        key: "DECKTERM_STATE_DIR",
        value: "configured",
        description: "Server state directory (exact path hidden).",
      });
    }

    return c.json({ env });
  });

  // Unmerged (conflict) XY codes from `git status --porcelain` (Track D slice
  // D3). Both sides of a merge conflict — deleted, added, or modified on each
  // side — get one of these two-letter codes; they must classify as "merge"
  // BEFORE the ordinary staged/changes split (a raw first-letter check would
  // otherwise mis-file e.g. "UU" into Staged, since "U" !== "?").
  const CONFLICT_XY_CODES = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);

  // GET /api/git/status?cwd=/path/to/repo
  app.get("/api/git/status", async (c) => {
    const cwd = c.req.query("cwd") || process.env.HOME;
    const g = await resolveGitCwd(c, cwd);
    if (!g.ok) {
      return c.json(g.body, { status: g.status as any });
    }
    // Its git calls may outlast Bun's 10 s idle rule (services/slow-answers.ts).
    allowSlowAnswer(c, "GET /api/git/status");

    try {
      // LC_ALL=C keeps git's stderr in English so the non-repository probe in
      // classifyGitStatusFailure() works under any service locale (a
      // translated "not a git repository" would otherwise surface as a 502).
      // Porcelain output itself is never localized. Brokered git runs with
      // the broker's own fixed environment (LANG defaults to C.UTF-8).
      const statusRes = await runGit(
        g.git,
        ["status", "--porcelain", "-z", "-uall", "-b"],
        undefined,
        GIT_PROBE_ENV,
      );
      const output = statusRes.output;
      const stderr = statusRes.stderr;
      const exitCode = statusRes.code;

      if (exitCode !== 0) {
        // An allowed non-repository is a normal SCM probe (HTTP 200), while
        // broker pressure and other operational Git failures stay non-2xx.
        const failure = classifyGitStatusFailure(exitCode, stderr);
        return c.json(failure.body, failure.status);
      }

      // -z: names arrive raw (no C quoting of non-ASCII or spaces), so the
      // panel's stage/diff/discard calls get a name that matches the file.
      const parsed = parseGitStatusPorcelainZ(output);
      const headerLine = parsed.header;
      // "main...origin/main [ahead 1, behind 2]" | "main" | "No commits yet on main"
      // "feat...origin/feat [gone]": the remote branch was deleted. Such a
      // branch has no upstream to pull from, and a push publishes it again.
      const trackMatch = headerLine.match(
        /^(.+?)(?:\.\.\.(\S+))?(?:\s+\[(?:(gone)|(?:ahead (\d+))?(?:, )?(?:behind (\d+))?)\])?$/,
      );
      const branch = trackMatch?.[1] || "unknown";
      const upstream = trackMatch?.[3] ? null : trackMatch?.[2] || null;
      const ahead = Number(trackMatch?.[4] || 0);
      const behind = Number(trackMatch?.[5] || 0);
      const files = parsed.entries.map(
        ({ rawStatus, path, oldPath }) => {
          const stagedStatus = rawStatus[0] === " " ? "" : rawStatus[0];
          const unstagedStatus = rawStatus[1] === " " ? "" : rawStatus[1];
          const isRenamed =
            stagedStatus === "R" ||
            unstagedStatus === "R" ||
            oldPath !== undefined;

          // Conflict classification uses the raw (unstripped) XY code — the
          // codes never contain a space, so this is safe before any trimming —
          // and takes priority over the staged/changes split (Track D D3).
          const conflicted = CONFLICT_XY_CODES.has(rawStatus);

          return {
            // Backward-compat field
            status: rawStatus.trim(),
            path,
            stagedStatus,
            unstagedStatus,
            isRenamed,
            conflicted,
            ...(oldPath ? { oldPath } : {}),
            section: conflicted
              ? "merge"
              : stagedStatus && stagedStatus !== "?"
                ? "staged"
                : "changes",
          };
        });

      // Absolute repo toplevel — lets callers (e.g. the explorer decorations)
      // map porcelain paths (repo-relative) to absolute paths. Best-effort:
      // null if the lookup fails, never breaks the status response.
      // rootInGrant: the panel's path calls really start in that top folder
      // (decideGitTop, the decision gitCwdAtTop() uses), so the page joins
      // status paths to `root` only then; `root` is then that folder as the
      // server spells it (gitStatusRoot), which the page compares with its
      // own folder, not git's real path. Otherwise it is git's top folder
      // line, also read through the one-flag form under a root helper older
      // than this release, for the explorer colours and for the page, which
      // builds a status path's file place from it and lets the file routes
      // refuse a place outside the granted folder.
      // rootUnknown (only when true): the decision gives neither a folder to
      // start in nor a top folder: it could not tell where the path calls
      // belong (a busy helper, a call killed at its time limit, git that
      // could not start, another fatal error of git), or it refused on an
      // answer it could not read (a top folder name with a line break, say).
      // root is then null and rootInGrant false, the page must not join
      // status paths onto any folder, and its path calls are refused until a
      // later status knows. Not a repository (git starts in the asked folder)
      // is not this case.
      let root: string | null = null;
      let rootInGrant = false;
      let rootUnknown = false;
      try {
        const decision = await decideGitTop(g.git, runGitTopProbe);
        root = gitStatusRoot(decision);
        rootInGrant = decision.fromTop;
        rootUnknown =
          decision.cannotTell === true ||
          (decision.start === null && decision.top === null);
      } catch {
        root = null;
        rootInGrant = false;
        rootUnknown = true;
      }

      return c.json({
        branch,
        upstream,
        ahead,
        behind,
        files,
        cwd,
        root,
        rootInGrant,
        ...(rootUnknown ? { rootUnknown: true } : {}),
      });
    } catch (err) {
      return c.json({ error: "Git status failed", message: String(err) }, 502);
    }
  });

  // GET /api/git/diff?cwd=...&path=... (optional path for single file)
  app.get("/api/git/diff", async (c) => {
    const cwd = c.req.query("cwd") || process.env.HOME;
    const path = c.req.query("path");
    const staged = c.req.query("staged");
    const commit = c.req.query("commit");
    const gitTop = c.req.query("gitTop");
    const g = await resolveGitCwd(c, cwd);
    if (!g.ok) {
      return c.json(g.body, { status: g.status as any });
    }

    if (
      typeof staged === "string" &&
      !["1", "0", "true", "false"].includes(staged.toLowerCase())
    ) {
      return c.json(
        { error: "Invalid query: staged must be one of 1,0,true,false" },
        400,
      );
    }

    // Same ref validation as /api/git/show and /api/git/commit-files: a value
    // that starts with a dash would reach `git show` as an option
    // (`--output=<file>` overwrites that file).
    if (commit && !isSafeGitRevision(commit)) {
      return c.json({ error: "Invalid commit reference" }, 400);
    }

    const stagedEnabled = staged === "1" || staged?.toLowerCase?.() === "true";
    if (stagedEnabled && commit) {
      return c.json(
        { error: "Invalid query: staged and commit cannot be combined" },
        400,
      );
    }

    // After the input checks above, before the first git call: its git calls
    // may outlast Bun's 10 s idle rule (services/slow-answers.ts).
    allowSlowAnswer(c, "GET /api/git/diff");
    // Without a path the diff names every change from the top folder
    // wherever git starts, so only the diff of a path is refused.
    const diffAt = await gitCwdAtTop(g.git, path ? gitTop : undefined);
    if (diffAt.at) g.git = diffAt.at;
    else if (path) return gitTopRefusal(c, "Git diff failed", diffAt.reason);
    try {
      let args: string[];
      if (commit) {
        args = ["show", "--format=", "--color=never", commit];
      } else if (stagedEnabled) {
        args = ["diff", "--staged", "--color=never"];
      } else {
        args = ["diff", "--color=never"];
      }

      if (path) {
        args.push("--", ...gitPathspecs(g.git.ctx.kind, [path]));
      }

      const { output, stderr, code: exitCode } = await runGit(
        g.git,
        args,
        undefined,
        GIT_PROBE_ENV,
      );

      if (exitCode !== 0) {
        return c.json(
          { error: "Git diff failed", message: gitReadFailure(stderr, "git failed") },
          400,
        );
      }

      // Untracked file fallback (working-tree, single-path, empty diff output):
      // plain `git diff -- <path>` produces no output for untracked files. Check
      // if the path is untracked (status "??") and, if so, re-run with
      // --no-index against /dev/null so the whole file appears as an addition.
      // NOTE: `git diff --no-index` exits with code 1 when files differ — treat
      // exit code 1 + non-empty stdout as SUCCESS (not an error). Only 400 on
      // exit code > 1.
      //
      // B4-S5: --no-index takes an ABSOLUTE path and is refused by the broker git
      // schema (it is an escape vector). It is therefore LEGACY-ONLY; under
      // isolation an untracked file simply shows in the tree without an inline
      // content preview (documented 1.0 limitation).
      if (
        g.git.ctx.kind === "legacy" &&
        !commit &&
        !stagedEnabled &&
        path &&
        output.trim() === ""
      ) {
        // Both calls go through runGit like every other read-only git call:
        // hardened (no fsmonitor, hooks or external diff) and with the
        // sanitized terminal environment instead of the service's own.
        const cwd = g.git.reldir ? join(g.git.root, g.git.reldir) : g.git.root;
        const statusRes = await runGit(g.git, [
          "status",
          "--porcelain",
          "--",
          ...gitPathspecs(g.git.ctx.kind, [path]),
        ]);
        const statusOut = statusRes.output;
        const statusExit = statusRes.code;

        if (statusExit === 0 && statusOut.trimStart().startsWith("??")) {
          // Resolve the absolute path for --no-index (git diff --no-index
          // expects real filesystem paths, not relative-to-cwd)
          const absPath = resolve(cwd, path);
          // git compares what a link to a folder holds, so a link that
          // leads out of the allowed roots is refused like every other path.
          if ((await wayOfPath(absPath)).kind === "leaves")
            return c.json(leavesRootsBody(absPath), 403);
          const noIndexRes = await runGit(g.git, [
            "diff",
            "--no-index",
            "--color=never",
            "--",
            "/dev/null",
            absPath,
          ]);
          const noIndexOut = noIndexRes.output;
          const noIndexErr = noIndexRes.stderr;
          const noIndexExit = noIndexRes.code;

          // exit 1 + non-empty stdout = files differ (expected for untracked)
          if (
            noIndexExit === 0 ||
            (noIndexExit === 1 && noIndexOut.length > 0)
          ) {
            return c.json({
              diff: noIndexOut,
              cwd,
              path,
              staged: 0,
              commit: null,
            });
          }
          if (noIndexExit > 1) {
            return c.json(
              {
                error: "Git diff failed",
                message: noIndexErr.trim() || "git diff --no-index failed",
              },
              400,
            );
          }
        }
      }

      return c.json({
        diff: output,
        cwd,
        path,
        staged: stagedEnabled ? 1 : 0,
        commit: commit || null,
      });
    } catch (err) {
      return c.json({ error: "Git diff failed", message: String(err) }, 400);
    }
  });

  // Shared `git add -- <paths>` staging step. Used by both /api/git/stage and
  // /api/git/resolve-stage (Track D slice D3's merge-resolve flow reuses this
  // exact code path rather than growing a second staging implementation).
  async function stagePathsInternal(
    git: GitCwd,
    paths: string[],
    seenTop?: string,
  ): Promise<
    | { ok: true }
    | { ok: false; message: string }
    | { ok: false; refused: GitTopReason }
  > {
    const top = await gitCwdAtTop(git, seenTop);
    if (!top.at) return { ok: false, refused: top.reason };
    const result = await runGit(top.at, [
      "add",
      "--",
      ...gitPathspecs(top.at.ctx.kind, paths),
    ]);
    if (!result.ok) {
      return { ok: false, message: result.stderr.trim() };
    }
    return { ok: true };
  }

  // POST /api/git/stage { cwd, paths: string[], gitTop?: string }
  app.post("/api/git/stage", async (c) => {
    const body = await readJsonObjectBody(c.req);
    const { cwd, paths } = body;

    const g = await resolveGitCwd(c, cwd);
    if (!g.ok) {
      return c.json(g.body, { status: g.status as any });
    }

    if (!paths || !Array.isArray(paths) || paths.length === 0) {
      return c.json({ error: "Paths required" }, 400);
    }
    const seen = readSeenGitTop(body.gitTop);
    if (!seen.ok) return invalidSeenGitTop(c);

    const stageChange = await beginPanelChange(c, "git.stage", g.rootId, {
      paths: paths.length,
      brokered: g.git.ctx.kind === "brokered",
    });
    if (!stageChange.ok) return stageChange.response;
    try {
      const result = await stagePathsInternal(g.git, paths, seen.top);
      if (!result.ok) {
        await stageChange.failed();
        if ("refused" in result) {
          return gitTopRefusal(c, "Git add failed", result.refused);
        }
        return c.json(
          { error: "Git add failed", message: result.message },
          400,
        );
      }
      return c.json({ ok: true });
    } catch (err) {
      await stageChange.failed();
      return c.json({ error: "Git add failed", message: String(err) }, 400);
    }
  });

  // POST /api/git/resolve-stage { cwd, paths: string[], resolution: "ours"|"theirs"|"both", gitTop?: string }
  //
  // Thin staging step for the merge-conflict resolve flow (Track D slice D3).
  // The file content transform itself already happened client-side
  // (web/merge-conflicts.js resolveConflicts()) and was written back through
  // the EXISTING PUT /api/files/content route (atomic, mapped-uid, mtime-
  // guarded — audited there as file.write). This route only stages the
  // resolved path(s) via the same `git add` code path /api/git/stage uses, and
  // writes the explicit `merge.resolve` audit row the plain stage route lacks
  // (Codex F10): decision (allow/deny), path count + resolution mode — NEVER
  // file content.
  app.post("/api/git/resolve-stage", async (c) => {
    const body = await readJsonObjectBody(c.req);
    const { cwd, paths, resolution } = body;

    const g = await resolveGitCwd(c, cwd);
    if (!g.ok) {
      return c.json(g.body, { status: g.status as any });
    }

    const VALID_RESOLUTIONS = new Set(["ours", "theirs", "both"]);
    const state = await getFoundationState();
    const personId = auditPersonId(state, getCurrentActor(c));
    const pathCount = Array.isArray(paths) ? paths.length : 0;

    if (
      !paths ||
      !Array.isArray(paths) ||
      paths.length === 0 ||
      typeof resolution !== "string" ||
      !VALID_RESOLUTIONS.has(resolution)
    ) {
      writeAuditEvent(state.db, {
        actorUserId: personId,
        action: "merge.resolve",
        resourceType: "root",
        decision: "deny",
        reason: "invalid_request",
        data: { pathCount, resolution: resolution ?? null },
      });
      return c.json(
        {
          error: "paths and a valid resolution (ours/theirs/both) are required",
        },
        400,
      );
    }
    const seen = readSeenGitTop(body.gitTop);
    if (!seen.ok) {
      writeAuditEvent(state.db, {
        actorUserId: personId,
        action: "merge.resolve",
        resourceType: "root",
        decision: "deny",
        reason: "invalid_request",
        data: { pathCount, resolution },
      });
      return invalidSeenGitTop(c);
    }

    try {
      const result = await stagePathsInternal(g.git, paths, seen.top);
      if (!result.ok) {
        const refused = "refused" in result ? result.refused : null;
        writeAuditEvent(state.db, {
          actorUserId: personId,
          action: "merge.resolve",
          resourceType: "root",
          decision: "deny",
          reason: refused ?? "stage_failed",
          data: { pathCount, resolution },
        });
        if ("refused" in result) {
          return gitTopRefusal(c, "Git add failed", result.refused);
        }
        return c.json(
          { error: "Git add failed", message: result.message },
          400,
        );
      }
      writeAuditEvent(state.db, {
        actorUserId: personId,
        action: "merge.resolve",
        resourceType: "root",
        decision: "allow",
        reason: "resolve_stage",
        data: { pathCount, resolution },
      });
      return c.json({ ok: true });
    } catch (err) {
      writeAuditEvent(state.db, {
        actorUserId: personId,
        action: "merge.resolve",
        resourceType: "root",
        decision: "deny",
        reason: "error",
        data: { pathCount, resolution },
      });
      return c.json({ error: "Git add failed", message: String(err) }, 400);
    }
  });

  // POST /api/git/unstage { cwd, paths: string[], gitTop?: string }
  app.post("/api/git/unstage", async (c) => {
    const body = await readJsonObjectBody(c.req);
    const { cwd, paths } = body;

    const g = await resolveGitCwd(c, cwd);
    if (!g.ok) {
      return c.json(g.body, { status: g.status as any });
    }

    if (!paths || !Array.isArray(paths) || paths.length === 0) {
      return c.json({ error: "Paths required" }, 400);
    }
    const seen = readSeenGitTop(body.gitTop);
    if (!seen.ok) return invalidSeenGitTop(c);

    let unstageChange: PanelChange | null = null;
    try {
      const top = await gitCwdAtTop(g.git, seen.top);
      if (!top.at) return gitTopRefusal(c, "Git restore failed", top.reason);
      unstageChange = await beginPanelChange(c, "git.unstage", g.rootId, {
        paths: paths.length,
        brokered: g.git.ctx.kind === "brokered",
      });
      if (!unstageChange.ok) return unstageChange.response;
      const result = await runGit(top.at, [
        "restore",
        "--staged",
        "--",
        ...gitPathspecs(top.at.ctx.kind, paths),
      ]);
      if (!result.ok) {
        await unstageChange.failed();
        return c.json(
          { error: "Git restore failed", message: result.stderr.trim() },
          400,
        );
      }
      return c.json({ ok: true });
    } catch (err) {
      if (unstageChange?.ok) await unstageChange.failed();
      return c.json({ error: "Git restore failed", message: String(err) }, 400);
    }
  });

  // POST /api/git/commit { cwd, message }
  app.post("/api/git/commit", async (c) => {
    const body = await readJsonObjectBody(c.req);
    const { cwd, message, amend } = body;

    const g = await resolveGitCwd(c, cwd);
    if (!g.ok) {
      return c.json(g.body, { status: g.status as any });
    }

    if (!message?.trim()) {
      return c.json({ error: "Message required" }, 400);
    }

    const commitChange = await beginPanelChange(c, "git.commit", g.rootId, {
      amend: Boolean(amend),
      brokered: g.git.ctx.kind === "brokered",
    });
    if (!commitChange.ok) return commitChange.response;
    try {
      const args = amend
        ? ["commit", "--amend", "-m", message]
        : ["commit", "-m", message];
      const result = await runGit(g.git, args);

      if (!result.ok) {
        await commitChange.failed();
        // git reports the common failure ("nothing to commit") on stdout, not
        // stderr — fall back to stdout so the panel shows a real reason instead
        // of an empty "Commit failed:" line.
        const reason =
          result.stderr.trim() || result.output.trim() || "git commit failed";
        return c.json({ error: "Commit failed", message: reason }, 400);
      }

      return c.json({ ok: true, output: result.output });
    } catch (err) {
      await commitChange.failed();
      return c.json({ error: "Git commit failed", message: String(err) }, 400);
    }
  });

  // GET /api/git/branches?cwd=...
  app.get("/api/git/branches", async (c) => {
    const cwd = c.req.query("cwd") || process.env.HOME;
    const g = await resolveGitCwd(c, cwd);
    if (!g.ok) {
      return c.json(g.body, { status: g.status as any });
    }
    // Its git calls may outlast Bun's 10 s idle rule (services/slow-answers.ts).
    allowSlowAnswer(c, "GET /api/git/branches");

    try {
      // LC_ALL=C keeps git's "not a git repository" in English (see the
      // status route); branch names are never translated.
      const { ok, output, stderr } = await runGit(
        g.git,
        ["branch", "-a", "--format=%(refname:short)"],
        undefined,
        GIT_PROBE_ENV,
      );
      // A folder that is not a repository is an answer, not a failure: the
      // command palette keeps it for a short time, like a good answer.
      // git's own message at the start of a line (gitNoWorkTreeMessage), not
      // the words anywhere: a folder name inside another message could hold
      // them.
      if (!ok && gitNoWorkTreeMessage(stderr) === "not_a_repository") {
        return c.json({
          error: "Not a git repository",
          reason: "not_a_repository",
          isRepository: false,
        });
      }
      // The root helper refused the folder (slice I14, fix round 1).
      if (!ok && stderr.startsWith(`${BROKER_LINK_UNTRUSTED_REASON}:`)) {
        return c.json(
          {
            error: "Git branch failed",
            reason: BROKER_LINK_UNTRUSTED_REASON,
            message: BROKER_LINK_UNTRUSTED_MESSAGE,
          },
          403,
        );
      }
      // Any other git failure is a failure, not an empty repository: the
      // same answer as this route's own catch and the neighbouring git
      // routes, so the page drops it and asks again.
      if (!ok) {
        return c.json(
          { error: "Git branch failed", message: stderr.trim() || "git failed" },
          400,
        );
      }
      const branches = output.trim().split("\n").filter(Boolean);
      return c.json({ branches, cwd });
    } catch (err) {
      return c.json({ error: "Git branch failed", message: String(err) }, 400);
    }
  });

  // GET /api/git/log?cwd=...&limit=50&path= (path = per-file history)
  app.get("/api/git/log", async (c) => {
    const cwd = c.req.query("cwd") || process.env.HOME;
    const parsedLimit = parseInt(c.req.query("limit") || "50");
    // A negative --max-count means "no limit" to git: clamp to 1..200.
    const limit = Number.isNaN(parsedLimit)
      ? 50
      : Math.max(1, Math.min(parsedLimit, 200));
    const path = c.req.query("path");
    const gitTop = c.req.query("gitTop");

    const g = await resolveGitCwd(c, cwd);
    if (!g.ok) {
      return c.json(g.body, { status: g.status as any });
    }

    // Only ".." as a whole part leads out of a folder; "a..b.txt" and
    // "[...slug].tsx" are ordinary names.
    if (path && (path.startsWith("/") || path.split("/").includes(".."))) {
      return c.json({ error: "Invalid path" }, 400);
    }
    // After the input check, before the first git call: its git calls may
    // outlast Bun's 10 s idle rule (services/slow-answers.ts).
    allowSlowAnswer(c, "GET /api/git/log");

    // A file's history names the file as git status does, from the
    // repository's top folder (the page sends that path), so it starts where
    // the panel's path calls start (gitCwdAtTop, the same decision) and is
    // refused with the same reason when that folder cannot be used. The
    // history of the whole repository is the same wherever git starts, so it
    // stays in the asked folder.
    if (path) {
      const logAt = await gitCwdAtTop(g.git, gitTop);
      if (!logAt.at) return gitTopRefusal(c, "Git log failed", logAt.reason);
      g.git = logAt.at;
    }

    try {
      const args = [
        "log",
        `--max-count=${limit}`,
        "--format=%h|%H|%s|%an|%aI",
        "--graph",
        "--",
      ];
      if (path) args.push(...gitPathspecs(g.git.ctx.kind, [path]));
      const { ok, output, stderr } = await runGit(
        g.git,
        args,
        undefined,
        GIT_PROBE_ENV,
      );
      if (!ok) {
        // git log fails in a repository that has no commit yet; that is an
        // empty history. Any other failure is answered as one.
        if (await gitHasNoCommitYet(g.git)) return c.json({ commits: [], cwd });
        return c.json(
          { error: "Git log failed", message: gitReadFailure(stderr, "git failed") },
          400,
        );
      }

      const commits = output
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          // Parse graph prefix (*, |, etc) and commit data
          const graphMatch = line.match(/^([*|\\ \/]+)\s*(.*)$/);
          const graph = graphMatch ? graphMatch[1] : "";
          const data = graphMatch ? graphMatch[2] : line;

          // The isolation broker allowlists this format string verbatim, so
          // it keeps "|". Hashes and the ISO date never hold one: the subject
          // is everything between the second "|" and the last two fields.
          const parts = data.split("|");
          if (parts.length >= 5) {
            return {
              hash: parts[0],
              fullHash: parts[1],
              message: parts.slice(2, -2).join("|"),
              author: parts[parts.length - 2],
              date: parts[parts.length - 1],
              graph: graph.trim(),
            };
          }
          return null;
        })
        .filter(Boolean);

      return c.json({ commits, cwd });
    } catch (err) {
      return c.json({ error: "Git log failed", message: String(err) }, 400);
    }
  });

  // GET /api/git/commit-files?cwd=...&commit=<sha> — the files changed in a
  // single commit (vs its first parent, a merge too; --root lets the initial
  // commit list its files). Powers the SCM History repo-scope "expand a commit
  // to its files" view, where each file opens a single-file commit diff. Returns
  // { files: [{ status, path }], cwd, commit }.
  app.get("/api/git/commit-files", async (c) => {
    const cwd = c.req.query("cwd") || process.env.HOME;
    const commit = c.req.query("commit");
    const g = await resolveGitCwd(c, cwd);
    if (!g.ok) {
      return c.json(g.body, { status: g.status as any });
    }
    // Same ref validation as /api/git/show.
    if (!commit || !isSafeGitRevision(commit)) {
      return c.json({ error: "Invalid commit reference" }, 400);
    }
    // After the ref check, before the git call: it may outlast Bun's 10 s
    // idle rule (services/slow-answers.ts).
    allowSlowAnswer(c, "GET /api/git/commit-files");
    let res = await gitChangedFiles(g.git, commit);
    if (res.ok && !res.output) {
      // diff-tree prints nothing for a merge commit: ask for the difference
      // to its first parent. A first commit without a file has no parent, and
      // git does not know the revision then; its empty list stands.
      const merged = await gitChangedFiles(g.git, commit, "^-1");
      if (merged.ok || !gitRevisionUnknown(merged.stderr)) res = merged;
    }
    if (!res.ok) {
      return c.json(
        { error: "Git diff-tree failed", message: gitReadFailure(res.stderr, "") },
        400,
      );
    }
    // Without -z git prints some names in quotes: the root helper allows only
    // this form of the call, so the names are read back here.
    return c.json({ files: parseGitNameStatus(res.output), cwd, commit });
  });

  // POST /api/git/checkout { cwd, branch }
  app.post("/api/git/checkout", async (c) => {
    const body = await readJsonObjectBody(c.req);
    const { cwd, branch } = body;

    const g = await resolveGitCwd(c, cwd);
    if (!g.ok) {
      return c.json(g.body, { status: g.status as any });
    }

    // A leading dash would reach git as an option (`-f` discards every
    // uncommitted change to tracked files).
    if (
      !branch ||
      typeof branch !== "string" ||
      branch.startsWith("-") ||
      !/^[\w\-\/\.]+$/.test(branch)
    ) {
      return c.json({ error: "Invalid branch name" }, 400);
    }

    const checkoutChange = await beginPanelChange(c, "git.checkout", g.rootId, {
      brokered: g.git.ctx.kind === "brokered",
    });
    if (!checkoutChange.ok) return checkoutChange.response;
    try {
      const { stderr, code: exitCode } = await runGit(g.git, [
        "checkout",
        branch,
        "--",
      ]);

      if (exitCode !== 0) {
        await checkoutChange.failed();
        return c.json({ error: "Checkout failed", message: stderr }, 400);
      }

      return c.json({ success: true, branch });
    } catch (err) {
      await checkoutChange.failed();
      return c.json(
        { error: "Git checkout failed", message: String(err) },
        400,
      );
    }
  });

  // POST /api/git/branch { cwd, action: "create"|"delete", name, checkout?, force? }
  app.post("/api/git/branch", async (c) => {
    const body = await readJsonObjectBody(c.req);
    const { cwd, action, name, checkout, force } = body;
    const g = await resolveGitCwd(c, cwd);
    if (!g.ok) {
      return c.json(g.body, { status: g.status as any });
    }
    if (!["create", "delete"].includes(action)) {
      return c.json({ error: "Invalid branch action" }, 400);
    }
    if (!name || typeof name !== "string" || !/^(?!-)[\w\-\/\.]+$/.test(name)) {
      return c.json({ error: "Invalid branch name" }, 400);
    }
    const args =
      action === "create"
        ? checkout
          ? ["checkout", "-b", name]
          : ["branch", name]
        : ["branch", force ? "-D" : "-d", name];
    const branchChange = await beginPanelChange(c, "git.branch", g.rootId, {
      op: action === "create" ? "create" : "delete",
      checkout: action === "create" && Boolean(checkout),
      force: action === "delete" && Boolean(force),
      brokered: g.git.ctx.kind === "brokered",
    });
    if (!branchChange.ok) return branchChange.response;
    let result: Awaited<ReturnType<typeof runGit>>;
    try {
      result = await runGit(g.git, args);
    } catch (err) {
      await branchChange.failed();
      throw err;
    }
    if (!result.ok) {
      await branchChange.failed();
      const reason =
        result.stderr.trim() || result.output.trim() || "git branch failed";
      return c.json({ error: "Git branch failed", message: reason }, 400);
    }
    return c.json({ ok: true, name, action });
  });

  // The stashes as git lists them now. `listId` names this very list: a stash
  // that is added, removed or replaced gives another one. The root helper
  // allows one fixed form without the commits' ids; there a stash that was
  // replaced by one with the same words is not noticed.
  const readStashes = async (git: GitCwd) => {
    const brokered = git.ctx.kind === "brokered";
    const result = await runGit(git, [
      "stash",
      "list",
      brokered ? "--format=%gd%x09%s" : "--format=%gd%x09%H%x09%s",
    ]);
    if (!result.ok) return { ok: false as const, stderr: result.stderr };
    const rows = result.output
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split("\t"));
    return {
      ok: true as const,
      // Without the first field: with log.date set it holds the stash's age.
      listId: new Bun.CryptoHasher("sha256")
        .update(JSON.stringify(rows.map((row) => row.slice(1))))
        .digest("hex"),
      stashes: rows.map((row, index) => ({
        index,
        ref: row[0],
        message: row.slice(brokered ? 1 : 2).join("\t"),
      })),
    };
  };

  // GET /api/git/stash?cwd= — list stashes
  app.get("/api/git/stash", async (c) => {
    const cwd = c.req.query("cwd") || process.env.HOME;
    const g = await resolveGitCwd(c, cwd);
    if (!g.ok) {
      return c.json(g.body, { status: g.status as any });
    }
    // Its git calls may outlast Bun's 10 s idle rule (services/slow-answers.ts).
    allowSlowAnswer(c, "GET /api/git/stash");
    const listed = await readStashes(g.git);
    if (!listed.ok) {
      return c.json(
        { error: "Git stash failed", message: listed.stderr.trim() },
        400,
      );
    }
    return c.json({ stashes: listed.stashes, listId: listed.listId, cwd });
  });

  // POST /api/git/stash { cwd, action: "push"|"pop"|"apply"|"drop", message?, index?, listId? }
  // listId: the list in which `index` was chosen (GET /api/git/stash). When
  // the stashes changed since, the position names another one: 409, and nothing
  // is done.
  app.post("/api/git/stash", async (c) => {
    const body = await readJsonObjectBody(c.req);
    const { cwd, action, message, index, listId } = body;
    const g = await resolveGitCwd(c, cwd);
    if (!g.ok) {
      return c.json(g.body, { status: g.status as any });
    }
    // The op is taken from this list, not from the request, so the audit
    // row below can only ever hold one of these four words.
    const stashOp = (["push", "pop", "apply", "drop"] as const).find(
      (op) => op === action,
    );
    if (!stashOp) {
      return c.json({ error: "Invalid stash action" }, 400);
    }
    if (index !== undefined && (!Number.isInteger(index) || index < 0)) {
      return c.json({ error: "Invalid stash index" }, 400);
    }
    if (listId !== undefined && typeof listId !== "string") {
      return c.json({ error: "Invalid stash list" }, 400);
    }
    if (listId !== undefined && stashOp !== "push") {
      const listed = await readStashes(g.git);
      if (!listed.ok) {
        return c.json(
          { error: "Git stash failed", message: listed.stderr.trim() },
          400,
        );
      }
      if (listed.listId !== listId) {
        return c.json(
          {
            error: "Git stash failed",
            reason: "stash_list_changed",
            message: "the stashes changed in the meantime, so nothing was done",
          },
          409,
        );
      }
    }
    const args: string[] = ["stash", stashOp];
    if (stashOp === "push") {
      args.push("--include-untracked");
      if (typeof message === "string" && message.trim()) {
        args.push("-m", message.trim());
      }
    } else if (index !== undefined) {
      args.push(`stash@{${index}}`);
    }
    const stashChange = await beginPanelChange(c, "git.stash", g.rootId, {
      op: stashOp,
      brokered: g.git.ctx.kind === "brokered",
    });
    if (!stashChange.ok) return stashChange.response;
    let result: Awaited<ReturnType<typeof runGit>>;
    try {
      result = await runGit(g.git, args);
    } catch (err) {
      await stashChange.failed();
      throw err;
    }
    if (!result.ok) {
      await stashChange.failed();
      const reason =
        result.stderr.trim() || result.output.trim() || "git stash failed";
      return c.json({ error: "Git stash failed", message: reason }, 400);
    }
    return c.json({ ok: true, output: result.output });
  });

  // POST /api/git/discard { cwd, paths: string[], confirm: true, untracked? }
  // Destructive: confirm is required by contract; untracked files are removed
  // via `git clean` (restore can't touch them), tracked via `git restore`
  // after it; a staged deletion is unstaged first and so comes back.
  // Git goes on after a path that it cannot remove or restore, so a failure
  // answer says what may already be done. When the restore fails after a clean
  // that worked, its `discarded` holds `untracked` only.
  // untracked: true means the untracked files at the paths and nothing else,
  // which is what the panel's Untracked rows ask for: a staged deletion and a
  // new file at its path are two rows with one path.
  // `kept` in the answer: untracked files that are still there and untracked
  // folders of which something stayed (git clean leaves what is ignored by
  // then); they are not among the discarded ones. `staged`: files
  // that were left because all their changes are staged.
  app.post("/api/git/discard", async (c) => {
    const body = await readJsonObjectBody(c.req);
    const { cwd, paths, confirm } = body;
    const g = await resolveGitCwd(c, cwd);
    if (!g.ok) {
      return c.json(g.body, { status: g.status as any });
    }
    if (
      !Array.isArray(paths) ||
      paths.length === 0 ||
      paths.some((p) => typeof p !== "string")
    ) {
      return c.json({ error: "Paths required" }, 400);
    }
    if (confirm !== true) {
      return c.json(
        { error: "Confirmation required", reason: "confirm_required" },
        400,
      );
    }
    const seen = readSeenGitTop(body.gitTop);
    if (!seen.ok) return invalidSeenGitTop(c);
    const discardAt = await gitCwdAtTop(g.git, seen.top);
    if (!discardAt.at) {
      return gitTopRefusal(c, "Git restore failed", discardAt.reason);
    }
    g.git = discardAt.at;
    // The route's own reads of the status, before it changes anything, with
    // git's messages in English (gitReadFailure reads them).
    // -z: names arrive raw; without it git C-quotes a name with a space or
    // a non-ASCII character and restore/clean would get the quoted text.
    const readStatus = (paths: string[], ...mode: string[]) =>
      runGit(
        g.git,
        [
          "status",
          "--porcelain",
          "-z",
          ...mode,
          "--",
          ...gitPathspecs(g.git.ctx.kind, paths),
        ],
        undefined,
        GIT_PROBE_ENV,
      );
    const statusFailed = (stderr: string) =>
      c.json(
        { error: "Git status failed", message: gitReadFailure(stderr, "") },
        400,
      );
    const status = await readStatus(paths, ...untrackedMode(g.git.ctx.kind));
    if (!status.ok) return statusFailed(status.stderr);
    const untracked: string[] = [];
    const tracked: string[] = [];
    // A rename record contributes only its new path: the old one is gone
    // from the index, so `restore --worktree` would reject it.
    // An untracked file asked for by its own path is only removed: the
    // tracked files that status lists below its name are not touched.
    const listed = parseGitStatusPorcelainZ(status.output).entries;
    const named = entriesToDiscard(paths, listed).filter(
      ({ rawStatus }) => body.untracked !== true || rawStatus === "??",
    );
    // Changes that are all staged stay as they are, and the answer says so.
    const staged = named
      .filter(({ rawStatus }) => isOnlyStaged(rawStatus))
      .map(({ path }) => path);
    const entries = named.filter(({ rawStatus }) => !isOnlyStaged(rawStatus));
    for (const { rawStatus, path } of entries) {
      (rawStatus === "??" ? untracked : tracked).push(path);
    }
    // git restore removes what sits in the way of a file it writes back, so
    // the route looks first, as the person, and refuses the whole request; an
    // untracked repository, which git clean would silently keep, is refused too.
    // Something that appears in the way between this look and git's own work
    // is still lost.
    const fx = getFsExecutor(g.git.ctx);
    let refusal: DiscardRefusal | null;
    try {
      refusal = await checkDiscard(
        fx,
        g.git.root,
        g.git.reldir,
        {
          tracked: entries.filter(({ rawStatus }) => rawStatus !== "??"),
          untracked,
          requested: paths,
          listed,
        },
      );
    } catch (err) {
      return fsErrorResponse(c, err, "Discard refused");
    }
    if (!refusal && entries.length === 0) {
      refusal = staged.length > 0 ? onlyStagedRefusal(staged) : nothingRefusal(paths);
    }
    // The same for a repository deeper in an untracked folder. Git itself is
    // asked, in one call, however many folders there are.
    const folders = untracked.filter((path) => path.endsWith("/"));
    if (!refusal && folders.length > 0) {
      const inside = await readStatus(folders, "-uall");
      if (!inside.ok) return statusFailed(inside.stderr);
      const files = parseGitStatusPorcelainZ(inside.output).entries.map(({ path }) => path);
      try {
        const bare = await bareRepositories(fx, g.git.root, g.git.reldir, files);
        refusal = repositoryInside(folders, [...files, ...bare]);
      } catch (err) {
        return fsErrorResponse(c, err, "Discard refused");
      }
    }
    // The last look at a staged deletion that is to be brought back.
    const deleted = entries
      .filter(({ rawStatus }) => rawStatus === "D ")
      .map(({ path }) => path);
    if (!refusal && deleted.length > 0) {
      const around = await readStatus(placesOf(deleted));
      if (!around.ok) return statusFailed(around.stderr);
      refusal = stagedInPlaceOf(
        deleted,
        parseGitStatusPorcelainZ(around.output).entries,
      );
    }
    if (refusal) return c.json({ error: "Discard refused", ...refusal }, 409);
    // The counts come from the status read above, before anything changes.
    const discardChange = await beginPanelChange(c, "git.discard", g.rootId, {
      tracked: tracked.length,
      untracked: untracked.length,
      brokered: g.git.ctx.kind === "brokered",
    });
    if (!discardChange.ok) return discardChange.response;
    // git clean first: the ignore rules on the disk, by which the person's list
    // was made, decide what it removes. An ignore file that git restore writes
    // back (a .gitignore, or the file core.excludesFile names) changes them.
    let kept: string[] = [];
    try {
      if (untracked.length > 0) {
        const res = await runGit(g.git, [
          "clean",
          "-f",
          "--",
          ...gitPathspecs(g.git.ctx.kind, untracked),
        ]);
        if (!res.ok) {
          await discardChange.failed();
          const reason = res.stderr.trim();
          return c.json(
            {
              error: "Git clean failed",
              // git clean goes on after a file that it cannot remove.
              message: `Some of the untracked files may already have been removed${
                tracked.length > 0
                  ? ", and the changes of the other files were left as they are"
                  : ""
              }: ${reason}`,
              ...(staged.length > 0 ? { staged } : {}),
            },
            400,
          );
        }
        // Looked at before the restore, so that a failure there can tell too.
        kept = await untrackedLeft(fx, g.git.root, g.git.reldir, untracked);
      }
      const removed = untracked.filter((path) => !kept.includes(path));
      const done: string[] = [];
      if (untracked.length > 0) {
        done.push(
          kept.length > 0
            ? "the untracked files that Git does not ignore were removed"
            : "the untracked files were removed",
        );
      }
      // A staged deletion is unstaged first; its file is then written back
      // like any other one that is missing.
      for (const [side, files] of [
        ["--staged", deleted],
        ["--worktree", tracked],
      ] as const) {
        if (files.length === 0) continue;
        const res = await runGit(g.git, [
          "restore",
          side,
          "--",
          ...gitPathspecs(g.git.ctx.kind, files),
        ]).catch((err) => {
          if (done.length === 0) throw err;
          return { ok: false, stderr: "git could not be run again" };
        });
        if (!res.ok) {
          await discardChange.failed();
          // git restore goes on after a file that it cannot write, and a hook
          // can fail after all of them: what was restored is not known.
          const told = [
            ...done,
            "some of the changed files may already have been restored",
          ].join(", and ");
          const reason = res.stderr.trim();
          return c.json(
            {
              error: "Git restore failed",
              message: `${told[0].toUpperCase()}${told.slice(1)}${reason ? `: ${reason}` : ""}`,
              ...(untracked.length > 0 ? { discarded: { untracked: removed } } : {}),
              ...(kept.length > 0 ? { kept } : {}),
              ...(staged.length > 0 ? { staged } : {}),
            },
            400,
          );
        }
        if (side === "--staged") done.push("the deletion is no longer staged");
      }
      return c.json({
        ok: true,
        discarded: { tracked, untracked: removed },
        ...(kept.length > 0 ? { kept } : {}),
        ...(staged.length > 0 ? { staged } : {}),
      });
    } catch (err) {
      await discardChange.failed();
      throw err;
    }
  });

  // POST /api/git/push { cwd, remote?, branch?, setUpstream? }
  // POST /api/git/pull { cwd, remote?, branch? }
  // POST /api/git/fetch { cwd, remote? }
  // Network ops get a longer timeout; GIT_TERMINAL_PROMPT=0 (runGit) makes
  // credential prompts fail fast instead of hanging the request. No --force
  // and no --rebase by design — conflicts belong in the terminal.
  // Leading dash is rejected so a ref can never be parsed as a git flag
  // (argv smuggling, e.g. remote="--force").
  const GIT_REF_RE = /^(?!-)[\w\-\/\.]+$/;
  for (const op of ["push", "pull", "fetch"] as const) {
    app.post(`/api/git/${op}`, async (c) => {
      const body = await readJsonObjectBody(c.req);
      const { cwd, remote, branch, setUpstream } = body;
      const g = await resolveGitCwd(c, cwd);
      if (!g.ok) {
        return c.json(g.body, { status: g.status as any });
      }
      // Network git needs credential-helper + network execution the broker git
      // profile deliberately does not support (B4 D-B4-6); under isolation it is
      // permanently unsupported — conflict/remote work belongs in the terminal.
      if (g.git.ctx.kind === "brokered") {
        // Slice I12: surface and reason from the one list the status reads.
        const { surface, reason } = isolationSurface("git");
        const state = await getFoundationState();
        writeAuditEvent(state.db, {
          actorUserId: auditPersonId(state, getCurrentActor(c)),
          action: "surface.access",
          resourceType: "surface",
          resourceId: `git.${op}`,
          decision: "deny",
          reason,
          data: { surface, op, osIsolation: true },
        });
        return c.json(
          {
            error: "Network git is not available under OS isolation",
            reason,
            surface,
          },
          403,
        );
      }
      if (
        remote !== undefined &&
        (typeof remote !== "string" || !GIT_REF_RE.test(remote))
      ) {
        return c.json({ error: "Invalid remote" }, 400);
      }
      if (
        branch !== undefined &&
        (typeof branch !== "string" || !GIT_REF_RE.test(branch))
      ) {
        return c.json({ error: "Invalid branch" }, 400);
      }
      const args: string[] = [op];
      if (op === "push" && setUpstream) args.push("-u");
      if (remote) args.push(remote);
      if (op !== "fetch" && branch) args.push(branch);
      const networkChange = await beginPanelChange(c, `git.${op}`, g.rootId, {
        ...(op === "push" ? { setUpstream: Boolean(setUpstream) } : {}),
        brokered: false,
      });
      if (!networkChange.ok) return networkChange.response;
      let result: Awaited<ReturnType<typeof runGit>>;
      try {
        result = await runGit(g.git, args, gitNetworkTimeoutMs);
      } catch (err) {
        await networkChange.failed();
        throw err;
      }
      if (!result.ok) {
        await networkChange.failed();
        const reason =
          result.stderr.trim() || result.output.trim() || `git ${op} failed`;
        return c.json({ error: `Git ${op} failed`, message: reason }, 400);
      }
      return c.json({ ok: true, output: result.output + result.stderr });
    });
  }

  // GET /api/git/show?cwd=...&commit=...&path=...
  app.get("/api/git/show", async (c) => {
    const cwd = c.req.query("cwd") || process.env.HOME;
    const commit = c.req.query("commit");
    const path = c.req.query("path");

    const g = await resolveGitCwd(c, cwd);
    if (!g.ok) {
      return c.json(g.body, { status: g.status as any });
    }

    // Allow hex hashes (4-40 chars), HEAD, INDEX, and branch/tag names, each
    // with an optional ~N / ^N revision suffix (so a commit diff's "before"
    // side `<sha>~1` resolves; git refnames can't contain ~/^ so this is safe,
    // and the ref is passed argv-style to `git show <ref>:<path>` — no shell).
    // Reject leading-dash refs so an option-shaped ref (e.g. "--stat", "-C")
    // can't be smuggled as a git argv flag even though the ref is spawned
    // argv-style. A range is no commit (isSafeGitRevision).
    if (!commit || !isSafeGitRevision(commit)) {
      return c.json({ error: "Invalid commit reference" }, 400);
    }

    if (!path) {
      return c.json({ error: "Path required" }, 400);
    }
    // git gets the path as an argument, which cannot hold a NUL character.
    if (path.includes("\0")) {
      return c.json({ error: "Path holds a NUL character" }, 400);
    }
    // After the input checks, before the git call: it may outlast Bun's 10 s
    // idle rule (services/slow-answers.ts).
    allowSlowAnswer(c, "GET /api/git/show");

    // "INDEX" maps to git's :0 (staged content) — used by the diff editor for
    // working-tree/staged comparisons. "STAGE2"/"STAGE3" map to :2/:3 — the
    // conflict "ours"/"theirs" stage refs the merge-conflict diff view reads
    // (Track D slice D3). These are sentinels checked BEFORE the ref regex
    // above already accepted them as ordinary `[\w\-\/.]+` refnames; the regex
    // itself is untouched — a dash-led ref is still rejected either way.
    const ref =
      commit === "INDEX"
        ? ":0"
        : commit === "STAGE2"
          ? ":2"
          : commit === "STAGE3"
            ? ":3"
            : commit;

    try {
      const {
        ok,
        output: content,
        stderr,
        code: exitCode,
      } = await gitShowAt(g.git, ref, path);

      if (!ok) {
        let failed = { code: exitCode, stderr };
        if (gitRevisionUnknown(stderr)) {
          // The file or the commit is not there. It is the file when git can
          // read the commit, its list of files and those of the folders on the
          // way; the index (":0") has no commit that could be missing.
          let unreadable: typeof failed | null = null;
          if (!ref.startsWith(":")) {
            const at = await gitCommitReadable(g.git, ref);
            unreadable = at.ok ? await gitFoldersUnreadable(g.git, ref, path) : at;
          }
          if (!unreadable) {
            return c.json({ error: "File not found at commit" }, 404);
          }
          if (
            gitRevisionUnknown(unreadable.stderr) &&
            (await gitHistoryEndsBefore(g.git, ref))
          ) {
            return c.json({ error: "Git show failed", message: GIT_HISTORY_ENDS_MESSAGE }, 409);
          }
          failed = unreadable;
        }
        const failure = classifyGitShowFailure(failed.code, failed.stderr);
        return c.json(failure.body, failure.status);
      }

      return c.json({ content, commit, path });
    } catch (err) {
      return c.json({ error: "Git show failed", message: String(err) }, 400);
    }
  });

  // =============================================================================
  // CLIPBOARD IMAGE UPLOAD
  // =============================================================================

  // Whitelist of allowed image types for security
  const ALLOWED_IMAGE_TYPES = [
    "image/png",
    "image/jpeg",
    "image/gif",
    "image/webp",
  ];

  app.post("/api/clipboard/image", async (c) => {
    try {
      // Isolation plan slice I11: under per-user isolation the person is
      // checked first (the same gates as an upload), before the body is read
      // and before anything is written.
      // It runs again once the body has arrived (up to 6 minutes later) and
      // the image is parsed and checked, right before the first write, so a
      // person disabled or unlinked meanwhile is noticed; the write uses that
      // second answer, and the first one decides nothing that is written.
      const decideWriter = async (): Promise<
        | { ok: false; refusal: Response }
        | {
            ok: true;
            homeTarget: Extract<
              Awaited<ReturnType<typeof resolveClipboardHomeTarget>>,
              { ok: true }
            > | null;
          }
      > => {
        if (isOsIsolationEnabled(process.env)) {
          const target = await resolveClipboardHomeTarget(c);
          if (!target.ok)
            return {
              ok: false,
              refusal: c.json(target.body, { status: target.status as any }),
            };
          return { ok: true, homeTarget: target };
        }
        // With isolation off: a known, enabled person (or the legacy bypass,
        // or the edge-protected tunnel mode), before the body is read.
        const writer = await requireClipboardWriter(c);
        if (!writer.ok)
          return { ok: false, refusal: c.json(writer.body, writer.status) };
        return { ok: true, homeTarget: null };
      };
      const early = await decideWriter();
      if (!early.ok) return early.refusal;

      const contentType = c.req.header("content-type") || "";

      // Validate content type against whitelist
      const isAllowedType = ALLOWED_IMAGE_TYPES.some((t) =>
        contentType.includes(t),
      );
      if (!contentType.includes("multipart/form-data") && !isAllowedType) {
        return c.json(
          { error: "Invalid image type. Allowed: PNG, JPEG, GIF, WEBP" },
          400,
        );
      }

      // The person and the content type are checked: only now is the body
      // read (the upload middleware); the person is checked once more right
      // before the first write (below).
      const bodyRefusal = await readUploadBody(c);
      if (bodyRefusal) return bodyRefusal;

      let imageData: Uint8Array;
      let extension = "png";

      if (contentType.includes("multipart/form-data")) {
        // A body that only claims to be a multipart form (a broken
        // boundary) is the sender's mistake, as in the file upload.
        let formData: FormData;
        try {
          formData = await c.req.formData();
        } catch {
          return c.json(
            {
              error: "The image must be sent as a multipart form",
              reason: "bad_request",
            },
            400,
          );
        }
        const file = formData.get("image") as File | null;

        if (!(file instanceof File))
          return c.json({ error: "No image file provided" }, 400);
        if (!ALLOWED_IMAGE_TYPES.includes(file.type))
          return c.json({ error: "Invalid image type" }, 400);

        if (file.size > CLIPBOARD_IMAGE_MAX_SIZE) {
          return c.json({ error: "Image too large (max 10MB)" }, 400);
        }

        imageData = new Uint8Array(await file.arrayBuffer());

        // Determine extension from mime type
        if (file.type.includes("jpeg") || file.type.includes("jpg")) {
          extension = "jpg";
        } else if (file.type.includes("gif")) {
          extension = "gif";
        } else if (file.type.includes("webp")) {
          extension = "webp";
        }
      } else {
        // Raw image data in body
        const body = await c.req.arrayBuffer();

        if (body.byteLength > CLIPBOARD_IMAGE_MAX_SIZE) {
          return c.json({ error: "Image too large (max 10MB)" }, 400);
        }

        imageData = new Uint8Array(body);

        if (contentType.includes("jpeg") || contentType.includes("jpg")) {
          extension = "jpg";
        } else if (contentType.includes("gif")) {
          extension = "gif";
        } else if (contentType.includes("webp")) {
          extension = "webp";
        }
      }

      // The bytes must be the kind the stored name will say (both paths
      // above, before anything is written anywhere).
      const refusal = clipboardImageRefusal(extension, imageData);
      if (refusal) return c.json(refusal, 400);

      // The last decision, as late as it can be: the image is parsed and
      // checked, and the next step writes (into the person's home, or the
      // clipboard folder that ensureClipboardDir may create).
      const decided = await decideWriter();
      if (!decided.ok) return decided.refusal;
      const homeTarget = decided.homeTarget;

      // Under isolation: written as the person into their home, never here.
      if (homeTarget) {
        return await pasteClipboardImageIntoHome(
          c,
          homeTarget,
          extension,
          imageData,
        );
      }

      // Re-validate the dir per request (a symlink/owner swap could have happened
      // since startup) — throws → caught below → 500 (Codex integrated #2).
      await ensureClipboardDir();

      const timestamp = Date.now();
      const random = Math.random().toString(36).slice(2, 8);
      const filename = `clipboard-${timestamp}-${random}.${extension}`;
      const filePath = join(CLIPBOARD_IMAGES_DIR, filename);

      // O_CREAT|O_EXCL|O_WRONLY ("wx") + 0600: never overwrite, and refuse a
      // planted symlink at the path (O_EXCL fails on an existing symlink) — no
      // Bun.write symlink-follow (B4 / Codex #14). The server-generated random
      // name makes a collision effectively impossible.
      writeFileSync(filePath, imageData, { flag: "wx", mode: 0o600 });

      console.log(
        `[Clipboard] Image saved: ${filePath} (${imageData.length} bytes)`,
      );

      return c.json({
        success: true,
        path: filePath,
        filename,
        size: imageData.length,
      });
    } catch (e) {
      console.error("[Clipboard] Image upload error:", e);
      return c.json({ error: "Upload failed" }, 500);
    }
  });

  // Serve static files (see services/static-assets.ts for the cache policy)
  app.use("/*", async (c, next) => {
    const response = await staticAssets.handle(c.req.raw);
    if (!response) return next();
    c.set("staticCacheManaged", true);
    return c.newResponse(response.body, response);
  });

  return app;
}

export async function restoreRecordedTerminalAfterE2ERunBoundary<T>({
  actorId,
  recordedOwnerId,
  requestUrl,
  restore,
}: {
  actorId: string;
  recordedOwnerId: string | null | undefined;
  requestUrl: string;
  restore: () => Promise<T>;
}): Promise<{ ok: false } | { ok: true; terminal: T }> {
  if (
    crossesE2ERunNamespaceForRequest({
      actorId,
      resourceOwnerId: recordedOwnerId,
      requestUrl,
      env: process.env,
    })
  ) {
    return { ok: false };
  }
  return { ok: true, terminal: await restore() };
}

// Keep the lease strongly reachable even when the entrypoint discards the Bun
// server wrapper. Native server liveness is not a JavaScript GC ownership root.
const activeStateOwners = new Set<{ release(): void }>();
// Ends every session whose close-later restore window ran out (the user
// closed its tab and did not come back). The deadlines are read from the rows,
// so a session that no terminal is attached to ends as well. When a stop is not
// proven, the row and its deadline stay and a later run tries again; it also
// tries the failed ends of the other timers again, and ends what disabled
// people still have. Run by a timer of startWebServer; exported so that a test
// can run it at a chosen time.
export async function reapScheduledTerminalClosures(
  now: number = Date.now(),
): Promise<void> {
  const state = await getFoundationState();
  const { db } = state;
  const isDue = (id: string) => {
    const deadline = getTerminalSession(db, id)?.terminationScheduledAt;
    return Boolean(deadline) && parseSessionTimestamp(deadline!) <= now;
  };
  // A disabled person's session ends as part of taking their access away, also
  // when its tab was closed before.
  const ends: AutomaticEnd[] = endsOfDisabledPeople(state);
  const revoked = new Set(ends.map((end) => end.id));
  for (const id of listSessionIdsDueToClose(db, new Date(now))) {
    if (revoked.has(id)) continue;
    if (openSocketCount(id) > 0) {
      // Defensive race handling: a restored tab always wins over the timer.
      cancelTerminalSessionTermination(db, id);
      const term = terminals.get(id);
      if (term) term.terminationScheduledAt = undefined;
      continue;
    }
    ends.push({
      id,
      by: "close-later",
      wanted: () => openSocketCount(id) === 0 && isDue(id),
      // The user closed it: no Resume afterwards (S3).
      options: { closedByItsPerson: true },
      onEnded: () =>
        console.log(
          `[close-later] Ended terminal ${id} after ${Math.round(TERMINAL_TAB_CLOSE_GRACE_MS / 60_000)}min restore window`,
        ),
      logFailed: (detail, err) =>
        logFailure("close-later", `could not end ${id} (${detail})`, err),
    });
  }
  const due = new Set(ends.map((end) => end.id));
  ends.push(...failedEndsToRetry(state).filter((end) => !due.has(end.id)));
  await Promise.all(ends.map(runAutomaticEnd));
}

/** How long nothing has happened in an attached terminal, when that is longer
 *  than its person's policy allows; else null. Detached terminals belong to
 *  reapDetachedSessions. */
function idleTooLongMs(id: string): number | null {
  const term = terminals.get(id);
  if (!term || openSocketCount(id) === 0) return null;
  // Disabled unless the deployment configures a window. An attached terminal
  // quiet at a prompt — an agent waiting for the operator to answer — is
  // indistinguishable from an abandoned one, and ending it is the worse
  // mistake. Resolved per owner because C3 makes the policy per user on this
  // seam, so the check cannot move to the constant.
  const { idleTimeoutMs } = resolveSessionPolicy(term.ownerId);
  if (!isReaperEnabled(idleTimeoutMs)) return null;
  // Idle measured from the later of input/output: a terminal actively
  // streaming output (a running job on a tab left open) is not idle.
  const idleMs = idleMsSince(term, Date.now());
  return idleMs > idleTimeoutMs ? idleMs : null;
}

/** The same for a terminal nobody is attached to. */
function detachedTooLongMs(id: string): number | null {
  const term = terminals.get(id);
  if (!term?.lastDetachedAt || openSocketCount(id) > 0) return null;
  // Disabled unless the deployment configures a window. A closed laptop is not
  // a closed session: the ✕ is how a user says they are done, and
  // reapScheduledTerminalClosures handles that intention. See
  // session-reaper-policy.ts.
  const { detachedTtlMs } = resolveSessionPolicy(term.ownerId);
  if (!isReaperEnabled(detachedTtlMs)) return null;
  // Reap a detached session only once it has produced neither input NOR live
  // output for the detached TTL. Basing this on inactivity (not on how long
  // the browser has been gone) is what lets an unattended job run overnight
  // with the browser closed without being reaped — live PTY output keeps
  // `lastOutputAt` fresh via the persistent attach.
  const inactiveMs = idleMsSince(term, Date.now());
  return inactiveMs > detachedTtlMs ? inactiveMs : null;
}

async function cleanupIdleTerminals(): Promise<void> {
  const ends: AutomaticEnd[] = [];
  for (const [id, term] of terminals) {
    const idleMs = idleTooLongMs(id);
    if (idleMs === null) continue;
    ends.push({
      id,
      by: "cleanup",
      wanted: () => idleTooLongMs(id) !== null,
      // Says why the page's terminal is gone, so it is sent only once it is.
      options: { socketMessage: JSON.stringify({ type: "idle_timeout" }) },
      onEnded: () =>
        console.log(
          `[cleanup] Closed idle active terminal ${id} (idle: ${Math.round(idleMs / 1000 / 60)}min, owner: ${term.ownerEmail})`,
        ),
      logFailed: (detail, err) =>
        logFailure("cleanup", `could not end ${id} (${detail})`, err),
    });
  }
  await Promise.all(ends.map(runAutomaticEnd));
}

async function reapDetachedSessions(): Promise<void> {
  const ends: AutomaticEnd[] = [];
  for (const [id, term] of terminals) {
    const inactiveMs = detachedTooLongMs(id);
    if (inactiveMs === null) continue;
    ends.push({
      id,
      by: "reaper",
      wanted: () => detachedTooLongMs(id) !== null,
      onEnded: () =>
        console.log(
          `[reaper] Reaped expired detached terminal ${id} (inactive: ${Math.round(inactiveMs / 1000 / 60)}min, owner: ${term.ownerEmail})`,
        ),
      logFailed: (detail, err) =>
        logFailure("reaper", `could not end ${id} (${detail})`, err),
    });
  }
  await Promise.all(ends.map(runAutomaticEnd));
}

// What Bun.serve does with an error nobody caught, unless NODE_ENV is
// "production" (no DeckTerm unit sets it): it answers with its development
// page, which carries the error text, the lines of source around it, the
// file's full path and the working folder. DeckTerm never sends that page:
// both servers below set "development: false" and answer through this.
export function unhandledRequestError(error: unknown): Response {
  console.error("[http] a request failed with an error nobody caught:", error);
  return new Response("Internal Server Error", {
    status: 500,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": NO_STORE_CACHE_CONTROL,
    },
  });
}

// A request without a host (HTTP/1.0, or an empty Host line) reaches
// Bun.serve with a bare path where a URL should be. Nothing a browser or a
// proxy sends looks like that, and Hono before 4.13.23 routed such a path
// with its first segment cut off, so it is answered here and never routed.
export function requestUrlOrNull(request: Request): URL | null {
  try {
    return new URL(request.url);
  } catch {
    return null;
  }
}

// The Host header is part of the URL Bun builds for a request: `GET /health`
// with `Host: x/api` arrives as http://x/api/health, a backslash there counts
// as a slash, and a "?" or "#" turns every path into "/". The router would
// then see a path the request line never named, and a proxy or a filter in
// front of DeckTerm that decides by the request line would disagree with it
// about the path. So a Host value must be a host and an optional port and
// nothing else: a name of letters, digits, ".", "-", "_" and "~" (the
// unreserved characters of RFC 3986; real names have underscores) or an IPv6
// address in brackets, then ":" and at most five digits. The URL parser must
// accept it as exactly that, too (a port above 65535 or a broken IPv6 address
// fails there). Nothing else a browser or a proxy sends looks different. A
// request without a Host line is left to the URL check above (an absolute
// URL in the request line names its host itself). A value that fails gets
// the same plain 400 as a missing host, which repeats nothing of it.
const HOST_HEADER_SHAPE =
  /^(?:[A-Za-z0-9._~-]{1,253}|\[[0-9A-Fa-f:.]{2,45}\])(?::[0-9]{1,5})?$/;

export function hostHeaderAcceptable(request: Request): boolean {
  const host = request.headers.get("host");
  if (host === null) return true;
  if (!HOST_HEADER_SHAPE.test(host)) return false;
  try {
    const url = new URL(`http://${host}/`);
    return (
      url.pathname === "/" &&
      !url.search &&
      !url.hash &&
      !url.username &&
      !url.password
    );
  } catch {
    return false;
  }
}

export function badRequestWithoutHost(): Response {
  return new Response("Bad Request", {
    status: 400,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": NO_STORE_CACHE_CONTROL,
    },
  });
}

// A terminal whose recorded session is still active but could not be brought
// back at this moment (the tmux server or the person's account gave no usable
// answer): "not now", which a page may ask again, never "not there".
const SESSION_UNAVAILABLE_SENTENCE =
  "This session is still running, but DeckTerm cannot open it right now.";

/** How long a page's question why its socket was refused waits for the
 *  session to be brought back. The page gives up on the question after 5 s
 *  (REFUSAL_CHECK_TIMEOUT_MS in web/reconnect-classify.js), and an account
 *  that stays silent takes longer than that. */
export const REFUSAL_CHECK_RESTORE_WAIT_MS = 2_500;
let refusalCheckRestoreWaitMs = REFUSAL_CHECK_RESTORE_WAIT_MS;
/** Test-only: the wait above, so no test waits for all of it. */
export function setRefusalCheckRestoreWaitMsForTests(ms: number): void {
  refusalCheckRestoreWaitMs = ms;
}

/** How long a socket's own request waits for the same. A slow restore still
 *  opens the terminal with this request: the checks behind it may take 5 s
 *  each. A silent one gets its answer below the 10 s after which Bun drops an
 *  ordinary request that has none (BUN_IDLE_TIMEOUT_SECONDS in
 *  services/slow-answers.ts). An upgrade is not dropped then (Bun 1.4.5 was
 *  still waiting after 20 s), so this limit is what ends its wait. */
export const UPGRADE_RESTORE_WAIT_MS = 8_000;
let upgradeRestoreWaitMs = UPGRADE_RESTORE_WAIT_MS;
/** Test-only, as above. */
export function setUpgradeRestoreWaitMsForTests(ms: number): void {
  upgradeRestoreWaitMs = ms;
}

/** The restore as a request that waits this long sees it: null when it takes
 *  longer. The restore itself goes on, and the next attempt to open the
 *  terminal joins it or finds the terminal. */
async function restoreWithin(
  waitMs: number,
  restore: () => Promise<Terminal | null>,
): Promise<Terminal | null> {
  const outcome = await runWithDeadline(restore, waitMs);
  if (outcome.ok) return outcome.value;
  if (!outcome.timedOut) throw outcome.error;
  return null;
}

export async function startWebServer(host: string, port: number) {
  const lease = acquireStateOwnership(DECKTERM_STATE_DIR);
  const ownership = {
    release() {
      lease.release();
      activeStateOwners.delete(ownership);
    },
  };
  activeStateOwners.add(ownership);
  try {
    return await startOwnedWebServer(host, port, ownership);
  } catch (error) {
    ownership.release();
    throw error;
  }
}

async function startOwnedWebServer(
  host: string,
  port: number,
  ownership: { release(): void },
) {
  // Installer plan slice 1: every configuration problem at once (missing
  // Access team/audience, trusted origins, tunnel on a public bind, an
  // unknown publish mode, no sign-in source outside development). The
  // Cloudflare and origin values are the ones this module captured at import,
  // which the request middleware uses.
  //
  // Installer plan slice 9: the tmux version is a fact gathered here, so the
  // check itself stays pure. It asks the tmux this server will run (the first
  // tmux on PATH, with the environment the backend gives tmux) and, when one
  // is running, the tmux server on this instance's own socket; both with a
  // short timeout, and neither starts this instance's server.
  const tmuxFacts = TMUX_BACKEND
    ? await gatherTmuxFacts({
        env: sanitizeTerminalEnv(process.env),
        socketPath: TMUX_SOCKET_PATH,
      })
    : null;
  // S12b: whether that tmux can refuse a program's clipboard read (a
  // throwaway server on a private socket, never this instance's server).
  // Asked only of a supported tmux: one that start-up refuses is asked
  // nothing more than its version.
  const tmuxProgram =
    tmuxFacts && checkTmuxClient(tmuxFacts.client).kind === "supported"
      ? Bun.which("tmux", { PATH: sanitizeTerminalEnv(process.env).PATH ?? "" })
      : null;
  const tmuxClipboard = tmuxProgram
    ? await askTmuxClipboardRefusal({
        binary: tmuxProgram,
        env: sanitizeTerminalEnv(process.env),
      })
    : null;
  // The broker check below runs only with isolation on, outside CI and test,
  // and not in a preflight run. Where it runs, this process's no-new-privileges
  // flag is a fact for the configuration check: with the flag set, sudo
  // cannot reach the broker, and the person reads that plain reason instead
  // of the broker refusal (backend/no-new-privileges.ts).
  const isCiOrTestEnv =
    process.env.CI === "true" ||
    process.env.NODE_ENV === "test" ||
    process.env.BUN_ENV === "test";
  const brokerCheckRuns =
    process.env.DECKTERM_OS_ISOLATION === "1" &&
    !isCiOrTestEnv &&
    process.env.DECKTERM_PREFLIGHT !== "1";
  const startupEnv = {
    ...process.env,
    // The value this module captured at import, which the middleware uses;
    // a value that is not a switch value is passed on as it is, so the
    // settings check refuses it instead of it silently meaning off.
    CF_ACCESS_REQUIRED: CF_ACCESS_REQUIRED
      ? "1"
      : ["", "0", "1", undefined].includes(process.env.CF_ACCESS_REQUIRED)
        ? "0"
        : process.env.CF_ACCESS_REQUIRED,
    CF_ACCESS_TEAM_NAME,
    CF_ACCESS_AUD,
    TRUSTED_ORIGINS: TRUSTED_ORIGINS.join(","),
  };
  const configProblems = validateStartupConfig(startupEnv, {
    host,
    port,
    tmux: tmuxFacts,
    tmuxClipboard,
    noNewPrivileges: brokerCheckRuns ? readNoNewPrivs() : null,
  });
  // Company sign-in plan, slice O1: only when DECKTERM_OIDC_REQUIRED is set
  // (unset: nothing runs and no file is read). Its problems join the list
  // above, so every problem is reported at once, before the port opens and
  // before the foundation state is opened. A complete configuration passes.
  if (oidcSignInRequested(startupEnv)) {
    const oidcCheck = await checkOidcAtStartup(startupEnv);
    configProblems.push(...oidcCheck.problems);
    oidcSignInConfig = oidcCheck.config;
    oidcStartupCheck = oidcCheck.config
      ? { problems: [...oidcCheck.problems] }
      : null;
  }
  const configWarnings = configProblems.filter((p) => p.level === "warning");
  if (configWarnings.length > 0)
    console.warn(formatStartupWarnings(configWarnings));
  const configErrors = configProblems.filter((p) => p.level === "error");
  if (configErrors.length > 0) throw new StartupConfigError(configErrors);

  if (CF_ACCESS_TEAM_NAME) getAccessVerifier();
  const boundary = configuredBrowserBoundary({
    ...process.env,
    HOST: host,
    PORT: String(port),
  });
  // "Public and proxy modes require explicit TRUSTED_ORIGINS" and the B2
  // (§4.4.1, B1 §1.2, invariant §7.15) refusal of `cloudflare-tunnel` on a
  // non-loopback bind without DECKTERM_DANGEROUSLY_TRUST_PROXY_HEADERS=1 are
  // part of validateStartupConfig above (backend/startup-config.ts).

  // B2 (§4.4.2, invariant §7.15): isolation mode has no meaning without a
  // working broker — fail closed rather than silently run every mapped user on
  // the service account. Only the flag-on path pays this check (legacy startups
  // are byte-identical). Exempt ONLY CI/test (integrated-review #5), where no
  // broker is installed and a brokered spawn would still fail closed at
  // runtime — a real dev/prod deploy with isolation on DOES check the broker.
  if (brokerCheckRuns) {
    // Isolation plan slice I2 (M13): the check now also reads the broker's
    // protocol. Out of range refuses with plain lines (BrokerStartupError,
    // printed by backend/index.ts); differing files only warn.
    const handshake = await enforceBrokerHandshake({
      check: () => brokerCheckDetailed(process.env),
      releaseFiles: () => hashReleaseBrokerFiles(),
      audit: async (row) => {
        writeAuditEvent((await getFoundationState()).db, {
          actorUserId: null,
          action: "broker.version",
          resourceType: "system",
          resourceId: null,
          ...row,
        });
      },
      warn: (line) => console.warn(line),
      brokerPath: resolveBrokerPath(process.env),
    });
    if (!handshake) {
      throw new Error(
        "DECKTERM_OS_ISOLATION=1 but the launch broker self-check failed. Install/repair it " +
          "(scripts/broker/install-broker.sh --service-user <acct>) so `sudo -n " +
          "/usr/local/lib/deckterm/deckterm-broker check` returns 0, then restart. Refusing to " +
          "start in a half-isolated state where mapped users would fall back to the service account.",
      );
    }
    brokerHandshakeAtStartup = handshake;
  }

  // B3 §1.6 multiuser enablement gate (fail-closed startup, plan
  // docs/plans/2026-07-03-b3-user-provisioning-roles-revocation.md §6,
  // invariant §9.8). DECKTERM_OS_ISOLATION is the only multiuser flag until
  // C1 (OIDC/sessions) and does nothing else in B3 — B2 implements actual OS
  // isolation. Guarded entirely behind the flag check so startups with the
  // flag unset/anything-but-"1" are byte-identical to pre-gate behavior
  // (invariant §9.10): no early foundation-state load, no audit row, no
  // throw. getFoundationState() is a memoized singleton promise, so this
  // hoist does not initialize foundation state twice even when the
  // TMUX_BACKEND branch below also awaits it.
  if (process.env.DECKTERM_OS_ISOLATION === "1") {
    const state = await getFoundationState();

    // The violations are read by evaluateMultiuserGate
    // (backend/services/multiuser-gate.ts), which the isolation switch
    // command (scripts/isolation-on.ts) runs too, so both refuse the same
    // things. Wildcard principals there exclude the owner's implicit bundle;
    // Fix 8: DECKTERM_LEGACY_NO_BOOTSTRAP (honoured only in development, CI
    // and tests) bypasses DB-backed authorization on terminal/root surfaces,
    // so it is a violation (legacy_bypass_conflict).
    const { owner, unreviewedAdmins, wildcardPrincipals, legacyBypass, violations } =
      evaluateMultiuserGate(state.db, process.env);

    if (violations.length > 0) {
      writeAuditEvent(state.db, {
        actorUserId: owner?.id ?? null,
        action: "multiuser.gate",
        resourceType: "system",
        resourceId: null,
        decision: "deny",
        reason: violations.join(","),
        data: {
          violations,
          unreviewedAdminIds: unreviewedAdmins.map((user) => user.id),
          wildcardPrincipalIds: wildcardPrincipals.map(
            (principal) => principal.userId,
          ),
        },
      });

      const details: string[] = [];
      if (!owner) {
        details.push(
          "no_owner: no user with role 'owner' exists. DECKTERM_OS_ISOLATION=1 refuses to start until an owner is established: stop the service and run bun scripts/owner-transfer.ts --list, then --to <user id> (docs/upgrade-and-backup-runbook.md, section 6).",
        );
      }
      if (unreviewedAdmins.length > 0) {
        details.push(
          `unreviewed_admin: admin user(s) not yet reviewed for multiuser enablement: ${unreviewedAdmins
            .map((user) => user.id)
            .join(", ")}. Review each via POST /api/users/:id/review.`,
        );
      }
      if (wildcardPrincipals.length > 0) {
        details.push(
          `unreviewed_wildcard_grants: principal(s) still hold wildcard scoped_grants rows that have not been reviewed: ${wildcardPrincipals
            .map((principal) => principal.userId)
            .join(
              ", ",
            )}. Review each via POST /api/users/:id/review (existing user) or POST /api/grants/review (orphan principal with no users row).`,
        );
      }
      if (legacyBypass) {
        details.push(
          "legacy_bypass_conflict: DECKTERM_LEGACY_NO_BOOTSTRAP=1 bypasses DB-backed authorization on terminal/root surfaces, so DECKTERM_OS_ISOLATION=1's disabled-wins/role precedence cannot hold while it is set. Unset DECKTERM_LEGACY_NO_BOOTSTRAP to enable multiuser mode.",
        );
      }

      throw new Error(
        `DECKTERM_OS_ISOLATION=1 multiuser enablement gate refused startup:\n${details.join("\n")}`,
      );
    }

    writeAuditEvent(state.db, {
      actorUserId: owner?.id ?? null,
      action: "multiuser.gate",
      resourceType: "system",
      resourceId: null,
      decision: "allow",
      reason: "clean",
    });
  }

  // Release validation migrates only its private snapshot. Do not construct the
  // full app: task bridges, recovery, brokers and timers are operational effects.
  if (process.env.DECKTERM_PREFLIGHT === "1") {
    if (!isLoopbackHost(host)) throw new Error("Preflight must bind loopback");
    const state = await getFoundationState();
    const integrity = state.db.query("PRAGMA quick_check").get() as {
      quick_check: string;
    };
    if (integrity.quick_check !== "ok")
      throw new Error("Preflight database integrity failed");
    const candidate = Bun.serve({
      hostname: host,
      port,
      development: false,
      error: unhandledRequestError,
      fetch(request) {
        if (
          request.method !== "GET" ||
          requestUrlOrNull(request)?.pathname !== "/api/health"
        )
          return new Response("Preflight only", { status: 404 });
        return Response.json({
          status: "ok",
          release: DECKTERM_RELEASE,
          preflight: true,
          terminals: 0,
        });
      },
    });
    const stop = candidate.stop.bind(candidate);
    candidate.stop = async (force) => {
      await stop(force);
      ownership.release();
    };
    return candidate;
  }

  // Fail fast if the port is already taken BEFORE touching recorded
  // sessions: a second instance pointed at the same state dir must not
  // reconcile (= write to) a live instance's rows (observed 2026-07-16: an
  // unpinned test-spawned child ended the dev instance's session row).
  // The state ownership lock also excludes instances using a different port.
  if (port !== 0) {
    await assertPortAvailable(port, host);
  }

  // Reconcile recorded sessions before starting the server: in tmux mode
  // this ends rows whose tmux session is gone; in raw mode it ends every
  // active row (raw PTYs never survive a restart).
  {
    const state = await getFoundationState();
    const reconciled = await reconcileSessionsOnStartup(state.db);
    if (reconciled > 0) {
      console.log(
        `[reconciliation] Reconciled ${reconciled} zombie session(s) on startup`,
      );
    }
  }

  // Company sign-in (slice O5a, design 5.6): sessions and sign-ins in progress
  // of another configuration end before the first request is served.
  if (oidcSignInConfig) {
    revokeSessionsOfOtherConfigurations((await getFoundationState()).db, {
      fingerprint: oidcSignInConfig.fingerprint,
      now: new Date(),
    });
  } else {
    // Review R3 (F2, design 7.1): with company sign-in off, no sign-in
    // session or sign-in in progress survives this start, so none can come
    // back when sign-in is switched on again with the same configuration.
    revokeSessionsWithoutSignIn((await getFoundationState()).db, {
      now: new Date(),
    });
  }

  // Slice I1 (M2): after the preflight return, so a release check of a
  // snapshot never records a boot.
  await announceTrustedTeamAtBoot();
  await announceAdminPolicyAtBoot();

  // Recover existing tmux sessions before starting server
  if (TMUX_BACKEND) {
    console.log(
      "[tmux] TMUX_BACKEND enabled - checking for existing sessions...",
    );
    // A tmux server started before environment hygiene still holds the
    // service secrets in its global environment and would hand them to every
    // new pane. Remove them now (names only are logged, never values).
    // Running shells keep their copy until they are restarted.
    // A failure is retried a few times; if it still cannot be verified the
    // service keeps running, and every terminal creation re-runs the scrub
    // and is refused (HTTP 503) until one succeeds.
    const scrub = tmuxTerminalBackend
      ? await runWithDeadline(() => {
          const backend = tmuxTerminalBackend!;
          return scrubTmuxEnvironmentWithRetry(
            () => backend.scrubServerEnvironment(),
            { attempts: 3, delayMs: 500 },
          );
        }, STARTUP_TMUX_TIMEOUT_MS)
      : null;
    if (scrub && !scrub.ok && scrub.timedOut) {
      startupTmuxNoAnswer.add("the environment scrub");
    }
    if (scrub && !scrub.ok) {
      // Unverified, so every terminal creation re-runs the scrub and is
      // refused until one succeeds.
      console.error(
        scrub.timedOut
          ? `[tmux] environment: no answer from tmux within ${STARTUP_TMUX_TIMEOUT_MS} ms (stopped or wedged server?); starting without the scrub. New terminals are refused until a scrub succeeds.`
          : `[tmux] environment: scrub failed at startup: ${String(scrub.error)}`,
      );
    }
    if (scrub?.ok) {
      const { result, attempts } = scrub.value;
      if (result.removed.length > 0) {
        console.log(
          `[tmux] environment: removed ${result.removed.length} service variable(s) from the global environment: ${result.removed.join(", ")}`,
        );
      }
      for (const { session, id, removed } of result.sessions) {
        console.log(
          `[tmux] environment: removed ${removed.length} service variable(s) from session ${id} (${session}): ${removed.join(", ")}`,
        );
      }
      if (!result.ok) {
        console.error(
          `[tmux] environment: UNVERIFIED after ${attempts} attempt(s) (${result.error}). New terminals are refused until a scrub succeeds; each creation retries it.`,
        );
      }
    }
    const recovery = await runWithDeadline(
      () => recoverTmuxSessions(),
      STARTUP_TMUX_TIMEOUT_MS,
    );
    if (!recovery.ok && recovery.timedOut) {
      startupTmuxRecoveryAbandoned = true;
      startupTmuxNoAnswer.add("session recovery");
      console.error(
        `[tmux] session recovery got no answer from tmux within ${STARTUP_TMUX_TIMEOUT_MS} ms (stopped or wedged server?); starting without it. Recorded sessions are restored when they are next opened.`,
      );
    } else if (recovery.ok && recovery.value > 0) {
      console.log(`[tmux] Recovered ${recovery.value} session(s)`);
    }
    // S12b: the tmux server outlives a restart of the service, and its
    // options were set only when a terminal was created, so a server an
    // older release started may still answer a program's clipboard read.
    // Apply today's options to it now, also with no recovered session; a
    // server that is not running is left alone (none is started). Bounded;
    // no answer costs one log line, never the start.
    if (tmuxTerminalBackend) {
      const backend = tmuxTerminalBackend;
      const options = await runWithDeadline(
        () => backend.applyServerOptionsIfRunning(),
        STARTUP_TMUX_TIMEOUT_MS,
      );
      const outcome = options.ok ? options.value : "no_answer";
      if (outcome === "applied") {
        console.log(
          "[tmux] applied DeckTerm's server options to the running tmux server (a program's clipboard read is never answered)",
        );
      } else if (outcome === "no_answer" || outcome === "failed") {
        if (outcome === "no_answer") startupTmuxNoAnswer.add("the server options");
        console.error(
          outcome === "no_answer"
            ? `[tmux] server options: no answer from tmux within ${STARTUP_TMUX_TIMEOUT_MS} ms; starting without them and trying again every 30 s (at most 10 times, or until a new terminal sets them).`
            : "[tmux] server options: tmux refused them at start-up; starting without them and trying again every 30 s (at most 10 times, or until a new terminal sets them).",
        );
        // Review point 1: in the background, bounded, one line at the end.
        void backend.retryServerOptions();
      }
    }
    // Not awaited: the port must not wait for one more question to tmux.
    void reportStartupTmuxFault();
  }

  await ensureClipboardDir();
  // Company sign-in: the OIDC client of slice O2 serves /auth/login and
  // /auth/callback (slice O5b).
  const app = createWebApp({
    oidcClient: oidcSignInConfig ? createOidcClient(oidcSignInConfig) : undefined,
  });

  const hostMonitorMode = readChoiceSetting(
    process.env,
    "DECKTERM_HOST_MONITOR",
  ) as HostMonitorMode;
  const hostPauseFile = readFileSetting(process.env, "DECKTERM_HOST_MONITOR_QUIET_FILE");
  const hostSlotFile = readFileSetting(process.env, "DECKTERM_HOST_MONITOR_SLOT_FILE");
  startHostPause(DECKTERM_STATE_DIR, hostMonitorMode, hostPauseFile);

  const server = Bun.serve<WsData>({
    port,
    hostname: host,
    maxRequestBodySize: 26 * 1024 * 1024,
    development: false,
    error: unhandledRequestError,

    async fetch(req, server) {
      const url = requestUrlOrNull(req);
      if (!url || !hostHeaderAcceptable(req)) return badRequestWithoutHost();
      if (
        url.pathname.startsWith("/ws/") &&
        !browserRequestAllowed(req, boundary, true)
      ) {
        return new Response("Untrusted WebSocket origin", { status: 403 });
      }

      if (url.pathname.startsWith("/ws/terminals/")) {
        // M8b: a POST to the same URL is the page asking why its upgrade was
        // refused (a browser cannot read the answer to a refused upgrade).
        // It runs the same checks in the same order and answers the reason
        // as JSON with the same status. Like an upgrade attempt, it may record
        // a missing session row and, once the caller has passed the attach
        // decision, bring a recorded session back into memory
        // (restoreRecordedTmuxSessionSafely, for which it waits at most
        // REFUSAL_CHECK_RESTORE_WAIT_MS, an upgrade UPGRADE_RESTORE_WAIT_MS),
        // and it writes deny rows (marked check). After the last check it
        // stops: it never upgrades, writes no allow row and does not cancel a
        // scheduled close. The trusted-origin rule above applies to it as to
        // an upgrade (a page's POST carries an Origin). The upgrade's own
        // answers stay plain text.
        const checkOnly = req.method === "POST";
        const refuse = (status: number, text: string, body: object) =>
          checkOnly
            ? Response.json(body, { status })
            : new Response(text, { status });
        const checkAudit: { data?: { check: true } } = checkOnly
          ? { data: { check: true } }
          : {};
        const id = url.pathname.split("/").pop();
        if (!id) {
          return refuse(400, "Terminal ID required", {
            error: "Terminal ID required",
          });
        }
        // An audit row of a refusal keeps an id that somebody made up only to
        // its first 128 characters.
        const refusedId = id.slice(0, 128);

        const auth = await authenticateWebSocketRequest(req);
        if (!auth.ok) {
          const message = auth.message || "Unauthorized";
          return refuse(auth.status || 401, message, {
            error: message,
            ...(message === "signin_required" ? { reason: message } : {}),
          });
        }
        // Company sign-in (review of the integrated pass, F2): in OIDC mode a
        // terminal socket is always tied to its sign-in session; an actor
        // without a session id gets the answer of an upgrade without a valid
        // session (fail closed).
        const socketBinding = terminalSocketSessionBinding(
          Boolean(oidcSignInConfig || oidcHttpGateBuilt),
          auth.actor,
        );
        if (!socketBinding.ok) {
          return refuse(401, "signin_required", {
            error: "signin_required",
            reason: "signin_required",
          });
        }
        const routeCapability = getRouteCapability(
          checkOnly ? "GET" : req.method,
          url.pathname,
        );
        if (!routeCapability) {
          return new Response("Missing route capability", { status: 500 });
        }

        const state = await getFoundationState();

        // Canonical ownerId (plan §2, invariant §9.9): the attach/write
        // authorization below and the socket's actorUserId compare against
        // this resolved id — the same id terminal creation stores as
        // ownerId. IdentityConflictError means a self-heal collision: fail
        // closed (invariant §9.1). `auth.actor` is always set when
        // `auth.ok`.
        let ownerId: string;
        try {
          ownerId =
            isFoundationLegacyBypassEnabled() &&
            auth.actor!.source === "legacy_dev" &&
            getE2ERunIdFromActorId(auth.actor!.id)
              ? auth.actor!.id
              : resolveCanonicalOwnerId(state, auth.actor!).ownerId;
        } catch (err) {
          if (err instanceof IdentityConflictError) {
            writeAuditEvent(state.db, {
              actorUserId: auth.ownerId,
              action: routeCapability.capability,
              resourceType: routeCapability.resourceType,
              resourceId: refusedId,
              decision: "deny",
              reason: "identity_conflict",
              ...checkAudit,
            });
            return refuse(403, "Forbidden", {
              error: "DeckTerm identity resolution conflict",
              reason: "identity_conflict",
            });
          }
          throw err;
        }

        const refuseAttach = (reason: string) =>
          refuse(
            403,
            "Forbidden",
            foundationGateJson({
              message: "DeckTerm capability denied",
              reason,
              capability: "terminal.attach",
              resourceType: "terminal",
              resourceId: id,
            }),
          );
        const refuseForNow = () =>
          refuse(503, SESSION_UNAVAILABLE_SENTENCE, {
            error: "Session not available",
            reason: "session_unavailable",
            message: SESSION_UNAVAILABLE_SENTENCE,
            ...(tmuxRestoreFlights.has(id) ? { restoring: true } : {}),
          });

        // A person whose account is turned off gets the same 403 for every
        // terminal id, known or not, before anything is looked up or brought
        // back. An open page tries again and again, so these refusals share one
        // audit row in 10 minutes (services/disabled-person-gate.ts).
        if (!isFoundationLegacyBypassEnabled() && isPersonDisabled(state, ownerId)) {
          try {
            disabledPersonPace.record(
              ownerId,
              routeCapability.capability,
              REFUSED_CHANGE_ROW_EVERY_MS,
              (suppressed) =>
                writeAuditEvent(state.db, {
                  actorUserId: ownerId,
                  action: routeCapability.capability,
                  resourceType: routeCapability.resourceType,
                  resourceId: refusedId,
                  decision: "deny",
                  reason: "user_disabled",
                  data: { ...checkAudit.data, suppressed },
                }),
            );
          } catch (error) {
            // The refusal stands, whether or not it could be recorded.
            logFailure("account", "the row of a refused request could not be written", error);
          }
          return refuseAttach("user_disabled");
        }

        if (!isFoundationLegacyBypassEnabled() && !isBootstrapComplete(state)) {
          writeAuditEvent(state.db, {
            actorUserId: ownerId,
            action: routeCapability.capability,
            resourceType: routeCapability.resourceType,
            resourceId: refusedId,
            decision: "deny",
            reason: "bootstrap_required",
            ...checkAudit,
          });
          return refuse(
            403,
            "DeckTerm bootstrap required",
            foundationGateJson({
              message: "DeckTerm bootstrap required",
              reason: "bootstrap_required",
              resourceType: "terminal",
              resourceId: id,
            }),
          );
        }

        let term = terminals.get(id);
        let recordedSession = getTerminalSession(state.db, id);
        const notFound = () =>
          refuse(404, "Terminal not found", { error: "Terminal not found" });
        if (
          crossesE2ERunNamespaceForRequest({
            actorId: ownerId,
            resourceOwnerId: term
              ? term.ownerId
              : recordedSession?.actorUserId,
            requestUrl: req.url,
            env: process.env,
          })
        ) {
          return notFound();
        }

        // Nothing to attach to and nothing to bring back. Without tmux no
        // session outlives its terminal, so there is nothing to wait for.
        if (
          !term &&
          !(TMUX_BACKEND && recordedSession?.status === "active")
        ) {
          return notFound();
        }

        // The attach decision, then whether the session's person is losing
        // their access at this moment ("not now"). It is asked before a
        // session is brought back, so nobody's request starts that without the
        // right to open the terminal, and once more after that wait.
        const decideAttach = ():
          | { refused: Response }
          | { refused: null; reason: string } => {
          if (term) ensureTerminalSessionRecorded(state, term);
          const attachDecision = authorizeTerminalAttach(state.db, {
            actorUserId: ownerId,
            terminalId: id,
          });
          if (!attachDecision.allow) {
            writeAuditEvent(state.db, {
              actorUserId: ownerId,
              action: routeCapability.capability,
              resourceType: routeCapability.resourceType,
              resourceId: refusedId,
              decision: "deny",
              reason: attachDecision.reason,
              ...checkAudit,
            });
            return { refused: refuseAttach(attachDecision.reason) };
          }
          const sessionOwnerId =
            term?.ownerId ?? recordedSession?.actorUserId ?? null;
          return isAccessBeingTakenFrom(sessionOwnerId)
            ? { refused: refuseForNow() }
            : { refused: null, reason: attachDecision.reason };
        };
        let attach = decideAttach();
        if (attach.refused) return attach.refused;

        // A sign-in that DeckTerm did not check itself never uses a person's
        // Unix account.
        const refuseUntrusted = () =>
          refuse(403, "Forbidden", isolationRefusal("actor_source_untrusted").body);

        // A terminal that runs as the person's Unix account: is it still
        // theirs, and may this sign-in use it?
        if (term?.exec) {
          const refusal = refuseAttachForAccount(state, {
            actor: auth.actor!,
            ownerId,
            terminalId: refusedId,
            exec: term.exec,
            auditData: checkAudit,
          });
          if (refusal === "unavailable") return refuseForNow();
          if (refusal) return refuseUntrusted();
        }

        if (!term && recordedSession) {
          // Under isolation every session that is brought back runs as a
          // person's Unix account, so the sign-in is asked first. The account
          // itself is looked up by the restore. Without isolation the kind of
          // sign-in refuses nobody.
          if (
            isOsIsolationEnabled(process.env) &&
            !isTrustedActorSourceForIsolation(auth.actor!.source)
          ) {
            writeAuditEvent(state.db, {
              actorUserId: ownerId,
              action: routeCapability.capability,
              resourceType: routeCapability.resourceType,
              resourceId: refusedId,
              decision: "deny",
              reason: "actor_source_untrusted",
              ...checkAudit,
            });
            return refuseUntrusted();
          }
          const toRestore = recordedSession;
          const restored = await restoreRecordedTerminalAfterE2ERunBoundary({
            actorId: ownerId,
            recordedOwnerId: toRestore.actorUserId,
            requestUrl: req.url,
            restore: () =>
              restoreWithin(
                checkOnly ? refusalCheckRestoreWaitMs : upgradeRestoreWaitMs,
                () => restoreRecordedTmuxSessionSafely(state, toRestore),
              ),
          });
          if (!restored.ok) return notFound();
          // What the server holds now decides, not what the attempt returned: a
          // terminal can be gone again by now (its attach client exited at
          // once), and the attempt may have ended the row.
          term = terminals.get(id);
          recordedSession = getTerminalSession(state.db, id);
          if (!term && recordedSession?.status !== "active") return notFound();
          attach = decideAttach();
          if (attach.refused) return attach.refused;
        }
        // Allowed, but the session could not be brought back, or not within the
        // wait (the restore then goes on): try again later. Nothing is written,
        // and a scheduled close stays scheduled.
        if (!term) return refuseForNow();
        // The check stops here: this caller's upgrade would pass the attach
        // decision (the disabled re-check below only closes a race window).
        if (checkOnly) return Response.json({ ok: true });
        writeAuditEvent(state.db, {
          actorUserId: ownerId,
          action: routeCapability.capability,
          resourceType: routeCapability.resourceType,
          resourceId: id,
          decision: "allow",
          reason: attach.reason,
        });

        // A successful reattach is the user's undo action for a recently
        // closed tab. Clear the persisted deadline before upgrading the socket.
        cancelTerminalSessionTermination(state.db, id);
        term.terminationScheduledAt = undefined;

        const clientId = url.searchParams.get("clientId")?.trim() || null;
        const requestedMode = url.searchParams.get("mode")?.trim();
        const isV2 = url.searchParams.get("protocol")?.trim() === "v2";
        const lastEventIdStr = url.searchParams.get("lastEventId")?.trim();
        const lastEventId = lastEventIdStr
          ? parseInt(lastEventIdStr, 10)
          : null;

        let mode: "read" | "write" = "read";
        if (requestedMode === "write") {
          const writeDecision = authorizeTerminalWrite(state.db, {
            actorUserId: ownerId,
            terminalId: id,
          });
          if (writeDecision.allow) {
            mode = "write";
          }
        } else if (requestedMode === "read") {
          mode = "read";
        } else {
          // No explicit mode requested, decide based on permissions
          const writeDecision = authorizeTerminalWrite(state.db, {
            actorUserId: ownerId,
            terminalId: id,
          });
          mode = writeDecision.allow ? "write" : "read";
        }

        // Pre-side-effect disabled re-check (invariant §9.2): closes the
        // race where a disable lands between the attach decision above and
        // the socket accept below.
        const recheckUser = getFoundationUserById(state.db, ownerId);
        if (recheckUser?.disabled) {
          writeAuditEvent(state.db, {
            actorUserId: ownerId,
            action: routeCapability.capability,
            resourceType: routeCapability.resourceType,
            resourceId: refusedId,
            decision: "deny",
            reason: "user_disabled",
          });
          return new Response("Forbidden", { status: 403 });
        }

        const success = server.upgrade(req, {
          data: {
            type: "terminal" as const,
            terminalId: id,
            ownerId: term.ownerId,
            actorUserId: ownerId,
            mode,
            protocol: isV2 ? "v2" : "legacy",
            clientId,
            lastEventId: Number.isFinite(lastEventId) ? lastEventId : null,
            scroll: socketWantsScrollFrames(url),
            agents: socketWantsAgentsFrames(url),
            ...(socketBinding.authSessionId
              ? { authSessionId: socketBinding.authSessionId }
              : {}),
          },
        });
        if (success) return undefined;

        return new Response("WebSocket upgrade failed", { status: 500 });
      }

      // Regular HTTP requests go to Hono
      return app.fetch(req, server);
    },

    websocket: {
      open(ws: ServerWebSocket<WsData>) {
        const data = ws.data;

        const { terminalId } = data;
        const term = terminals.get(terminalId);
        const sockets = terminalSockets.get(terminalId);

        if (!term || !sockets) {
          ws.close();
          return;
        }

        // Company sign-in (review of the integrated pass, F2): in OIDC mode
        // a socket without the tie to its sign-in session is never served.
        if (
          data.authSessionId === undefined &&
          (oidcSignInConfig || oidcHttpGateBuilt)
        ) {
          ws.close(SESSION_ENDED_CLOSE_CODE, SESSION_ENDED_CLOSE_REASON);
          return;
        }

        // Company sign-in (slice O6, design 5.4): added to its session's
        // list, then the session is checked once more; one that ended since
        // the upgrade closes the socket (4401) before it does anything.
        if (
          data.authSessionId !== undefined &&
          !oidcSocketSessions?.register(data.authSessionId, ws)
        ) {
          if (!oidcSocketSessions) ws.close();
          return;
        }

        if (TMUX_BACKEND && term.sessionName) {
          handoffTmuxSession(term.sessionName, data.clientId);
        }

        sockets.add(ws);
        term.lastDetachedAt = undefined;
        const socketsCount = sockets.size;
        const isReconnect = term.hadSocketConnection;
        term.hadSocketConnection = true;
        socketReconnectState.set(ws, {
          pendingReady: isReconnect,
          replaying: false,
          replayMode: isReconnect
            ? TMUX_BACKEND && term.sessionName
              ? "tmux"
              : "raw"
            : null,
        });

        console.log(
          `[ws] WebSocket connected for ${terminalId} (${term.cols}x${term.rows}), sockets: ${socketsCount}, reconnect: ${isReconnect}`,
        );

        if (isReconnect) {
          sendReconnectLifecycle(ws, "replay-start");
          setTimeout(() => {
            if (socketReconnectState.get(ws)?.pendingReady) {
              void completeTmuxReconnectReplay(ws, terminalId, term, "timeout");
            }
          }, 750);
        } else {
          // A first page starts with every terminal mode off.
          sendClientModeRestore(ws, term);
        }

        // Post-registration recheck (Fix 2+3(b)): fire-and-forget so open()
        // itself stays synchronous. Runs after the socket is already added
        // to `sockets` above — the recheck's job is to close it right back
        // down if it should never have opened. Any unexpected error here
        // fails closed (close the socket) rather than ever leaving a socket
        // alive on an error we didn't anticipate.
        void (async () => {
          try {
            const state = await getFoundationState();
            const validation = await validateLiveSocket(state, data);
            if (!validation.ok) {
              try {
                writeAuditEvent(state.db, {
                  actorUserId: data.actorUserId,
                  action: "terminal.attach",
                  resourceType: "terminal",
                  resourceId: terminalId,
                  decision: "deny",
                  reason: validation.reason,
                });
              } catch (err) {
                logFailure("ws", `post-registration audit write failed for ${terminalId}`, err);
              }
              try {
                ws.close();
              } catch {
                // ignore
              }
            }
          } catch (err) {
            console.error(
              `[ws] post-registration validation error for ${terminalId}:`,
              err,
            );
            try {
              ws.close();
            } catch {
              // ignore
            }
          }
        })();
      },

      message(ws: ServerWebSocket<WsData>, message) {
        try {
          const data = ws.data;

          const { terminalId } = data;

          // Company sign-in (slice O6, design 5.3 and 5.4): nothing is
          // handled after the session ended (the socket closes with 4401).
          // This comes before every other check of the message, so a message
          // that is discarded below (a read-only socket's input) still closes
          // the socket of an ended session (review of slice O6). Only input
          // that will be delivered extends the idle time: a read-only socket
          // never does.
          if (
            data.authSessionId !== undefined &&
            !oidcSocketSessions?.allowMessage(
              data.authSessionId,
              ws,
              data.mode !== "read" && isTerminalInputMessage(message),
            )
          ) {
            return;
          }

          if (data.type === "terminal" && data.mode === "read") {
            // Discard any non-ping/non-resume message for read-only mode
            if (typeof message === "string") {
              try {
                const parsed = JSON.parse(message);
                if (!isReadOnlyAllowedMessageType(parsed.type)) {
                  debug(
                    `[ws-security] Blocked message type "${parsed.type}" for read-only actor ${data.actorUserId} on terminal ${terminalId}`,
                  );
                  return;
                }
              } catch {
                // Raw input message
                debug(
                  `[ws-security] Blocked raw input message for read-only actor ${data.actorUserId} on terminal ${terminalId}`,
                );
                return;
              }
            } else {
              // Binary / raw buffer input message
              debug(
                `[ws-security] Blocked binary/raw input message for read-only actor ${data.actorUserId} on terminal ${terminalId}`,
              );
              return;
            }
          }

          const term = terminals.get(terminalId);

          if (!term) {
            debug(`Terminal ${terminalId} not found for message`);
            return;
          }

          if (typeof message === "string") {
            debug(`WS message for ${terminalId}`);
            try {
              const parsed = JSON.parse(message);
              if (parsed.type === "ping") {
                ws.send(JSON.stringify({ type: "pong" }));
                return;
              }
              if (isScrollControlMessageType(parsed.type)) {
                const scrollMessage = parseScrollControlMessage(parsed);
                const controller = scrollMessage
                  ? getScrollController(term)
                  : null;
                if (scrollMessage && controller) {
                  void controller.handle(scrollMessage).catch((err) => {
                    logFailure("tmux", `${scrollMessage.type} failed for ${terminalId}`, err);
                  });
                }
                return;
              }
              if (parsed.type === "scrollback") {
                const direction =
                  parsed.direction === "up" || parsed.direction === "down"
                    ? parsed.direction
                    : null;
                const lines = Number(parsed.lines);
                if (
                  direction &&
                  Number.isFinite(lines) &&
                  lines >= 1 &&
                  TMUX_BACKEND &&
                  term.sessionName
                ) {
                  void scrollTmuxSessionHistory(term, direction, lines).catch(
                    (err) => {
                      logFailure("tmux", `scrollback ${direction} failed for ${terminalId}`, err);
                    },
                  );
                }
                return;
              }
              if (parsed.type === "resize") {
                // Whole numbers >= 1, clamped: the pane size bounds every
                // capture and screen-rule evaluation of this terminal.
                const size = normalizeTerminalSize(parsed.cols, parsed.rows);
                if (!size) return;
                debug(`Resize ${terminalId}: ${size.cols}x${size.rows}`);
                term.cols = size.cols;
                term.rows = size.rows;
                void requestTerminalResize(term, size.cols, size.rows).then(
                  () => terminalScrollControllers.get(term)?.onResize(),
                );
                return;
              }
              if (parsed.type === "input") {
                // Review round 2: input whose data is not text is dropped
                // (it never counted as activity either).
                if (typeof parsed.data !== "string") return;
                debug(`Input ${terminalId}`);
                term.lastActivityAt = Date.now();
                if (term.agentName && hasVisibleUserInput(parsed.data)) {
                  term.agentHasUserPrompt = true;
                  clearAgentRespondingTimer(term);
                  if (term.agentState !== "thinking") {
                    term.agentState = "thinking";
                    broadcastTerminalState(term);
                  }
                }
                writeTerminalInput(term, parsed.data, data.scroll === true);
                return;
              }
              if (parsed.type === "resume-ready") {
                const reconnectState = socketReconnectState.get(ws);
                if (!reconnectState?.pendingReady) return;
                void completeTmuxReconnectReplay(
                  ws,
                  terminalId,
                  term,
                  "client-ready",
                );
                return;
              }
            } catch {
              debug(`Raw input ${terminalId}`);
              term.lastActivityAt = Date.now();
              writeTerminalInput(term, message, data.scroll === true);
            }
          } else {
            const buf = message as unknown as Uint8Array;
            debug(`Binary input ${terminalId}: ${buf.byteLength} bytes`);
            term.lastActivityAt = Date.now();
            writeTerminalInput(
              term,
              new TextDecoder().decode(buf),
              data.scroll === true,
            );
          }
        } catch (err) {
          console.error("[WebSocket] Message handler error:", err);
        }
      },

      close(ws: ServerWebSocket<WsData>) {
        const data = ws.data;
        socketReconnectState.delete(ws);
        if (data.authSessionId !== undefined) {
          oidcSocketSessions?.unregister(data.authSessionId, ws);
        }

        const { terminalId } = data;
        const sockets = terminalSockets.get(terminalId);
        if (sockets) {
          sockets.delete(ws);
          if (sockets.size === 0) {
            const term = terminals.get(terminalId);
            if (term) {
              term.lastDetachedAt = Date.now();
            }
          }
        }
      },
    },
  });

  console.log(`🚀 DeckTerm running at http://${shownHost(host)}:${port}`);
  // Installer plan slice 5: record what this server is really bound to, so
  // the status answer and both doctors report the real port. runtime.json
  // (0600, replaced atomically) holds no secret and no token.
  {
    const boundPort = server.port ?? port;
    setBoundRuntime({ host, port: boundPort });
    try {
      await writeRuntimeFile(DECKTERM_STATE_DIR, {
        pid: process.pid,
        host,
        port: boundPort,
        publishMode: process.env.DECKTERM_PUBLISH_MODE || "local",
        release: DECKTERM_RELEASE,
        startedAt: new Date().toISOString(),
      });
    } catch (err) {
      console.error(
        `[runtime] could not write runtime.json in the state folder: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  // Installer plan slice 2: one line that says how to finish setup while no
  // owner exists. It names the token file and its expiry, never the token.
  {
    const state = await getFoundationState();
    if (!isBootstrapComplete(state)) {
      const origin =
        TRUSTED_ORIGINS[0] || `http://${shownHost(host)}:${server.port}`;
      if (state.bootstrap.mode === "env_admin") {
        console.log(
          `[setup] first owner not created yet: open ${origin} and sign in as ${state.bootstrap.expectedEmail} to finish setup`,
        );
      } else if (state.bootstrap.tokenPath) {
        const expiresAt = await bootstrapTokenExpiresAt(
          state.bootstrap.tokenPath,
          process.env,
        );
        console.log(
          `[setup] first owner not created yet: open ${origin} and paste the token from ${state.bootstrap.tokenPath} (${expiresAt ? `valid until ${expiresAt}` : "valid until it is used"})`,
        );
      }
    }
  }
  const reaperWindowLabel = (ms: number) =>
    isReaperEnabled(ms) ? `${Math.round(ms / 3_600_000)}h` : "never";
  console.log(
    `[reaper] policy idle=${reaperWindowLabel(TERMINAL_IDLE_TIMEOUT_MS)} detached=${reaperWindowLabel(DECKTERM_ORPHAN_TTL_MS_DEFAULT)} (a tab closed with the X still ends after ${Math.round(TERMINAL_TAB_CLOSE_GRACE_MS / 60_000)}min)`,
  );
  // Warning-only host self-check: a unit without KillMode=process kills the
  // tmux server on every restart — the one thing the tmux backend exists to
  // prevent. Fire-and-forget; never blocks or fails startup.
  void getServiceLifecycle()
    .then((lifecycle) => {
      const check = evaluateTmuxPersistence({
        tmuxBackend: TMUX_BACKEND,
        unit: lifecycle?.unit ?? null,
        killMode: lifecycle?.killMode ?? null,
      });
      if (!check) return;
      if (check.status === "warning") {
        console.warn(`[lifecycle] ${check.message}`);
      } else {
        console.log(`[lifecycle] ${check.message}`);
      }
    })
    .catch(() => {});
  // Not awaited: neither the start nor a request waits for people's servers.
  void stopSessionsLeftBehind().catch((err) =>
    console.error("[reconciliation] isolation: looking for sessions left behind failed:", err),
  );

  const lifecycleTimers = [
    setInterval(cleanupClipboardImages, 15 * 60 * 1000),
    setInterval(cleanupIdleTerminals, 5 * 60 * 1000),
    setInterval(reapDetachedSessions, 15 * 60 * 1000),
    setInterval(
      () =>
        void reapScheduledTerminalClosures().catch((err) =>
          logFailure("close-later", "looking for closed tabs failed", err),
        ),
      TERMINAL_TAB_CLOSE_SWEEP_MS,
    ),
    setInterval(() => {
      void pumpTmuxPipeOutput().catch((err) =>
        logFailure("tmux", "pipe pump failed", err),
      );
    }, TMUX_PIPE_PUMP_INTERVAL_MS),
    setInterval(() => {
      if (shutdownInProgress || !operatorAlertsLook()) return;
      // The blocked episodes stay as they are until somebody may look again.
      if (hostHold.why() !== null) return;
      void operatorBlockedAlerts.tick().catch((err) =>
        logFailure("operators", "blocked alert check failed", err),
      );
    }, OPERATOR_ALERT_POLL_INTERVAL_MS),
  ];
  // Company sign-in (slice O6, design 5.4): the backstop for a missed
  // per-session timer. Only in OIDC mode; it reads only sessions that have
  // open terminal sockets.
  if (oidcSignInConfig) {
    lifecycleTimers.push(
      setInterval(() => {
        try {
          oidcSocketSessions?.sweep();
        } catch (err) {
          console.error("[ws] sign-in session sweep failed:", err);
        }
      }, SOCKET_SESSION_SWEEP_MS),
    );
  }

  // B6 retention scheduler (plan D-B6-5): an hourly tick consults the
  // durable `retention_runs` bookkeeping, so cadence survives restarts and a
  // daily-restarted service still prunes daily and checkpoints weekly. No
  // VACUUM anywhere in-process (I12).
  const RETENTION_DISABLED = process.env.DECKTERM_RETENTION_DISABLED === "1";
  const EVENT_RETENTION_DAYS = envNumber("DECKTERM_EVENT_RETENTION_DAYS");
  const SESSION_RETENTION_DAYS = envNumber("DECKTERM_SESSION_RETENTION_DAYS");
  const STATE_EVENT_RETENTION_DAYS = envNumber("DECKTERM_STATE_EVENT_RETENTION_DAYS");
  const retentionTick = async () => {
    if (RETENTION_DISABLED) return;
    try {
      const state = await getFoundationState();
      const now = new Date();
      const lastPrune = getLastSuccessfulRunAt(state.db, RETENTION_JOB_PRUNE);
      if (!lastPrune || now.getTime() - lastPrune.getTime() > 24 * 3600_000) {
        const result = await runRetentionPrune(state.db, {
          eventTtlDays: EVENT_RETENTION_DAYS,
          endedSessionTtlDays: SESSION_RETENTION_DAYS,
          stateEventTtlDays: STATE_EVENT_RETENTION_DAYS,
          liveTerminalIds: new Set(terminals.keys()),
          now,
        });
        console.log(
          `[retention] prune completed: output=${result.outputEventsPurged} expired=${result.expiredEventsPruned} staleState=${result.staleStateEventsPruned} endedSessions=${result.endedSessionsPruned}`,
        );
      }
      const lastCheckpoint = getLastSuccessfulRunAt(
        state.db,
        RETENTION_JOB_WAL_CHECKPOINT,
      );
      if (
        !lastCheckpoint ||
        now.getTime() - lastCheckpoint.getTime() > 7 * 24 * 3600_000
      ) {
        runWalCheckpoint(state.db, now);
        console.log(`[retention] wal_checkpoint(TRUNCATE) completed`);
      }
    } catch (err) {
      console.error(`[retention] tick failed:`, err);
    }
  };
  lifecycleTimers.push(
    setInterval(retentionTick, 60 * 60 * 1000),
    setTimeout(retentionTick, 60 * 1000),
  );

  // Health in the journal (audit item R2): the checks run once a minute even
  // when nobody asks /api/health, so a check that starts failing is logged
  // (services/health-checks.ts logs each change of state once).
  lifecycleTimers.push(
    setInterval(() => {
      if (shutdownInProgress) return;
      void activeHealthMonitor
        ?.get()
        .catch((err) => logFailure("health", "the health checks failed", err));
    }, HEALTH_JOURNAL_INTERVAL_MS),
  );

  // The host monitor: its sampler and card reader run only when
  // DECKTERM_HOST_MONITOR switches them on ("off" starts nothing).
  // Its ledger also counts what the rest of DeckTerm reads of the machine, from
  // here on: what was read before, for the server's start, is not counted.
  const hostReadsLedger = createHostReadsLedger();
  const hostMonitor = createHostMonitor({
    ledger: hostReadsLedger,
    deckTermParts: hostDeckTermParts,
    mode: hostMonitorMode,
    intervalMs: numberSettingOrDefault(
      process.env,
      "DECKTERM_HOST_MONITOR_INTERVAL_MS",
    ),
    stateDir: DECKTERM_STATE_DIR,
    engines: readChoiceSetting(
      process.env,
      "DECKTERM_HOST_MONITOR_ENGINES",
    ) as HostMonitorEngines,
    groups: readChoiceSetting(
      process.env,
      "DECKTERM_HOST_MONITOR_GROUPS",
    ) as HostMonitorGroups,
    health: readChoiceSetting(
      process.env,
      "DECKTERM_HOST_MONITOR_HEALTH",
    ) as HostMonitorHealth,
    runRecords: readFolderSetting(process.env, "DECKTERM_HOST_MONITOR_RUN_RECORDS"),
    pauseFile: hostPauseFile,
    slotFile: hostSlotFile,
    hold: hostHold,
    // Its rows are in the foundation state, which is open since the sessions were reconciled.
    services: hostServicesPart(
      readChoiceSetting(process.env, "DECKTERM_HOST_SERVICES") as HostServicesMode,
      readFileSetting(process.env, "DECKTERM_HOST_SERVICES_SOCKET"),
    ),
    stopWaitMs: HOST_MONITOR_STOP_WAIT_MS,
  });
  const stopHostMonitor = runHostMonitor(hostMonitor, hostReadsLedger);

  // Deliberate service shutdown (deploy/restart), a graceful stop (audit
  // item R2). Tmux-backed sessions survive the restart (state-dir-scoped
  // socket + KillMode=process), so we only detach, and the people's shells
  // and tmux sessions are never ended here:
  //   1. stop taking new connections (Bun's stop without force: requests in
  //      flight go on, idle keep-alive connections close);
  //   2. close every terminal socket with code 1012 "server restarting", so
  //      open pages reconnect at once into the recovered session instead of
  //      waiting for a time-out (web/reconnect-classify.js); never an exit
  //      message;
  //   3. kill the attach clients. Their DB rows stay active: startup
  //      reconciliation is the single source of truth for tmux liveness. Raw
  //      PTYs die with the process, so their rows are marked ended HERE,
  //      synchronously (startup reconciliation would end them too; this
  //      keeps the row honest if the next start never comes). The old async
  //      .then() write raced process.exit() in both directions (a006ae6
  //      incident);
  //   4. wait for requests in flight and the queued database writes (audit
  //      rows, the session catalogue, agent resume rows, task transitions),
  //      at most DECKTERM_SHUTDOWN_GRACE_MS (default 5000, below the unit's
  //      TimeoutStopSec=10), and beside that for the host monitor's card reader
  //      to end, at most HOST_MONITOR_STOP_WAIT_MS, and for what was asked of the
  //      host's helper for services, at most 5 seconds, as its audit row is
  //      written with the answer; then remove runtime.json, release the state
  //      folder and exit 0.
  // A second SIGTERM or SIGINT while waiting exits at once (exit code 1).
  const shutdownState = await getFoundationState();
  const stopListening = server.stop.bind(server);
  const shutdownGraceMs = envNumber("DECKTERM_SHUTDOWN_GRACE_MS");
  let exitCalled = false;
  const exitNow = (code: number) => {
    if (exitCalled) return;
    exitCalled = true;
    removeRuntimeFileSync(DECKTERM_STATE_DIR);
    ownership.release();
    process.exit(code);
  };
  const shutdownGracefully = (signal: string) => {
    if (shutdownInProgress) {
      console.warn(
        `[shutdown] second ${signal}: stopping at once; requests and writes still in flight are cut`,
      );
      exitNow(1);
      return;
    }
    shutdownInProgress = true;
    const startedAt = Date.now();
    console.log(
      `[shutdown] ${signal}: detaching ${terminals.size} terminal(s) (${TMUX_BACKEND ? "tmux sessions preserved" : "raw sessions ended"}); waiting up to ${shutdownGraceMs} ms for requests and writes in flight`,
    );
    for (const timer of lifecycleTimers) clearTimeout(timer);
    // Ends the card reader's process: it would otherwise outlive a service
    // whose unit kills only the main process. The exit below waits for it.
    const readerStopped = stopHostMonitor();
    try {
      void Promise.resolve(stopListening(false)).catch(() => {});
    } catch {
      // Already stopped.
    }
    const notified = closeTerminalSocketsForRestart();
    for (const term of terminals.values()) {
      if (!TMUX_BACKEND) {
        try {
          markTerminalSessionEnded(shutdownState.db, term.id);
        } catch (err) {
          // Startup reconciliation ends any row this write missed; still
          // surface the failure instead of pretending the write landed.
          console.error(
            `[shutdown] failed to mark raw session ${term.id} ended:`,
            err,
          );
        }
      }
      try {
        term.proc.kill();
      } catch {}
    }
    void Promise.all([
      drainForShutdown(() => server.pendingRequests, shutdownGraceMs),
      readerStopped,
    ]).then(([outcome]) => {
      console.log(
        `[shutdown] told ${notified} open page(s) to reconnect; ${outcome}; exiting after ${Date.now() - startedAt} ms`,
      );
      exitNow(0);
    });
  };
  const onInt = () => shutdownGracefully("SIGINT");
  const onTerm = () => shutdownGracefully("SIGTERM");
  process.on("SIGINT", onInt);
  process.on("SIGTERM", onTerm);
  const stop = server.stop.bind(server);
  server.stop = async (force) => {
    const readerStopped = stopHostMonitor();
    await stop(force);
    setBoundRuntime(null);
    removeRuntimeFileSync(DECKTERM_STATE_DIR);
    for (const timer of lifecycleTimers) clearTimeout(timer);
    await readerStopped;
    process.off("SIGINT", onInt);
    process.off("SIGTERM", onTerm);
    // A draining server retains ownership until process exit. Do not let a new
    // writer enter while existing requests or sockets still access the state.
    if (
      server.pendingRequests === 0 &&
      server.pendingWebSockets === 0 &&
      terminals.size === 0
    )
      ownership.release();
  };

  return server;
}
