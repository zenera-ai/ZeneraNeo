// @zenera/server: a project's chats over HTTP — the server in the agent image, and the pieces a
// host builds its own chat routes from (the ZeneraLite editor's Test tab).
export {
    createServer,
    insecureHere,
    INSECURE_LOCAL_ENV,
    type AgentServer,
    type ListenOn,
    type ServerOptions,
} from './server.ts';
export {
    configure,
    settings,
    DEFAULTS,
    defaultSandbox,
    inAgentImage,
    DEFAULT_AUDIENCE,
    DEFAULT_ISSUER,
    SANDBOX_PROVIDERS,
    type ServerAuth,
    type ServerSettings,
} from './config.ts';
export { requireCaller, unsignedToken, verifyCaller, type CallerClaims } from './auth.ts';
export { identify, runUser, userFolder, type Identity } from './identity.ts';
export { LAYOUT_VERSION, LayoutError, openLayout, type Layout } from './layout.ts';
export {
    privateStore,
    memoryDir,
    memorySeed,
    userDir,
    userMemory,
    SEED_FILE,
    usesMemory,
    imageReady,
    openEngineFor,
    statusFor,
    errorMessage,
    asHttpError,
    type ChatStore,
    type ChatThread,
} from './store.ts';
export {
    runsRouter,
    runDebugRouter,
    activeRuns,
    currentRun,
    ownerRuns,
    stopAllRuns,
    stopOwnerRuns,
} from './runs.ts';
export {
    ACCEPT_HEADER,
    REPLAY_HEADER,
    canonicalJson,
    inputDigest,
    type Attachment,
    type DigestInput,
} from './accept.ts';
export { historyRouter, toMessages } from './history.ts';
export { filesRouter } from './files.ts';
export { traceRouter, openTrace, stepParam } from './trace.ts';
export { memoryRouter } from './memory.ts';
export { AguiTranslator, clip } from './agui.ts';
export {
    RunLog,
    RUN_LOG_DIR,
    compact,
    parseRunLog,
    readRunLog,
    runLogName,
    threadRunLogs,
} from './runLog.ts';
export {
    pageText,
    readSessionForIndex,
    sessionFilesAt,
    SESSION_INDEX_VERSION,
    type IndexedFile,
    type IndexedMessage,
    type IndexedPage,
    type IndexedRun,
    type IndexedRunStatus,
    type SessionFile,
    type SessionFiles,
    type SessionIndex,
    type SessionIndexOptions,
} from './sessionIndex.ts';
export * from './runRecords.ts';
export { applyProjectEnv, withoutProjectEnv } from './projectEnv.ts';
export { HttpError, errorHandler, notFound } from './http.ts';
export {
    envRunPlugins,
    runPluginPath,
    envServerLimits,
    envStateStore,
    type StateStoreOptions,
} from './plugins.ts';
export {
    localStore,
    StaleGenerationError,
    USER_LAYOUT,
    userStates,
    userUsageBytes,
    type CheckpointReason,
    type UserInfo,
    type UserRef,
    type UserSnapshot,
    type UserStateStore,
} from './userState.ts';
export { SERVER_CAPABILITIES, serverStatus, startupErrors, type ServerStatus } from './status.ts';
